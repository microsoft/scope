// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { MongoServerError, type Db } from "mongodb";
import { describe, expect, it, vi } from "vitest";
import { CreateTaxonomyIndexes } from "./migrations/037-create-taxonomy-indexes.js";
import { VerifyTaxonomyIndexes } from "./migrations/044-verify-taxonomy-indexes.js";

interface Index { key: Record<string, number>; unique?: boolean; sparse?: boolean }

/** In-memory DDL recorder; no claim about provider behavior is based on this fake. */
function fixture(native = false) {
  const collections = new Map<string, Index[]>();
  const command = vi.fn(async ({ collection, indexes }: { collection: string; indexes: Index[] }) => {
    if (native) throw new MongoServerError({ code: 59, errmsg: "Unknown command" });
    collections.set(collection, [...indexes]);
    return { ok: 1 };
  });
  const createIndex = vi.fn(async (name: string, key: Index["key"], options: Omit<Index, "key">) => {
    const indexes = collections.get(name) ?? [];
    indexes.push({ key, ...options });
    collections.set(name, indexes);
    return "created";
  });
  const db = {
    listCollections: ({ name }: { name: string }) => ({ hasNext: async () => collections.has(name) }),
    command,
    collection: (name: string) => ({
      listIndexes: () => ({ toArray: async () => [...collections.get(name) ?? []] }),
      createIndex: (key: Index["key"], options: Omit<Index, "key">) => createIndex(name, key, options),
    }),
  } as unknown as Db;
  return { db, command, createIndex, collections };
}

describe("taxonomy catalog index readiness", () => {
  it.each([false, true])("establishes unique keys before secondary indexes; verified rerun issues no DDL (native=%s)", async native => {
    const { db, collections, command, createIndex } = fixture(native);
    await new CreateTaxonomyIndexes().up(db);
    expect(collections.size).toBe(4);
    for (const [name, indexes] of collections) {
      const unique = name.includes("revisions")
        ? { [name.includes("element") ? "elementId" : "taxonomyId"]: 1, revision: -1 }
        : { projectId: 1, id: 1 };
      expect(indexes.filter(index => !("_id" in index.key))[0]).toMatchObject({ unique: true, key: unique });
      expect(indexes).toContainEqual({ key: name.includes("revisions") ? { revision: -1 } : { createdAt: -1 } });
    }
    command.mockClear();
    createIndex.mockClear();
    await new VerifyTaxonomyIndexes().up(db);
    expect(command).not.toHaveBeenCalled();
    expect(createIndex).not.toHaveBeenCalled();
  });

  it.each([
    { key: { projectId: 1, id: 1 }, unique: false },
    { key: { projectId: 1, id: 1 }, unique: true, sparse: true },
    { key: { id: 1, projectId: 1 }, unique: true },
  ])("rejects incompatible identity metadata on original 037 installs", async index => {
    const { db, collections, createIndex } = fixture();
    collections.set("taxonomies", [index]);
    await expect(new VerifyTaxonomyIndexes().up(db)).rejects.toThrow("operator-managed recovery");
    expect(createIndex).not.toHaveBeenCalled();
  });

  it("fails closed when acknowledged DDL does not materialize", async () => {
    const { db, createIndex } = fixture();
    createIndex.mockResolvedValue("ignored");
    await expect(new CreateTaxonomyIndexes().up(db)).rejects.toThrow("missing or incompatible required index");
  });

  it("never treats a provider error as native MongoDB support", async () => {
    const { db, command, createIndex } = fixture();
    command.mockRejectedValue(new MongoServerError({ code: 13, errmsg: "Unauthorized" }));
    await expect(new CreateTaxonomyIndexes().up(db)).rejects.toThrow("Unauthorized");
    expect(createIndex).not.toHaveBeenCalled();
  });
});
