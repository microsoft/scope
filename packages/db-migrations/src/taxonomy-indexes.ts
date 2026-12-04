// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { MongoServerError, type Db, type IndexDescriptionInfo } from "mongodb";
import { ensureIndex } from "./cosmos-index-helpers.js";

type Key = Record<string, 1 | -1>;
interface CatalogIndexes {
  collection: string;
  unique: Key;
  secondary: Key[];
}

const rootKeys: Key[] = [{ projectId: 1 }, { id: 1 }, { deletedAt: 1 }, { createdAt: -1 }, { projectId: 1, createdAt: -1 }];
const revisionKeys: Key[] = [{ projectId: 1 }, { ref: 1 }, { revision: -1 }];
const catalog: CatalogIndexes[] = [
  { collection: "taxonomies", unique: { projectId: 1, id: 1 }, secondary: rootKeys },
  { collection: "taxonomy-elements", unique: { projectId: 1, id: 1 }, secondary: rootKeys },
  { collection: "taxonomy-revisions", unique: { taxonomyId: 1, revision: -1 }, secondary: [{ taxonomyId: 1 }, ...revisionKeys] },
  { collection: "taxonomy-element-revisions", unique: { elementId: 1, revision: -1 }, secondary: [{ elementId: 1 }, ...revisionKeys] },
];

/** Match the ordered keys and full-document coverage, not just an index name. */
function hasIndex(indexes: IndexDescriptionInfo[], key: Key, unique: boolean): boolean {
  return indexes.some(index =>
    JSON.stringify(index.key) === JSON.stringify(key) &&
    Boolean(index.unique) === unique && !index.sparse && !index.partialFilterExpression &&
    (!index.collation || index.collation.locale === "simple"));
}

/** Cosmos continuous backup fixes unique keys at creation; never weaken an existing identity. */
export async function ensureTaxonomyIndexes(db: Db): Promise<void> {
  for (const { collection, unique, secondary } of catalog) {
    const exists = await db.listCollections({ name: collection }, { nameOnly: true }).hasNext();
    const col = db.collection(collection);
    if (!exists) {
      try {
        const result = await db.command({
          customAction: "CreateCollection", collection,
          indexes: [
            { key: { _id: 1 }, name: "_id_1", unique: true },
            { key: unique, name: Object.entries(unique).flat().join("_"), unique: true },
          ],
        });
        if (result.ok !== 1) throw new Error(`Could not create taxonomy collection ${collection}`);
      } catch (error) {
        if (error instanceof MongoServerError && error.code === 59) {
          // Native MongoDB: the unique index must be the first DDL operation.
          await ensureIndex(col, unique, { unique: true }, collection, "taxonomy");
        } else if (!(error instanceof MongoServerError && error.code === 48)) {
          throw error;
        }
        // A competing CreateCollection (48) is only acceptable if read-back verifies its key.
      }
    }

    const indexes = await col.listIndexes().toArray();
    if (!hasIndex(indexes, unique, true)) {
      throw new Error(`${collection} lacks the required unique ${JSON.stringify(unique)} index; operator-managed recovery required. No data or indexes were dropped.`);
    }
    for (const key of secondary) {
      if (!hasIndex(indexes, key, false)) await ensureIndex(col, key, {}, collection, "taxonomy");
    }
    // Cosmos can acknowledge DDL or return "already exists" for an incompatible definition.
    const after = await col.listIndexes().toArray();
    for (const key of secondary) {
      if (!hasIndex(after, key, false)) throw new Error(`${collection}: missing or incompatible required index ${JSON.stringify(key)}`);
    }
  }
}
