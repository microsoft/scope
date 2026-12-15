// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { QueueClient } from "@azure/storage-queue";
import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import { BSON, Collection, MongoClient, type CommandStartedEvent } from "mongodb";
import {
  ExperimentStore,
  ExperimentLifecycleTargetStore,
  TaskPromptStore,
  fingerprintExperimentRequestVector,
  type CodingAgentDocument,
  type ExperimentDocument,
  type ExperimentHandlerServiceDocument,
  type ExperimentExecutionHistoryDocument,
  type RequestDocument,
  type ReportDocument,
  type RunHistoryDocument,
  type ServiceHandlerDocument,
} from "shared";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { CreateExperimentStorageIndexes } from "../../../packages/db-migrations/src/migrations/034-create-experiment-storage-indexes.js";
import { ExperimentCreationRepair } from "../../../packages/db-migrations/src/migrations/039-experiment-creation-repair.js";
import { NormalizeRestoredExperiments } from "../../../packages/db-migrations/src/migrations/042-normalize-restored-experiments.js";
import { RecoverManualReportDelivery } from "../../../packages/db-migrations/src/migrations/043-recover-manual-report-delivery.js";
import { parseExperimentExecution, parseExperimentPage } from "../../portal/src/lib/experiments.js";
import { RequestScheduler } from "../../scheduler/src/request-scheduler.js";
import { ExperimentCoordinator } from "./experiment-coordinator.js";
import { ExperimentLifecycleCoordinator } from "./experiment-lifecycle.js";
import { assertTerminalDeletion, terminalDeletionFilter, triggerCutoff } from "./terminal-deletion.js";
import { publishRunReport, repairManualReports } from "./routes/report-trigger.js";
import { creationIntents } from "./experiment-creation.js";
import type { RouteContext } from "./route-context.js";
import { registerExperimentsRoutes } from "./routes/experiments.js";
import { registerRequestsRoutes } from "./routes/requests/index.js";
import { createMockBlobStorage } from "./test-helpers.js";

type LegacyRestore = Omit<NonNullable<ExperimentDocument["lifecycle"]>, "phase"> & {
  phase: "restored"; restoreCompletedAt: Date;
};

/** BSON captured at e9d9bb1f4: retry once for history, then delete/repair/restore/repair one member. */
async function legacyRestoreFixture(): Promise<{
  experiment: Omit<ExperimentDocument, "lifecycle"> & { lifecycle: LegacyRestore };
  member: RequestDocument;
  history: ExperimentExecutionHistoryDocument;
}> {
  return BSON.EJSON.parse(await readFile(new URL("./fixtures/legacy-restored-experiment.json", import.meta.url), "utf8"));
}

// Only an explicitly supplied test server is used; never touch an application's database.
const uri = process.env.EXPERIMENT_TEST_MONGO_URI;
describe.runIf(uri)("Experiment lifecycle on MongoDB with a fixture worker", () => {
  const client = new MongoClient(uri ?? "mongodb://127.0.0.1", { monitorCommands: true });
  const db = client.db(`experiment-test-${randomUUID()}`);
  const requests = db.collection<RequestDocument>("requests");
  const agents = db.collection<CodingAgentDocument>("coding-agents");
  const experiments = db.collection<ExperimentDocument>("experiments");
  const executions = db.collection<ExperimentExecutionHistoryDocument>("experiment-executions");
  const chunks = db.collection("experiment-chunks");
  const services = db.collection<ServiceHandlerDocument>("services");
  const projectId = "fixture-project";
  const workerType = "fixture-agent";
  const agentVersion = "fixture-1";
  const queueName = "fixture-only";
  const app = express();
  const collections = { requests, experiments, executions, chunks, services, creationIntents: creationIntents(db) };
  const coordinator = new ExperimentCoordinator(collections);
  const reports = db.collection<ReportDocument>("reports");
  const lifecycle = new ExperimentLifecycleCoordinator({ ...collections, reports, db });
  let ctx: RouteContext;

  /** Seed exact, terminal members; neither a worker nor the scheduler is started. */
  async function terminalExperiment(id: string, count = 1) {
    const now = new Date();
    const members: RequestDocument[] = Array.from({ length: count }, (_, i) => ({
      _id: `${id}-${i}`, experimentId: id, projectId, workerType, agentVersion,
      priority: 1, createdAt: now, scenario: { task: "Terminal fixture", criteria: [] },
      run: { _id: `${id}-run-${i}`, attemptNumber: 1, status: "done", outcome: "failed", reportsTriggeredAt: now },
    }));
    await requests.insertMany(members);
    const vector = members.map(m => ({ requestId: m._id, runId: m.run!._id, dependencies: [], blockers: [] }));
    const store = new ExperimentStore(collections);
    const key = { projectId, experimentId: id };
    const root = await store.createPending({ ...key, experimentExecutionId: `${id}-execution`,
      metadata: { name: id }, requests: vector, handlerSummary: { readout: { status: "done", version: 1, updatedAt: now } },
      revision: { experimentRevisionId: `${id}-revision`, revisionNumber: 1, memberCount: count, createdAt: now,
        membershipFingerprint: fingerprintExperimentRequestVector(vector), definitionFingerprint: "fixture" } });
    await store.finalizeCreation({ ...key, expectedExperimentExecutionId: root.execution.experimentExecutionId,
      expectedStateVersion: root.stateVersion });
    return members;
  }

  beforeAll(async () => {
    await client.connect();
    await new CreateExperimentStorageIndexes().up(db);
    await new ExperimentCreationRepair().up(db);
    const now = new Date();
    await agents.insertOne({
      _id: workerType, name: "Fixture", available: true, createdAt: now,
      supportedModels: ["fixture-model"], defaultModel: "fixture-model",
      versions: [{
        agentVersion, queueName, status: "active", workerVersion: "1", components: {},
        gitCommit: "fixture", buildTime: now.toISOString(), imageTag: "fixture", createdAt: now,
      }],
    });
    const atif: ServiceHandlerDocument = parseYaml(await readFile(
      new URL("../../workers/post-processor/handler.yaml", import.meta.url), "utf8",
    ));
    await services.insertOne(atif);
    await db.collection<{ _id: string; projectId: string; latestVersion: number }>("profiles")
      .insertOne({ _id: "fixture-profile", projectId, latestVersion: 1 });
    await db.collection("profile-versions").insertOne({ projectId, profileId: "fixture-profile", version: 1,
      ref: "fixture-profile@1", workerType, agentVersion, model: "fixture-model" });

    app.use(express.json());
    ctx = {
      app, registry: new OpenAPIRegistry(), db, requestCollection: requests,
      experimentCollection: experiments, experimentExecutionsCollection: executions,
      experimentChunksCollection: chunks, runsCollection: db.collection("runs"),
      reportCollection: db.collection("reports"),
      agentCollection: agents, criteriaCollection: db.collection("criteria"), modelCollection: db.collection("models"),
      profileCollection: db.collection("profiles"), profileVersionCollection: db.collection("profile-versions"),
      taskPromptStore: new TaskPromptStore(db.collection("task-prompts")),
      blobStorage: createMockBlobStorage(),
    } as RouteContext;
    registerExperimentsRoutes(ctx);
    registerRequestsRoutes(ctx);
  });

  afterAll(async () => {
    try { await db.dropDatabase(); } finally { await client.close(); }
  });

  it("uses the scheduler's trigger epoch and registration, but never bypasses an exact active claim", async () => {
    const registry = client.db(`eligibility-${randomUUID()}`);
    const catalog = registry.collection<{ _id: string; type?: string; finishedAtFrom?: Date }>("services");
    const epoch = new Date(500);
    const check = (run: Partial<NonNullable<RequestDocument["run"]>>) => assertTerminalDeletion([{
      _id: "eligibility", projectId, run: { _id: "original", status: "done", ...run },
    }], reports, triggerCutoff(registry));
    try {
      await catalog.insertOne({ _id: "dag-report-cutover", finishedAtFrom: epoch });
      await check({ finishedAt: epoch }); // no run handlers
      await catalog.insertOne({ _id: "handler", type: "post-process-handler" });
      await check({}); // no historical finish timestamp
      await check({ finishedAt: new Date(499) });
      await check({ reportsTriggeredAt: epoch, finishedAt: epoch });
      await expect(check({ finishedAt: epoch })).rejects.toThrow("original/report-trigger-incomplete");
      await expect(check({ reportsTriggeredAt: epoch, reportTriggerClaim: { claimId: "owner", leaseExpiresAt: epoch } }))
        .rejects.toThrow("report-trigger-incomplete");
      const sample = Array.from({ length: 42 }, (_, i) => ({
        _id: `sample-${i}`, projectId, run: { _id: `exact-${i}`, status: "queued" as const },
      }));
      await expect(assertTerminalDeletion(sample, reports, triggerCutoff(registry))).rejects.toMatchObject({
        conflictCount: 42,
        conflicts: Array.from({ length: 32 }, (_, i) => ({ requestId: `sample-${i}`, runId: `exact-${i}`, reason: "coding-queued" })),
      });

      // Old completion evidence is not an unconditional write permit.
      const [member] = await terminalExperiment("trigger-cas");
      await requests.updateOne({ _id: member._id }, { $set: { "run.reportTriggerClaim": { claimId: "owner", leaseExpiresAt: epoch } } });
      expect((await requests.updateOne(terminalDeletionFilter(member), { $set: { deletedAt: epoch } })).matchedCount).toBe(0);
    } finally { await registry.dropDatabase(); }
  });

  it("reports all 42 conflicts with 32 samples for single, bulk, and Experiment deletion", async () => {
    const [member] = await terminalExperiment("count-conflicts");
    // Half are linked BOTH by request and Experiment; the other half by request only.
    await reports.insertMany(Array.from({ length: 42 }, (_, i) => ({
      _id: `count-conflict-${i}`, projectId, requestId: member._id, runId: member.run!._id,
      ...(i % 2 === 0 && { experimentId: member.experimentId }), status: "pending" as const, createdAt: new Date(),
    })));
    const responses = [
      await request(app).delete(`/api/v1/requests/${member._id}`).expect(409),
      await request(app).delete("/api/v1/requests/bulk").send({ ids: [member._id] }).expect(409),
      await request(app).delete(`/api/v1/experiments/${member.experimentId}`).query({ projectId }).expect(409),
    ];
    for (const { body } of responses) {
      expect(body.conflictCount).toBe(42);
      expect(body.error).toContain("showing 32 of 42 conflicts");
      const examples: { reportId: string; runId: string }[] = body.conflicts;
      expect(examples).toHaveLength(32);
      expect(new Set(examples.map(c => c.reportId)).size).toBe(32);
      expect(examples.every(c => c.runId === member.run!._id)).toBe(true);
    }
  });

  it("revokes a retry paused before its swap and makes progress through multi-pass restore with bounded reads", async () => {
    const id = "many-terminal", members = await terminalExperiment(id, 501);
    const findCommands: CommandStartedEvent["command"][] = [];
    const capture = ({ commandName, command }: CommandStartedEvent) => {
      if (commandName === "find" && ["requests", "reports"].includes(command.find)) findCommands.push(command);
    };
    // Both operations are real. Pause at the retry history write, after root authorization.
    const insert = Collection.prototype.insertOne;
    const trap = vi.spyOn(Collection.prototype, "insertOne").mockImplementationOnce(async function (this: Collection, ...args) {
      client.on("commandStarted", capture);
      try { await lifecycle.startDelete(projectId, id); }
      finally { client.off("commandStarted", capture); }
      return insert.call(this, ...args);
    });
    try {
      const retry = await request(app).post(`/api/v1/requests/${members[0]._id}/retry`).send({});
      expect(retry.status, retry.text).toBe(409);
      expect(retry.body.error).toContain("race lost");
    } finally { trap.mockRestore(); }
    expect(findCommands.length).toBeGreaterThan(2);
    for (const command of findCommands) {
      expect(command.projection?._id).toBe(1);
      expect(Object.keys(command.projection)).not.toContain("run.turns");
      expect(command.filter.$or).toBeUndefined();
      expect((command.filter.requestId?.$in ?? command.filter._id?.$in ?? []).length).toBeLessThanOrEqual(500);
    }

    // Admission on an as-yet-visible member must lose to the claimed root.
    const send = vi.fn();
    const reportId = randomUUID();
    await expect(publishRunReport({ ...ctx, reportQueueClient: { sendMessage: send } as unknown as QueueClient }, members[0], {
      _id: reportId, projectId, requestId: members[0]._id, runId: members[0].run!._id, status: "pending", createdAt: new Date(),
    })).rejects.toMatchObject({ status: 409 });
    expect(await reports.findOne({ _id: reportId })).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect((await lifecycle.repair(projectId, id)).lifecycle?.phase).toBe("deleting");
    expect((await lifecycle.repair(projectId, id)).lifecycle?.phase).toBe("deleted");
    await lifecycle.startRestore(projectId, id);
    expect((await lifecycle.repair(projectId, id)).lifecycle?.progress.completedRequests).toBe(500);
    const early = await requests.findOne({ projectId, experimentId: id, deletedAt: { $exists: false } });
    const bulk = await request(app).post("/api/v1/requests/bulk-retry").send({ ids: [early!._id] }).expect(201);
    expect(bulk.body).toMatchObject({ retried: 0, skipped: 1, results: [{ error: "Experiment or request is not active for retry" }] });
    const active = await lifecycle.repair(projectId, id);
    expect(active.lifecycle).toBeUndefined();
    expect(active.execution.experimentExecutionId).toBe(`${id}-execution`);
    expect((await requests.findOne({ _id: members[0]._id }))?.run?._id).toBe(members[0].run!._id);
  });

  it("invalidates an old delete snapshot when a retry or report wins admission", async () => {
    for (const kind of ["retry", "report"] as const) {
      const id = `snapshot-${kind}`, [member] = await terminalExperiment(id);
      const prepare = ExperimentLifecycleTargetStore.prototype.prepare;
      const trap = vi.spyOn(ExperimentLifecycleTargetStore.prototype, "prepare").mockImplementationOnce(async function (this: ExperimentLifecycleTargetStore, input) {
        if (kind === "retry") await request(app).post(`/api/v1/requests/${member._id}/retry`).send({}).expect(201);
        else await publishRunReport({ ...ctx, reportQueueClient: { sendMessage: vi.fn() } as unknown as QueueClient }, member,
          { _id: `${id}-report`, projectId, requestId: member._id, runId: member.run!._id, status: "pending", createdAt: new Date() });
        return prepare.call(this, input);
      });
      try { await expect(lifecycle.startDelete(projectId, id)).rejects.toMatchObject({ status: 409 }); }
      finally { trap.mockRestore(); }
      expect((await experiments.findOne({ _id: id }))?.lifecycle).toBeUndefined();
      if (kind === "retry") {
        expect((await requests.findOne({ _id: member._id }))?.run).toMatchObject({ attemptNumber: 2, status: "pending" });
        await request(app).post(`/api/v1/requests/${member._id}/pause`).expect(200);
      }
      if (kind === "report") {
        // Simulate worker completion without invoking it; a fresh snapshot includes the new report.
        await reports.updateOne({ _id: `${id}-report` }, { $set: { status: "completed" } });
        await lifecycle.startDelete(projectId, id);
        expect((await lifecycle.repair(projectId, id)).lifecycle?.phase).toBe("deleted");
      }
    }
  });

  it("exits an old partially deleted operation without rebinding a retried run or reviving an independent deletion", async () => {
    const id = "undo-partial", [retried, owned, independent] = await terminalExperiment(id, 3);
    await lifecycle.startDelete(projectId, id);
    await db.collection<RunHistoryDocument>("runs").insertOne({ ...retried.run!, requestId: retried._id, projectId });
    await requests.updateOne({ _id: retried._id }, { $set: { "run._id": "already-retried" } });
    const independentDeletion = new Date();
    await requests.updateOne({ _id: independent._id }, { $set: { deletedAt: independentDeletion } });
    const blocked = await lifecycle.repair(projectId, id);
    expect(blocked.lifecycle).toMatchObject({ phase: "deleting", blocking: expect.any(Array) });
    expect((await requests.findOne({ _id: owned._id }))?.deletionProvenance?.operationId).toBe(blocked.lifecycle!.operationId);
    // A deleter that passed its root check before rollback cannot re-tombstone
    // the previously untouched member after rollback completes.
    const oldFence = { _id: retried._id, projectId, experimentId: id, deletedAt: { $exists: false }, lastDeletionOperationId: { $exists: false } };
    const active = await lifecycle.startRestore(projectId, id);
    expect((await requests.updateOne(oldFence, { $set: { deletedAt: new Date() } })).matchedCount).toBe(0);
    expect(active.lifecycle).toBeUndefined();
    expect(active.execution.requests).toEqual(blocked.execution.requests);
    expect(await requests.findOne({ _id: independent._id })).toEqual({ ...independent, deletedAt: independentDeletion });
    expect(await requests.findOne({ _id: owned._id })).not.toHaveProperty("deletedAt");
    expect(await requests.findOne({ _id: retried._id })).toMatchObject({ lastDeletionOperationId: blocked.lifecycle!.operationId, run: { _id: "already-retried" } });
  });

  it("recovers lost manual insert and queue acknowledgements under the same report ID", async () => {
    const [member] = await terminalExperiment("manual-repair");
    const report: ReportDocument = { _id: randomUUID(), projectId, requestId: member._id, runId: member.run!._id,
      status: "pending", createdAt: new Date() };
    const send = vi.fn(async (_message: string) => {});
    const delivery = { ...ctx, reportQueueClient: { sendMessage: send } as unknown as QueueClient };
    const insert = Collection.prototype.insertOne;
    const lost = vi.spyOn(Collection.prototype, "insertOne").mockImplementationOnce(async function (this: Collection, ...args) {
      await insert.call(this, ...args);
      throw new Error("insert ack lost");
    });
    try { await expect(publishRunReport(delivery, member, report)).rejects.toThrow("insert ack lost"); }
    finally { lost.mockRestore(); }
    expect(await requests.findOne({ _id: member._id })).not.toHaveProperty("run.reportPublicationIds");
    expect(await reports.findOne({ _id: report._id })).toMatchObject({ manualApprovalPending: true });

    // Drive the real poller's due/lease CAS without waiting for wall clock expiry.
    const due = () => reports.updateOne({ _id: report._id }, { $set: { manualDeliveryAfter: new Date(0) } });
    await due();
    send.mockRejectedValueOnce(new Error("broker ack lost"));
    await repairManualReports(delivery, 1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await reports.findOne({ _id: report._id })).not.toHaveProperty("manualApprovalPending");
    await due();
    await repairManualReports(delivery, 1);
    expect(send).toHaveBeenCalledTimes(1); // live send lease cannot be stolen
    await reports.updateOne({ _id: report._id }, { $set: { "enqueueLease.expiresAt": new Date(0), manualDeliveryAfter: new Date(0) } });
    await repairManualReports(delivery, 1);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0]).toBe(send.mock.calls[1][0]);
    expect(await reports.findOne({ _id: report._id })).not.toHaveProperty("manualDeliveryAfter");
    await reports.updateOne({ _id: report._id }, { $set: { status: "completed" } });
    await lifecycle.startDelete(projectId, member.experimentId!);
    expect((await lifecycle.repair(projectId, member.experimentId!)).lifecycle?.phase).toBe("deleted");
  });

  it("repairs stranded legacy manual IDs twice without stealing automatic claims or inventing a missing report", async () => {
    const [member] = await terminalExperiment("legacy-manual");
    const pending = randomUUID(), missing = randomUUID(), automatic = "00000000-0000-5000-8000-000000000001";
    await requests.updateOne({ _id: member._id }, { $set: { "run.reportPublicationIds": [pending, missing, automatic] } });
    await reports.insertOne({ _id: pending, projectId, requestId: member._id, runId: member.run!._id, status: "pending", createdAt: new Date() });
    const migration = new RecoverManualReportDelivery();
    await migration.up(db);
    await migration.up(db);
    expect(await requests.findOne({ _id: member._id })).toMatchObject({ run: { reportPublicationIds: [automatic], reportPublicationVersion: 1 } });
    expect(await reports.findOne({ _id: missing })).toBeNull();
    const send = vi.fn();
    await repairManualReports({ ...ctx, reportQueueClient: { sendMessage: send } as unknown as QueueClient }, 30);
    expect(send.mock.calls.map(([encoded]) => Buffer.from(encoded, "base64").toString())).toContain(JSON.stringify({ reportId: pending }));
    expect(await reports.findOne({ _id: pending })).not.toHaveProperty("manualDeliveryAfter");
  });

  it("bulk-deletes only when the projected exact run has no active work", async () => {
    const id = "bulk-delete-projection";
    await requests.insertOne({
      _id: id, projectId, workerType, scenario: { task: "check deletion preflight", criteria: [] },
      priority: 1, createdAt: new Date(), run: { _id: "exact-attempt", attemptNumber: 1, status: "done",
        reportsTriggerCompletedAt: new Date(), reportPublicationIds: ["publishing"], reportPublicationVersion: 1 },
    });
    const remove = () => request(app).delete("/api/v1/requests/bulk").send({ ids: [id] });
    const blocked = await remove().expect(409);
    expect(blocked.body.conflicts).toContainEqual({ requestId: id, runId: "exact-attempt",
      reportId: "publishing", reason: "report-publication-active" });
    await requests.updateOne({ _id: id }, { $set: { "run.reportPublicationIds": [], "run.reportPublicationVersion": 2 } });
    const done = await remove().expect(200);
    expect(done.body.deleted).toBe(1);
    expect(await requests.findOne({ _id: id })).toMatchObject({ deletedAt: expect.any(Date), run: { _id: "exact-attempt" } });
  });

  it("normalizes the legacy restored root twice without replaying the operation", async () => {
    const { experiment, member, history } = await legacyRestoreFixture();
    const { lifecycle: completed, ...active } = experiment;
    const { restoreCompletedAt, restoreRequestedAt, deleteCompletedAt, ...operation } = completed;
    const { experimentId, projectId } = active;
    const roots = db.collection<typeof experiment | ExperimentDocument>("experiments");
    const controls = (["deleting", "deleted", "restoring"] as const).map((phase, i) => ({
      ...active, _id: phase, experimentId: phase, execution: { ...active.execution, frozenAt: operation.deleteRequestedAt },
      ...(phase === "deleting" ? {} : { deletedAt: deleteCompletedAt }),
      lifecycle: {
        ...operation, phase, stateVersion: i + 1,
        progress: { ...operation.progress, completedRequests: phase === "deleted" ? 1 : 0 },
        ...(phase === "deleting" ? {} : { deleteCompletedAt }),
        ...(phase === "restoring" ? { restoreRequestedAt } : {}),
      },
    }));
    await roots.insertMany([experiment, ...controls]);
    await executions.insertOne(history);
    await requests.insertOne(member);
    const provenance = { kind: "experiment" as const, experimentId: "deleted", operationId: operation.operationId };
    const tombstone = { ...member, _id: "other-member", experimentId: "deleted", deletedAt: restoreCompletedAt, deletionProvenance: provenance };
    await requests.insertOne(tombstone);

    // The projected HTTP list bypasses the strict store but leaks an invalid public phase.
    const store = new ExperimentStore(collections);
    await expect(store.listPage({ projectId })).rejects.toThrow(/restored|restoreCompletedAt/);
    const url = "/api/v1/experiments";
    const preUpgrade = await request(app).get(url).query({ projectId }).expect(200);
    expect(() => parseExperimentPage(preUpgrade.body)).toThrow("Invalid experiment lifecycle phase");

    const migration = new NormalizeRestoredExperiments();
    for (let pass = 0; pass < 2; pass++) {
      await migration.up(db);
      expect(await roots.findOne({ _id: experimentId, projectId })).toEqual(active);
      expect(await roots.find({ projectId, _id: { $in: controls.map(c => c._id) } }).sort({ _id: 1 }).toArray())
        .toEqual([...controls].sort((a, b) => a._id.localeCompare(b._id)));
      expect(await requests.find({ projectId }).sort({ _id: 1 }).toArray()).toEqual([member, tombstone]);
      expect(await store.listExecutionHistory({ projectId, experimentId })).toEqual([history]);
    }

    expect((await store.listPage({ projectId })).experiments).toEqual([active]);
    const list = await request(app).get(url).query({ projectId }).expect(200);
    expect(parseExperimentPage(list.body).items.map(item => item.experimentId)).toEqual([experimentId]);
    const path = `${url}/${experimentId}`;
    const detail = await request(app).get(path).query({ projectId }).expect(200);
    expect(detail.body).not.toHaveProperty("lifecycle");
    expect(detail.body.currentExecution).toMatchObject({
      experimentExecutionId: "current", requests: [{ requestId: "exact-member", runId: "exact-run", status: "done" }],
    });
    const attempts = await request(app).get(`${path}/executions`).query({ projectId }).expect(200);
    expect(attempts.body.data).toMatchObject([
      { experimentExecutionId: "current", attemptNumber: 2 }, { experimentExecutionId: "prior", attemptNumber: 1 },
    ]);
    const archived = await request(app).get(`${path}/executions/prior`).query({ projectId }).expect(200);
    expect(archived.body).toMatchObject({ attemptNumber: 1, requests: detail.body.currentExecution.requests });
    const progress = await request(app).get(`${path}/lifecycle`).query({ projectId }).expect(200);
    expect(progress.body).toMatchObject({ experimentId, currentExecution: { experimentExecutionId: "current" } });
    expect(progress.body).not.toHaveProperty("lifecycle");
  });

  it("preserves a concurrent new delete and refuses an unconfirmed restored marker", async () => {
    const { experiment } = await legacyRestoreFixture();
    const roots = db.collection<typeof experiment | ExperimentDocument>("experiments");
    const key = { _id: "racing", projectId: "upgrade-contention" };
    const candidate = { ...experiment, ...key, experimentId: key._id };
    await roots.insertOne(candidate);

    // A producer wins its next delete after discovery but immediately before the normalization write.
    const { restoreCompletedAt, restoreRequestedAt, deleteCompletedAt, ...old } = candidate.lifecycle;
    const next = { ...old, operationId: "next", phase: "deleting" as const, stateVersion: 1,
      progress: { ...old.progress, completedRequests: 0 }, deleteRequestedAt: restoreCompletedAt };
    const updateOne = Collection.prototype.updateOne;
    const race = vi.spyOn(Collection.prototype, "updateOne").mockImplementationOnce(async function (this: Collection, ...args) {
      await roots.updateOne(key, { $inc: { stateVersion: 1 }, $set: { lifecycle: next, "execution.frozenAt": restoreCompletedAt } });
      return updateOne.call(this, ...args);
    });
    const migration = new NormalizeRestoredExperiments();
    try { await migration.up(db); } finally { race.mockRestore(); }
    expect(await roots.findOne(key)).toMatchObject({ lifecycle: next, execution: { frozenAt: restoreCompletedAt } });

    // Phase and date alone are not evidence of completion when the counters contradict them.
    const ambiguous = { ...candidate, _id: "ambiguous", experimentId: "ambiguous",
      lifecycle: { ...candidate.lifecycle, progress: { ...old.progress, completedRequests: 0 } } };
    await roots.insertOne(ambiguous);
    await expect(migration.up(db)).rejects.toThrow("Unconfirmed restored Experiment upgrade-contention/ambiguous");
    // Remove the intentionally incompatible fixture so other migration cases can run in any order.
    expect(await roots.findOneAndDelete({ _id: ambiguous._id, projectId: key.projectId })).toEqual(ambiguous);
  });

  it("pages and expands the missing legacy submission group without mixing experiments", async () => {
    const scope = "correlation-project";
    const rows = ["a", "b", "c"].map((_id) => ({
      _id, projectId: scope, scenario: { task: "Legacy", criteria: [] }, taskPromptId: "prompt",
      priority: 1, createdAt: new Date(), workerType, experimentId: "same-experiment",
      ...(_id === "b" ? {} : { submissionId: _id === "a" ? "aaa" : "zzz" }),
      run: { _id: `run-${_id}`, attemptNumber: 1, status: "done" as const, logsUrl: "fixture", turns: [] },
    }));
    await requests.insertMany(rows);
    const query = { projectId: scope, groupBy: "submissionId", experimentId: "same-experiment", limit: 1 };
    const first = await request(app).get("/api/v1/requests").query(query).expect(200);
    const missing = await request(app).get("/api/v1/requests")
      .query({ ...query, after: first.body.cursors.next }).expect(200);
    expect(missing.body.data).toMatchObject([{ key: "no-submission", label: "No submission ID" }]);
    const members = await request(app).get("/api/v1/requests")
      .query({ projectId: scope, experimentId: "same-experiment", submissionId: "__empty__" }).expect(200);
    expect(members.body.data).toMatchObject([{ _id: "b" }]);
  });

  it("installs only one successor and pages its predecessor after concurrent exact retries", async () => {
    const empty = await request(app).post("/api/v1/experiments").query({ projectId }).send({
      mode: "empty", metadata: { name: "CAS fixture" }, requests: [],
    }).expect(201);
    const { experimentId, currentExecution }: {
      experimentId: string; currentExecution: { experimentExecutionId: string };
    } = empty.body.experiment;
    const url = `/api/v1/experiments/${experimentId}`;
    const results = await Promise.all([1, 2].map(() => request(app).post(`${url}/retry`).query({ projectId })
      .send({ experimentExecutionId: currentExecution.experimentExecutionId })));
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(await executions.countDocuments({ projectId, experimentId })).toBe(1);

    const head = await request(app).get(`${url}/executions`).query({ projectId, limit: 1 }).expect(200);
    expect(head.body.data).toMatchObject([{ attemptNumber: 2 }]);
    const previous = await request(app).get(`${url}/executions`)
      .query({ projectId, limit: 1, after: head.body.nextCursor }).expect(200);
    expect(previous.body).toMatchObject({ data: [{ attemptNumber: 1, experimentExecutionId: currentExecution.experimentExecutionId }] });
    expect(previous.body.nextCursor).toBeUndefined();
  });

  it("pages a chunked historical vector without substituting newer or unrelated runs", async () => {
    const now = new Date();
    const experimentId = "large-experiment";
    const entries = Array.from({ length: 150 }, (_, i) => ({
      requestId: `r-${i}`, runId: `old-${i}`, dependencies: [],
      blockers: [{ handlerId: "pp-taxonomy", reason: "dependency-failed" as const, error: "x".repeat(2000) }],
    }));
    const store = new ExperimentStore({ experiments, executions, chunks });
    const pending = await store.createPending({
      experimentId, projectId, metadata: { name: "Chunked history" }, requests: entries,
      experimentExecutionId: "old-execution", revision: {
        experimentRevisionId: "revision", revisionNumber: 1, memberCount: entries.length,
        membershipFingerprint: fingerprintExperimentRequestVector(entries), definitionFingerprint: "fixture", createdAt: now,
      },
    });
    expect(pending.execution.requests.storage).toBe("chunked");
    await store.finalizeCreation({
      projectId, experimentId, expectedExperimentExecutionId: "old-execution", expectedStateVersion: pending.stateVersion,
    });
    const retries = await Promise.all(["next-a", "next-b"].map((nextExperimentExecutionId) => store.retryCurrent({
      projectId, experimentId, expectedExperimentExecutionId: "old-execution", nextExperimentExecutionId,
      expectedExecutionVersion: pending.execution.version,
    })));
    const winners = retries.filter((result) => result !== null);
    expect(winners).toHaveLength(1);
    expect((await chunks.distinct("ownerId", { projectId, experimentId })).sort())
      .toEqual(["old-execution", winners[0]!.execution.experimentExecutionId].sort());

    // Conversely, a losing replay of the *same* operation shares chunk IDs with
    // the winner. Its cleanup must not remove the published generation.
    const replay = {
      projectId, experimentId, expectedExperimentExecutionId: winners[0]!.execution.experimentExecutionId,
      expectedExecutionVersion: winners[0]!.execution.version, nextExperimentExecutionId: "same-operation",
    };
    expect((await Promise.all([store.retryCurrent(replay), store.retryCurrent(replay)])).filter(Boolean)).toHaveLength(1);
    await request(app).get(`/api/v1/experiments/${experimentId}/executions/same-operation`)
      .query({ projectId, requestLimit: 1 }).expect(200);

    // Positions 146..149 are archived, deleted, absent, and a mismatched history
    // parent. A run lookup keyed only on request or only on run ID would be wrong.
    const live = (i: number): RequestDocument => ({
      _id: `r-${i}`, projectId, experimentId, workerType, scenario: { task: "Long history", criteria: [] },
      priority: 1, agentVersion, createdAt: now, run: { _id: `new-${i}`, attemptNumber: 2, status: "processing", logsUrl: "fixture" },
    });
    await requests.insertMany([live(146), { ...live(147), deletedAt: now }, live(149)]);
    const archived = (i: number, requestId: string): RunHistoryDocument => ({
      _id: `old-${i}`, requestId, projectId, attemptNumber: 1, status: "done", logsUrl: "fixture",
    });
    await db.collection<RunHistoryDocument>("runs").insertMany([archived(146, "r-146"), archived(149, "unrelated")]);
    const url = `/api/v1/experiments/${experimentId}/executions/old-execution`;
    const detail = await request(app).get(url).query({ projectId, requestOffset: 146, requestLimit: 4 }).expect(200);
    expect(detail.body).toMatchObject({
      requestCount: 150, requestOffset: 146, requests: [
        { requestId: "r-146", runId: "old-146", status: "done" },
        { requestId: "r-147", runId: "old-147", status: "deleted" },
        { requestId: "r-148", runId: "old-148", status: "missing" },
        { requestId: "r-149", runId: "old-149", status: "missing" },
      ],
    });
    expect(detail.text.length).toBeLessThan(4096);
  });

  it("creates, claims, hydrates and becomes ready from exact persisted handler facts", async () => {
    const create = await request(app).post("/api/v1/experiments").query({ projectId }).send({
      mode: "create", metadata: { name: "Fixture experiment" },
      requests: [{ scenario: { task: "Fixture task", criteria: [] }, maxIterations: 1, profileId: "fixture-profile" }],
    });
    expect(create.status, create.text).toBe(201);
    const created: { requestIds: string[]; experiment: { experimentId: string; currentExecution: { experimentExecutionId: string } } } = create.body;
    const { experimentId, currentExecution } = created.experiment;
    const [requestId] = created.requestIds;
    const member = await requests.findOne({ _id: requestId, projectId, experimentId });
    expect(member).toMatchObject({ agentVersion, run: { status: "pending" } });
    const runId = member!.run!._id;
    const url = `/api/v1/experiments/${experimentId}/executions/${currentExecution.experimentExecutionId}`;

    // The production scheduler must win its normal exact worker/version claim.
    // Capture only the queue transport; no coding agent, readout worker, or model is started.
    const sent: unknown[] = [];
    const scheduler = new RequestScheduler(requests, agents, (name) => {
      expect(name).toBe(queueName);
      return {
        createIfNotExists: async () => {}, getProperties: async () => ({ approximateMessagesCount: 0 }),
        sendMessage: async (encoded: string) => sent.push(JSON.parse(Buffer.from(encoded, "base64").toString("utf8"))),
      } as unknown as QueueClient;
    });
    scheduler.start();
    await scheduler.stop();
    expect(sent).toEqual([{ requestId, runId, workerType, agentVersion }]);
    // Startup can precede consumer registration. Wait without inventing a producer.
    expect(await coordinator.reconcile(projectId, experimentId)).toMatchObject({
      readiness: "waiting", dispatched: false,
      experiment: { execution: { requests: { entries: [{ dependencies: [] }] } } },
    });
    const readout: ExperimentHandlerServiceDocument = {
      _id: "pp-readout", type: "experiment-handler", dependencyMode: "all-runs", dependsOn: ["pp-atif"],
      queue: "fixture-readout", selector: "readout", version: 1, autoBackfill: false,
    };
    await services.insertOne(readout);
    expect(await coordinator.reconcile(projectId, experimentId)).toMatchObject({
      readiness: "waiting", experiment: { execution: { blocking: [{ handlerId: "pp-atif", reason: "dependency-not-ready" }] } },
    });

    // Simulate worker completion against the exact run; readiness must use durable
    // handler states, not the queue notice or the mere presence of a completed run.
    const terminal = { status: "done", version: 1, updatedAt: new Date() } as const;
    const filter = { _id: requestId, projectId, "run._id": runId };
    expect((await requests.updateOne({ ...filter, "run.status": "queued" }, {
      $set: { "run.status": "done", "run.handlerStatus.pp-atif": { ...terminal, status: "failed" } },
    })).modifiedCount).toBe(1);
    expect(await coordinator.reconcile(projectId, experimentId)).toMatchObject({
      readiness: "failed", experiment: { execution: { blocking: [{ handlerId: "pp-atif", reason: "dependency-failed" }] } },
    });
    await requests.updateOne(filter, { $set: { "run.handlerStatus.pp-atif": terminal } });
    expect((await coordinator.reconcile(projectId, experimentId))?.readiness).toBe("ready");
    const detail = await request(app).get(url).query({ projectId }).expect(200);
    expect(parseExperimentExecution(detail.body)).toMatchObject({
      readiness: "ready", attemptNumber: 1, requestCount: 1,
      requests: [{ requestId, runId, status: "done", workerType }],
    });

    // A second consumer needs an additional named producer. An old "done" with no
    // matching producer registration cannot satisfy it, but ATIF-only work can start.
    await services.insertOne({ ...readout, _id: "other-consumer", dependsOn: ["pp-atif", "other-producer"] });
    await requests.updateOne(filter, { $set: { "run.handlerStatus.other-producer": terminal } });
    const notices: string[] = [];
    const dispatch = new ExperimentCoordinator(collections, async (service) => { notices.push(service._id); });
    expect(await dispatch.reconcile(projectId, experimentId)).toMatchObject({
      readiness: "waiting", experiment: { execution: { requests: { entries: [{
        dependencies: [{ handlerId: "other-producer", state: "waiting" }, { handlerId: "pp-atif", state: "ready" }],
      }] } } },
    });
    expect(notices).toEqual(["pp-readout"]);
    const downstream = {
      _id: "other-producer", type: "post-process-handler", version: 1, autoBackfill: false,
      queue: "fixture-producer", selector: "arbitrary",
    } as const;
    await services.insertOne({ ...downstream, dependsOn: ["parent-producer"] });
    expect(await dispatch.reconcile(projectId, experimentId)).toMatchObject({ readiness: "waiting", dispatched: false });
    await services.insertOne({ ...downstream, _id: "parent-producer", dependsOn: ["pp-atif"] });
    await requests.updateOne(filter, { $set: { "run.handlerStatus.parent-producer": { ...terminal, status: "failed" } } });
    expect(await dispatch.reconcile(projectId, experimentId)).toMatchObject({
      dispatched: false, experiment: { execution: { blocking: [{ handlerId: "other-producer", reason: "dependency-blocked" }] } },
    });
    await requests.updateOne(filter, { $set: { "run.handlerStatus.parent-producer": terminal } });
    expect(await dispatch.reconcile(projectId, experimentId)).toMatchObject({ dispatched: true });
    expect(notices).toEqual(["pp-readout", "other-consumer"]);

    // Removing the member must not invent a retry or write history on later polls.
    await requests.updateOne(filter, { $set: { deletedAt: new Date() } });
    for (let pass = 0; pass < 2; pass++) {
      expect(await coordinator.reconcile(projectId, experimentId)).toMatchObject({ readiness: "blocked", rolled: false });
    }
    expect(await executions.countDocuments({ projectId, experimentId })).toBe(0);
    expect(parseExperimentExecution((await request(app).get(url).query({ projectId }).expect(200)).body))
      .toMatchObject({ requestCount: 1, requests: [{ requestId, runId }], blocking: [{ reason: "request-missing" }] });
  });
});
