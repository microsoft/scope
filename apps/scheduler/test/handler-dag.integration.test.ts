// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { MongoClient, type Collection, type Db } from "mongodb";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { DequeuedMessageItem, QueueClient } from "@azure/storage-queue";
import { readHandlerDocument, type ReportDocument, type RequestDocument } from "shared";
import { EstablishDagReportCutover } from "../../../packages/db-migrations/src/migrations/038-establish-dag-report-cutover.js";
import { MigrateServicesToHandlerDag } from "../../../packages/db-migrations/src/migrations/031-migrate-services-to-handler-dag.js";
import { AtifHandler } from "../../workers/post-processor/src/handlers/atif-handler.js";
import { PostProcessor } from "../../workers/post-processor/src/post-processor.js";
import type { HandlerContext } from "../../workers/post-processor/src/types.js";
import { HandlerDispatcher } from "../src/handler-dispatcher.js";
import { triggerReports } from "../../api/src/routes/report-trigger.js";
import { ReportQueueProcessor } from "../../workers/report-generator/src/report-queue-processor.js";
import { startMongo, type StartedMongo } from "../src/testing/integration-infra.js";

/** Drive the real dequeue path with injected queue receipts; no remote queue, blob or model. */
class TestWorker extends PostProcessor {
  readonly ack = vi.fn();
  readonly defer = vi.fn();
  constructor(db: Db) {
    super({ mongoUri: "mongodb://localhost", mongoDatabase: "unused", mongoCollection: "requests",
      storageAccountName: "devstoreaccount1", storageConnectionString: "UseDevelopmentStorage=true",
      queueName: "post-processor-queue", batchSize: 1, pollIntervalMs: 1000, redisHost: "localhost",
      redisPort: 6379, redisPassword: "" });
    this.db = db;
    this.collection = db.collection<RequestDocument>("requests");
  }
  protected override safeDeleteMessage = async () => { this.ack(); };
  protected override safeDeferMessage = async () => { this.defer(); };
  async deliver(payload: Record<string, unknown>) {
    const doc = await this.collection.findOne({ _id: String(payload.requestId) });
    if (!doc) throw new Error("Missing test request");
    await this.handleRequest(doc, { messageId: "delivery" } as DequeuedMessageItem,
      { popReceipt: "receipt", stop: () => "receipt" }, async () => {}, payload);
  }
}

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function request(id: string, finishedAt: Date): RequestDocument {
  return {
    _id: id, projectId: "project", scenario: { task: "task", criteria: [] }, workerType: "worker",
    priority: 0, createdAt: finishedAt,
    run: { _id: `run-${id}`, attemptNumber: 1, status: "done", finishedAt,
      handlerStatus: { "pp-atif": { status: "done", version: 1 } } },
  };
}

describe("handler DAG delivery with a disposable store", () => {
  let mongo: StartedMongo;
  let client: MongoClient;
  let db: Db;
  beforeAll(async () => {
    mongo = await startMongo();
    client = await MongoClient.connect(mongo.uri);
    db = client.db("dag_test");
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => { await client?.close(); await mongo?.stop(); });

  it("keeps the original cutover across rollback and restores legacy v1 on 031 down", async () => {
    const services = db.collection<{ _id: string; finishedAtFrom?: Date; version?: number }>("services");
    const cutover = new EstablishDagReportCutover();
    await cutover.up(db);
    const epoch = await services.findOne({ _id: "dag-report-cutover" });
    expect(epoch?.finishedAtFrom).toBeInstanceOf(Date);
    await cutover.down(db);
    await cutover.up(db);
    expect(await services.findOne({ _id: "dag-report-cutover" })).toEqual(epoch);

    const legacy = new MigrateServicesToHandlerDag();
    await legacy.down(db);
    expect((await services.findOne({ _id: "post-processor" }))?.version).toBe(1);
    await legacy.up(db);
    expect(await services.findOne({ _id: "post-processor" })).toBeNull();
  });

  it("recovers a v2 delivery, fences its late owner and wakes the next handler before polling", async ({ onTestFinished }) => {
    const requests = db.collection<RequestDocument>("requests");
    const messages: Record<string, unknown>[] = [];
    const queue = { createIfNotExists: async () => {}, sendMessage: async (body: string) => {
      messages.push(JSON.parse(Buffer.from(body, "base64").toString("utf8")));
    } };
    const dispatcher = new HandlerDispatcher(requests, db, () => queue as unknown as QueueClient);
    const directory = await mkdtemp(join(tmpdir(), "scope-dag-metadata-"));
    onTestFinished(() => rm(directory, { recursive: true }));
    const metadataPath = join(directory, "handler.yaml");
    const source = await readFile(new URL("../../workers/post-processor/handler.yaml", import.meta.url), "utf8");
    await writeFile(metadataPath, source.replace(/^version:.*$/m, "version: 1"));
    vi.stubEnv("HANDLER_YAML_PATH", metadataPath);
    const registered = readHandlerDocument(metadataPath);
    const oldImage = new AtifHandler();
    await new EstablishDagReportCutover().up(db);
    await requests.insertMany([request("old", new Date(0)), request("new", new Date())]);
    const posted: Record<string, unknown>[] = [];
    vi.stubEnv("SCHEDULER_CONTROL_TOKEN", "test-only");
    vi.stubEnv("SCHEDULER_URL", "http://injected.invalid");
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      const body = JSON.parse(String(options.body));
      if (url.endsWith("/notify/handler-complete")) {
        expect(new Headers(options.headers).get("authorization")).toBe("Bearer test-only");
        await dispatcher.onHandlerComplete(body.requestId, body.runId, body.handlerId, body.status, body.claimId);
      } else {
        expect(url).toMatch(/\/api\/v1\/reports\/trigger$/);
        posted.push(body);
      }
      return new Response(null, { status: 201 });
    });

    // Neither an empty registry nor a pre-cutover drained attempt is report work.
    await dispatcher.onRunTerminal("new", "run-new");
    expect(await requests.countDocuments({ "run.reportsTriggeredAt": { $exists: true } })).toBe(0);
    await dispatcher.registerHandler(registered);
    await dispatcher.onRunTerminal("old", "run-old");
    expect(posted).toEqual([]);

    // A YAML upgrade generates an actual scheduler message; an old worker leaves it intact.
    await writeFile(metadataPath, source.replace(/^version:.*$/m, "version: 2"));
    await dispatcher.registerHandler(readHandlerDocument(metadataPath));
    await dispatcher.registerHandler({ ...registered, selector: "child", _id: "pp-child", dependsOn: ["pp-atif"] });
    await dispatcher.onRunTerminal("new", "run-new");
    const [delivery] = messages;
    expect(delivery).toMatchObject({ type: "atif", handlerVersion: 2 });
    const worker = new TestWorker(db);
    worker.registerHandler(oldImage);
    await worker.deliver(delivery);
    expect(worker.defer).toHaveBeenCalledOnce();

    // Pause owner A inside its handler, then simulate a dead process
    // by expiring only that claim at the store boundary (no clock sleeps).
    const entered = latch(), resume = latch();
    let lateWrite: number | undefined;
    const slow = new AtifHandler();
    slow.process = async (_message, ctx: HandlerContext) => {
      entered.release();
      await resume.wait;
      lateWrite = (await ctx.collection.updateOne(ctx.ownerFilter, { $set: { "run.result": "stale" } })).matchedCount;
    };
    worker.registerHandler(slow);
    const late = worker.deliver(delivery);
    await entered.wait;
    try {
      const owner = (await requests.findOne({ _id: "new" }))!.run!.handlerStatus!["pp-atif"];
      expect(owner.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());
      await worker.deliver(delivery);
      expect(worker.defer).toHaveBeenCalledTimes(2);
      await requests.updateOne({ _id: "new", "run.handlerStatus.pp-atif.claimId": owner.claimId },
        { $set: { "run.handlerStatus.pp-atif.leaseExpiresAt": new Date(0), "run.handlerStatus.pp-atif.version": 2 } });

      const successor = new TestWorker(db);
      successor.registerHandler(new AtifHandler());
      await dispatcher.onRunTerminal("new", "run-new");
      await successor.deliver(messages[1]);
      expect(messages.map(msg => msg.type)).toEqual(["atif", "atif", "child"]);
      const done = (await requests.findOne({ _id: "new" }))!.run!.handlerStatus!["pp-atif"];
      expect(done).toMatchObject({ status: "done", version: 2 });
      expect(done.claimId).not.toBe(owner.claimId);
      await dispatcher.onHandlerComplete("new", "run-new", "pp-atif", "done", done.claimId!);
      await dispatcher.onHandlerComplete("new", "run-old", "pp-atif", "done", done.claimId!);
      await dispatcher.onHandlerComplete("new", "run-new", "pp-atif", "failed", owner.claimId!);
      expect(messages).toHaveLength(3);

      successor.registerHandler({ type: "child", version: 1, autoBackfill: true, process: async () => {} });
      // Force another parent generation between child send and pickup. A stale
      // child can withdraw only its own queued marker; the new wake-up can run.
      await requests.updateOne({ _id: "new", "run.handlerStatus.pp-atif.claimId": done.claimId },
        { $set: { "run.handlerStatus.pp-atif.claimId": "new-parent-claim" } });
      await successor.deliver(messages[2]);
      expect(posted).toEqual([]);
      expect((await requests.findOne({ _id: "new" }))?.run?.handlerStatus?.["pp-child"]).toBeUndefined();
      await dispatcher.onHandlerComplete("new", "run-new", "pp-atif", "done", "new-parent-claim");
      await successor.deliver(messages[3]);
      expect(posted).toEqual([{ projectId: "project", requestId: "new", runId: "run-new" }]);
    } finally {
      resume.release();
      await late;
    }
    expect(lateWrite).toBe(0);
    expect(await requests.findOne({ _id: "new", "run.result": "stale" })).toBeNull();
    expect((await requests.findOne({ _id: "old" }))?.run?.reportsTriggeredAt).toBeUndefined();
  });

  it("finds the ready 31st row and wraps for an earlier insertion while 30 live DAGs stay blocked", async () => {
    const isolated = client.db("report_fairness_test");
    const requests = isolated.collection<RequestDocument>("requests");
    await new EstablishDagReportCutover().up(isolated);
    const dispatcher = new HandlerDispatcher(requests, isolated, () => {
      throw new Error("none of these handler claims are eligible");
    });
    await dispatcher.registerHandler(readHandlerDocument(new URL("../../workers/post-processor/handler.yaml", import.meta.url)));
    const now = new Date();
    const blocked = Array.from({ length: 30 }, (_, i) => {
      const doc = request(`blocked-${i}`, now);
      doc.run!.handlerStatus = { "pp-atif": { status: "processing", claimId: `${i}`, leaseExpiresAt: new Date(+now + 120_000) } };
      return doc;
    });
    await requests.insertMany([...blocked, request("ready", now)]);
    const posted: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      posted.push(JSON.parse(String(init.body)).requestId);
      return new Response(null, { status: 201 });
    });
    await dispatcher["pollDispatch"]();
    expect(posted).toEqual([]);
    await requests.insertOne(request("ahead", now));
    await dispatcher["pollDispatch"]();
    expect(posted).toEqual(["ready"]);
    await dispatcher["pollDispatch"]();
    expect(posted).toEqual(["ready", "ahead"]);
  });

  it("recovers an expired report intent after restart; a late acknowledgement cannot finish the successor's claim", async () => {
    const isolated = client.db("report_restart_test");
    const requests = isolated.collection<RequestDocument>("requests");
    await new EstablishDagReportCutover().up(isolated);
    await requests.insertOne(request("leaf", new Date()));
    const createDispatcher = () => new HandlerDispatcher(requests, isolated, () => {
      throw new Error("a completed leaf must not enqueue more handler work");
    });

    const first = createDispatcher();
    const metadata = readHandlerDocument(new URL("../../workers/post-processor/handler.yaml", import.meta.url));
    await first.registerHandler(metadata);
    const a = latch(), b = latch(), releaseA = latch(), releaseB = latch();
    const deliver = vi.fn()
      .mockImplementationOnce(async () => { a.release(); await releaseA.wait; return new Response(null, { status: 201 }); })
      .mockImplementationOnce(async () => { b.release(); await releaseB.wait; return new Response(null, { status: 201 }); });
    vi.stubGlobal("fetch", deliver);

    // Both deliveries have reached the API boundary, but neither caller has an ack.
    const pendingA = first.onRunTerminal("leaf", "run-leaf");
    await a.wait;
    await requests.updateOne({ _id: "leaf" }, { $set: { "run.reportTriggerClaim.leaseExpiresAt": new Date(0) } });
    const replacement = createDispatcher();
    const pendingB = replacement.onRunTerminal("leaf", "run-leaf");
    await b.wait;
    try {
      releaseA.release();
      await pendingA;
      const state = (await requests.findOne({ _id: "leaf" }))!.run!;
      expect(state.reportsTriggeredAt).toBeUndefined();
      expect(state.reportTriggerClaim?.claimId).toBeTruthy();
    } finally {
      releaseB.release();
      await pendingB;
    }
    const state = (await requests.findOne({ _id: "leaf" }))!.run!;
    expect(state.reportsTriggeredAt).toBeInstanceOf(Date);
    expect(state.reportTriggerClaim).toBeUndefined();
    await replacement.onRunTerminal("leaf", "run-leaf");
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it.each(["success", "failure"])("fences a late report %s after duplicate delivery and takeover", async lateOutcome => {
    const isolated = client.db(`report_consumer_${lateOutcome}`);
    const requests = isolated.collection<RequestDocument>("requests");
    const reports = isolated.collection<ReportDocument>("reports");
    const templates = isolated.collection("report-templates");
    const payloads: string[] = [];
    const attempt = { projectId: "project", requestId: "leaf", runId: "run-leaf" };
    await requests.insertOne(request("leaf", new Date()));
    await templates.insertOne({ projectId: "project", id: "summary", subject: "run", enabled: true,
      currentVersionId: "summary:v1", currentVersion: 1, contentFingerprint: "summary-fingerprint" });
    const api = {
      requestCollection: requests, reportCollection: reports, reportTemplateCollection: templates,
      taskPromptCollection: isolated.collection("task-prompts"), reportQueueClient: {
        async sendMessage(message: string) {
          payloads.push(message);
          if (payloads.length === 1) throw new Error("injected send acknowledged by queue only");
        },
      },
    } as unknown as Parameters<typeof triggerReports>[0];

    // An ambiguous send produces two real API messages but just one report document.
    await expect(triggerReports(api, attempt)).rejects.toThrow("injected send");
    await reports.updateOne(attempt, { $set: { "enqueueLease.expiresAt": new Date(0) } });
    const replay = await triggerReports(api, attempt);
    const id = replay.reports[0].id;
    expect(await reports.countDocuments(attempt)).toBe(1);
    expect(payloads).toEqual([payloads[0], payloads[0]]);
    expect(JSON.parse(Buffer.from(payloads[0], "base64").toString())).toEqual({ reportId: id });

    const processor = new ReportQueueProcessor({ mongoUri: mongo.uri, mongoDatabase: isolated.databaseName,
      mongoCollection: "reports", storageAccountName: "devstoreaccount1", storageConnectionString: "UseDevelopmentStorage=true",
      queueName: "report-queue", batchSize: 1, pollIntervalMs: 1000, redisHost: "localhost", redisPort: 6379,
      redisPassword: "", apiBaseUrl: "http://injected.invalid", reportModel: "injected" });
    const defer = vi.fn(), ack = vi.fn();
    Object.assign(processor, { collection: reports, queueClient: { updateMessage: defer, deleteMessage: ack },
      logPublisher: { publish: async () => {}, evictRun: () => {} } });
    vi.spyOn(processor as any, "fetchReportTemplate").mockResolvedValue({ id: "summary", userPrompt: "test" });
    const entered = latch(), resume = latch();
    const model = vi.spyOn(processor as any, "runCopilotSession")
      .mockImplementationOnce(async () => {
        entered.release();
        await resume.wait;
        if (lateOutcome === "failure") throw new Error("old owner");
        return "late output";
      })
      .mockResolvedValue("winning output");
    const deliver = (index: number) => processor["processMessage"]({
      messageText: payloads[index], messageId: `msg-${index}`, popReceipt: "receipt",
    } as DequeuedMessageItem);

    const slow = deliver(0);
    await entered.wait;
    try {
      await deliver(1);
      expect(defer).toHaveBeenCalledOnce();
      expect(model).toHaveBeenCalledOnce();
      await reports.updateOne({ _id: id, status: "generating" }, { $set: { "generationLease.expiresAt": new Date(0) } });
      await deliver(1);
      expect(await reports.findOne({ _id: id })).toMatchObject({ status: "completed", content: "winning output" });
    } finally {
      resume.release();
      await slow;
    }

    // Even an exception before handleRequest gets its claim must not invoke
    // the base class's unconditional legacy top-level failure writer.
    vi.spyOn(reports, "findOne").mockRejectedValueOnce(new Error("injected read outage"));
    await deliver(0);
    expect(defer).toHaveBeenCalledTimes(2);
    await deliver(1);
    expect(model).toHaveBeenCalledTimes(2);
    expect(await reports.findOne({ _id: id })).toMatchObject({ status: "completed", content: "winning output" });
  });
});
