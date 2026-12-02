// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { DequeuedMessageItem } from "@azure/storage-queue";
import { randomUUID } from "node:crypto";
import {
  BaseQueueProcessor,
  BlobStorage,
  type BaseQueueProcessorConfig,
  type CriteriaDocument,
  EXPERIMENT_READOUT_SCHEMA_ID,
  EXPERIMENT_READOUT_SCHEMA_VERSION,
  type ExperimentDocument,
  type ExperimentExecutionHistoryDocument,
  type ExperimentQueueMessagePayload,
  ExperimentStore,
  startClaimRenewal,
  type LogEvent,
  type Reporter,
  type ReportDocument,
  type ReportTemplateVersionDocument,
  type RequestDocument,
  type RunHistoryDocument,
  type RunState,
  TokenManagerClient,
  type VisibilityHeartbeat,
  withRetry,
} from "shared";
import {
  renderExperimentReadoutMarkdown,
  type ExactRunEvidence,
  type ExperimentEvidence,
} from "./readout-builder.js";
import { generateExperimentReadout } from "./readout-generator.js";
import { generateExperimentTemplateReport } from "./experiment-report-generator.js";

const HANDLER_ID = "pp-readout";
const HANDLER_VERSION = 1;

export interface ReadoutQueueProcessorConfig extends BaseQueueProcessorConfig {
  model: string;
  sessionTimeoutMs: number;
  tokenManagerUrl?: string;
}

interface ReadoutQueueMessage extends ExperimentQueueMessagePayload {
  type: "readout";
  projectId: string;
  handlerId: string;
  handlerVersion: number;
  claimToken: string;
  executionVersion: number;
}

interface ExperimentReportQueueMessage extends ExperimentQueueMessagePayload {
  type: "experiment-report";
  projectId: string;
  templateId: string;
  templateVersionId: string;
  claimToken: string;
  executionVersion: number;
  reportId: string;
}

type ReportOutcome =
  | { status: "done"; content: string; reporter: Reporter }
  | { status: "unavailable" | "failed"; error: string };
type StagedReport = ReturnType<typeof reportIdentity> & {
  _id: string; reportId: string; outcome: ReportOutcome;
};
type WorkerLog = (level: LogEvent["level"], message: string, data?: Record<string, unknown>) => Promise<void>;

function reportIdentity(job: ExperimentReportQueueMessage) {
  return { projectId: job.projectId, experimentId: job.experimentId, experimentExecutionId: job.experimentExecutionId,
    templateId: job.templateId, templateVersionId: job.templateVersionId };
}

function isReadoutMessage(
  payload: Record<string, unknown> | undefined,
): payload is Record<string, unknown> & ReadoutQueueMessage {
  return payload?.type === "readout" &&
    typeof payload.projectId === "string" &&
    typeof payload.experimentId === "string" &&
    typeof payload.experimentExecutionId === "string" &&
    payload.handlerId === HANDLER_ID &&
    payload.handlerVersion === HANDLER_VERSION &&
    typeof payload.claimToken === "string" &&
    typeof payload.executionVersion === "number";
}

function isExperimentReportMessage(
  payload: Record<string, unknown> | undefined,
): payload is Record<string, unknown> & ExperimentReportQueueMessage {
  return payload?.type === "experiment-report" &&
    typeof payload.projectId === "string" &&
    typeof payload.experimentId === "string" &&
    typeof payload.experimentExecutionId === "string" &&
    typeof payload.templateId === "string" &&
    typeof payload.templateVersionId === "string" &&
    typeof payload.claimToken === "string" &&
    typeof payload.executionVersion === "number" &&
    typeof payload.reportId === "string";
}

export class ReadoutQueueProcessor extends BaseQueueProcessor<ExperimentDocument> {
  // A read failure before handleRequest must not consume the only delivery
  // able to materialize an already-committed template result.
  protected override readonly deferOnProcessingError = isExperimentReportMessage;
  private readonly readoutConfig: ReadoutQueueProcessorConfig;
  private readonly tokenClient: TokenManagerClient;
  private readonly blobStorage: BlobStorage;

  constructor(config: ReadoutQueueProcessorConfig) {
    super(config, "readout-handler");
    this.readoutConfig = config;
    this.tokenClient = new TokenManagerClient(config.tokenManagerUrl);
    this.blobStorage = new BlobStorage({
      storageAccountName: config.storageAccountName,
      storageConnectionString: config.storageConnectionString,
    });
  }

  protected override extractDocumentId(payload: Record<string, unknown>): string {
    return typeof payload.experimentId === "string" ? payload.experimentId : "";
  }

  protected override async handleRequest(
    _experiment: ExperimentDocument,
    message: DequeuedMessageItem,
    heartbeat: VisibilityHeartbeat,
    log: (
      level: LogEvent["level"],
      message: string,
      data?: Record<string, unknown>,
    ) => Promise<void>,
    payload?: Record<string, unknown>,
  ): Promise<void> {
    if (isExperimentReportMessage(payload)) {
      const acknowledge = await this.processTemplateReport(payload, log);
      if (acknowledge) await this.safeDeleteMessage(message.messageId, heartbeat.stop());
      else await this.safeDeferMessage(message.messageId, heartbeat.stop(), 30);
      return;
    }
    if (!isReadoutMessage(payload)) {
      await log("warn", "Discarding unsupported readout queue payload", {
        payload,
      });
      await this.safeDeleteMessage(message.messageId, heartbeat.stop());
      return;
    }

    const store = this.experimentStore();
    const claimed = await withRetry(() =>
      store.claimHandler({
        projectId: payload.projectId,
        experimentId: payload.experimentId,
        experimentExecutionId: payload.experimentExecutionId,
        expectedExecutionVersion: payload.executionVersion,
        handlerId: payload.handlerId,
        handlerVersion: payload.handlerVersion,
        claimToken: payload.claimToken,
      })
    );
    if (!claimed) {
      await log("info", "Discarding stale or duplicate readout message", {
        experimentId: payload.experimentId,
        experimentExecutionId: payload.experimentExecutionId,
      });
      await this.safeDeleteMessage(message.messageId, heartbeat.stop());
      return;
    }

    try {
      let completionVersion = await this.currentClaimVersion(payload);
      if (completionVersion === null) return;
      const evidence = await this.loadEvidence(payload);

      completionVersion = await this.currentClaimVersion(payload);
      if (completionVersion === null) return;
      const githubToken = await this.tokenClient.acquireToken("copilot-sdk");

      completionVersion = await this.currentClaimVersion(payload);
      if (completionVersion === null) return;
      const readout = await generateExperimentReadout({
        evidence,
        model: this.readoutConfig.model,
        githubToken,
        timeoutMs: this.readoutConfig.sessionTimeoutMs,
        log,
      });
      const markdown = renderExperimentReadoutMarkdown(readout);

      completionVersion = await this.currentClaimVersion(payload);
      if (completionVersion === null) return;
      const reportId = randomUUID();
      const structuredUrl = await this.blobStorage.uploadJson(
        `reports/${reportId}/structured.json`,
        readout,
      );

      completionVersion = await this.currentClaimVersion(payload);
      if (completionVersion === null) return;
      const now = new Date();
      const report: ReportDocument = {
        _id: reportId,
        projectId: payload.projectId,
        experimentId: payload.experimentId,
        experimentExecutionId: payload.experimentExecutionId,
        reporter: {
          id: HANDLER_ID,
          name: "Experiment Readout",
          gitHash: process.env.GIT_COMMIT || "unknown",
          model: this.readoutConfig.model,
          agentId: "copilot-sdk",
          agentVersion: process.env.COPILOT_SDK_VERSION || "unknown",
        },
        content: markdown,
        structuredArtifact: {
          schemaId: EXPERIMENT_READOUT_SCHEMA_ID,
          schemaVersion: EXPERIMENT_READOUT_SCHEMA_VERSION,
          contentType: "application/json",
          url: structuredUrl,
        },
        status: "completed",
        createdAt: now,
        updatedAt: now,
      };
      await withRetry(() =>
        this.db.collection<ReportDocument>("reports").insertOne(report)
      );

      completionVersion = await this.currentClaimVersion(payload);
      const completed = completionVersion === null
        ? null
        : await withRetry(() =>
          store.completeHandler({
            projectId: payload.projectId,
            experimentId: payload.experimentId,
            experimentExecutionId: payload.experimentExecutionId,
            expectedExecutionVersion: completionVersion,
            handlerId: payload.handlerId,
            handlerVersion: payload.handlerVersion,
            claimToken: payload.claimToken,
            status: "done",
            report: {
              reportId,
              url: `/api/v1/reports/${reportId}`,
              updatedAt: now,
            },
          })
        );
      if (!completed) {
        await log("warn", "Readout report remained historical after supersession", {
          experimentId: payload.experimentId,
          experimentExecutionId: payload.experimentExecutionId,
          reportId,
        });
      } else {
        await log("info", "Experiment readout completed", {
          experimentId: payload.experimentId,
          experimentExecutionId: payload.experimentExecutionId,
          reportId,
        });
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const completionVersion = await this.currentClaimVersion(payload);
      if (completionVersion !== null) {
        await withRetry(() =>
          store.completeHandler({
            projectId: payload.projectId,
            experimentId: payload.experimentId,
            experimentExecutionId: payload.experimentExecutionId,
            expectedExecutionVersion: completionVersion,
            handlerId: payload.handlerId,
            handlerVersion: payload.handlerVersion,
            claimToken: payload.claimToken,
            status: "failed",
            error: errorMessage,
          })
        );
      }
      await log("error", `Experiment readout failed: ${errorMessage}`, {
        experimentId: payload.experimentId,
        experimentExecutionId: payload.experimentExecutionId,
      });
    } finally {
      await this.safeDeleteMessage(message.messageId, heartbeat.stop());
    }
  }

  private experimentStore(): ExperimentStore {
    return new ExperimentStore({
      experiments: this.collection,
      executions: this.db.collection<ExperimentExecutionHistoryDocument>(
        "experiment-executions",
      ),
      chunks: this.db.collection("experiment-chunks"),
    });
  }

  private async currentClaimVersion(
    payload: ReadoutQueueMessage,
  ): Promise<number | null> {
    const experiment = await withRetry(() =>
      this.experimentStore().get(payload.projectId, payload.experimentId)
    );
    const execution = experiment?.execution;
    const handler = execution?.handlerSummary[payload.handlerId];
    return execution?.experimentExecutionId === payload.experimentExecutionId &&
        !execution.frozenAt &&
        !execution.rollover &&
        handler?.status === "processing" &&
        handler.version === payload.handlerVersion &&
        handler.claimToken === payload.claimToken
      ? execution.version
      : null;
  }

  /** One generation owns the sibling-independent lease; queue visibility
   * protects delivery only. The report's monotonic fence also prevents a
   * delayed first claim from reinstalling itself after takeover. */
  private async processTemplateReport(job: ExperimentReportQueueMessage, log: WorkerLog): Promise<boolean> {
    const store = this.experimentStore();
    const claimed = await store.claimReportTemplate({ ...job, expectedExecutionVersion: job.executionVersion });
    if (!claimed) return this.finishTemplatePublication(job);

    const reports = this.db.collection<ReportDocument>("reports");
    const identity = { _id: job.reportId, ...reportIdentity(job) };
    const generation = { claimToken: job.claimToken, version: claimed.execution.version };
    let lost = false;
    const stop = startClaimRenewal(`template/${job.reportId}/${job.claimToken}`, async expiresAt => {
      try {
        if (!await store.renewReportTemplateLease(job, expiresAt)) lost = true;
      } catch (error) {
        lost = true;
        throw error;
      }
    });
    try {
      const owner = await reports.updateOne({ ...identity, status: { $in: ["pending", "generating"] },
        $or: [{ experimentGeneration: { $exists: false } }, { "experimentGeneration.version": { $lt: generation.version } }],
      }, { $set: { status: "generating", experimentGeneration: generation, updatedAt: new Date() } });
      let decision: { status: ReportOutcome["status"]; error?: string };
      if (!owner.matchedCount) {
        // Pre-lease workers could publish before recording summary completion.
        // Adopt that already-visible result; never overwrite it with a new run.
        const legacy = await reports.findOne({ ...identity, experimentGeneration: { $exists: false },
          status: { $in: ["completed", "failed"] } }, { projection: { status: 1, error: 1 } });
        if (!legacy) return this.finishTemplatePublication(job);
        decision = { status: legacy.status === "completed" ? "done" : "failed", error: legacy.error };
      } else {
        let outcome: ReportOutcome;
        try {
          outcome = await this.generateTemplateOutcome(job, log);
        } catch (error) {
          outcome = { status: "failed", error: String(error instanceof Error ? error.message : error).slice(0, 2048) };
        }
        if (lost) return false;
        const stage = { _id: job.claimToken, ...reportIdentity(job), reportId: job.reportId };
        await this.db.collection<StagedReport>("experiment-template-report-results")
          .updateOne(stage, { $setOnInsert: { ...stage, outcome } }, { upsert: true });
        decision = outcome.status === "done" ? { status: "done" } : { status: outcome.status, error: outcome.error };
      }
      // Another sibling may legitimately advance the version during generation.
      // Refresh only the version; the terminal write still tests the exact owner.
      const current = await store.get(job.projectId, job.experimentId);
      if (!lost && current) {
        await store.completeReportTemplate({ ...job, ...decision, expectedExecutionVersion: current.execution.version });
      }
      return this.finishTemplatePublication(job);
    } finally { stop(); }
  }

  /** The terminal summary (current or archived) is the commit record. A
   * scratch write alone never makes content, failure, or a new pointer public. */
  private async finishTemplatePublication(job: ExperimentReportQueueMessage): Promise<boolean> {
    const execution = await this.experimentStore().getExecution(job);
    const summary = execution?.reportTemplates[job.templateId];
    const stages = this.db.collection<StagedReport>("experiment-template-report-results");
    const stage = { _id: job.claimToken, ...reportIdentity(job), reportId: job.reportId };
    if (!summary || summary.templateVersionId !== job.templateVersionId ||
        summary.report?.reportId !== job.reportId || summary.claimToken !== job.claimToken) {
      await stages.deleteOne(stage);
      return true;
    }
    if (summary.status !== "done" && summary.status !== "failed" && summary.status !== "unavailable") {
      // Queued notices are repaired from the current version by the dispatcher.
      return Boolean(execution?.frozenAt || execution?.rollover || execution?.supersededAt ||
        (summary.status === "queued" && execution?.version !== job.executionVersion));
    }
    const reports = this.db.collection<ReportDocument>("reports");
    const identity = { _id: job.reportId, ...reportIdentity(job) };
    const finalStatus = summary.status === "done" ? "completed" : "failed";
    const staged = await stages.findOne(stage);
    if (staged) {
      if (staged.outcome.status !== summary.status) throw new Error("Committed template report outcome mismatch");
      const outcome = staged.outcome;
      await reports.updateOne({ ...identity, status: "generating", "experimentGeneration.claimToken": job.claimToken }, {
        $set: { status: finalStatus, updatedAt: summary.updatedAt,
          ...(outcome.status === "done" ? { content: outcome.content, reporter: outcome.reporter } : { error: outcome.error }) },
      });
    }
    const visible = await reports.findOne({ ...identity, status: finalStatus,
      $or: [{ "experimentGeneration.claimToken": job.claimToken }, { experimentGeneration: { $exists: false } }],
    }, { projection: { _id: 1 } });
    if (!visible) throw new Error("Committed template report has not been materialized");
    if (staged) await stages.deleteOne(stage);
    return true;
  }

  private async generateTemplateOutcome(job: ExperimentReportQueueMessage, log: WorkerLog): Promise<ReportOutcome> {
    const root = await this.db.collection("report-templates").findOne({
      projectId: job.projectId, id: job.templateId, subject: "experiment", enabled: true, deletedAt: { $exists: false },
    }, { projection: { _id: 1 } });
    if (!root) return { status: "unavailable", error: "Experiment report template became unavailable" };
    const template = await this.db.collection<ReportTemplateVersionDocument>("report-template-versions-v2").findOne({
      _id: job.templateVersionId, projectId: job.projectId, templateId: job.templateId, templateRootId: String(root._id),
    });
    if (!template) throw new Error(`Frozen template version ${job.templateVersionId} was not found`);
    const evidence = await this.loadEvidence(job);
    const linkedRunReports = await this.loadLinkedRunReports(job, template);
    const model = template.model ?? this.readoutConfig.model;
    const content = await generateExperimentTemplateReport({ template, evidence, linkedRunReports, model, log,
      githubToken: await this.tokenClient.acquireToken("copilot-sdk"),
      timeoutMs: template.timeoutMs ?? this.readoutConfig.sessionTimeoutMs });
    return { status: "done", content, reporter: {
      id: "experiment-report-generator", name: "Experiment Report Generator", gitHash: process.env.GIT_COMMIT || "unknown",
      model, agentId: "copilot-sdk", agentVersion: process.env.COPILOT_SDK_VERSION || "unknown",
    } };
  }

  private async loadLinkedRunReports(
    payload: ExperimentReportQueueMessage,
    template: ReportTemplateVersionDocument,
  ): Promise<Array<{
    runTemplateId: string;
    requestId: string;
    runId: string;
    reportId: string;
    content: string;
  }>> {
    const trigger = template.trigger;
    if (trigger?.type !== "run-report-templates") return [];
    const linkedTemplateIds = trigger.reportTemplateIds;
    const refs = await withRetry(() =>
      this.experimentStore().readExecutionRequests({
        projectId: payload.projectId,
        experimentId: payload.experimentId,
        experimentExecutionId: payload.experimentExecutionId,
      })
    );
    if (!refs) return [];
    const reports = await withRetry(() =>
      this.db.collection<ReportDocument>("reports").find({
        projectId: payload.projectId,
        status: "completed",
        requestId: { $in: refs.map(({ requestId }) => requestId) },
        runId: { $in: refs.map(({ runId }) => runId) },
        templateId: { $in: linkedTemplateIds },
        content: { $exists: true },
      }).toArray()
    );
    const exactPairs = new Set(
      refs.map(({ requestId, runId }) => `${requestId}\0${runId}`),
    );
    return reports
      .filter(
        (report): report is ReportDocument & {
          requestId: string;
          runId: string;
          templateId: string;
          content: string;
        } =>
          Boolean(
            report.requestId &&
            report.runId &&
            report.templateId &&
            report.content &&
            exactPairs.has(`${report.requestId}\0${report.runId}`),
          ),
      )
      .sort((left, right) =>
        left.templateId.localeCompare(right.templateId) ||
        left.requestId.localeCompare(right.requestId) ||
        left.runId.localeCompare(right.runId)
      )
      .map((report) => ({
        runTemplateId: report.templateId,
        requestId: report.requestId,
        runId: report.runId,
        reportId: report._id,
        content: report.content,
      }));
  }

  private async loadEvidence(
    payload: ReadoutQueueMessage | ExperimentReportQueueMessage,
  ): Promise<ExperimentEvidence> {
    const refs = await withRetry(() =>
      this.experimentStore().readExecutionRequests({
        projectId: payload.projectId,
        experimentId: payload.experimentId,
        experimentExecutionId: payload.experimentExecutionId,
      })
    );
    if (!refs) {
      throw new Error(
        `Experiment execution ${payload.experimentId}/${payload.experimentExecutionId} was not found`,
      );
    }
    const requests = await withRetry(() =>
      this.db.collection<RequestDocument>("requests").find({
        _id: { $in: refs.map((ref) => ref.requestId) },
        projectId: payload.projectId,
      }).toArray()
    );
    const requestById = new Map(requests.map((request) => [request._id, request]));
    const history = this.db.collection<RunHistoryDocument>("runs");
    const exactRuns: Array<{
      request: RequestDocument;
      run: RunState;
      criterionIds: Set<string>;
    }> = [];
    for (const ref of refs) {
      const request = requestById.get(ref.requestId);
      if (!request) {
        throw new Error(`Exact-vector request ${ref.requestId} was not found`);
      }
      const run = request.run?._id === ref.runId
        ? request.run
        : await withRetry(() =>
          history.findOne({
            _id: ref.runId,
            requestId: ref.requestId,
            projectId: payload.projectId,
          })
        );
      if (!run) {
        throw new Error(
          `Exact-vector run ${ref.requestId}/${ref.runId} was not found`,
        );
      }
      // Include results from the exact attempt even if its gate isn't in the scenario's Select gate.
      const criterionIds = new Set([
        ...request.scenario.criteria,
        ...(request.gates ?? []).flatMap((gate) => gate.criteria),
        ...(run.turns ?? []).flatMap((turn) =>
          (turn.criteriaResults ?? []).map((result) => result.criterionId)
        ),
      ]);
      exactRuns.push({ request, run, criterionIds });
    }

    const criterionIds = [...new Set(exactRuns.flatMap((entry) => [...entry.criterionIds]))];
    const criteria = criterionIds.length === 0
      ? []
      : await withRetry(() =>
        this.db.collection<CriteriaDocument>("criteria").find({
          projectId: payload.projectId,
          id: { $in: criterionIds },
        }).toArray()
      );
    const criteriaById = new Map(
      criteria.map((criterion) => [criterion.id, criterion]),
    );

    const runs: ExactRunEvidence[] = [];
    for (const { request, run, criterionIds: runCriterionIds } of exactRuns) {
      const turns = run.turns ?? [];
      const trajectories = await Promise.all(turns.flatMap(({ atifUrl, iteration }) => {
        if (!atifUrl) return [];
        return withRetry(() => this.blobStorage.downloadJson(atifUrl))
          .then((trajectory) => ({ iteration, trajectory }));
      }));
      // The request may already embed a newer attempt. Only the vector's run
      // and its own turn evidence belong in the prompt.
      runs.push({
        request: {
          _id: request._id,
          scenario: request.scenario,
          gates: request.gates,
          workerType: request.workerType,
          model: request.model,
          profileId: request.profileId,
          profileVersionId: request.profileVersionId,
        },
        run: {
          _id: run._id,
          attemptNumber: run.attemptNumber,
          status: run.status,
          outcome: run.outcome,
          result: run.result,
          error: run.error,
          turns: turns.map((turn) => ({
            iteration: turn.iteration,
            gate: turn.gate,
            codingAgentResponse: turn.codingAgentResponse,
            judgeFeedback: turn.judgeFeedback,
            passed: turn.passed,
            criteriaResults: turn.criteriaResults,
          })),
        },
        criteria: [...runCriterionIds].flatMap((id) => {
          const criterion = criteriaById.get(id);
          return criterion ? [{ id, prompt: criterion.prompt }] : [];
        }),
        trajectories,
      });
    }
    return {
      experimentId: payload.experimentId,
      experimentExecutionId: payload.experimentExecutionId,
      runs,
    };
  }
}
