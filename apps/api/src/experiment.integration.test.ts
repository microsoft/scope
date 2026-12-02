// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { QueueClient } from "@azure/storage-queue";
import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import { BSON, Collection, MongoClient } from "mongodb";
import {
  ExperimentStore,
  TaskPromptStore,
  fingerprintExperimentRequestVector,
  type CodingAgentDocument,
  type ExperimentDocument,
  type ExperimentHandlerServiceDocument,
  type ExperimentExecutionHistoryDocument,
  type RequestDocument,
  type RunHistoryDocument,
  type ServiceHandlerDocument,
} from "shared";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { CreateExperimentStorageIndexes } from "../../../packages/db-migrations/src/migrations/034-create-experiment-storage-indexes.js";
import { ExperimentCreationRepair } from "../../../packages/db-migrations/src/migrations/039-experiment-creation-repair.js";
import { NormalizeRestoredExperiments } from "../../../packages/db-migrations/src/migrations/042-normalize-restored-experiments.js";
import { parseExperimentExecution, parseExperimentPage } from "../../portal/src/lib/experiments.js";
import { RequestScheduler } from "../../scheduler/src/request-scheduler.js";
import { ExperimentCoordinator } from "./experiment-coordinator.js";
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
  const client = new MongoClient(uri ?? "mongodb://127.0.0.1");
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

    app.use(express.json());
    const ctx = {
      app, registry: new OpenAPIRegistry(), db, requestCollection: requests,
      experimentCollection: experiments, experimentExecutionsCollection: executions,
      experimentChunksCollection: chunks, runsCollection: db.collection("runs"),
      reportCollection: db.collection("reports"),
      agentCollection: agents, criteriaCollection: db.collection("criteria"), modelCollection: db.collection("models"),
      taskPromptStore: new TaskPromptStore(db.collection("task-prompts")),
      blobStorage: createMockBlobStorage(),
    } as RouteContext;
    registerExperimentsRoutes(ctx);
    registerRequestsRoutes(ctx);
  });

  afterAll(async () => {
    try { await db.dropDatabase(); } finally { await client.close(); }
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
      mode: "compose", metadata: { name: "Fixture experiment" },
      requests: [{ scenario: { task: "Fixture task", criteria: [] }, maxIterations: 1, workerType }],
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
