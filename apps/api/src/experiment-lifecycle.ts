// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import type { Collection, Db, Document, Filter } from "mongodb";
import {
  ExperimentLifecycleTargetStore,
  ExperimentStore,
  FixedPayloadStore,
  fingerprintExperimentPayload,
  type ExperimentDocument,
  type ExperimentExecutionHistoryDocument,
  type ExperimentLifecycleBlocker,
  type ExperimentLifecycleState,
  type ExperimentLifecycleTarget,
  type ReportDocument,
  type RequestDocument,
} from "shared";
import { currentReadiness } from "./experiment-coordinator.js";
import {
  assertTerminalDeletion,
  runDeletionConflicts,
  deletionMessage,
  MAX_DELETION_CONFLICTS,
  TARGET_BATCH_SIZE,
  terminalDeletionProjection,
  triggerCutoff,
  terminalDeletionFilter,
  TerminalDeletionError,
  type DeletionConflict,
} from "./terminal-deletion.js";

export class ExperimentLifecycleError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409,
    readonly code: string,
    readonly lifecycle?: ExperimentLifecycleState,
    readonly conflicts?: DeletionConflict[],
  ) {
    super(message);
  }
}

export interface ExperimentLifecycleCollections {
  db: Db;
  requests: Collection<RequestDocument>;
  reports: Collection<ReportDocument>;
  experiments: Collection<ExperimentDocument>;
  executions: Collection<ExperimentExecutionHistoryDocument>;
  chunks: Collection<Document>;
}

function batches<T>(values: readonly T[]): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += TARGET_BATCH_SIZE) {
    result.push(values.slice(index, index + TARGET_BATCH_SIZE));
  }
  return result;
}

/** Bound the command as well as the result; a limit alone doesn't bound a 250k-ID $in. */
async function selected<T extends { _id: string }>(
  col: Collection<T>, ids: readonly string[], filter: Document, projection: Document,
  limit = TARGET_BATCH_SIZE,
): Promise<T[]> {
  const rows: T[] = [];
  if (limit <= 0) return rows;
  for (const batch of batches(ids)) {
    const page = await col.find<T>({ ...filter, _id: { $in: batch } } as Filter<T>,
      { projection, limit: limit - rows.length }).toArray();
    rows.push(...page);
    if (rows.length >= limit) break;
  }
  return rows;
}

function lifecycleCounts(targets: readonly ExperimentLifecycleTarget[]) {
  return {
    expectedRequests: targets.filter((target) => target.kind === "request").length,
    completedRequests: 0,
    expectedReports: targets.filter((target) => target.kind === "report").length,
    completedReports: 0,
  };
}

export class ExperimentLifecycleCoordinator {
  private readonly store: ExperimentStore;
  private readonly targetStore: ExperimentLifecycleTargetStore;
  private readonly payloads: FixedPayloadStore;

  constructor(private readonly collections: ExperimentLifecycleCollections) {
    this.store = new ExperimentStore({
      experiments: collections.experiments,
      executions: collections.executions,
      chunks: collections.chunks,
    });
    this.targetStore = new ExperimentLifecycleTargetStore(collections.chunks);
    this.payloads = new FixedPayloadStore(collections.chunks);
  }

  async startDelete(
    projectId: string,
    experimentId: string,
    now = new Date(),
  ): Promise<ExperimentDocument> {
    const current = await this.store.getIncludingDeleted(projectId, experimentId);
    if (!current) {
      throw new ExperimentLifecycleError(
        `Experiment ${experimentId} was not found`,
        404,
        "experiment-not-found",
      );
    }
    if (
      current.lifecycle?.phase === "deleting" ||
      current.lifecycle?.phase === "deleted"
    ) {
      return this.repair(projectId, experimentId);
    }
    if (current.lifecycle?.phase === "restoring") {
      throw new ExperimentLifecycleError(
        "Experiment restore is already active",
        409,
        "experiment-lifecycle-conflict",
        current.lifecycle,
      );
    }
    if (
      current.execution.rollover ||
      current.execution.requestStateUpdate ||
      (current.execution.frozenAt && !current.execution.discardedAt)
    ) {
      throw new ExperimentLifecycleError(
        "Experiment publication is active",
        409,
        "experiment-mutation-active",
        current.lifecycle,
      );
    }
    if (current.deletedAt) {
      throw new ExperimentLifecycleError(
        "Deleted Experiment has no recoverable lifecycle",
        409,
        "experiment-lifecycle-conflict",
      );
    }

    const requestVector = await this.payloads.readRequests(
      {
        projectId,
        experimentId,
        ownerId: current.execution.experimentExecutionId,
        generation: current.execution.attemptNumber,
      },
      current.execution.requests,
    );
    const conflicts: DeletionConflict[] = [];
    const readiness = currentReadiness(current);
    if (!["empty", "done", "failed"].includes(readiness)) {
      conflicts.push({ reason: `experiment-${readiness}` });
    }
    for (const [handlerId, handler] of Object.entries(
      current.execution.handlerSummary,
    )) {
      if (conflicts.length >= MAX_DELETION_CONFLICTS) break;
      if (handler.status === "queued" || handler.status === "processing") {
        conflicts.push({ handlerId, reason: `handler-${handler.status}` });
      }
    }
    for (const [handlerId, report] of Object.entries(
      current.execution.reportTemplates ?? {},
    )) {
      if (conflicts.length >= MAX_DELETION_CONFLICTS) break;
      if (["waiting", "queued", "processing"].includes(report.status)) {
        conflicts.push({
          handlerId,
          reportId: report.report?.reportId,
          reason: `report-template-${report.status}`,
        });
      }
    }
    const targets: ExperimentLifecycleTarget[] = [];
    const reportIds = new Set<string>();
    const cutoff = triggerCutoff(this.collections.db);
    // Keep only IDs for the immutable target snapshot, never full run/report documents.
    const collectReports = async (scope: Filter<ReportDocument>) => {
      let after: string | undefined;
      while (conflicts.length < MAX_DELETION_CONFLICTS) {
        const page: ReportDocument[] = await this.collections.reports.find({
          projectId, deletedAt: { $exists: false }, ...scope, ...(after && { _id: { $gt: after } }),
        }, { sort: { _id: 1 }, limit: TARGET_BATCH_SIZE, projection: { _id: 1, status: 1, requestId: 1, runId: 1 } }).toArray();
        for (const report of page) {
          if (conflicts.length >= MAX_DELETION_CONFLICTS) break;
          reportIds.add(report._id);
          if (report.status === "pending" || report.status === "generating") {
            conflicts.push({ reportId: report._id, requestId: report.requestId, runId: report.runId, reason: `report-${report.status}` });
          }
        }
        if (page.length < TARGET_BATCH_SIZE) break;
        after = page.at(-1)!._id;
      }
    };
    for (const batch of batches(requestVector)) {
      if (conflicts.length >= MAX_DELETION_CONFLICTS) break;
      const ids = batch.map(member => member.requestId);
      const rows = await selected(this.collections.requests, ids, { projectId }, terminalDeletionProjection);
      const byId = new Map(rows.map(row => [row._id, row]));
      for (const { requestId, runId } of batch) {
        if (conflicts.length >= MAX_DELETION_CONFLICTS) break;
        const row = byId.get(requestId);
        if (!row || row.experimentId !== experimentId) conflicts.push({ requestId, runId, reason: "member-missing-or-reassigned" });
        else if (!row.deletedAt) {
          if (row.run?._id !== runId) conflicts.push({ requestId, runId, reason: "run-changed" });
          targets.push({ kind: "request", id: requestId });
          // A retry reserves the child BEFORE authorizing against the root. Revoke
          // an observed reservation; if it already swapped, this snapshot is stale.
          if (row.retryReservation && !(await this.collections.requests.updateOne({
            _id: requestId, projectId, experimentId, "run._id": runId, retryReservation: row.retryReservation,
          }, { $unset: { retryReservation: "" } })).matchedCount) {
            conflicts.push({ requestId, runId, reason: "retry-contention" });
          }
        }
      }
      conflicts.push(...await runDeletionConflicts(rows, cutoff));
      await collectReports({ requestId: { $in: ids } });
    }
    await collectReports({ experimentId });
    if (conflicts.length > 0) {
      throw new ExperimentLifecycleError(
        deletionMessage("Experiment has unfinished work or its exact member attempts changed", conflicts),
        409,
        "experiment-deletion-work-active",
        undefined,
        conflicts.slice(0, MAX_DELETION_CONFLICTS),
      );
    }
    for (const id of reportIds) targets.push({ kind: "report", id });
    const operationId = randomUUID();
    const targetFingerprint = fingerprintExperimentPayload(targets);
    const buildLifecycle = (
      payload: ExperimentLifecycleState["targets"],
    ): ExperimentLifecycleState => ({
      operationId,
      phase: "deleting",
      stateVersion: 1,
      targets: payload,
      targetFingerprint,
      progress: lifecycleCounts(targets),
      blocking: [],
      deleteRequestedAt: now,
    });
    const payload = await this.targetStore.prepare({
      projectId,
      experimentId,
      operationId,
      targets,
      inlineDocument: (candidate) => ({
        ...current,
        lifecycle: buildLifecycle(candidate),
      }),
      now,
    });
    const lifecycle = buildLifecycle(payload);
    const claimed = await this.collections.experiments.findOneAndUpdate(
      {
        _id: experimentId,
        projectId,
        stateVersion: current.stateVersion,
        "execution.experimentExecutionId": current.execution.experimentExecutionId,
        "execution.version": current.execution.version,
        "execution.rollover": { $exists: false },
        "execution.requestStateUpdate": { $exists: false },
        lifecycle: { $exists: false },
        deletedAt: { $exists: false },
      } as Document,
      {
        $set: {
          lifecycle,
          "execution.frozenAt": current.execution.frozenAt ?? now,
          "execution.updatedAt": now,
          updatedAt: now,
        },
        $inc: {
          stateVersion: 1,
          "execution.version": 1,
        },
      } as Document,
      { returnDocument: "after" },
    );
    if (!claimed) {
      await this.targetStore.discard(payload);
      const raced = await this.store.getIncludingDeleted(projectId, experimentId);
      if (
        raced?.lifecycle?.phase === "deleting" ||
        raced?.lifecycle?.phase === "deleted"
      ) {
        return this.repair(projectId, experimentId);
      }
      throw new ExperimentLifecycleError(
        "Experiment lifecycle changed before deletion could start",
        409,
        "experiment-lifecycle-contention",
        raced?.lifecycle,
      );
    }
    return claimed;
  }

  async startRestore(
    projectId: string,
    experimentId: string,
    now = new Date(),
  ): Promise<ExperimentDocument> {
    const current = await this.store.getIncludingDeleted(projectId, experimentId);
    if (!current) {
      throw new ExperimentLifecycleError(
        `Experiment ${experimentId} was not found`,
        404,
        "experiment-not-found",
      );
    }
    if (
      current.execution.rollover ||
      current.execution.requestStateUpdate ||
      (!current.lifecycle && current.execution.frozenAt && !current.execution.discardedAt)
    ) {
      throw new ExperimentLifecycleError(
        "Experiment publication is active",
        409,
        "experiment-mutation-active",
        current.lifecycle,
      );
    }
    if (!current.deletedAt && !current.lifecycle) return current;
    if (current.lifecycle?.phase === "restoring") {
      return current.lifecycle.targets.entryCount <= TARGET_BATCH_SIZE
        ? this.repair(projectId, experimentId)
        : current;
    }
    const undoPartialDelete = current.lifecycle?.phase === "deleting" && current.lifecycle.blocking.length > 0;
    if (!current.lifecycle || (current.lifecycle.phase !== "deleted" && !undoPartialDelete)) {
      throw new ExperimentLifecycleError(
        "Only a deleted Experiment or a blocked deletion can be restored",
        409,
        "experiment-lifecycle-conflict",
        current.lifecycle,
      );
    }
    const updated = await this.collections.experiments.findOneAndUpdate(
      {
        _id: experimentId,
        projectId,
        stateVersion: current.stateVersion,
        "execution.experimentExecutionId": current.execution.experimentExecutionId,
        "execution.version": current.execution.version,
        "execution.rollover": { $exists: false },
        "execution.requestStateUpdate": { $exists: false },
        "lifecycle.operationId": current.lifecycle.operationId,
        "lifecycle.phase": current.lifecycle.phase,
      } as Document,
      {
        $set: {
          "lifecycle.phase": "restoring",
          ...(undoPartialDelete && { "lifecycle.undoPartialDelete": true }),
          "lifecycle.restoreRequestedAt": now,
          "lifecycle.blocking": [],
          "lifecycle.progress.completedRequests": 0,
          "lifecycle.progress.completedReports": 0,
          updatedAt: now,
        },
        $inc: { stateVersion: 1, "lifecycle.stateVersion": 1 },
      } as Document,
      { returnDocument: "after" },
    );
    if (!updated) {
      const raced = await this.store.getIncludingDeleted(projectId, experimentId);
      if (raced && !raced.deletedAt && !raced.lifecycle) return raced;
      if (raced?.lifecycle?.phase === "restoring") {
        return this.repair(projectId, experimentId);
      }
      throw new ExperimentLifecycleError(
        "Experiment lifecycle changed before restore could start",
        409,
        "experiment-lifecycle-contention",
        raced?.lifecycle,
      );
    }
    return updated.lifecycle!.targets.entryCount <= TARGET_BATCH_SIZE
      ? this.repair(projectId, experimentId)
      : updated;
  }

  async repair(
    projectId: string,
    experimentId: string,
  ): Promise<ExperimentDocument> {
    const current = await this.store.getIncludingDeleted(projectId, experimentId);
    if (current && !current.lifecycle && !current.deletedAt) return current;
    if (!current?.lifecycle) {
      throw new ExperimentLifecycleError(
        `Experiment ${experimentId} has no lifecycle operation`,
        current ? 409 : 404,
        current ? "experiment-lifecycle-inactive" : "experiment-not-found",
      );
    }
    if (current.lifecycle.phase === "deleted") {
      return current;
    }
    const targets = await this.targetStore.read({
      projectId,
      experimentId,
      operationId: current.lifecycle.operationId,
      payload: current.lifecycle.targets,
    });
    const requests = targets
      .filter((target) => target.kind === "request")
      .map((target) => target.id);
    const reports = targets
      .filter((target) => target.kind === "report")
      .map((target) => target.id);
    if (current.lifecycle.phase === "deleting") {
      const blocking = await this.deleteTargets(current, requests, reports);
      return this.finishDelete(current, requests, reports, blocking);
    }
    await this.restoreTargets(current, requests, reports);
    return this.finishRestore(current, requests, reports);
  }

  async repairActive(limit = 30): Promise<number> {
    const roots = await this.collections.experiments
      .find({
        "lifecycle.phase": { $in: ["deleting", "restoring"] },
      } as Document)
      .sort({ updatedAt: 1 })
      .limit(limit)
      .project({ _id: 1, projectId: 1 })
      .toArray();
    for (const root of roots) {
      try {
        await this.repair(root.projectId, root._id);
      } catch (error) {
        console.error(
          `[experiment-lifecycle] Failed to repair ${root.projectId}/${root._id}:`,
          error,
        );
      }
    }
    return roots.length;
  }

  /** CAS losers may follow the same operation or its completed active result,
   * never a later delete/restore intent that reused this Experiment ID. */
  private async resume(current: ExperimentDocument): Promise<ExperimentDocument> {
    const latest = await this.store.getIncludingDeleted(
      current.projectId,
      current.experimentId,
    );
    if (!latest) {
      throw new ExperimentLifecycleError(
        "Experiment disappeared during lifecycle repair",
        404,
        "experiment-not-found",
      );
    }
    if (
      current.lifecycle?.phase === "restoring" &&
      !latest.lifecycle &&
      !latest.deletedAt &&
      !latest.execution.rollover &&
      !latest.execution.requestStateUpdate &&
      !latest.execution.frozenAt
    ) {
      return latest;
    }
    if (
      current.lifecycle?.phase === "deleting" &&
      latest.lifecycle?.phase === "deleted" &&
      latest.lifecycle.operationId === current.lifecycle.operationId
    ) {
      return latest;
    }
    if (
      latest.lifecycle?.operationId !== current.lifecycle?.operationId ||
      latest.lifecycle?.phase !== current.lifecycle?.phase
    ) {
      throw new ExperimentLifecycleError(
        "A different lifecycle intent won the completion race",
        409,
        "experiment-lifecycle-conflict",
        latest.lifecycle,
      );
    }
    return this.repair(current.projectId, current.experimentId);
  }

  private async deleteTargets(
    experiment: ExperimentDocument,
    requestIds: readonly string[],
    reportIds: readonly string[],
  ): Promise<ExperimentLifecycleBlocker[]> {
    const provenance = {
      kind: "experiment" as const,
      experimentId: experiment.experimentId,
      operationId: experiment.lifecycle!.operationId,
    };
    const now = new Date();
    // Revalidate after the execution freeze. Accepted cascades skip their own
    // tombstones; concurrent retries/claims become repairable exact-ID blockers.
    const active = await selected(this.collections.requests, requestIds, {
      projectId: experiment.projectId,
      experimentId: experiment.experimentId,
      deletedAt: { $exists: false },
    }, terminalDeletionProjection);
    const vector = active.length === 0
      ? []
      : await this.payloads.readRequests({
          projectId: experiment.projectId,
          experimentId: experiment.experimentId,
          ownerId: experiment.execution.experimentExecutionId,
          generation: experiment.execution.attemptNumber,
        }, experiment.execution.requests);
    const exactRuns = new Map(
      vector.map((member) => [member.requestId, member.runId]),
    );
    const eligible: RequestDocument[] = [];
    const blocking: ExperimentLifecycleBlocker[] = [];
    for (const request of active) {
      if (request.lastDeletionOperationId === provenance.operationId) continue;
      if (exactRuns.get(request._id) !== request.run?._id) {
        blocking.push({
          kind: "request",
          id: request._id,
          reason: "target-conflict",
          error: "Exact run changed after deletion preflight",
        });
        continue;
      }
      eligible.push(request);
    }
    try {
      await assertTerminalDeletion(eligible, this.collections.reports, triggerCutoff(this.collections.db));
    } catch (error) {
      if (!(error instanceof TerminalDeletionError)) throw error;
      eligible.length = 0;
      for (const conflict of error.conflicts) blocking.push({
        kind: conflict.reportId ? "report" : "request", id: conflict.reportId ?? conflict.requestId!,
        reason: "target-conflict", error: conflict.reason,
      });
    }
    const pendingReports = await selected(this.collections.reports, reportIds, {
      projectId: experiment.projectId,
      deletedAt: { $exists: false },
      status: { $nin: ["pending", "generating"] },
    }, { _id: 1, lastDeletionOperationId: 1 });
    // A delayed repair must not tombstone children after another repair has
    // completed this delete and restored them. Per-child operation fences also
    // cover completion between this root check and the guarded child writes.
    const intent = await this.collections.experiments.findOne({
      _id: experiment.experimentId,
      projectId: experiment.projectId,
      "lifecycle.operationId": provenance.operationId,
      "lifecycle.phase": "deleting",
    } as Document, { projection: { _id: 1 } });
    if (!intent) {
      throw new ExperimentLifecycleError(
        "Deletion intent changed before child writes",
        409,
        "experiment-lifecycle-conflict",
      );
    }
    for (const requests of batches(eligible)) {
      await this.collections.requests.updateMany(
        {
          $or: requests.map((request) => ({
            ...terminalDeletionFilter(request),
            lastDeletionOperationId: request.lastDeletionOperationId ?? { $exists: false },
          })),
          experimentId: experiment.experimentId,
        } as Document,
        { $set: {
          deletedAt: now,
          deletionProvenance: provenance,
          lastDeletionOperationId: provenance.operationId,
        } } as Document,
      );
    }
    for (const reports of batches(pendingReports.filter((report) =>
      report.lastDeletionOperationId !== provenance.operationId,
    ))) {
      await this.collections.reports.updateMany(
        {
          $or: reports.map((report) => ({
            _id: report._id,
            lastDeletionOperationId: report.lastDeletionOperationId ?? { $exists: false },
          })),
          projectId: experiment.projectId,
          deletedAt: { $exists: false },
          status: { $nin: ["pending", "generating"] },
        } as Document,
        { $set: {
          deletedAt: now,
          deletionProvenance: provenance,
          lastDeletionOperationId: provenance.operationId,
        } } as Document,
      );
    }
    return blocking;
  }

  private async restoreTargets(
    experiment: ExperimentDocument,
    requestIds: readonly string[],
    reportIds: readonly string[],
  ): Promise<void> {
    const filter = {
      kind: "experiment",
      experimentId: experiment.experimentId,
      operationId: experiment.lifecycle!.operationId,
    };
    const requestTargets = await selected(this.collections.requests, requestIds, {
      projectId: experiment.projectId,
      deletionProvenance: filter,
    }, { _id: 1 });
    for (const ids of batches(requestTargets.map((request) => request._id))) {
      await this.collections.requests.updateMany(
        {
          _id: { $in: ids },
          projectId: experiment.projectId,
          deletionProvenance: filter,
        } as Document,
        { $unset: { deletedAt: "", deletionProvenance: "" } } as Document,
      );
    }
    const reportTargets = await selected(this.collections.reports, reportIds, {
      projectId: experiment.projectId,
      deletionProvenance: filter,
    }, { _id: 1 });
    for (const ids of batches(reportTargets.map((report) => report._id))) {
      await this.collections.reports.updateMany(
        {
          _id: { $in: ids },
          projectId: experiment.projectId,
          deletionProvenance: filter,
        } as Document,
        { $unset: { deletedAt: "", deletionProvenance: "" } } as Document,
      );
    }
    if (experiment.lifecycle!.undoPartialDelete) {
      // Unlike a completed delete, this snapshot includes active targets a delayed
      // deleter already read but hasn't tombstoned. Fence them before reopening the root.
      const fenceUntouched = async <T extends RequestDocument | ReportDocument>(col: Collection<T>, ids: readonly string[], remaining: number) => {
        const scope = { projectId: experiment.projectId, deletedAt: { $exists: false }, deletionProvenance: { $exists: false } };
        const rows = await selected(col, ids, { ...scope, lastDeletionOperationId: { $ne: filter.operationId } },
          { _id: 1, lastDeletionOperationId: 1 }, remaining);
        if (!rows.length) return;
        if (!await this.collections.experiments.findOne({
          _id: experiment._id, projectId: experiment.projectId, "lifecycle.phase": "restoring",
          "lifecycle.operationId": filter.operationId, "lifecycle.undoPartialDelete": true,
        }, { projection: { _id: 1 } })) return;
        await col.updateMany({ ...scope, $or: rows.map(row => ({
          _id: row._id, lastDeletionOperationId: row.lastDeletionOperationId ?? { $exists: false },
        })) } as Filter<T>, { $set: { lastDeletionOperationId: filter.operationId } } as Document);
      };
      await fenceUntouched(this.collections.requests, requestIds, TARGET_BATCH_SIZE - requestTargets.length);
      await fenceUntouched(this.collections.reports, reportIds, TARGET_BATCH_SIZE - reportTargets.length);
    }
  }

  private async targetState(
    experiment: ExperimentDocument,
    requestIds: readonly string[],
    reportIds: readonly string[],
    restoring: boolean,
  ): Promise<{
    completedRequests: number;
    completedReports: number;
    blocking: ExperimentLifecycleBlocker[];
  }> {
    const provenance = {
      kind: "experiment",
      experimentId: experiment.experimentId,
      operationId: experiment.lifecycle!.operationId,
    };
    const blockers: ExperimentLifecycleBlocker[] = [];
    const inspect = (
      kind: "request" | "report",
      ids: readonly string[],
      docs: Document[],
    ): number => {
      const byId = new Map(
        docs.flatMap((doc) =>
          typeof doc._id === "string" ? [[doc._id, doc] as const] : [],
        ),
      );
      let completed = 0;
      for (const id of ids) {
        const doc = byId.get(id);
        if (!doc) {
          if (blockers.length < MAX_DELETION_CONFLICTS) blockers.push({ kind, id, reason: "target-missing" });
          continue;
        }
        const ownsDeletion =
          doc.deletionProvenance !== undefined &&
          fingerprintExperimentPayload(doc.deletionProvenance) ===
            fingerprintExperimentPayload(provenance);
        const done = restoring
          ? (Boolean(doc.deletedAt) && !ownsDeletion) ||
            (!doc.deletedAt && doc.deletionProvenance === undefined &&
              (!experiment.lifecycle!.undoPartialDelete || doc.lastDeletionOperationId === provenance.operationId))
          : Boolean(doc.deletedAt && ownsDeletion);
        if (done) {
          completed += 1;
        } else {
          if (blockers.length < MAX_DELETION_CONFLICTS) blockers.push({ kind, id, reason: "target-conflict" });
        }
      }
      return completed;
    };
    const projection = { _id: 1, deletedAt: 1, deletionProvenance: 1, lastDeletionOperationId: 1 };
    let completedRequests = 0, completedReports = 0;
    for (const ids of batches(requestIds)) {
      completedRequests += inspect("request", ids, await selected(this.collections.requests, ids, { projectId: experiment.projectId }, projection));
    }
    for (const ids of batches(reportIds)) {
      completedReports += inspect("report", ids, await selected(this.collections.reports, ids, { projectId: experiment.projectId }, projection));
    }
    return { completedRequests, completedReports, blocking: blockers };
  }

  private async finishDelete(
    current: ExperimentDocument,
    requestIds: readonly string[],
    reportIds: readonly string[],
    blocking: ExperimentLifecycleBlocker[] = [],
  ): Promise<ExperimentDocument> {
    const state = await this.targetState(current, requestIds, reportIds, false);
    state.blocking.push(...blocking);
    // Cross-document publication is not a transaction. A report published
    // after preflight must be surfaced, never silently excluded from the cascade.
    if (state.completedRequests === requestIds.length && state.completedReports === reportIds.length) {
      const scopes = [{ experimentId: current.experimentId }, ...batches(requestIds).map(ids => ({ requestId: { $in: ids } }))];
      for (const scope of scopes) {
        if (state.blocking.length >= MAX_DELETION_CONFLICTS) break;
        const remaining = await this.collections.reports.find({
          projectId: current.projectId, deletedAt: { $exists: false }, ...scope,
        }, { projection: { _id: 1 }, limit: MAX_DELETION_CONFLICTS - state.blocking.length }).toArray();
        for (const report of remaining) state.blocking.push({
          kind: "report", id: report._id, reason: "target-conflict", error: "Report remains active after deletion preflight",
        });
      }
    }
    state.blocking = state.blocking.slice(0, 32);
    const complete =
      state.completedRequests === requestIds.length &&
      state.completedReports === reportIds.length &&
      state.blocking.length === 0;
    const now = new Date();
    const updated = await this.collections.experiments.findOneAndUpdate(
      {
        _id: current.experimentId,
        projectId: current.projectId,
        stateVersion: current.stateVersion,
        "execution.experimentExecutionId": current.execution.experimentExecutionId,
        "execution.version": current.execution.version,
        "execution.rollover": { $exists: false },
        "execution.requestStateUpdate": { $exists: false },
        "lifecycle.operationId": current.lifecycle!.operationId,
        "lifecycle.phase": "deleting",
        "lifecycle.stateVersion": current.lifecycle!.stateVersion,
      } as Document,
      {
        $set: {
          "lifecycle.progress.completedRequests": state.completedRequests,
          "lifecycle.progress.completedReports": state.completedReports,
          "lifecycle.blocking": state.blocking,
          ...(complete
            ? {
                "lifecycle.phase": "deleted",
                "lifecycle.deleteCompletedAt": now,
                deletedAt: now,
              }
            : {}),
          updatedAt: now,
        },
        $inc: { stateVersion: 1, "lifecycle.stateVersion": 1 },
      } as Document,
      { returnDocument: "after" },
    );
    if (!updated) return this.resume(current);
    return updated;
  }

  private async finishRestore(
    current: ExperimentDocument,
    requestIds: readonly string[],
    reportIds: readonly string[],
  ): Promise<ExperimentDocument> {
    const state = await this.targetState(current, requestIds, reportIds, true);
    if (
      state.completedRequests !== requestIds.length ||
      state.completedReports !== reportIds.length ||
      state.blocking.length > 0
    ) {
      const updated = await this.collections.experiments.findOneAndUpdate(
        {
          _id: current.experimentId,
          projectId: current.projectId,
          stateVersion: current.stateVersion,
          "lifecycle.operationId": current.lifecycle!.operationId,
          "lifecycle.phase": "restoring",
          "lifecycle.stateVersion": current.lifecycle!.stateVersion,
        } as Document,
        {
          $set: {
            "lifecycle.progress.completedRequests": state.completedRequests,
            "lifecycle.progress.completedReports": state.completedReports,
            "lifecycle.blocking": state.blocking,
            updatedAt: new Date(),
          },
          $inc: { stateVersion: 1, "lifecycle.stateVersion": 1 },
        } as Document,
        { returnDocument: "after" },
      );
      return updated ?? this.resume(current);
    }

    const requestVector = await this.payloads.readRequests(
      {
        projectId: current.projectId,
        experimentId: current.experimentId,
        ownerId: current.execution.experimentExecutionId,
        generation: current.execution.attemptNumber,
      },
      current.execution.requests,
    );
    let drifted = false;
    for (const batch of batches(requestVector)) {
      const docs = await selected(this.collections.requests, batch.map(m => m.requestId), {
        projectId: current.projectId, experimentId: current.experimentId,
      }, { _id: 1, "run._id": 1 });
      const actual = new Map(docs.map(doc => [doc._id, doc.run?._id]));
      const changed = batch.filter(m => actual.get(m.requestId) !== m.runId);
      if (changed.length) {
        // A retry admitted by the old writer archived the original exact attempt
        // before swapping. Prove that identity rather than rebinding the vector.
        const archived = await this.collections.db.collection<{ _id: string; projectId: string; requestId: string }>("runs")
          .find({ projectId: current.projectId, _id: { $in: changed.map(m => m.runId) } },
            { projection: { _id: 1, requestId: 1 } }).toArray();
        const parents = new Map(archived.map(run => [run._id, run.requestId]));
        if (changed.some(m => !actual.has(m.requestId) || parents.get(m.runId) !== m.requestId)) { drifted = true; break; }
      }
    }
    if (drifted) {
      const blocker: ExperimentLifecycleBlocker = {
        kind: "experiment",
        id: current.experimentId,
        reason: "reconciliation-failed",
        error: "Exact request/run vector changed; restoration never creates an execution attempt",
      };
      const updated = await this.collections.experiments.findOneAndUpdate(
        {
          _id: current.experimentId,
          projectId: current.projectId,
          stateVersion: current.stateVersion,
          "lifecycle.operationId": current.lifecycle!.operationId,
          "lifecycle.phase": "restoring",
          "lifecycle.stateVersion": current.lifecycle!.stateVersion,
        } as Document,
        {
          $set: {
            "lifecycle.blocking": [blocker],
            updatedAt: new Date(),
          },
          $inc: { stateVersion: 1, "lifecycle.stateVersion": 1 },
        } as Document,
        { returnDocument: "after" },
      );
      return updated ?? this.resume(current);
    }

    const now = new Date();
    const updated = await this.collections.experiments.findOneAndUpdate(
      {
        _id: current.experimentId,
        projectId: current.projectId,
        stateVersion: current.stateVersion,
        "execution.experimentExecutionId": current.execution.experimentExecutionId,
        "execution.version": current.execution.version,
        "execution.rollover": { $exists: false },
        "execution.requestStateUpdate": { $exists: false },
        "lifecycle.operationId": current.lifecycle!.operationId,
        "lifecycle.phase": "restoring",
        "lifecycle.stateVersion": current.lifecycle!.stateVersion,
      } as Document,
      {
        $set: {
          "execution.updatedAt": now,
          updatedAt: now,
        },
        $unset: {
          deletedAt: "",
          lifecycle: "",
          "execution.frozenAt": "",
        },
        $inc: {
          stateVersion: 1,
          "execution.version": 1,
        },
      } as Document,
      { returnDocument: "after" },
    );
    if (!updated) return this.resume(current);
    return updated;
  }
}
