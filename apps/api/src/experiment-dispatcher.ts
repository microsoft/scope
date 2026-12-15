// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { QueueClient } from "@azure/storage-queue";
import type { Collection, Db } from "mongodb";
import type {
  ExperimentDocument,
  ExperimentExecutionHistoryDocument,
  ExperimentHandlerServiceDocument,
  RequestDocument,
  ServiceHandlerDocument,
  TaxonomyReadoutJob,
  RunHistoryDocument,
} from "shared";
import { ExperimentStore, pendingTaxonomyReadout } from "shared";
import { creationIntents } from "./experiment-creation.js";
import {
  ExperimentCoordinator,
  type ExperimentDispatchMessage,
  type ExperimentTemplateDispatchMessage,
} from "./experiment-coordinator.js";
import { ExperimentLifecycleCoordinator } from "./experiment-lifecycle.js";
import { scheduleInitialTaxonomyReadout } from "./taxonomy-readout-scheduler.js";

const DEFAULT_POLL_INTERVAL_MS = 30_000;

/** Node treats invalid or overflowing timer delays as 1ms. Don't hammer the DB. */
export function parseExperimentPollInterval(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_POLL_INTERVAL_MS;
  const ms = Number(raw);
  if (/^\d+$/.test(raw.trim()) && ms > 0 && ms <= 2_147_483_647) return ms;
  console.warn(
    `[ExperimentDispatcher] Invalid EXPERIMENT_POLL_INTERVAL_MS=${JSON.stringify(raw)}; using ${DEFAULT_POLL_INTERVAL_MS}ms`,
  );
  return DEFAULT_POLL_INTERVAL_MS;
}

export class ExperimentDispatcher {
  private interval: ReturnType<typeof setInterval> | null = null;
  private dispatching = false;
  private scanAfterExperimentId: string | null = null;
  private readonly queueClients = new Map<string, QueueClient>();
  private readonly coordinator: ExperimentCoordinator;
  private readonly lifecycle: ExperimentLifecycleCoordinator;
  private readonly services: Collection<ServiceHandlerDocument>;
  private readonly history: Collection<RunHistoryDocument>;

  constructor(
    private readonly requests: Collection<RequestDocument>,
    private readonly experiments: Collection<ExperimentDocument>,
    private readonly executions: Collection<ExperimentExecutionHistoryDocument>,
    private readonly chunks: Collection,
    db: Db,
    private readonly createQueueClient: (queueName: string) => QueueClient,
    private readonly pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    private readonly batchSize = 30,
    private readonly repairReportOutbox?: (limit: number) => Promise<void>,
  ) {
    this.services = db.collection<ServiceHandlerDocument>("services");
    this.history = db.collection<RunHistoryDocument>("runs");
    this.coordinator = new ExperimentCoordinator(
      {
        creationIntents: creationIntents(db),
        requests,
        experiments,
        executions,
        chunks,
        services: this.services,
        reportTemplates: db.collection("report-templates"),
        reportTemplateVersions: db.collection("report-template-versions-v2"),
        reports: db.collection("reports"),
      },
      (service, message) => this.enqueue(service, message),
    );
    this.lifecycle = new ExperimentLifecycleCoordinator({
      db,
      requests,
      reports: db.collection("reports"),
      experiments,
      executions,
      chunks,
    });
  }

  start(): void {
    if (this.interval) return;
    this.interval = setInterval(() => void this.poll(), this.pollIntervalMs);
    void this.poll();
  }

  async stop(): Promise<void> {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    const deadline = Date.now() + 5_000;
    while (this.dispatching && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async onRequestChanged(requestId: string): Promise<void> {
    const request = await this.requests.findOne(
      { _id: requestId },
      { projection: { projectId: 1, experimentId: 1 } },
    );
    if (request?.experimentId) {
      await this.coordinator.reconcile(
        request.projectId,
        request.experimentId,
      );
      await this.dispatchTaxonomyReadout(request.projectId, request.experimentId);
    }
  }

  /** Initial admission is poll-driven; this dispatcher is not subscribed to producer completion events. */
  private async dispatchTaxonomyReadout(projectId: string, experimentId: string, pending?: TaxonomyReadoutJob): Promise<void> {
    try {
      const atifHandler = pending ? undefined : await this.services.findOne({ _id: "pp-atif", type: "post-process-handler" });
      const job = pending ?? await scheduleInitialTaxonomyReadout({
        experiments: this.experiments, executions: this.executions, chunks: this.chunks,
      }, this.requests, this.history, projectId, experimentId,
      atifHandler?.type === "post-process-handler" ? atifHandler : undefined);
      if (!job) return;
      const service = await this.services.findOne({ _id: "pp-readout", type: "experiment-handler" });
      if (service?.type === "experiment-handler") await this.enqueue(service, job);
    } catch (error) {
      console.error("[ExperimentDispatcher] Typed readout readiness/delivery will be retried:", error);
    }
  }

  async onHandlerComplete(input: {
    projectId: string;
    experimentId: string;
    experimentExecutionId: string;
    executionVersion: number;
    handlerId: string;
    handlerVersion: number;
    claimToken: string;
    status: "done" | "failed";
    error?: string;
  }): Promise<boolean> {
    const updated = await new ExperimentStore({
      experiments: this.experiments,
      executions: this.executions,
      chunks: this.chunks,
    }).completeHandler({
      ...input,
      expectedExecutionVersion: input.executionVersion,
    });
    return updated !== null;
  }

  async onHandlerClaim(input: {
    projectId: string;
    experimentId: string;
    experimentExecutionId: string;
    executionVersion: number;
    handlerId: string;
    handlerVersion: number;
    claimToken: string;
  }): Promise<number | null> {
    const updated = await new ExperimentStore({
      experiments: this.experiments,
      executions: this.executions,
      chunks: this.chunks,
    }).claimHandler({
      ...input,
      expectedExecutionVersion: input.executionVersion,
    });
    return updated?.execution.version ?? null;
  }

  private async poll(): Promise<void> {
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      if (this.repairReportOutbox) {
        try { await this.repairReportOutbox(this.batchSize); }
        catch (error) { console.error("[report-outbox] Poll failed:", error); }
      }
      await this.coordinator.recoverInterruptedCreations(this.batchSize);
      await this.coordinator.recoverInterruptedMemberships(this.batchSize);
      await this.lifecycle.repairActive(this.batchSize);
      const candidates = await this.experiments
        .find(
          this.scanAfterExperimentId
            ? {
                _id: { $gt: this.scanAfterExperimentId },
                finalizedAt: { $exists: true },
                deletedAt: { $exists: false },
                "lifecycle.phase": {
                  $nin: ["deleting", "deleted", "restoring"],
                },
              }
            : {
                finalizedAt: { $exists: true },
                deletedAt: { $exists: false },
                "lifecycle.phase": {
                  $nin: ["deleting", "deleted", "restoring"],
                },
              },
        )
        .sort({ _id: 1 })
        .limit(this.batchSize)
        .project<Parameters<typeof pendingTaxonomyReadout>[0]>({
          _id: 1, projectId: 1, "execution.experimentExecutionId": 1, "execution.taxonomyReadout": 1,
          "execution.frozenAt": 1, "execution.rollover.claimedAt": 1,
        })
        .toArray();
      this.scanAfterExperimentId =
        candidates.length === this.batchSize
          ? candidates.at(-1)?._id ?? null
          : null;
      for (const candidate of candidates) {
        // Independent, retryable outbox: neither job's success nor service readiness gates the generic readout.
        const job = pendingTaxonomyReadout(candidate);
        if (job || !candidate.execution?.taxonomyReadout) await this.dispatchTaxonomyReadout(candidate.projectId, candidate._id, job);
        try {
          await this.coordinator.reconcile(candidate.projectId, candidate._id);
        } catch (error) {
          console.error(
            `[ExperimentDispatcher] Reconciliation failed for ${candidate.projectId}/${candidate._id}:`,
            error,
          );
        }
      }
    } catch (error) {
      console.error("[ExperimentDispatcher] Poll failed:", error);
    } finally {
      this.dispatching = false;
    }
  }

  private async enqueue(
    service: ExperimentHandlerServiceDocument,
    message: ExperimentDispatchMessage | ExperimentTemplateDispatchMessage | TaxonomyReadoutJob,
  ): Promise<void> {
    let client = this.queueClients.get(service.queue);
    if (!client) {
      client = this.createQueueClient(service.queue);
      await client.createIfNotExists();
      this.queueClients.set(service.queue, client);
    }
    await client.sendMessage(
      Buffer.from(JSON.stringify(message)).toString("base64"),
    );
  }
}
