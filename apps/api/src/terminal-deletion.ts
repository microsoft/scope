// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Collection, Db, Document } from "mongodb";
import type { ReportDocument, RequestDocument, RunState } from "shared";

type FenceRunKeys = "_id" | "status" | "handlerStatus" | "postProcessorStatus" | "reportsTriggeredAt"
  | "reportsTriggerCompletedAt" | "reportPublicationIds" | "reportPublicationVersion" | "finishedAt" | "reportTriggerClaim" | "errorCode";
export type DeletionCandidate = Pick<RequestDocument, "_id" | "projectId" | "experimentId" | "deletedAt" | "experimentMembershipOperationId" | "lastDeletionOperationId" | "retryReservation">
  & { run?: Pick<RunState, FenceRunKeys> };

export const terminalDeletionProjection = {
  _id: 1, projectId: 1, experimentId: 1, deletedAt: 1, experimentMembershipOperationId: 1,
  "run._id": 1, "run.status": 1, "run.handlerStatus": 1, "run.postProcessorStatus": 1,
  "run.reportsTriggeredAt": 1, "run.reportsTriggerCompletedAt": 1, "run.reportPublicationIds": 1,
  "run.reportPublicationVersion": 1,
  "run.finishedAt": 1, "run.reportTriggerClaim": 1, "run.errorCode": 1, lastDeletionOperationId: 1, retryReservation: 1,
} satisfies Record<Exclude<keyof DeletionCandidate, "run"> | `run.${FenceRunKeys}`, 1>;

/** Exact work identities preventing a visibility-only delete. */
export interface DeletionConflict {
  requestId?: string;
  runId?: string;
  reportId?: string;
  handlerId?: string;
  reason: string;
}

export const MAX_DELETION_CONFLICTS = 32;
export const TARGET_BATCH_SIZE = 500;

/** Both thin clients display the server's error text; include the bounded exact-identity sample there too. */
export function deletionMessage(message: string, conflicts: readonly DeletionConflict[]): string {
  const sample = conflicts.slice(0, MAX_DELETION_CONFLICTS).map(c =>
    [c.requestId, c.runId, c.reportId, c.handlerId, c.reason].filter(Boolean).join("/"));
  return sample.length ? `${message}${sample.length === MAX_DELETION_CONFLICTS ? " (first 32 conflicts)" : ""}: ${sample.join("; ")}` : message;
}

/** Lazy per-preflight snapshot: historical/acknowledged runs need no service reads. */
export function triggerCutoff(db: Db): () => Promise<Date | null> {
  let pending: Promise<Date | null> | undefined;
  return () => pending ??= (async () => {
    const services = db.collection<{ _id: string; type?: string; finishedAtFrom?: Date }>("services");
    if (!await services.findOne({ type: "post-process-handler" }, { projection: { _id: 1 } })) return null;
    const epoch = await services.findOne({ _id: "dag-report-cutover" }, { projection: { finishedAtFrom: 1 } });
    if (!(epoch?.finishedAtFrom instanceof Date) || !Number.isFinite(epoch.finishedAtFrom.getTime())) {
      throw new Error("Missing DAG report cutover; verify migration 038");
    }
    return epoch.finishedAtFrom;
  })();
}

export class TerminalDeletionError extends Error {
  readonly status = 409;
  readonly code = "deletion-work-active";

  constructor(readonly conflicts: DeletionConflict[]) {
    super(deletionMessage("Only terminal runs with no outstanding post-processing or report work can be deleted", conflicts));
  }
}

/** Inspect projected run state independently when the caller already pages every report. */
export async function runDeletionConflicts(
  requests: readonly DeletionCandidate[],
  cutoff: () => Promise<Date | null>,
): Promise<DeletionConflict[]> {
  const conflicts: DeletionConflict[] = [];
  for (const request of requests) {
    if (conflicts.length >= MAX_DELETION_CONFLICTS) break;
    if (request.deletedAt) continue;
    const identity = { requestId: request._id, runId: request.run?._id };
    const run = request.run;
    if (run?.status !== "done") {
      conflicts.push({ ...identity, reason: `coding-${run?.status ?? "missing"}` });
      continue;
    }
    for (const [handlerId, handler] of Object.entries(run.handlerStatus ?? {})) {
      if (conflicts.length >= MAX_DELETION_CONFLICTS) break;
      if (handler.status === "queued" || handler.status === "processing") {
        conflicts.push({ ...identity, handlerId, reason: `handler-${handler.status}` });
      }
    }
    if (run.postProcessorStatus === "queued" || run.postProcessorStatus === "processing") {
      conflicts.push({ ...identity, reason: `post-processing-${run.postProcessorStatus}` });
    }
    // The scheduler acknowledges the automatic report trigger only after its
    // DAG has drained and the API has durably published all matching reports.
    const epoch = !run.reportTriggerClaim && !run.reportsTriggerCompletedAt && !run.reportsTriggeredAt &&
      run.errorCode !== "cancelled-while-paused" && run.finishedAt ? await cutoff() : null;
    if (run.reportTriggerClaim || (epoch && run.finishedAt && run.finishedAt >= epoch)) {
      conflicts.push({ ...identity, reason: "report-trigger-incomplete" });
    }
    for (const reportId of run.reportPublicationIds ?? []) {
      if (conflicts.length >= MAX_DELETION_CONFLICTS) break;
      conflicts.push({ ...identity, reportId, reason: "report-publication-active" });
    }
    if (request.experimentMembershipOperationId) {
      conflicts.push({ ...identity, reason: "membership-publication-active" });
    }
  }
  return conflicts.slice(0, MAX_DELETION_CONFLICTS);
}

/** Preflight the entire selection before membership changes or tombstones. */
export async function assertTerminalDeletion(
  requests: readonly DeletionCandidate[], reports: Collection<ReportDocument>, cutoff: () => Promise<Date | null>,
): Promise<void> {
  const conflicts = await runDeletionConflicts(requests, cutoff);
  const byProject = new Map<string, string[]>();
  for (const { projectId, _id } of requests) {
    if (!byProject.has(projectId)) byProject.set(projectId, []);
    byProject.get(projectId)!.push(_id);
  }
  for (const [projectId, ids] of byProject) {
    for (let i = 0; i < ids.length && conflicts.length < MAX_DELETION_CONFLICTS; i += TARGET_BATCH_SIZE) {
      const pending = await reports.find({
        projectId, requestId: { $in: ids.slice(i, i + TARGET_BATCH_SIZE) },
        deletedAt: { $exists: false }, status: { $in: ["pending", "generating"] },
      }, { projection: { _id: 1, requestId: 1, runId: 1, status: 1 }, limit: MAX_DELETION_CONFLICTS - conflicts.length }).toArray();
      for (const report of pending) conflicts.push({
        requestId: report.requestId, runId: report.runId, reportId: report._id, reason: `report-${report.status}`,
      });
    }
  }
  if (conflicts.length > 0) throw new TerminalDeletionError(conflicts.slice(0, MAX_DELETION_CONFLICTS));
}

/** Compare exact work state without copying large artifact/turn payloads into
 * the write command. Retry and publication/handler claims share these fields. */
export function terminalDeletionFilter(request: DeletionCandidate): Document {
  return {
    _id: request._id,
    projectId: request.projectId,
    deletedAt: { $exists: false },
    "run._id": request.run?._id,
    "run.status": "done",
    "run.handlerStatus": request.run?.handlerStatus ?? { $exists: false },
    "run.postProcessorStatus": request.run?.postProcessorStatus ?? { $exists: false },
    "run.reportsTriggeredAt": request.run?.reportsTriggeredAt ?? { $exists: false },
    "run.reportsTriggerCompletedAt": request.run?.reportsTriggerCompletedAt ?? { $exists: false },
    "run.reportTriggerClaim": { $exists: false },
    "run.finishedAt": request.run?.finishedAt ?? { $exists: false },
    "run.errorCode": request.run?.errorCode ?? { $exists: false },
    "run.reportPublicationIds": request.run?.reportPublicationIds ?? { $exists: false },
    "run.reportPublicationVersion": request.run?.reportPublicationVersion ?? { $exists: false },
    experimentMembershipOperationId: { $exists: false },
  };
}
