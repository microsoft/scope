// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import { MongoClient, type Document } from "mongodb";
import { TaskPromptStore, type RequestDocument } from "shared";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { program } from "../../../cli/src/index.js";
import { registerExperimentCommands } from "../../../cli/src/commands/experiment.js";
import { api } from "../../../portal/src/lib/api.js";
import { setSelectedProjectIdHolder } from "../../../portal/src/lib/project-scope.js";
import type { RouteContext } from "../route-context.js";
import { createMockBlobStorage } from "../test-helpers.js";
import { useTestServer } from "../test-server.js";
import { registerExperimentsRoutes } from "./experiments.js";

// Node fetch needs an origin for the Portal's relative URLs. Forward its
// actual path, query and body unchanged to the same router the CLI contacts.
let origin: string;
vi.mock("../../../portal/src/lib/api-client.js", () => ({
  apiClient: (path: string, init: RequestInit) => fetch(new URL(path, origin), init),
}));

const uri = process.env.EXPERIMENT_TEST_MONGO_URI;
describe.runIf(uri)("CLI and Portal experiment composition contract", () => {
  const projectId = "comparison-project";
  const mongo = new MongoClient(uri ?? "mongodb://127.0.0.1");
  const db = mongo.db(`experiment-contract-${randomUUID()}`);
  const requests = db.collection<RequestDocument>("requests");
  const app = express();
  app.use(express.json({ limit: "4mb" }));
  const server = useTestServer(app);

  beforeAll(async () => {
    origin = `http://127.0.0.1:${(server().address() as AddressInfo).port}`;
    setSelectedProjectIdHolder(projectId);
    await mongo.connect();
    for (const [id, worker, version] of [["base", "a", 1], ["alternate", "b", 2]] as const) {
      await db.collection<Document & { _id: string }>("profiles").insertOne({ _id: id, projectId, latestVersion: version });
      await db.collection("profile-versions").insertOne({ profileId: id, projectId, version, ref: `${id}@${version}`, workerType: worker, model: "fixture" });
      await db.collection<Document & { _id: string }>("agents").insertOne({
        _id: worker, available: true, supportedModels: ["fixture"], defaultModel: "fixture",
        versions: [{ agentVersion: `v-${worker}`, queueName: `fixture-${worker}`, status: "active", createdAt: new Date() }],
      });
    }

    registerExperimentsRoutes({
      app, registry: new OpenAPIRegistry(), db, requestCollection: requests,
      experimentCollection: db.collection("experiments"), experimentExecutionsCollection: db.collection("executions"),
      experimentChunksCollection: db.collection("chunks"), profileCollection: db.collection("profiles"),
      profileVersionCollection: db.collection("profile-versions"), agentCollection: db.collection("agents"),
      modelCollection: db.collection("models"), taskPromptStore: new TaskPromptStore(db.collection("task-prompts")),
      blobStorage: createMockBlobStorage(),
    } as RouteContext);
  });

  afterAll(async () => {
    setSelectedProjectIdHolder(undefined);
    try { await db.dropDatabase(); } finally { await mongo.close(); }
  });

  it.each(["CLI", "Portal"] as const)("expands manual and profile configurations sent by the actual %s client", async (client) => {
    for (const compare of [false, true]) {
      const task = `${client}-${compare ? "profiles" : "manual"}`;
      if (client === "CLI") {
        const command = program.createCommand("scope");
        registerExperimentCommands(command);
        const file = fileURLToPath(new URL("./__fixtures__/experiment-variations.json", import.meta.url));
        await command.parseAsync([
          "experiment", "create", "--name", task, "--message", task, "--project", projectId,
          "--count", "2", "--max-iterations", "1", "--url", origin,
          ...(compare ? ["--profile", "base", "--profile-variations-file", file] : ["--worker", "b"]),
        ], { from: "user" });
      } else {
        await api.createExperiment({ metadata: { name: task }, request: {
          scenario: { task, criteria: [] }, count: 2, maxIterations: 1,
          ...(compare ? { profileId: "base", profileVariations: ["alternate@2"] } : { worker: "b" }),
        } });
      }

      // Check the persisted vector rather than trusting a client-side preview or count.
      const members = await requests.find({ projectId, "scenario.task": task }).sort({ experimentRequestIndex: 1 }).toArray();
      const workers = compare ? ["a", "a", "b", "b"] : ["b", "b"];
      expect(members.map((member) => member.workerType)).toEqual(workers);
      expect(new Set(members.map((member) => member.run?._id)).size).toBe(workers.length);
      expect(members.every((member) => member.experimentExpectedRequestCount === workers.length)).toBe(true);
    }
  });

  it("limits the aggregate expanded size before looking up or writing members", async () => {
    const config = { scenario: { task: "Too many", criteria: [] }, profileId: "base", profileVariations: Array(24).fill("unregistered"), count: 10 };
    const response = await request(server()).post("/api/v1/experiments").query({ projectId }).send({
      mode: "compose", metadata: { name: "oversized" }, requests: Array(1001).fill(config),
    });
    expect(response.status).toBe(400);
    expect(response.body.details).toContainEqual({ path: "requests", message: expect.stringContaining("250000 expanded") });
    expect(await requests.countDocuments({ "scenario.task": config.scenario.task })).toBe(0);
  });
});
