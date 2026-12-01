// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { v4 as uuidv4, v5 as uuidv5 } from "uuid";
import { evaluateTrigger, type ReportDocument, type ReportTemplateDocument } from "shared";
import type { RequestDocument, RouteContext } from "../route-context.js";
import { ProjectScopeError } from "../utils/project-scope.js";

type TriggerContext = Pick<RouteContext,
  "requestCollection" | "reportCollection" | "reportTemplateCollection" | "taskPromptCollection" | "reportQueueClient" | "experimentCollection"
>;
type Attempt = { requestId: string; runId: string; projectId: string };
type TemplatePin = Pick<ReportTemplateDocument, "id" | "currentVersionId" | "currentVersion" | "contentFingerprint">;
const REPORT_NAMESPACE = uuidv5("automatic-report.scope-mt.dev", uuidv5.DNS);
const SEND_LEASE_MS = 60_000;

/** Expected HTTP failures; other storage/queue errors propagate for scheduler retry. */
export class ReportTriggerError extends Error {
  constructor(readonly status: 404 | 409 | 503, message: string) {
    super(message);
  }
}

/** Register publication on the exact live request before a report can become visible.
 * If persistence fails ambiguously the ID remains a blocker; replay can finish it. */
async function withPublicationClaim<T>(
  ctx: TriggerContext, request: Pick<RequestDocument, "_id" | "projectId" | "experimentId">,
  runId: string, reportId: string, publish: () => Promise<T>,
): Promise<T> {
  const identity = { _id: request._id, projectId: request.projectId, "run._id": runId };
  const claim = await ctx.requestCollection.updateOne({ ...identity, deletedAt: { $exists: false } }, {
    $addToSet: { "run.reportPublicationIds": reportId }, $inc: { "run.reportPublicationVersion": 1 },
  });
  if (!claim.matchedCount) throw new ProjectScopeError("Request was deleted or its attempt changed before report publication", 409);
  const release = () => ctx.requestCollection.updateOne(identity, { $pull: { "run.reportPublicationIds": reportId } });
  if (request.experimentId && !await ctx.experimentCollection.findOne({
    _id: request.experimentId, projectId: request.projectId, lifecycle: { $exists: false }, deletedAt: { $exists: false },
  }, { projection: { _id: 1 } })) {
    await release();
    throw new ProjectScopeError("Experiment is not active for report publication", 409);
  }
  const result = await publish();
  await release();
  return result;
}

export async function publishRunReport(ctx: TriggerContext, request: RequestDocument, report: ReportDocument) {
  if (!request.run) throw new ProjectScopeError("Request has no exact run for report publication", 409);
  await withPublicationClaim(ctx, request, request.run._id, report._id, () => ctx.reportCollection.insertOne(report));
}

export async function createVersionedRunReport(input: {
  ctx: TriggerContext;
  run: RequestDocument;
  templateId: string;
  reportId: string;
}): Promise<ReportDocument | null> {
  const template = await input.ctx.reportTemplateCollection.findOne({
    projectId: input.run.projectId,
    id: input.templateId,
    subject: "run",
    enabled: true,
    deletedAt: { $exists: false },
  });
  if (!template || !input.run.run) return null;
  return versionedReport(input.ctx, {
    projectId: input.run.projectId, requestId: input.run._id, runId: input.run.run._id,
  }, template, input.reportId);
}

async function versionedReport(ctx: TriggerContext, attempt: Attempt, template: TemplatePin, reportId: string): Promise<ReportDocument> {
  const previous = await ctx.reportCollection.findOne(
    {
      ...attempt, templateId: template.id,
      templateVersionId: template.currentVersionId,
    },
    { sort: { reportVersion: -1, createdAt: -1 } },
  );
  const now = new Date();
  return {
    _id: reportId,
    ...attempt,
    templateId: template.id,
    templateVersionId: template.currentVersionId,
    templateVersion: template.currentVersion,
    templateContentFingerprint: template.contentFingerprint,
    reportVersion: (previous?.reportVersion ?? 0) + 1,
    ...(previous ? { supersedesReportId: previous._id } : {}),
    status: "pending",
    createdAt: now,
    updatedAt: now,
  };
}

/** Evaluate only active templates belonging to the parent request's project. */
async function matchTemplates(ctx: TriggerContext, request: RequestDocument): Promise<TemplatePin[]> {
  if (!request.projectId) throw new ReportTriggerError(404, "Request has no project");
  const projectId = request.projectId;
  const [templates, taskPrompt] = await Promise.all([
    ctx.reportTemplateCollection.find({ projectId, subject: "run", enabled: true, deletedAt: { $exists: false } }, {
      projection: { id: 1, trigger: 1, currentVersionId: 1, currentVersion: 1, contentFingerprint: 1 },
    }).toArray(),
    request.taskPromptId
      ? ctx.taskPromptCollection.findOne({ _id: request.taskPromptId, projectId })
      : null,
  ]);
  return templates.filter(t => request.run?.reportTemplateIds?.includes(t.id) || evaluateTrigger(t.trigger, request, taskPrompt))
    .map(({ id, currentVersionId, currentVersion, contentFingerprint }) => ({ id, currentVersionId, currentVersion, contentFingerprint }));
}

/** Commit the first match set (even []) before any report/queue side effects. */
async function getAttemptPlan(ctx: TriggerContext, { requestId, runId, projectId }: Attempt) {
  const filter = { _id: requestId, projectId, "run._id": runId, "run.status": "done" as const, deletedAt: { $exists: false } };
  const request = await ctx.requestCollection.findOne(filter, {
    projection: { projectId: 1, experimentId: 1, "scenario.criteria": 1, taskPromptId: 1, "run.reportTemplateIds": 1,
      "run.reportTriggerTemplateIds": 1, "run.reportTriggerTemplatePins": 1 },
  });
  const notFound = () => new ReportTriggerError(404, "Completed attempt not found in project");
  if (!request) {
    const current = await ctx.requestCollection.findOne({ _id: requestId, projectId }, { projection: { deletedAt: 1, "run._id": 1 } });
    if (current && (current.deletedAt || current.run?._id !== runId)) throw new ReportTriggerError(409, "Request was deleted or its exact run changed");
    throw notFound();
  }
  if (request.run?.reportTriggerTemplatePins !== undefined) return { request, templates: request.run.reportTriggerTemplatePins };

  // An older pending plan already decided its IDs. Upgrade only those identities;
  // never rerun trigger evaluation or acknowledge a missing historical match.
  const ids = request.run?.reportTriggerTemplateIds;
  const matches = ids === undefined ? await matchTemplates(ctx, request)
    : ids.length ? (await ctx.reportTemplateCollection.find({ projectId, id: { $in: ids }, subject: "run" }).toArray())
      .map(({ id, currentVersionId, currentVersion, contentFingerprint }) => ({ id, currentVersionId, currentVersion, contentFingerprint }))
    : [];
  if (ids !== undefined && matches.length !== ids.length) throw new ReportTriggerError(503, "Cannot recover every template in the original report plan");
  const saved = await ctx.requestCollection.updateOne(
    { ...filter, "run.reportTriggerTemplatePins": { $exists: false }, "run.reportTriggerTemplateIds": ids ?? { $exists: false } },
    { $set: { "run.reportTriggerTemplateIds": matches.map(t => t.id), "run.reportTriggerTemplatePins": matches } },
  );
  if (saved.matchedCount) return { request, templates: matches };

  // Another evaluator won, or the attempt was replaced during evaluation. Never
  // act on our speculative plan or read a replacement attempt's plan instead.
  const winner = await ctx.requestCollection.findOne(filter, { projection: { "run.reportTriggerTemplatePins": 1 } });
  if (winner?.run?.reportTriggerTemplatePins === undefined) throw notFound();
  return { request, templates: winner.run.reportTriggerTemplatePins };
}

/** One report document is also its outbox record. Azure Queue delivery itself is at-least-once. */
async function deliverReport(ctx: TriggerContext, attempt: Attempt, template: TemplatePin, request: RequestDocument) {
  const { projectId, requestId, runId } = attempt;
  const templateId = template.id;
  const id = uuidv5(JSON.stringify([projectId, requestId, runId, templateId]), REPORT_NAMESPACE);
  const identity = { _id: id, projectId, requestId, runId, templateId };
  const report = await withPublicationClaim(ctx, request, runId, id, async () =>
    await ctx.reportCollection.findOne(identity, { projection: { status: 1, enqueuedAt: 1, deletedAt: 1 } }) ?? await ctx.reportCollection.findOneAndUpdate(
    identity,
    { $setOnInsert: await versionedReport(ctx, attempt, template, id) },
    { upsert: true, returnDocument: "after", projection: { status: 1, enqueuedAt: 1, deletedAt: 1 } },
  ));
  if (!report) throw new Error("Report upsert returned no document");
  if (report.deletedAt) throw new ReportTriggerError(409, "Report was deleted before delivery");

  // Worker progress is also evidence of delivery if the sender lost its acknowledgement.
  if (!report.enqueuedAt && report.status === "pending") {
    const now = new Date();
    const claimId = uuidv4();
    const lease = await ctx.reportCollection.updateOne(
      {
        ...identity, deletedAt: { $exists: false }, status: "pending", enqueuedAt: { $exists: false },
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
      { ...identity, deletedAt: { $exists: false }, "enqueueLease.claimId": claimId },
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
    const { request, templates } = await getAttemptPlan(ctx, input);
    for (const template of templates) reports.push(await deliverReport(ctx, input, template, request));
  } else {
    // A user-triggered run intentionally re-evaluates today's templates and creates new jobs.
    const request = await ctx.requestCollection.findOne({ _id: requestId, deletedAt: { $exists: false } });
    if (!request?.run) throw new ReportTriggerError(404, `Run ${requestId} not found`);
    const attempt = { requestId, runId: request.run._id, projectId: request.projectId };
    for (const template of await matchTemplates(ctx, request)) {
      const report = await versionedReport(ctx, attempt, template, uuidv4());
      await publishRunReport(ctx, request, report);
      await ctx.reportQueueClient.sendMessage(Buffer.from(JSON.stringify({ reportId: report._id })).toString("base64"));
      reports.push({ id: report._id, requestId, templateId: template.id, status: report.status });
    }
  }
  return { triggered: reports.length, reports };
}
