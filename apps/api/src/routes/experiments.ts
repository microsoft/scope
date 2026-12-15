// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash } from "node:crypto";
import { v4 as uuidv4 } from "uuid";
import { z } from "zod";
import type { Document } from "mongodb";
import type { Response } from "express";
import {
  ExperimentStore,
  ExperimentRevisionSchema,
  ExperimentBaselineSchema,
  experimentSelections,
  taxonomyOutputEligibility,
  fingerprintExperimentPayload,
  ReportResponseSchema,
  ModelRoutingSchema,
  type ExperimentDocument,
  type ExperimentExecution,
  type ExperimentExecutionHistoryDocument,
} from "shared";
import { creationIntents, publishExperimentCreation } from "../experiment-creation.js";
import type { RequestDocument, RouteContext } from "../route-context.js";
import { apiRoute } from "../openapi/api-route.js";
import { executionProjection, readMemberPage } from "./experiment-members.js";
import { registerRepresentedProfileRoutes } from "./represented-profile-revisions.js";
import { sendStructuredReport } from "./structured-report.js";
import { ExperimentRequestInputSchema, MAX_EXPERIMENT_MEMBERS, expandedMemberCount, prepareExperimentRequests } from "./experiment-composition.js";
import { SubmissionError } from "./requests/submission-profile.js";
import { resolveExperimentTaxonomy, TaxonomyRefSchema } from "../experiment-selections.js";
import {
  ProjectIdQuerySchema,
  getQueryProjectId,
} from "../utils/project-scope.js";
import { subscribeClient, unsubscribeClient } from "../utils/sse.js";
import type { SSEClient } from "../utils/sse.js";
import {
  ExperimentMembershipCoordinator,
  ExperimentMembershipError,
  type ReplaceMembershipResult,
} from "../experiment-membership.js";
import {
  ExperimentLifecycleCoordinator,
  ExperimentLifecycleError,
} from "../experiment-lifecycle.js";

const CursorSchema = z.string().min(1).optional();
const PageQuerySchema = ProjectIdQuerySchema.extend({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  after: CursorSchema,
  includeDeleted: z.enum(["true", "false"]).optional(),
});

const ExperimentMetadataInputSchema = z.object({
  name: z.string().trim().min(1).max(256),
  description: z.string().max(4_096).optional(),
}).strict();

const PopulationConfig = ExperimentRequestInputSchema.openapi("ExperimentRequestConfiguration");
const createPopulation = {
  mode: z.literal("create"),
  requests: z.array(PopulationConfig).min(1).max(MAX_EXPERIMENT_MEMBERS)
    .refine(entries => expandedMemberCount(entries) <= MAX_EXPERIMENT_MEMBERS, `Composition exceeds ${MAX_EXPERIMENT_MEMBERS} expanded requests.`),
  requestIds: z.array(z.string()).max(0).optional(),
};
const attachPopulation = {
  mode: z.literal("attach"),
  requestIds: z.array(z.string().min(1)).min(1).max(MAX_EXPERIMENT_MEMBERS),
  requests: z.array(PopulationConfig).max(0).optional(),
};
const definitionFields = {
  metadata: ExperimentMetadataInputSchema,
  reportTemplateIds: z.array(z.string().min(1)).max(1_000).default([]),
  taxonomyRef: TaxonomyRefSchema.optional(),
};
const BaselineVersionInput = z.string().min(1).max(200).describe("Exact member profile version ID (for example base@1); never a floating profile alias");
const CreateExperimentInputSchema = z.discriminatedUnion("mode", [
  z.object({ ...definitionFields, ...createPopulation, baseline: BaselineVersionInput.optional() }).strict(),
  z.object({ ...definitionFields, ...attachPopulation, baseline: BaselineVersionInput.optional() }).strict(),
  z.object({ ...definitionFields, mode: z.literal("empty"),
    requests: z.array(PopulationConfig).max(0).optional(), requestIds: z.array(z.string()).max(0).optional() }).strict(),
]).openapi("CreateExperimentInput");
const guarded = { expectedExperimentRevisionId: z.string().min(1) };
const AddExperimentInputSchema = z.discriminatedUnion("mode", [
  z.object({ ...guarded, ...createPopulation }).strict(),
  z.object({ ...guarded, ...attachPopulation }).strict(),
]).openapi("AddExperimentInput");

const HandlerProgressSchema = z.record(
  z.string(),
  z.object({
    status: z.enum(["queued", "processing", "done", "failed"]),
    updatedAt: z.coerce.date(),
    error: z.string().optional(),
  }),
);

function experimentVisibility(includeDeleted?: string) {
  return includeDeleted === "true" ? {} : {
    deletedAt: { $exists: false }, "lifecycle.phase": { $nin: ["deleting", "deleted", "restoring"] },
  };
}

const MemberPageQuery = ProjectIdQuerySchema.extend({
  includeDeleted: z.enum(["true", "false"]).optional(),
  requestOffset: z.coerce.number().int().min(0).max(2_147_483_647).default(0),
  requestLimit: z.coerce.number().int().min(0).max(100).default(25),
  routingEngine: z.union([z.string(), z.array(z.string())]).optional(),
  routingTier: z.union([z.string(), z.array(z.string())]).optional(),
});

const ReadinessSchema = z.enum([
  "empty",
  "waiting",
  "blocked",
  "ready",
  "processing",
  "done",
  "failed",
]);

const ExperimentReportReferenceSchema = z.object({
  reportId: z.string(),
  url: z.string(),
  updatedAt: z.coerce.date(),
});

const ExperimentRequestSummarySchema = z.object({
  requestId: z.string(),
  runId: z.string(),
  task: z.string().optional(),
  criteria: z.array(z.string()).optional(),
  taskPromptId: z.string().optional(),
  status: z.string().optional(),
  outcome: z.string().optional(),
  workerType: z.string().optional(),
  model: z.string().optional(),
  modelRouting: ModelRoutingSchema.optional(),
  observedModels: z.array(z.string()).optional(),
  reasoningEffort: z.string().optional(),
  agentVersion: z.string().optional(),
  os: z.object({
    platform: z.string(),
    release: z.string(),
    arch: z.string(),
  }).optional(),
  mcpServers: z.array(z.string()).optional(),
  skillRevisions: z.array(z.string()).optional(),
  extensions: z.array(z.string()).optional(),
  profileId: z.string().optional(),
  profileVersionId: z.string().optional(),
  priority: z.number().optional(),
  attemptNumber: z.number().int().positive().optional(),
  worker: z.object({
    instanceId: z.string(),
    podName: z.string().optional(),
  }).optional(),
  lastHeartbeatAt: z.coerce.date().optional(),
  startedAt: z.coerce.date().optional(),
  taxonomyHandler: z.object({
    status: z.enum(["pending", "queued", "processing", "done", "failed", "not-evaluable"]),
    updatedAt: z.coerce.date().optional(),
    error: z.string().optional(),
    resultAvailable: z.boolean(),
  }).strict().optional(),
});

const MemberFields = {
  taxonomy: ExperimentRevisionSchema.shape.taxonomy,
  baseline: ExperimentBaselineSchema.optional(),
  taxonomyOutputs: z.object({ summary: z.boolean(), comparison: z.boolean() }).describe("Output eligibility; artifacts become available after assessment and publication."),
  requestCount: z.number().int().nonnegative(), requestOffset: z.number().int().nonnegative().optional(),
  matchingRequestCount: z.number().int().nonnegative().optional(),
  requests: z.array(ExperimentRequestSummarySchema).max(100).optional(),
};

const ExperimentTemplateReportSummarySchema = z.object({
  templateId: z.string(),
  templateVersionId: z.string().optional(),
  templateVersion: z.number().int().positive().optional(),
  templateContentFingerprint: z.string().optional(),
  source: z.enum(["always", "linked", "selected"]),
  status: z.enum([
    "waiting",
    "not-applicable",
    "unavailable",
    "queued",
    "processing",
    "done",
    "failed",
  ]),
  matchingRunCount: z.number().int().nonnegative(),
  blockerCount: z.number().int().nonnegative().optional(),
  blockers: z.array(z.object({
    requestId: z.string().optional(),
    runId: z.string().optional(),
    runTemplateId: z.string().optional(),
    reason: z.enum([
      "run-template-unused",
      "run-report-pending",
      "run-report-failed",
      "template-unavailable",
    ]),
    error: z.string().optional(),
  })),
  report: ExperimentReportReferenceSchema.optional(),
  updatedAt: z.coerce.date(),
  error: z.string().optional(),
});

const ExperimentResponseSchema = z
  .object({
    experimentId: z.string(),
    projectId: z.string(),
    metadata: ExperimentMetadataInputSchema.extend({
      createdBy: z.string().optional(),
    }),
    revision: z.object({
      experimentRevisionId: z.string(),
      revisionNumber: z.number().int(),
      memberCount: z.number().int(),
      reportTemplateIds: z.array(z.string()),
      taxonomy: ExperimentRevisionSchema.shape.taxonomy,
      baseline: ExperimentBaselineSchema.optional(),
      createdAt: z.coerce.date(),
    }),
    currentExecution: z.object({
      ...MemberFields,
      experimentExecutionId: z.string(),
      attemptNumber: z.number().int(),
      version: z.number().int().optional(),
      readiness: ReadinessSchema,
      blockers: z.array(
        z.object({
          requestId: z.string().optional(),
          runId: z.string().optional(),
          handlerId: z.string(),
          reason: z.string(),
          error: z.string().optional(),
        }),
      ),
      progress: HandlerProgressSchema,
      reportTemplateOverflow: z.number().int().min(65).optional(),
      reportTemplates: z.record(
        z.string(),
        ExperimentTemplateReportSummarySchema,
      ),
      createdAt: z.coerce.date(),
      updatedAt: z.coerce.date(),
      startedAt: z.coerce.date().optional(),
      finishedAt: z.coerce.date().optional(),
      discardedAt: z.coerce.date().optional(),
      discardReason: z.string().optional(),
      report: ExperimentReportReferenceSchema.optional(),
    }),
    createdAt: z.coerce.date(),
    updatedAt: z.coerce.date(),
    deletedAt: z.coerce.date().optional(),
    lifecycle: z
      .object({
        operationId: z.string(),
        phase: z.enum(["deleting", "deleted", "restoring"]),
        stateVersion: z.number().int().positive(),
        progress: z.object({
          expectedRequests: z.number().int().nonnegative(),
          completedRequests: z.number().int().nonnegative(),
          expectedReports: z.number().int().nonnegative(),
          completedReports: z.number().int().nonnegative(),
        }),
        blocking: z.array(z.object({
          kind: z.enum(["request", "report", "experiment"]),
          id: z.string(),
          reason: z.enum([
            "target-missing",
            "target-conflict",
            "reconciliation-failed",
          ]),
          error: z.string().optional(),
        })),
        deleteRequestedAt: z.coerce.date(),
        deleteCompletedAt: z.coerce.date().optional(),
        restoreRequestedAt: z.coerce.date().optional(),
      })
      .optional(),
  })
  .openapi("ExperimentResponse");

const ExperimentLifecycleResponseSchema = z
  .object({
    experimentId: z.string(),
    operationId: z.string(),
    phase: z.enum(["deleting", "deleted", "restoring"]),
    stateVersion: z.number().int().positive(),
    progress: z.object({
      expectedRequests: z.number().int().nonnegative(),
      completedRequests: z.number().int().nonnegative(),
      expectedReports: z.number().int().nonnegative(),
      completedReports: z.number().int().nonnegative(),
    }),
    blocking: z.array(z.object({
      kind: z.enum(["request", "report", "experiment"]),
      id: z.string(),
      reason: z.string(),
      error: z.string().optional(),
    })),
    deleteRequestedAt: z.coerce.date(),
    deleteCompletedAt: z.coerce.date().optional(),
    restoreRequestedAt: z.coerce.date().optional(),
  })
  .openapi("ExperimentLifecycleResponse");

const ExperimentListResponseSchema = z
  .object({
    data: z.array(ExperimentResponseSchema),
    nextCursor: z.string().optional(),
  })
  .openapi("ExperimentListResponse");

const ExecutionResponseSchema = z
  .object({
    ...MemberFields,
    experimentExecutionId: z.string(),
    attemptNumber: z.number().int(),
    version: z.number().int().optional(),
    readiness: ReadinessSchema,
    blockers: z.array(z.object({
      requestId: z.string().optional(),
      runId: z.string().optional(),
      handlerId: z.string(),
      reason: z.string(),
      error: z.string().optional(),
    })),
    progress: HandlerProgressSchema,
    reportTemplateOverflow: z.number().int().min(65).optional(),
    reportTemplates: z.record(
      z.string(),
      ExperimentTemplateReportSummarySchema,
    ),
    createdAt: z.coerce.date(),
    updatedAt: z.coerce.date(),
    startedAt: z.coerce.date().optional(),
    finishedAt: z.coerce.date().optional(),
    discardedAt: z.coerce.date().optional(),
    discardReason: z.string().optional(),
    supersededAt: z.coerce.date().optional(),
    supersededByExperimentExecutionId: z.string().optional(),
    supersededReason: z.enum(["rollover", "retry", "membership", "templates", "taxonomy", "baseline"]).optional(),
    report: ExperimentReportReferenceSchema.optional(),
  })
  .openapi("ExperimentExecutionResponse");

const ExecutionListResponseSchema = z
  .object({
    data: z.array(ExecutionResponseSchema),
    nextCursor: z.string().optional(),
  })
  .openapi("ExperimentExecutionListResponse");

const CreateExperimentResponseSchema = z
  .object({
    experiment: ExperimentResponseSchema,
    requestIds: z.array(z.string()),
  })
  .openapi("CreateExperimentResponse");

const RetryExperimentResponseSchema = z
  .object({
    experimentId: z.string(),
    experimentExecutionId: z.string(),
    attemptNumber: z.number().int(),
    readiness: ReadinessSchema,
    blockers: z.array(z.object({
      requestId: z.string().optional(),
      runId: z.string().optional(),
      handlerId: z.string(),
      reason: z.string(),
      error: z.string().optional(),
    })),
  })
  .openapi("RetryExperimentResponse");

const MembershipInputSchema = z
  .object({
    expectedExperimentRevisionId: z.string().min(1),
    requestIds: z.array(z.string().min(1)).min(1).max(250_000),
  })
  .strict()
  .openapi("ExperimentMembershipInput");

const MembershipResponseSchema = z
  .object({
    experiment: ExperimentResponseSchema,
    attachedRequestIds: z.array(z.string()),
    detachedRequestIds: z.array(z.string()),
  })
  .openapi("ExperimentMembershipResponse");

const ReportTemplateSelectionInputSchema = z.object({
  expectedExperimentRevisionId: z.string().min(1),
  reportTemplateIds: z.array(z.string().min(1)).max(1_000),
}).strict().openapi("ExperimentReportTemplateSelectionInput");

type Readiness = z.infer<typeof ReadinessSchema>;

function store(ctx: RouteContext): ExperimentStore {
  return new ExperimentStore({
    experiments: ctx.experimentCollection,
    executions: ctx.experimentExecutionsCollection,
    chunks: ctx.experimentChunksCollection,
  });
}

function membership(ctx: RouteContext): ExperimentMembershipCoordinator {
  return new ExperimentMembershipCoordinator({
    requests: ctx.requestCollection,
    experiments: ctx.experimentCollection,
    executions: ctx.experimentExecutionsCollection,
    chunks: ctx.experimentChunksCollection,
  });
}

function lifecycle(ctx: RouteContext): ExperimentLifecycleCoordinator {
  return new ExperimentLifecycleCoordinator({
    db: ctx.db,
    requests: ctx.requestCollection,
    reports: ctx.reportCollection,
    experiments: ctx.experimentCollection,
    executions: ctx.experimentExecutionsCollection,
    chunks: ctx.experimentChunksCollection,
  });
}

function lifecycleResponse(experiment: ExperimentDocument) {
  if (!experiment.lifecycle) {
    throw new Error(`Experiment ${experiment.experimentId} has no lifecycle operation`);
  }
  return {
    experimentId: experiment.experimentId,
    operationId: experiment.lifecycle.operationId,
    phase: experiment.lifecycle.phase,
    stateVersion: experiment.lifecycle.stateVersion,
    progress: experiment.lifecycle.progress,
    blocking: experiment.lifecycle.blocking,
    deleteRequestedAt: experiment.lifecycle.deleteRequestedAt,
    ...(experiment.lifecycle.deleteCompletedAt
      ? { deleteCompletedAt: experiment.lifecycle.deleteCompletedAt }
      : {}),
    ...(experiment.lifecycle.restoreRequestedAt
      ? { restoreRequestedAt: experiment.lifecycle.restoreRequestedAt }
      : {}),
  };
}

function sendLifecycleError(res: Response, error: unknown): boolean {
  if (!(error instanceof ExperimentLifecycleError)) return false;
  res.status(error.status).json({
    error: error.message,
    code: error.code,
    ...(error.conflicts ? { conflicts: error.conflicts, conflictCount: error.conflictCount } : {}),
    ...(error.lifecycle
      ? {
          operationId: error.lifecycle.operationId,
          phase: error.lifecycle.phase,
          progress: error.lifecycle.progress,
          blockers: error.lifecycle.blocking,
        }
      : {}),
  });
  return true;
}

async function membershipResponse(
  ctx: RouteContext,
  result: ReplaceMembershipResult,
) {
  return {
    experiment: await resolvedExperimentResponse(ctx, result.experiment),
    attachedRequestIds: result.attachedRequestIds,
    detachedRequestIds: result.detachedRequestIds,
  };
}

function canonicalTemplateIds(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}

async function invalidManualExperimentTemplateIds(
  ctx: RouteContext,
  projectId: string,
  ids: readonly string[],
): Promise<string[]> {
  const canonical = canonicalTemplateIds(ids);
  if (canonical.length === 0) return [];
  const templates = await ctx.reportTemplateCollection
    .find({
      projectId,
      id: { $in: canonical },
      subject: "experiment",
      enabled: true,
      deletedAt: { $exists: false },
      $or: [
        { trigger: { $exists: false } },
        { trigger: null },
      ],
    } as Document)
    .project({ id: 1 })
    .toArray();
  const valid = new Set(templates.map((template) => template.id));
  return canonical.filter((id) => !valid.has(id));
}

function sendMembershipError(
  res: Response,
  error: unknown,
): boolean {
  if (!(error instanceof ExperimentMembershipError)) return false;
  res.status(error.status).json({
    error: error.message,
    code: error.code,
    ...(error.conflicts ? { conflicts: error.conflicts } : {}),
  });
  return true;
}

function readiness(execution: ExperimentExecution): Readiness {
  if (execution.requests.entryCount === 0) return "empty";
  if (execution.discardedAt) return "failed";
  if (execution.reportTemplateOverflow) return "blocked";
  if (execution.blocking.some((blocker) => blocker.reason === "dependency-failed")) {
    return "failed";
  }
  if (
    execution.blocking.length > 0 &&
    execution.blocking.every(
      (blocker) => blocker.reason === "dependency-not-ready",
    )
  ) {
    return "waiting";
  }
  if (execution.blocking.length > 0) return "blocked";
  const statuses = Object.values(execution.handlerSummary);
  if (statuses.some((status) => status.status === "failed")) return "failed";
  if (statuses.some((status) => status.status === "processing" || status.status === "queued")) {
    return "processing";
  }
  if (statuses.length > 0 && statuses.every((status) => status.status === "done")) {
    return "done";
  }
  return "ready";
}

function executionResponse(execution: ExperimentExecution) {
  return {
    ...experimentSelections(execution),
    taxonomyOutputs: taxonomyOutputEligibility(execution),
    experimentExecutionId: execution.experimentExecutionId,
    attemptNumber: execution.attemptNumber,
    version: execution.version,
    readiness: readiness(execution),
    requestCount: execution.requests.entryCount,
    blockers: execution.reportTemplateOverflow
      ? [...execution.blocking, { handlerId: "report-templates", reason: "report-template-capacity",
          error: `${execution.reportTemplateOverflow} report templates need slots; the execution limit is 64` }]
      : execution.blocking,
    progress: Object.fromEntries(
      Object.entries(execution.handlerSummary).map(([handlerId, status]) => [
        handlerId,
        {
          status: status.status,
          updatedAt: status.updatedAt,
          ...(status.error ? { error: status.error } : {}),
        },
      ]),
    ),
    reportTemplates: Object.fromEntries(Object.entries(execution.reportTemplates ?? {}).map(
      ([id, summary]) => [id, ExperimentTemplateReportSummarySchema.parse(summary)],
    )),
    reportTemplateOverflow: execution.reportTemplateOverflow,
    createdAt: execution.createdAt,
    updatedAt: execution.updatedAt,
    ...(execution.startedAt ? { startedAt: execution.startedAt } : {}),
    ...(execution.finishedAt ? { finishedAt: execution.finishedAt } : {}),
    ...(execution.discardedAt ? { discardedAt: execution.discardedAt } : {}),
    ...(execution.discardReason ? { discardReason: execution.discardReason } : {}),
    ...(execution.supersededAt ? { supersededAt: execution.supersededAt } : {}),
    ...(execution.supersededByExperimentExecutionId
      ? {
          supersededByExperimentExecutionId:
            execution.supersededByExperimentExecutionId,
        }
      : {}),
    ...(execution.supersededReason
      ? { supersededReason: execution.supersededReason }
      : {}),
    ...(execution.report ? { report: execution.report } : {}),
  };
}

async function streamExperimentExecutionLogs(
  ctx: RouteContext,
  req: import("express").Request,
  res: Response,
  experiment: ExperimentDocument,
  execution: ExperimentExecution,
  fromStart: boolean,
): Promise<void> {
  const isCurrent =
    experiment.execution.experimentExecutionId ===
    execution.experimentExecutionId;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  if (fromStart) {
    try {
      // Unlike legacy request logs, a missing execution blob must not replay a flat subject log.
      const logsUrl = ctx.blobStorage.getLogsBlobUrl(
        `${experiment.experimentId}/runs/${execution.experimentExecutionId}/run.jsonl`,
      );
      const pastLogs = await ctx.blobStorage.getLogEvents(logsUrl);
      for (const log of pastLogs) {
        res.write(`data: ${JSON.stringify(log)}\n\n`);
      }
    } catch (error) {
      console.error(
        `Failed to replay Experiment logs for ${experiment.experimentId}/${execution.experimentExecutionId}:`,
        error,
      );
      res.write(
        `event: error\ndata: ${JSON.stringify({ message: "Cannot connect to log storage" })}\n\n`,
      );
      res.end();
      return;
    }
  }

  const executionReadiness = readiness(execution);
  if (
    !isCurrent ||
    executionReadiness === "done" ||
    executionReadiness === "failed" ||
    executionReadiness === "blocked"
  ) {
    res.write(
      `event: done\ndata: ${JSON.stringify({ status: executionReadiness })}\n\n`,
    );
    res.end();
    return;
  }

  let cleaned = false;
  let redisSubscribed = false;
  let changeStream: ReturnType<typeof ctx.experimentCollection.watch> | null =
    null;
  const heartbeat = setInterval(() => {
    if (!cleaned) res.write(`:\n\n`);
  }, 30_000);
  const client: SSEClient = {
    res,
    routingRunId: execution.experimentExecutionId,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      if (changeStream) {
        changeStream.close().catch((error: unknown) => {
          console.error("Error closing Experiment log change stream:", error);
        });
      }
      if (redisSubscribed) {
        unsubscribeClient(experiment.experimentId, client);
      }
      res.end();
    },
  };

  if (process.env.REDIS_HOST) {
    try {
      await subscribeClient(experiment.experimentId, client);
      redisSubscribed = true;
    } catch (error) {
      console.error(
        `Redis subscription failed for Experiment ${experiment.experimentId}:`,
        error,
      );
    }
  }
  try {
    changeStream = ctx.experimentCollection.watch(
      [
        {
          $match: {
            "documentKey._id": experiment.experimentId,
            operationType: "update",
          },
        },
      ],
      { fullDocument: "updateLookup" },
    );
    changeStream.on("change", (change: {
      operationType?: string;
      fullDocument?: ExperimentDocument;
    }) => {
      const updated = change.fullDocument;
      if (change.operationType !== "update" || !updated) return;
      if (
        updated.execution.experimentExecutionId !==
        execution.experimentExecutionId
      ) {
        res.write(
          `event: done\ndata: ${JSON.stringify({ status: "superseded" })}\n\n`,
        );
        client.cleanup();
        return;
      }
      const updatedReadiness = readiness(updated.execution);
      if (
        updatedReadiness === "done" ||
        updatedReadiness === "failed" ||
        updatedReadiness === "blocked"
      ) {
        res.write(
          `event: done\ndata: ${JSON.stringify({ status: updatedReadiness })}\n\n`,
        );
        client.cleanup();
      }
    });
    changeStream.on("error", (error: unknown) => {
      console.error(
        `Experiment log change stream failed for ${experiment.experimentId}:`,
        error,
      );
    });
  } catch (error) {
    console.error(
      `Failed to create Experiment log change stream for ${experiment.experimentId}:`,
      error,
    );
  }
  req.on("close", () => client.cleanup());
}

function experimentResponse(experiment: ExperimentDocument) {
  return {
    experimentId: experiment.experimentId,
    projectId: experiment.projectId,
    metadata: {
      name: experiment.metadata.name,
      description: experiment.metadata.description,
      createdBy: experiment.metadata.createdBy,
    },
    revision: {
      experimentRevisionId: experiment.revision.experimentRevisionId,
      revisionNumber: experiment.revision.revisionNumber,
      memberCount: experiment.revision.memberCount,
      reportTemplateIds: experiment.revision.reportTemplateIds,
      ...experimentSelections(experiment.revision),
      createdAt: experiment.revision.createdAt,
    },
    currentExecution: executionResponse(experiment.execution),
    createdAt: experiment.createdAt,
    updatedAt: experiment.updatedAt,
    ...(experiment.deletedAt ? { deletedAt: experiment.deletedAt } : {}),
    ...(experiment.lifecycle
      ? {
          lifecycle: {
            operationId: experiment.lifecycle.operationId,
            phase: experiment.lifecycle.phase,
            stateVersion: experiment.lifecycle.stateVersion,
            progress: experiment.lifecycle.progress,
            blocking: experiment.lifecycle.blocking,
            deleteRequestedAt: experiment.lifecycle.deleteRequestedAt,
            ...(experiment.lifecycle.deleteCompletedAt
              ? { deleteCompletedAt: experiment.lifecycle.deleteCompletedAt }
              : {}),
            ...(experiment.lifecycle.restoreRequestedAt
              ? { restoreRequestedAt: experiment.lifecycle.restoreRequestedAt }
              : {}),
          },
        }
      : {}),
  };
}

/** Publication responses use the same bounded first member page as detail reads. */
async function resolvedExperimentResponse(ctx: RouteContext, experiment: ExperimentDocument) {
  const page = await readMemberPage(ctx, experiment.projectId, experiment.experimentId, experiment.execution, { requestLimit: 25, requestOffset: 0 }, false);
  const response = experimentResponse(experiment);
  return { ...response, currentExecution: { ...response.currentExecution, ...page } };
}

function encodeExecutionCursor(revisionNumber: number, attemptNumber: number): string {
  return Buffer.from(JSON.stringify({ v: 2, revisionNumber, attemptNumber }), "utf8").toString(
    "base64url",
  );
}

function decodeExecutionCursor(cursor: string, headRevision: number): { revisionNumber: number; attemptNumber: number } | undefined {
  if (!cursor) return undefined;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    const result = z.discriminatedUnion("v", [
      z.object({
        v: z.literal(1),
        attemptNumber: z.number().int().positive(),
        // Accept cursors issued before attemptNumber became the sole sort key.
        experimentExecutionId: z.string().min(1).optional(),
      }).strict(),
      z.object({ v: z.literal(2), revisionNumber: z.number().int().positive().max(headRevision), attemptNumber: z.number().int().positive() }).strict(),
    ])
      .safeParse(parsed);
    if (result.success) {
      return { revisionNumber: result.data.v === 1 ? headRevision : result.data.revisionNumber, attemptNumber: result.data.attemptNumber };
    }
  } catch {
    // Converted to the route's standard 400 below.
  }
  return undefined;
}

export function registerExperimentsRoutes(ctx: RouteContext): void {
  registerRepresentedProfileRoutes(ctx, () => store(ctx), experimentVisibility());
  apiRoute(ctx.app, ctx.registry, {
    method: "post",
    path: "/api/v1/experiments",
    tags: ["Experiments"],
    summary: "Create an experiment and zero or more new requests",
    description:
      "Canonical composition endpoint. Request and run IDs are minted before insertion; " +
      "the exact revision/execution is then finalized idempotently.",
    query: ProjectIdQuerySchema,
    body: CreateExperimentInputSchema,
    response: CreateExperimentResponseSchema,
    errorResponses: {
      400: { description: "Invalid request selection" },
      404: { description: "Request not found" },
      409: { description: "Experiment identity conflict" },
    },
    handler: async (req, res) => {
      const projectId = getQueryProjectId(req);
      const reportTemplateIds = canonicalTemplateIds(
        req.body.reportTemplateIds,
      );
      let taxonomy: ExperimentDocument["revision"]["taxonomy"];
      try {
        if (req.body.taxonomyRef) taxonomy = await resolveExperimentTaxonomy(ctx, projectId, req.body.taxonomyRef);
      } catch (error) {
        if (!sendMembershipError(res, error)) throw error;
        return;
      }
      const invalidReportTemplateIds =
        await invalidManualExperimentTemplateIds(
          ctx,
          projectId,
          reportTemplateIds,
        );
      if (invalidReportTemplateIds.length > 0) {
        res.status(400).json({
          error: "Invalid Experiment report template selection",
          invalidReportTemplateIds,
        });
        return;
      }
      const experimentId = uuidv4();
      const experimentExecutionId = uuidv4();
      const experimentRevisionId = uuidv4();
      const now = new Date();
      if (req.body.mode === "attach") {
        try {
          const result = await membership(ctx).createFromExisting({
            intents: creationIntents(ctx.db),
            projectId,
            experimentId,
            experimentExecutionId,
            experimentRevisionId,
            metadata: req.body.metadata,
            requestIds: req.body.requestIds,
            reportTemplateIds,
            taxonomy,
            baseline: req.body.baseline,
            now,
          });
          res.status(201).json({
            experiment: await resolvedExperimentResponse(
              ctx,
              result.experiment,
            ),
            requestIds: result.attachedRequestIds,
          });
        } catch (error) {
          if (!sendMembershipError(res, error)) throw error;
        }
        return;
      }
      let requestDocs: RequestDocument[];
      let baseline: ExperimentDocument["revision"]["baseline"];
      try {
        const prepared = await prepareExperimentRequests(ctx, projectId, experimentId, req.body.requests ?? [], now,
          req.body.mode === "create" ? req.body.baseline : undefined);
        requestDocs = prepared.requests;
        baseline = prepared.baseline;
      } catch (error) {
        if (sendMembershipError(res, error)) return;
        if (!(error instanceof SubmissionError)) throw error;
        res.status(error.status).json(error.payload);
        return;
      }
      const { metadata } = req.body;
      const finalized = await publishExperimentCreation({
        experimentId, projectId, experimentRevisionId, experimentExecutionId, metadata, reportTemplateIds, taxonomy, baseline, now, requestDocs,
        definitionFingerprint: fingerprintExperimentPayload({ metadata, requests: req.body.requests ?? [], reportTemplateIds, taxonomy, baseline }),
        intents: creationIntents(ctx.db), requests: ctx.requestCollection, store: store(ctx),
      });
      if (!finalized) {
        res.status(409).json({ error: "Experiment finalization contention" });
        return;
      }
      res.status(201).json({
        experiment: await resolvedExperimentResponse(ctx, finalized),
        requestIds: requestDocs.map((doc) => doc._id),
      });
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "post",
    path: "/api/v1/experiments/:id/requests",
    tags: ["Experiments"],
    summary: "Attach existing attempts or create new requests in this Experiment",
    params: z.object({ id: z.string().min(1) }),
    query: ProjectIdQuerySchema,
    body: AddExperimentInputSchema,
    response: MembershipResponseSchema,
    errorResponses: {
      404: { description: "Experiment or request not found" },
      409: { description: "Stale revision or membership conflict" },
    },
    handler: async (req, res) => {
      try {
        const input = {
          projectId: getQueryProjectId(req),
          experimentId: req.params.id,
          expectedExperimentRevisionId:
            req.body.expectedExperimentRevisionId,
        };
        const coordinator = membership(ctx);
        const body = req.body;
        const result = body.mode === "attach"
          ? await coordinator.add({ ...input, requestIds: body.requestIds })
          : await coordinator.createMembers(input, body.requests, ctx);
        res.status(201).json(await membershipResponse(ctx, result));
      } catch (error) {
        if (error instanceof SubmissionError) { res.status(error.status).json(error.payload); return; }
        if (!sendMembershipError(res, error)) throw error;
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "put", path: "/api/v1/experiments/:id/taxonomy", tags: ["Experiments"],
    summary: "Select an exact taxonomy revision without restarting member runs",
    params: z.object({ id: z.string().min(1) }), query: ProjectIdQuerySchema,
    body: z.object({ ...guarded, taxonomyRef: TaxonomyRefSchema }).strict(), response: ExperimentResponseSchema,
    errorResponses: { 400: { description: "Invalid taxonomy" }, 409: { description: "Stale revision or unavailable producer" } },
    handler: async (req, res) => {
      try {
        const projectId = getQueryProjectId(req);
        const experiment = await membership(ctx).editSelection({ projectId, experimentId: req.params.id,
          expectedExperimentRevisionId: req.body.expectedExperimentRevisionId }, async () => ({
          type: "taxonomy", taxonomy: await resolveExperimentTaxonomy(ctx, projectId, req.body.taxonomyRef),
        }));
        res.json(await resolvedExperimentResponse(ctx, experiment));
      } catch (error) { if (!sendMembershipError(res, error)) throw error; }
    },
  });
  apiRoute(ctx.app, ctx.registry, {
    method: "put", path: "/api/v1/experiments/:id/baseline", tags: ["Experiments"],
    summary: "Select an exact member profile version without restarting assessments",
    params: z.object({ id: z.string().min(1) }), query: ProjectIdQuerySchema,
    body: z.object({ ...guarded, baseline: BaselineVersionInput }).strict(), response: ExperimentResponseSchema,
    errorResponses: { 400: { description: "Baseline not represented or does not identify one member profile" }, 409: { description: "Stale revision" } },
    handler: async (req, res) => {
      try {
        const experiment = await membership(ctx).editSelection({ projectId: getQueryProjectId(req), experimentId: req.params.id,
          expectedExperimentRevisionId: req.body.expectedExperimentRevisionId }, async () => ({ type: "baseline", profileVersionId: req.body.baseline }));
        res.json(await resolvedExperimentResponse(ctx, experiment));
      } catch (error) { if (!sendMembershipError(res, error)) throw error; }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "delete",
    path: "/api/v1/experiments/:id/requests",
    tags: ["Experiments"],
    summary: "Remove requests from an Experiment",
    params: z.object({ id: z.string().min(1) }),
    query: ProjectIdQuerySchema,
    body: MembershipInputSchema,
    response: MembershipResponseSchema,
    errorResponses: {
      404: { description: "Experiment or request not found" },
      409: { description: "Stale revision or membership conflict" },
    },
    handler: async (req, res) => {
      try {
        const result = await membership(ctx).remove({
          projectId: getQueryProjectId(req),
          experimentId: req.params.id,
          expectedExperimentRevisionId:
            req.body.expectedExperimentRevisionId,
          requestIds: req.body.requestIds,
        });
        res.status(201).json(await membershipResponse(ctx, result));
      } catch (error) {
        if (!sendMembershipError(res, error)) throw error;
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/experiments",
    tags: ["Experiments"],
    summary: "List experiments",
    query: PageQuerySchema,
    response: ExperimentListResponseSchema,
    handler: async (req, res) => {
      const { limit, after } = req.query;
      // List views never fetch vectors, chunks, member runs, or unpublished journals.
      const rows = await ctx.experimentCollection.find({
        projectId: getQueryProjectId(req), finalizedAt: { $exists: true },
        ...experimentVisibility(req.query.includeDeleted),
        ...(after ? { _id: { $gt: after } } : {}),
      }, { projection: executionProjection(true) }).sort({ _id: 1 }).limit(limit + 1).toArray();
      res.json({
        data: rows.slice(0, limit).map(experimentResponse),
        ...(rows.length > limit ? { nextCursor: rows[limit - 1].experimentId } : {}),
      });
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/experiments/:id",
    tags: ["Experiments"],
    summary: "Get an experiment",
    params: z.object({ id: z.string().min(1) }),
    query: MemberPageQuery,
    response: ExperimentResponseSchema,
    errorResponses: { 404: { description: "Experiment not found" } },
    handler: async (req, res) => {
      const projectId = getQueryProjectId(req);
      const experiment = await ctx.experimentCollection.findOne({
        projectId, _id: req.params.id, finalizedAt: { $exists: true }, ...experimentVisibility(req.query.includeDeleted),
      }, { projection: executionProjection(true, req.query) });
      if (!experiment) {
        res.status(404).json({ error: "Experiment not found" });
        return;
      }
      const response = experimentResponse(experiment);
      const page = await readMemberPage(ctx, projectId, req.params.id, experiment.execution, req.query);
      res.json({ ...response, currentExecution: { ...response.currentExecution, ...page } });
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "delete",
    path: "/api/v1/experiments/:id",
    tags: ["Experiments"],
    summary: "Start or resume cascading Experiment deletion",
    description:
      "Returns 202 with a stable lifecycle operation ID. Poll the lifecycle " +
      "endpoint until phase is deleted or blockers require intervention.",
    params: z.object({ id: z.string().min(1) }),
    query: ProjectIdQuerySchema,
    response: ExperimentLifecycleResponseSchema,
    successStatus: 202,
    errorResponses: {
      404: { description: "Experiment not found" },
      409: { description: "Experiment or exact member coding, handlers, reports or publication is nonterminal, or an incompatible mutation is active" },
    },
    handler: async (req, res) => {
      try {
        const experiment = await lifecycle(ctx).startDelete(
          getQueryProjectId(req),
          req.params.id,
        );
        res.status(202).json(lifecycleResponse(experiment));
      } catch (error) {
        if (!sendLifecycleError(res, error)) throw error;
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "post",
    path: "/api/v1/experiments/:id/restore",
    tags: ["Experiments"],
    summary: "Start or resume cascading Experiment restore",
    description: "Visibility-only restoration preserves exact attempts and results. Returns the normal Experiment when complete or already active; 202 progress only while pending.",
    params: z.object({ id: z.string().min(1) }),
    query: ProjectIdQuerySchema,
    response: ExperimentResponseSchema,
    successStatus: 200,
    errorResponses: {
      202: { description: "Restore cascade is pending", schema: ExperimentLifecycleResponseSchema },
      404: { description: "Experiment not found" },
      409: { description: "Conflicting lifecycle/publication intent or invalid recoverability" },
    },
    handler: async (req, res) => {
      try {
        const experiment = await lifecycle(ctx).startRestore(
          getQueryProjectId(req),
          req.params.id,
        );
        if (experiment.lifecycle) {
          res.status(202).json(lifecycleResponse(experiment));
        } else {
          res.status(200).json(experimentResponse(experiment));
        }
      } catch (error) {
        if (!sendLifecycleError(res, error)) throw error;
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/experiments/:id/lifecycle",
    tags: ["Experiments"],
    summary: "Get and repair Experiment lifecycle progress",
    params: z.object({ id: z.string().min(1) }),
    query: ProjectIdQuerySchema,
    response: z.union([ExperimentLifecycleResponseSchema, ExperimentResponseSchema]),
    errorResponses: {
      404: { description: "Experiment not found" },
      409: { description: "Deleted Experiment has no recoverable operation or a conflicting intent won a repair race" },
    },
    handler: async (req, res) => {
      try {
        const experiment = await lifecycle(ctx).repair(
          getQueryProjectId(req),
          req.params.id,
        );
        res.json(experiment.lifecycle ? lifecycleResponse(experiment) : experimentResponse(experiment));
      } catch (error) {
        if (!sendLifecycleError(res, error)) throw error;
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "put",
    path: "/api/v1/experiments/:id/report-templates",
    tags: ["Experiments"],
    summary: "Replace manually selected Experiment report templates",
    description:
      "Selection is an unordered set. A real change creates a new Experiment " +
      "revision and execution; duplicate- or order-only changes are no-ops.",
    params: z.object({ id: z.string().min(1) }),
    query: ProjectIdQuerySchema,
    body: ReportTemplateSelectionInputSchema,
    response: ExperimentResponseSchema,
    errorResponses: {
      400: { description: "One or more template IDs are not selectable" },
      404: { description: "Experiment not found" },
      409: { description: "Stale Experiment revision" },
    },
    handler: async (req, res) => {
      const projectId = getQueryProjectId(req);
      const reportTemplateIds = canonicalTemplateIds(
        req.body.reportTemplateIds,
      );
      const invalidReportTemplateIds =
        await invalidManualExperimentTemplateIds(
          ctx,
          projectId,
          reportTemplateIds,
        );
      if (invalidReportTemplateIds.length > 0) {
        res.status(400).json({
          error: "Invalid Experiment report template selection",
          invalidReportTemplateIds,
        });
        return;
      }
      const experimentStore = store(ctx);
      const current = await experimentStore.get(projectId, req.params.id);
      if (!current) {
        res.status(404).json({ error: "Experiment not found" });
        return;
      }
      if (
        current.revision.experimentRevisionId !==
        req.body.expectedExperimentRevisionId
      ) {
        res.status(409).json({
          error: "Experiment revision is stale",
          experimentRevisionId:
            current.revision.experimentRevisionId,
        });
        return;
      }
      const updated = await experimentStore.replaceReportTemplates({
        projectId,
        experimentId: req.params.id,
        expectedExperimentRevisionId:
          current.revision.experimentRevisionId,
        expectedRevisionNumber: current.revision.revisionNumber,
        expectedExperimentExecutionId:
          current.execution.experimentExecutionId,
        expectedExecutionVersion: current.execution.version,
        nextExperimentRevisionId: uuidv4(),
        nextExperimentExecutionId: uuidv4(),
        reportTemplateIds,
        reusableTemplateVersionIds: Object.fromEntries(
          (
            await ctx.reportTemplateCollection
              .find({
                projectId,
                subject: "experiment",
                enabled: true,
                deletedAt: { $exists: false },
                $or: [
                  {
                    id: { $in: reportTemplateIds },
                    trigger: { $exists: false },
                  },
                  {
                    "trigger.type": {
                      $in: ["always", "run-report-templates"],
                    },
                  },
                ],
              })
              .project({ id: 1, currentVersionId: 1 })
              .toArray()
          ).map((template) => [
            template.id,
            template.currentVersionId,
          ]),
        ),
      });
      if (!updated) {
        res.status(409).json({
          error: "Experiment report template update contention",
          experimentRevisionId:
            current.revision.experimentRevisionId,
        });
        return;
      }
      res.json(await resolvedExperimentResponse(ctx, updated));
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/experiments/:id/executions",
    tags: ["Experiments"],
    summary: "List current and historical experiment executions",
    params: z.object({ id: z.string().min(1) }),
    query: ProjectIdQuerySchema.extend({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      after: CursorSchema,
      includeDeleted: z.enum(["true", "false"]).optional(),
    }),
    response: ExecutionListResponseSchema,
    errorResponses: { 404: { description: "Experiment not found" } },
    handler: async (req, res) => {
      const projectId = getQueryProjectId(req);
      const experiment = await ctx.experimentCollection.findOne({
        _id: req.params.id,
        projectId,
        finalizedAt: { $exists: true },
        ...experimentVisibility(req.query.includeDeleted),
      }, { projection: executionProjection(true) });
      if (!experiment) {
        res.status(404).json({ error: "Experiment not found" });
        return;
      }
      const headRevision = experiment.revision.revisionNumber;
      const after = req.query.after ? decodeExecutionCursor(req.query.after, headRevision) : undefined;
      if (req.query.after && after === undefined) {
        res.status(400).json({ error: "Invalid experiment cursor" });
        return;
      }
      // Attempts restart at 1 on every definition change. Read contiguous revision ranges
      // newest-first, retaining the indexed single-field attempt sort within each range.
      const executions = after ? [] : [{ execution: experiment.execution, revision: headRevision }];
      for (let revision = after?.revisionNumber ?? headRevision; revision >= 1 && executions.length <= req.query.limit; revision--) {
        const upper = revision === after?.revisionNumber ? after.attemptNumber :
          revision === headRevision ? experiment.execution.attemptNumber : undefined;
        if (upper === 1) continue;
        const rows = await ctx.experimentExecutionsCollection.find({
          projectId: experiment.projectId, experimentId: req.params.id, "revision.revisionNumber": revision,
          ...(upper && { attemptNumber: { $lt: upper } }),
        }, { projection: executionProjection(false) }).sort({ attemptNumber: -1 }).limit(req.query.limit + 1 - executions.length).toArray();
        if (!upper && !rows.length) throw new Error("Missing archived Experiment revision");
        executions.push(...rows.map(execution => ({ execution, revision })));
      }
      const data = executions.slice(0, req.query.limit).map(row => executionResponse(row.execution));
      const hasMore = executions.length > req.query.limit;
      const last = executions[Math.min(data.length, executions.length) - 1];
      res.json({
        data,
        ...(hasMore && last
          ? {
              nextCursor: encodeExecutionCursor(last.revision, last.execution.attemptNumber),
            }
          : {}),
      });
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/experiments/:id/executions/:experimentExecutionId",
    tags: ["Experiments"],
    summary: "Get one exact experiment execution",
    params: z.object({
      id: z.string().min(1),
      experimentExecutionId: z.string().min(1),
    }),
    query: MemberPageQuery,
    response: ExecutionResponseSchema,
    errorResponses: { 404: { description: "Experiment execution not found" } },
    handler: async (req, res) => {
      const projectId = getQueryProjectId(req);
      const experiment = await ctx.experimentCollection.findOne({
        _id: req.params.id,
        projectId,
        finalizedAt: { $exists: true },
        ...experimentVisibility(req.query.includeDeleted),
      }, { projection: executionProjection(true, req.query) });
      if (!experiment) {
        res.status(404).json({ error: "Experiment execution not found" });
        return;
      }
      const execution = experiment.execution.experimentExecutionId === req.params.experimentExecutionId
        ? experiment.execution
        : await ctx.experimentExecutionsCollection.findOne({
            _id: req.params.experimentExecutionId, projectId, experimentId: req.params.id,
          }, { projection: executionProjection(false, req.query) });
      if (!execution) {
        res.status(404).json({ error: "Experiment execution not found" });
        return;
      }
      const page = await readMemberPage(ctx, projectId, req.params.id, execution, req.query);
      res.json({ ...executionResponse(execution), ...page });
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/experiments/:id/executions/:experimentExecutionId/reports",
    tags: ["Reports"],
    summary: "List reports for one exact Experiment execution",
    params: z.object({
      id: z.string().min(1),
      experimentExecutionId: z.string().min(1),
    }),
    query: ProjectIdQuerySchema.extend({
      includeDeleted: z.enum(["true", "false"]).optional(),
    }),
    response: z.array(ReportResponseSchema),
    errorResponses: { 404: { description: "Experiment execution not found" } },
    handler: async (req, res) => {
      const projectId = getQueryProjectId(req);
      const parent = req.query.includeDeleted === "true"
        ? await store(ctx).getIncludingDeleted(projectId, req.params.id)
        : await store(ctx).get(projectId, req.params.id);
      const execution = parent
        ? await store(ctx).getExecution({
        projectId,
        experimentId: req.params.id,
        experimentExecutionId: req.params.experimentExecutionId,
        includeDeleted: req.query.includeDeleted === "true",
          })
        : null;
      if (!execution) {
        res.status(404).json({ error: "Experiment execution not found" });
        return;
      }
      const reports = await ctx.reportCollection
        .find({
          projectId,
          experimentId: req.params.id,
          experimentExecutionId: req.params.experimentExecutionId,
          ...(req.query.includeDeleted === "true"
            ? {}
            : { deletedAt: { $exists: false } }),
        })
        .sort({ createdAt: -1 })
        .toArray();
      res.json(reports.map(({ experimentGeneration: _internal, ...report }) => ({ ...report, id: report._id })));
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "post",
    path: "/api/v1/experiments/:id/executions/:experimentExecutionId/reports/:templateId/retry",
    tags: ["Reports"],
    summary: "Retry one current Experiment template report",
    description:
      "Creates a new append-only report version in the same exact Experiment " +
      "execution and preserves the frozen immutable template identity.",
    params: z.object({
      id: z.string().min(1),
      experimentExecutionId: z.string().min(1),
      templateId: z.string().min(1),
    }),
    query: ProjectIdQuerySchema,
    response: ReportResponseSchema,
    errorResponses: {
      404: { description: "Experiment template report not found" },
      409: { description: "Execution is stale or report is already active" },
    },
    handler: async (req, res) => {
      const projectId = getQueryProjectId(req);
      const experimentStore = store(ctx);
      const experiment = await experimentStore.get(projectId, req.params.id);
      const summary =
        experiment?.execution.reportTemplates[req.params.templateId];
      if (
        !experiment ||
        experiment.execution.experimentExecutionId !==
          req.params.experimentExecutionId ||
        !summary ||
        !summary.templateVersionId ||
        !summary.templateVersion ||
        !summary.templateContentFingerprint
      ) {
        res.status(404).json({
          error: "Experiment template report not found",
        });
        return;
      }
      if (
        summary.status === "queued" ||
        (summary.status === "failed" && summary.blockers.length > 0) ||
        summary.status === "processing" ||
        summary.status === "waiting" ||
        summary.status === "not-applicable" ||
        summary.status === "unavailable"
      ) {
        res.status(409).json({
          error: `Experiment template report cannot be retried from ${summary.status}`,
        });
        return;
      }
      const previous = await ctx.reportCollection.findOne(
        {
          projectId,
          experimentId: req.params.id,
          experimentExecutionId: req.params.experimentExecutionId,
          templateId: req.params.templateId,
          templateVersionId: summary.templateVersionId,
        },
        { sort: { reportVersion: -1, createdAt: -1 } },
      );
      const now = new Date();
      const reportVersion = (previous?.reportVersion ?? 0) + 1;
      if (previous?.status === "pending" || previous?.status === "generating") {
        res.status(409).json({ error: "The current template report is still being published" });
        return;
      }
      const reportId = `experiment-report-${createHash("sha256")
        .update(
          JSON.stringify([
            req.params.experimentExecutionId,
            req.params.templateId,
            summary.templateVersionId,
            reportVersion,
          ]),
        )
        .digest("base64url")}`;
      const report = {
        _id: reportId,
        projectId,
        experimentId: req.params.id,
        experimentExecutionId: req.params.experimentExecutionId,
        templateId: req.params.templateId,
        templateVersionId: summary.templateVersionId,
        templateVersion: summary.templateVersion,
        templateContentFingerprint:
          summary.templateContentFingerprint,
        reportVersion,
        ...(previous ? { supersedesReportId: previous._id } : {}),
        status: "pending" as const,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await ctx.reportCollection.insertOne(report);
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.toLowerCase().includes("duplicate")
        ) {
          res.status(409).json({
            error: "Experiment report retry contention",
          });
          return;
        }
        throw error;
      }
      const updated = await experimentStore.updateReportTemplateSummaries({
        projectId,
        experimentId: req.params.id,
        experimentExecutionId: req.params.experimentExecutionId,
        expectedExecutionVersion: experiment.execution.version,
        summaries: {
          ...experiment.execution.reportTemplates,
          [req.params.templateId]: {
            ...summary,
            status: "queued",
            claimToken: uuidv4(),
            blockerCount: 0,
            blockers: [],
            report: {
              reportId,
              url: `/api/v1/reports/${reportId}`,
              updatedAt: now,
            },
            updatedAt: now,
            error: undefined,
          },
        },
        previousSummaries: experiment.execution.reportTemplates,
        now,
      });
      if (!updated) {
        await ctx.reportCollection.updateOne(
          { _id: reportId, projectId },
          {
            $set: {
              status: "failed",
              error: "Experiment report retry contention",
              updatedAt: new Date(),
            },
          },
        );
        res.status(409).json({
          error: "Experiment report retry contention",
        });
        return;
      }
      res.status(201).json({ ...report, id: report._id });
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/experiments/:id/executions/:experimentExecutionId/reports/:reportId/structured",
    tags: ["Reports"],
    summary: "Download structured JSON for an exact Experiment report",
    params: z.object({
      id: z.string().min(1),
      experimentExecutionId: z.string().min(1),
      reportId: z.string().min(1),
    }),
    query: ProjectIdQuerySchema,
    response: z.any(),
    rawResponse: true,
    errorResponses: {
      404: { description: "Experiment report or structured artifact not found" },
    },
    handler: async (req, res) => {
      const projectId = getQueryProjectId(req);
      const report = await ctx.reportCollection.findOne({
        _id: req.params.reportId,
        projectId,
        experimentId: req.params.id,
        experimentExecutionId: req.params.experimentExecutionId,
        deletedAt: { $exists: false },
      }, { projection: { structuredArtifact: 1 } });
      if (!report?.structuredArtifact) {
        res.status(404).json({
          error: "Experiment report structured artifact not found",
        });
        return;
      }
      await sendStructuredReport(res, ctx.blobStorage, req.params.reportId, report.structuredArtifact.url);
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/experiments/:id/executions/:experimentExecutionId/logs",
    tags: ["Experiments"],
    summary: "Stream logs for one exact Experiment execution",
    params: z.object({
      id: z.string().min(1),
      experimentExecutionId: z.string().min(1),
    }),
    query: ProjectIdQuerySchema.extend({
      fromStart: z.enum(["true", "false"]).optional(),
    }),
    response: z.any(),
    rawResponse: true,
    responseDescription: "Server-sent event stream of log entries",
    errorResponses: { 404: { description: "Experiment execution not found" } },
    handler: async (req, res) => {
      const projectId = getQueryProjectId(req);
      const experiment = await store(ctx).get(projectId, req.params.id);
      const execution = experiment
        ? await store(ctx).getExecution({
            projectId,
            experimentId: req.params.id,
            experimentExecutionId: req.params.experimentExecutionId,
          })
        : null;
      if (!experiment || !execution) {
        res.status(404).json({ error: "Experiment execution not found" });
        return;
      }
      await streamExperimentExecutionLogs(
        ctx,
        req,
        res,
        experiment,
        execution,
        req.query.fromStart === "true",
      );
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "post",
    path: "/api/v1/experiments/:id/retry",
    tags: ["Experiments"],
    summary: "Retry current experiment processing",
    params: z.object({ id: z.string().min(1) }),
    query: ProjectIdQuerySchema,
    body: z.object({ experimentExecutionId: z.string().min(1) }),
    response: RetryExperimentResponseSchema,
    errorResponses: {
      404: { description: "Experiment not found" },
      409: { description: "Execution is stale or cannot be retried" },
    },
    handler: async (req, res) => {
      const projectId = getQueryProjectId(req);
      const experimentStore = store(ctx);
      const current = await experimentStore.get(projectId, req.params.id);
      if (!current) {
        res.status(404).json({ error: "Experiment not found" });
        return;
      }
      if (
        current.execution.experimentExecutionId !==
        req.body.experimentExecutionId
      ) {
        res.status(409).json({
          error: "Experiment execution is stale",
          experimentExecutionId:
            current.execution.experimentExecutionId,
          blockers: current.execution.blocking,
        });
        return;
      }
      const retried = await experimentStore.retryCurrent({
        projectId,
        experimentId: req.params.id,
        expectedExperimentExecutionId:
          req.body.experimentExecutionId,
        expectedExecutionVersion: current.execution.version,
        nextExperimentExecutionId: uuidv4(),
      });
      if (!retried) {
        res.status(409).json({
          error: "Experiment retry could not be published",
          experimentExecutionId:
            current.execution.experimentExecutionId,
          blockers: current.execution.blocking,
        });
        return;
      }
      res.status(201).json({
        experimentId: retried.experimentId,
        experimentExecutionId:
          retried.execution.experimentExecutionId,
        attemptNumber: retried.execution.attemptNumber,
        readiness: readiness(retried.execution),
        blockers: retried.execution.blocking,
      });
    },
  });
}
