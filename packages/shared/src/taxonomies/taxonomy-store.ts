// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { v5 as uuidv5 } from "uuid";
import type { Collection } from "mongodb";
import type {
  PortableTaxonomyDocument,
  PortableTaxonomyElementDocument,
  TaxonomyDocument,
  TaxonomyElementDocument,
  TaxonomySourceType,
} from "../types/taxonomy.js";

type RootDocument = TaxonomyDocument | TaxonomyElementDocument;

/** An expected catalog write conflict, safe to surface to clients as HTTP 409. */
export class TaxonomyConflict extends Error {}

/** Replaying the same semantic operation addresses the same documents across API replicas. */
export function taxonomyWriteId(...parts: string[]): string {
  return uuidv5(JSON.stringify(["scope/catalog/v1", ...parts]), uuidv5.URL);
}

export function isCatalogDuplicateKey(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === 11000;
}

// Keep the internal compare-and-set claim out of all public root projections.
const projection = { pendingWrite: 0, pendingIntent: 0 };

/** Recovery data exists only until publication and never appears in public catalog projections. */
export type CatalogWriteIntent =
  | { kind: "import"; input: { name: string; description?: string; creator?: string; taxonomyYaml: string }; files: Array<[string, string]> }
  | { kind: "append"; operation: string; expectedRevisionId?: string; content: PortableTaxonomyDocument | PortableTaxonomyElementDocument; creator?: string }
  | { kind: "edit-prompt"; elementId: string; input: { expectedTaxonomyRevisionId: string; expectedElementRevisionId: string; prompt: string; creator?: string } };

export interface CreateTaxonomyRootInput {
  projectId: string;
  id: string;
  name: string;
  description?: string;
  sourceType: TaxonomySourceType;
  creator?: string;
}

/** Store for one mutable taxonomy root collection. */
export class TaxonomyRootStore<T extends RootDocument> {
  constructor(private readonly collection: Collection<T>) {}

  async get(id: string, includeDeleted = false): Promise<T | null> {
    return this.collection.findOne({
      _id: id,
      ...(includeDeleted ? {} : { deletedAt: { $exists: false } }),
    } as never, { projection }) as Promise<T | null>;
  }

  async list(projectId: string, includeDeleted = false): Promise<T[]> {
    return this.collection
      .find({
        projectId,
        latestRevisionId: { $exists: true },
        ...(includeDeleted ? {} : { deletedAt: { $exists: false } }),
      } as never, { projection })
      .sort({ createdAt: -1 })
      .toArray() as Promise<T[]>;
  }

  async getMany(ids: readonly string[], includeDeleted = false): Promise<T[]> {
    if (ids.length === 0) return [];
    return this.collection
      .find({
        _id: { $in: [...new Set(ids)] },
        ...(includeDeleted ? {} : { deletedAt: { $exists: false } }),
      } as never, { projection })
      .toArray() as Promise<T[]>;
  }

  async getByBusinessId(
    projectId: string,
    id: string,
    includeDeleted = false,
  ): Promise<T | null> {
    return this.collection.findOne({
      projectId,
      id,
      ...(includeDeleted ? {} : { deletedAt: { $exists: false } }),
    } as never, { projection }) as Promise<T | null>;
  }

  async create(input: CreateTaxonomyRootInput, rootId: string = randomUUID(), intent?: CatalogWriteIntent): Promise<T> {
    const now = new Date();
    const document = {
      _id: rootId,
      projectId: input.projectId,
      id: input.id,
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
      sourceType: input.sourceType,
      revisionCounter: 0,
      ...(input.creator ? { creator: input.creator } : {}),
      createdAt: now,
    } as T;
    try {
      await this.collection.insertOne((intent ? { ...document, pendingIntent: intent } : document) as never);
    } catch (error) {
      if (!isCatalogDuplicateKey(error)) throw error;
      // Only a retry of the same operation can own this UUID. Never adopt another
      // import's root (or silently revive a deleted one) on a business-ID collision.
      const existing = await this.getByBusinessId(input.projectId, input.id, true);
      if (existing?._id === rootId && !existing.deletedAt) return existing;
      throw new TaxonomyConflict(`Catalog id '${input.id}' is already in use in this project`);
    }
    return document;
  }

  async updateMetadata(
    id: string,
    patch: { name?: string; description?: string },
  ): Promise<T | null> {
    return this.collection.findOneAndUpdate(
      { _id: id, sourceType: "user", deletedAt: { $exists: false } } as never,
      {
        $set: {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.description !== undefined
            ? { description: patch.description }
            : {}),
          updatedAt: new Date(),
        },
      } as never,
      { returnDocument: "after", projection },
    ) as Promise<T | null>;
  }

  /** Reserve a head for this operation. Identical retries share the claim. */
  async claimWrite(id: string, previous: string | undefined, operation: string, intent?: CatalogWriteIntent): Promise<void> {
    const result = await this.collection.updateOne({
      _id: id,
      deletedAt: { $exists: false },
      latestRevisionId: previous ?? { $exists: false },
      $or: [{ pendingWrite: { $exists: false } }, { pendingWrite: operation }],
    } as never, { $set: { pendingWrite: operation, ...(intent ? { pendingIntent: intent } : {}) } } as never);
    if (!result.matchedCount) {
      throw new TaxonomyConflict("Catalog head changed, was deleted, or has another pending edit");
    }
  }

  /** Drop a failed precondition's claim before any revision has been staged. */
  async releaseWrite(id: string, operation: string): Promise<void> {
    await this.collection.updateOne({ _id: id, pendingWrite: operation } as never,
      { $unset: { pendingWrite: "", pendingIntent: "" } } as never);
  }

  /** On a name collision, remove only reservations that never acquired a revision. */
  async discardEmpty(id: string): Promise<void> {
    await this.collection.deleteOne({
      _id: id, latestRevisionId: { $exists: false }, pendingWrite: { $exists: false },
    } as never);
  }

  /** Publish the durable immutable record and release its writer in one root update. */
  async publishRevision(id: string, operation: string, revisionId: string, revision: number): Promise<void> {
    const result = await this.collection.updateOne(
      { _id: id, pendingWrite: operation } as never,
      {
        $set: {
          revisionCounter: revision,
          latestRevisionId: revisionId,
          latestRevision: revision,
          updatedAt: new Date(),
        },
        $unset: { pendingWrite: "", pendingIntent: "" },
      } as never,
    );
    if (!result.matchedCount) {
      // Another replica may already have completed this exact replay.
      const current = await this.get(id, true);
      if ((current?.latestRevision ?? 0) < revision) throw new TaxonomyConflict("Catalog write claim was lost");
    }
  }

  /** Stream in-flight compound writes at startup, rather than doing repair on GET. */
  pendingIntents(projectId: string): AsyncIterable<{ _id: string; pendingIntent: CatalogWriteIntent }> {
    return this.collection.find({ projectId, pendingIntent: { $exists: true } } as never,
      { projection: { _id: 1, pendingIntent: 1 } }) as unknown as AsyncIterable<{ _id: string; pendingIntent: CatalogWriteIntent }>;
  }

  async softDelete(id: string): Promise<boolean> {
    const result = await this.collection.updateOne(
      { _id: id, sourceType: "user", latestRevisionId: { $exists: true }, pendingWrite: { $exists: false }, deletedAt: { $exists: false } } as never,
      { $set: { deletedAt: new Date(), updatedAt: new Date() } } as never,
    );
    return result.modifiedCount === 1;
  }

  async restore(id: string): Promise<T | null> {
    return this.collection.findOneAndUpdate(
      { _id: id, sourceType: "user", deletedAt: { $exists: true } } as never,
      { $unset: { deletedAt: "" }, $set: { updatedAt: new Date() } } as never,
      { returnDocument: "after", projection },
    ) as Promise<T | null>;
  }
}
