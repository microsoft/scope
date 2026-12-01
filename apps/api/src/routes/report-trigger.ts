// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { v4 as uuidv4, v5 as uuidv5 } from "uuid";
import { evaluateTrigger, type ReportDocument } from "shared";
import type { RequestDocument, RouteContext } from "../route-context.js";

type TriggerContext = Pick<RouteContext,
  "requestCollection" | "reportCollection" | "reportTemplateCollection" | "taskPromptCollection" | "reportQueueClient"
>;
type Attempt = { requestId: string; runId: string; projectId: string };
const REPORT_NAMESPACE = uuidv5("automatic-report.scope-mt.dev", uuidv5.DNS);
const SEND_LEASE_MS = 60_000;

/** Expected HTTP failures; other storage/queue errors propagate for scheduler retry. */
export class ReportTriggerError extends Error {
  constructor(readonly status: 404 | 503, message: string) {
    super(message);
  }
}

/** Evaluate only active templates belonging to the parent request's project. */
async function matchTemplates(ctx: TriggerContext, request: RequestDocument): Promise<string[]> {
  if (!request.projectId) throw new ReportTriggerError(404, "Request has no project");
  const projectId = request.projectId;
  const [templates, taskPrompt] = await Promise.all([
    ctx.reportTemplateCollection.find({ projectId, deletedAt: { $exists: false } }, {
      projection: { id: 1, trigger: 1 },
    }).toArray(),
    request.taskPromptId
      ? ctx.taskPromptCollection.findOne({ _id: request.taskPromptId, projectId })
      : null,
  ]);
  return templates.filter(t => evaluateTrigger(t.trigger, request, taskPrompt)).map(t => t.id);
}

/** Commit the first match set (even []) before any report/queue side effects. */
async function getAttemptPlan(ctx: TriggerContext, { requestId, runId, projectId }: Attempt): Promise<string[]> {
  const filter = { _id: requestId, projectId, "run._id": runId, "run.status": "done" as const, deletedAt: { $exists: false } };
  const request = await ctx.requestCollection.findOne(filter, {
    projection: { projectId: 1, "scenario.criteria": 1, taskPromptId: 1, "run.reportTriggerTemplateIds": 1 },
  });
  const notFound = () => new ReportTriggerError(404, "Completed attempt not found in project");
  if (!request) throw notFound();
  if (request.run?.reportTriggerTemplateIds !== undefined) return request.run.reportTriggerTemplateIds;

  const matches = await matchTemplates(ctx, request);
  const saved = await ctx.requestCollection.updateOne(
    { ...filter, "run.reportTriggerTemplateIds": { $exists: false } },
    { $set: { "run.reportTriggerTemplateIds": matches } },
  );
  if (saved.matchedCount) return matches;

  // Another evaluator won, or the attempt was replaced during evaluation. Never
  // act on our speculative plan or read a replacement attempt's plan instead.
  const winner = await ctx.requestCollection.findOne(filter, { projection: { "run.reportTriggerTemplateIds": 1 } });
  if (winner?.run?.reportTriggerTemplateIds === undefined) throw notFound();
  return winner.run.reportTriggerTemplateIds;
}

/** One report document is also its outbox record. Azure Queue delivery itself is at-least-once. */
async function deliverReport(ctx: TriggerContext, attempt: Attempt, templateId: string) {
  const { projectId, requestId, runId } = attempt;
  const id = uuidv5(JSON.stringify([projectId, requestId, runId, templateId]), REPORT_NAMESPACE);
  const identity = { _id: id, projectId, requestId, runId, templateId };
  const report = await ctx.reportCollection.findOneAndUpdate(
    identity,
    { $setOnInsert: { status: "pending", createdAt: new Date() } },
    { upsert: true, returnDocument: "after", projection: { status: 1, enqueuedAt: 1 } },
  );
  if (!report) throw new Error("Report upsert returned no document");

  // Worker progress is also evidence of delivery if the sender lost its acknowledgement.
  if (!report.enqueuedAt && report.status === "pending") {
    const now = new Date();
    const claimId = uuidv4();
    const lease = await ctx.reportCollection.updateOne(
      {
        ...identity, status: "pending", enqueuedAt: { $exists: false },
        $or: [{ enqueueLease: { $exists: false } }, { "enqueueLease.expiresAt": { $lte: now } }],
      },
      { $set: { enqueueLease: { claimId, expiresAt: new Date(now.getTime() + SEND_LEASE_MS) } } },
    );
    if (!lease.matchedCount) throw new ReportTriggerError(503, "Report delivery in progress; retry trigger");

    // Keep an ambiguous send leased on failure. After expiry, reuse this ID;
    // never claim completion merely because the pending document already exists.
    const message = Buffer.from(JSON.stringify({ reportId: id })).toString("base64");
    await ctx.reportQueueClient.sendMessage(message, { abortSignal: AbortSignal.timeout(15_000) });
    const ack = await ctx.reportCollection.updateOne(
      { ...identity, "enqueueLease.claimId": claimId },
      { $set: { enqueuedAt: new Date() }, $unset: { enqueueLease: "" } },
    );
    if (!ack.matchedCount) throw new ReportTriggerError(503, "Report delivery claim changed; retry trigger");
  }
  return { id, requestId, templateId, status: report.status };
}

/** Replay an automatic attempt, or explicitly create fresh reports for a manual re-trigger. */
export async function triggerReports(ctx: TriggerContext, input: Attempt | { requestId: string }) {
  const { requestId } = input;
  const reports = [];
  if ("runId" in input) {
    const templateIds = await getAttemptPlan(ctx, input);
    for (const templateId of templateIds) reports.push(await deliverReport(ctx, input, templateId));
  } else {
    // A user-triggered run intentionally re-evaluates today's templates and creates new jobs.
    const request = await ctx.requestCollection.findOne({ _id: requestId, deletedAt: { $exists: false } });
    if (!request) throw new ReportTriggerError(404, `Run ${requestId} not found`);
    for (const templateId of await matchTemplates(ctx, request)) {
      const report: ReportDocument = {
        _id: uuidv4(), projectId: request.projectId, requestId, templateId, status: "pending", createdAt: new Date(),
      };
      await ctx.reportCollection.insertOne(report);
      await ctx.reportQueueClient.sendMessage(Buffer.from(JSON.stringify({ reportId: report._id })).toString("base64"));
      reports.push({ id: report._id, requestId, templateId, status: report.status });
    }
  }
  return { triggered: reports.length, reports };
}
