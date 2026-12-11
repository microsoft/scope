// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { MongoServerError, type Collection, type Db } from "mongodb";
import { ZodError } from "zod";
import {
  ExperimentStore,
  ExperimentLayoutError,
  fingerprintExperimentRequestVector,
  type ExperimentDocument,
  type ExperimentMetadata,
  type ExperimentRequestState,
  type ExperimentRevision,
  type RequestDocument,
} from "shared";
import { CLAIM_BATCH_SIZE, claimBatch, drainCreationClaims, ExperimentMembershipError, releaseClaim } from "./experiment-request-claims.js";
import { armPublishedTaxonomyRuns } from "./experiment-taxonomy-targets.js";

/** One small ownership record per outstanding publication; never copy request configurations here. */
interface CreationIntent {
  _id: string;
  projectId: string;
  experimentId: string;
  /** Migration 039 seeds only a pointer for old writes: the existing root must supply the intent. */
  plan?: CreationPlan;
  /** Existing requests are never inserted or deleted by this journal. */
  phase?: "claiming" | "aborting" | "building" | "publishing";
  /** Monotonic writer reservation; at most one batch may still be in flight. */
  version?: number;
  batch?: Array<{ requestId: string; fence?: number }>;
  repairAfter?: Date;
  attempts?: number;
  lastError?: string;
}

export type ExperimentCreationIntents = Collection<CreationIntent>;

interface CreationPlan {
  metadata: ExperimentMetadata;
  revision: ExperimentRevision;
  experimentExecutionId: string;
}

export function creationIntents(db: Db): Collection<CreationIntent> {
  return db.collection<CreationIntent>("experiment-creation-intents");
}

const RETRY_DELAY_MS = 60_000;
const MAX_MEMBERS = 250_000;
const MARK_BATCH_SIZE = 100;

function existingKey(intent: CreationIntent, plan: CreationPlan) {
  return {
    _id: intent._id, projectId: intent.projectId, experimentId: intent.experimentId,
    "plan.revision.experimentRevisionId": plan.revision.experimentRevisionId,
    "plan.experimentExecutionId": plan.experimentExecutionId,
  };
}

function contention(): ExperimentMembershipError {
  return new ExperimentMembershipError("Experiment creation changed during publication", 409, "membership-publication-contention");
}

function isInitialRoot(root: ExperimentDocument, plan: CreationPlan): boolean {
  return root.execution.experimentExecutionId === plan.experimentExecutionId &&
    root.revision.experimentRevisionId === plan.revision.experimentRevisionId &&
    root.revision.revisionNumber === 1 && root.revision.memberCount === plan.revision.memberCount &&
    root.revision.definitionFingerprint === plan.revision.definitionFingerprint &&
    root.revision.membershipFingerprint === plan.revision.membershipFingerprint &&
    root.execution.vectorFingerprint === plan.revision.membershipFingerprint;
}

/** Once cancellation wins the journal CAS, consume any outstanding request predicates before releasing. */
async function abortExisting(
  intents: ExperimentCreationIntents, requests: Collection<RequestDocument>, intent: CreationIntent, plan: CreationPlan,
): Promise<boolean> {
  const key = existingKey(intent, plan);
  const operationId = plan.revision.experimentRevisionId;
  const abort = intent.phase === "aborting" ? intent : await intents.findOneAndUpdate(
    { ...key, phase: intent.phase, version: intent.version },
    { $set: { phase: "aborting" } }, { returnDocument: "after" },
  );
  if (!abort) return false; // A different reservation or the irreversible publish decision won.
  if (abort.batch?.length) {
    // The writer can be suspended *inside* bulkWrite. Changing the observed fence makes
    // its not-yet-executed operations miss, even if a different owner later detaches.
    await requests.bulkWrite(abort.batch.map(({ requestId, fence }) => ({ updateOne: {
      filter: { _id: requestId, projectId: intent.projectId, experimentClaimFence: fence ?? { $exists: false } },
      update: { $inc: { experimentClaimFence: 1 } },
    } })), { ordered: false });
  }
  await drainCreationClaims(requests, {
    projectId: intent.projectId, experimentId: intent.experimentId,
    experimentMembershipOperationId: operationId, experimentFinalizedAt: { $exists: false },
  }, releaseClaim);
  await intents.deleteOne({ ...key, phase: "aborting", version: abort.version });
  return true;
}

/** Before the first user write, persist the exact revision and reserve the first (bounded) batch. */
export async function publishExistingCreation(input: {
  intents: ExperimentCreationIntents; requests: Collection<RequestDocument>; store: ExperimentStore;
  experiments: Collection<ExperimentDocument>;
  experimentId: string; projectId: string; plan: CreationPlan;
  members: ExperimentRequestState[]; documents: Map<string, Pick<RequestDocument, "experimentClaimFence">>;
}): Promise<ExperimentDocument> {
  const { projectId, experimentId, intents, requests, plan, members } = input;
  const operationId = plan.revision.experimentRevisionId;
  let intent: CreationIntent = {
    _id: JSON.stringify([projectId, experimentId]), projectId, experimentId, plan, phase: "claiming", version: 0,
    repairAfter: new Date(Date.now() + RETRY_DELAY_MS),
  };
  try {
    await intents.insertOne(intent);
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) throw contention();
    throw error;
  }
  const key = existingKey(intent, plan);
  for (let offset = 0; offset < members.length; offset += CLAIM_BATCH_SIZE) {
    const batch = members.slice(offset, offset + CLAIM_BATCH_SIZE);
    const reservation = await intents.findOneAndUpdate({ ...key, phase: "claiming", version: intent.version }, {
      $inc: { version: 1 }, $set: {
        batch: batch.map(({ requestId }) => {
          const fence = input.documents.get(requestId)?.experimentClaimFence;
          return { requestId, ...(fence !== undefined ? { fence } : {}) };
        }),
        repairAfter: new Date(Date.now() + RETRY_DELAY_MS),
      },
    }, { returnDocument: "after" });
    if (!reservation) throw contention();
    intent = reservation;
    try {
      await claimBatch(requests, { projectId, experimentId, operationId }, batch, batch.map(({ requestId, runId }, index) => ({
        updateOne: {
          filter: {
            _id: requestId, projectId, "run._id": runId, deletedAt: { $exists: false },
            experimentId: { $exists: false },
            experimentClaimFence: input.documents.get(requestId)?.experimentClaimFence ?? { $exists: false },
          },
          update: { $inc: { experimentClaimFence: 1 }, $set: {
            experimentId, experimentMembershipOperationId: operationId, experimentMembershipRevisionId: operationId,
            experimentExpectedRequestCount: members.length,
            experimentInitialRunId: runId, experimentRequestIndex: offset + index,
          } },
        },
      })));
    } catch (error) {
      await abortExisting(intents, requests, intent, plan);
      throw error;
    }
  }
  const building = await intents.findOneAndUpdate({ ...key, phase: "claiming", version: intent.version }, {
    $set: { phase: "building" }, $unset: { batch: "" },
  }, { returnDocument: "after" });
  if (!building) throw contention();
  return finishExisting(intents, requests, input.experiments, input.store, building, plan, members);
}

/** Only a verified pending root can cross building -> publishing. After that CAS, repair rolls forward. */
async function finishExisting(
  intents: ExperimentCreationIntents, requests: Collection<RequestDocument>, experiments: Collection<ExperimentDocument>,
  store: ExperimentStore, intent: CreationIntent, plan: CreationPlan, members?: ExperimentRequestState[],
): Promise<ExperimentDocument> {
  const { projectId, experimentId } = intent;
  const operationId = plan.revision.experimentRevisionId;
  const key = existingKey(intent, plan);
  const claims = { projectId, experimentId, experimentMembershipOperationId: operationId };
  let root = await experiments.findOne({ _id: experimentId, projectId });
  if (intent.phase === "building") {
    if (root && !isInitialRoot(root, plan)) {
      // Another immutable creation owns this ID. A stale builder cannot abort a publishing journal.
      await abortExisting(intents, requests, intent, plan);
      throw contention();
    }
    if (!root) {
      if (!members) {
        const rows = await requests.find(claims, {
          projection: { _id: 1, experimentRequestIndex: 1, experimentInitialRunId: 1 },
        }).limit(plan.revision.memberCount + 1).toArray();
        rows.sort((a, b) => a.experimentRequestIndex! - b.experimentRequestIndex!);
        members = rows.map((row, i) => {
          if (row.experimentRequestIndex !== i || !row.experimentInitialRunId) throw new Error("Invalid existing creation claim");
          return { requestId: row._id, runId: row.experimentInitialRunId, dependencies: [], blockers: [] };
        });
        if (members.length !== plan.revision.memberCount || fingerprintExperimentRequestVector(members) !== plan.revision.membershipFingerprint) {
          throw new Error("Existing request claims differ from creation intent");
        }
      }
      try {
        root = await store.createPending({ projectId, experimentId, ...plan, requests: members, now: plan.revision.createdAt });
      } catch (error) {
        // Invalid plans cannot improve on retry. Transport/write acknowledgement failures are
        // ambiguous: keep the exact claims so repair can reconstruct chunks or discover the root.
        if (error instanceof MongoServerError && error.code === 11000 && await experiments.findOne(
          { _id: experimentId, projectId: { $ne: projectId } }, { projection: { _id: 1 } },
        )) {
          // Root IDs are globally unique; this scoped upsert can never acquire that ID.
          await abortExisting(intents, requests, intent, plan);
          throw contention();
        }
        if (error instanceof ZodError || error instanceof ExperimentLayoutError ||
            (error instanceof MongoServerError && error.code === 10334)) {
          await abortExisting(intents, requests, intent, plan);
        }
        throw error;
      }
    }
    const promoted = await intents.updateOne({ ...key, phase: "building", version: intent.version }, { $set: { phase: "publishing" } });
    if (!promoted.matchedCount && !await intents.findOne({ ...key, phase: "publishing" })) {
      // Another builder may have already finalized, marked every child and retired the journal.
      root = await store.get(projectId, experimentId);
      if (!root) throw contention();
    }
  }

  if (root && !root.finalizedAt && isInitialRoot(root, plan)) {
    const finalized = await store.finalizeCreation({
      projectId, experimentId, expectedExperimentExecutionId: plan.experimentExecutionId,
      expectedExperimentRevisionId: operationId, expectedStateVersion: root.stateVersion,
    });
    root = finalized ?? await experiments.findOne({ _id: experimentId, projectId });
  }
  // A lost acknowledgement may be followed by a retry or membership edit. Only the exact
  // published execution (live or archived) proves this creation won.
  if (root && !isInitialRoot(root, plan)) {
    const archived = root.finalizedAt && root.execution.experimentExecutionId !== plan.experimentExecutionId &&
      await store.getExecution({ projectId, experimentId, experimentExecutionId: plan.experimentExecutionId });
    if (!archived || archived.vectorFingerprint !== plan.revision.membershipFingerprint) {
      // The visible foreign root (archive-before-rollover) disproves our publication.
      // A null/exceptional finalize alone never authorizes release.
      await abortExisting(intents, requests, { ...intent, phase: "publishing" }, plan);
      throw contention();
    }
  }
  if (!root?.finalizedAt) throw contention();
  await drainCreationClaims(requests, claims, {
    $set: { experimentFinalizedAt: root.finalizedAt }, $unset: { experimentMembershipOperationId: "" },
  });
  if (root.execution.taxonomy && root.execution.experimentExecutionId === plan.experimentExecutionId) {
    // On recovery the original HTTP writer's vector is gone; read the published
    // vector rather than inferring membership from mutable request ownership.
    const published = members ?? await store.readExecutionRequests({
      projectId, experimentId, experimentExecutionId: plan.experimentExecutionId,
    });
    if (!published) throw new Error("Missing published Experiment request vector");
    await armPublishedTaxonomyRuns(requests, root, published);
  }
  await intents.deleteOne({ ...key, phase: "publishing", version: intent.version });
  return root;
}

/** Marks (including a retry after partial success) are scoped to exact initial identities, not the live run. */
async function markChildren(
  collection: Collection<RequestDocument>,
  root: ExperimentDocument,
  members: readonly ExperimentRequestState[],
): Promise<void> {
  for (let offset = 0; offset < members.length; offset += MARK_BATCH_SIZE) {
    const batch = members.slice(offset, offset + MARK_BATCH_SIZE);
    const identity = {
      projectId: root.projectId,
      experimentId: root.experimentId,
      experimentExpectedRequestCount: members.length,
      $or: batch.map(({ requestId, runId }, index) => ({
        _id: requestId,
        experimentInitialRunId: runId,
        experimentRequestIndex: offset + index,
      })),
    };
    const result = await collection.updateMany(
      { ...identity, experimentFinalizedAt: { $exists: false } },
      { $set: { experimentFinalizedAt: root.finalizedAt! } },
    );
    // A competing marker or prior batch may already have published some rows.
    if (result.matchedCount !== batch.length &&
        await collection.countDocuments({ ...identity, experimentFinalizedAt: { $type: "date" } }) !== batch.length) {
      throw new Error("Initial request identities changed before publication completed");
    }
  }
}

/** Publish from verified, persisted membership. An existing finalized revision can already have rolled over. */
async function finishCreation(
  store: ExperimentStore,
  requests: Collection<RequestDocument>,
  intents: Collection<CreationIntent>,
  intent: CreationIntent,
  plan: CreationPlan,
  members: ExperimentRequestState[],
  existing: ExperimentDocument | null,
): Promise<ExperimentDocument | null> {
  const { projectId, experimentId } = intent;
  const root = existing ?? await store.createPending({
    projectId, experimentId, ...plan, requests: members, now: plan.revision.createdAt,
  });
  if (root.projectId !== projectId || root.experimentId !== experimentId ||
      root.revision.revisionNumber !== plan.revision.revisionNumber ||
      root.revision.experimentRevisionId !== plan.revision.experimentRevisionId ||
      root.revision.membershipFingerprint !== plan.revision.membershipFingerprint ||
      root.revision.definitionFingerprint !== plan.revision.definitionFingerprint ||
      root.revision.memberCount !== members.length ||
      (root.execution.attemptNumber === 1 && (
        root.execution.experimentExecutionId !== plan.experimentExecutionId ||
        root.execution.vectorFingerprint !== plan.revision.membershipFingerprint
      ))) {
    throw new Error("Experiment root does not match the immutable creation intent");
  }
  const finalized = root.finalizedAt ? root : await store.finalizeCreation({
    projectId, experimentId,
    expectedExperimentExecutionId: plan.experimentExecutionId,
    expectedStateVersion: root.stateVersion,
  });
  if (!finalized) return null;
  await markChildren(requests, finalized, members);
  if (finalized.execution.experimentExecutionId === plan.experimentExecutionId) {
    await armPublishedTaxonomyRuns(requests, finalized, members);
  }
  await intents.deleteOne({
    _id: intent._id, projectId, experimentId,
    ...(intent.plan
      ? { "plan.revision.experimentRevisionId": plan.revision.experimentRevisionId }
      : { plan: { $exists: false } }),
  });
  return finalized;
}

/** Record the minted IDs and fingerprints before any children can outlive their HTTP writer. */
export async function publishExperimentCreation(input: {
  intents: Collection<CreationIntent>;
  requests: Collection<RequestDocument>;
  store: ExperimentStore;
  experimentId: string;
  projectId: string;
  experimentRevisionId: string;
  experimentExecutionId: string;
  metadata: ExperimentMetadata;
  reportTemplateIds?: string[];
  taxonomy?: ExperimentRevision["taxonomy"];
  baseline?: ExperimentRevision["baseline"];
  definitionFingerprint: string;
  now: Date;
  requestDocs: RequestDocument[];
}): Promise<ExperimentDocument | null> {
  const { intents, requests, store, experimentId, projectId, requestDocs } = input;
  const members = requestDocs.map((doc) => ({
    requestId: doc._id, runId: doc.experimentInitialRunId!, dependencies: [], blockers: [],
  }));
  const plan: CreationPlan = {
    metadata: input.metadata, experimentExecutionId: input.experimentExecutionId,
    revision: {
      revisionNumber: 1, experimentRevisionId: input.experimentRevisionId,
      reportTemplateIds: input.reportTemplateIds ?? [],
      ...(input.taxonomy ? { taxonomy: input.taxonomy } : {}),
      ...(input.baseline ? { baseline: input.baseline } : {}),
      definitionFingerprint: input.definitionFingerprint, memberCount: members.length,
      membershipFingerprint: fingerprintExperimentRequestVector(members), createdAt: input.now,
    },
  };
  const intent: CreationIntent = {
    _id: JSON.stringify([projectId, experimentId]), projectId, experimentId, plan,
    repairAfter: new Date(Date.now() + RETRY_DELAY_MS),
  };
  await intents.insertOne(intent);
  if (requestDocs.length) await requests.insertMany(requestDocs);
  return finishCreation(store, requests, intents, intent, plan, members, null);
}

/** Poll only due journal records. Postpone each by CAS *before* work so a broken writer cannot starve the next page. */
export async function repairExperimentCreations(
  collections: {
    creationIntents: Collection<CreationIntent>;
    requests: Collection<RequestDocument>;
    experiments: Collection<ExperimentDocument>;
  },
  store: ExperimentStore,
  limit: number,
): Promise<number> {
  const { creationIntents: intents, requests, experiments } = collections;
  const candidates = await intents.find({ repairAfter: { $lte: new Date() } })
    .sort({ repairAfter: 1 }).limit(Math.min(Math.max(1, limit), 100)).toArray();
  let repaired = 0;
  for (const intent of candidates) {
    const { _id, projectId, experimentId } = intent;
    const key = { _id, projectId, experimentId };
    const backoff = Math.min(24 * 60, 2 ** (intent.attempts ?? 0)) * RETRY_DELAY_MS;
    const repairAfter = new Date(Date.now() + backoff);
    try {
      const claim = await intents.updateOne({ ...key, repairAfter: intent.repairAfter }, {
        $set: { repairAfter }, $inc: { attempts: 1 },
      });
      if (!claim.modifiedCount) continue;

      if (intent.phase) {
        if (!intent.plan) throw new Error("Existing creation is missing its immutable plan");
        if (intent.phase === "claiming" || intent.phase === "aborting") {
          if (!await abortExisting(intents, requests, intent, intent.plan)) continue;
        } else {
          await finishExisting(intents, requests, experiments, store, intent, intent.plan);
        }
        repaired++;
        continue;
      }

      const root = await experiments.findOne({ _id: experimentId, projectId });
      if (!intent.plan && !root) {
        // Old children lack the metadata, revision, execution ID and definition fingerprint.
        // Park for operator inspection; a new root must never be invented from these rows.
        await intents.updateOne({ ...key, repairAfter }, {
          $unset: { repairAfter: "" }, $set: { lastError: "Legacy creation without provable parent intent" },
        });
        continue;
      }
      const plan = intent.plan ?? {
        metadata: root!.metadata, revision: root!.revision,
        experimentExecutionId: root!.execution.experimentExecutionId,
      };
      const count = plan.revision.memberCount;
      if (plan.revision.revisionNumber !== 1 || !Number.isSafeInteger(count) || count < 0 || count > MAX_MEMBERS) {
        throw new Error("Invalid initial revision or member count");
      }
      // Include soft-deleted members: their immutable identities are still required to release survivors.
      // Marking never changes deletedAt or run status. The lookup and projection exclude unrelated runs/config.
      const rows = await requests.find({
        experimentId, projectId, experimentRequestIndex: { $exists: true },
      }, { projection: { _id: 1, experimentRequestIndex: 1, experimentExpectedRequestCount: 1, experimentInitialRunId: 1 } })
        .limit(count + 1).toArray();
      if (rows.length !== count) throw new Error(`Incomplete creation: found ${rows.length} of ${count} members`);
      rows.sort((a, b) => a.experimentRequestIndex! - b.experimentRequestIndex!);
      const members = rows.map((row, index) => {
        if (row.experimentRequestIndex !== index || row.experimentExpectedRequestCount !== count || !row.experimentInitialRunId) {
          throw new Error("Invalid initial request count, position or run identity");
        }
        return { requestId: row._id, runId: row.experimentInitialRunId, dependencies: [], blockers: [] };
      });
      if (fingerprintExperimentRequestVector(members) !== plan.revision.membershipFingerprint) {
        throw new Error("Initial request vector differs from creation intent");
      }
      if (!await finishCreation(store, requests, intents, intent, plan, members, root)) {
        throw new Error("Experiment finalization contention");
      }
      repaired++;
    } catch (error) {
      // Never synthesize missing request configuration. A late insert or a transient DB failure is retryable.
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ExperimentCreation] ${projectId}/${experimentId}: ${message}`);
      await intents.updateOne({ ...key, repairAfter }, { $set: { lastError: message.slice(0, 512) } })
        .catch((failure: unknown) => console.error("[ExperimentCreation] Could not record failure", failure));
    }
  }
  return repaired;
}
