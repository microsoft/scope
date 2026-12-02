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
import type { RouteContext } from "../route-context.js";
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

  it("enforces explicit empty and compose modes", async () => {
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
        mode: "compose",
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
      mode: "compose", metadata: { name: "Run-only input" },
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
      experimentCollection: { findOne: async () => ({ projectId: "p", execution: attempts[0] }) },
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
    const insertMany = vi.fn().mockResolvedValue({
      acknowledged: true,
      insertedCount: 1,
    });
    const updateMany = vi.fn().mockResolvedValue({
      acknowledged: true,
      matchedCount: 1,
      modifiedCount: 1,
    });
    const { app } = harness({
      experimentCollection,
      experimentExecutionsCollection: {},
      experimentChunksCollection: {},
      requestCollection: { insertMany, updateMany },
      criteriaCollection: {
        find: () => ({ toArray: async () => [{ id: "works", projectId: "project-1", kind: "gate" }] }),
      },
      agentCollection: {
        findOne: vi.fn().mockResolvedValue({
          _id: "coder", available: true, supportedModels: [],
          versions: [{ agentVersion: "1", status: "active", queueName: "fixture", createdAt: new Date() }],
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
        mode: "compose",
        metadata: { name: "One request" },
        requests: [
          {
            scenario: { task: "Build it", criteria: ["works"] },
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

  it("publishes only the canonical routes and public execution fields", () => {
    const { registry } = harness();
    const document = generateDocument(registry);

    expect(Object.keys(document.paths ?? {}).sort()).toEqual([
      "/api/v1/experiments",
      "/api/v1/experiments/{id}",
      "/api/v1/experiments/{id}/executions",
      "/api/v1/experiments/{id}/executions/{experimentExecutionId}",
      "/api/v1/experiments/{id}/executions/{experimentExecutionId}/logs",
      "/api/v1/experiments/{id}/executions/{experimentExecutionId}/reports",
      "/api/v1/experiments/{id}/executions/{experimentExecutionId}/reports/{reportId}/structured",
      "/api/v1/experiments/{id}/executions/{experimentExecutionId}/reports/{templateId}/retry",
      "/api/v1/experiments/{id}/lifecycle",
      "/api/v1/experiments/{id}/report-templates",
      "/api/v1/experiments/{id}/requests",
      "/api/v1/experiments/{id}/restore",
      "/api/v1/experiments/{id}/retry",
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
