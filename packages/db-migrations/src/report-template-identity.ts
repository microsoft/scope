// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { MongoServerError, type Db } from "mongodb";
import { ensureIndex } from "./cosmos-index-helpers.js";

export const SCOPED_VERSIONS = "report-template-versions-v2";
const rootOrdinal = { templateRootId: 1, version: -1 } as const;

/** Provision unique keys at collection creation on RU Cosmos, as in 029.
 * Never touch the populated 035 collection or accept a non-unique fallback. */
export async function provisionScopedVersions(db: Db): Promise<void> {
  const exists = await db.listCollections({ name: SCOPED_VERSIONS }, { nameOnly: true }).hasNext();
  const versions = db.collection(SCOPED_VERSIONS);
  if (!exists) {
    try {
      const result = await db.command({
        customAction: "CreateCollection", collection: SCOPED_VERSIONS,
        indexes: [
          { key: { _id: 1 }, name: "_id_1", unique: true },
          { key: rootOrdinal, name: "templateRootId_1_version_-1", unique: true },
        ],
      });
      if (result.ok !== 1) throw new Error("Could not provision scoped template versions");
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === 59)) throw error;
      await ensureIndex(versions, rootOrdinal, { unique: true }, SCOPED_VERSIONS, "035/041");
    }
  }
  const indexes = await versions.listIndexes().toArray();
  if (indexes.some(index => index.unique && JSON.stringify(index.key) !== '{"_id":1}' &&
      JSON.stringify(index.key) !== JSON.stringify(rootOrdinal))) {
    throw new Error(`${SCOPED_VERSIONS} has an unexpected unique constraint; repair the target collection before resuming`);
  }
  if (!indexes.some(index => JSON.stringify(index.key) === JSON.stringify(rootOrdinal) &&
      index.unique === true && !index.sparse && !index.partialFilterExpression &&
      (!index.collation || index.collation.locale === "simple"))) {
    throw new Error(`${SCOPED_VERSIONS} lacks the full unique root/version index; repair the target collection before resuming`);
  }
  await ensureIndex(versions, { projectId: 1 }, {}, SCOPED_VERSIONS, "035/041");
  await ensureIndex(versions, { version: -1 }, {}, SCOPED_VERSIONS, "035/041");
}
