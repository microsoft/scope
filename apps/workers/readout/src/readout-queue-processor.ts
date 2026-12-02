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
  EXPERIMENT_STORAGE_PROFILE,
  bsonSize,
  type ExperimentDocument,
  type ExperimentExecutionHistoryDocument,
  type ExperimentQueueMessagePayload,
  ExperimentStore,
  type LogEvent,
  type ReportDocument,
  ReportResponseSchema,
  type RequestDocument,
  type RunHistoryDocument,
  TokenManagerClient,
  type VisibilityHeartbeat,
  withRetry,
  startClaimRenewal,
} from "shared";
import {
  renderExperimentReadoutMarkdown,
  type ExperimentEvidence,
} from "./readout-builder.js";
import { generateReadoutNarrative } from "./readout-generator.js";
import { loadReadoutEvidence } from "./readout-evidence.js";
import { ReadoutManifest, type ReadoutNarrative } from "./readout-manifest.js";

const HANDLER_ID = "pp-readout";
const HANDLER_VERSION = 1;

class ReadoutOwnershipError extends Error {}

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

export class ReadoutQueueProcessor extends BaseQueueProcessor<ExperimentDocument> {
  protected override readonly deferOnProcessingError = true;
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
    if (!isReadoutMessage(payload)) {
      await log("warn", "Discarding unsupported readout queue payload", {
        payload,
      });
      await this.safeDeleteMessage(message.messageId, heartbeat.stop());
      return;
    }

    const store = this.experimentStore();
    let stopRenewing: (() => void) | undefined;
    try {
      const claimed = await withRetry(() => store.claimHandler({
        ...payload, expectedExecutionVersion: payload.executionVersion, renewable: true,
      }));
      if (!claimed) {
        const execution = await withRetry(() => store.getExecution(payload));
        const handler = execution?.handlerSummary[payload.handlerId];
        if (handler?.claimToken === payload.claimToken) {
          if (handler.status === "done" && handler.reportId) {
            await this.repairReportPublication(payload, handler.reportId);
          } else if (!execution?.frozenAt && !execution?.rollover &&
              (handler.status === "processing" || handler.status === "queued")) {
            // A duplicate may be the last surviving delivery of an uncommitted generation.
            await this.safeDeferMessage(message.messageId, heartbeat.stop(), 30);
            return;
          }
        }
      } else {
        stopRenewing = startClaimRenewal(`${payload.handlerId}/${payload.claimToken}`,
          (expiresAt) => store.renewHandlerLease(payload, expiresAt));
        await ReadoutManifest.use((manifest) => this.processOwned(payload, store, manifest, log));
      }
    } finally {
      stopRenewing?.();
    }
    // Exceptions escape to the base class's defer path, never a run-style failure write.
    await this.safeDeleteMessage(message.messageId, heartbeat.stop());
  }

  /** After a claim, normal generation failures are terminal only if the owned CAS succeeds. */
  private async processOwned(payload: ReadoutQueueMessage, store: ExperimentStore, manifest: ReadoutManifest, log: (
    level: LogEvent["level"], message: string, data?: Record<string, unknown>,
  ) => Promise<void>): Promise<void> {
    let readout: ReadoutNarrative;
    let markdown: string;
    try {
      const evidence = await this.loadEvidence(payload, manifest);
      await this.currentClaimVersion(payload);
      const githubToken = await this.tokenClient.acquireToken("copilot-sdk");
      await this.currentClaimVersion(payload);
      readout = await generateReadoutNarrative({
        evidence, model: this.readoutConfig.model, githubToken, timeoutMs: this.readoutConfig.sessionTimeoutMs, log,
      });
      markdown = renderExperimentReadoutMarkdown(readout);
    } catch (error) {
      if (error instanceof ReadoutOwnershipError) throw error;
      const errorMessage = (error instanceof Error ? error.message : String(error)).slice(0, 2048);
      await this.failOwned(payload, store, errorMessage);
      await log("error", `Experiment readout failed: ${errorMessage}`);
      return;
    }

    await this.currentClaimVersion(payload);
    const reportId = randomUUID();
    const structuredUrl = await this.blobStorage.uploadJsonStream(
      `reports/${reportId}/structured.json`, manifest.structuredJson(readout),
    );
    await this.currentClaimVersion(payload);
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
    if (bsonSize(report) > EXPERIMENT_STORAGE_PROFILE.maxDocumentBytes ||
        Buffer.byteLength(JSON.stringify(report)) > EXPERIMENT_STORAGE_PROFILE.maxDocumentBytes) {
      const error = "Readout report record exceeds the storage budget";
      await this.failOwned(payload, store, error);
      await log("error", error);
      return;
    }
    // Candidates are private blobs. An overlapping loser must never appear in the report list.
    await this.blobStorage.uploadJson(`reports/${reportId}/record.json`, report);
    const version = await this.currentClaimVersion(payload);
    const completed = await withRetry(() => store.completeHandler({
      ...payload, expectedExecutionVersion: version, status: "done",
      report: { reportId, url: `/api/v1/reports/${reportId}`, updatedAt: now },
    }));
    if (!completed) throw new Error("Readout publication was not committed");
    await this.materializeReport(report);
    await log("info", "Experiment readout completed", { reportId });
  }

  private async failOwned(payload: ReadoutQueueMessage, store: ExperimentStore, error: string): Promise<void> {
    const version = await this.currentClaimVersion(payload);
    const failed = await withRetry(() => store.completeHandler({
      ...payload, expectedExecutionVersion: version, status: "failed", error,
    }));
    if (!failed) throw new Error("Readout failure was not committed");
  }

  private async materializeReport(report: ReportDocument): Promise<void> {
    const { _id, projectId, experimentId, experimentExecutionId } = report;
    const result = await withRetry(() => this.db.collection<ReportDocument>("reports").updateOne(
      { _id, projectId, experimentId, experimentExecutionId },
      { $setOnInsert: report }, { upsert: true },
    ));
    if (!result.acknowledged) throw new Error("Report publication was not acknowledged by storage");
  }

  /** Repair a lost response/crash after the winning CAS, even after the execution is archived. */
  private async repairReportPublication(payload: ReadoutQueueMessage, reportId: string): Promise<void> {
    const report = ReportResponseSchema.parse(await this.blobStorage.downloadJson(
      `reports/${reportId}/record.json`, EXPERIMENT_STORAGE_PROFILE.maxDocumentBytes,
    ));
    if (report.status !== "completed" || report._id !== reportId || report.projectId !== payload.projectId ||
        report.experimentId !== payload.experimentId || report.experimentExecutionId !== payload.experimentExecutionId) {
      throw new Error("Committed readout candidate does not match the execution");
    }
    await this.materializeReport(report);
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
  ): Promise<number> {
    let experiment: ExperimentDocument | null;
    try {
      experiment = await withRetry(() => this.experimentStore().get(payload.projectId, payload.experimentId));
    } catch (error) {
      throw new ReadoutOwnershipError("Cannot verify readout ownership", { cause: error });
    }
    const execution = experiment?.execution;
    const handler = execution?.handlerSummary[payload.handlerId];
    if (execution?.experimentExecutionId !== payload.experimentExecutionId || execution.frozenAt ||
        execution.rollover || handler?.status !== "processing" || handler.version !== payload.handlerVersion ||
        handler.claimToken !== payload.claimToken || !handler.leaseExpiresAt ||
        handler.leaseExpiresAt.getTime() <= Date.now()) {
      throw new ReadoutOwnershipError("Readout generation is no longer the live owner");
    }
    return execution.version;
  }

  private async loadEvidence(
    payload: ReadoutQueueMessage,
    manifest: ReadoutManifest,
  ): Promise<ExperimentEvidence> {
    return loadReadoutEvidence(payload, {
      vector: (pageSize) => this.experimentStore().iterateExecutionRequestPages({
        projectId: payload.projectId,
        experimentId: payload.experimentId,
        experimentExecutionId: payload.experimentExecutionId,
      }, pageSize),
      requests: (ids, projection) => this.db.collection<RequestDocument>("requests").find(
        { projectId: payload.projectId, _id: { $in: ids } }, { projection, limit: ids.length },
      ).toArray(),
      history: (refs, projection) => this.db.collection<RunHistoryDocument>("runs").find(
        { projectId: payload.projectId, $or: refs.map(({ requestId, runId }) => ({ _id: runId, requestId })) },
        { projection, limit: refs.length },
      ).toArray(),
      criteria: (ids) => this.db.collection<CriteriaDocument>("criteria").find(
        { projectId: payload.projectId, id: { $in: ids } }, { projection: { id: 1, prompt: 1 }, limit: ids.length },
      ).toArray(),
      trajectory: (url, maxBytes) => this.blobStorage.downloadJson(url, maxBytes),
    }, manifest);
  }
}
