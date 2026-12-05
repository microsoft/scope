// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { v4 as uuidv4, v5 as uuidv5 } from "uuid";
import { evaluateTrigger, type ReportDocument, type ReportTemplateDocument } from "shared";
import type { RequestDocument, RouteContext } from "../route-context.js";
import { ProjectScopeError } from "../utils/project-scope.js";
import { authorizeMemberMutation } from "../member-mutation.js";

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
  const claim = await ctx.requestCollection.updateOne({ ...identity, experimentId: request.experimentId ?? { $exists: false }, deletedAt: { $exists: false } }, {
    $addToSet: { "run.reportPublicationIds": reportId }, $inc: { "run.reportPublicationVersion": 1 },
  });
  if (!claim.matchedCount) throw new ProjectScopeError("Request was deleted or its attempt changed before report publication", 409);
  const release = () => ctx.requestCollection.updateOne(identity, { $pull: { "run.reportPublicationIds": reportId } });
  if (!await authorizeMemberMutation(ctx, request)) {
    await release();
    throw new ProjectScopeError("Experiment is not active for report publication", 409);
  }
  const result = await publish();
  await release();
  return result;
}

export async function publishRunReport(ctx: TriggerContext, request: RequestDocument, report: ReportDocument) {
  if (!request.run || report.runId !== request.run._id) throw new ProjectScopeError("Request has no exact run for report publication", 409);
  // Persist the generated ID before authorization or send. Unlike an automatic
  // plan, a manual caller won't know which random ID to replay after a crash.
  const pending = { ...report, manualApprovalPending: true, manualDeliveryAfter: new Date(Date.now() + SEND_LEASE_MS) };
  await ctx.reportCollection.insertOne(pending);
  await finishManualDelivery(ctx, pending);
}

type DeliveryContext = Pick<TriggerContext, "requestCollection" | "reportCollection" | "experimentCollection" | "reportQueueClient">;

async function finishManualDelivery(ctx: DeliveryContext, report: ReportDocument): Promise<void> {
  const { _id, projectId, requestId, runId } = report;
  if (!requestId || !runId) throw new Error(`Manual outbox row ${_id} has no exact attempt`);
  const identity = { _id, projectId, requestId, runId };
  if (report.deletedAt && report.manualApprovalPending) {
    await ctx.reportCollection.deleteOne({ ...identity, manualApprovalPending: true, deletedAt: { $exists: true } });
    return;
  }
  if (report.deletedAt || report.status !== "pending" || report.enqueuedAt) {
    // A worker claim proves the message arrived, even when its queue ack was lost.
    await ctx.reportCollection.updateOne(identity, { $unset: { manualDeliveryAfter: "", manualApprovalPending: "" } });
    return;
  }
  if (report.manualApprovalPending) {
    const request = await ctx.requestCollection.findOne({
      _id: requestId, projectId, "run._id": runId, deletedAt: { $exists: false },
    }, { projection: { projectId: 1, experimentId: 1 } });
    // The pending report already fences new preflights. Invalidate those
    // that observed the request or root before the insert, or lose to delete.
    const requestClaim = request && await ctx.requestCollection.updateOne({
      _id: requestId, projectId, "run._id": runId, experimentId: request.experimentId ?? { $exists: false },
      deletedAt: { $exists: false },
    }, { $inc: { "run.reportPublicationVersion": 1 } });
    const authorized = request && requestClaim?.matchedCount && await authorizeMemberMutation(ctx, request);
    const gate = { ...identity, manualApprovalPending: true, status: "pending" as const, deletedAt: { $exists: false } };
    if (!authorized) {
      // Discard ONLY the unpublished reservation. If another replay already
      // admitted it, the predicate cannot delete that durable report.
      await ctx.reportCollection.deleteOne(gate);
      throw new ProjectScopeError("Exact request or Experiment changed before report admission", 409);
    }
    if (!(await ctx.reportCollection.updateOne(gate, { $unset: { manualApprovalPending: "" } })).matchedCount) {
      throw new ReportTriggerError(503, "Manual report admission changed; retry delivery");
    }
  }
  await enqueueReport(ctx, identity, true);
}

/** Re-drive only durable manual intents. Delay each selected row before I/O
 * so a transiently failing report can't starve later ones in a bounded poll. */
export async function repairManualReports(ctx: DeliveryContext, limit: number): Promise<void> {
  const now = new Date();
  const due = await ctx.reportCollection.find({ manualDeliveryAfter: { $lte: now } }, {
    projection: { projectId: 1, requestId: 1, runId: 1, status: 1, enqueuedAt: 1, deletedAt: 1, manualApprovalPending: 1 },
    sort: { manualDeliveryAfter: 1 }, limit,
  }).toArray();
  for (const report of due) {
    if (!(await ctx.reportCollection.updateOne({ _id: report._id, projectId: report.projectId, manualDeliveryAfter: { $lte: now } },
      { $set: { manualDeliveryAfter: new Date(now.getTime() + SEND_LEASE_MS) } })).matchedCount) continue;
    try { await finishManualDelivery(ctx, report); }
    catch (error) { console.error(`[report-outbox] ${report.projectId}/${report._id}:`, error); }
  }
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
      manualApprovalPending: { $exists: false },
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
    await enqueueReport(ctx, identity, false);
  }
  return { id, requestId, templateId, status: report.status };
}

/** The same report ID and worker lease make ambiguous sends safely replayable. */
async function enqueueReport(ctx: Pick<DeliveryContext, "reportCollection" | "reportQueueClient">,
  identity: Attempt & { _id: string }, manual: boolean) {
    const now = new Date();
    const claimId = uuidv4();
    const lease = await ctx.reportCollection.updateOne(
      {
        ...identity, deletedAt: { $exists: false }, status: "pending", enqueuedAt: { $exists: false },
        ...(manual && { manualApprovalPending: { $exists: false } }),
        $or: [{ enqueueLease: { $exists: false } }, { "enqueueLease.expiresAt": { $lte: now } }],
      },
      { $set: { enqueueLease: { claimId, expiresAt: new Date(now.getTime() + SEND_LEASE_MS) } } },
    );
    if (!lease.matchedCount) throw new ReportTriggerError(503, "Report delivery in progress; retry trigger");

    // Keep an ambiguous send leased on failure. After expiry, reuse this ID;
    // never claim completion merely because the pending document already exists.
    const message = Buffer.from(JSON.stringify({ reportId: identity._id })).toString("base64");
    await ctx.reportQueueClient.sendMessage(message, { abortSignal: AbortSignal.timeout(15_000) });
    const ack = await ctx.reportCollection.updateOne(
      { ...identity, deletedAt: { $exists: false }, "enqueueLease.claimId": claimId },
      { $set: { enqueuedAt: new Date() }, $unset: { enqueueLease: "", ...(manual && { manualDeliveryAfter: "" }) } },
    );
    if (!ack.matchedCount) throw new ReportTriggerError(503, "Report delivery claim changed; retry trigger");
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
      reports.push({ id: report._id, requestId, templateId: template.id, status: report.status });
    }
  }
  return { triggered: reports.length, reports };
}
