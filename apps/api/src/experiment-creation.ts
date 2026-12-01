// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Collection, Db } from "mongodb";
import {
  ExperimentStore,
  fingerprintExperimentRequestVector,
  type ExperimentDocument,
  type ExperimentMetadata,
  type ExperimentRequestState,
  type ExperimentRevision,
  type RequestDocument,
} from "shared";

/** One small ownership record per outstanding publication; never copy request configurations here. */
interface CreationIntent {
  _id: string;
  projectId: string;
  experimentId: string;
  /** Migration 039 seeds only a pointer for old writes: the existing root must supply the intent. */
  plan?: CreationPlan;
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
        experimentId, projectId,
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
