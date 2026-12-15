// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Collection, Document } from "mongodb";
import {
  DependencyGraph,
  ExperimentStore,
  ExperimentReportTemplatesSchema,
  bsonSize,
  PROCESSING_LEASE_MS,
  FixedPayloadStore,
  fingerprintExperimentPayload,
  selectExecutionAssessment,
  type ExperimentBlocker,
  type ExperimentDocument,
  type ExperimentExecutionHistoryDocument,
  type ExperimentHandlerServiceDocument,
  type ExperimentQueueMessagePayload,
  type ExperimentRequestState,
  type ExperimentTemplateReportSummary,
  type HandlerRunStatus,
  type HandlerServiceDocument,
  type ReportDocument,
  type ReportTemplateDocument,
  type ReportTemplateVersionDocument,
  type RequestDocument,
  type ServiceHandlerDocument,
} from "shared";
import { ExperimentMembershipCoordinator } from "./experiment-membership.js";
import { armPublishedTaxonomyRuns, hasPinnedOutcome } from "./experiment-taxonomy-targets.js";
import { repairExperimentCreations, type ExperimentCreationIntents } from "./experiment-creation.js";

export interface ExperimentCoordinatorCollections {
  creationIntents: ExperimentCreationIntents;
  requests: Collection<RequestDocument>;
  experiments: Collection<ExperimentDocument>;
  executions: Collection<ExperimentExecutionHistoryDocument>;
  chunks: Collection;
  services: Collection<ServiceHandlerDocument>;
  reportTemplates?: Collection<ReportTemplateDocument>;
  reportTemplateVersions?: Collection<ReportTemplateVersionDocument>;
  reports?: Collection<ReportDocument>;
}

export interface ExperimentDispatchMessage
  extends ExperimentQueueMessagePayload {
  projectId: string;
  handlerId: string;
  handlerVersion: number;
  claimToken: string;
  executionVersion: number;
}

export interface ExperimentTemplateDispatchMessage {
  type: "experiment-report";
  projectId: string;
  experimentId: string;
  experimentExecutionId: string;
  templateId: string;
  templateVersionId: string;
  claimToken: string;
  executionVersion: number;
  reportId: string;
}

export type EnqueueExperiment = (
  service: ExperimentHandlerServiceDocument,
  message: ExperimentDispatchMessage | ExperimentTemplateDispatchMessage,
) => Promise<void>;

export type ExperimentReadiness =
  | "empty"
  | "waiting"
  | "blocked"
  | "ready"
  | "processing"
  | "done"
  | "failed";

export interface ReconcileExperimentResult {
  experiment: ExperimentDocument;
  readiness: ExperimentReadiness;
  rolled: boolean;
  dispatched: boolean;
}

/** Undefined ancestors mean the named producer or part of its registered DAG is absent. */
interface RequiredProducer {
  id: string;
  ancestors?: ReadonlySet<string>;
}

/** Resolve the declared run dependencies once per registry read, in stable vector order. */
function requiredProducers(
  consumers: readonly ExperimentHandlerServiceDocument[],
  registrations: readonly HandlerServiceDocument[],
): RequiredProducer[] {
  const ids = [...new Set(consumers.flatMap((handler) => handler.dependsOn))].sort();
  if (!ids.length) return [];
  const registeredIds = new Set(registrations.map((handler) => handler._id));
  const missing = new Set(
    registrations.flatMap((handler) => handler.dependsOn).filter((id) => !registeredIds.has(id)),
  );
  // Keep unresolved edges in the graph: an incomplete registration should
  // defer its consumers, not break a different handler's complete topology.
  const graph = new DependencyGraph([
    ...registrations.map((handler) => ({ id: handler._id, dependsOn: handler.dependsOn })),
    ...[...missing].map((id) => ({ id, dependsOn: [] })),
  ]);
  return ids.map((id) => {
    const ancestors = graph.getAncestors(id);
    return registeredIds.has(id) && [...ancestors].every((ancestor) => registeredIds.has(ancestor))
      ? { id, ancestors } : { id };
  });
}

function namedHandlerState(
  producer: RequiredProducer,
  status: Record<string, HandlerRunStatus> | undefined,
): "waiting" | "ready" | "failed" | "blocked" {
  if (!producer.ancestors) return "waiting";
  const direct = status?.[producer.id]?.status;
  if (direct === "failed") return "failed";
  for (const ancestorId of producer.ancestors) {
    if (status?.[ancestorId]?.status === "failed") return "blocked";
  }
  return direct === "done" ? "ready" : "waiting";
}

export function currentReadiness(
  experiment: ExperimentDocument,
): ExperimentReadiness {
  if (experiment.execution.requests.entryCount === 0) return "empty";
  if (experiment.execution.discardedAt) return "failed";
  if (experiment.execution.reportTemplateOverflow) return "blocked";
  if (
    experiment.execution.blocking.some(
      (blocker) => blocker.reason === "dependency-failed",
    )
  ) {
    return "failed";
  }

  if (
    experiment.execution.blocking.length > 0 &&
    experiment.execution.blocking.every(
      (blocker) => blocker.reason === "dependency-not-ready",
    )
  ) {
    return "waiting";
  }
  if (experiment.execution.blocking.length > 0) return "blocked";
  const statuses = Object.values(experiment.execution.handlerSummary);
  if (statuses.some((status) => status.status === "failed")) return "failed";
  if (
    statuses.some(
      (status) =>
        status.status === "queued" || status.status === "processing",
    )
  ) {
    return "processing";
  }
  if (
    statuses.length > 0 &&
    statuses.every((status) => status.status === "done")
  ) {
    return "done";
  }
  return statuses.length === 0 ? "ready" : "waiting";
}

function initialExperimentReportId(input: {
  experimentExecutionId: string;
  templateId: string;
  templateVersionId: string;
}): string {
  return `experiment-report-${createHash("sha256")
    .update(
      JSON.stringify([
        input.experimentExecutionId,
        input.templateId,
        input.templateVersionId,
      ]),
    )
    .digest("base64url")}`;
}

function sameProjection(
  left: readonly ExperimentRequestState[],
  right: readonly ExperimentRequestState[],
): boolean {
  return fingerprintExperimentPayload(left) === fingerprintExperimentPayload(right);
}

export class ExperimentCoordinator {
  private readonly store: ExperimentStore;
  private readonly payloads: FixedPayloadStore;
  private readonly membership: ExperimentMembershipCoordinator;

  constructor(
    private readonly collections: ExperimentCoordinatorCollections,
    private readonly enqueue?: EnqueueExperiment,
  ) {
    this.store = new ExperimentStore({
      experiments: collections.experiments,
      executions: collections.executions,
      chunks: collections.chunks,
    });
    this.payloads = new FixedPayloadStore(collections.chunks);
    this.membership = new ExperimentMembershipCoordinator(collections);
  }

  async reconcile(
    projectId: string,
    experimentId: string,
  ): Promise<ReconcileExperimentResult | null> {
    let rolled = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      let experiment = await this.store.get(projectId, experimentId);
      if (!experiment) return null;
      if (experiment.membershipCleanup) experiment = (await this.membership.repair(projectId, experimentId)).experiment;
      if (experiment.execution.rollover) {
        if (experiment.execution.rollover.reason === "membership") {
          experiment = (
            await this.membership.repair(projectId, experimentId)
          ).experiment;
        } else {
          const repaired = await this.store.repairRollover(
            projectId,
            experimentId,
          );
          if (!repaired) return null;
          experiment = repaired;
        }
        rolled = true;
      }
      if (experiment.execution.frozenAt) {
        // Only a journalled rollover belongs to this reconciler.
        return { experiment, readiness: currentReadiness(experiment), rolled, dispatched: false };
      }

      const requests = await this.readRequests(experiment);
      const requestDocs = await this.collections.requests
        .find({
          _id: { $in: requests.map((request) => request.requestId) },
          projectId,
          deletedAt: { $exists: false },
        } as Document)
        .toArray();
      const byId = new Map(requestDocs.map((request) => [request._id, request]));
      const runVectorChanged = requests.some((request) => {
        const current = byId.get(request.requestId);
        // A missing/independently deleted member is a blocker, not a new
        // attempt. Only an explicitly retried existing run changes the vector.
        return current?.run !== undefined && current.run._id !== request.runId;
      });
      const registrations = await this.collections.services.find({
        type: { $in: ["post-process-handler", "experiment-handler"] },
      }).toArray();
      const consumers = registrations.filter((doc) => doc.type === "experiment-handler");
      const producerRegistrations = registrations.filter((doc) => doc.type === "post-process-handler");
      const producers = requiredProducers(consumers, producerRegistrations);
      const atifHandler = producerRegistrations.find((doc) => doc._id === "pp-atif");
      const taxonomyRevisionId = experiment.execution.taxonomy?.taxonomyRevisionId;

      if (runVectorChanged) {
        const nextRequests = requests.map((request) => {
          const current = byId.get(request.requestId);
          if (!current?.run || current.run._id === request.runId) return request;
          return this.projectRequest(
            request.requestId,
            current.run._id,
            current,
            producers,
            taxonomyRevisionId,
          );
        });
        const next = await this.store.rollover({
          projectId,
          experimentId,
          expectedExperimentExecutionId:
            experiment.execution.experimentExecutionId,
          expectedExecutionVersion: experiment.execution.version,
          nextExperimentExecutionId: randomUUID(),
          requests: nextRequests,
          reason: "rollover",
        });
        if (!next) continue;
        rolled = true;
        continue;
      }

      await armPublishedTaxonomyRuns(this.collections.requests, experiment, requests, byId);
      const currentPin = experiment.execution.taxonomy;
      const executionId = experiment.execution.experimentExecutionId;
      const projected = requests.map((request) => {
        const state = this.projectRequest(
          request.requestId,
          request.runId,
          byId.get(request.requestId),
          producers,
          taxonomyRevisionId,
        );
        const taxonomyOutcome = currentPin && selectExecutionAssessment(byId.get(request.requestId)?.run,
          currentPin, experimentId, executionId, request.taxonomyOutcome, atifHandler);
        return taxonomyOutcome ? { ...state, taxonomyOutcome } : state;
      });
      const blockers = projected
        .flatMap((request) => request.blockers)
        .slice(0, 32);
      if (projected.length && !consumers.length && !blockers.length) {
        // Execution-level registration wait; no imaginary per-run producer.
        blockers.push({
          handlerId: "experiment-handler", reason: "dependency-not-ready",
          error: "No experiment handlers registered",
        });
      }
      if (!sameProjection(requests, projected)) {
        const projectionFingerprint = fingerprintExperimentPayload(projected);
        const updated = await this.store.casUpdateRequestStates({
          projectId,
          experimentId,
          experimentExecutionId:
            experiment.execution.experimentExecutionId,
          expectedExecutionVersion: experiment.execution.version,
          updateId: `projection:${projectionFingerprint}`,
          requests: projected,
        });
        if (updated.status === "stale" || updated.status === "contention") {
          continue;
        }
        if (updated.status === "invariant") {
          throw new Error(
            `Experiment ${experimentId} projection invariant failed: ${updated.message}`,
          );
        }
        if (updated.status === "partial-failure") {
          throw new Error(
            `Experiment ${experimentId} projection update ${updated.updateId} is incomplete: ${updated.message}`,
          );
        }
        experiment = updated.experiment;
      }
      if (
        fingerprintExperimentPayload(experiment.execution.blocking) !==
        fingerprintExperimentPayload(blockers)
      ) {
        const updated = await this.collections.experiments.findOneAndUpdate(
          {
            _id: experimentId,
            projectId,
            "execution.experimentExecutionId":
              experiment.execution.experimentExecutionId,
            "execution.version": experiment.execution.version,
          } as Document,
          {
            $set: {
              "execution.blocking": blockers,
              "execution.updatedAt": new Date(),
              updatedAt: new Date(),
            },
            $inc: { "execution.version": 1, stateVersion: 1 },
          } as Document,
          { returnDocument: "after" },
        );
        if (!updated) continue;
        experiment = updated;
      }

      const handlerDispatch = await this.dispatchReadyHandlers(
        experiment,
        projected,
        consumers,
      );
      let latest =
        (await this.store.get(projectId, experimentId)) ?? experiment;
      const templateDispatch = await this.dispatchReadyReportTemplates(
        latest,
        projected,
        byId,
        consumers,
      );
      latest = (await this.store.get(projectId, experimentId)) ?? latest;
      return {
        experiment: latest,
        readiness: currentReadiness(latest),
        rolled,
        dispatched: handlerDispatch || templateDispatch,
      };
    }
    throw new Error(
      `Experiment ${experimentId} invariant failure after bounded same-identity contention`,
    );
  }

  async recoverInterruptedCreations(limit = 30): Promise<number> {
    return repairExperimentCreations(this.collections, this.store, limit);
  }

  async recoverInterruptedMemberships(limit = 30): Promise<number> {
    const candidates = await this.collections.experiments
      .find({
        finalizedAt: { $exists: true },
        "execution.rollover.reason": "membership",
      } as Document)
      .sort({ _id: 1 })
      .limit(limit)
      .project({ _id: 1, projectId: 1 })
      .toArray();
    let recovered = 0;
    for (const candidate of candidates) {
      await this.membership.repair(candidate.projectId, candidate._id);
      recovered += 1;
    }
    return recovered;
  }

  private async readRequests(
    experiment: ExperimentDocument,
  ): Promise<ExperimentRequestState[]> {
    return this.payloads.readRequests(
      {
        projectId: experiment.projectId,
        experimentId: experiment.experimentId,
        ownerId: experiment.execution.experimentExecutionId,
        generation: experiment.execution.attemptNumber,
      },
      experiment.execution.requests,
    );
  }

  private projectRequest(
    requestId: string,
    runId: string,
    request: RequestDocument | undefined,
    producers: readonly RequiredProducer[],
    taxonomyRevisionId?: string,
  ): ExperimentRequestState {
    if (!request?.run) {
      return {
        requestId,
        runId,
        dependencies: [],
        blockers: [
          {
            requestId,
            runId,
            handlerId: "request",
            reason: "request-missing",
          },
        ],
      };
    }
    const status = request.run.handlerStatus;
    const dependencies = producers.map((producer) => {
      const source = status?.[producer.id];
      const observed = namedHandlerState(producer, status);
      const state = producer.id === "pp-taxonomy" && observed === "ready" &&
        (!taxonomyRevisionId || !hasPinnedOutcome(request.run!, taxonomyRevisionId)) ? "waiting" : observed;
      return {
        handlerId: producer.id,
        state,
        ...(source?.version !== undefined ? { version: source.version } : {}),
        ...(source?.updatedAt ? { updatedAt: source.updatedAt } : {}),
        ...(source?.error ? { error: source.error } : {}),
      };
    });
    const blockers: ExperimentBlocker[] = dependencies.flatMap((dependency) => {
      if (dependency.state === "ready") return [];
      const reason =
        dependency.state === "failed"
          ? ("dependency-failed" as const)
          : dependency.state === "blocked"
            ? ("dependency-blocked" as const)
            : ("dependency-not-ready" as const);
      return [
        {
          requestId,
          runId,
          handlerId: dependency.handlerId,
          reason,
          ...(dependency.error ? { error: dependency.error } : {}),
        },
      ];
    });
    return { requestId, runId, dependencies, blockers };
  }

  private async dispatchReadyHandlers(
    experiment: ExperimentDocument,
    requests: readonly ExperimentRequestState[],
    services: readonly ExperimentHandlerServiceDocument[],
  ): Promise<boolean> {
    if (!this.enqueue || requests.length === 0 ||
        requests.some((entry) => entry.blockers.some((blocker) => blocker.reason === "request-missing"))) {
      return false;
    }
    let dispatched = false;
    for (const service of services) {
      const existing = experiment.execution.handlerSummary[service._id];
      const allReady = requests.every((request) =>
        service.dependsOn.every(
          (handlerId) =>
            request.dependencies.find(
              (dependency) => dependency.handlerId === handlerId,
            )?.state === "ready",
        ),
      );
      const retryDroppedNotice =
        existing?.status === "queued" &&
        Date.now() - existing.updatedAt.getTime() >= 30_000;
      const now = new Date();
      const deadline = existing?.leaseExpiresAt?.getTime() ??
        (existing && service._id === "pp-readout" ? existing.updatedAt.getTime() + PROCESSING_LEASE_MS : Infinity);
      const expired = existing?.status === "processing" && deadline <= now.getTime();
      if (!allReady || (existing && !retryDroppedNotice && !expired)) continue;

      const claimToken = expired ? randomUUID() : existing?.claimToken ?? randomUUID();
      let current = experiment;
      if (expired) {
        const recovered = await this.store.requeueExpiredHandler({
          projectId: experiment.projectId, experimentId: experiment.experimentId,
          experimentExecutionId: experiment.execution.experimentExecutionId,
          expectedExecutionVersion: experiment.execution.version,
          handlerId: service._id, handlerVersion: existing.version,
          claimToken: existing.claimToken, nextClaimToken: claimToken, now,
        });
        if (!recovered) continue;
        current = recovered;
      } else if (!existing) {
        const path = `execution.handlerSummary.${service._id}`;
        const queued = await this.collections.experiments.findOneAndUpdate(
          {
            _id: experiment.experimentId,
            projectId: experiment.projectId,
            "execution.experimentExecutionId":
              experiment.execution.experimentExecutionId,
            "execution.version": experiment.execution.version,
            "execution.frozenAt": { $exists: false },
            "execution.rollover": { $exists: false },
            [`${path}.status`]: { $exists: false },
          } as Document,
          {
            $set: {
              [path]: {
                status: "queued",
                version: service.version,
                claimToken,
                updatedAt: now,
              },
              "execution.updatedAt": now,
              updatedAt: now,
            },
            $inc: { "execution.version": 1, stateVersion: 1 },
          } as Document,
          { returnDocument: "after" },
        );
        if (!queued) continue;
        current = queued;
      }
      await this.enqueue(service, {
        type: service.selector,
        projectId: current.projectId,
        experimentId: current.experimentId,
        experimentExecutionId:
          current.execution.experimentExecutionId,
        handlerId: service._id,
        handlerVersion: existing?.version ?? service.version,
        claimToken,
        executionVersion: current.execution.version,
      });
      dispatched = true;
    }
    return dispatched;
  }

  private async dispatchReadyReportTemplates(
    experiment: ExperimentDocument,
    requests: readonly ExperimentRequestState[],
    requestById: ReadonlyMap<string, RequestDocument>,
    services: readonly ExperimentHandlerServiceDocument[],
  ): Promise<boolean> {
    if (
      !this.enqueue ||
      !this.collections.reportTemplates ||
      !this.collections.reportTemplateVersions ||
      !this.collections.reports ||
      experiment.execution.handlerSummary["pp-readout"]?.status !== "done" ||
      !experiment.execution.report
    ) {
      return false;
    }
    const readoutService = services.find((service) => service._id === "pp-readout");
    if (!readoutService) return false;

    const selectedIds = experiment.revision.reportTemplateIds;
    const activeAutomatic = await this.collections.reportTemplates
      .find({
        projectId: experiment.projectId,
        subject: "experiment",
        enabled: true,
        deletedAt: { $exists: false },
        "trigger.type": { $in: ["always", "run-report-templates"] },
      } as Document)
      .toArray();
    const selected = selectedIds.length > 0
      ? await this.collections.reportTemplates
        .find({
          projectId: experiment.projectId,
          id: { $in: selectedIds },
        } as Document)
        .toArray()
      : [];
    const candidates = new Map(
      [...activeAutomatic, ...selected].map((template) => [template.id, template]),
    );
    const summaries = { ...experiment.execution.reportTemplates };
    const candidateCount = new Set([...Object.keys(summaries), ...selectedIds, ...candidates.keys()]).size;
    const overflow = candidateCount > 64 ? candidateCount : undefined;
    // Do not silently run an arbitrary first 64. Existing slots keep making
    // progress; no new slot or report is admitted until the catalog fits.
    const admitted = (id: string) => !overflow || Object.hasOwn(summaries, id);
    const pendingReports: ReportDocument[] = [];
    const newlyQueued = new Set<string>();
    const now = new Date();

    for (const templateId of selectedIds) {
      if (candidates.has(templateId) || !admitted(templateId) || summaries[templateId]?.report) continue;
      summaries[templateId] = {
        templateId,
        source: "selected",
        status: "unavailable",
        matchingRunCount: 0,
        blockerCount: 1,
        blockers: [{ reason: "template-unavailable" }],
        updatedAt: now,
      };
    }

    const linkedIds = new Set([...candidates.values()].flatMap(template =>
      admitted(template.id) && template.trigger?.type === "run-report-templates" &&
      (!summaries[template.id] || ["waiting", "failed"].includes(summaries[template.id].status))
        ? template.trigger.reportTemplateIds : []));
    const memberIds = requests.filter(r => requestById.get(r.requestId)?.run?.reportTemplateIds?.some(id => linkedIds.has(id)))
      .map(r => r.requestId);
    const latest = new Map<string, ReportDocument>();
    // Only read metadata. Native sorting by two fields would require another
    // Cosmos composite index; compare version, creation time, then ID locally.
    if (memberIds.length) {
      const reports = this.collections.reports.find({
        projectId: experiment.projectId, requestId: { $in: memberIds }, templateId: { $in: [...linkedIds] },
      }, { projection: { requestId: 1, runId: 1, templateId: 1, status: 1, reportVersion: 1, createdAt: 1, error: 1 } });
      for await (const report of reports) {
        const key = JSON.stringify([report.requestId, report.runId, report.templateId]);
        const prior = latest.get(key);
        if (!prior || ((report.reportVersion ?? 0) - (prior.reportVersion ?? 0) ||
            report.createdAt.getTime() - prior.createdAt.getTime() || report._id.localeCompare(prior._id)) > 0) {
          latest.set(key, report);
        }
      }
    }
    for (const template of [...candidates.values()].sort((left, right) =>
      left.id.localeCompare(right.id)
    )) {
      if (!admitted(template.id)) continue;
      const source = template.trigger?.type === "always"
        ? "always"
        : template.trigger?.type === "run-report-templates"
          ? "linked"
          : "selected";
      const existing = summaries[template.id];
      if (
        existing &&
        existing.status !== "waiting" &&
        !(existing.status === "failed" && existing.blockers.length > 0)
      ) {
        continue;
      }
      const selectable =
        template.subject === "experiment" &&
        template.enabled &&
        !template.deletedAt &&
        (source !== "selected" || !template.trigger);
      if (!selectable) {
        summaries[template.id] = {
          templateId: template.id,
          templateVersionId: template.currentVersionId,
          templateVersion: template.currentVersion,
          templateContentFingerprint: template.contentFingerprint,
          source,
          status: "unavailable",
          matchingRunCount: 0,
          blockerCount: 1,
          blockers: [{ reason: "template-unavailable" }],
          updatedAt: now,
        };
        continue;
      }

      const blockers: ExperimentTemplateReportSummary["blockers"] = [];
      const reasons = new Set<ExperimentTemplateReportSummary["blockers"][number]["reason"]>();
      let blockerCount = 0;
      let sampleBytes = 0;
      const block = (blocker: ExperimentTemplateReportSummary["blockers"][number]) => {
        blockerCount++;
        reasons.add(blocker.reason);
        // Keep a stable prefix and a byte budget even for multi-byte IDs.
        if (blockers.length < 16 && sampleBytes < 8192) {
          sampleBytes += bsonSize(blocker) + 8;
          if (sampleBytes <= 8192) blockers.push(blocker);
        }
      };
      let matchingRunCount = 0;
      if (template.trigger?.type === "run-report-templates") {
        for (const runTemplateId of [...template.trigger.reportTemplateIds].sort()) {
          const matching = requests.filter((request) =>
            requestById
              .get(request.requestId)
              ?.run?.reportTemplateIds?.includes(runTemplateId)
          );
          if (matching.length === 0) {
            block({
              runTemplateId,
              reason: "run-template-unused",
            });
            continue;
          }
          matchingRunCount += matching.length;
          for (const request of matching) {
            const report = latest.get(JSON.stringify([request.requestId, request.runId, runTemplateId]));
            if (!report || report.status === "pending" || report.status === "generating") {
              block({
                requestId: request.requestId,
                runId: request.runId,
                runTemplateId,
                reason: "run-report-pending",
              });
            } else if (report.status === "failed") {
              block({
                requestId: request.requestId,
                runId: request.runId,
                runTemplateId,
                reason: "run-report-failed",
                ...(report.error ? { error: report.error.slice(0, 256) } : {}),
              });
            }
          }
        }
      }
      if (blockerCount) {
        summaries[template.id] = {
          templateId: template.id,
          templateVersionId: template.currentVersionId,
          templateVersion: template.currentVersion,
          templateContentFingerprint: template.contentFingerprint,
          source,
          status: reasons.has("run-template-unused")
            ? "not-applicable"
            : reasons.has("run-report-failed")
              ? "failed"
              : "waiting",
          matchingRunCount,
          blockerCount,
          blockers,
          updatedAt: now,
        };
        continue;
      }

      const reportId = initialExperimentReportId({
        experimentExecutionId:
          experiment.execution.experimentExecutionId,
        templateId: template.id,
        templateVersionId: template.currentVersionId,
      });
      const claimToken = randomUUID();
      const report: ReportDocument = {
        _id: reportId,
        projectId: experiment.projectId,
        experimentId: experiment.experimentId,
        experimentExecutionId:
          experiment.execution.experimentExecutionId,
        templateId: template.id,
        templateVersionId: template.currentVersionId,
        templateVersion: template.currentVersion,
        templateContentFingerprint: template.contentFingerprint,
        reportVersion: 1,
        status: "pending",
        createdAt: now,
        updatedAt: now,
      };
      pendingReports.push(report);
      summaries[template.id] = {
        templateId: template.id,
        templateVersionId: template.currentVersionId,
        templateVersion: template.currentVersion,
        templateContentFingerprint: template.contentFingerprint,
        source,
        status: "queued",
        claimToken,
        matchingRunCount,
        blockerCount: 0,
        blockers: [],
        report: {
          reportId,
          url: `/api/v1/reports/${reportId}`,
          updatedAt: now,
        },
        updatedAt: now,
      };
      newlyQueued.add(template.id);
    }

    ExperimentReportTemplatesSchema.parse(summaries);
    for (const [id, summary] of Object.entries(summaries)) {
      const previous = experiment.execution.reportTemplates[id];
      if (previous && isDeepStrictEqual({ ...summary, updatedAt: previous.updatedAt }, previous)) {
        summaries[id] = previous;
      }
    }
    for (const report of pendingReports) {
      try {
        await this.collections.reports.insertOne(report);
      } catch (error) {
        if (!(typeof error === "object" && error !== null && "code" in error && error.code === 11000)) throw error;
      }
    }
    if (
      overflow !== experiment.execution.reportTemplateOverflow || !isDeepStrictEqual(summaries, experiment.execution.reportTemplates)
    ) {
      const updated = await this.store.updateReportTemplateSummaries({
        projectId: experiment.projectId,
        experimentId: experiment.experimentId,
        experimentExecutionId:
          experiment.execution.experimentExecutionId,
        expectedExecutionVersion: experiment.execution.version,
        summaries,
        previousSummaries: experiment.execution.reportTemplates,
        overflow: overflow ?? null,
        now,
      });
      if (!updated) {
        const current = await this.store.getIncludingDeleted(
          experiment.projectId,
          experiment.experimentId,
        );
        if (
          current?.lifecycle?.phase === "deleting" ||
          current?.lifecycle?.phase === "deleted" ||
          current?.lifecycle?.phase === "restoring"
        ) {
          await this.collections.reports.updateMany(
            {
              _id: {
                $in: [...newlyQueued].flatMap((templateId) => {
                  const reportId = summaries[templateId]?.report?.reportId;
                  return reportId ? [reportId] : [];
                }),
              },
              projectId: experiment.projectId,
              experimentId: experiment.experimentId,
              experimentExecutionId:
                experiment.execution.experimentExecutionId,
              status: "pending",
              deletedAt: { $exists: false },
            } as Document,
            {
              $set: {
                deletedAt: new Date(),
              },
            } as Document,
          );
        }
        return false;
      }
      experiment = updated;
    }

    let dispatched = false;
    for (let summary of Object.values(experiment.execution.reportTemplates)) {
      const expiry = summary.leaseExpiresAt?.getTime() ?? summary.updatedAt.getTime() + PROCESSING_LEASE_MS;
      if (summary.status === "processing" && expiry <= now.getTime() &&
          summary.claimToken && summary.templateVersionId && summary.report) {
        const recovered = await this.store.requeueExpiredReportTemplate({
          projectId: experiment.projectId, experimentId: experiment.experimentId,
          experimentExecutionId: experiment.execution.experimentExecutionId,
          expectedExecutionVersion: experiment.execution.version, templateId: summary.templateId,
          templateVersionId: summary.templateVersionId, reportId: summary.report.reportId,
          claimToken: summary.claimToken, nextClaimToken: randomUUID(), leaseExpiresAt: summary.leaseExpiresAt, now,
        });
        if (!recovered) continue;
        experiment = recovered;
        summary = recovered.execution.reportTemplates[summary.templateId];
        newlyQueued.add(summary.templateId);
      }
      if (
        summary.status !== "queued" ||
        !summary.claimToken ||
        !summary.templateVersionId ||
        !summary.report
      ) {
        continue;
      }
      if (
        !newlyQueued.has(summary.templateId) &&
        Date.now() - summary.updatedAt.getTime() < 30_000
      ) {
        continue;
      }
      await this.enqueue(readoutService, {
        type: "experiment-report",
        projectId: experiment.projectId,
        experimentId: experiment.experimentId,
        experimentExecutionId:
          experiment.execution.experimentExecutionId,
        templateId: summary.templateId,
        templateVersionId: summary.templateVersionId,
        claimToken: summary.claimToken,
        executionVersion: experiment.execution.version,
        reportId: summary.report.reportId,
      });
      dispatched = true;
    }
    return dispatched;
  }
}
