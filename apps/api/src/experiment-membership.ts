// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Collection, Document } from "mongodb";
import { randomUUID } from "node:crypto";
import {
  ExperimentStore,
  FixedPayloadStore,
  fingerprintExperimentPayload,
  fingerprintExperimentRequestVector,
  experimentSelections,
  type ExperimentBaseline,
  type ReplaceExperimentMembershipInput,
  type ExperimentDocument,
  type ExperimentExecutionHistoryDocument,
  type ExperimentMetadata,
  type ExperimentRequestState,
  type RequestDocument,
} from "shared";
import { publishExistingCreation, type ExperimentCreationIntents } from "./experiment-creation.js";
import { armPublishedTaxonomyRuns } from "./experiment-taxonomy-targets.js";
import { resolveMemberBaseline, matchesBaseline } from "./experiment-selections.js";
import { MAX_EXPERIMENT_MEMBERS, expandedMemberCount, prepareExperimentRequests, type CompositionEntry } from "./routes/experiment-composition.js";
import type { RouteContext } from "./route-context.js";
import { CLAIM_BATCH_SIZE, ExperimentMembershipError, claimBatch, memberProjection, releaseClaim } from "./experiment-request-claims.js";
export { ExperimentMembershipError } from "./experiment-request-claims.js";

export interface ExperimentMembershipCollections {
  requests: Collection<RequestDocument>;
  experiments: Collection<ExperimentDocument>;
  executions: Collection<ExperimentExecutionHistoryDocument>;
  chunks: Collection;
}

export interface ReplaceMembershipResult {
  experiment: ExperimentDocument;
  attachedRequestIds: string[];
  detachedRequestIds: string[];
}

interface GuardedEdit {
  projectId: string;
  experimentId: string;
  expectedExperimentRevisionId: string;
}

type SelectionEdit = NonNullable<ReplaceExperimentMembershipInput["selectionEdit"]>;
type SelectionIntent =
  | Extract<SelectionEdit, { type: "taxonomy" }>
  | { type: "baseline"; profileVersionId: string };

/** Private native request plans share the existing chunk collection, not the scheduler's requests queue. */
interface NativeRequestPlan {
  _id: string;
  projectId: string;
  experimentId: string;
  ownerId: string;
  kind: "native-request";
  request: RequestDocument;
}

function assertMemberLimit(count: number) {
  if (count > MAX_EXPERIMENT_MEMBERS) {
    throw new ExperimentMembershipError(`Composition exceeds ${MAX_EXPERIMENT_MEMBERS} expanded requests.`, 400, "experiment-member-limit");
  }
}

function uniqueCanonicalRequestIds(requestIds: readonly string[]): string[] {
  const canonical = [...requestIds].sort();
  const duplicate = canonical.find(
    (requestId, index) => canonical[index - 1] === requestId,
  );
  if (duplicate) {
    throw new ExperimentMembershipError(
      `Request ${duplicate} was selected more than once`,
      400,
      "duplicate-request-id",
      [{ requestId: duplicate }],
    );
  }
  return canonical;
}

export class ExperimentMembershipCoordinator {
  private readonly store: ExperimentStore;
  private readonly payloads: FixedPayloadStore;

  constructor(private readonly collections: ExperimentMembershipCollections) {
    this.store = new ExperimentStore({
      experiments: collections.experiments,
      executions: collections.executions,
      chunks: collections.chunks,
    });
    this.payloads = new FixedPayloadStore(collections.chunks);
  }

  async createFromExisting(input: {
    intents: ExperimentCreationIntents;
    projectId: string;
    experimentId: string;
    experimentRevisionId: string;
    experimentExecutionId: string;
    metadata: ExperimentMetadata;
    requestIds: readonly string[];
    reportTemplateIds?: readonly string[];
    taxonomy?: import("shared").ExperimentTaxonomySelection;
    baseline?: string;
    now?: Date;
  }): Promise<ReplaceMembershipResult> {
    const requestIds = uniqueCanonicalRequestIds(input.requestIds);
    const reportTemplateIds = [...new Set(input.reportTemplateIds ?? [])].sort();
    const documents = await this.loadRequestDocuments(
      input.projectId,
      requestIds,
    );
    const now = input.now ?? new Date();
    const baseline = input.baseline === undefined ? undefined : await resolveMemberBaseline(input.baseline, documents.values());
    const requests = requestIds.map((requestId) => {
      const document = documents.get(requestId)!;
      return {
        requestId,
        runId: document.run!._id,
        dependencies: [],
        blockers: [],
      } satisfies ExperimentRequestState;
    });
    const published = await publishExistingCreation({
      ...input, store: this.store, requests: this.collections.requests,
      experiments: this.collections.experiments, members: requests, documents,
      plan: {
        metadata: input.metadata, experimentExecutionId: input.experimentExecutionId,
        revision: {
          experimentRevisionId: input.experimentRevisionId, revisionNumber: 1, memberCount: requests.length,
          membershipFingerprint: fingerprintExperimentRequestVector(requests),
          reportTemplateIds,
          definitionFingerprint: fingerprintExperimentPayload({ metadata: input.metadata, requestIds, reportTemplateIds, taxonomy: input.taxonomy, baseline }),
          ...(input.taxonomy ? { taxonomy: input.taxonomy } : {}), createdAt: now,
          ...(baseline && { baseline }),
        },
      },
    });
    return {
      experiment: published,
      attachedRequestIds: requestIds,
      detachedRequestIds: [],
    };
  }

  /** Reuse the same archive/install protocol for definition-only edits. No request claims or coding dispatch. */
  async editSelection(input: GuardedEdit, resolve: () => Promise<SelectionIntent>) {
    const current = await this.guardedCurrent(input);
    const intent = await resolve();
    const { taxonomy, baseline } = experimentSelections(current.revision);
    const members = await this.store.readExecutionRequests({ ...input, experimentExecutionId: current.execution.experimentExecutionId });
    if (!members) throw new Error("Missing published membership vector");
    let edit: SelectionEdit;
    if (intent.type === "baseline") {
      const candidates = this.membersWithVersion(input.projectId, members, intent.profileVersionId);
      const selected = await resolveMemberBaseline(intent.profileVersionId, candidates);
      if (baseline && matchesBaseline(selected, baseline)) return current;
      edit = { type: "baseline", baseline: selected };
    } else {
      if (taxonomy?.taxonomyRevisionId === intent.taxonomy.taxonomyRevisionId) return current;
      edit = intent;
    }
    const updated = await this.store.replaceMembership({ ...input, expectedRevisionNumber: current.revision.revisionNumber,
      expectedExperimentExecutionId: current.execution.experimentExecutionId, expectedExecutionVersion: current.execution.version,
      nextExperimentRevisionId: randomUUID(), nextExperimentExecutionId: randomUUID(), requests: members, selectionEdit: edit });
    if (!updated) throw new ExperimentMembershipError("Experiment changed during selection edit", 409, "selection-contention");
    return updated;
  }

  /** Resolve the complete addition first, then journal its exact IDs and immutable native request plans. */
  async createMembers(input: GuardedEdit, entries: readonly CompositionEntry[], ctx: RouteContext) {
    const nativeAddition = fingerprintExperimentPayload({ ...input, entries });
    const current = await this.store.get(input.projectId, input.experimentId);
    if (!current) throw new ExperimentMembershipError("Experiment not found", 404, "experiment-not-found");
    // Installation may have succeeded before a child mark was acknowledged. Only THIS exact
    // still-open receipt permits a stale HTTP replay to finish the operation it initiated.
    if (current.membershipCleanup?.nativeAddition === nativeAddition) return this.finishCleanup(current);
    this.requireExpectedRevision(current, input);
    const active = current.execution.rollover;
    if (active?.nativeAddition === nativeAddition) {
      const before = await this.store.readExecutionRequests({ ...input, experimentExecutionId: current.execution.experimentExecutionId });
      if (!before) throw new Error("Missing membership source vector");
      const previous = new Set(before.map(member => member.requestId));
      const next = await this.payloads.readRequests({ ...input, ownerId: active.nextExecution.experimentExecutionId,
        generation: active.nextExecution.attemptNumber }, active.nextExecution.requests);
      const repaired = await this.repair(input.projectId, input.experimentId, false, active.nextRevision!.experimentRevisionId);
      return { ...repaired, attachedRequestIds: next.filter(member => !previous.has(member.requestId)).map(member => member.requestId) };
    }
    if (active || current.execution.frozenAt || current.membershipCleanup) {
      throw new ExperimentMembershipError("Another publication is in progress", 409, "membership-contention");
    }
    assertMemberLimit(current.revision.memberCount + expandedMemberCount(entries));
    const { requests } = await prepareExperimentRequests(ctx, input.projectId, input.experimentId, entries, new Date(), { deriveBaseline: false });
    const retained = await this.store.readExecutionRequests({ ...input, experimentExecutionId: current.execution.experimentExecutionId });
    if (!retained) throw new Error("Missing current membership");
    const ownerId = randomUUID();
    const revisionId = randomUUID();
    const plans = this.collections.chunks as unknown as Collection<NativeRequestPlan>;
    // Prepare private rows before the reservation. After CAS the exact same inputs survive writer loss.
    const planScope = { projectId: input.projectId, experimentId: input.experimentId, ownerId, kind: "native-request" as const };
    for (let offset = 0; offset < requests.length; offset += CLAIM_BATCH_SIZE) {
      await plans.insertMany(requests.slice(offset, offset + CLAIM_BATCH_SIZE).map(request => ({
        ...planScope, _id: `native:${ownerId}:${request._id}`, request,
      })));
    }
    const reserved = await this.store.replaceMembership({
      ...input, expectedRevisionNumber: current.revision.revisionNumber, expectedExperimentExecutionId: current.execution.experimentExecutionId,
      expectedExecutionVersion: current.execution.version, nextExperimentRevisionId: revisionId, nextExperimentExecutionId: ownerId,
      deferPublication: true, membershipFence: 1, nativeAddition, requests: [...retained, ...requests.map(request => ({
        requestId: request._id, runId: request.run!._id, dependencies: [], blockers: [],
      }))],
    });
    if (!reserved) {
      // Only a definitive lost CAS is safe to clean up. An uncertain write is left for repair.
      await plans.deleteMany(planScope);
      throw new ExperimentMembershipError("Experiment changed during native addition", 409, "membership-contention");
    }
    const repaired = await this.repair(input.projectId, input.experimentId, false, revisionId);
    return { ...repaired, attachedRequestIds: requests.map(request => request._id) };
  }

  /** Inspect all matching published members in bounded pages so a later conflicting owner cannot be missed. */
  private async *membersWithVersion(projectId: string, members: readonly Pick<ExperimentRequestState, "requestId">[], profileVersionId: string) {
    for (let offset = 0; offset < members.length; offset += CLAIM_BATCH_SIZE) {
      const requestIds = members.slice(offset, offset + CLAIM_BATCH_SIZE).map(member => member.requestId);
      const page = await this.collections.requests.find<Partial<ExperimentBaseline>>(
        { projectId, _id: { $in: requestIds }, profileVersionId, deletedAt: { $exists: false } },
        { projection: { _id: 0, profileId: 1, profileVersionId: 1 } },
      ).toArray();
      yield* page;
    }
  }

  /** Removal already has the stored pair; it only needs one remaining representative. */
  private async representsBaseline(projectId: string, members: readonly Pick<ExperimentRequestState, "requestId">[], baseline: ExperimentBaseline) {
    for (let offset = 0; offset < members.length; offset += CLAIM_BATCH_SIZE) {
      if (await this.collections.requests.findOne({ projectId, _id: { $in: members.slice(offset, offset + CLAIM_BATCH_SIZE).map(m => m.requestId) },
        profileId: baseline.profileId, profileVersionId: baseline.profileVersionId, deletedAt: { $exists: false } }, { projection: { _id: 1 } })) return true;
    }
    return false;
  }

  async replace(input: {
    projectId: string;
    experimentId: string;
    expectedExperimentRevisionId: string;
    requestIds: readonly string[];
  }, allowReplan = true): Promise<ReplaceMembershipResult> {
    const requestIds = uniqueCanonicalRequestIds(input.requestIds);
    assertMemberLimit(requestIds.length);
    let current = await this.store.get(input.projectId, input.experimentId);
    if (current?.membershipCleanup) current = (await this.finishCleanup(current)).experiment;
    if (!current) {
      throw new ExperimentMembershipError(
        `Experiment ${input.experimentId} was not found`,
        404,
        "experiment-not-found",
      );
    }
    if (
      current.revision.experimentRevisionId !==
      input.expectedExperimentRevisionId
    ) {
      const publishedRequests =
        (await this.store.readExecutionRequests({
          projectId: input.projectId,
          experimentId: input.experimentId,
          experimentExecutionId:
            current.execution.experimentExecutionId,
        })) ?? [];
      const publishedIds = publishedRequests
        .map(({ requestId }) => requestId)
        .sort();
      const replayFingerprint = fingerprintExperimentPayload({
        experimentId: input.experimentId,
        expectedExperimentRevisionId: input.expectedExperimentRevisionId,
        requestIds,
        runIds: publishedRequests
          .map(({ requestId, runId }) => ({ requestId, runId }))
          .sort((left, right) => left.requestId.localeCompare(right.requestId)),
      });
      if (
        publishedIds.length === requestIds.length &&
        publishedIds.every(
          (requestId, index) => requestId === requestIds[index],
        ) &&
        current.revision.experimentRevisionId ===
          `er_v1_${replayFingerprint}`
      ) {
        return {
          experiment: current,
          attachedRequestIds: [],
          detachedRequestIds: [],
        };
      }
      throw new ExperimentMembershipError(
        `Experiment revision is stale; current revision is ${current.revision.experimentRevisionId}`,
        409,
        "stale-experiment-revision",
      );
    }

    const currentRequests =
      (await this.store.readExecutionRequests({
        projectId: input.projectId,
        experimentId: input.experimentId,
        experimentExecutionId:
          current.execution.experimentExecutionId,
      })) ?? [];
    const currentById = new Map(
      currentRequests.map((request) => [request.requestId, request]),
    );
    const documents = await this.loadRequestDocuments(
      input.projectId,
      requestIds.filter(id => !currentById.has(id)),
    );
    const nextRequests = requestIds.map((requestId) => {
      const previous = currentById.get(requestId);
      if (previous) return previous; // Only the drift reconciler rolls an already-published exact run forward.
      const document = documents.get(requestId)!;
      return {
        requestId,
        runId: document.run!._id,
        dependencies: [],
        blockers: [],
      } satisfies ExperimentRequestState;
    });
    const nextFingerprint = fingerprintExperimentPayload({
      experimentId: input.experimentId,
      expectedExperimentRevisionId: input.expectedExperimentRevisionId,
      requestIds,
      runIds: nextRequests.map(({ requestId, runId }) => ({
        requestId,
        runId,
      })),
    });
    const nextExperimentRevisionId = `er_v1_${nextFingerprint}`;
    const { baseline } = experimentSelections(current.revision);
    const requestIdsSet = new Set(requestIds);
    const hasRemoval = currentRequests.some(member => !requestIdsSet.has(member.requestId));
    const clearBaseline = Boolean(baseline && hasRemoval && !await this.representsBaseline(input.projectId, nextRequests, baseline));
    // Replays share a revision. A new reservation after abort must not share chunks or a request token.
    const active = current.execution.rollover;
    const nextExperimentExecutionId = active?.nextRevision?.experimentRevisionId === nextExperimentRevisionId
      ? active.nextExecution.experimentExecutionId
      : `ee_v1_${fingerprintExperimentPayload([nextFingerprint, current.execution.experimentExecutionId, current.execution.version])}`;
    // One monotonic request fence covers the entire bounded-batch reservation, including replays.
    let membershipFence = 1;
    for (const row of documents.values()) membershipFence = Math.max(membershipFence, (row.experimentClaimFence ?? 0) + 1);
    const claimed = await this.store.replaceMembership({
      projectId: input.projectId,
      experimentId: input.experimentId,
      expectedExperimentRevisionId:
        input.expectedExperimentRevisionId,
      expectedRevisionNumber: current.revision.revisionNumber,
      expectedExperimentExecutionId:
        current.execution.experimentExecutionId,
      expectedExecutionVersion: current.execution.version,
      nextExperimentRevisionId,
      nextExperimentExecutionId,
      requests: nextRequests,
      deferPublication: true,
      membershipFence,
      ...(clearBaseline && { clearBaseline }),
    });
    if (!claimed) {
      const latest = await this.store.get(
        input.projectId,
        input.experimentId,
      );
      throw new ExperimentMembershipError(
        `Experiment revision changed during membership replacement`,
        409,
        "membership-contention",
        latest
          ? [{
              requestId: input.experimentId,
              experimentId: latest.revision.experimentRevisionId,
            }]
          : undefined,
      );
    }
    return this.repair(
      input.projectId,
      input.experimentId,
      allowReplan,
      nextExperimentRevisionId,
    );
  }

  async add(input: {
    projectId: string;
    experimentId: string;
    expectedExperimentRevisionId: string;
    requestIds: readonly string[];
  }): Promise<ReplaceMembershipResult> {
    const selected = uniqueCanonicalRequestIds(input.requestIds);
    const current = await this.currentMembership(input);
    const currentIds = new Set(current.requestIds);
    const conflicts = selected
      .filter((requestId) => currentIds.has(requestId))
      .map((requestId) => ({
        requestId,
        experimentId: input.experimentId,
      }));
    if (conflicts.length > 0) {
      throw new ExperimentMembershipError(
        "One or more requests are already members of the target Experiment",
        409,
        "request-selection-conflict",
        conflicts,
      );
    }
    const result = await this.replace({
      ...input,
      requestIds: [...current.requestIds, ...selected],
    });
    return { ...result, attachedRequestIds: selected };
  }

  async remove(input: {
    projectId: string;
    experimentId: string;
    expectedExperimentRevisionId: string;
    requestIds: readonly string[];
  }): Promise<ReplaceMembershipResult> {
    const selected = uniqueCanonicalRequestIds(input.requestIds);
    const current = await this.currentMembership(input);
    const selectedIds = new Set(selected);
    const currentIds = new Set(current.requestIds);
    const conflicts = selected
      .filter((requestId) => !currentIds.has(requestId))
      .map((requestId) => ({ requestId }));
    if (conflicts.length > 0) {
      throw new ExperimentMembershipError(
        "One or more requests are not current members of the target Experiment",
        409,
        "request-selection-conflict",
        conflicts,
      );
    }
    const result = await this.replace({
      ...input,
      requestIds: current.requestIds.filter(
        (requestId) => !selectedIds.has(requestId),
      ),
    });
    return { ...result, detachedRequestIds: selected };
  }

  async repair(
    projectId: string,
    experimentId: string,
    allowReplan = true,
    expectedRevisionId?: string,
  ): Promise<ReplaceMembershipResult> {
    const experiment = await this.store.get(projectId, experimentId);
    const claim = experiment?.execution.rollover;
    if (experiment && expectedRevisionId && experiment.revision.experimentRevisionId !== expectedRevisionId &&
        claim?.nextRevision?.experimentRevisionId !== expectedRevisionId) {
      throw new ExperimentMembershipError("Membership reservation was superseded", 409, "membership-contention");
    }
    if (experiment?.membershipCleanup) return this.finishCleanup(experiment);
    if (!experiment || claim?.reason !== "membership" || !claim.nextRevision) {
      if (!experiment) {
        throw new ExperimentMembershipError(
          `Experiment ${experimentId} was not found`,
          404,
          "experiment-not-found",
        );
      }
      return {
        experiment,
        attachedRequestIds: [],
        detachedRequestIds: [],
      };
    }
    const nextRequests = await this.payloads.readRequests(
      {
        projectId,
        experimentId,
        ownerId: claim.nextExecution.experimentExecutionId,
        generation: claim.nextExecution.attemptNumber,
      },
      claim.nextExecution.requests,
    );
    const currentRequests =
      (await this.store.readExecutionRequests({
        projectId,
        experimentId,
        experimentExecutionId:
          experiment.execution.experimentExecutionId,
      })) ?? [];
    const currentIds = new Set(
      currentRequests.map(({ requestId }) => requestId),
    );
    const nextIds = new Set(nextRequests.map(({ requestId }) => requestId));
    const attachedRequestIds = [...nextIds].filter(
      (requestId) => !currentIds.has(requestId),
    );
    const detachedRequestIds = [...currentIds].filter(
      (requestId) => !nextIds.has(requestId),
    );
    const revisionId = claim.nextRevision.experimentRevisionId;
    const revisionNumber = claim.nextRevision.revisionNumber;
    const fence = claim.membershipFence ?? 1;
    // The revision is deterministic for client replay; the reservation must NOT be reused after abort.
    const operationId = claim.membershipFence === undefined ? revisionId : claim.nextExecution.experimentExecutionId;
    const reservation = {
      projectId, experimentId, expectedExperimentExecutionId: experiment.execution.experimentExecutionId,
      expectedExecutionVersion: experiment.execution.version, nextExperimentExecutionId: claim.nextExecution.experimentExecutionId,
    };
    const abort = async () => {
      for (let offset = 0; offset < attachedRequestIds.length; offset += CLAIM_BATCH_SIZE) {
        const ids = { $in: attachedRequestIds.slice(offset, offset + CLAIM_BATCH_SIZE) };
        // Consume late standalone predicates before releasing any claims. Never clear another owner's fields.
        await this.collections.requests.updateMany({ projectId, _id: ids, $or: [
          { experimentClaimFence: { $exists: false } }, { experimentClaimFence: { $lt: fence } },
        ] }, { $max: { experimentClaimFence: fence } });
        await this.collections.requests.updateMany({
          _id: ids, projectId, experimentId, experimentMembershipOperationId: operationId, experimentFinalizedAt: { $exists: false },
        }, releaseClaim);
      }
      return this.store.abortMembershipReplacement({ ...reservation, nextExperimentRevisionId: revisionId });
    };
    if (claim.membershipDecision === "abort") {
      const restored = await abort();
      if (!restored || expectedRevisionId) throw new ExperimentMembershipError("Membership reservation was aborted", 409, "membership-contention");
      return { experiment: restored, attachedRequestIds: [], detachedRequestIds: [] };
    }

    if (!claim.membershipDecision) {
      try {
        const added = nextRequests.filter(request => !currentIds.has(request.requestId));
        for (let offset = 0; offset < added.length; offset += CLAIM_BATCH_SIZE) {
          const batch = added.slice(offset, offset + CLAIM_BATCH_SIZE);
          if (claim.nativeAddition) {
            const plans = this.collections.chunks as unknown as Collection<NativeRequestPlan>;
            const stages = await plans.find({ projectId, experimentId, ownerId: operationId, kind: "native-request",
              _id: { $in: batch.map(member => `native:${operationId}:${member.requestId}`) } }).toArray();
            const byId = new Map(stages.map(stage => [stage.request._id, stage.request]));
            if (byId.size !== batch.length) {
              const latest = await this.store.get(projectId, experimentId);
              if (latest?.revision.experimentRevisionId === revisionId) return this.finishCleanup(latest, { attachedRequestIds, detachedRequestIds });
              throw new Error("Missing native Experiment request plan");
            }
            // Write-once, non-dispatchable rows. A replay after a partial bulk success does not replace coding state.
            await this.collections.requests.bulkWrite(batch.map(({ requestId, runId }) => {
              const plan = byId.get(requestId);
              if (plan?.run?._id !== runId || plan.projectId !== projectId || plan.experimentId !== experimentId) {
                throw new Error("Native Experiment request plan identity mismatch");
              }
              const { experimentRequestIndex: _initialPosition, experimentInitialRunId: _initialRun, ...request } = plan;
              return { updateOne: { filter: { _id: requestId, projectId }, upsert: true, update: { $setOnInsert: {
                ...request, experimentMembershipOperationId: operationId, experimentMembershipRevisionNumber: revisionNumber,
              } } } };
            }), { ordered: false });
          }
          await claimBatch(this.collections.requests, { projectId, experimentId, operationId }, batch, batch.map(request => ({
            updateOne: {
              filter: {
                _id: request.requestId, projectId, "run._id": request.runId, deletedAt: { $exists: false },
                $or: [
                  { experimentId: { $exists: false }, $or: [
                    { experimentClaimFence: { $exists: false } }, { experimentClaimFence: { $lt: fence } },
                  ] },
                  { experimentId, experimentMembershipOperationId: operationId },
                ],
              },
              update: {
                $max: { experimentClaimFence: fence },
                $set: { experimentId, experimentMembershipOperationId: operationId, experimentMembershipRevisionNumber: revisionNumber },
              },
            },
          })));
        }
        if (!await this.store.decideMembership({ ...reservation, decision: "publish" })) {
          // A peer may have already finished this exact reservation.
          const latest = await this.store.get(projectId, experimentId);
          if (latest?.revision.experimentRevisionId === revisionId) {
            return this.finishCleanup(latest, { attachedRequestIds, detachedRequestIds });
          }
        }
      } catch (error) {
        // Unknown bulk outcomes remain repairable. Only a proven predicate miss can abort the rollover.
        // Native IDs were minted by this reservation. Never release a partially created native
        // request to standalone dispatch: an inconsistent native plan is an operator-visible error.
        if (claim.nativeAddition || !(error instanceof ExperimentMembershipError)) throw error;
        if (!await this.store.decideMembership({ ...reservation, decision: "abort" })) throw error;
        const aborted = await abort();
        if (allowReplan && aborted && error.code === "request-membership-conflict" &&
            error.conflicts?.every(conflict => !conflict.experimentId)) {
          return this.replace({
            projectId, experimentId, expectedExperimentRevisionId: aborted.revision.experimentRevisionId, requestIds: [...nextIds],
          }, false);
        }
        throw error;
      }
    }

    const published = await this.store.repairRollover(
      projectId,
      experimentId,
      claim.nextExecution.experimentExecutionId,
    );
    if (
      !published ||
      published.revision.experimentRevisionId !== revisionId
    ) {
      throw new ExperimentMembershipError(
        `Experiment membership revision ${revisionId} could not be published`,
        409,
        "membership-publication-contention",
      );
    }
    return this.finishCleanup(published, { attachedRequestIds, detachedRequestIds });
  }

  /** Mark/release only the delta. The receipt survives any number of lost batch acknowledgements. */
  private async finishCleanup(
    experiment: ExperimentDocument,
    delta?: Pick<ReplaceMembershipResult, "attachedRequestIds" | "detachedRequestIds">,
  ): Promise<ReplaceMembershipResult> {
    const { projectId, experimentId, membershipCleanup: receipt } = experiment;
    if (!receipt) return { experiment, attachedRequestIds: [], detachedRequestIds: [] };
    const { operationId } = receipt;
    const revisionId = experiment.revision.experimentRevisionId;
    if (!delta) {
      const readIds = async (experimentExecutionId: string) => {
        const members = await this.store.readExecutionRequests({ projectId, experimentId, experimentExecutionId });
        if (!members) throw new Error(`Missing membership cleanup execution ${experimentExecutionId}`);
        return new Set(members.map(row => row.requestId));
      };
      const previous = await readIds(receipt.previousExecutionId);
      const next = await readIds(experiment.execution.experimentExecutionId);
      delta = {
        attachedRequestIds: [...next].filter(id => !previous.has(id)),
        detachedRequestIds: [...previous].filter(id => !next.has(id)),
      };
    }
    const { attachedRequestIds, detachedRequestIds } = delta;
    for (let offset = 0; offset < detachedRequestIds.length; offset += CLAIM_BATCH_SIZE) {
      await this.collections.requests.updateMany(
        {
          _id: { $in: detachedRequestIds.slice(offset, offset + CLAIM_BATCH_SIZE) },
          projectId,
          experimentId,
          // A delayed detacher must not clear a request re-added in a later revision.
          $or: [
            { experimentMembershipRevisionNumber: { $exists: false } },
            { experimentMembershipRevisionNumber: { $lt: experiment.revision.revisionNumber } },
          ],
        } as Document,
        {
          $unset: {
            experimentId: "",
            experimentMembershipOperationId: "",
            experimentMembershipRevisionId: "",
            experimentMembershipRevisionNumber: "",
            experimentFinalizedAt: "",
            experimentExpectedRequestCount: "",
            experimentInitialRunId: "",
            experimentRequestIndex: "",
            // Withdraw dispatch eligibility and fence any pending worker. Keep the
            // immutable outcome for historical reads and same-pin reattachment.
            "run.taxonomyTarget": "",
            "run.handlerStatus.pp-taxonomy": "",
          },
        } as Document,
      );
    }
    for (let offset = 0; offset < attachedRequestIds.length; offset += CLAIM_BATCH_SIZE) {
      await this.collections.requests.updateMany(
        {
          _id: { $in: attachedRequestIds.slice(offset, offset + CLAIM_BATCH_SIZE) },
          projectId,
          experimentId,
          experimentMembershipOperationId: operationId,
        } as Document,
        {
          $set: {
            experimentFinalizedAt: new Date(),
            experimentMembershipRevisionId: revisionId,
          },
          $unset: { experimentMembershipOperationId: "" },
        } as Document,
      );
    }
    if (experiment.execution.taxonomy && attachedRequestIds.length) {
      const members = await this.store.readExecutionRequests({
        projectId, experimentId, experimentExecutionId: experiment.execution.experimentExecutionId,
      });
      if (!members) throw new Error("Missing published Experiment request vector");
      const attached = new Set(attachedRequestIds);
      await armPublishedTaxonomyRuns(this.collections.requests, experiment, members.filter(member => attached.has(member.requestId)));
    }
    if (receipt.nativeAddition) {
      await this.collections.chunks.deleteMany({ projectId, experimentId, ownerId: operationId, kind: "native-request" });
    }
    await this.collections.experiments.updateOne({
      _id: experimentId, projectId, "revision.experimentRevisionId": revisionId, "membershipCleanup.operationId": operationId,
    }, { $unset: { membershipCleanup: "" }, $inc: { stateVersion: 1 } });
    const current = await this.store.get(projectId, experimentId);
    if (!current) throw new Error(`Published Experiment ${experimentId} disappeared during membership cleanup`);
    return { experiment: current, attachedRequestIds, detachedRequestIds };
  }

  private async loadRequestDocuments(
    projectId: string,
    requestIds: readonly string[],
  ) {
    type Selection = Pick<RequestDocument, "_id" | "projectId" | "experimentId" | "experimentClaimFence" | "profileId" | "profileVersionId"> & { run?: { _id: string } };
    const byId = new Map<string, Selection>();
    for (let offset = 0; offset < requestIds.length; offset += CLAIM_BATCH_SIZE) {
      const documents = await this.collections.requests.find<Selection>({
        projectId, _id: { $in: requestIds.slice(offset, offset + CLAIM_BATCH_SIZE) }, deletedAt: { $exists: false },
      }, { projection: memberProjection }).toArray();
      for (const document of documents) byId.set(document._id, document);
    }
    const conflicts: Array<{ requestId: string; experimentId?: string }> = [];
    for (const requestId of requestIds) {
      const document = byId.get(requestId);
      if (!document || document.projectId !== projectId || !document.run?._id) {
        conflicts.push({ requestId });
        continue;
      }
      if (document.experimentId) {
        conflicts.push({
          requestId,
          experimentId: document.experimentId,
        });
      }
    }
    if (conflicts.length > 0) {
      throw new ExperimentMembershipError(
        "One or more requests are missing, cross-project, archived-only, or already assigned",
        409,
        "request-selection-conflict",
        conflicts,
      );
    }
    // Validate only new admissions. Retained legacy members remain in the published vector.
    const unprofiled = [...byId.values()].filter(row => !row.profileId || !row.profileVersionId);
    if (unprofiled.length) {
      throw new ExperimentMembershipError(
        "Experiment members require a recorded profile and exact profile version.",
        400, "member-profile-required", unprofiled.map(row => ({ requestId: row._id })),
      );
    }
    return byId;
  }

  private async guardedCurrent(input: GuardedEdit): Promise<ExperimentDocument> {
    const current = await this.store.get(input.projectId, input.experimentId);
    if (!current) {
      throw new ExperimentMembershipError(
        `Experiment ${input.experimentId} was not found`,
        404,
        "experiment-not-found",
      );
    }
    this.requireExpectedRevision(current, input);
    return current;
  }

  private requireExpectedRevision(current: ExperimentDocument, input: GuardedEdit) {
    if (current.revision.experimentRevisionId !== input.expectedExperimentRevisionId) {
      throw new ExperimentMembershipError(
        `Experiment revision is stale; current revision is ${current.revision.experimentRevisionId}`,
        409,
        "stale-experiment-revision",
      );
    }
  }

  private async currentMembership(input: GuardedEdit): Promise<{ requestIds: string[] }> {
    const current = await this.guardedCurrent(input);
    const requests =
      (await this.store.readExecutionRequests({
        projectId: input.projectId,
        experimentId: input.experimentId,
        experimentExecutionId:
          current.execution.experimentExecutionId,
      })) ?? [];
    return {
      requestIds: requests.map(({ requestId }) => requestId),
    };
  }
}
