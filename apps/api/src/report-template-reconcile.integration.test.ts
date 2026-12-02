// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import type { QueueClient } from "@azure/storage-queue";
import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import { MongoClient } from "mongodb";
import { ExperimentStore, fingerprintExperimentRequestVector, type ExperimentDocument,
  type ExperimentExecutionHistoryDocument, type ReportDocument, type ReportTemplateDocument,
  type ReportTemplateVersionDocument, type RequestDocument, type ServiceHandlerDocument } from "shared";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExperimentCoordinator, type ExperimentTemplateDispatchMessage } from "./experiment-coordinator.js";
import { ExperimentDispatcher } from "./experiment-dispatcher.js";
import { ReadoutQueueProcessor } from "../../workers/readout/src/readout-queue-processor.js";
import { creationIntents } from "./experiment-creation.js";
import { registerExperimentsRoutes } from "./routes/experiments.js";
import type { RouteContext } from "./route-context.js";

const uri = process.env.EXPERIMENT_TEST_MONGO_URI;
describe.runIf(uri)("template reconciliation on disposable MongoDB", () => {
  const client = new MongoClient(uri ?? "mongodb://127.0.0.1");
  const db = client.db(`template_reconcile_${randomUUID().replaceAll("-", "")}`);
  const collections = {
    requests: db.collection<RequestDocument>("requests"), experiments: db.collection<ExperimentDocument>("experiments"),
    executions: db.collection<ExperimentExecutionHistoryDocument>("experiment-executions"), chunks: db.collection("experiment-chunks"),
    services: db.collection<ServiceHandlerDocument>("services"), creationIntents: creationIntents(db),
    reportTemplates: db.collection<ReportTemplateDocument>("report-templates"),
    reportTemplateVersions: db.collection<ReportTemplateVersionDocument>("report-template-versions-v2"),
    reports: db.collection<ReportDocument>("reports"),
  };
  const projectId = "template-test", experimentId = "experiment", experimentExecutionId = "execution";
  const identity = { projectId, experimentId, experimentExecutionId };
  const now = new Date();
  const store = new ExperimentStore(collections);
  const app = express();
  registerExperimentsRoutes({
    app, registry: new OpenAPIRegistry(), db, experimentCollection: collections.experiments,
    experimentExecutionsCollection: collections.executions, requestCollection: collections.requests,
    experimentChunksCollection: collections.chunks, runsCollection: db.collection("runs"),
  } as RouteContext);
  afterEach(async () => { try { await db.dropDatabase(); } finally { await client.close(); } });

  function template(id: string, trigger?: ReportTemplateDocument["trigger"]): ReportTemplateDocument {
    return { _id: id, projectId, id, subject: "experiment", enabled: true, name: id, userPrompt: id,
      ...(trigger ? { trigger } : {}), currentVersionId: `${id}-v1`, currentVersion: 1, contentFingerprint: "hash", createdAt: now };
  }
  async function seed(count: number, selected: string[] = [], scope = identity) {
    const { projectId, experimentId, experimentExecutionId } = scope;
    await client.connect();
    const members = Array.from({ length: count }, (_, i) =>
      ({ requestId: scope === identity ? `r${i}` : `${experimentId}-r${i}`, runId: `${experimentId}-run${i}`, dependencies: [], blockers: [] }));
    await collections.requests.insertMany(members.map(r => ({
      _id: r.requestId, projectId, experimentId, workerType: "test", createdAt: now, priority: 1,
      scenario: { task: "Test", criteria: [] }, run: { _id: r.runId, attemptNumber: 1,
        status: "done", logsUrl: "fixture", reportTemplateIds: ["linked-run"] },
    })));
    await collections.services.updateOne({ _id: "pp-readout" }, { $setOnInsert: { _id: "pp-readout", type: "experiment-handler", version: 1,
      selector: "readout", queue: "fixture", autoBackfill: false, dependsOn: [], dependencyMode: "all-runs" } }, { upsert: true });
    const pending = await store.createPending({ ...scope, metadata: { name: "Template fixture" },
      requests: members, handlerSummary: { "pp-readout": { status: "done", version: 1, updatedAt: now } },
      revision: { experimentRevisionId: "revision", revisionNumber: 1, memberCount: count, reportTemplateIds: selected,
        membershipFingerprint: fingerprintExperimentRequestVector(members), definitionFingerprint: "fixture", createdAt: now } });
    await store.finalizeCreation({ projectId, experimentId, expectedExperimentExecutionId: experimentExecutionId, expectedStateVersion: pending.stateVersion });
    await collections.experiments.updateOne({ _id: experimentId }, { $set: { "execution.report":
      { reportId: "readout", url: "/reports/readout", updatedAt: now } } });
    const queue: ExperimentTemplateDispatchMessage[] = [];
    const coordinator = new ExperimentCoordinator(collections, async (_, message) => {
      if (message.type === "experiment-report" && "templateId" in message) queue.push(message);
    });
    return { reconcile: () => coordinator.reconcile(projectId, experimentId), queue };
  }

  async function detailAndList() {
    const detail = await request(app).get(`/api/v1/experiments/${experimentId}`).query({ projectId }).expect(200);
    const list = await request(app).get("/api/v1/experiments").query({ projectId }).expect(200);
    return [detail.body.currentExecution, list.body.data[0].currentExecution];
  }

  // Use the real store and report collections. Replace only model generation
  // and transport; gates below determine the exact interleaving without timers.
  function worker(generateTemplateOutcome: () => Promise<object>) {
    const instance = Object.assign(Object.create(ReadoutQueueProcessor.prototype), {
      collection: collections.experiments, db, generateTemplateOutcome,
    }) as { processTemplateReport(job: ExperimentTemplateDispatchMessage, log: () => void): Promise<boolean> };
    return (job: ExperimentTemplateDispatchMessage) => instance.processTemplateReport(job, () => {});
  }
  const generated = (content: string) => ({ status: "done", content, reporter: {
    id: "fixture", name: "fixture", model: "none", agentId: "fixture", agentVersion: "1", gitHash: "fixture",
  } });

  it.each(["done", "failed", "unavailable"])("fences late %s generation A after B has published", async status => {
    const { reconcile, queue } = await seed(1);
    await collections.reportTemplates.insertMany([template("a", { type: "always" }), template("sibling", { type: "always" })]);
    const initial = await reconcile();
    const sibling = initial!.experiment.execution.reportTemplates.sibling;
    const jobA = queue.find(job => job.templateId === "a")!;
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const atTerminalCas = new Promise<void>(resolve => { entered = resolve; });
    const complete = ExperimentStore.prototype.completeReportTemplate;
    const spy = vi.spyOn(ExperimentStore.prototype, "completeReportTemplate").mockImplementation(async function (this: ExperimentStore, input) {
      if (input.claimToken === jobA.claimToken) { entered(); await held; }
      return complete.call(this, input);
    });
    const lateA = worker(async () => status === "done" ? generated("A") : { status, error: "A" })(jobA);
    try {
      // A holds a privately staged result and has read the current execution
      // version, but cannot yet run its terminal CAS or public REPORT update.
      await atTerminalCas;
      const report = { _id: jobA.reportId };
      expect(await collections.reports.findOne(report)).not.toHaveProperty("content");
      const before = (await store.get(projectId, experimentId))!.execution;
      const slot = before.reportTemplates.a;
      expect(await store.requeueExpiredReportTemplate({ ...jobA, expectedExecutionVersion: before.version,
        nextClaimToken: "too-early", leaseExpiresAt: slot.leaseExpiresAt, now: slot.updatedAt })).toBeNull();
      await collections.experiments.updateOne({ _id: experimentId, "execution.reportTemplates.a.claimToken": jobA.claimToken },
        { $set: { "execution.reportTemplates.a.leaseExpiresAt": new Date(0) } });
      await reconcile();
      const jobB = queue.at(-1)!;
      expect(jobB).toMatchObject({ templateId: jobA.templateId, templateVersionId: jobA.templateVersionId,
        reportId: jobA.reportId, experimentExecutionId });
      expect(jobB.claimToken).not.toBe(jobA.claimToken);
      expect(await store.renewReportTemplateLease(jobA, new Date(Date.now() + 120000))).toBe(false);
      expect(await worker(async () => generated("B"))(jobB)).toBe(true);
      release();
      expect(await lateA).toBe(true);
      const after = (await store.get(projectId, experimentId))!.execution.reportTemplates;
      expect(after.a).toMatchObject({ claimToken: jobB.claimToken, status: "done", report: { reportId: jobA.reportId } });
      expect(after.sibling).toEqual(sibling);
      expect(await collections.reports.findOne(report)).toMatchObject({ status: "completed", content: "B" });
      expect(await collections.reports.countDocuments({ templateId: "a" })).toBe(1);
    } finally { release(); spy.mockRestore(); await lateA; }
  });

  it("repairs a committed but not materialized result on redelivery without generation", async () => {
    const { reconcile, queue } = await seed(1);
    await collections.reportTemplates.insertOne(template("ready", { type: "always" }));
    await reconcile();
    const [job] = queue;
    const generate = vi.fn(async () => generated("winner"));
    const process = worker(generate);
    const get = vi.spyOn(ExperimentStore.prototype, "getExecution").mockRejectedValueOnce(new Error("copy interrupted"));
    try {
      await expect(process(job)).rejects.toThrow("copy interrupted");
      expect((await store.get(projectId, experimentId))?.execution.reportTemplates.ready.status).toBe("done");
      expect(await collections.reports.findOne({ _id: job.reportId })).not.toHaveProperty("content");
      const current = (await store.get(projectId, experimentId))!;
      expect(await store.retryCurrent({ projectId, experimentId, expectedExperimentExecutionId: experimentExecutionId,
        expectedExecutionVersion: current.execution.version, nextExperimentExecutionId: "successor" })).not.toBeNull();
      expect(await process(job)).toBe(true);
      expect(await collections.reports.findOne({ _id: job.reportId })).toMatchObject({ content: "winner", status: "completed" });
      expect(generate).toHaveBeenCalledOnce();
    } finally { get.mockRestore(); }
  });

  it("recovers old processing slots without a lease only after their grace period", async () => {
    const { reconcile, queue } = await seed(1);
    await collections.reportTemplates.insertOne(template("old", { type: "always" }));
    await reconcile();
    const [job] = queue;
    await collections.experiments.updateOne({ _id: experimentId }, { $set: {
      "execution.reportTemplates.old.status": "processing", "execution.reportTemplates.old.updatedAt": new Date(),
    } });
    await reconcile();
    expect(queue).toHaveLength(1);
    await collections.experiments.updateOne({ _id: experimentId }, { $set: { "execution.reportTemplates.old.updatedAt": new Date(0) } });
    await reconcile();
    expect(queue).toHaveLength(2);
    expect(queue[1]).toMatchObject({ reportId: job.reportId, templateVersionId: job.templateVersionId });
    expect(queue[1].claimToken).not.toBe(job.claimToken);
  });

  it("does not requeue a renewed or frozen claim, or substitute another report pointer", async () => {
    const { reconcile, queue } = await seed(1);
    await collections.reportTemplates.insertOne(template("ready", { type: "always" }));
    await reconcile();
    const [job] = queue;
    const claim = (await store.claimReportTemplate({ ...job, expectedExecutionVersion: job.executionVersion }))!;
    const lease = claim.execution.reportTemplates.ready.leaseExpiresAt!;
    const extended = new Date(lease.getTime() + 120000);
    expect(await store.renewReportTemplateLease(job, extended)).toBe(true);
    const requeue = { ...job, expectedExecutionVersion: claim.execution.version, nextClaimToken: "next" };
    expect(await store.requeueExpiredReportTemplate({ ...requeue, leaseExpiresAt: lease, now: lease })).toBeNull();
    expect(await store.completeReportTemplate({ ...job, reportId: "another-report", status: "done",
      expectedExecutionVersion: claim.execution.version })).toBeNull();
    const frozen = (await store.freezeCurrent({ ...identity, expectedExecutionVersion: claim.execution.version }))!;
    expect(await store.requeueExpiredReportTemplate({ ...requeue, expectedExecutionVersion: frozen.execution.version,
      leaseExpiresAt: extended, now: extended })).toBeNull();
  });

  it.each([256, 257])("counts %i blockers while preserving sample order and a queued sibling", async count => {
    const { reconcile, queue } = await seed(count, ["missing"]);
    await collections.reportTemplates.insertMany([template("ready", { type: "always" }),
      template("linked", { type: "run-report-templates", reportTemplateIds: ["linked-run"] })]);
    // The latest report for the last member fails outside the retained sample.
    const last = { projectId, templateId: "linked-run", requestId: `r${count - 1}`, runId: `${experimentId}-run${count - 1}`, createdAt: now };
    const expected = count === 257 ? "failed" : "waiting";
    await collections.reports.insertMany([{ ...last, _id: "v2", status: count === 257 ? "failed" : "pending", reportVersion: 2 },
      { ...last, _id: "v1", status: "completed", reportVersion: 1 }]);
    const find = vi.spyOn(collections.reports, "find");
    try {
      const first = await reconcile();
      expect(find).toHaveBeenCalledTimes(1);
      for (const result of await detailAndList()) {
        expect(result.reportTemplates.linked).toMatchObject({ status: expected, blockerCount: count });
        expect(result.reportTemplates.linked.blockers.map((b: { requestId: string }) => b.requestId))
          .toEqual(Array.from({ length: 16 }, (_, i) => `r${i}`));
      }
      const second = await reconcile();
      expect(second?.experiment.execution).toEqual(first?.experiment.execution);
      const [job] = queue;
      expect(await store.claimReportTemplate({ ...job, expectedExecutionVersion: job.executionVersion })).not.toBeNull();
    } finally { find.mockRestore(); }
  });

  it.each([64, 65])("handles %i combined manual/automatic candidates before inserting reports", async total => {
    const { reconcile } = await seed(1, ["manual"]);
    await collections.reportTemplates.insertMany([template("manual"), ...Array.from({ length: total - 1 },
      (_, i) => template(`auto${i}`, { type: "always" }))]);
    await reconcile();
    for (const result of await detailAndList()) {
      expect(Object.keys(result.reportTemplates)).toHaveLength(total === 64 ? 64 : 0);
      if (total === 65) expect(result).toMatchObject({ readiness: "blocked", reportTemplateOverflow: 65 });
    }
    expect(await collections.reports.countDocuments()).toBe(total === 64 ? 64 : 0);
    if (total === 65) {
      // An overflowing experiment sorts before this independent healthy one.
      // Run a real poll once; neither timers nor queue transport determine progress.
      const other = "next-project";
      await seed(1, [], { projectId: other, experimentId: "z", experimentExecutionId: "execution-z" });
      await collections.reportTemplates.insertOne({ ...template("next", { type: "always" }), projectId: other });
      const sendMessage = vi.fn(async () => {});
      const dispatcher = new ExperimentDispatcher(collections.requests, collections.experiments, collections.executions,
        collections.chunks, db, () => ({ createIfNotExists: async () => {}, sendMessage } as unknown as QueueClient));
      await (dispatcher as unknown as { poll(): Promise<void> }).poll();
      expect(sendMessage).toHaveBeenCalledOnce();
      expect(await collections.reports.countDocuments({ projectId: other })).toBe(1);
      await collections.reportTemplates.updateOne({ id: "auto0" }, { $set: { enabled: false } });
      expect((await reconcile())?.experiment.execution.reportTemplateOverflow).toBeUndefined();
      expect(await collections.reports.countDocuments({ projectId })).toBe(64);
    }
  });

  it("rejects an invalid summary before writing the root", async () => {
    await seed(1);
    const root = (await store.get(projectId, experimentId))!;
    await expect(store.updateReportTemplateSummaries({ ...identity, expectedExecutionVersion: root.execution.version,
      previousSummaries: {}, summaries: { bad: { templateId: "bad", source: "linked", status: "waiting",
        matchingRunCount: 257, updatedAt: now, blockers: Array.from({ length: 257 }, () => ({ reason: "run-report-pending" })) } } }))
      .rejects.toThrow();
    expect(await store.get(projectId, experimentId)).toEqual(root);
  });
});
