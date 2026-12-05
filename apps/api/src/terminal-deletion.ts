// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Collection, Db, Document, Filter } from "mongodb";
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

/** Count every observed conflict, but retain only bounded evidence for clients. */
export class DeletionConflicts {
  count = 0;
  readonly examples: DeletionConflict[] = [];

  add(conflict: DeletionConflict): void {
    this.count++;
    if (this.examples.length < MAX_DELETION_CONFLICTS) this.examples.push(conflict);
  }

  message(description: string): string {
    const sample = this.examples.map(c => [c.requestId, c.runId, c.reportId, c.handlerId, c.reason].filter(Boolean).join("/"));
    return `${description} (showing ${sample.length} of ${this.count} conflicts): ${sample.join("; ")}`;
  }
}

/** Keyset pages also bound the result when one request owns thousands of reports. */
export async function* deletionReportPages(reports: Collection<ReportDocument>, scope: Filter<ReportDocument>) {
  let after: string | undefined;
  for (;;) {
    const page: ReportDocument[] = await reports.find({
      ...scope, deletedAt: { $exists: false }, ...(after && { _id: { $gt: after } }),
    }, { sort: { _id: 1 }, limit: TARGET_BATCH_SIZE, projection: { _id: 1, status: 1, requestId: 1, runId: 1 } }).toArray();
    yield page;
    if (page.length < TARGET_BATCH_SIZE) return;
    after = page.at(-1)!._id;
  }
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

  readonly conflicts: DeletionConflict[];
  readonly conflictCount: number;
  constructor(summary: DeletionConflicts) {
    super(summary.message("Only terminal runs with no outstanding post-processing or report work can be deleted"));
    this.conflicts = summary.examples;
    this.conflictCount = summary.count;
  }
}

/** Inspect projected run state independently when the caller already pages every report. */
export async function collectRunDeletionConflicts(
  requests: readonly DeletionCandidate[],
  cutoff: () => Promise<Date | null>,
  conflicts: DeletionConflicts,
): Promise<void> {
  for (const request of requests) {
    if (request.deletedAt) continue;
    const identity = { requestId: request._id, runId: request.run?._id };
    if (request.experimentMembershipOperationId) {
      conflicts.add({ ...identity, reason: "membership-publication-active" });
    }
    const run = request.run;
    if (run?.status !== "done") {
      conflicts.add({ ...identity, reason: `coding-${run?.status ?? "missing"}` });
      if (!run) continue;
    }
    for (const [handlerId, handler] of Object.entries(run.handlerStatus ?? {})) {
      if (handler.status === "queued" || handler.status === "processing") {
        conflicts.add({ ...identity, handlerId, reason: `handler-${handler.status}` });
      }
    }
    if (run.postProcessorStatus === "queued" || run.postProcessorStatus === "processing") {
      conflicts.add({ ...identity, reason: `post-processing-${run.postProcessorStatus}` });
    }
    // The scheduler acknowledges the automatic report trigger only after its
    // DAG has drained and the API has durably published all matching reports.
    const epoch = run.status === "done" && !run.reportTriggerClaim && !run.reportsTriggerCompletedAt && !run.reportsTriggeredAt &&
      run.errorCode !== "cancelled-while-paused" && run.finishedAt ? await cutoff() : null;
    if (run.reportTriggerClaim || (epoch && run.finishedAt && run.finishedAt >= epoch)) {
      conflicts.add({ ...identity, reason: "report-trigger-incomplete" });
    }
    for (const reportId of run.reportPublicationIds ?? []) {
      conflicts.add({ ...identity, reportId, reason: "report-publication-active" });
    }
  }
}

/** Preflight the entire selection before membership changes or tombstones. */
export async function assertTerminalDeletion(
  requests: readonly DeletionCandidate[], reports: Collection<ReportDocument>, cutoff: () => Promise<Date | null>,
): Promise<void> {
  const conflicts = new DeletionConflicts();
  await collectRunDeletionConflicts(requests, cutoff, conflicts);
  for (let i = 0; i < requests.length; i += TARGET_BATCH_SIZE) {
    const byProject = new Map<string, string[]>();
    for (const { projectId, _id } of requests.slice(i, i + TARGET_BATCH_SIZE)) {
      if (!byProject.has(projectId)) byProject.set(projectId, []);
      byProject.get(projectId)!.push(_id);
    }
    for (const [projectId, ids] of byProject) {
      const scope: Filter<ReportDocument> = { projectId, requestId: { $in: ids }, status: { $in: ["pending", "generating"] } };
      for await (const pending of deletionReportPages(reports, scope)) {
        for (const report of pending) conflicts.add({
          requestId: report.requestId, runId: report.runId, reportId: report._id, reason: `report-${report.status}`,
        });
      }
    }
  }
  if (conflicts.count) throw new TerminalDeletionError(conflicts);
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
