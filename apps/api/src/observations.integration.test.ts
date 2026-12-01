// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import { MongoClient, type Db } from "mongodb";
import type { ConversationTurn, CriteriaConfig, JudgeEvaluateRequest, RequestDocument } from "shared";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startMongo, type StartedMongo } from "../../scheduler/src/testing/integration-infra.js";
import { TestWorker } from "../../scheduler/test/test-post-processor.js";
import { ObservationsHandler } from "../../workers/post-processor/src/handlers/observations-handler.js";
import type { RouteContext } from "./route-context.js";
import { registerCriteriaRoutes } from "./routes/criteria.js";
import { registerRequestsRoutes } from "./routes/requests/index.js";
import { useTestServer } from "./test-server.js";

const app = express();
app.use(express.json());
const server = useTestServer(app);
let mongo: StartedMongo, client: MongoClient, db: Db;

beforeAll(async () => {
  mongo = await startMongo();
  client = await MongoClient.connect(mongo.uri);
  db = client.db("observations");
  const ctx = {
    app, registry: new OpenAPIRegistry(), criteriaCollection: db.collection("criteria"),
    requestCollection: db.collection("requests"),
    agentCollection: { findOne: async () => ({ _id: "coder-acp-copilot", available: true,
      versions: [{ agentVersion: "1", status: "active", queueName: "queue-test", createdAt: new Date(0) }] }) },
    taskPromptStore: { findOrCreate: async () => ({ _id: "task" }) },
    blobStorage: { getLogsBlobUrl: () => "https://example.test/log" },
  } as unknown as RouteContext;
  registerCriteriaRoutes(ctx);
  registerRequestsRoutes(ctx);
});
afterAll(async () => { await client?.close(); await mongo?.stop(); });

it("authors, selects, submits and records verdicts only from the current attempt and winning claim", async () => {
  const http = request(server());
  const projectId = "observations-project";
  await http.post("/api/v1/criteria").query({ projectId }).send({ id: "works", prompt: "Does the calculator work?" }).expect(201);
  for (const [id, subject] of [["whole", "run"], ["local", "iteration"]]) {
    await http.post("/api/v1/criteria").query({ projectId }).send({
      id, kind: "observation", subject, prompt: "Did the agent run tests?",
    }).expect(201);
  }
  const catalog = await http.get("/api/v1/criteria").query({ projectId, kind: "observation" }).expect(200);
  const observations = (catalog.body as CriteriaConfig[]).map(c => c.id);
  const submitted = await http.post("/api/v1/requests").query({ projectId, worker: "coder-acp-copilot" })
    .send({ scenario: { task: "Build a calculator", criteria: ["works"] }, maxIterations: 2, observations });
  expect(submitted.status, submitted.text).toBe(201);
  const requests = db.collection<RequestDocument>("requests");
  const requestId: string = submitted.body.id;
  const doc = await requests.findOne({ _id: requestId });
  expect(doc?.observations).toEqual(["local", "whole"]);
  const runId = doc!.run!._id;

  // Model the output of the coder and the pp-atif parent, without executing either or uploading blobs.
  const turns: ConversationTurn[] = [1, 2].map(iteration => ({
    iteration, snapshotUrl: `https://fixture/${runId}/${iteration}/snapshot`,
    atifUrl: `https://fixture/${runId}/${iteration}/atif`, passed: true, judgeFeedback: "", timestamp: new Date(),
  }));
  const trajectories = new Map([[turns[0].atifUrl, ["edited file"]], [turns[1].atifUrl, ["ran tests"]]]);
  await requests.updateOne({ _id: requestId, "run._id": runId }, { $set: {
    "run.status": "done", "run.outcome": "succeeded", "run.turns": turns,
    "run.handlerStatus.pp-atif": { status: "done", version: 1, claimId: "parent" },
  } });
  const delivery = { requestId, runId, type: "observations", handlerVersion: 1,
    dispatchId: "dispatch", dependencyClaims: { "pp-atif": "parent" } };
  const calls: JudgeEvaluateRequest[] = [];
  const evaluate = async (input: JudgeEvaluateRequest) => {
    calls.push(input);
    const urls = input.atifUrls ?? [input.atifUrl];
    const passed = urls.some(url => trajectories.get(url)?.includes("ran tests"));
    return { passed, feedback: "", criteriaResults: input.criteria.map(criterionId => ({
      criterionId, passed, evaluated: true, feedback: passed ? "Ran tests" : "No test command in this turn",
    })) };
  };
  const winner = new TestWorker(db);
  winner.registerHandler(new ObservationsHandler({ evaluate }));
  await winner.deliver({ ...delivery, runId: "older-attempt" });
  await winner.deliver({ ...delivery, dependencyClaims: undefined });
  await winner.deliver({ ...delivery, dependencyClaims: { "pp-atif": "earlier-parent" } });
  expect(calls).toHaveLength(0);

  // Pause A inside Judge; expire only A's lease, let B claim and finish, then release A.
  // A is evaluating the *same* run with the *same* parent, so an attempt-only filter would overwrite B.
  let release!: () => void, entered!: () => void;
  const resume = new Promise<void>(resolve => { release = resolve; });
  const judging = new Promise<void>(resolve => { entered = resolve; });
  const late = new TestWorker(db);
  late.registerHandler(new ObservationsHandler({ evaluate: async input => {
    entered();
    await resume;
    return { passed: true, feedback: "", criteriaResults: input.criteria.map(criterionId => ({
      criterionId, evaluated: true, passed: true, feedback: "obsolete result",
    })) };
  } }));
  vi.stubEnv("SCHEDULER_URL", "http://injected.invalid");
  vi.stubEnv("SCHEDULER_CONTROL_TOKEN", "test-token");
  const notify = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", notify);
  const oldDelivery = late.deliver(delivery);
  try {
    await Promise.race([judging, oldDelivery.then(() => { throw new Error("Old delivery returned before reaching Judge"); })]);
    await requests.updateOne({ _id: requestId }, { $set: { "run.handlerStatus.pp-observations.leaseExpiresAt": new Date(0) } });
    await winner.deliver(delivery);
  } finally {
    release();
    await oldDelivery;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }

  // Verify actual stored Mongo subdocuments, not just arguments passed to updateOne.
  const saved = await requests.findOne({ _id: requestId });
  expect(saved?.run).toMatchObject({ _id: runId, outcome: "succeeded", handlerStatus: {
    "pp-observations": { status: "done", version: 1 },
  }, observationResults: [{ criterionId: "whole", passed: true, evaluated: true, feedback: "Ran tests" }],
  turns: [
    { passed: true, observationResults: [{ criterionId: "local", passed: false, evaluated: true, feedback: "No test command in this turn" }] },
    { passed: true, observationResults: [{ criterionId: "local", passed: true, evaluated: true, feedback: "Ran tests" }] },
  ] });
  expect(calls.map(c => [c.projectId, c.purpose, c.atifUrl, c.atifUrls, c.conversationHistory.map(t => t.iteration)])).toEqual([
    [projectId, "observation", turns[0].atifUrl, undefined, [1]],
    [projectId, "observation", turns[1].atifUrl, undefined, [2]],
    [projectId, "observation", undefined, turns.map(t => t.atifUrl), [1, 2]],
  ]);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith("http://injected.invalid/notify/handler-complete", expect.objectContaining({
    headers: expect.objectContaining({ Authorization: "Bearer test-token" }),
    body: JSON.stringify({ requestId, runId, handlerId: "pp-observations", status: "done", claimId: saved?.run?.handlerStatus?.["pp-observations"].claimId }),
  }));
});
