// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { MigrationInterface } from "mongo-migrate-ts";
import type { Db } from "mongodb";
import { BATCH_SIZE, INTER_BATCH_DELAY_MS, sleep } from "../batch-update.js";

/** Project only the identity and counters needed to fence the write, never the target vector. */
interface RestoreCandidate {
  _id: string;
  projectId: string;
  stateVersion: number;
  lifecycle: {
    operationId: string;
    progress?: { expectedRequests: number; expectedReports: number };
  };
}

export class NormalizeRestoredExperiments implements MigrationInterface {
  async up(db: Db): Promise<void> {
    const roots = db.collection<RestoreCandidate>("experiments");
    const restored = { "lifecycle.phase": "restored" };
    const candidates = roots.find(restored, { projection: {
      projectId: 1, stateVersion: 1, "lifecycle.operationId": 1, "lifecycle.progress": 1,
    } });
    let examined = 0;
    let normalized = 0;
    for await (const root of candidates) {
      if (examined > 0 && examined % BATCH_SIZE === 0) await sleep(INTER_BATCH_DELAY_MS);
      examined++;
      const progress = root.lifecycle.progress;
      if (!progress || typeof root._id !== "string" || typeof root.projectId !== "string" ||
          typeof root.lifecycle.operationId !== "string" || !Number.isSafeInteger(root.stateVersion)) {
        continue; // Leave unrecognizable rows for the final readiness check.
      }
      const { expectedRequests, expectedReports } = progress;
      if (![expectedRequests, expectedReports].every(n => Number.isSafeInteger(n) && n >= 0)) continue;

      // The old final CAS published all of these facts together. An ID-only
      // update after discovery could erase a subsequent delete or restore.
      const result = await roots.updateOne({
        _id: root._id, projectId: root.projectId, stateVersion: root.stateVersion,
        ...restored, "lifecycle.operationId": root.lifecycle.operationId,
        deletedAt: { $exists: false },
        "lifecycle.deleteRequestedAt": { $type: "date" },
        "lifecycle.deleteCompletedAt": { $type: "date" },
        "lifecycle.restoreRequestedAt": { $type: "date" },
        "lifecycle.restoreCompletedAt": { $type: "date" },
        "lifecycle.blocking": { $size: 0 },
        "lifecycle.targets.entryCount": expectedRequests + expectedReports,
        "lifecycle.progress.expectedRequests": expectedRequests,
        "lifecycle.progress.completedRequests": expectedRequests,
        "lifecycle.progress.expectedReports": expectedReports,
        "lifecycle.progress.completedReports": expectedReports,
      }, { $unset: { lifecycle: "" } });
      normalized += result.modifiedCount;
    }

    console.log(`[042] Normalized ${normalized} of ${examined} observed restored Experiments`);
    // A racing transition out of "restored" needs no work. Any remaining row
    // is incompatible: don't let the runner record success and open readiness.
    const remaining = await roots.findOne(restored, { projection: { projectId: 1 } });
    if (remaining) {
      throw new Error(`[042] Unconfirmed restored Experiment ${remaining.projectId}/${remaining._id}; inspect before retrying`);
    }
  }

  async down(_db: Db): Promise<void> {
    console.log("[042-down] Preserving active Experiments; completed operation metadata cannot be reconstructed");
  }
}
