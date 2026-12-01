// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Collection } from 'mongodb';
import type { CriteriaConfig, CriteriaDocument, CriterionKind, CriterionSubject, GateId } from '../types/types.js';
import { DependencyGraph } from '../graph/dependency-graph.js';
import { gatesSatisfyInvariant } from '../gates/gates.js';
import type { UpdateCriteriaInput } from '../schemas/criteria.js';
import {
  CriteriaDuplicateError,
  CriteriaHasDependentsError,
  CriteriaNotFoundError,
  CriteriaValidationError,
} from './criteria-errors.js';

/** Apply kind-dependent defaults and reject observation-only fields on gates. */
function criterionMetadata(config: Pick<CriteriaConfig, 'kind' | 'subject'>) {
  const kind = config.kind ?? 'gate';
  const subject = config.subject ?? (kind === 'observation' ? 'run' : 'iteration');
  if (kind !== 'observation' && subject !== 'iteration') {
    throw new CriteriaValidationError(
      `subject '${subject}' is not allowed for ${kind} criteria; gate criteria are always evaluated per iteration`,
    );
  }
  return { kind, subject };
}

type EdgeEndpoint = Pick<CriteriaConfig, 'id' | 'kind' | 'gates'>;

/** Both ends must belong to the same DAG; only gate edges have gate-compatibility constraints. */
function assertCompatibleEdge(child: EdgeEndpoint, parent: EdgeEndpoint): void {
  if ((child.kind ?? 'gate') !== (parent.kind ?? 'gate')) {
    throw new CriteriaValidationError(
      `'${child.id}' (kind '${child.kind ?? 'gate'}') cannot depend on '${parent.id}' ` +
      `(kind '${parent.kind ?? 'gate'}'). A criterion may only depend on same-kind criteria.`,
    );
  }
  if (child.kind !== 'observation' && !gatesSatisfyInvariant(parent.gates, child.gates)) {
    throw new CriteriaValidationError(
      `Dependency '${parent.id}' is not compatible with every gate of '${child.id}'`,
    );
  }
}

/**
 * MongoDB-backed criteria store for CRUD operations on criteria definitions.
 *
 * Replaces filesystem-based criteria loading for multi-instance deployments.
 * Criteria documents are soft-deleted (deletedAt) rather than removed.
 */
export class CriteriaStore {
  constructor(
    private collection: Collection<CriteriaDocument>,
    /**
     * Project scope for every read/write. When set, all lookups, uniqueness
     * checks and DAG traversals are confined to this project so the same human
     * `id` can exist independently in different projects. When omitted the store
     * operates globally (legacy behaviour, used by unscoped callers/tests).
     */
    private projectId?: string,
  ) {}

  /** Merge the active project scope into a Mongo filter (no-op when unscoped). */
  private scoped(filter: Record<string, unknown>): Record<string, unknown> {
    return this.projectId ? { projectId: this.projectId, ...filter } : filter;
  }

  /** List all active (non-deleted) criteria */
  async getAll(): Promise<CriteriaDocument[]> {
    // NOTE: `.sort({ id: 1 })` is an ORDER BY that Cosmos DB (RU-based) can only
    // serve from a *range* index on the sort path. The unique `{ id: 1 }` index
    // (migration 002) is a uniqueness constraint, NOT a range index, so it does
    // not satisfy this sort — the compound `{ deletedAt: 1, id: 1 }` index
    // (migration 024) does. Without that index Cosmos returns a 400
    // "index path ... is excluded" (see #1192 / #1103), which is why creating or
    // updating a criterion with dependencies (both call validateNoCycles() ->
    // getAll()) failed on int/prod but not against local Azurite/Mongo.
    return this.collection
      .find(this.scoped({ deletedAt: { $exists: false } }))
      .sort({ id: 1 })
      .toArray();
  }

  /** Get a single criterion by ID */
  async get(id: string): Promise<CriteriaDocument | null> {
    return this.collection.findOne(this.scoped({ id, deletedAt: { $exists: false } }));
  }

  /** Create a new criterion. Validates uniqueness and dependency references. */
  async create(input: {
    projectId: string;
    id: string;
    prompt: string;
    dependsOn?: string[];
    gates?: GateId[];
    kind?: CriterionKind;
    subject?: CriterionSubject;
  }): Promise<CriteriaDocument> {
    // Callers can supply scope on either the store or the create operation.
    // All reads (including validation of previously imported children) must
    // use that same scope before we write the criterion.
    if (!this.projectId) {
      if (!input.projectId) throw new CriteriaValidationError('Creating criteria requires a projectId');
      return new CriteriaStore(this.collection, input.projectId).create(input);
    }
    const {
      projectId: inputProjectId,
      id,
      prompt,
      dependsOn = [],
      gates,
    } = input;
    const metadata = criterionMetadata(input);
    // Guard against scope confusion: the uniqueness/dedup checks below run
    // through `scoped()` (i.e. against `this.projectId`), but the row is written
    // with the project id resolved here. If a caller ever constructs the store
    // scoped to project A yet passes `input.projectId = B`, the dedup would run
    // in A while the row lands in B — a silent cross-project write. Refuse only
    // when both are present and disagree; a scoped store may fill in an omitted input.
    if (inputProjectId !== undefined && this.projectId !== inputProjectId) {
      throw new CriteriaValidationError(
        `projectId mismatch: store is scoped to '${this.projectId}' but create() was given '${inputProjectId}'`,
      );
    }
    // Write with the same scope the uniqueness check used, so the check and the
    // insert can never target different projects.
    const projectId = this.projectId;

    // Validate ID format
    if (!/^[a-z][a-z0-9_]*$/.test(id)) {
      throw new CriteriaValidationError(
        `Invalid criteria ID '${id}'. Must match [a-z][a-z0-9_]*`
      );
    }

    // Check for duplicates among *active* criteria — scoped to this project so
    // the same id can exist in another project without a cross-project 409.
    const existing = await this.collection.findOne(this.scoped({ id, deletedAt: { $exists: false } }));
    if (existing) {
      throw new CriteriaDuplicateError(`Criteria '${id}' already exists`);
    }

    // A soft-deleted criterion in *this project* may still hold this id. With a
    // per-project unique index a plain insert would collide (E11000); detect the
    // tombstone and revive it instead of failing.
    const softDeleted = await this.collection.findOne(this.scoped({ id, deletedAt: { $exists: true } }));

    // Validate each edge before inserting (or reviving) the node. Imported
    // children may already reference this ID even if the parent is not active yet.
    const node = { id, kind: metadata.kind, gates };
    if (dependsOn.length > 0) {
      await this.validateParents(node, dependsOn);
      await this.validateNoCycles(id, dependsOn);
    }
    await this.validateDependents(node);

    const doc: CriteriaDocument = {
      projectId,
      id,
      prompt: prompt.trim(),
      dependsOn,
      ...(gates !== undefined && { gates }),
      ...metadata,
      createdAt: new Date(),
    };

    try {
      if (softDeleted) {
        // Overwrite the tombstone in place: install the new content and clear
        // the soft-delete marker (and any stale updatedAt) so the revived
        // criterion is indistinguishable from a brand-new one.
        await this.collection.updateOne(
          this.scoped({ id, deletedAt: { $exists: true } }),
          {
            $set: { ...doc },
            $unset: { deletedAt: '', updatedAt: '' },
          }
        );
      } else {
        await this.collection.insertOne(doc as any);
      }
    } catch (err) {
      // Safety net: any residual unique-index collision (e.g. a concurrent
      // create racing in) surfaces as a clean 409 rather than an opaque 500.
      if (this.isDuplicateKeyError(err)) {
        throw new CriteriaDuplicateError(`Criteria '${id}' already exists`);
      }
      throw err;
    }
    return doc;
  }

  /** True for a MongoDB duplicate-key error (E11000). */
  private isDuplicateKeyError(err: unknown): boolean {
    return (
      typeof err === 'object' &&
      err !== null &&
      (err as { code?: number }).code === 11000
    );
  }

  /** Update a criterion's prompt, dependencies and/or gate compatibility */
  async update(
    id: string,
    patch: UpdateCriteriaInput,
  ): Promise<CriteriaDocument> {
    const existing = await this.get(id);
    if (!existing) {
      throw new CriteriaNotFoundError(`Criteria '${id}' not found`);
    }

    // Validate the resulting metadata even when the caller edits only the kind.
    const metadata = criterionMetadata({
      kind: patch.kind ?? existing.kind,
      subject: patch.subject ?? existing.subject,
    });

    const node = { id, kind: metadata.kind, gates: patch.gates ?? existing.gates };
    const compatibilityChanged = patch.gates !== undefined || metadata.kind !== (existing.kind ?? 'gate');
    if (patch.dependsOn !== undefined || compatibilityChanged) {
      await this.validateParents(node, patch.dependsOn ?? existing.dependsOn ?? [], patch.dependsOn === undefined);
      if (patch.dependsOn !== undefined) await this.validateNoCycles(id, patch.dependsOn);
      // Changing the parent's kind can strand even a root node's existing children.
      if (compatibilityChanged) await this.validateDependents(node);
    }

    // Do not write back metadata read before an unrelated prompt/dependency
    // edit: another writer may have changed it in the meantime.
    const update: Record<string, unknown> = { updatedAt: new Date() };
    if (patch.prompt !== undefined) update.prompt = patch.prompt.trim();
    if (patch.dependsOn !== undefined) update.dependsOn = patch.dependsOn;
    if (patch.gates !== undefined) update.gates = patch.gates;
    if (patch.kind !== undefined) update.kind = metadata.kind;
    if (patch.subject !== undefined || (patch.kind !== undefined && existing.subject === undefined)) {
      update.subject = metadata.subject;
    }

    await this.collection.updateOne(
      this.scoped({ id, deletedAt: { $exists: false } }),
      { $set: update },
    );

    return (await this.get(id))!;
  }

  /**
   * Soft-delete a criterion.
   * Rejects if other active criteria depend on this one.
   */
  async delete(id: string): Promise<void> {
    const existing = await this.get(id);
    if (!existing) {
      throw new CriteriaNotFoundError(`Criteria '${id}' not found`);
    }

    // Check for dependents (within the same project)
    const dependents = await this.collection
      .find(this.scoped({
        dependsOn: id,
        deletedAt: { $exists: false },
      }))
      .toArray();

    if (dependents.length > 0) {
      const depIds = dependents.map((d) => d.id);
      throw new CriteriaHasDependentsError(
        `Cannot delete '${id}': other criteria depend on it: ${depIds.join(', ')}`,
        depIds
      );
    }

    await this.collection.updateOne(
      this.scoped({ id, deletedAt: { $exists: false } }),
      { $set: { deletedAt: new Date() } }
    );
  }

  /**
   * Resolve criteria IDs to CriteriaConfig objects, including all transitive ancestors.
   * Same BFS logic as FileSystemCriteriaProvider.resolveWithAncestors but reads from MongoDB.
   */
  async resolveWithAncestors(ids: string[]): Promise<CriteriaConfig[]> {
    const collected = new Map<string, CriteriaConfig>();
    const queue = [...ids];

    while (queue.length > 0) {
      const id = queue.shift()!;
      if (collected.has(id)) continue;

      const doc = await this.get(id);
      if (!doc) {
        const all = await this.getAll();
        const availableIds = all.map((c) => c.id).join(', ');
        throw new Error(
          `Criteria '${id}' not found in store. Available: ${availableIds || 'none'}`
        );
      }

      collected.set(id, {
        id: doc.id,
        prompt: doc.prompt,
        dependsOn: doc.dependsOn,
        ...(doc.gates !== undefined && { gates: doc.gates }),
        ...(doc.kind !== undefined && { kind: doc.kind }),
        ...(doc.subject !== undefined && { subject: doc.subject }),
      });

      if (doc.dependsOn) {
        for (const parentId of doc.dependsOn) {
          if (!collected.has(parentId)) {
            queue.push(parentId);
          }
        }
      }
    }

    return Array.from(collected.values());
  }

  /**
   * Get the full DAG as nodes + edges for visualization.
   */
  async getGraph(): Promise<{
    nodes: CriteriaConfig[];
    edges: { from: string; to: string }[];
  }> {
    const all = await this.getAll();
    const nodes: CriteriaConfig[] = all.map((c) => ({
      id: c.id,
      prompt: c.prompt,
      dependsOn: c.dependsOn,
      ...(c.gates !== undefined && { gates: c.gates }),
      ...(c.kind !== undefined && { kind: c.kind }),
      ...(c.subject !== undefined && { subject: c.subject }),
    }));

    const edges: { from: string; to: string }[] = [];
    for (const criterion of all) {
      if (criterion.dependsOn) {
        for (const parentId of criterion.dependsOn) {
          edges.push({ from: parentId, to: criterion.id });
        }
      }
    }

    return { nodes, edges };
  }

  /**
   * Import an insert-if-missing batch within one project. Validate the resulting
   * graph before writing, including forward references and revived tombstones.
   * `seeded` counts successful upserts, including unchanged existing rows.
   */
  async seed(configs: CriteriaConfig[]): Promise<{ seeded: number; errors: string[] }> {
    const projectId = this.projectId;
    if (!projectId) throw new CriteriaValidationError('Seeding criteria requires a projectId');
    const errors: string[] = [];
    const inputs: CriteriaConfig[] = [];
    for (const config of configs) {
      if (!config.id || !config.prompt.trim()) {
        errors.push('Skipping entry without id or prompt');
        continue;
      }
      inputs.push({
        id: config.id, prompt: config.prompt.trim(),
        dependsOn: (config.dependsOn ?? []).map(dep => dep.trim()),
        ...(config.gates !== undefined && { gates: config.gates }),
        ...criterionMetadata(config),
      });
    }
    if (!inputs.length) return { seeded: 0, errors };

    // Existing content wins on upsert, even for tombstones that this import
    // revives. Unrelated tombstones are neither loaded nor considered as parents.
    const stored = await this.collection.find({
      projectId,
      $or: [{ deletedAt: { $exists: false } }, { id: { $in: inputs.map(c => c.id) } }],
    }).toArray();
    const resulting = new Map<string, CriteriaConfig>(stored.map(c => [c.id, c]));
    const activated = new Set(stored.filter(c => c.deletedAt !== undefined).map(c => c.id));
    for (const config of inputs) {
      if (!resulting.has(config.id)) {
        resulting.set(config.id, config);
        activated.add(config.id);
      }
    }

    // Partial imports may reference missing rows. For known edges, both the
    // cycle guard and the kind/gate partition must hold regardless of input order.
    const nodes = Array.from(resulting.values(), child => {
      if (activated.has(child.id)) criterionMetadata(child);
      const dependsOn = (child.dependsOn ?? []).filter(id => resulting.has(id));
      for (const id of dependsOn) {
        if (!activated.has(child.id) && !activated.has(id)) continue;
        const parent = resulting.get(id)!;
        assertCompatibleEdge(child, parent);
      }
      return { id: child.id, dependsOn };
    });
    try {
      new DependencyGraph(nodes);
    } catch (err) {
      throw new CriteriaValidationError(`Seed rejected: ${err instanceof Error ? err.message : err}`);
    }

    let seeded = 0;
    for (const config of inputs) {
      try {
        await this.collection.updateOne(
          { projectId, id: config.id },
          {
            $setOnInsert: { ...config, projectId, createdAt: new Date() },
            $unset: { deletedAt: '' },
          },
          { upsert: true },
        );
        seeded++;
      } catch (err) {
        errors.push(`Failed to seed ${config.id}: ${err}`);
      }
    }
    return { seeded, errors };
  }

  // --- Private helpers ---

  /** Existing partial imports can have missing parents, but newly specified edges must resolve. */
  private async validateParents(node: EdgeEndpoint, dependsOn: string[], allowMissing = false): Promise<void> {
    for (const depId of dependsOn) {
      const dep = await this.get(depId);
      if (dep) {
        assertCompatibleEdge(node, dep);
      } else if (!allowMissing) {
        throw new CriteriaValidationError(`Dependency '${depId}' does not exist`);
      }
    }
  }

  /**
   * Resolve observation-criteria ids, asserting each is an active
   * kind:"observation" criterion.
   * Throws CriteriaValidationError on a missing or non-observation id.
   */
  async resolveObservations(ids: string[]): Promise<CriteriaDocument[]> {
    if (ids.length === 0) return [];
    if (!this.projectId) throw new CriteriaValidationError('A projectId is required to resolve observations.');
    const docs = await this.collection.find(this.scoped({ id: { $in: ids }, deletedAt: { $exists: false } })).toArray();
    const byId = new Map(docs.map(doc => [doc.id, doc]));
    return ids.map(id => {
      const doc = byId.get(id);
      if (!doc) {
        throw new CriteriaValidationError(`Observation references unknown criterion '${id}'.`);
      }
      if ((doc.kind ?? 'gate') !== 'observation') {
        throw new CriteriaValidationError(`Criterion '${id}' is a gate and cannot be used as an observation.`);
      }
      return doc;
    });
  }

  /** Validate that adding edges would not introduce a cycle */
  private async validateNoCycles(
    criterionId: string,
    dependsOn: string[]
  ): Promise<void> {
    // Build a temporary in-memory graph with the proposed change
    const all = await this.getAll();
    const configs: CriteriaConfig[] = all.map((c) => ({
      id: c.id,
      prompt: c.prompt,
      dependsOn: c.id === criterionId ? dependsOn : c.dependsOn,
    }));

    // If this is a new criterion, add it
    if (!configs.some((c) => c.id === criterionId)) {
      configs.push({ id: criterionId, prompt: '(pending)', dependsOn });
    }

    // A partial import can have forward references. Only resolved edges can
    // form cycles; parents introduced by this operation were checked separately.
    const known = new Set(configs.map(c => c.id));
    try {
      new DependencyGraph(configs.map(c => ({ id: c.id, dependsOn: c.dependsOn?.filter(id => known.has(id)) })));
    } catch (error) {
      if (error instanceof Error && error.message.includes('ycle')) {
        throw new CriteriaValidationError(
          `Adding dependencies [${dependsOn.join(', ')}] to '${criterionId}' would create a cycle`
        );
      }
      throw error;
    }
  }

  /** Every active child in this project must remain compatible with its parent. */
  private async validateDependents(parent: EdgeEndpoint): Promise<void> {
    const dependents = await this.collection
      .find(this.scoped({ dependsOn: parent.id, deletedAt: { $exists: false } }))
      .toArray();

    for (const child of dependents) assertCompatibleEdge(child, parent);
  }
}
