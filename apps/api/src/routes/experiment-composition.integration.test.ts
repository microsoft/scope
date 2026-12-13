// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import { MongoClient, type Document } from "mongodb";
import {
  CodebaseStore, CodebaseRevisionStore, ResourceStore, ResourceRevisionStore,
  SkillRevisionStore, TaskPromptStore, type RequestDocument,
} from "shared";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { program } from "../../../cli/src/index.js";
import { registerExperimentCommands } from "../../../cli/src/commands/experiment.js";
import { registerRunCommands } from "../../../cli/src/commands/run.js";
import { api } from "../../../portal/src/lib/api.js";
import { setSelectedProjectIdHolder } from "../../../portal/src/lib/project-scope.js";
import type { RouteContext } from "../route-context.js";
import { createMockBlobStorage } from "../test-helpers.js";
import { useTestServer } from "../test-server.js";
import { registerExperimentsRoutes } from "./experiments.js";
import { registerRequestsRoutes } from "./requests/index.js";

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
  const rows = (name: string) => db.collection<Document & { _id: string }>(name);
  const app = express();
  app.use(express.json({ limit: "4mb" }));
  const server = useTestServer(app);

  beforeAll(async () => {
    origin = `http://127.0.0.1:${(server().address() as AddressInfo).port}`;
    setSelectedProjectIdHolder(projectId);
    await mongo.connect();
    for (const [id, worker, version] of [["base", "a", 1], ["alternate", "b", 2]] as const) {
      await rows("profiles").insertOne({ _id: id, projectId, latestVersion: version });
      await db.collection("profile-versions").insertOne({
        profileId: id, projectId, version, ref: `${id}@${version}`, workerType: worker, model: "fixture",
        ...(id === "base" ? {
          agentVersion: "pinned", reasoningEffort: "low", mcpServers: ["tools"], skillRevisions: ["skill@abc"],
          extensions: ["example.test@1"], resources: [{ ref: "runtime@r1", params: { FLAVOR: "base" } }],
        } : {}),
      });
      await rows("agents").insertOne({
        _id: worker, available: true, supportedModels: ["fixture"], defaultModel: "fixture",
        versions: [
          { agentVersion: "pinned", queueName: "older-queue", status: "active", createdAt: new Date(0) },
          { agentVersion: `v-${worker}`, queueName: `fixture-${worker}`, status: "active", createdAt: new Date(1000) },
        ],
      });
    }

    // Pinned local fixtures never contact a model, marketplace, Git server or blob service.
    await db.collection("mcp").insertOne({ projectId, slug: "tools" });
    await db.collection("skills").insertOne({ projectId, slug: "skill" });
    await db.collection("skill-revisions").insertOne({ projectId, ref: "skill@abc" });
    await db.collection("extensions").insertOne({ projectId, slug: "example.test" });
    await rows("resources").insertOne({ _id: "resource-id", projectId, slug: "runtime" });
    await rows("resource-revisions").insertOne({
      _id: "runtime-id", projectId, resourceId: "resource-id", revisionNumber: 1, ref: "runtime@r1", parameters: [{ name: "FLAVOR" }],
    });
    await db.collection("criteria").insertMany([
      { projectId, id: "works" }, { projectId, id: "build-only", gates: ["build"] },
    ]);
    // Identical slug/ref in another project must not win a resolution by coincidence.
    for (const owner of ["other-project", projectId]) {
      await rows("codebases").insertOne({ _id: `code-${owner}`, slug: "source", projectId: owner, sourceType: "archive" });
      await rows("codebase-revisions").insertOne({
        _id: `revision-${owner}`, codebaseId: `code-${owner}`, projectId: owner, slug: "source", revisionNumber: 1, ref: "source@r1",
      });
    }
    await rows("profiles").insertOne({ _id: "foreign", projectId: "other-project", latestVersion: 1 });
    const resourceStore = new ResourceStore(db.collection("resources"));
    const codebaseStore = new CodebaseStore(db.collection("codebases"));
    const ctx = {
      app, registry: new OpenAPIRegistry(), db, requestCollection: requests,
      experimentCollection: db.collection("experiments"), experimentExecutionsCollection: db.collection("executions"),
      experimentChunksCollection: db.collection("chunks"), profileCollection: db.collection("profiles"),
      profileVersionCollection: db.collection("profile-versions"), agentCollection: db.collection("agents"),
      modelCollection: db.collection("models"), taskPromptStore: new TaskPromptStore(db.collection("task-prompts")),
      taskPromptCollection: db.collection("task-prompts"), criteriaCollection: db.collection("criteria"),
      mcpServerCollection: db.collection("mcp"), skillCollection: db.collection("skills"), extensionCollection: db.collection("extensions"),
      skillRevisionStore: new SkillRevisionStore(db.collection("skill-revisions")),
      resourceStore, resourceRevisionStore: new ResourceRevisionStore(db.collection("resource-revisions"), resourceStore),
      codebaseStore, codebaseRevisionStore: new CodebaseRevisionStore(db.collection("codebase-revisions"), codebaseStore),
      blobStorage: createMockBlobStorage(),
    } as RouteContext;
    registerRequestsRoutes(ctx);
    registerExperimentsRoutes(ctx);
  });

  afterAll(async () => {
    setSelectedProjectIdHolder(undefined);
    try { await db.dropDatabase(); } finally { await mongo.close(); }
  });

  it.each(["CLI", "Portal"] as const)("expands profile-backed configurations sent by the actual %s client", async (client) => {
    for (const compare of [false, true]) {
      const task = `${client}-${compare ? "profiles" : "single-profile"}`;
      if (client === "CLI") {
        const command = program.createCommand("scope");
        registerExperimentCommands(command);
        registerRunCommands(command);
        await command.parseAsync(["experiment", "create", "--name", task, "--project", projectId, "--url", origin], { from: "user" });
        const root = await rows("experiments").findOne({ projectId, "metadata.name": task });
        expect(root?.revision.memberCount).toBe(0);
        const file = fileURLToPath(new URL("./__fixtures__/experiment-variations.json", import.meta.url));
        await command.parseAsync([
          "run", "submit", "--experiment", root!._id, "--message", task, "--project", projectId, "--no-stream",
          "--count", "2", "--max-iterations", "1", "--url", origin,
          ...(compare ? ["--profile", "base", "--profile-variations-file", file] : ["--profile", "alternate"]),
        ], { from: "user" });
      } else {
        const selected = compare ? ["base@1", "alternate@2"] : ["alternate@2"];
        const experiment = await api.createExperiment({ metadata: { name: task }, requests: selected.map(profileId => ({
          scenario: { task, criteria: [] }, count: 2, maxIterations: 1, profileId,
        })), ...(compare && { baseline: "alternate@2" }) });
        // Only the explicit choice sets a comparison baseline, independent of input order.
        expect(experiment.revision.baseline?.profileVersionId).toBe(compare ? "alternate@2" : undefined);
      }

      // Initial composition has ordered slots; a later native addition has no initial slot index.
      // Read both as sets of exact published requests rather than depending on insertion order.
      const members = await requests.find({ projectId, "scenario.task": task }).sort({ workerType: 1 }).toArray();
      const workers = compare ? ["a", "a", "b", "b"] : ["b", "b"];
      expect(members.map((member) => member.workerType)).toEqual(workers);
      expect(members.map((member) => member.agentVersion)).toEqual(workers.map(worker => worker === "a" ? "pinned" : "v-b"));
      expect(new Set(members.map((member) => member.run?._id)).size).toBe(workers.length);
      expect(members.every((member) => member.experimentExpectedRequestCount === workers.length)).toBe(true);
    }
  });

  it("uses the standalone resolver for each profile and keeps the shared harness exact", async () => {
    const scenario = { task: "Compare resolved profiles", criteria: ["works"] };
    const entry = {
      scenario, profileId: "base@1", agentsMd: "Run the fixture.",
      gates: [{ gate: "build", promptText: "Build it", criteria: ["works"] }, { gate: "select", criteria: ["works"] }],
      codebase: "source@r1", priority: 2,
    };
    const standalone = await request(server()).post("/api/v1/requests").query({ projectId }).send(entry);
    expect(standalone.status, standalone.text).toBe(201);
    const expected = await requests.findOne({ _id: standalone.body.id });

    const composed = await request(server()).post("/api/v1/experiments").query({ projectId }).send({
      mode: "create", metadata: { name: "Harness parity" }, requests: [
        { ...entry, profileVariations: ["alternate@2"] },
        { scenario, profileId: "base", codebase: "source" },
      ],
    });
    expect(composed.status, composed.text).toBe(201);
    const members = await requests.find({ experimentId: composed.body.experiment.experimentId }).sort({ experimentRequestIndex: 1 }).toArray();
    expect(members).toHaveLength(3);
    const [base, alternate, separate] = members;
    expect(base).toMatchObject({
      profileId: "base", profileVersionId: "base@1", workerType: "a", agentVersion: "pinned", model: "fixture", reasoningEffort: "low",
      extensions: ["example.test@1"], mcpServers: ["tools"], skillRevisions: ["skill@abc"],
      resources: [{ ref: "runtime@r1", revisionId: "runtime-id", params: { FLAVOR: "base" } }],
      codebaseRevisionId: `revision-${projectId}`, agentsMdPromptId: expected!.agentsMdPromptId,
      gates: [{ gate: "select", promptId: expected!.taskPromptId }, { gate: "build", promptId: expect.any(String) }],
      priority: 2,
    });
    expect(base.gates).toEqual(expected!.gates);
    expect(alternate).toMatchObject({
      workerType: "b", agentVersion: "v-b", profileVersionId: "alternate@2", codebaseRevisionId: base.codebaseRevisionId,
      gates: base.gates, agentsMdPromptId: base.agentsMdPromptId,
    });
    for (const field of ["mcpServers", "skillRevisions", "extensions", "resources", "reasoningEffort"]) {
      expect(alternate).not.toHaveProperty(field);
    }
    expect(separate.codebaseRevisionId).toBe(`revision-${projectId}`);
    expect(separate).not.toHaveProperty("gates");
  });

  it.each([
    ["foreign profile", { profileId: "foreign" }, 404, "Profile not found"],
    ["unregistered variation", { profileId: "base", profileVariations: ["missing"] }, 404, "Profile not found"],
    ["foreign codebase revision", { profileId: "alternate", codebaseRevisionId: "revision-other-project" }, 400, "revision not found"],
    ["unregistered version", { profileId: "alternate", agentVersion: "unregistered" }, 400, "version"],
    ["conflicting model", { profileId: "alternate", model: "missing" }, 400, "controls these fields"],
    ["unknown gate criterion", { profileId: "alternate", gates: [{ gate: "select", criteria: ["missing"] }] }, 400, "unknown criterion 'missing'"],
    ["incompatible gate criterion", { profileId: "base", profileVariations: ["alternate"], gates: [{ gate: "select", criteria: ["build-only"] }] }, 400, "not compatible with the 'select' gate"],
  ] as const)("rejects a later %s without publishing the valid first entry", async (name, bad, status, message) => {
    const task = `Rejected ${name}`;
    const scenario = { task, criteria: ["works"] };
    const result = await request(server()).post("/api/v1/experiments").query({ projectId }).send({
      mode: "create", metadata: { name: task }, requests: [{ scenario, profileId: "base" }, { scenario, ...bad }],
    });
    expect(result.status, result.text).toBe(status);
    expect(result.body.error.toLowerCase()).toContain(message.toLowerCase());
    expect(await requests.countDocuments({ "scenario.task": task })).toBe(0);
    expect(await db.collection("task-prompts").countDocuments({ projectId, text: task })).toBe(0);
    expect(await db.collection("experiments").countDocuments({ "metadata.name": task })).toBe(0);
    expect(await db.collection("experiment-creation-intents").countDocuments({ "plan.metadata.name": task })).toBe(0);
  });

  it("limits the aggregate expanded size before looking up or writing members", async () => {
    const config = { scenario: { task: "Too many", criteria: [] }, profileId: "base", profileVariations: Array(24).fill("unregistered"), count: 10 };
    const response = await request(server()).post("/api/v1/experiments").query({ projectId }).send({
      mode: "create", metadata: { name: "oversized" }, requests: Array(1001).fill(config),
    });
    expect(response.status).toBe(400);
    expect(response.body.details).toContainEqual({ path: "requests", message: expect.stringContaining("250000 expanded") });
    expect(await requests.countDocuments({ "scenario.task": config.scenario.task })).toBe(0);
  });
});
