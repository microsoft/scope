// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Db } from "mongodb";
import type { MigrationInterface } from "mongo-migrate-ts";
import { BATCH_SIZE, INTER_BATCH_DELAY_MS, sleep } from "../batch-update.js";
import { ensureIndex } from "../cosmos-index-helpers.js";

export class ExperimentCreationRepair implements MigrationInterface {
  async up(db: Db): Promise<void> {
    // Verify Cosmos retained each exact key, rather than assuming createIndex success is sufficient.
    for (const [collection, field, direction] of [
      ["experiment-creation-intents", "repairAfter", 1],
      ["requests", "experimentId", 1],
      ["experiment-executions", "attemptNumber", -1],
      ["experiment-chunks", "ownerId", 1],
      ["experiment-chunks", "entries.position", 1],
    ] as const) {
      const col = db.collection(collection);
      await ensureIndex(col, { [field]: direction }, {}, collection, "039");
      const indexes = await col.listIndexes().toArray();
      if (!indexes.some(({ key }) => Object.keys(key).length === 1 && key[field] === direction)) {
        throw new Error(`[039] Missing required index ${collection}.${field}:${direction}`);
      }
    }

    // Legacy writes predate the journal. Make a single streaming pass, not a recurring requests scan.
    // Only the coordinator may prove and finalize a root; a native orphan without one is parked.
    const intents = db.collection<{ _id: string; projectId: string; experimentId: string; repairAfter: Date }>(
      "experiment-creation-intents",
    );
    let writes = 0;
    let previous: string | undefined;
    const seed = async (projectId: string, experimentId: string) => {
      const _id = JSON.stringify([projectId, experimentId]);
      if (previous === _id) return;
      if (writes > 0 && writes % BATCH_SIZE === 0) await sleep(INTER_BATCH_DELAY_MS);
      await intents.updateOne({ _id, projectId, experimentId }, {
        $setOnInsert: { _id, projectId, experimentId, repairAfter: new Date(0) },
      }, { upsert: true });
      previous = _id;
      writes++;
    };
    const unmarked = db.collection<{ experimentId: string; projectId: string }>("requests").find({
      experimentId: { $type: "string" }, experimentExpectedRequestCount: { $exists: true },
      experimentFinalizedAt: { $exists: false },
    }, { projection: { _id: 0, projectId: 1, experimentId: 1 } }).sort({ experimentId: 1 });
    for await (const row of unmarked) await seed(row.projectId, row.experimentId);

    // Empty pending roots have no native child to discover above.
    const pending = db.collection<{ _id: string; projectId: string }>("experiments")
      .find({ finalizedAt: { $exists: false } }, { projection: { projectId: 1 } });
    for await (const root of pending) await seed(root.projectId, root._id);
  }

  async down(_db: Db): Promise<void> {
    console.log("[039-down] Preserving indexes and outstanding creation intents; manual removal only");
  }
}
