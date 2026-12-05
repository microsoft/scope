// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { MigrationInterface } from "mongo-migrate-ts";
import type { Db } from "mongodb";
import { BATCH_SIZE, INTER_BATCH_DELAY_MS, sleep } from "../batch-update.js";
import { ensureIndex } from "../cosmos-index-helpers.js";

// All four legacy manual paths used v4 IDs; automatic report replay owns its v5 IDs.
const manualId = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

export class RecoverManualReportDelivery implements MigrationInterface {
  async up(db: Db): Promise<void> {
    const reports = db.collection<{ _id: string; projectId: string; requestId: string; runId: string }>("reports");
    const requests = db.collection<{ _id: string; projectId: string; run: { _id: string; reportPublicationIds: string[] } }>("requests");
    await ensureIndex(db.collection("reports"), { manualDeliveryAfter: 1 }, {}, "reports", "043");
    if (!(await reports.listIndexes().toArray()).some(({ key }) =>
      key.manualDeliveryAfter === 1 && Object.keys(key).length === 1)) throw new Error("[043] Missing outbox index");
    let writes = 0;
    const pace = async () => { if (++writes % BATCH_SIZE === 0) await sleep(INTER_BATCH_DELAY_MS); };
    const pending = { status: "pending", deletedAt: { $exists: false }, enqueuedAt: { $exists: false },
      manualDeliveryAfter: { $exists: false }, requestId: { $type: "string" }, runId: { $type: "string" } } as const;
    for await (const report of reports.find(pending, { projection: { projectId: 1, requestId: 1, runId: 1 } })) {
      if (!manualId.test(report._id)) continue;
      await pace();
      await reports.updateOne({ ...pending, _id: report._id, projectId: report.projectId, requestId: report.requestId, runId: report.runId },
        { $set: { manualDeliveryAfter: new Date(0) } }); // Old inserts were already admitted for this exact run.
    }

    // Old writers must be drained. A random ID with no inserted row has no
    // replayable payload; don't manufacture a report. Durable rows were handled above.
    for await (const req of requests.find({ "run.reportPublicationIds.0": { $exists: true } },
      { projection: { projectId: 1, "run._id": 1, "run.reportPublicationIds": 1 } })) {
      const manual = req.run.reportPublicationIds.filter(id => manualId.test(id));
      if (!manual.length) continue;
      await pace();
      await requests.updateOne({ _id: req._id, projectId: req.projectId, "run._id": req.run._id },
        { $pull: { "run.reportPublicationIds": { $in: manual } }, $inc: { "run.reportPublicationVersion": 1 } });
    }
  }

  async down(): Promise<void> {
    console.log("[043-down] Preserve report outbox and index; do not reconstruct abandoned claims");
  }
}
