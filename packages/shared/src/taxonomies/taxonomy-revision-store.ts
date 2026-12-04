// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash } from "node:crypto";
import type { Collection } from "mongodb";
import type {
  PortableTaxonomyDocument,
  PortableTaxonomyElementDocument,
  TaxonomyDocument,
  TaxonomyElementDocument,
  TaxonomyElementRevisionDocument,
  TaxonomyRevisionDocument,
} from "../types/taxonomy.js";
import {
  TaxonomyConflict, isCatalogDuplicateKey, taxonomyWriteId,
  type CreateTaxonomyRootInput, type TaxonomyRootStore,
} from "./taxonomy-store.js";

type RevisionDocument =
  | TaxonomyRevisionDocument
  | TaxonomyElementRevisionDocument;
type PortableDocument =
  | PortableTaxonomyDocument
  | PortableTaxonomyElementDocument;
type RootDocument = TaxonomyDocument | TaxonomyElementDocument;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}

export function taxonomyContentSha256(content: PortableDocument): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(content)))
    .digest("hex");
}

/** Store for one immutable taxonomy revision collection. */
export class TaxonomyRevisionStore<
  TRevision extends RevisionDocument,
  TRoot extends RootDocument,
  TContent extends PortableDocument,
> {
  constructor(
    private readonly collection: Collection<TRevision>,
    private readonly rootStore: TaxonomyRootStore<TRoot>,
    private readonly rootKey: "taxonomyId" | "elementId",
  ) {}

  private async getStaged(id: string): Promise<TRevision | null> {
    return this.collection.findOne({ _id: id } as never) as Promise<TRevision | null>;
  }

  /** An inserted immutable record is not publicly addressable until its root publishes it. */
  async get(id: string): Promise<TRevision | null> {
    const staged = await this.getStaged(id);
    if (!staged) return null;
    const rootId = "elementId" in staged ? staged.elementId : staged.taxonomyId;
    const root = await this.rootStore.get(rootId, true);
    return root?.projectId === staged.projectId && (root.latestRevision ?? 0) >= staged.revision ? staged : null;
  }

  async getByRef(projectId: string, ref: string): Promise<TRevision | null> {
    const [published] = await this.getPublishedByRefs(projectId, [ref]);
    return published ?? null;
  }

  async getMany(ids: readonly string[]): Promise<TRevision[]> {
    if (ids.length === 0) return [];
    return this.collection
      .find({ _id: { $in: [...new Set(ids)] } } as never)
      .toArray() as Promise<TRevision[]>;
  }

  async getByRefs(
    projectId: string,
    refs: readonly string[],
  ): Promise<TRevision[]> {
    if (refs.length === 0) return [];
    return this.collection
      .find({
        projectId,
        ref: { $in: [...new Set(refs)] },
      } as never)
      .toArray() as Promise<TRevision[]>;
  }

  /** Resolve untrusted user-supplied refs against published heads, never a staged insert. */
  async getPublishedByRefs(projectId: string, refs: readonly string[]): Promise<TRevision[]> {
    const revisions = await this.getByRefs(projectId, refs);
    const rootId = (revision: TRevision) => "elementId" in revision ? revision.elementId : revision.taxonomyId;
    const roots = await this.rootStore.getMany(revisions.map(rootId), true);
    const heads = new Map(roots.filter(root => root.projectId === projectId).map(root => [root._id, root.latestRevision ?? 0]));
    return revisions.filter(revision => (heads.get(rootId(revision)) ?? 0) >= revision.revision);
  }

  private async getLatest(rootId: string): Promise<TRevision | null> {
    return this.collection
      .find({ [this.rootKey]: rootId } as never)
      .sort({ revision: -1 })
      .limit(1)
      .next() as Promise<TRevision | null>;
  }

  async list(rootId: string, publishedThrough?: number): Promise<TRevision[]> {
    return this.collection
      .find({ [this.rootKey]: rootId, ...(publishedThrough === undefined ? {} : { revision: { $lte: publishedThrough } }) } as never)
      .sort({ revision: -1 })
      .toArray() as Promise<TRevision[]>;
  }

  /** An initial write can be replayed after later edits but never roll the head back to r1. */
  createInitial(rootId: string, content: TContent, creator?: string) {
    const operation = taxonomyWriteId(rootId, "", taxonomyContentSha256(content));
    return this.create(rootId, content, creator, { operation });
  }

  /** Reserve a new root together with enough intent to finish it after a process crash. */
  async createRoot(input: CreateTaxonomyRootInput, content: TContent): Promise<TRoot> {
    const hash = taxonomyContentSha256(content);
    const id = taxonomyWriteId("create", this.rootKey, input.projectId, input.id, input.name,
      input.description ?? "", input.creator ?? "", hash);
    const root = await this.rootStore.create(input, id, {
      kind: "append", operation: taxonomyWriteId(id, "", hash), content,
      ...(input.creator ? { creator: input.creator } : {}),
    });
    if (root.latestRevisionId) throw new TaxonomyConflict(`Catalog id '${root.id}' already exists`);
    await this.createInitial(root._id, content, input.creator);
    const published = await this.rootStore.get(root._id);
    if (!published?.latestRevisionId) throw new TaxonomyConflict(`Catalog id '${root.id}' is no longer active`);
    return published;
  }

  async create(
    rootId: string,
    content: TContent,
    creator?: string,
    /** A compound write pins its original head and shares a replay key across roots. */
    edit?: { operation: string; expectedRevisionId?: string },
  ): Promise<{ revision: TRevision; deduplicated: boolean }> {
    const root = await this.rootStore.get(rootId, true);
    if (!root) throw new TaxonomyConflict(`Taxonomy root '${rootId}' no longer exists`);
    const contentSha256 = taxonomyContentSha256(content);
    const previous = edit ? edit.expectedRevisionId : root.latestRevisionId;
    const operation = edit?.operation ?? taxonomyWriteId(rootId, previous ?? "", contentSha256);
    const revisionId = taxonomyWriteId(rootId, operation);

    // A client may retry a compound edit after either head advanced (or the
    // response was lost). Only this exact operation may reuse that immutable pin.
    if (edit) {
      const committed = await this.get(revisionId);
      if (committed) return { revision: committed, deduplicated: true };
    }
    if (root.deletedAt || previous !== root.latestRevisionId) {
      throw new TaxonomyConflict("Catalog revision is stale or its root was deleted");
    }
    const latest = previous ? await this.getStaged(previous) : null;
    if (latest?.contentSha256 === contentSha256) {
      return { revision: latest, deduplicated: true };
    }
    if (root.sourceType === "builtin" && previous) {
      throw new TaxonomyConflict("Built-in taxonomy content is read-only");
    }

    try {
      // Compound edits already carry the full recovery intent on their
      // taxonomy root. Independent appends carry their own until publication.
      await this.rootStore.claimWrite(rootId, previous, operation, edit ? undefined : {
        kind: "append", operation, ...(previous ? { expectedRevisionId: previous } : {}), content, ...(creator ? { creator } : {}),
      });
    } catch (error) {
      if (!(error instanceof TaxonomyConflict)) throw error;
      const committed = await this.get(revisionId);
      if (!committed) throw error;
      return { revision: committed, deduplicated: true };
    }

    // The old allocator could leave a counter or a revision behind without
    // publishing its first head. Repair a matching legacy initial revision.
    if (!previous && root.revisionCounter > 0) {
      const legacy = await this.getLatest(rootId);
      if (legacy && legacy.contentSha256 === contentSha256) {
        await this.rootStore.publishRevision(rootId, operation, legacy._id, legacy.revision);
        return { revision: legacy, deduplicated: true };
      }
    }
    const revision = previous ? root.revisionCounter + 1 : 1;
    const document = {
      ...content,
      _id: revisionId,
      [this.rootKey]: rootId,
      projectId: root.projectId,
      sourceType: root.sourceType,
      revision,
      ref: `${content.id}@r${revision}`,
      contentSha256,
      ...(creator ? { creator } : {}),
      createdAt: new Date(),
    } as unknown as TRevision;
    let stored = document;
    try {
      await this.collection.insertOne(document as never);
    } catch (error) {
      if (!isCatalogDuplicateKey(error)) throw error;
      const staged = await this.getStaged(revisionId);
      if (!staged || staged.contentSha256 !== contentSha256) throw error;
      stored = staged;
    }
    await this.rootStore.publishRevision(rootId, operation, stored._id, stored.revision);
    return { revision: stored, deduplicated: false };
  }
}
