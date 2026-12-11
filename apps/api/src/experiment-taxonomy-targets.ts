// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { AnyBulkWriteOperation, Collection } from "mongodb";
import type { ExperimentDocument, ExperimentRequestState, RequestDocument, RunState } from "shared";
import { bsonSize, EXPERIMENT_STORAGE_PROFILE, legacyTaxonomyAssessment } from "shared";
import { CLAIM_BATCH_SIZE } from "./experiment-request-claims.js";

/** A legacy done-without-result stamp or an artifact from a different pin is not evidence. */
export function hasPinnedOutcome(run: RunState, revisionId: string): boolean {
  return run.taxonomyEvaluation?.taxonomyRevisionId === revisionId ||
    run.taxonomyNotEvaluable?.taxonomyRevisionId === revisionId;
}

/**
 * Materialize the exact published member's opt-in for the scheduler. Both publication
 * repair and the normal reconcile poll may replay this operation. An existing matching
 * result is reusable across executions; an active claim for the same pin is left alone.
 */
export async function armPublishedTaxonomyRuns(
  requests: Collection<RequestDocument>,
  experiment: ExperimentDocument,
  members: readonly Pick<ExperimentRequestState, "requestId" | "runId">[],
  alreadyRead?: ReadonlyMap<string, RequestDocument>,
): Promise<void> {
  const pin = experiment.execution.taxonomy;
  if (!pin || !experiment.finalizedAt || experiment.deletedAt || experiment.execution.frozenAt) return;
  const scope = {
    projectId: experiment.projectId, experimentId: experiment.experimentId,
    deletedAt: { $exists: false }, experimentFinalizedAt: { $exists: true },
    experimentMembershipOperationId: { $exists: false },
    // A delayed publisher must not arm a member detached and re-added to this
    // same Experiment in a newer revision (including an identical pin).
    $or: [{ experimentMembershipRevisionNumber: { $exists: false } },
      { experimentMembershipRevisionNumber: { $lte: experiment.revision.revisionNumber } }],
  };
  for (let offset = 0; offset < members.length; offset += CLAIM_BATCH_SIZE) {
    const batch = members.slice(offset, offset + CLAIM_BATCH_SIZE);
    let byId = alreadyRead;
    if (!byId) {
      const rows = await requests.find({
        ...scope, _id: { $in: batch.map(member => member.requestId) },
      }, { projection: {
        _id: 1, experimentId: 1, experimentMembershipRevisionNumber: 1, "run._id": 1, "run.handlerStatus.pp-taxonomy": 1,
        "run.taxonomyTarget": 1, "run.taxonomyEvaluation": 1, "run.taxonomyNotEvaluable": 1,
        "run.taxonomyAssessmentHistory": 1,
      } }).toArray();
      byId = new Map(rows.map(row => [row._id, row]));
    }
    const writes: AnyBulkWriteOperation<RequestDocument>[] = [];
    for (const { requestId, runId } of batch) {
      const request = byId.get(requestId);
      const run = request?.run;
      if (!run || run._id !== runId || request.experimentId !== experiment.experimentId) continue;
      const state = run.handlerStatus?.["pp-taxonomy"];
      const target = run.taxonomyTarget;
      const currentEntry = run.taxonomyAssessmentHistory?.find(row => row.result
        ? row.result.contentSha256 === run.taxonomyEvaluation?.contentSha256 && row.result.url === run.taxonomyEvaluation.url
        : row.outcome === "not-evaluable" && row.taxonomyRevisionId === run.taxonomyNotEvaluable?.taxonomyRevisionId);
      // Reattaching modern evidence to a different target must check the actual
      // normalized input and resolved evaluator settings, not just the catalog ID.
      const matching = hasPinnedOutcome(run, pin.taxonomyRevisionId) &&
        (!currentEntry || currentEntry.legacy || (target?.experimentId === experiment.experimentId &&
          target.taxonomyRevisionId === pin.taxonomyRevisionId));
      if (target?.experimentId === experiment.experimentId && target.taxonomyRevisionId === pin.taxonomyRevisionId) {
        // A rolling-upgrade scheduler can leave an unbound queued/failed row.
        // Never displace a bound live claim or retry a genuine failure here.
        if (!state || (state.status === "done" ? matching : state.taxonomyExecutionId === target.experimentExecutionId)) {
          // A baseline-only edit must leave the producer's target (and claim) intact,
          // but still fence a delayed publisher from an earlier membership/pin.
          if ((request.experimentMembershipRevisionNumber ?? 0) < experiment.revision.revisionNumber) {
            writes.push({ updateOne: { filter: { ...scope, _id: requestId, "run._id": runId, "run.taxonomyTarget": target },
              update: { $max: { experimentMembershipRevisionNumber: experiment.revision.revisionNumber } } } });
          }
          continue;
        }
      }

      const active = run.taxonomyEvaluation;
      const orphan = !matching && active && !run.taxonomyAssessmentHistory?.some(entry =>
        entry.result?.contentSha256 === active.contentSha256)
        ? legacyTaxonomyAssessment(active) : undefined;
      if (orphan) {
        // Check the whole request, not the narrow projection used by bulk arming.
        const whole = alreadyRead ? request : await requests.findOne({ ...scope, _id: requestId, "run._id": runId });
        if (!whole?.run) continue;
        const updated = { ...whole.run, taxonomyAssessmentHistory: [...(whole.run.taxonomyAssessmentHistory ?? []), orphan],
          taxonomyTarget: { ...pin, experimentId: experiment.experimentId, experimentExecutionId: experiment.execution.experimentExecutionId } };
        delete updated.taxonomyEvaluation;
        if (bsonSize({ ...whole, run: updated }) > EXPERIMENT_STORAGE_PROFILE.maxDocumentBytes) {
          throw new Error("Cannot preserve legacy taxonomy assessment: request exceeds BSON document limit");
        }
      }

      // Re-arm exactly once per pin. CAS on the observed handler and target prevents
      // a delayed publisher from clearing a subsequent claim, failure or publication.
      writes.push({ updateOne: {
        filter: {
          ...scope, _id: requestId, "run._id": runId,
          "run.taxonomyTarget": run.taxonomyTarget ?? { $exists: false },
          "run.handlerStatus.pp-taxonomy": state ?? { $exists: false },
          "run.taxonomyEvaluation": active ?? { $exists: false },
        },
        update: {
          $max: { experimentMembershipRevisionNumber: experiment.revision.revisionNumber },
          ...(orphan && { $push: { "run.taxonomyAssessmentHistory": orphan } }),
          $set: {
            "run.taxonomyTarget": { ...pin, experimentId: experiment.experimentId,
              experimentExecutionId: experiment.execution.experimentExecutionId },
            ...(matching && state?.status !== "done" && {
              "run.handlerStatus.pp-taxonomy": { status: "done", updatedAt: new Date() },
            }),
          },
          ...(!matching && { $unset: {
            "run.handlerStatus.pp-taxonomy": "", "run.taxonomyEvaluation": "", "run.taxonomyNotEvaluable": "", "run.taxonomyAssessmentCheckpoint": "",
          } }),
        },
      } });
    }
    if (writes.length) await requests.bulkWrite(writes, { ordered: false });
  }
}
