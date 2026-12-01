// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import { MongoClient } from "mongodb";
import type { ExperimentDocument } from "shared";
import request from "supertest";
import { describe, expect, it } from "vitest";
import type { RouteContext } from "../route-context.js";
import { registerExperimentsRoutes } from "./experiments.js";

const uri = process.env.EXPERIMENT_TEST_MONGO_URI;
describe.runIf(uri)("inline Experiment member projection on MongoDB", () => {
  it("slices the vector and returns only a Unicode-safe preview of a large task", async () => {
    const client = new MongoClient(uri!);
    const db = client.db(`experiment-preview-${randomUUID()}`);
    try {
      // Only a projected subset of the stored fields is needed by these GETs.
      const experiments = db.collection<Pick<ExperimentDocument, "_id"> & Record<string, unknown>>("experiments");
      const projectId = "p";
      await experiments.insertOne({
        _id: "e", projectId, experimentId: "e", finalizedAt: new Date(), metadata: { name: "Large task" },
        revision: { experimentRevisionId: "rev", revisionNumber: 1, memberCount: 2 },
        execution: { experimentExecutionId: "a", attemptNumber: 1, blocking: [], handlerSummary: {},
          requests: { storage: "inline", entryCount: 2, entries: [
            { requestId: "first", runId: "r1" }, { requestId: "second", runId: "r2" },
          ] } },
      });
      const requests = db.collection<{ _id: string } & Record<string, unknown>>("requests");
      await requests.insertOne({
        _id: "second", projectId, run: { _id: "r2", status: "done" }, scenario: { task: "🌐".repeat(262_144) },
      });
      const app = express();
      registerExperimentsRoutes({
        app, registry: new OpenAPIRegistry(), experimentCollection: experiments, requestCollection: requests,
      } as unknown as RouteContext);

      const detail = await request(app).get("/api/v1/experiments/e").query({ projectId, requestOffset: 1, requestLimit: 1 }).expect(200);
      expect(detail.body.currentExecution).toMatchObject({
        requestCount: 2, requestOffset: 1, requests: [{ requestId: "second", runId: "r2", task: "🌐".repeat(256) }],
      });
      expect(Buffer.byteLength(detail.text)).toBeLessThan(2048);
    } finally {
      try { await db.dropDatabase(); } finally { await client.close(); }
    }
  });
});
