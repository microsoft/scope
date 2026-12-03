// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Document } from "mongodb";
import { assignExperimentRequestBucket, computeExperimentChunkId } from "shared";
import type { ExperimentExecution, ExperimentRequestState } from "shared";
import type { RouteContext } from "../route-context.js";

type Member = Pick<ExperimentRequestState, "requestId" | "runId">;
type ExecutionIdentity = Pick<ExperimentExecution, "experimentExecutionId" | "attemptNumber" | "requests">;
type RequestPreview = {
  _id: string;
  task: string;
  workerType?: string;
  model?: string;
  profileId?: string;
  deletedAt?: Date;
  run?: { _id: string; status: string; outcome?: string };
};

/** Member lists display a preview, never an entire user-authored prompt. */
const TASK_PREVIEW_CODE_POINTS = 256;

export interface MemberPage {
  /** Zero-based position in the immutable execution vector. */
  requestOffset: number;
  /** Maximum rows to return (zero for metadata-only reads). */
  requestLimit: number;
}

/**
 * Allowlist public metadata, excluding journals which can contain a second vector.
 * Root documents nest execution fields; history stores the same fields at top level.
 * Omitting the page (or passing a zero limit) reads no inline members.
 */
export function executionProjection(root: boolean, page?: MemberPage): Document {
  const prefix = root ? "execution." : "";
  const projection: Document = root
    ? { projectId: 1, experimentId: 1, metadata: 1, revision: 1, createdAt: 1, updatedAt: 1, deletedAt: 1,
        "lifecycle.operationId": 1, "lifecycle.phase": 1, "lifecycle.stateVersion": 1,
        "lifecycle.progress": 1, "lifecycle.blocking": 1, "lifecycle.deleteRequestedAt": 1,
        "lifecycle.deleteCompletedAt": 1, "lifecycle.restoreRequestedAt": 1, "lifecycle.restoreCompletedAt": 1 }
    : {};
  for (const field of [
    "experimentExecutionId", "attemptNumber", "blocking", "handlerSummary", "report", "reportTemplates", "reportTemplateOverflow",
    "createdAt", "updatedAt", "startedAt", "finishedAt", "discardedAt", "discardReason",
    "supersededAt", "supersededByExperimentExecutionId", "supersededReason", "requests.entryCount", "requests.storage", "requests.bucketCount",
  ]) projection[prefix + field] = 1;
  if (page?.requestLimit) {
    projection[prefix + "requests.entries"] = { $slice: [page.requestOffset, page.requestLimit] };
  }
  return projection;
}

/** Hash buckets do not preserve position. Filter within Mongo before emitting identity pairs only. */
async function chunkMemberPage(
  ctx: RouteContext, projectId: string, experimentId: string,
  execution: ExecutionIdentity, offset: number, count: number,
): Promise<Member[]> {
  const end = offset + count;
  const identity = { projectId, experimentId, ownerId: execution.experimentExecutionId, kind: "requests", generation: execution.attemptNumber };
  if (execution.requests.storage !== "chunked") throw new Error("Missing experiment chunk descriptor");
  const { bucketCount } = execution.requests;
  const rows = await ctx.experimentChunksCollection.aggregate<Member & { _id: string; position: number }>([
    { $match: { ...identity, bucketCount, entries: { $elemMatch: { position: { $gte: offset, $lt: end } } } } },
    { $project: { entries: { $filter: {
      input: "$entries", as: "entry",
      cond: { $and: [{ $gte: ["$$entry.position", offset] }, { $lt: ["$$entry.position", end] }] },
    } } } },
    { $unwind: "$entries" },
    { $project: { position: "$entries.position", requestId: "$entries.state.requestId", runId: "$entries.state.runId" } },
    { $limit: count + 1 },
  ]).toArray();
  rows.sort((a, b) => a.position - b.position);

  // Only accept the deterministic chunk assigned to this identity. Publication
  // verifies the complete vector fingerprint; reads validate just this page.
  const misplaced = rows.some((row, i) => {
    const chunkIndex = assignExperimentRequestBucket(row.requestId, bucketCount);
    return row.position !== offset + i || row._id !== computeExperimentChunkId({ ...identity, chunkIndex });
  });
  if (rows.length !== count || misplaced) {
    throw new Error("Experiment member page has missing, duplicated, or misrouted positions");
  }
  return rows;
}

/** Hydrate exactly one immutable vector page using one request read and at most one history read. */
export async function readMemberPage(
  ctx: RouteContext, projectId: string, experimentId: string,
  execution: ExecutionIdentity, page: MemberPage,
) {
  const { requestOffset, requestLimit } = page;
  const count = Math.min(requestLimit, execution.requests.entryCount - requestOffset);
  if (count <= 0) return { requestOffset, requests: [] };
  const members: Member[] = execution.requests.storage === "inline"
    ? execution.requests.entries // already sliced by executionProjection
    : await chunkMemberPage(ctx, projectId, experimentId, execution, requestOffset, count);
  if (members.length !== count || new Set(members.map((member) => member.requestId)).size !== count) {
    throw new Error("Experiment member page is incomplete or contains duplicate request IDs");
  }

  const requests = await ctx.requestCollection.aggregate<RequestPreview>([
    { $match: { projectId, _id: { $in: members.map((m) => m.requestId) } } },
    { $project: {
      _id: 1, workerType: 1, model: 1, profileId: 1, deletedAt: 1,
      "run._id": 1, "run.status": 1, "run.outcome": 1,
      task: { $substrCP: [{ $ifNull: ["$scenario.task", ""] }, 0, TASK_PREVIEW_CODE_POINTS] },
    } },
  ]).toArray();
  const requestsById = new Map(requests.map((request) => [request._id, request]));

  // Never substitute a newer attempt. History must match both its run ID and parent request.
  const archived = members.filter(({ requestId, runId }) => {
    const request = requestsById.get(requestId);
    return request && !request.deletedAt && request.run?._id !== runId;
  });
  const history = archived.length
    ? await ctx.runsCollection.find(
        { projectId, _id: { $in: archived.map((m) => m.runId) } },
        { projection: { _id: 1, requestId: 1, status: 1, outcome: 1 } },
      ).toArray()
    : [];
  const runsById = new Map(history.map((run) => [run._id, run]));
  return {
    requestOffset,
    requests: members.map(({ requestId, runId }) => {
      const request = requestsById.get(requestId);
      if (!request || request.deletedAt) {
        return { requestId, runId, status: request ? "deleted" : "missing" };
      }
      const old = runsById.get(runId);
      const run = request.run?._id === runId ? request.run : old?.requestId === requestId ? old : undefined;
      return {
        requestId, runId, status: run?.status ?? "missing", outcome: run?.outcome,
        task: request.task || undefined, workerType: request.workerType, model: request.model, profileId: request.profileId,
      };
    }),
  };
}
