// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import {
  ExperimentStore, inspectExecutionAssessment, pendingTaxonomyReadout, taxonomyExecutionFilter, taxonomyOutputEligibility,
  type ExperimentCollections, type RequestDocument, type RunHistoryDocument, type TaxonomyReadoutJob, type TaxonomyAtifHandler,
} from "shared";
import type { Collection } from "mongodb";

/** Initial generation is readiness-driven; an absent job is the atomic admission condition. */
export async function scheduleInitialTaxonomyReadout(
  collections: ExperimentCollections,
  requests: Collection<RequestDocument>,
  history: Collection<RunHistoryDocument>,
  projectId: string,
  experimentId: string,
  atifHandler?: TaxonomyAtifHandler,
): Promise<TaxonomyReadoutJob | undefined> {
  const store = new ExperimentStore(collections);
  const experiment = await store.get(projectId, experimentId);
  if (!experiment || experiment.execution.frozenAt || experiment.execution.rollover ||
      !taxonomyOutputEligibility(experiment.execution).summary || experiment.execution.taxonomyReadout) return;
  const execution = experiment.execution;
  const pin = execution.taxonomy!;
  const job: TaxonomyReadoutJob = { type: "taxonomy-readout", projectId, experimentId,
    experimentExecutionId: execution.experimentExecutionId, taxonomyRevisionId: pin.taxonomyRevisionId,
    vectorFingerprint: execution.vectorFingerprint, claimToken: randomUUID() };
  let seen = 0;
  for await (const page of store.iterateExecutionRequestPages(job, 16, true)) {
    seen += page.length;
    if (!page.length || page.length > 16 || seen > execution.requests.entryCount) throw new Error("Invalid taxonomy readiness vector");
    const current = new Map((await requests.find({ projectId, _id: { $in: page.map(pair => pair.requestId) } }, {
      projection: { "run._id": 1, "run.status": 1, "run.error": 1, "run.errorCode": 1, "run.handlerStatus": 1, "run.taxonomyTarget": 1,
        "run.taxonomyEvaluation": 1, "run.taxonomyNotEvaluable": 1, "run.taxonomyAssessmentHistory": 1 },
    }).toArray()).map(row => [row._id, row]));
    const archived = page.filter(pair => current.get(pair.requestId)?.run?._id !== pair.runId);
    const historical = new Map((archived.length ? await history.find({
      projectId, $or: archived.map(pair => ({ requestId: pair.requestId, _id: pair.runId })),
    }, { projection: { requestId: 1, status: 1, error: 1, errorCode: 1, handlerStatus: 1, taxonomyTarget: 1,
      taxonomyEvaluation: 1, taxonomyNotEvaluable: 1, taxonomyAssessmentHistory: 1 } }).toArray() : []).map(row => [row._id, row]));
    for (const pair of page) {
      const live = current.get(pair.requestId)?.run?._id === pair.runId;
      const historicalRun = historical.get(pair.runId);
      const exact = live ? current.get(pair.requestId)?.run : historicalRun?.requestId === pair.requestId ? historicalRun : undefined;
      const inspected = inspectExecutionAssessment(exact, live, pin, experimentId,
        execution.experimentExecutionId, pair.taxonomyOutcome, atifHandler);
      // Reconciliation must bind legacy results before admission. Only a selected
      // assessment carries the provenance needed to reuse an earlier consumer's result.
      if (inspected.state === "pending" || (inspected.state === "completed" && !("entry" in inspected))) return;
    }
  }
  if (seen !== execution.requests.entryCount) throw new Error("Incomplete taxonomy readiness vector");
  const now = new Date();
  const ref = { status: "processing" as const, experimentExecutionId: job.experimentExecutionId,
    taxonomyRevisionId: job.taxonomyRevisionId, vectorFingerprint: job.vectorFingerprint,
    claimToken: job.claimToken, updatedAt: now };
  const updated = await collections.experiments.updateOne({
    ...taxonomyExecutionFilter(job), "execution.version": execution.version,
    "execution.taxonomyReadout": { $exists: false },
  }, { $set: { "execution.taxonomyReadout": ref, "execution.updatedAt": now, updatedAt: now },
    $inc: { "execution.version": 1, stateVersion: 1 } });
  return updated.matchedCount === 1 ? pendingTaxonomyReadout({ ...experiment, execution: { ...execution, taxonomyReadout: ref } }) : undefined;
}
