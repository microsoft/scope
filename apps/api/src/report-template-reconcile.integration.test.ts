// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import { MongoClient } from "mongodb";
import { ExperimentStore, fingerprintExperimentRequestVector, type ExperimentDocument,
  type ExperimentExecutionHistoryDocument, type ReportDocument, type ReportTemplateDocument,
  type ReportTemplateVersionDocument, type RequestDocument, type ServiceHandlerDocument } from "shared";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExperimentCoordinator, type ExperimentTemplateDispatchMessage } from "./experiment-coordinator.js";
import { creationIntents } from "./experiment-creation.js";
import { registerExperimentsRoutes } from "./routes/experiments.js";
import type { RouteContext } from "./route-context.js";

const uri = process.env.EXPERIMENT_TEST_MONGO_URI;
describe.runIf(uri)("template reconciliation on disposable MongoDB", () => {
  const client = new MongoClient(uri ?? "mongodb://127.0.0.1");
  const db = client.db(`template_reconcile_${randomUUID().replaceAll("-", "")}`);
  const collections = {
    requests: db.collection<RequestDocument>("requests"), experiments: db.collection<ExperimentDocument>("experiments"),
    executions: db.collection<ExperimentExecutionHistoryDocument>("executions"), chunks: db.collection("chunks"),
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
  async function seed(count: number, selected: string[] = []) {
    await client.connect();
    const members = Array.from({ length: count }, (_, i) =>
      ({ requestId: `r${i}`, runId: `run${i}`, dependencies: [], blockers: [] }));
    await collections.requests.insertMany(members.map(r => ({
      _id: r.requestId, projectId, experimentId, workerType: "test", createdAt: now, priority: 1,
      scenario: { task: "Test", criteria: [] }, run: { _id: r.runId, attemptNumber: 1,
        status: "done", logsUrl: "fixture", reportTemplateIds: ["linked-run"] },
    })));
    await collections.services.insertOne({ _id: "pp-readout", type: "experiment-handler", version: 1,
      selector: "readout", queue: "fixture", autoBackfill: false, dependsOn: [], dependencyMode: "all-runs" });
    const pending = await store.createPending({ ...identity, metadata: { name: "Template fixture" },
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

  it.each([256, 257])("counts %i blockers while preserving sample order and a queued sibling", async count => {
    const { reconcile, queue } = await seed(count, ["missing"]);
    await collections.reportTemplates.insertMany([template("ready", { type: "always" }),
      template("linked", { type: "run-report-templates", reportTemplateIds: ["linked-run"] })]);
    // The latest report for the last member fails outside the retained sample.
    const last = { projectId, templateId: "linked-run", requestId: `r${count - 1}`, runId: `run${count - 1}`, createdAt: now };
    await collections.reports.insertMany([{ ...last, _id: "v2", status: "failed", reportVersion: 2 },
      { ...last, _id: "v1", status: "completed", reportVersion: 1 }]);
    const find = vi.spyOn(collections.reports, "find");
    try {
      const first = await reconcile();
      expect(find).toHaveBeenCalledTimes(1);
      for (const result of await detailAndList()) {
        expect(result.reportTemplates.linked).toMatchObject({ status: "failed", blockerCount: count });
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
      await collections.reportTemplates.updateOne({ id: "auto0" }, { $set: { enabled: false } });
      expect((await reconcile())?.experiment.execution.reportTemplateOverflow).toBeUndefined();
      expect(await collections.reports.countDocuments()).toBe(64);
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
