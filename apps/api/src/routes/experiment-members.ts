// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Document, Filter } from "mongodb";
import { assignExperimentRequestBucket, computeExperimentChunkId, taxonomyHandlerSummary } from "shared";
import type { ExperimentExecution, ExperimentRequestState, RequestDocument, RunState } from "shared";
import type { RouteContext } from "../route-context.js";

type Member = Pick<ExperimentRequestState, "requestId" | "runId">;
type ExecutionIdentity = Pick<ExperimentExecution, "experimentExecutionId" | "attemptNumber" | "requests" | "taxonomy">;
type RequestPreview = Pick<RequestDocument, "workerType" | "model" | "modelRouting" | "profileId" | "profileVersionId" | "priority" | "extensions" |
  "taskPromptId" | "reasoningEffort" | "agentVersion" | "mcpServers" | "skillRevisions"> & {
  _id: string;
  task: string;
  criteria?: string[];
  deletedAt?: Date;
  run?: Pick<RunState, "_id" | "status" | "outcome" | "attemptNumber" | "os" | "worker" | "observedModels" | "lastHeartbeatAt" |
    "startedAt" | "handlerStatus" | "taxonomyEvaluation" | "taxonomyNotEvaluable" | "taxonomyTarget">;
};

/** Member lists display a preview, never an entire user-authored prompt. */
const TASK_PREVIEW_CODE_POINTS = 256;

export interface MemberPage {
  /** Zero-based position in the immutable execution vector. */
  requestOffset: number;
  /** Maximum rows to return (zero for metadata-only reads). */
  requestLimit: number;
  /** Requested routing engines to match (OR within this dimension). */
  routingEngine?: string | string[];
  /** Requested routing tiers to match (OR within this dimension). */
  routingTier?: string | string[];
}

function parseMemberFilter(raw: string | string[] | undefined): string[] {
  const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return values.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
}

function memberRoutingFilter(page: MemberPage): {
  engines: string[];
  tiers: string[];
} {
  return {
    engines: parseMemberFilter(page.routingEngine),
    tiers: parseMemberFilter(page.routingTier),
  };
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
    "experimentExecutionId", "attemptNumber", "blocking", "handlerSummary", "report", "reportTemplates", "reportTemplateOverflow", "taxonomy", "baseline",
    "createdAt", "updatedAt", "startedAt", "finishedAt", "discardedAt", "discardReason",
    "supersededAt", "supersededByExperimentExecutionId", "supersededReason", "requests.entryCount", "requests.storage", "requests.bucketCount",
  ]) projection[prefix + field] = 1;
  const routingFilter = page ? memberRoutingFilter(page) : { engines: [], tiers: [] };
  if (page?.requestLimit && routingFilter.engines.length === 0 && routingFilter.tiers.length === 0) {
    projection[prefix + "requests.entries"] = { $slice: [page.requestOffset, page.requestLimit] };
  } else if (routingFilter.engines.length > 0 || routingFilter.tiers.length > 0) {
    projection[prefix + "requests.entries"] = 1;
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

/** Read and validate the complete immutable member vector for pre-pagination filtering. */
async function allMembers(
  ctx: RouteContext,
  projectId: string,
  experimentId: string,
  execution: ExecutionIdentity,
): Promise<Member[]> {
  if (execution.requests.storage === "inline") {
    return execution.requests.entries;
  }
  const requests = execution.requests;

  const identity = {
    projectId,
    experimentId,
    ownerId: execution.experimentExecutionId,
    kind: "requests",
    generation: execution.attemptNumber,
  };
  const rows = await ctx.experimentChunksCollection
    .aggregate<Member & { _id: string; position: number; chunkIndex: number }>([
      { $match: { ...identity, bucketCount: requests.bucketCount } },
      { $unwind: "$entries" },
      {
        $project: {
          position: "$entries.position",
          requestId: "$entries.state.requestId",
          runId: "$entries.state.runId",
          chunkIndex: 1,
        },
      },
    ])
    .toArray();
  rows.sort((left, right) => left.position - right.position);

  const invalid = rows.some((row, position) => {
    const chunkIndex = assignExperimentRequestBucket(
      row.requestId,
      requests.bucketCount
    );
    return (
      row.position !== position ||
      row.chunkIndex !== chunkIndex ||
      row._id !== computeExperimentChunkId({ ...identity, chunkIndex })
    );
  });
  if (
    rows.length !== execution.requests.entryCount ||
    invalid ||
    new Set(rows.map((row) => row.requestId)).size !== rows.length
  ) {
    throw new Error(
      "Experiment member vector is incomplete, duplicated, or misrouted"
    );
  }
  return rows;
}

/** Match routed members in bounded request batches, preserving immutable vector order. */
async function filterMembersByRouting(
  ctx: RouteContext,
  projectId: string,
  members: Member[],
  page: MemberPage,
): Promise<Member[]> {
  const { engines, tiers } = memberRoutingFilter(page);
  if (engines.length === 0 && tiers.length === 0) return members;

  const matchingIds = new Set<string>();
  const batchSize = 500;
  for (let offset = 0; offset < members.length; offset += batchSize) {
    const filter: Filter<RequestDocument> = {
      projectId,
      _id: {
        $in: members
          .slice(offset, offset + batchSize)
          .map((member) => member.requestId),
      },
      ...(engines.length > 0
        ? { "modelRouting.engine": { $in: engines } }
        : {}),
      ...(tiers.length > 0 ? { "modelRouting.tier": { $in: tiers } } : {}),
    };
    const rows = await ctx.requestCollection
      .find(filter, { projection: { _id: 1 } })
      .toArray();
    rows.forEach((row) => matchingIds.add(row._id));
  }
  return members.filter((member) => matchingIds.has(member.requestId));
}

/** Hydrate an already selected immutable member page using bounded request reads. */
async function hydrateMembers(
  ctx: RouteContext,
  projectId: string,
  execution: ExecutionIdentity,
  requestOffset: number,
  members: Member[],
) {
  if (
    new Set(members.map((member) => member.requestId)).size !== members.length
  ) {
    throw new Error("Experiment member page is incomplete or contains duplicate request IDs");
  }

  const requests = await ctx.requestCollection.aggregate<RequestPreview>([
    { $match: { projectId, _id: { $in: members.map((m) => m.requestId) } } },
    { $project: {
      _id: 1, workerType: 1, model: 1, modelRouting: 1, profileId: 1, profileVersionId: 1, deletedAt: 1, criteria: "$scenario.criteria",
      taskPromptId: 1, reasoningEffort: 1, agentVersion: 1, mcpServers: 1, skillRevisions: 1, extensions: 1, priority: 1,
      "run._id": 1, "run.status": 1, "run.outcome": 1, "run.attemptNumber": 1, "run.os": 1, "run.worker": 1, "run.observedModels": 1,
      "run.lastHeartbeatAt": 1, "run.startedAt": 1, "run.handlerStatus.pp-taxonomy": 1, "run.taxonomyEvaluation": 1,
      "run.taxonomyNotEvaluable": 1, "run.taxonomyTarget.taxonomyRevisionId": 1,
      task: { $substrCP: [{ $ifNull: ["$scenario.task", ""] }, 0, TASK_PREVIEW_CODE_POINTS] },
    } },
  ]).toArray();
  const requestsById = new Map(requests.map((request) => [request._id, request]));

  // Never substitute a newer attempt. History must match both its run ID and parent request.
  const archived = members.filter(({ requestId, runId }) => {
    const request = requestsById.get(requestId);
    return request && request.run?._id !== runId;
  });
  const history = archived.length
    ? await ctx.runsCollection.find(
        { projectId, _id: { $in: archived.map((m) => m.runId) } },
        { projection: { _id: 1, requestId: 1, status: 1, outcome: 1, attemptNumber: 1, os: 1, worker: 1,
            lastHeartbeatAt: 1, startedAt: 1, observedModels: 1, "handlerStatus.pp-taxonomy": 1, taxonomyEvaluation: 1,
            taxonomyNotEvaluable: 1, "taxonomyTarget.taxonomyRevisionId": 1 } },
      ).toArray()
    : [];
  const runsById = new Map(history.map((run) => [run._id, run]));
  return {
    requestOffset,
    requests: members.map(({ requestId, runId }) => {
      const request = requestsById.get(requestId);
      if (!request) {
        return { requestId, runId, status: "missing" };
      }
      const old = runsById.get(runId);
      const run = request.run?._id === runId ? request.run : old?.requestId === requestId ? old : undefined;
      const taxonomyHandler = execution.taxonomy && taxonomyHandlerSummary(run, execution.taxonomy.taxonomyRevisionId);
      return {
        requestId, runId, status: request.deletedAt ? "deleted" : run?.status ?? "missing", outcome: run?.outcome,
        task: request.task || undefined, workerType: request.workerType, model: request.model, modelRouting: request.modelRouting, profileId: request.profileId, profileVersionId: request.profileVersionId,
        criteria: request.criteria, taskPromptId: request.taskPromptId, reasoningEffort: request.reasoningEffort,
        agentVersion: request.agentVersion, mcpServers: request.mcpServers, skillRevisions: request.skillRevisions,
        extensions: request.extensions, priority: request.priority, attemptNumber: run?.attemptNumber,
        os: run?.os, worker: run?.worker, observedModels: run?.observedModels, lastHeartbeatAt: run?.lastHeartbeatAt, startedAt: run?.startedAt,
        ...(taxonomyHandler ? { taxonomyHandler } : {}),
      };
    }),
  };
}

/** Hydrate one member table page, applying routing filters before pagination. */
export async function readMemberPage(
  ctx: RouteContext,
  projectId: string,
  experimentId: string,
  execution: ExecutionIdentity,
  page: MemberPage,
  inlineAlreadySliced = true,
) {
  const { requestOffset, requestLimit } = page;
  const routingFilter = memberRoutingFilter(page);
  const filtering =
    routingFilter.engines.length > 0 || routingFilter.tiers.length > 0;

  if (filtering) {
    const vector = await allMembers(ctx, projectId, experimentId, execution);
    const matching = await filterMembersByRouting(ctx, projectId, vector, page);
    const members = matching.slice(requestOffset, requestOffset + requestLimit);
    const hydrated = await hydrateMembers(
      ctx,
      projectId,
      execution,
      requestOffset,
      members
    );
    return { ...hydrated, matchingRequestCount: matching.length };
  }

  const count = Math.min(
    requestLimit,
    execution.requests.entryCount - requestOffset
  );
  if (count <= 0) return { requestOffset, requests: [] };
  const members: Member[] =
    execution.requests.storage === "inline"
      ? inlineAlreadySliced
        ? execution.requests.entries
        : execution.requests.entries.slice(requestOffset, requestOffset + count)
      : await chunkMemberPage(
          ctx,
          projectId,
          experimentId,
          execution,
          requestOffset,
          count
        );
  return hydrateMembers(ctx, projectId, execution, requestOffset, members);
}
