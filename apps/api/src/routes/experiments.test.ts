// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import express from "express";
import { Readable } from "node:stream";
import request from "supertest";
import {
  OpenAPIRegistry,
  OpenApiGeneratorV31,
  extendZodWithOpenApi,
} from "@asteasolutions/zod-to-openapi";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { RequestDocument, RouteContext } from "../route-context.js";
import { EXPERIMENT_STORAGE_PROFILE_VERSION, ExperimentStore, type ExperimentDocument } from "shared";
import {
  ExperimentLifecycleCoordinator,
  ExperimentLifecycleError,
} from "../experiment-lifecycle.js";
import { registerExperimentsRoutes } from "./experiments.js";
import * as sse from "../utils/sse.js";

extendZodWithOpenApi(z);

function harness(overrides: Partial<RouteContext> = {}) {
  const app = express();
  app.use(express.json());
  const registry = new OpenAPIRegistry();
  registerExperimentsRoutes({
    app,
    registry,
    db: { collection: () => ({ insertOne: vi.fn(), deleteOne: vi.fn() }) },
    ...overrides,
  } as unknown as RouteContext);
  return { app, registry };
}

function emptyExperimentCollection() {
  let document: ExperimentDocument | undefined;
  return {
    updateOne: vi.fn(
      async (
        _filter: object,
        update: { $setOnInsert?: ExperimentDocument },
      ) => {
        document ??= structuredClone(update.$setOnInsert);
        return { acknowledged: true, matchedCount: document ? 1 : 0 };
      },
    ),
    findOne: vi.fn(async () =>
      document ? structuredClone(document) : null,
    ),
    findOneAndUpdate: vi.fn(
      async (
        _filter: object,
        update: {
          $set?: Partial<ExperimentDocument>;
          $inc?: { stateVersion?: number };
        },
      ) => {
        if (!document) return null;
        document = {
          ...document,
          ...update.$set,
          stateVersion:
            document.stateVersion + (update.$inc?.stateVersion ?? 0),
        };
        return structuredClone(document);
      },
    ),
  };
}

function generateDocument(registry: OpenAPIRegistry) {
  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: "3.1.0",
    info: { title: "Experiment contract", version: "1.0.0" },
  });
}

describe("Experiment API contract", () => {
  it.each([
    { rollout: "absent", handler: "scope/timeout-v1", threshold: 1, status: 409 },
    { rollout: "legacy", handler: "scope/timeout-v1", threshold: 1, status: 409 },
    { rollout: "pre-history", handler: "scope/timeout-v1", threshold: 1, status: 409 },
    { rollout: "backfill", handler: "scope/timeout-v1", threshold: 1, status: 409 },
    { rollout: "no-atif-edge", handler: "scope/timeout-v1", threshold: 1, status: 409 },
    { rollout: "no-atif-producer", handler: "scope/timeout-v1", threshold: 1, status: 409 },
    { rollout: "invalid-atif-version", handler: "scope/timeout-v1", threshold: 1, status: 409 },
    { rollout: "ready", handler: "unknown/handler", threshold: 1, status: 400 },
    { rollout: "ready", handler: "scope/timeout-v1", threshold: -1, status: 400 },
    { rollout: "ready", handler: "scope/timeout-v1", threshold: 1, status: 201 },
  ])("validates the actual producer and executable pin before publication: $rollout $handler $threshold", async ({
    rollout, handler, threshold, status,
  }) => {
    const root = emptyExperimentCollection();
    const revision = { _id: "pin", projectId: "project-1", ref: "catalog@r1", contentSha256: "a".repeat(64),
      id: "catalog", version: "1.0.0", schema_version: "scope/taxonomy/v1",
      surfaces: [{ id: "surface", label: "Surface" }], elements: [{ ref: "timeout@r1" }] };
    const getElements = vi.fn(async () => [{ projectId: "project-1", ref: "timeout@r1", id: "timeout", label: "Timeout",
      implementation: { type: "deterministic", handler, config: { threshold_ms: threshold } },
      preconditions: { requires_task: false, requires_recorded_discovery: false, requires_complete_trajectory: false },
      output: { evidence_roles: { call: { type: "atif.tool_call", max: 1, description: "Timed out call" } } } }]);
    const registrations = [
      ...(rollout === "no-atif-producer" ? [] : [{ _id: "pp-atif", version: rollout === "invalid-atif-version" ? 0 : 1,
        selector: "atif", dependsOn: [] }]),
      ...(rollout === "absent" ? [] : [{ _id: "pp-taxonomy", version: rollout === "legacy" ? 1 : rollout === "pre-history" ? 2 : 3,
        autoBackfill: rollout === "backfill" || rollout === "legacy", selector: "taxonomy",
        dependsOn: rollout === "no-atif-edge" ? [] : ["pp-atif"] }]),
    ];
    const registration = vi.fn(() => ({ toArray: async () => registrations }));
    const journal = { insertOne: vi.fn(), deleteOne: vi.fn() };
    const { app } = harness({
      experimentCollection: root, requestCollection: {}, featureFlagCollection: { findOne: async () => ({ enabled: true }) },
      db: { collection: (name: string) => name === "services" ? { find: registration } : journal },
      taxonomyRevisionStore: { getByRef: async () => revision }, taxonomyElementRevisionStore: { getByRefs: getElements },
    } as unknown as Partial<RouteContext>);
    const response = await request(app).post("/api/v1/experiments?projectId=project-1")
      .send({ mode: "empty", taxonomyRef: "catalog@r1", metadata: { name: "Pinned" } });
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    expect(registration).toHaveBeenCalledWith(
      { _id: { $in: ["pp-taxonomy", "pp-atif"] }, type: "post-process-handler" },
    );
    if (rollout === "ready") expect(getElements).toHaveBeenCalledWith("project-1", ["timeout@r1"]);
    if (status === 201) expect(response.body.experiment.currentExecution.taxonomy.taxonomyRevisionId).toBe("pin");
    else {
      expect(journal.insertOne).not.toHaveBeenCalled();
      expect(response.body.error).toContain(rollout !== "ready" ? "registered pp-taxonomy" :
        handler === "unknown/handler" ? "Unknown deterministic handler" : threshold < 0 ? "threshold_ms" : "nonempty composition");
    }
  });
  it("returns a normal resource for completed and already-active restore, including progress races", async () => {
    const collection = emptyExperimentCollection();
    const createdHarness = harness({ experimentCollection: collection as unknown as RouteContext["experimentCollection"] });
    const created = await request(createdHarness.app).post("/api/v1/experiments?projectId=project-1").send({
      mode: "empty", metadata: { name: "Restore no-op" }, requests: [],
    });
    expect(created.status).toBe(201);
    const current = (await collection.findOne())!;
    const startRestore = vi.spyOn(ExperimentLifecycleCoordinator.prototype, "startRestore").mockResolvedValue(current);
    const repair = vi.spyOn(ExperimentLifecycleCoordinator.prototype, "repair").mockResolvedValue(current);
    const { app, registry } = harness();
    // Both initial completion and a concurrent repair return the same resource,
    // never a fabricated terminal lifecycle phase.
    for (const method of ["post", "get"] as const) {
      const path = method === "post" ? "restore" : "lifecycle";
      const response = await request(app)[method](`/api/v1/experiments/${current.experimentId}/${path}?projectId=project-1`);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ experimentId: current.experimentId, currentExecution: { readiness: "empty" } });
      expect(response.body.lifecycle).toBeUndefined();
      expect(response.body.currentExecution.experimentExecutionId).toBe(current.execution.experimentExecutionId);
    }
    const operation = generateDocument(registry).paths["/api/v1/experiments/{id}/restore"]!.post!;
    expect(operation.responses["200"]).toHaveProperty("content.application/json.schema");
    expect(operation.responses["202"]).toHaveProperty("content.application/json.schema");
    startRestore.mockRestore();
    repair.mockRestore();
  });
  it("scopes lifecycle operations and returns stable asynchronous progress", async () => {
    const lifecycleExperiment = {
      experimentId: "experiment-1",
      lifecycle: {
        operationId: "operation-1",
        phase: "deleting",
        stateVersion: 2,
        progress: {
          expectedRequests: 2,
          completedRequests: 1,
          expectedReports: 1,
          completedReports: 0,
        },
        blocking: [],
        deleteRequestedAt: new Date("2026-10-16T12:00:00.000Z"),
      },
    } as ExperimentDocument;
    const startDelete = vi
      .spyOn(ExperimentLifecycleCoordinator.prototype, "startDelete")
      .mockResolvedValue(lifecycleExperiment);
    const repair = vi
      .spyOn(ExperimentLifecycleCoordinator.prototype, "repair")
      .mockResolvedValue(lifecycleExperiment);
    const { app } = harness();

    const missingScope = await request(app)
      .delete("/api/v1/experiments/experiment-1");
    const started = await request(app)
      .delete("/api/v1/experiments/experiment-1?projectId=project-1");
    const status = await request(app)
      .get("/api/v1/experiments/experiment-1/lifecycle?projectId=project-1");

    expect(missingScope.status).toBe(400);
    expect(started.status).toBe(202);
    expect(started.body).toMatchObject({
      experimentId: "experiment-1",
      operationId: "operation-1",
      phase: "deleting",
      progress: {
        expectedRequests: 2,
        completedRequests: 1,
      },
    });
    expect(status.status).toBe(200);
    expect(startDelete).toHaveBeenCalledWith("project-1", "experiment-1");
    expect(repair).toHaveBeenCalledWith("project-1", "experiment-1");

    startDelete.mockRestore();
    repair.mockRestore();
  });

  it("starts restore and exposes machine-readable lifecycle conflicts", async () => {
    const restoringExperiment = {
      experimentId: "experiment-1",
      lifecycle: {
        operationId: "operation-restore",
        phase: "restoring",
        stateVersion: 4,
        progress: {
          expectedRequests: 2,
          completedRequests: 0,
          expectedReports: 1,
          completedReports: 0,
        },
        blocking: [],
        deleteRequestedAt: new Date("2026-10-16T12:00:00.000Z"),
        restoreRequestedAt: new Date("2026-10-16T13:00:00.000Z"),
      },
    } as ExperimentDocument;
    const startRestore = vi
      .spyOn(ExperimentLifecycleCoordinator.prototype, "startRestore")
      .mockResolvedValueOnce(restoringExperiment)
      .mockRejectedValueOnce(
        new ExperimentLifecycleError(
          "Experiment restore conflicts with an active delete",
          409,
          "lifecycle-conflict",
          restoringExperiment.lifecycle,
        ),
      );
    const { app } = harness();

    const started = await request(app)
      .post("/api/v1/experiments/experiment-1/restore?projectId=project-1");
    const conflict = await request(app)
      .post("/api/v1/experiments/experiment-1/restore?projectId=project-1");

    expect(started.status).toBe(202);
    expect(started.body).toMatchObject({
      operationId: "operation-restore",
      phase: "restoring",
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({
      code: "lifecycle-conflict",
      operationId: "operation-restore",
      phase: "restoring",
    });

    startRestore.mockRestore();
  });

  it("requires project scope on root routes", async () => {
    const { app } = harness();

    const create = await request(app)
      .post("/api/v1/experiments")
      .send({
        mode: "empty",
        metadata: { name: "Empty experiment" },
        requests: [],
      });
    const list = await request(app).get("/api/v1/experiments");
    const get = await request(app).get("/api/v1/experiments/experiment-1");
    const retry = await request(app)
      .post("/api/v1/experiments/experiment-1/retry")
      .send({ experimentExecutionId: "execution-1" });

    expect(create.status).toBe(400);
    expect(list.status).toBe(400);
    expect(get.status).toBe(400);
    expect(retry.status).toBe(400);
  });

  it("requires and verifies project scope on execution routes", async () => {
    const findOne = vi.fn().mockResolvedValue(null);
    const { app } = harness({
      experimentCollection: { findOne },
    } as unknown as Partial<RouteContext>);

    const historyWithoutProject = await request(app).get(
      "/api/v1/experiments/experiment-1/executions",
    );
    const exactWithoutProject = await request(app).get(
      "/api/v1/experiments/experiment-1/executions/execution-1",
    );
    const wrongProject = await request(app).get(
      "/api/v1/experiments/experiment-1/executions?projectId=wrong-project",
    );
    const wrongProjectExact = await request(app).get(
      "/api/v1/experiments/experiment-1/executions/execution-1?projectId=wrong-project",
    );

    expect(historyWithoutProject.status).toBe(400);
    expect(exactWithoutProject.status).toBe(400);
    expect(wrongProject.status).toBe(404);
    expect(wrongProjectExact.status).toBe(404);
    expect(findOne).toHaveBeenCalledWith({
      _id: "experiment-1",
      projectId: "wrong-project",
      finalizedAt: { $exists: true },
      deletedAt: { $exists: false },
      "lifecycle.phase": {
        $nin: ["deleting", "deleted", "restoring"],
      },
    }, expect.objectContaining({ projection: expect.any(Object) }));
  });

  it("enforces explicit empty and create modes", async () => {
    const { app } = harness();

    const emptyWithMembers = await request(app)
      .post("/api/v1/experiments?projectId=project-1")
      .send({
        mode: "empty",
        metadata: { name: "Invalid empty experiment" },
        requests: [{ scenario: { task: "task" }, workerType: "worker" }],
      });

    const composeWithoutMembers = await request(app)
      .post("/api/v1/experiments?projectId=project-1")
      .send({
        mode: "create",
        metadata: { name: "Invalid composed experiment" },
        requests: [],
      });

    expect(emptyWithMembers.status).toBe(400);
    expect(composeWithoutMembers.status).toBe(400);
  });

  it("replays and forwards identical public events only for the selected execution", async ({ onTestFinished }) => {
    const now = new Date();
    const experiment: ExperimentDocument = {
      _id: "exp", projectId: "p", experimentId: "exp", metadata: { name: "test" },
      storageProfileVersion: EXPERIMENT_STORAGE_PROFILE_VERSION, stateVersion: 1, createdAt: now, updatedAt: now, finalizedAt: now,
      revision: {
        experimentRevisionId: "rev", revisionNumber: 1, memberCount: 1,
        membershipFingerprint: "members", definitionFingerprint: "definition", createdAt: now,
      },
      execution: {
        experimentExecutionId: "attempt", attemptNumber: 1, version: 1, vectorFingerprint: "vector",
        requests: {
          storage: "inline", entryCount: 1, payloadVersion: 1, payloadFingerprint: "payload",
          entries: [{ requestId: "member", runId: "member-run", dependencies: [], blockers: [] }],
        },
        blocking: [], handlerSummary: {}, createdAt: now, updatedAt: now,
      },
    };
    const log = {
      timestamp: "2026-10-16T10:00:00Z", level: "info", message: "member completed",
      data: { runId: "member-run", final: true },
    };
    const getLogEvents = vi.fn().mockResolvedValue([log]);
    const { app } = harness({
      experimentCollection: {
        findOne: vi.fn().mockResolvedValue(experiment),
        watch: () => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }),
      },
      blobStorage: { getLogEvents, getLogsBlobUrl: (path: string) => `https://fixture.invalid/logs/${path}` },
    } as unknown as Partial<RouteContext>);

    // Replace only the subscription; use the production Redis fan-out and real SSE response.
    vi.stubEnv("REDIS_HOST", "fixture");
    const subscribe = vi.spyOn(sse, "subscribeClient").mockImplementation(async (_id, client) => {
      setImmediate(() => {
        // Even a final event claiming this attempt in application data must not close it.
        const unrelated = { ...log, data: { runId: "attempt", final: true }, message: "wrong attempt" };
        sse.forwardRedisLog([client], JSON.stringify({ ...unrelated, routingRunId: "other" }));
        sse.forwardRedisLog([client], JSON.stringify(unrelated));
        sse.forwardRedisLog([client], JSON.stringify({ ...log, routingRunId: "attempt" }));
      });
    });
    onTestFinished(() => { subscribe.mockRestore(); vi.unstubAllEnvs(); });

    const response = await request(app)
      .get("/api/v1/experiments/exp/executions/attempt/logs?projectId=p&fromStart=true")
      .buffer(true).timeout({ deadline: 3000 }).expect(200);
    expect(getLogEvents).toHaveBeenCalledWith("https://fixture.invalid/logs/exp/runs/attempt/run.jsonl");
    expect(subscribe).toHaveBeenCalledWith("exp", expect.objectContaining({ routingRunId: "attempt" }));
    const line = `data: ${JSON.stringify(log)}\n\n`;
    expect(response.text).toBe(`${line}${line}event: done\ndata: {"status":"done"}\n\n`);
  });

  it("rejects a Judge Observations field rather than silently dropping it from a composition", async () => {
    const { app } = harness();
    const response = await request(app).post("/api/v1/experiments?projectId=p").send({
      mode: "create", metadata: { name: "Run-only input" },
      requests: [{ workerType: "worker", scenario: { task: "task", criteria: [] }, observations: ["example"] }],
    }).expect(400);
    expect(response.body.details).toContainEqual({
      path: "requests.0", message: expect.stringContaining("observations"),
    });
  });

  it("hydrates only a requested inline slice and never loads members for experiment lists", async () => {
    // Simulate Mongo's slice: the first member is absent, the second is a live exact pair.
    const execution = {
      experimentExecutionId: "attempt", attemptNumber: 1, handlerSummary: {}, blocking: [],
      requests: { storage: "inline", entryCount: 12, entries: [
        { requestId: "absent", runId: "absent-run" }, { requestId: "live", runId: "live-run" },
      ] },
    };
    const experiment = {
      projectId: "p", experimentId: "e", metadata: { name: "test" }, execution,
      revision: { experimentRevisionId: "rev", revisionNumber: 1, memberCount: 12 },
    };
    const findOne = vi.fn().mockResolvedValue(experiment);
    const find = vi.fn().mockReturnValue({
      sort: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), toArray: async () => [experiment],
    });
    const findRequests = vi.fn().mockReturnValue({
      toArray: async () => [{ _id: "live", run: { _id: "live-run", status: "done" } }],
    });
    const { app } = harness({
      experimentCollection: { findOne, find }, requestCollection: { aggregate: findRequests },
    } as unknown as Partial<RouteContext>);
    const url = "/api/v1/experiments";
    const list = await request(app).get(url).query({ projectId: "p" }).expect(200);
    expect(list.body.data[0].currentExecution.requestCount).toBe(12);
    expect(list.body.data[0].currentExecution).not.toHaveProperty("requests");
    const listProjection = find.mock.calls[0][1].projection;
    expect(listProjection).toHaveProperty(["execution.requests.entryCount"], 1);
    expect(listProjection).not.toHaveProperty(["execution.requests.entries"]);
    expect(findRequests).not.toHaveBeenCalled();

    await request(app).get(`${url}/e`).query({ projectId: "p", requestLimit: 101 }).expect(400);
    const detail = await request(app).get(`${url}/e`).query({
      projectId: "p", requestOffset: 10, requestLimit: 2,
    }).expect(200);
    expect(findOne.mock.calls[0][1].projection["execution.requests.entries"]).toEqual({ $slice: [10, 2] });
    expect(findRequests).toHaveBeenCalledTimes(1);
    expect(detail.body.currentExecution).toMatchObject({
      requestCount: 12, requestOffset: 10, requests: [
        { requestId: "absent", runId: "absent-run", status: "missing" },
        { requestId: "live", runId: "live-run", status: "done" },
      ],
    });
  });

  it("pages history by unique descending attempt even if the current read races archival", async () => {
    const attempts = [3, 2, 1].map((attemptNumber) => ({
      experimentExecutionId: `execution-${attemptNumber}`, attemptNumber, requests: { entryCount: 0 },
      handlerSummary: {}, blocking: [],
    }));
    const sort = vi.fn().mockReturnThis();
    const find = vi.fn(({ attemptNumber }: { attemptNumber: { $lt: number } }) => ({
      sort, limit: vi.fn().mockReturnThis(),
      toArray: async () => attempts.filter((row) => row.attemptNumber < attemptNumber.$lt),
    }));
    const { app } = harness({
      experimentCollection: { findOne: async () => ({ projectId: "p", revision: { revisionNumber: 1 }, execution: attempts[0] }) },
      experimentExecutionsCollection: { find },
    } as unknown as Partial<RouteContext>);
    const url = "/api/v1/experiments/e/executions?projectId=p&limit=2";
    const first = await request(app).get(url).expect(200);
    const second = await request(app).get(`${url}&after=${first.body.nextCursor}`).expect(200);
    expect(first.body.data.map((row: { attemptNumber: number }) => row.attemptNumber)).toEqual([3, 2]);
    expect(second.body).toMatchObject({ data: [{ attemptNumber: 1 }] });
    expect(second.body.nextCursor).toBeUndefined();
    expect(sort.mock.calls).toEqual([[{ attemptNumber: -1 }], [{ attemptNumber: -1 }]]);
    await request(app).get(`${url}&after=invalid`).expect(400);
  });

  it("rejects removed Experiment metadata fields", async () => {
    const { app } = harness();

    const response = await request(app)
      .post("/api/v1/experiments?projectId=project-1")
      .send({
        mode: "empty",
        metadata: {
          name: "Tagged experiment",
          tags: ["nightly"],
        },
        requests: [],
      });

    expect(response.status).toBe(400);
  });

  it("pages across revisions that restart at attempt one without hiding older executions", async () => {
    const exec = (revision: number, attemptNumber: number) => ({
      experimentExecutionId: `r${revision}-a${attemptNumber}`, revision: { revisionNumber: revision }, attemptNumber,
      requests: { entryCount: 0 }, handlerSummary: {}, blocking: [],
    });
    const archived = [exec(2, 1), exec(1, 2), exec(1, 1)];
    const find = vi.fn((query: { "revision.revisionNumber": number; attemptNumber?: { $lt: number } }) => {
      const matches = archived.filter(row => row.revision.revisionNumber === query["revision.revisionNumber"] &&
        row.attemptNumber < (query.attemptNumber?.$lt ?? Infinity));
      return { sort: () => ({ limit: (n: number) => ({ toArray: async () => matches.slice(0, n) }) }) };
    });
    const { app } = harness({
      experimentCollection: { findOne: async () => ({ projectId: "p", revision: { revisionNumber: 3 }, execution: exec(3, 1) }) },
      experimentExecutionsCollection: { find },
    } as unknown as Partial<RouteContext>);
    const url = "/api/v1/experiments/e/executions?projectId=p&limit=2";
    const first = await request(app).get(url).expect(200);
    const second = await request(app).get(`${url}&after=${first.body.nextCursor}`).expect(200);
    expect([...first.body.data, ...second.body.data].map(row => row.experimentExecutionId))
      .toEqual(["r3-a1", "r2-a1", "r1-a2", "r1-a1"]);
    expect(second.body.nextCursor).toBeUndefined();

    // Missing revisions cannot trigger a scan through an unbounded series of empty ranges.
    archived.length = 0;
    find.mockClear();
    await request(app).get(url).expect(500);
    expect(find).toHaveBeenCalledOnce();
  });

  it("creates an empty, visible, non-dispatchable experiment", async () => {
    const experimentCollection = emptyExperimentCollection();
    const { app } = harness({
      experimentCollection,
      experimentExecutionsCollection: {},
      experimentChunksCollection: {},
      requestCollection: {
        insertMany: vi.fn(),
        updateMany: vi.fn(),
      },
    } as unknown as Partial<RouteContext>);

    const response = await request(app)
      .post("/api/v1/experiments?projectId=project-1")
      .send({
        mode: "empty",
        metadata: { name: "Empty experiment" },
        requests: [],
      });

    expect(response.status).toBe(201);
    expect(response.body.requestIds).toEqual([]);
    expect(response.body.experiment).toMatchObject({
      projectId: "project-1",
      metadata: { name: "Empty experiment" },
      revision: { memberCount: 0 },
      currentExecution: {
        readiness: "empty",
        blockers: [],
        progress: {},
      },
    });
    expect(JSON.stringify(response.body)).not.toMatch(
      /stateVersion|claimToken|vectorFingerprint|storageProfile|rollover/,
    );
  });

  it("inserts composed requests before publishing their exact revision", async () => {
    const experimentCollection = emptyExperimentCollection();
    let insertedDocuments: RequestDocument[] = [];
    const insertMany = vi.fn(async (documents: RequestDocument[]) => {
      insertedDocuments = structuredClone(documents);
      return {
        acknowledged: true,
        insertedCount: documents.length,
      };
    });
    const updateMany = vi.fn().mockResolvedValue({
      acknowledged: true,
      matchedCount: 1,
      modifiedCount: 1,
    });
    const find = vi.fn(() => ({
      toArray: vi.fn(async () => structuredClone(insertedDocuments)),
    }));
    const { app } = harness({
      experimentCollection,
      experimentExecutionsCollection: {},
      experimentChunksCollection: {},
      requestCollection: { insertMany, updateMany, aggregate: find },
      profileCollection: { findOne: async () => ({ _id: "base", latestVersion: 1 }) },
      profileVersionCollection: { findOne: async () => ({ _id: "base@1", profileId: "base", version: 1, workerType: "coder" }) },
      runsCollection: { find: vi.fn() },
      criteriaCollection: {
        find: () => ({ toArray: async () => [{ id: "works", projectId: "project-1", kind: "gate" }] }),
      },
      agentCollection: {
        findOne: vi.fn().mockResolvedValue({
          _id: "coder",
          name: "Coder",
          available: true,
          supportedModels: [],
          versions: [{
            agentVersion: "coder-v1",
            workerVersion: "coder-v1-build",
            components: {},
            gitCommit: "abcdef0",
            buildTime: "20261029T000000Z",
            imageTag: "coder-v1-build",
            queueName: "queue-coder",
            status: "active",
            createdAt: new Date(),
          }],
          createdAt: new Date(),
        }),
      },
      taskPromptStore: {
        findOrCreate: vi.fn().mockResolvedValue({ _id: "prompt-1" }),
      },
      blobStorage: {
        getLogsBlobUrl: vi.fn(
          (path: string) => `https://storage.invalid/${path}`,
        ),
      },
    } as unknown as Partial<RouteContext>);

    const response = await request(app)
      .post("/api/v1/experiments?projectId=project-1")
      .send({
        mode: "create",
        metadata: { name: "One request" },
        requests: [
          {
            scenario: { task: "Build it", criteria: ["works"] },
            profileId: "base@1",
            workerType: "coder",
          },
        ],
      });

    expect(response.status).toBe(201);
    expect(response.body.requestIds).toHaveLength(1);
    const inserted = insertMany.mock.calls[0]?.[0]?.[0];
    expect(inserted).toMatchObject({
      projectId: "project-1",
      experimentId: response.body.experiment.experimentId,
      experimentExpectedRequestCount: 1,
      experimentRequestIndex: 0,
      experimentInitialRunId: expect.any(String),
      agentVersion: "coder-v1",
      run: {
        _id: expect.any(String),
        status: "pending",
      },
    });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-1",
        experimentId: response.body.experiment.experimentId,
      }),
      { $set: { experimentFinalizedAt: expect.any(Date) } },
    );
  });

  it("resolves and persists every mixed-model profile target before publication", async () => {
    const experimentCollection = emptyExperimentCollection();
    let insertedDocuments: RequestDocument[] = [];
    const insertMany = vi.fn(async (documents: RequestDocument[]) => {
      insertedDocuments = structuredClone(documents);
      return {
        acknowledged: true,
        insertedCount: documents.length,
      };
    });
    const find = vi.fn(() => ({
      toArray: vi.fn(async () => structuredClone(insertedDocuments)),
    }));
    const findAgent = vi.fn().mockResolvedValue({
      _id: "coder-acp-copilot",
      name: "GitHub Copilot CLI",
      available: true,
      supportedModels: ["claude-haiku-4.5", "gpt-5.6-sol-fast"],
      versions: [{
        agentVersion: "copilot-dev",
        workerVersion: "copilot-dev-build",
        components: {},
        gitCommit: "abcdef0",
        buildTime: "20261029T000000Z",
        imageTag: "copilot-dev-build",
        queueName: "queue-coder-acp-copilot",
        status: "active",
        createdAt: new Date(),
      }],
      createdAt: new Date(),
    });
    const requests = [{ scenario: { task: "Build it", criteria: ["works"] },
      profileId: "profile-a@1", profileVariations: ["profile-b@2"], count: 3 }];
    const { app } = harness({
      experimentCollection,
      experimentExecutionsCollection: {},
      experimentChunksCollection: {},
      requestCollection: {
        insertMany,
        updateMany: vi.fn().mockResolvedValue({
          acknowledged: true,
          matchedCount: 6,
          modifiedCount: 6,
        }),
        aggregate: find,
      },
      criteriaCollection: { find: () => ({ toArray: async () => [{ id: "works" }] }) },
      mcpServerCollection: { find: () => ({ toArray: async () => [{ slug: "ms-learn" }] }) },
      skillCollection: { find: () => ({ toArray: async () => [{ slug: "owner/skill" }] }) },
      skillRevisionStore: { getByRef: async () => ({ ref: "owner/skill@commit" }) },
      modelCollection: { findOne: async () => null },
      runsCollection: { find: vi.fn() },
      profileCollection: {
        findOne: vi.fn(async (filter: { _id: string }) => ({
          _id: filter._id,
          projectId: "project-1",
          name: filter._id,
          latestVersion: filter._id === "profile-a" ? 1 : 2,
          createdAt: new Date(),
        })),
      },
      profileVersionCollection: {
        findOne: vi.fn(async (filter: { profileId: string; version: number }) =>
          filter.profileId === "profile-a"
            ? {
                _id: "profile-version-a",
                ref: "profile-a@1",
                profileId: "profile-a",
                projectId: "project-1",
                version: 1,
                workerType: "coder-acp-copilot",
                model: "claude-haiku-4.5",
                agentVersion: "copilot-dev",
                mcpServers: ["ms-learn"],
                createdAt: new Date(),
              }
            : {
                _id: "profile-version-b",
                ref: "profile-b@2",
                profileId: "profile-b",
                projectId: "project-1",
                version: 2,
                workerType: "coder-acp-copilot",
                model: "gpt-5.6-sol-fast",
                agentVersion: "copilot-dev",
                skillRevisions: ["owner/skill@commit"],
                createdAt: new Date(),
              }
        ),
      },
      agentCollection: { findOne: findAgent },
      taskPromptStore: {
        findOrCreate: vi.fn().mockResolvedValue({ _id: "prompt-1" }),
      },
      blobStorage: {
        getLogsBlobUrl: vi.fn(
          (path: string) => `https://storage.invalid/${path}`,
        ),
      },
    } as unknown as Partial<RouteContext>);

    const response = await request(app)
      .post("/api/v1/experiments?projectId=project-1")
      .send({
        mode: "create",
        metadata: { name: "Mixed targets" },
        requests,
      });

    expect(response.status).toBe(201);
    expect(response.body.requestIds).toHaveLength(6);
    expect(insertedDocuments).toHaveLength(6);
    expect(insertedDocuments.map((document) => document.agentVersion)).toEqual(
      Array(6).fill("copilot-dev"),
    );
    expect(insertedDocuments.map((document) => document.model)).toEqual([
      "claude-haiku-4.5",
      "claude-haiku-4.5",
      "claude-haiku-4.5",
      "gpt-5.6-sol-fast",
      "gpt-5.6-sol-fast",
      "gpt-5.6-sol-fast",
    ]);
    expect(insertedDocuments.map((document) => document.profileVersionId)).toEqual([
      "profile-a@1",
      "profile-a@1",
      "profile-a@1",
      "profile-b@2",
      "profile-b@2",
      "profile-b@2",
    ]);
    expect(insertedDocuments.map((document) => document.mcpServers)).toEqual([
      ["ms-learn"],
      ["ms-learn"],
      ["ms-learn"],
      undefined,
      undefined,
      undefined,
    ]);
    expect(insertedDocuments.map((document) => document.skillRevisions)).toEqual([
      undefined,
      undefined,
      undefined,
      ["owner/skill@commit"],
      ["owner/skill@commit"],
      ["owner/skill@commit"],
    ]);
    expect(findAgent).toHaveBeenCalledTimes(2);
  });

  it("rejects criterion-free multi-turn composition before inserting requests", async () => {
    const insertMany = vi.fn();
    const { app } = harness({
      experimentCollection: emptyExperimentCollection(),
      requestCollection: { insertMany },
    } as unknown as Partial<RouteContext>);

    const response = await request(app)
      .post("/api/v1/experiments?projectId=project-1")
      .send({
        mode: "create",
        metadata: { name: "Invalid multi-turn" },
        requests: [{
          scenario: { task: "Build it", criteria: [] },
          profileId: "base@1",
          workerType: "coder-acp-copilot",
        }],
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toContain(
      "At least one criterion is required",
    );
    expect(insertMany).not.toHaveBeenCalled();
  });

  it("publishes only the canonical routes and public execution fields", () => {
    const { registry } = harness();
    const document = generateDocument(registry);

    expect(Object.keys(document.paths ?? {}).sort()).toEqual([
      "/api/v1/experiments",
      "/api/v1/experiments/represented-profile-revisions/preview",
      "/api/v1/experiments/{id}",
      "/api/v1/experiments/{id}/baseline",
      "/api/v1/experiments/{id}/executions",
      "/api/v1/experiments/{id}/executions/{experimentExecutionId}",
      "/api/v1/experiments/{id}/executions/{experimentExecutionId}/logs",
      "/api/v1/experiments/{id}/executions/{experimentExecutionId}/reports",
      "/api/v1/experiments/{id}/executions/{experimentExecutionId}/reports/{reportId}/structured",
      "/api/v1/experiments/{id}/executions/{experimentExecutionId}/reports/{templateId}/retry",
      "/api/v1/experiments/{id}/lifecycle",
      "/api/v1/experiments/{id}/report-templates",
      "/api/v1/experiments/{id}/represented-profile-revisions",
      "/api/v1/experiments/{id}/requests",
      "/api/v1/experiments/{id}/restore",
      "/api/v1/experiments/{id}/retry",
      "/api/v1/experiments/{id}/taxonomy",
    ]);
    expect(document.paths).not.toHaveProperty("/api/v1/submissions");

    const executionSchema = document.components?.schemas
      ?.ExperimentExecutionResponse;
    expect(
      JSON.stringify(document.components?.schemas?.CreateExperimentInput),
    ).not.toContain('"tags"');
    expect(
      JSON.stringify(document.components?.schemas?.ExperimentResponse),
    ).not.toContain('"tags"');
    expect(executionSchema).toMatchObject({
      type: "object",
      properties: {
        experimentExecutionId: { type: "string" },
        requestCount: { type: "integer", minimum: 0 },
        requests: { type: "array" },
        readiness: expect.any(Object),
        blockers: expect.any(Object),
        progress: expect.any(Object),
        reportTemplates: expect.any(Object),
        report: expect.any(Object),
        supersededByExperimentExecutionId: { type: "string" },
      },
    });
    expect(JSON.stringify(executionSchema)).not.toMatch(
      /claimToken|stateVersion|vectorFingerprint|storageProfile/,
    );
  });

  it("hydrates current execution members in exact vector order with bounded reads", async () => {
    const now = new Date("2026-10-29T21:57:18.488Z");
    const states = [
      { requestId: "request-active", runId: "run-active", dependencies: [], blockers: [] },
      { requestId: "request-deleted", runId: "run-deleted", dependencies: [], blockers: [] },
      { requestId: "request-missing", runId: "run-missing", dependencies: [], blockers: [] },
    ];
    const execution = {
      experimentExecutionId: "execution-1",
      attemptNumber: 1,
      version: 3,
      requests: {
        storage: "inline" as const,
        entryCount: states.length,
        payloadFingerprint: "payload",
        payloadVersion: 1,
        entries: states,
      },
      vectorFingerprint: "vector",
      taxonomy: {
        taxonomyRevisionId: "taxonomy-revision-1",
        ref: "ax-taxonomy@r1",
        contentSha256: "b".repeat(64),
      },
      handlerSummary: {},
      blocking: [],
      createdAt: now,
      updatedAt: now,
    };
    const experiment = {
      _id: "experiment-1",
      experimentId: "experiment-1",
      projectId: "project-1",
      storageProfileVersion: "cosmos-mongo-2mb-v1",
      stateVersion: 1,
      metadata: { name: "Hydration test" },
      revision: {
        experimentRevisionId: "revision-1",
        revisionNumber: 1,
        memberCount: states.length,
        membershipFingerprint: "membership",
        definitionFingerprint: "definition",
        reportTemplateIds: [],
        createdAt: now,
      },
      execution,
      createdAt: now,
      updatedAt: now,
      finalizedAt: now,
    } as ExperimentDocument;
    const findRoot = vi.fn().mockResolvedValue(experiment);
    const requestToArray = vi.fn().mockResolvedValue([
      {
        _id: "request-active",
        projectId: "project-1",
        task: "Active task", criteria: [],
        taskPromptId: "prompt-active",
        workerType: "coder-acp-copilot",
        model: "model-a",
        reasoningEffort: "high",
        agentVersion: "copilot-dev",
        mcpServers: ["github"],
        skillRevisions: ["owner/skill@r1"],
        extensions: ["ms-python.python@1.0.0"],
        profileId: "profile-a@1",
        priority: 5,
        run: {
          _id: "run-active",
          attemptNumber: 1,
          status: "processing",
          os: { platform: "linux", release: "6.8", arch: "arm64" },
          worker: { instanceId: "worker-1", podName: "pod-1" },
          lastHeartbeatAt: now,
          startedAt: now,
          handlerStatus: {
            "pp-taxonomy": {
              status: "done",
              version: "1",
              updatedAt: now,
              claimToken: "claim-1",
            },
          },
          taxonomyEvaluation: {
            taxonomyRevisionId: "taxonomy-revision-1",
            url: "https://storage.example/result.json.gz",
            schemaVersion: "2",
            contentSha256: "a".repeat(64),
            sizeBytes: 123,
          },
        },
      },
      {
        _id: "request-deleted",
        projectId: "project-1",
        task: "Deleted task", criteria: [],
        workerType: "coder-acp-copilot",
        model: "model-b",
        deletedAt: now,
        run: {
          _id: "run-deleted",
          attemptNumber: 1,
          status: "done",
          outcome: "succeeded",
        },
      },
    ]);
    const requestFind = vi.fn(() => ({ toArray: requestToArray }));
    const runsToArray = vi.fn().mockResolvedValue([]);
    const runsFind = vi.fn(() => ({ toArray: runsToArray }));
    const { app } = harness({
      experimentCollection: { findOne: findRoot },
      requestCollection: { aggregate: requestFind },
      runsCollection: { find: runsFind },
    } as unknown as Partial<RouteContext>);

    const response = await request(app).get(
      "/api/v1/experiments/experiment-1?projectId=project-1",
    );

    expect(response.status).toBe(200);
    expect(response.body.currentExecution).toMatchObject({
      requestCount: 3,
      requests: [
        {
          requestId: "request-active",
          runId: "run-active",
          status: "processing",
          task: "Active task",
          criteria: [],
          taskPromptId: "prompt-active",
          workerType: "coder-acp-copilot",
          model: "model-a",
          reasoningEffort: "high",
          agentVersion: "copilot-dev",
          os: { platform: "linux", release: "6.8", arch: "arm64" },
          mcpServers: ["github"],
          skillRevisions: ["owner/skill@r1"],
          extensions: ["ms-python.python@1.0.0"],
          profileId: "profile-a@1",
          priority: 5,
          attemptNumber: 1,
          worker: { instanceId: "worker-1", podName: "pod-1" },
          taxonomyHandler: {
            status: "done",
            updatedAt: now.toISOString(),
            resultAvailable: true,
          },
        },
        {
          requestId: "request-deleted",
          runId: "run-deleted",
          status: "deleted",
          outcome: "succeeded",
          task: "Deleted task",
          taxonomyHandler: {
            status: "pending",
            resultAvailable: false,
          },
        },
        {
          requestId: "request-missing",
          runId: "run-missing",
          status: "missing",
        },
      ],
    });
    expect(requestFind).toHaveBeenCalledTimes(1);
    expect(runsFind).not.toHaveBeenCalled();
    expect(findRoot).toHaveBeenCalledOnce();
  });

  it("hydrates a historical execution from the exact archived run", async () => {
    const now = new Date("2026-10-29T20:00:00.000Z");
    const states = [
      { requestId: "request-1", runId: "run-historical", dependencies: [], blockers: [] },
      { requestId: "request-2", runId: "run-historical-unselected", dependencies: [], blockers: [] },
    ];
    const execution = {
      experimentExecutionId: "execution-historical",
      attemptNumber: 1,
      version: 2,
      requests: {
        storage: "inline" as const,
        entryCount: states.length,
        payloadFingerprint: "payload",
        payloadVersion: 1,
        entries: states,
      },
      vectorFingerprint: "vector",
      handlerSummary: {},
      blocking: [],
      createdAt: now,
      updatedAt: now,
      archivedAt: now,
    };
    const findOne = vi.fn().mockResolvedValue({
      execution: { experimentExecutionId: "current" },
      _id: "experiment-1",
      experimentId: "experiment-1",
      projectId: "project-1",
    });
    const requestFind = vi.fn(() => ({
      toArray: vi.fn().mockResolvedValue([
        {
          _id: "request-1",
          projectId: "project-1",
          task: "Historical task", criteria: [],
          workerType: "coder-acp-copilot",
          model: "model-a",
          run: {
            _id: "run-current",
            attemptNumber: 2,
            status: "queued",
          },
        },
        {
          _id: "request-2",
          projectId: "project-1",
          task: "Historical unselected task", criteria: [],
          workerType: "coder-acp-copilot",
          model: "model-a",
          run: {
            _id: "run-current-2",
            attemptNumber: 2,
            status: "queued",
          },
        },
      ]),
    }));
    const runsFind = vi.fn(() => ({
      toArray: vi.fn().mockResolvedValue([
        {
          _id: "run-historical",
          requestId: "request-1",
          projectId: "project-1",
          attemptNumber: 1,
          status: "done",
          outcome: "failed",
          os: { platform: "linux", release: "6.7", arch: "x64" },
          worker: { instanceId: "worker-history" },
          startedAt: now,
          handlerStatus: {
            "pp-taxonomy": {
              status: "processing",
              version: 1,
              updatedAt: now,
              claimToken: "claim-history",
            },
          },
        },
        {
          _id: "run-historical-unselected",
          requestId: "request-2",
          projectId: "project-1",
          attemptNumber: 1,
          status: "done",
          outcome: "succeeded",
          startedAt: now,
        },
      ]),
    }));
    const { app } = harness({
      experimentCollection: { findOne },
      experimentExecutionsCollection: { findOne: async () => execution },
      requestCollection: { aggregate: requestFind },
      runsCollection: { find: runsFind },
    } as unknown as Partial<RouteContext>);

    const response = await request(app).get(
      "/api/v1/experiments/experiment-1/executions/execution-historical?projectId=project-1",
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      experimentExecutionId: "execution-historical",
      requestCount: 2,
      requests: [
        {
          requestId: "request-1",
          runId: "run-historical",
          status: "done",
          outcome: "failed",
          task: "Historical task",
          workerType: "coder-acp-copilot",
          model: "model-a",
          attemptNumber: 1,
          os: { platform: "linux", release: "6.7", arch: "x64" },
          worker: { instanceId: "worker-history" },
        },
        {
          requestId: "request-2",
          runId: "run-historical-unselected",
          status: "done",
          outcome: "succeeded",
          task: "Historical unselected task",
          workerType: "coder-acp-copilot",
          model: "model-a",
          attemptNumber: 1,
        },
      ],
    });
    expect(response.body.requests[0]).not.toHaveProperty("taxonomyHandler");
    expect(response.body.requests[1]).not.toHaveProperty("taxonomyHandler");
    expect(requestFind).toHaveBeenCalledTimes(1);
    expect(runsFind).toHaveBeenCalledTimes(1);

    expect(findOne).toHaveBeenCalledOnce();
  });

  it("lists reports for one exact current or archived execution", async () => {
      const execution = {
        experimentExecutionId: "execution-2",
        attemptNumber: 2,
        version: 4,
        requests: {
          storage: "inline" as const,
          entryCount: 0,
          payloadFingerprint: "payload",
          payloadVersion: 1,
          entries: [],
        },
        vectorFingerprint: "vector",
        handlerSummary: {},
        blocking: [],
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const getExecution = vi
        .spyOn(ExperimentStore.prototype, "getExecution")
        .mockResolvedValue(execution);
      vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue({
        _id: "experiment-1",
        projectId: "project-1",
      } as ExperimentDocument);
      const toArray = vi.fn().mockResolvedValue([{
        _id: "report-1",
        projectId: "project-1",
        experimentId: "experiment-1",
        experimentExecutionId: "execution-2",
        status: "completed",
        createdAt: new Date(),
      }]);
      const find = vi.fn(() => ({
        sort: vi.fn(() => ({ toArray })),
      }));
      const { app } = harness({
        experimentCollection: {},
        experimentExecutionsCollection: {},
        experimentChunksCollection: {},
        reportCollection: { find },
      } as unknown as Partial<RouteContext>);

      const response = await request(app).get(
        "/api/v1/experiments/experiment-1/executions/execution-2/reports?projectId=project-1",
      );

      expect(response.status).toBe(200);
      expect(getExecution).toHaveBeenCalledWith({
        projectId: "project-1",
        experimentId: "experiment-1",
        experimentExecutionId: "execution-2",
        includeDeleted: false,
      });
      expect(find).toHaveBeenCalledWith({
        projectId: "project-1",
        experimentId: "experiment-1",
        experimentExecutionId: "execution-2",
        deletedAt: { $exists: false },
      });
      expect(response.body).toEqual([
        expect.objectContaining({
          id: "report-1",
          experimentExecutionId: "execution-2",
        }),
      ]);
  });

  it("retrieves structured JSON only through the exact execution identity", async () => {
      const findOne = vi.fn().mockResolvedValue({
        _id: "report-1",
        projectId: "project-1",
        experimentId: "experiment-1",
        experimentExecutionId: "execution-2",
        status: "completed",
        structuredArtifact: {
          schemaId: "scope.experiment-readout",
          schemaVersion: "1.0",
          contentType: "application/json",
          url: "https://storage.invalid/readout.json",
        },
        createdAt: new Date(),
      });
      const readout = {
        meta: {
          experimentId: "experiment-1",
          experimentExecutionId: "execution-2",
        },
        runs: [{ runId: "historical-run" }],
        profiles: [{ profileId: "profile-1" }],
      };
      const openBlobReadStream = vi.fn().mockResolvedValue({
        body: Readable.from([JSON.stringify(readout)]),
      });
      const { app } = harness({
        reportCollection: { findOne },
        blobStorage: { openBlobReadStream },
      } as unknown as Partial<RouteContext>);

      const response = await request(app).get(
        "/api/v1/experiments/experiment-1/executions/execution-2/reports/report-1/structured?projectId=project-1",
      );

      expect(response.status).toBe(200);
      expect(findOne).toHaveBeenCalledWith({
        _id: "report-1",
        projectId: "project-1",
        experimentId: "experiment-1",
        experimentExecutionId: "execution-2",
        deletedAt: { $exists: false },
      }, { projection: { structuredArtifact: 1 } });
      expect(openBlobReadStream).toHaveBeenCalledWith(
        "https://storage.invalid/readout.json",
        expect.any(AbortSignal),
      );
      expect(response.body).toEqual(readout);
  });
});
