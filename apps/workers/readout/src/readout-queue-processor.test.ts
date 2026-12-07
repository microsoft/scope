// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { DequeuedMessageItem } from "@azure/storage-queue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXPERIMENT_STORAGE_PROFILE_VERSION,
  EXPERIMENT_STORAGE_PROFILE,
  PROCESSING_LEASE_MS,
  ExperimentStore,
  type CriteriaDocument,
  type ExperimentDocument,
  type RequestDocument,
  type RunHistoryDocument,
  type VisibilityHeartbeat,
} from "shared";

const generate = vi.hoisted(() => vi.fn());
vi.mock("./readout-generator.js", () => ({
  generateReadoutNarrative: generate,
}));

import { ReadoutQueueProcessor } from "./readout-queue-processor.js";
import { RegisteredReadoutQueueProcessor } from "./registered-readout-queue-processor.js";
import * as templateGenerator from "./experiment-report-generator.js";
import type { ExperimentEvidence } from "./readout-builder.js";
import { emptyCounts, ReadoutManifest } from "./readout-manifest.js";
import type { Readable } from "node:stream";

const now = new Date("2026-10-13T12:00:00.000Z");
const experiment: ExperimentDocument = {
  _id: "experiment-1",
  experimentId: "experiment-1",
  projectId: "project-1",
  metadata: { name: "Experiment" },
  storageProfileVersion: EXPERIMENT_STORAGE_PROFILE_VERSION,
  stateVersion: 1,
  revision: {
    experimentRevisionId: "revision-1",
    revisionNumber: 1,
    memberCount: 1,
    membershipFingerprint: "membership",
    reportTemplateIds: [],
    definitionFingerprint: "definition",
    createdAt: now,
  },
  execution: {
    experimentExecutionId: "execution-1",
    attemptNumber: 1,
    version: 2,
    requests: {
      storage: "inline",
      entryCount: 1,
      payloadFingerprint: "payload",
      payloadVersion: 1,
      entries: [{
        requestId: "request-1",
        runId: "run-1",
        dependencies: [{ handlerId: "pp-atif", state: "ready" }],
        blockers: [],
      }],
    },
    vectorFingerprint: "vector",
    handlerSummary: {
      "pp-readout": {
        status: "processing",
        version: 1,
        claimToken: "claim-1",
        leaseExpiresAt: new Date("2099-01-01T00:00:00Z"),
        updatedAt: now,
      },
    },
    reportTemplates: {},
    blocking: [],
    createdAt: now,
    updatedAt: now,
  },
  createdAt: now,
  updatedAt: now,
};

const payload = {
  type: "readout",
  projectId: experiment.projectId,
  experimentId: experiment.experimentId,
  experimentExecutionId: experiment.execution.experimentExecutionId,
  handlerId: "pp-readout",
  handlerVersion: 1,
  claimToken: "claim-1",
  executionVersion: 1,
};
type ReadoutPayload = typeof payload;

const message = { messageId: "message-1" } as DequeuedMessageItem;
const heartbeat = {
  stop: vi.fn().mockResolvedValue(undefined),
} as unknown as VisibilityHeartbeat;

function processor() {
  // These process-lifetime shutdown listeners belong to a real worker, not a per-test fixture.
  const signals = vi.spyOn(process, "on").mockReturnValue(process);
  const instance = new RegisteredReadoutQueueProcessor({
    mongoUri: "mongodb://localhost:27017",
    mongoDatabase: "scope",
    mongoCollection: "experiments",
    storageAccountName: "devstoreaccount1",
    storageConnectionString: "UseDevelopmentStorage=true",
    queueName: "pp-readout-queue",
    batchSize: 1,
    pollIntervalMs: 100,
    redisHost: "localhost",
    redisPort: 6379,
    redisPassword: "",
    model: "test-model",
    sessionTimeoutMs: 1_000,
  });
  signals.mockRestore();
  const updateOne = vi.fn().mockResolvedValue({ acknowledged: true });
  const uploadJson = vi.fn().mockResolvedValue(
    "https://storage.example/reports/report/structured.json",
  );
  const safeDeleteMessage = vi.fn().mockResolvedValue(undefined);
  const safeDeferMessage = vi.fn().mockResolvedValue(undefined);
  const updateRoot = vi.fn();
  const downloadJson = vi.fn();
  Object.assign(instance as object, {
    collection: { findOne: vi.fn().mockResolvedValue(experiment), updateOne: updateRoot },
    logPublisher: { publish: vi.fn(), evictRun: vi.fn() },
    db: {
      collection: vi.fn((name: string) =>
        name === "reports" ? { updateOne } : {}
      ),
    },
    loadEvidence: vi.fn(async (_payload, manifest: ReadoutManifest) => {
      manifest.append({ requestId: "request-1", runId: "run-1", workerType: "worker", task: "task", status: "done", counts: emptyCounts() });
      manifest.finish();
      return { experimentId: experiment.experimentId, experimentExecutionId: experiment.execution.experimentExecutionId, runs: [] };
    }),
    tokenClient: {
      acquireToken: vi.fn().mockResolvedValue("token"),
    },
    blobStorage: { uploadJson, downloadJson, uploadJsonStream: async (_path: string, stream: Readable) => {
      // Consume the staged artifact while its temporary manifest is still alive.
      for await (const _chunk of stream) { /* drain */ }
      return "https://storage.example/reports/report/structured.json";
    } },
    safeDeleteMessage, safeDeferMessage,
  });
  return { instance, updateOne, uploadJson, downloadJson, safeDeleteMessage, safeDeferMessage, updateRoot };
}

async function handle(instance: ReadoutQueueProcessor, log = vi.fn()) {
  await (instance as unknown as {
    handleRequest(
      experiment: ExperimentDocument,
      message: DequeuedMessageItem,
      heartbeat: VisibilityHeartbeat,
      log: ReturnType<typeof vi.fn>,
      payload: ReadoutPayload,
    ): Promise<void>;
  }).handleRequest(experiment, message, heartbeat, log, payload);
}

describe("readout queue orchestration", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    generate.mockReset();
    generate.mockResolvedValue({
      meta: {
        schemaId: "scope.experiment-readout",
        schemaVersion: "1.0",
        generatedAt: now.toISOString(),
        experimentId: experiment.experimentId,
        experimentExecutionId: experiment.execution.experimentExecutionId,
      },
      summary: {
        title: "Experiment readout",
        executiveSummary: "Summary",
        totalRuns: 1,
        succeededRuns: 0,
        failedRuns: 1,
      },
      profilePreview: [],
      runPreview: [],
      findings: [],
      actions: [],
    });
  });

  it("discards superseded generations but defers active duplicate deliveries", async () => {
    vi.spyOn(ExperimentStore.prototype, "claimHandler").mockResolvedValue(null);
    vi.spyOn(ExperimentStore.prototype, "getExecution")
      .mockResolvedValueOnce(null).mockResolvedValueOnce(experiment.execution);
    const { instance, updateOne, safeDeleteMessage, safeDeferMessage } = processor();

    await handle(instance);
    await handle(instance);

    expect(generate).not.toHaveBeenCalled();
    expect(updateOne).not.toHaveBeenCalled();
    expect(safeDeleteMessage).toHaveBeenCalledOnce();
    expect(safeDeferMessage).toHaveBeenCalledOnce();
  });

  it("routes typed notices to their own generation CAS, never to the generic synthesis or Report publisher", async () => {
    const { instance, safeDeleteMessage, updateOne } = processor();
    const findOneAndUpdate = vi.fn().mockResolvedValue(null);
    Object.assign(instance, { collection: { findOneAndUpdate } });
    const typed = { type: "taxonomy-readout", experimentId: "experiment-1", projectId: "project-1",
      experimentExecutionId: "execution-1", claimToken: "older-job", vectorFingerprint: "v", taxonomyRevisionId: "rev" };

    await instance["handleRequest"](experiment, message, heartbeat, vi.fn(), typed);
    expect(findOneAndUpdate).toHaveBeenCalledWith(expect.objectContaining({
      "execution.taxonomyReadout.claimToken": "older-job", "execution.taxonomy.taxonomyRevisionId": "rev",
    }), expect.anything(), expect.anything());
    expect(generate).not.toHaveBeenCalled();
    expect(updateOne).not.toHaveBeenCalled();
    expect(safeDeleteMessage).toHaveBeenCalledOnce();
  });

  it("uses only the first eight exact evidence pairs for linked-report reads without reopening membership", async () => {
    const { instance } = processor();
    const sample = Array.from({ length: 8 }, (_, i) => ({
      request: { _id: `request-${i}`, scenario: { task: "task", criteria: [] }, workerType: "worker" },
      run: { _id: `run-${i}`, attemptNumber: 1, status: "done", outcome: "failed", turns: [] },
      criteria: [], trajectories: [],
    }));
    const aggregate = vi.fn((_pipeline: { $match?: { requestId?: string } }[]) => ({ toArray: async () => [] }));
    const template = { trigger: { type: "run-report-templates", reportTemplateIds: ["linked"] } };
    const generateTemplate = vi.spyOn(templateGenerator, "generateExperimentTemplateReport").mockResolvedValue("# fixture");
    const readMembership = vi.spyOn(ExperimentStore.prototype, "readExecutionRequests");
    Object.assign(instance, {
      loadEvidence: async (_job: unknown, manifest: ReadoutManifest) => {
        for (let i = 0; i < 4097; i++) manifest.append({
          requestId: `request-${i}`, runId: `run-${i}`, workerType: "worker", task: "task",
          status: "done", outcome: "failed", counts: emptyCounts(),
        });
        return { experimentId: "e", experimentExecutionId: "x", runs: sample, manifest: manifest.preview,
          population: manifest.finish(), truncated: true, oversizedTrajectories: 0 };
      },
      db: { collection: (name: string) => name === "reports" ? { aggregate }
        : { findOne: async () => name === "report-templates" ? { _id: "root" } : template } },
    });

    await instance["generateTemplateOutcome"]({ ...payload, type: "experiment-report",
      templateId: "template", templateVersionId: "v1", reportId: "report" }, vi.fn());
    expect(aggregate.mock.calls.map(([pipeline]) => pipeline[0].$match?.requestId))
      .toEqual(Array.from({ length: 8 }, (_, i) => `request-${i}`));
    expect(readMembership).not.toHaveBeenCalled();
    expect(generateTemplate).toHaveBeenCalledWith(expect.objectContaining({
      evidence: expect.objectContaining({ totals: expect.objectContaining({ totalRuns: 4097 }),
        sampling: expect.objectContaining({ sampledRuns: 8, truncated: true }), samples: sample }),
      linkedRunReports: [], linkedRunReportCoverage: expect.objectContaining({ unsampledRuns: 4089 }),
    }));
  });

  it("preserves a template delivery if processing fails before it can read the durable claim", async () => {
    const { instance, safeDeleteMessage } = processor();
    const safeDeferMessage = vi.fn();
    const job = { ...payload, type: "experiment-report", templateId: "template", templateVersionId: "v1", reportId: "r" };
    Object.assign(instance, { safeDeferMessage, extractDocumentId: () => { throw new Error("pre-claim failure"); } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await (instance as unknown as { processMessage(message: DequeuedMessageItem): Promise<void> }).processMessage({
      messageId: "m", popReceipt: "receipt", messageText: Buffer.from(JSON.stringify(job)).toString("base64"),
    } as DequeuedMessageItem);
    expect(safeDeferMessage).toHaveBeenCalledWith("m", "receipt", 30);
    expect(safeDeleteMessage).not.toHaveBeenCalled();
  });

  it("publishes the report reference with final handler completion in one CAS", async () => {
    vi.spyOn(ExperimentStore.prototype, "claimHandler").mockResolvedValue(experiment);
    vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue(experiment);
    const complete = vi
      .spyOn(ExperimentStore.prototype, "completeHandler")
      .mockResolvedValue(experiment);
    const { instance, updateOne, safeDeleteMessage } = processor();

    await handle(instance);

    expect(updateOne).toHaveBeenCalledWith(expect.objectContaining({
      experimentId: experiment.experimentId, experimentExecutionId: experiment.execution.experimentExecutionId,
    }), { $setOnInsert: expect.objectContaining({ status: "completed" }) }, { upsert: true });
    expect(complete.mock.invocationCallOrder[0]).toBeLessThan(updateOne.mock.invocationCallOrder[0]);
    expect(updateOne.mock.invocationCallOrder[0]).toBeLessThan(safeDeleteMessage.mock.invocationCallOrder[0]);
    expect(complete).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({
      expectedExecutionVersion: experiment.execution.version,
      status: "done",
      report: expect.objectContaining({
        reportId: expect.any(String),
      }),
    }));
  });

  it("never exposes a report when ownership is lost just before the terminal CAS", async () => {
    vi.spyOn(ExperimentStore.prototype, "claimHandler").mockResolvedValue(experiment);
    vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue(experiment);
    vi.spyOn(ExperimentStore.prototype, "completeHandler").mockResolvedValue(null);
    const { instance, updateOne, safeDeleteMessage } = processor();

    await expect(handle(instance)).rejects.toThrow("not committed");
    expect(updateOne).not.toHaveBeenCalled();
    expect(safeDeleteMessage).not.toHaveBeenCalled();
  });

  it("does not fail B when A's in-flight synthesis rejects after takeover", async () => {
    vi.spyOn(ExperimentStore.prototype, "claimHandler").mockResolvedValue(experiment);
    const read = vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue(experiment);
    const complete = vi.spyOn(ExperimentStore.prototype, "completeHandler");
    const { instance, safeDeleteMessage } = processor();
    generate.mockImplementationOnce(async () => {
      const successor = structuredClone(experiment);
      successor.execution.handlerSummary["pp-readout"].claimToken = "generation-B";
      successor.execution.version++;
      read.mockResolvedValue(successor);
      throw new Error("A's SDK session failed");
    });

    await expect(handle(instance)).rejects.toThrow("no longer the live owner");
    expect(complete).not.toHaveBeenCalled();
    expect(safeDeleteMessage).not.toHaveBeenCalled();
  });

  it.each(["claim", "ownership read", "failure write", "publication CAS", "report upsert"])(
    "defers an indeterminate %s without a legacy root write or delete", async (failure) => {
      const { instance, updateOne, updateRoot, safeDeferMessage, safeDeleteMessage } = processor();
      const unavailable = new Error("storage unavailable");
      const claim = vi.spyOn(ExperimentStore.prototype, "claimHandler").mockResolvedValue(experiment);
      const get = vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue(experiment);
      const complete = vi.spyOn(ExperimentStore.prototype, "completeHandler").mockResolvedValue(experiment);
      if (failure === "claim") claim.mockRejectedValue(unavailable);
      if (failure === "ownership read") get.mockRejectedValue(unavailable);
      if (failure === "failure write") generate.mockRejectedValue(new Error("bad evidence"));
      if (failure === "failure write" || failure === "publication CAS") complete.mockRejectedValue(unavailable);
      if (failure === "report upsert") updateOne.mockRejectedValue(unavailable);

      // Exercise the real base-class exception path, not just handleRequest's rejection.
      await (instance as unknown as { processMessage(item: DequeuedMessageItem): Promise<void> }).processMessage({
        ...message, popReceipt: "receipt", messageText: Buffer.from(JSON.stringify(payload)).toString("base64"),
      });
      expect(safeDeferMessage).toHaveBeenCalledWith("message-1", "receipt", 30);
      expect(updateRoot).not.toHaveBeenCalled();
      expect(safeDeleteMessage).not.toHaveBeenCalled();
      if (failure === "claim" || failure === "ownership read") expect(complete).not.toHaveBeenCalled();
    },
  );

  it("repairs only a committed winner on redelivery without running the model again", async () => {
    const { instance, uploadJson, downloadJson, updateOne, safeDeleteMessage } = processor();
    vi.spyOn(ExperimentStore.prototype, "claimHandler").mockResolvedValueOnce(experiment).mockResolvedValue(null);
    vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue(experiment);
    const complete = vi.spyOn(ExperimentStore.prototype, "completeHandler").mockResolvedValue(experiment);
    updateOne.mockRejectedValueOnce(new Error("lost report write response"));
    await expect(handle(instance)).rejects.toThrow("lost report write response");
    expect(safeDeleteMessage).not.toHaveBeenCalled();

    // Archive the winning execution between deliveries. Repair must replay its
    // staged record, not today's model/configuration or a regenerated report.
    const reportId = complete.mock.calls[0][0].report!.reportId;
    const recordPath = `reports/${reportId}/record.json`;
    const record = uploadJson.mock.calls.find(([path]) => path === recordPath)?.[1];
    expect(record).toMatchObject({ _id: reportId, status: "completed" });
    downloadJson.mockResolvedValue(JSON.parse(JSON.stringify(record)));
    vi.spyOn(ExperimentStore.prototype, "getExecution").mockResolvedValue({
      ...experiment.execution, frozenAt: now,
      handlerSummary: { "pp-readout": { status: "done", version: 1, claimToken: "claim-1", updatedAt: now, reportId } },
    });
    await handle(instance);
    expect(downloadJson).toHaveBeenCalledWith(recordPath, EXPERIMENT_STORAGE_PROFILE.maxDocumentBytes);
    expect(updateOne.mock.calls[1]).toEqual(updateOne.mock.calls[0]);
    expect(generate).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
    expect(safeDeleteMessage).toHaveBeenCalledOnce();
  });

  it("renews across a long generation and stops renewing after durable failure", async () => {
    vi.useFakeTimers({ now });
    try {
      vi.spyOn(ExperimentStore.prototype, "claimHandler").mockResolvedValue(experiment);
      vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue(experiment);
      const renew = vi.spyOn(ExperimentStore.prototype, "renewHandlerLease").mockResolvedValue(true);
      const complete = vi.spyOn(ExperimentStore.prototype, "completeHandler").mockResolvedValue(experiment);
      let rejectGeneration!: (error: Error) => void;
      const started = new Promise<void>((ready) => {
        generate.mockImplementation(() => new Promise((_resolve, reject) => { rejectGeneration = reject; ready(); }));
      });
      const { instance, safeDeleteMessage } = processor();

      const work = handle(instance);
      await started;
      await vi.advanceTimersByTimeAsync(PROCESSING_LEASE_MS / 3);
      expect(renew).toHaveBeenCalledWith(payload, new Date(Date.now() + PROCESSING_LEASE_MS));
      rejectGeneration(new Error("invalid synthesis"));
      await work;
      expect(complete).toHaveBeenCalledWith(expect.objectContaining({
        claimToken: payload.claimToken, status: "failed", error: "invalid synthesis",
      }));
      expect(safeDeleteMessage).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(PROCESSING_LEASE_MS);
      expect(renew).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("loads the archived run's gate evidence and ATIF, not the current attempt", async () => {
    const { instance } = processor();
    delete (instance as unknown as Record<string, unknown>).loadEvidence;
    vi.spyOn(ExperimentStore.prototype, "iterateExecutionRequestPages")
      .mockImplementation(async function* () { yield [{ requestId: "request-1", runId: "run-1" }]; });
    const request = {
      _id: "request-1",
      projectId: "project-1",
      workerType: "coder-acp-copilot",
      scenario: { task: "Task", criteria: ["task-criterion"] },
      createdAt: now,
      priority: 0,
      run: {
        _id: "run-newer",
        attemptNumber: 2,
        status: "done",
        outcome: "succeeded",
        turns: [{
          iteration: 1, passed: true, snapshotUrl: "new-snapshot", judgeFeedback: "",
          timestamp: now, atifUrl: "new-trajectory",
        }],
      },
    } satisfies RequestDocument;
    const archivedRun = {
      _id: "run-1",
      requestId: "request-1",
      projectId: "project-1",
      attemptNumber: 1,
      status: "done",
      outcome: "failed",
      turns: [{
        iteration: 1, passed: false, snapshotUrl: "old-snapshot", judgeFeedback: "Archived evidence",
        timestamp: now, atifUrl: "old-trajectory",
        criteriaResults: [{
          criterionId: "result-criterion", evaluated: true, passed: false, feedback: "Archived evidence",
        }],
      }],
    } satisfies RunHistoryDocument;
    const criteria = [
      {
        id: "task-criterion",
        prompt: "Task criterion",
        projectId: "project-1",
        createdAt: now,
      },
      {
        id: "result-criterion",
        prompt: "Archived gate criterion",
        projectId: "project-1",
        createdAt: now,
      },
    ] satisfies CriteriaDocument[];
    const historyFind = vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([archivedRun]) }));
    const criteriaFind = vi.fn(() => ({
      toArray: vi.fn().mockResolvedValue(criteria),
    }));
    // ATIF's native tool observations are part of the unmodified trajectory.
    const trajectory = {
      schema_version: "ATIF-v1.7", session_id: "archived", agent: { name: "test" },
      steps: [{ step_id: 1, source: "agent", message: "Running tests",
        observation: { results: [{ content: "API check failed" }] } }],
    };
    const downloadJson = vi.fn().mockResolvedValue(trajectory);
    Object.assign(instance as object, {
      blobStorage: { downloadJson },
      db: {
        collection: vi.fn((name: string) => {
          if (name === "requests") {
            return {
              find: vi.fn(() => ({
                toArray: vi.fn().mockResolvedValue([request]),
              })),
            };
          }
          if (name === "runs") return { find: historyFind };
          if (name === "criteria") return { find: criteriaFind };
          return {};
        }),
      },
    });

    const evidence = await ReadoutManifest.use((manifest) => (instance as unknown as {
      loadEvidence(value: typeof payload, manifest: ReadoutManifest): Promise<ExperimentEvidence>;
    }).loadEvidence(payload, manifest));

    expect(historyFind).toHaveBeenCalledWith({
      $or: [{ _id: "run-1", requestId: "request-1" }],
      projectId: "project-1",
    }, expect.objectContaining({ limit: 1, projection: expect.objectContaining({ "turns.judgeFeedback": 1 }) }));
    expect(evidence.runs[0]?.run._id).toBe("run-1");
    expect(evidence.runs[0]?.run.outcome).toBe("failed");
    expect(evidence.runs[0]?.request).not.toHaveProperty("run");
    expect(evidence.runs[0]?.run.turns[0].criteriaResults).toEqual(archivedRun.turns[0].criteriaResults);
    expect(criteriaFind).toHaveBeenCalledWith({
      projectId: "project-1", id: { $in: ["task-criterion", "result-criterion"] },
    }, { projection: { id: 1, prompt: 1 }, limit: 2 });
    expect(downloadJson.mock.calls).toEqual([["old-trajectory", expect.any(Number)]]);
    expect(evidence.runs[0]?.trajectories).toEqual([{ iteration: 1, trajectory }]);
    expect(evidence.manifest[0]).toMatchObject({ runId: "run-1", counts: { turns: 1, recordedTrajectories: 1, criteriaFailed: 1 } });
  });
});
