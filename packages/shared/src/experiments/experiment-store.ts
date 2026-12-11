// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Collection, Document } from "mongodb";
import { PROCESSING_LEASE_MS } from "../queue/claim-renewal.js";
import { FixedPayloadStore } from "./fixed-payload-store.js";
import {
  ExperimentDocumentSchema,
  ExperimentExecutionHistoryDocumentSchema,
  ExperimentExecutionSchema,
  ExperimentMetadataSchema,
  ExperimentRequestStateSchema,
  ExperimentReportTemplatesSchema,
  ExperimentRevisionSchema,
} from "./schemas.js";
import {
  fingerprintExperimentPayload,
  fingerprintExperimentRequestVector,
} from "./routing.js";
import {
  EXPERIMENT_STORAGE_PROFILE_VERSION,
  experimentSelections,
  type ExperimentDocument,
  type ExperimentExecution,
  type ExperimentExecutionHistoryDocument,
  type ExperimentHandlerStatus,
  type ExperimentMetadata,
  type ExperimentPage,
  type ExperimentReportReference,
  type ExperimentTemplateReportSummary,
  type ExperimentRequestState,
  type ExperimentRequestStateUpdateResult,
  type ExperimentRevision,
  type FixedPayload,
} from "./types.js";

export interface ExperimentCollections {
  experiments: Collection<ExperimentDocument>;
  executions: Collection<ExperimentExecutionHistoryDocument>;
  chunks: Collection;
}

export interface ExperimentTemplateClaim {
  projectId: string;
  experimentId: string;
  experimentExecutionId: string;
  templateId: string;
  templateVersionId: string;
  reportId: string;
  claimToken: string;
}

function templateClaimFilter(input: ExperimentTemplateClaim, status: "queued" | "processing"): Document {
  assertHandlerId(input.templateId);
  const path = `execution.reportTemplates.${input.templateId}`;
  return { _id: input.experimentId, projectId: input.projectId,
    "lifecycle.phase": { $nin: ["deleting", "deleted", "restoring"] },
    "execution.experimentExecutionId": input.experimentExecutionId,
    "execution.frozenAt": { $exists: false }, "execution.rollover": { $exists: false },
    [`${path}.status`]: status, [`${path}.templateVersionId`]: input.templateVersionId,
    [`${path}.report.reportId`]: input.reportId, [`${path}.claimToken`]: input.claimToken };
}

interface HandlerGeneration {
  projectId: string;
  experimentId: string;
  experimentExecutionId: string;
  handlerId: string;
  handlerVersion: number;
  claimToken: string;
}

/** Every authoritative generation write competes with freeze, rollover and reassignment. */
function generationFilter(input: HandlerGeneration): Document {
  assertHandlerId(input.handlerId);
  const path = `execution.handlerSummary.${input.handlerId}`;
  return {
    _id: input.experimentId,
    projectId: input.projectId,
    finalizedAt: { $exists: true },
    "lifecycle.phase": { $nin: ["deleting", "deleted", "restoring"] },
    "execution.experimentExecutionId": input.experimentExecutionId,
    "execution.frozenAt": { $exists: false },
    "execution.rollover": { $exists: false },
    [`${path}.version`]: input.handlerVersion,
    [`${path}.claimToken`]: input.claimToken,
  };
}

export interface CreateExperimentInput {
  experimentId: string;
  projectId: string;
  metadata: ExperimentMetadata;
  revision: ExperimentRevision;
  experimentExecutionId: string;
  requests: readonly ExperimentRequestState[];
  handlerSummary?: ExperimentExecution["handlerSummary"];
  blocking?: ExperimentExecution["blocking"];
  now?: Date;
}

export interface RolloverExperimentInput {
  projectId: string;
  experimentId: string;
  expectedExperimentExecutionId: string;
  expectedExecutionVersion: number;
  /** Unique to this successor operation; never reuse it for a different source/version. */
  nextExperimentExecutionId: string;
  requests: readonly ExperimentRequestState[];
  reason: "rollover" | "retry";
  now?: Date;
}

export interface ReplaceExperimentMembershipInput {
  projectId: string;
  experimentId: string;
  expectedExperimentRevisionId: string;
  expectedRevisionNumber: number;
  expectedExperimentExecutionId: string;
  expectedExecutionVersion: number;
  nextExperimentRevisionId: string;
  nextExperimentExecutionId: string;
  requests: readonly ExperimentRequestState[];
  deferPublication?: boolean;
  membershipFence?: number;
  nativeAddition?: string;
  /** Clear the baseline atomically when its last representative leaves. */
  clearBaseline?: boolean;
  /** Selection edits use the same archive/install CAS without request ownership claims. */
  selectionEdit?: { type: "taxonomy"; taxonomy: NonNullable<ExperimentRevision["taxonomy"]> }
    | { type: "baseline"; baseline: NonNullable<ExperimentRevision["baseline"]> };
  now?: Date;
}

export interface ReplaceExperimentReportTemplatesInput {
  projectId: string;
  experimentId: string;
  expectedExperimentRevisionId: string;
  expectedRevisionNumber: number;
  expectedExperimentExecutionId: string;
  expectedExecutionVersion: number;
  nextExperimentRevisionId: string;
  nextExperimentExecutionId: string;
  reportTemplateIds: readonly string[];
  reusableTemplateVersionIds?: Readonly<Record<string, string>>;
  now?: Date;
}

function parseExperiment(value: unknown): ExperimentDocument {
  return ExperimentDocumentSchema.parse(value) as ExperimentDocument;
}

function parseExecution(value: unknown): ExperimentExecution {
  return ExperimentExecutionSchema.parse(value) as ExperimentExecution;
}

function parseHistory(value: unknown): ExperimentExecutionHistoryDocument {
  return ExperimentExecutionHistoryDocumentSchema.parse(
    value,
  ) as ExperimentExecutionHistoryDocument;
}

function assertHandlerId(handlerId: string): void {
  if (
    handlerId.length === 0 ||
    handlerId.length > 200 ||
    handlerId.includes(".") ||
    handlerId.startsWith("$")
  ) {
    throw new Error(`Invalid experiment handler id '${handlerId}'`);
  }
}

function comparable(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item instanceof Date ? item.toISOString() : item,
  );
}

export class ExperimentStore {
  private readonly payloads: FixedPayloadStore;

  constructor(private readonly collections: ExperimentCollections) {
    this.payloads = new FixedPayloadStore(collections.chunks);
  }

  async createPending(input: CreateExperimentInput): Promise<ExperimentDocument> {
    const now = input.now ?? new Date();
    const metadata = ExperimentMetadataSchema.parse(
      input.metadata,
    ) as ExperimentMetadata;
    const revision = ExperimentRevisionSchema.parse(
      input.revision,
    ) as ExperimentRevision;
    const requests = input.requests.map((request) =>
      ExperimentRequestStateSchema.parse(request),
    ) as ExperimentRequestState[];
    if (revision.memberCount !== requests.length) {
      throw new Error(
        `Revision memberCount ${revision.memberCount} does not match request count ${requests.length}`,
      );
    }

    const identity = {
      projectId: input.projectId,
      experimentId: input.experimentId,
      ownerId: input.experimentExecutionId,
      generation: 1,
    };
    const shell = (payload: FixedPayload<ExperimentRequestState>): object => ({
      _id: input.experimentId,
      experimentId: input.experimentId,
      projectId: input.projectId,
      metadata,
      storageProfileVersion: EXPERIMENT_STORAGE_PROFILE_VERSION,
      stateVersion: 1,
      revision,
      execution: {
        experimentExecutionId: input.experimentExecutionId,
        attemptNumber: 1,
        version: 1,
        requests: payload,
        vectorFingerprint: fingerprintExperimentRequestVector(requests),
        ...experimentSelections(revision),
        handlerSummary: input.handlerSummary ?? {},
        blocking: input.blocking ?? [],
        createdAt: now,
        updatedAt: now,
      },
      createdAt: now,
      updatedAt: now,
    });
    const payload = await this.payloads.prepareRequests({
      identity,
      entries: requests,
      inlineDocument: shell,
      now,
    });
    const document = parseExperiment(shell(payload));
    await this.collections.experiments.updateOne(
      { _id: document._id, projectId: document.projectId } as Document,
      { $setOnInsert: document } as Document,
      { upsert: true },
    );
    const raw: unknown = await this.collections.experiments.findOne({
      _id: document._id,
      projectId: document.projectId,
    } as Document);
    if (!raw) {
      throw new Error(`Experiment ${document.experimentId} was not persisted`);
    }
    const persisted = parseExperiment(raw);
    if (
      persisted.projectId !== document.projectId ||
      persisted.execution.experimentExecutionId !==
        document.execution.experimentExecutionId ||
      persisted.execution.vectorFingerprint !==
        document.execution.vectorFingerprint ||
      persisted.revision.experimentRevisionId !==
        document.revision.experimentRevisionId ||
      persisted.revision.revisionNumber !== document.revision.revisionNumber ||
      persisted.revision.membershipFingerprint !==
        document.revision.membershipFingerprint ||
      persisted.revision.definitionFingerprint !==
        document.revision.definitionFingerprint ||
      persisted.storageProfileVersion !== EXPERIMENT_STORAGE_PROFILE_VERSION
    ) {
      throw new Error(
        `Experiment ${document.experimentId} already exists with different immutable identity`,
      );
    }
    return persisted;
  }

  async finalizeCreation(input: {
    projectId: string;
    experimentId: string;
    expectedExperimentExecutionId: string;
    expectedExperimentRevisionId?: string;
    expectedStateVersion: number;
    now?: Date;
  }): Promise<ExperimentDocument | null> {
    const current = await this.getRaw(input.projectId, input.experimentId);
    if (
      !current ||
      (input.expectedExperimentRevisionId !== undefined &&
        current.revision.experimentRevisionId !== input.expectedExperimentRevisionId) ||
      current.execution.experimentExecutionId !==
        input.expectedExperimentExecutionId
    ) {
      return null;
    }
    if (current.finalizedAt) return current;
    if (current.stateVersion !== input.expectedStateVersion) return null;
    await this.payloads.verifyCompleteSet(
      this.executionIdentity(current),
      current.execution.requests,
    );
    const now = input.now ?? new Date();
    const updated = await this.collections.experiments.findOneAndUpdate(
      {
        _id: input.experimentId,
        projectId: input.projectId,
        stateVersion: input.expectedStateVersion,
        ...(input.expectedExperimentRevisionId !== undefined
          ? { "revision.experimentRevisionId": input.expectedExperimentRevisionId } : {}),
        "execution.experimentExecutionId":
          input.expectedExperimentExecutionId,
        finalizedAt: { $exists: false },
      } as Document,
      {
        $set: { finalizedAt: now, updatedAt: now },
        $inc: { stateVersion: 1 },
      } as Document,
      { returnDocument: "after" },
    );
    if (updated) return parseExperiment(updated);
    const raced = await this.getRaw(input.projectId, input.experimentId);
    return raced?.finalizedAt && raced.execution.experimentExecutionId === input.expectedExperimentExecutionId &&
      (!input.expectedExperimentRevisionId || raced.revision.experimentRevisionId === input.expectedExperimentRevisionId)
      ? raced : null;
  }

  async get(
    projectId: string,
    experimentId: string,
  ): Promise<ExperimentDocument | null> {
    const raw: unknown = await this.collections.experiments.findOne({
      _id: experimentId,
      projectId,
      finalizedAt: { $exists: true },
      deletedAt: { $exists: false },
      "lifecycle.phase": {
        $nin: ["deleting", "deleted", "restoring"],
      },
    } as Document);
    return raw ? parseExperiment(raw) : null;
  }

  async getIncludingDeleted(
    projectId: string,
    experimentId: string,
  ): Promise<ExperimentDocument | null> {
    const raw: unknown = await this.collections.experiments.findOne({
      _id: experimentId,
      projectId,
      finalizedAt: { $exists: true },
    } as Document);
    return raw ? parseExperiment(raw) : null;
  }

  async listPage(input: {
    projectId: string;
    limit?: number;
    afterExperimentId?: string;
    includeDeleted?: boolean;
  }): Promise<ExperimentPage> {
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
    const filter: Document = {
      projectId: input.projectId,
      finalizedAt: { $exists: true },
      ...(input.includeDeleted
        ? {}
        : {
            deletedAt: { $exists: false },
            "lifecycle.phase": {
              $nin: ["deleting", "deleted", "restoring"],
            },
          }),
      ...(input.afterExperimentId
        ? { _id: { $gt: input.afterExperimentId } }
        : {}),
    };
    const raw = await this.collections.experiments
      .find(filter)
      .sort({ _id: 1 })
      .limit(limit + 1)
      .toArray();
    const parsed = raw.map(parseExperiment);
    const hasMore = parsed.length > limit;
    const experiments = parsed.slice(0, limit);
    return {
      experiments,
      ...(hasMore
        ? { nextCursor: experiments.at(-1)?.experimentId }
        : {}),
    };
  }

  async getExecution(input: {
    projectId: string;
    experimentId: string;
    experimentExecutionId: string;
    includeDeleted?: boolean;
  }): Promise<ExperimentExecution | null> {
    const experiment = input.includeDeleted
      ? await this.getIncludingDeleted(input.projectId, input.experimentId)
      : await this.get(input.projectId, input.experimentId);
    // Archived attempts have the same visibility as their parent Experiment.
    if (!experiment) return null;
    if (
      experiment.execution.experimentExecutionId ===
      input.experimentExecutionId
    ) {
      return experiment.execution;
    }
    const raw: unknown = await this.collections.executions.findOne({
      _id: input.experimentExecutionId,
      experimentExecutionId: input.experimentExecutionId,
      projectId: input.projectId,
      experimentId: input.experimentId,
    } as Document);
    return raw ? parseHistory(raw) : null;
  }

  async readExecutionRequests(input: {
    projectId: string;
    experimentId: string;
    experimentExecutionId: string;
    includeDeleted?: boolean;
    /** Refuse an oversized descriptor before reading any referenced chunks. */
    maxEntries?: number;
  }): Promise<ExperimentRequestState[] | null> {
    const experiment = input.includeDeleted
      ? await this.getIncludingDeleted(input.projectId, input.experimentId)
      : await this.get(input.projectId, input.experimentId);
    const execution =
      experiment?.execution.experimentExecutionId ===
      input.experimentExecutionId
        ? experiment.execution
        : await this.getExecution(input);
    if (!execution) return null;
    const entries = await this.payloads.readRequests(
      {
        projectId: input.projectId,
        experimentId: input.experimentId,
        ownerId: execution.experimentExecutionId,
        generation: execution.attemptNumber,
      },
      execution.requests,
      input.maxEntries,
    );
    if (input.maxEntries !== undefined && fingerprintExperimentRequestVector(entries) !== execution.vectorFingerprint) {
      throw new Error("Experiment execution vector fingerprint mismatch");
    }
    return entries;
  }

  /**
   * Yield verified request/run pairs from the exact published current or archived execution.
   * Pages contain at most `pageSize` pairs (capped at 1,024). A missing or inconsistent
   * vector throws before the first page; a verified empty vector yields nothing.
   */
  async *iterateExecutionRequestPages(input: {
    projectId: string;
    experimentId: string;
    experimentExecutionId: string;
  }, pageSize: number, includeTaxonomyOutcome = false): AsyncIterable<readonly Pick<ExperimentRequestState, "requestId" | "runId" | "taxonomyOutcome">[]> {
    const execution = await this.getExecution(input);
    if (!execution || execution.experimentExecutionId !== input.experimentExecutionId) {
      throw new Error(`Experiment execution ${input.experimentExecutionId} not found`);
    }
    yield* this.payloads.iterateRequestPages({
      projectId: input.projectId,
      experimentId: input.experimentId,
      ownerId: input.experimentExecutionId,
      generation: execution.attemptNumber,
    }, execution.requests, execution.vectorFingerprint, pageSize, includeTaxonomyOutcome);
  }

  async listExecutionHistory(input: {
    projectId: string;
    experimentId: string;
    limit?: number;
  }): Promise<ExperimentExecutionHistoryDocument[]> {
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
    const raw = await this.collections.executions
      .find({
        projectId: input.projectId,
        experimentId: input.experimentId,
      } as Document)
      .sort({ attemptNumber: -1 })
      .limit(limit)
      .toArray();
    return raw.map(parseHistory);
  }

  async claimHandler(input: HandlerGeneration & {
    expectedExecutionVersion: number;
    renewable?: boolean;
    now?: Date;
  }): Promise<ExperimentDocument | null> {
    const now = input.now ?? new Date();
    const path = `execution.handlerSummary.${input.handlerId}`;
    const updated = await this.collections.experiments.findOneAndUpdate(
      {
        ...generationFilter(input),
        "execution.version": input.expectedExecutionVersion,
        [`${path}.status`]: "queued",
      } as Document,
      {
        $set: {
          [path]: {
            status: "processing",
            version: input.handlerVersion,
            claimToken: input.claimToken,
            updatedAt: now,
            ...(input.renewable ? { leaseExpiresAt: new Date(now.getTime() + PROCESSING_LEASE_MS) } : {}),
          },
          "execution.startedAt": now,
          "execution.updatedAt": now,
          updatedAt: now,
        },
        $inc: { "execution.version": 1, stateVersion: 1 },
      } as Document,
      { returnDocument: "after" },
    );
    return updated ? parseExperiment(updated) : null;
  }

  /** Renewal does not change the execution version or resurrect an expired generation. */
  async renewHandlerLease(input: HandlerGeneration, expiresAt: Date, now = new Date()): Promise<boolean> {
    const path = `execution.handlerSummary.${input.handlerId}`;
    const result = await this.collections.experiments.updateOne({
      ...generationFilter(input),
      [`${path}.status`]: "processing",
      [`${path}.leaseExpiresAt`]: { $gt: now },
    }, { $max: { [`${path}.leaseExpiresAt`]: expiresAt } });
    return result.matchedCount === 1;
  }

  /** The new queued generation is durable even if the coordinator dies before sending its notice. */
  async requeueExpiredHandler(input: Omit<HandlerGeneration, "claimToken"> & {
    claimToken?: string;
    expectedExecutionVersion: number;
    nextClaimToken: string;
    now?: Date;
  }): Promise<ExperimentDocument | null> {
    if (!input.nextClaimToken || input.nextClaimToken === input.claimToken) {
      throw new Error("Lease recovery requires a fresh claim token");
    }
    const now = input.now ?? new Date();
    const path = `execution.handlerSummary.${input.handlerId}`;
    const expiry = { [`${path}.leaseExpiresAt`]: { $lte: now } };
    // Only the built-in readout opts pre-upgrade rows into this policy. A
    // custom handler without a lease has not agreed to periodic renewal.
    const expiredGeneration = input.handlerId === "pp-readout" ? {
      $or: [expiry, {
        [`${path}.leaseExpiresAt`]: { $exists: false },
        [`${path}.updatedAt`]: { $lte: new Date(now.getTime() - PROCESSING_LEASE_MS) },
      }],
    } : expiry;
    const updated = await this.collections.experiments.findOneAndUpdate({
      ...generationFilter({ ...input, claimToken: input.claimToken ?? "" }),
      [`${path}.claimToken`]: input.claimToken ?? { $exists: false },
      "execution.version": input.expectedExecutionVersion,
      [`${path}.status`]: "processing",
      ...expiredGeneration,
    }, {
      $set: {
        [path]: { status: "queued", version: input.handlerVersion, claimToken: input.nextClaimToken, updatedAt: now },
        "execution.updatedAt": now, updatedAt: now,
      },
      $inc: { "execution.version": 1, stateVersion: 1 },
    }, { returnDocument: "after" });
    return updated ? parseExperiment(updated) : null;
  }

  async completeHandler(input: HandlerGeneration & {
    expectedExecutionVersion: number;
    status: Extract<ExperimentHandlerStatus, "done" | "failed">;
    error?: string;
    report?: ExperimentReportReference;
    now?: Date;
  }): Promise<ExperimentDocument | null> {
    const now = input.now ?? new Date();
    const path = `execution.handlerSummary.${input.handlerId}`;
    const updated = await this.collections.experiments.findOneAndUpdate(
      {
        ...generationFilter(input),
        "execution.version": input.expectedExecutionVersion,
        [`${path}.status`]: "processing",
        $or: [
          { [`${path}.leaseExpiresAt`]: { $exists: false } },
          { [`${path}.leaseExpiresAt`]: { $gt: now } },
        ],
      } as Document,
      {
        $set: {
          [path]: {
            status: input.status,
            version: input.handlerVersion,
            claimToken: input.claimToken,
            updatedAt: now,
            ...(input.error ? { error: input.error } : {}),
            ...(input.report ? { reportId: input.report.reportId } : {}),
          },
          "execution.updatedAt": now,
          "execution.finishedAt": now,
          ...(input.report ? { "execution.report": input.report } : {}),
          updatedAt: now,
        },
        $inc: { "execution.version": 1, stateVersion: 1 },
      } as Document,
      { returnDocument: "after" },
    );
    return updated ? parseExperiment(updated) : null;
  }

  async updateReportTemplateSummaries(input: {
    projectId: string;
    experimentId: string;
    experimentExecutionId: string;
    expectedExecutionVersion: number;
    summaries: Record<string, ExperimentTemplateReportSummary>;
    previousSummaries: Record<string, ExperimentTemplateReportSummary>;
    overflow?: number | null;
    now?: Date;
  }): Promise<ExperimentDocument | null> {
    const now = input.now ?? new Date();
    const summaries = ExperimentReportTemplatesSchema.parse(input.summaries);
    if (input.overflow != null && (!Number.isSafeInteger(input.overflow) || input.overflow <= 64)) {
      throw new Error("Report template overflow requires more than 64 candidates");
    }
    // Write only changed slots. In particular, never overwrite a heartbeat
    // on a processing sibling: renewal does not advance execution.version.
    const set: Document = { "execution.updatedAt": now, updatedAt: now };
    const unset: Document = {};
    for (const [id, summary] of Object.entries(summaries)) {
      assertHandlerId(id);
      if (fingerprintExperimentPayload(summary) !== fingerprintExperimentPayload(input.previousSummaries[id] ?? null)) {
        set[`execution.reportTemplates.${id}`] = summary;
      }
    }
    for (const id of Object.keys(input.previousSummaries)) {
      if (!(id in summaries)) {
        assertHandlerId(id);
        unset[`execution.reportTemplates.${id}`] = "";
      }
    }
    if (input.overflow === null) unset["execution.reportTemplateOverflow"] = "";
    else if (input.overflow !== undefined) set["execution.reportTemplateOverflow"] = input.overflow;
    const updated = await this.collections.experiments.findOneAndUpdate(
      {
        _id: input.experimentId,
        projectId: input.projectId,
        "execution.experimentExecutionId": input.experimentExecutionId,
        "execution.version": input.expectedExecutionVersion,
        "execution.frozenAt": { $exists: false },
        "execution.rollover": { $exists: false },
        "lifecycle.phase": {
          $nin: ["deleting", "deleted", "restoring"],
        },
      } as Document,
      {
        $set: set,
        ...(Object.keys(unset).length ? { $unset: unset } : {}),
        $inc: { "execution.version": 1, stateVersion: 1 },
      } as Document,
      { returnDocument: "after" },
    );
    return updated ? parseExperiment(updated) : null;
  }

  async claimReportTemplate(input: ExperimentTemplateClaim & {
    expectedExecutionVersion: number;
    now?: Date;
  }): Promise<ExperimentDocument | null> {
    const now = input.now ?? new Date();
    const path = `execution.reportTemplates.${input.templateId}`;
    const updated = await this.collections.experiments.findOneAndUpdate(
      {
        ...templateClaimFilter(input, "queued"),
        "execution.version": input.expectedExecutionVersion,
      } as Document,
      {
        $set: {
          [`${path}.status`]: "processing",
          [`${path}.leaseExpiresAt`]: new Date(now.getTime() + PROCESSING_LEASE_MS),
          [`${path}.updatedAt`]: now,
          "execution.updatedAt": now,
          updatedAt: now,
        },
        $inc: { "execution.version": 1, stateVersion: 1 },
      } as Document,
      { returnDocument: "after" },
    );
    return updated ? parseExperiment(updated) : null;
  }

  async renewReportTemplateLease(input: ExperimentTemplateClaim, expiresAt: Date, now = new Date()): Promise<boolean> {
    const lease = `execution.reportTemplates.${input.templateId}.leaseExpiresAt`;
    const result = await this.collections.experiments.updateOne(
      { ...templateClaimFilter(input, "processing"), [lease]: { $gt: now } },
      { $max: { [lease]: expiresAt } });
    return result.matchedCount === 1;
  }

  /** A heartbeat can win without incrementing execution.version, so the CAS
   * must match the observed expiry as well as the version and old generation. */
  async requeueExpiredReportTemplate(input: ExperimentTemplateClaim & {
    expectedExecutionVersion: number; nextClaimToken: string; leaseExpiresAt?: Date; now: Date;
  }): Promise<ExperimentDocument | null> {
    const path = `execution.reportTemplates.${input.templateId}`;
    if (input.nextClaimToken === input.claimToken) throw new Error("Recovery requires a fresh template claim token");
    if (input.leaseExpiresAt && input.leaseExpiresAt > input.now) return null;
    const updated = await this.collections.experiments.findOneAndUpdate({
      ...templateClaimFilter(input, "processing"), "execution.version": input.expectedExecutionVersion,
      [`${path}.leaseExpiresAt`]: input.leaseExpiresAt ?? { $exists: false },
      ...(!input.leaseExpiresAt ? { [`${path}.updatedAt`]: { $lte: new Date(input.now.getTime() - PROCESSING_LEASE_MS) } } : {}),
    }, {
      $set: { [`${path}.status`]: "queued", [`${path}.claimToken`]: input.nextClaimToken, [`${path}.updatedAt`]: input.now,
        "execution.updatedAt": input.now, updatedAt: input.now },
      $unset: { [`${path}.leaseExpiresAt`]: "" }, $inc: { "execution.version": 1, stateVersion: 1 },
    }, { returnDocument: "after" });
    return updated ? parseExperiment(updated) : null;
  }

  async completeReportTemplate(input: ExperimentTemplateClaim & {
    expectedExecutionVersion: number;
    status: "done" | "failed" | "unavailable";
    error?: string;
    now?: Date;
  }): Promise<ExperimentDocument | null> {
    assertHandlerId(input.templateId);
    const now = input.now ?? new Date();
    const path = `execution.reportTemplates.${input.templateId}`;
    const updated = await this.collections.experiments.findOneAndUpdate(
      {
        ...templateClaimFilter(input, "processing"),
        "execution.version": input.expectedExecutionVersion,
        [`${path}.leaseExpiresAt`]: { $gt: now },
      } as Document,
      {
        $set: {
          [`${path}.status`]: input.status,
          [`${path}.updatedAt`]: now,
          [`${path}.report.updatedAt`]: now,
          ...(input.error ? { [`${path}.error`]: input.error.slice(0, 2048) } : {}),
          "execution.updatedAt": now,
          updatedAt: now,
        },
        $unset: { [`${path}.leaseExpiresAt`]: "" },
        $inc: { "execution.version": 1, stateVersion: 1 },
      } as Document,
      { returnDocument: "after" },
    );
    return updated ? parseExperiment(updated) : null;
  }

  async freezeCurrent(input: {
    projectId: string;
    experimentId: string;
    experimentExecutionId: string;
    expectedExecutionVersion: number;
    now?: Date;
  }): Promise<ExperimentDocument | null> {
    const now = input.now ?? new Date();
    const updated = await this.collections.experiments.findOneAndUpdate(
      {
        _id: input.experimentId,
        projectId: input.projectId,
        "execution.experimentExecutionId":
          input.experimentExecutionId,
        "execution.version": input.expectedExecutionVersion,
        "execution.frozenAt": { $exists: false },
        "execution.rollover": { $exists: false },
        "execution.requestStateUpdate": { $exists: false },
        "lifecycle.phase": {
          $nin: ["deleting", "deleted", "restoring"],
        },
      } as Document,
      {
        $set: {
          "execution.frozenAt": now,
          "execution.updatedAt": now,
          updatedAt: now,
        },
        $inc: { "execution.version": 1, stateVersion: 1 },
      } as Document,
      { returnDocument: "after" },
    );
    return updated ? parseExperiment(updated) : null;
  }

  async casUpdateRequestStates(input: {
    projectId: string;
    experimentId: string;
    experimentExecutionId: string;
    expectedExecutionVersion: number;
    updateId: string;
    requests: readonly ExperimentRequestState[];
    now?: Date;
  }): Promise<ExperimentRequestStateUpdateResult> {
    if (input.updateId.trim().length === 0 || input.updateId.length > 200) {
      return {
        status: "invariant",
        message: "Request-state updateId must contain 1-200 characters",
      };
    }
    let requests: ExperimentRequestState[];
    try {
      requests = input.requests.map((request) =>
        ExperimentRequestStateSchema.parse(request),
      ) as ExperimentRequestState[];
    } catch (error) {
      return {
        status: "invariant",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (
      new Set(requests.map((request) => request.requestId)).size !==
      requests.length
    ) {
      return {
        status: "invariant",
        message: "Request-state update contains duplicate request ids",
      };
    }
    const nextPayloadFingerprint = fingerprintExperimentPayload(requests);
    const nextVectorFingerprint =
      fingerprintExperimentRequestVector(requests);
    let experiment = await this.getRaw(input.projectId, input.experimentId);
    if (!experiment) return { status: "stale", reason: "experiment" };
    if (
      experiment.execution.experimentExecutionId !==
      input.experimentExecutionId
    ) {
      return { status: "stale", reason: "execution" };
    }
    if (experiment.execution.frozenAt) {
      return { status: "stale", reason: "frozen" };
    }
    if (
      experiment.execution.vectorFingerprint !== nextVectorFingerprint ||
      experiment.execution.requests.entryCount !== requests.length
    ) {
      return {
        status: "invariant",
        message:
          "Request-state update cannot change the immutable request/run vector",
      };
    }

    const activeClaim = experiment.execution.requestStateUpdate;
    if (activeClaim) {
      if (activeClaim.updateId !== input.updateId) {
        return {
          status: "contention",
          activeUpdateId: activeClaim.updateId,
        };
      }
      if (
        activeClaim.nextPayloadFingerprint !== nextPayloadFingerprint ||
        activeClaim.expectedPayloadFingerprint !==
          experiment.execution.requests.payloadFingerprint
      ) {
        return {
          status: "invariant",
          message: "Retried request-state update does not match its claim",
        };
      }
      if (
        experiment.execution.version !==
        input.expectedExecutionVersion + 1
      ) {
        return { status: "stale", reason: "version" };
      }
    } else {
      if (
        experiment.execution.version !== input.expectedExecutionVersion
      ) {
        return { status: "stale", reason: "version" };
      }
      const claimedAt = input.now ?? new Date();
      let claimed: ExperimentDocument | null;
      try {
        claimed = await this.collections.experiments.findOneAndUpdate(
          {
            _id: input.experimentId,
            projectId: input.projectId,
            "execution.experimentExecutionId":
              input.experimentExecutionId,
            "execution.version": input.expectedExecutionVersion,
            "execution.frozenAt": { $exists: false },
            "execution.rollover": { $exists: false },
            "execution.requestStateUpdate": { $exists: false },
          } as Document,
          {
            $set: {
              "execution.requestStateUpdate": {
                updateId: input.updateId,
                expectedPayloadFingerprint:
                  experiment.execution.requests.payloadFingerprint,
                nextPayloadFingerprint,
                claimedAt,
              },
              "execution.updatedAt": claimedAt,
              updatedAt: claimedAt,
            },
            $inc: { "execution.version": 1, stateVersion: 1 },
          } as Document,
          { returnDocument: "after" },
        );
      } catch (error) {
        return {
          status: "partial-failure",
          updateId: input.updateId,
          updatedChunkIds: [],
          message: error instanceof Error ? error.message : String(error),
          retryable: true,
        };
      }
      if (!claimed) {
        const raced = await this.getRaw(
          input.projectId,
          input.experimentId,
        );
        if (raced?.execution.frozenAt) {
          return { status: "stale", reason: "frozen" };
        }
        if (raced?.execution.requestStateUpdate) {
          return {
            status: "contention",
            activeUpdateId:
              raced.execution.requestStateUpdate.updateId,
          };
        }
        return { status: "stale", reason: "version" };
      }
      experiment = parseExperiment(claimed);
    }

    const payloadResult = await this.payloads.casUpdateRequests({
      identity: this.executionIdentity(experiment),
      payload: experiment.execution.requests,
      entries: requests,
      now: input.now,
    });
    if (payloadResult.status !== "applied") {
      if (
        payloadResult.status !== "partial-failure" &&
        payloadResult.updatedChunkIds.length === 0
      ) {
        try {
          await this.abortRequestStateUpdate(experiment, input.updateId);
        } catch (error) {
          return {
            status: "partial-failure",
            updateId: input.updateId,
            updatedChunkIds: [],
            message: error instanceof Error ? error.message : String(error),
            retryable: true,
          };
        }
      }
      if (payloadResult.status === "invariant") {
        return {
          status: "invariant",
          message: payloadResult.message,
        };
      }
      if (payloadResult.status === "stale") {
        return { status: "stale", reason: "version" };
      }
      return {
        status: "partial-failure",
        updateId: input.updateId,
        updatedChunkIds: payloadResult.updatedChunkIds,
        message: payloadResult.message,
        retryable: true,
      };
    }

    const now = input.now ?? new Date();
    try {
      const finalized = await this.collections.experiments.findOneAndUpdate(
        {
          _id: input.experimentId,
          projectId: input.projectId,
          "execution.experimentExecutionId":
            input.experimentExecutionId,
          "execution.version": input.expectedExecutionVersion + 1,
          "execution.frozenAt": { $exists: false },
          "execution.requestStateUpdate.updateId": input.updateId,
        } as Document,
        {
          $set: {
            "execution.requests": payloadResult.payload,
            "execution.updatedAt": now,
            updatedAt: now,
          },
          $unset: { "execution.requestStateUpdate": "" },
          $inc: { "execution.version": 1, stateVersion: 1 },
        } as Document,
        { returnDocument: "after" },
      );
      if (!finalized) {
        return {
          status: "partial-failure",
          updateId: input.updateId,
          updatedChunkIds: payloadResult.updatedChunkIds,
          message: "Request-state payload updated but root publication CAS failed",
          retryable: true,
        };
      }
      return {
        status: "applied",
        experiment: parseExperiment(finalized),
        requests,
      };
    } catch (error) {
      return {
        status: "partial-failure",
        updateId: input.updateId,
        updatedChunkIds: payloadResult.updatedChunkIds,
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      };
    }
  }

  async archiveCurrent(input: {
    projectId: string;
    experimentId: string;
    experimentExecutionId: string;
    now?: Date;
  }): Promise<ExperimentExecutionHistoryDocument | null> {
    const experiment = await this.getRaw(input.projectId, input.experimentId);
    if (
      !experiment ||
      experiment.execution.experimentExecutionId !==
        input.experimentExecutionId ||
      !experiment.execution.frozenAt
    ) {
      return null;
    }
    return this.archive(experiment, input.now ?? new Date());
  }

  async rollover(input: RolloverExperimentInput): Promise<ExperimentDocument | null> {
    const experiment = await this.getRaw(input.projectId, input.experimentId);
    if (
      !experiment ||
      experiment.execution.experimentExecutionId !==
        input.expectedExperimentExecutionId ||
      experiment.execution.version !== input.expectedExecutionVersion ||
      experiment.execution.frozenAt ||
      experiment.execution.requestStateUpdate
    ) {
      return null;
    }
    const now = input.now ?? new Date();
    const requests = input.requests.map((request) =>
      ExperimentRequestStateSchema.parse(request),
    ) as ExperimentRequestState[];
    const generation = experiment.execution.attemptNumber + 1;
    const payload = await this.payloads.prepareRequests({
      identity: {
        projectId: input.projectId,
        experimentId: input.experimentId,
        ownerId: input.nextExperimentExecutionId,
        generation,
      },
      entries: requests,
      inlineDocument: (candidate) => ({
        ...experiment,
        execution: this.nextExecution(
          experiment.execution,
          input.nextExperimentExecutionId,
          candidate,
          requests,
          now,
        ),
      }),
      now,
    });
    const nextExecution = this.nextExecution(
      experiment.execution,
      input.nextExperimentExecutionId,
      payload,
      requests,
      now,
    );
    // Prepare while writable, then freeze and journal the exact successor in ONE
    // CAS. A crash before it leaves the source writable; after it repair owns the
    // stored successor. A bare freeze (e.g. deletion) never authorizes rollover.
    const claimed = await this.collections.experiments.findOneAndUpdate(
      {
        _id: input.experimentId,
        projectId: input.projectId,
        "execution.experimentExecutionId":
          input.expectedExperimentExecutionId,
        "execution.version": input.expectedExecutionVersion,
        "execution.frozenAt": { $exists: false },
        "execution.requestStateUpdate": { $exists: false },
        "execution.rollover": { $exists: false },
        lifecycle: { $exists: false },
        deletedAt: { $exists: false },
      } as Document,
      {
        $set: {
          "execution.frozenAt": now,
          "execution.rollover": {
            nextExecution,
            reason: input.reason,
            claimedAt: now,
          },
          "execution.updatedAt": now,
          updatedAt: now,
        },
        $inc: { "execution.version": 1, stateVersion: 1 },
      } as Document,
      { returnDocument: "after" },
    );
    if (!claimed) {
      if (payload.storage === "chunked") {
        await this.discardLosingRollover(input, payload);
      }
      return null;
    }
    const repaired = await this.repairRollover(input.projectId, input.experimentId);
    return repaired?.execution.experimentExecutionId === input.nextExperimentExecutionId ? repaired : null;
  }

  /** Only a definitive lost CAS is eligible for cleanup, never an ambiguous write failure.
   * A concurrent replay can prepare the same operation's chunks: prove the source
   * moved on without naming this successor before deleting anything. */
  private async discardLosingRollover(
    input: Pick<RolloverExperimentInput, "projectId" | "experimentId" | "expectedExperimentExecutionId" | "expectedExecutionVersion" | "nextExperimentExecutionId">,
    payload: FixedPayload<ExperimentRequestState>,
  ): Promise<void> {
    const projection = { _id: 1 };
    const supersededVersion = await this.collections.experiments.findOne({
      _id: input.experimentId, projectId: input.projectId,
      "execution.experimentExecutionId": input.expectedExperimentExecutionId,
      "execution.version": { $gt: input.expectedExecutionVersion },
      "execution.rollover.nextExecution.experimentExecutionId": { $ne: input.nextExperimentExecutionId },
    } as Document, { projection });
    const otherSuccessor = supersededVersion || await this.collections.executions.findOne({
      _id: input.expectedExperimentExecutionId, projectId: input.projectId, experimentId: input.experimentId,
      supersededByExperimentExecutionId: { $exists: true, $ne: input.nextExperimentExecutionId },
    }, { projection });
    if (otherSuccessor) await this.payloads.discardUnpublished(payload);
  }

  async retryCurrent(input: Omit<RolloverExperimentInput, "requests" | "reason">): Promise<ExperimentDocument | null> {
    const experiment = await this.getRaw(input.projectId, input.experimentId);
    if (
      !experiment ||
      experiment.execution.experimentExecutionId !==
        input.expectedExperimentExecutionId
    ) {
      return null;
    }

    const requests = await this.payloads.readRequests(
      this.executionIdentity(experiment),
      experiment.execution.requests,
    );
    return this.rollover({ ...input, requests, reason: "retry" });
  }

  async replaceMembership(
    input: ReplaceExperimentMembershipInput,
  ): Promise<ExperimentDocument | null> {
    const experiment = await this.getRaw(input.projectId, input.experimentId);
    if (!experiment || experiment.membershipCleanup) return null;
    const selections = experimentSelections(experiment.revision);
    if (input.clearBaseline) delete selections.baseline;
    if (input.selectionEdit?.type === "baseline") selections.baseline = input.selectionEdit.baseline;
    if (input.selectionEdit?.type === "taxonomy") selections.taxonomy = experimentSelections(input.selectionEdit).taxonomy;
    const canonicalRequests = input.requests.map(request => ExperimentRequestStateSchema.parse(request)) as ExperimentRequestState[];
    // Definition edits retain the exact order. A new pin cannot inherit an old member selection.
    if (input.selectionEdit?.type === "taxonomy") {
      for (const request of canonicalRequests) delete request.taxonomyOutcome;
    }
    if (!input.selectionEdit) canonicalRequests.sort((left, right) => left.requestId.localeCompare(right.requestId));
    const membershipFingerprint =
      fingerprintExperimentRequestVector(canonicalRequests);
    const nextRevision = ExperimentRevisionSchema.parse({
      experimentRevisionId: input.nextExperimentRevisionId,
      revisionNumber: input.expectedRevisionNumber + 1,
      memberCount: canonicalRequests.length,
      membershipFingerprint,
      reportTemplateIds: experiment.revision.reportTemplateIds,
      definitionFingerprint: fingerprintExperimentPayload({
        metadata: experiment.metadata,
        requestIds: canonicalRequests.map(({ requestId }) => requestId),
        reportTemplateIds: experiment.revision.reportTemplateIds,
        ...selections,
      }),
      ...selections,
      createdAt: input.now ?? new Date(),
    }) as ExperimentRevision;

    const existingClaim = experiment.execution.rollover;
    if (existingClaim?.reason === "membership") {
      if (
        existingClaim.nextRevision?.experimentRevisionId !==
          nextRevision.experimentRevisionId ||
        existingClaim.nextRevision.membershipFingerprint !==
          nextRevision.membershipFingerprint ||
        existingClaim.nextExecution.experimentExecutionId !==
          input.nextExperimentExecutionId
      ) {
        return null;
      }

      return input.deferPublication
        ? experiment
        : this.repairRollover(input.projectId, input.experimentId);
    }
    if (
      experiment.revision.experimentRevisionId !==
        input.expectedExperimentRevisionId ||
      experiment.revision.revisionNumber !== input.expectedRevisionNumber ||
      experiment.execution.experimentExecutionId !==
        input.expectedExperimentExecutionId ||
      experiment.execution.version !== input.expectedExecutionVersion
    ) {
      return null;
    }

    const now = input.now ?? new Date();
    const payload = await this.payloads.prepareRequests({
      identity: {
        projectId: input.projectId,
        experimentId: input.experimentId,
        ownerId: input.nextExperimentExecutionId,
        generation: 1,
      },
      entries: canonicalRequests,
      inlineDocument: (candidate) => ({
        ...experiment,
        revision: nextRevision,
        execution: this.membershipExecution(
          input.nextExperimentExecutionId,
          candidate,
          canonicalRequests,
          now,
          selections,
        ),
      }),
      now,
    });
    const nextExecution = this.membershipExecution(
      input.nextExperimentExecutionId,
      payload,
      canonicalRequests,
      now,
      selections,
    );
    const claimed = await this.collections.experiments.findOneAndUpdate(
      {
        _id: input.experimentId,
        projectId: input.projectId,
        "revision.experimentRevisionId":
          input.expectedExperimentRevisionId,
        "revision.revisionNumber": input.expectedRevisionNumber,
        membershipCleanup: { $exists: false },
        "execution.experimentExecutionId":
          input.expectedExperimentExecutionId,
        "execution.version": input.expectedExecutionVersion,
        "execution.frozenAt": { $exists: false },
        "execution.requestStateUpdate": { $exists: false },
        lifecycle: { $exists: false },
        deletedAt: { $exists: false },
        "execution.rollover": { $exists: false },
      } as Document,
      {
        $set: {
          "execution.frozenAt": now,
          "execution.rollover": {
            nextExecution,
            nextRevision,
            reason: input.selectionEdit?.type ?? "membership",
            ...(input.nativeAddition && { nativeAddition: input.nativeAddition }),
            ...(input.membershipFence !== undefined ? { membershipFence: input.membershipFence } : {}),
            claimedAt: now,
          },
          "execution.updatedAt": now,
          updatedAt: now,
        },
        $inc: { "execution.version": 1, stateVersion: 1 },
      } as Document,
      { returnDocument: "after" },
    );
    if (!claimed) {
      if (payload.storage === "chunked") await this.discardLosingRollover(input, payload);
      return null;
    }
    if (input.deferPublication) return parseExperiment(claimed);
    const repaired = await this.repairRollover(input.projectId, input.experimentId);
    return repaired?.execution.experimentExecutionId === input.nextExperimentExecutionId ? repaired : null;
  }

  async replaceReportTemplates(
    input: ReplaceExperimentReportTemplatesInput,
  ): Promise<ExperimentDocument | null> {
    const experiment = await this.getRaw(input.projectId, input.experimentId);
    if (!experiment) return null;
    const reportTemplateIds = [...new Set(input.reportTemplateIds)].sort();
    if (
      comparable(reportTemplateIds) ===
      comparable(experiment.revision.reportTemplateIds)
    ) {
      return experiment;
    }
    if (
      experiment.revision.experimentRevisionId !==
        input.expectedExperimentRevisionId ||
      experiment.revision.revisionNumber !== input.expectedRevisionNumber ||
      experiment.execution.experimentExecutionId !==
        input.expectedExperimentExecutionId ||
      experiment.execution.version !== input.expectedExecutionVersion ||
      experiment.execution.rollover
    ) {
      return null;
    }
    const requests = await this.payloads.readRequests(
      this.executionIdentity(experiment),
      experiment.execution.requests,
    );
    const now = input.now ?? new Date();
    const nextRevision = ExperimentRevisionSchema.parse({
      experimentRevisionId: input.nextExperimentRevisionId,
      revisionNumber: input.expectedRevisionNumber + 1,
      memberCount: experiment.revision.memberCount,
      membershipFingerprint: experiment.revision.membershipFingerprint,
      reportTemplateIds,
      definitionFingerprint: fingerprintExperimentPayload({
        metadata: experiment.metadata,
        requestIds: requests.map(({ requestId }) => requestId).sort(),
        reportTemplateIds,
        ...experimentSelections(experiment.revision),
      }),
      ...experimentSelections(experiment.revision),
      createdAt: now,
    }) as ExperimentRevision;
    const reusableHandlerSummary: ExperimentExecution["handlerSummary"] =
      experiment.execution.handlerSummary["pp-readout"]?.status === "done"
        ? {
            "pp-readout": experiment.execution.handlerSummary["pp-readout"],
          }
        : {};
    const reusableReportTemplates = Object.fromEntries(
      Object.entries(experiment.execution.reportTemplates).filter(
        ([templateId, summary]) =>
          summary.status === "done" &&
          summary.templateVersionId !== undefined &&
          input.reusableTemplateVersionIds?.[templateId] ===
            summary.templateVersionId,
      ),
    );
    const buildExecution = (
      payload: FixedPayload<ExperimentRequestState>,
    ): ExperimentExecution => ({
      experimentExecutionId: input.nextExperimentExecutionId,
      attemptNumber: 1,
      version: 1,
      requests: payload,
      vectorFingerprint: experiment.execution.vectorFingerprint,
      ...experimentSelections(experiment.revision),
      handlerSummary: reusableHandlerSummary,
      reportTemplates: reusableReportTemplates,
      blocking: [],
      ...(experiment.execution.report
        ? { report: experiment.execution.report }
        : {}),
      createdAt: now,
      updatedAt: now,
    });
    const payload = await this.payloads.prepareRequests({
      identity: {
        projectId: input.projectId,
        experimentId: input.experimentId,
        ownerId: input.nextExperimentExecutionId,
        generation: 1,
      },
      entries: requests,
      inlineDocument: (candidate) => ({
        ...experiment,
        revision: nextRevision,
        execution: buildExecution(candidate),
      }),
      now,
    });
    const nextExecution = buildExecution(payload);
    const claimed = await this.collections.experiments.findOneAndUpdate(
      {
        _id: input.experimentId,
        projectId: input.projectId,
        "revision.experimentRevisionId":
          input.expectedExperimentRevisionId,
        "revision.revisionNumber": input.expectedRevisionNumber,
        "execution.experimentExecutionId":
          input.expectedExperimentExecutionId,
        "execution.version": input.expectedExecutionVersion,
        "execution.rollover": { $exists: false },
      } as Document,
      {
        $set: {
          "execution.frozenAt": now,
          "execution.rollover": {
            nextExecution,
            nextRevision,
            reason: "templates",
            claimedAt: now,
          },
          "execution.updatedAt": now,
          updatedAt: now,
        },
        $inc: { "execution.version": 1, stateVersion: 1 },
      } as Document,
      { returnDocument: "after" },
    );
    if (!claimed) {
      await this.payloads.discardUnpublished(payload);
      return null;
    }
    return this.repairRollover(input.projectId, input.experimentId);
  }

  /** Select exactly one external-claim outcome before starting its multi-document effects. */
  async decideMembership(input: {
    projectId: string; experimentId: string; expectedExperimentExecutionId: string; expectedExecutionVersion: number;
    nextExperimentExecutionId: string; decision: "publish" | "abort";
  }): Promise<boolean> {
    const result = await this.collections.experiments.updateOne({
      _id: input.experimentId, projectId: input.projectId,
      "execution.experimentExecutionId": input.expectedExperimentExecutionId,
      "execution.version": input.expectedExecutionVersion,
      "execution.rollover.reason": "membership",
      "execution.rollover.nextExecution.experimentExecutionId": input.nextExperimentExecutionId,
      "execution.rollover.membershipDecision": { $exists: false },
    }, { $set: { "execution.rollover.membershipDecision": input.decision }, $inc: { stateVersion: 1 } });
    return result.modifiedCount === 1;
  }

  async abortMembershipReplacement(input: {
    projectId: string;
    experimentId: string;
    expectedExperimentExecutionId: string;
    nextExperimentExecutionId: string;
    nextExperimentRevisionId: string;
    expectedExecutionVersion?: number;
    now?: Date;
  }): Promise<ExperimentDocument | null> {
    const experiment = await this.getRaw(input.projectId, input.experimentId);
    const rollover = experiment?.execution.rollover;
    if (
      !experiment ||
      rollover?.reason !== "membership" ||
      rollover.membershipDecision === "publish" ||
      rollover.nextRevision?.experimentRevisionId !==
        input.nextExperimentRevisionId ||
      rollover.nextExecution.experimentExecutionId !==
        input.nextExperimentExecutionId ||
      experiment.execution.experimentExecutionId !==
        input.expectedExperimentExecutionId
    ) {
      return null;
    }

    const now = input.now ?? new Date();
    const updated = await this.collections.experiments.findOneAndUpdate(
      {
        _id: input.experimentId,
        projectId: input.projectId,
        "execution.experimentExecutionId":
          input.expectedExperimentExecutionId,
        "execution.rollover.reason": "membership",
        "execution.rollover.membershipDecision": rollover.membershipDecision ?? { $exists: false },
        ...(input.expectedExecutionVersion !== undefined ? { "execution.version": input.expectedExecutionVersion } : {}),
        "execution.rollover.nextRevision.experimentRevisionId":
          input.nextExperimentRevisionId,
        "execution.rollover.nextExecution.experimentExecutionId":
          input.nextExperimentExecutionId,
      } as Document,
      {
        $set: {
          "execution.updatedAt": now,
          updatedAt: now,
        },
        $unset: {
          "execution.frozenAt": "",
          "execution.rollover": "",
        },
        $inc: { "execution.version": 1, stateVersion: 1 },
      } as Document,
      { returnDocument: "after" },
    );
    if (!updated) return null;
    await this.payloads.discardUnpublished(
      rollover.nextExecution.requests,
    );
    return parseExperiment(updated);
  }

  async discardStale(input: {
    projectId: string;
    experimentId: string;
    experimentExecutionId: string;
    expectedExecutionVersion: number;
    reason: string;
    now?: Date;
  }): Promise<ExperimentDocument | null> {
    const now = input.now ?? new Date();
    const updated = await this.collections.experiments.findOneAndUpdate(
      {
        _id: input.experimentId,
        projectId: input.projectId,
        "execution.experimentExecutionId":
          input.experimentExecutionId,
        "execution.version": input.expectedExecutionVersion,
        "execution.rollover": { $exists: false },
        "execution.discardedAt": { $exists: false },
      } as Document,
      {
        $set: {
          "execution.discardedAt": now,
          "execution.discardReason": input.reason.slice(0, 2_048),
          "execution.updatedAt": now,
          updatedAt: now,
        },
        $inc: { "execution.version": 1, stateVersion: 1 },
      } as Document,
      { returnDocument: "after" },
    );
    return updated ? parseExperiment(updated) : null;
  }

  async repairRollover(
    projectId: string,
    experimentId: string,
    expectedNextExecutionId?: string,
  ): Promise<ExperimentDocument | null> {
    const experiment = await this.getRaw(projectId, experimentId);
    const rollover = experiment?.execution.rollover;
    if (!experiment || !rollover) return experiment;
    if (rollover.membershipDecision === "abort" ||
        (rollover.membershipFence !== undefined && rollover.membershipDecision !== "publish") ||
        (expectedNextExecutionId !== undefined && (rollover.nextExecution.experimentExecutionId !== expectedNextExecutionId ||
          rollover.membershipDecision !== "publish"))) return experiment;
    const next = parseExecution(rollover.nextExecution);
    const nextRevision = rollover.nextRevision
      ? (ExperimentRevisionSchema.parse(
          rollover.nextRevision,
        ) as ExperimentRevision)
      : undefined;
    await this.payloads.verifyCompleteSet(
      {
        projectId,
        experimentId,
        ownerId: next.experimentExecutionId,
        generation: next.attemptNumber,
      },
      next.requests,
    );
    await this.archive(experiment, rollover.claimedAt);
    const now = new Date();
    const updated = await this.collections.experiments.findOneAndUpdate(
      {
        _id: experimentId,
        projectId,
        "execution.experimentExecutionId":
          experiment.execution.experimentExecutionId,
        "execution.rollover.nextExecution.experimentExecutionId":
          next.experimentExecutionId,
      } as Document,
      {
        $set: {
          execution: next,
          ...(nextRevision ? { revision: nextRevision } : {}),
          ...(nextRevision && rollover.membershipDecision === "publish" ? {
            membershipCleanup: {
              previousExecutionId: experiment.execution.experimentExecutionId,
              operationId: rollover.membershipFence === undefined ? nextRevision.experimentRevisionId : next.experimentExecutionId,
              ...(rollover.nativeAddition && { nativeAddition: rollover.nativeAddition }),
            },
          } : {}),
          updatedAt: now,
        },
        $inc: { stateVersion: 1 },
      } as Document,
      { returnDocument: "after" },
    );
    if (updated) return parseExperiment(updated);
    return this.getRaw(projectId, experimentId);
  }

  private async getRaw(
    projectId: string,
    experimentId: string,
  ): Promise<ExperimentDocument | null> {
    const raw: unknown = await this.collections.experiments.findOne({
      _id: experimentId,
      projectId,
    } as Document);
    return raw ? parseExperiment(raw) : null;
  }

  private executionIdentity(experiment: ExperimentDocument) {
    return {
      projectId: experiment.projectId,
      experimentId: experiment.experimentId,
      ownerId: experiment.execution.experimentExecutionId,
      generation: experiment.execution.attemptNumber,
    };
  }

  private nextExecution(
    current: ExperimentExecution,
    experimentExecutionId: string,
    requests: FixedPayload<ExperimentRequestState>,
    entries: ExperimentRequestState[],
    now: Date,
  ): ExperimentExecution {
    return {
      experimentExecutionId,
      attemptNumber: current.attemptNumber + 1,
      version: 1,
      requests,
      vectorFingerprint: fingerprintExperimentRequestVector(entries),
      ...experimentSelections(current),
      handlerSummary: {},
      reportTemplates: {},
      blocking: [],
      createdAt: now,
      updatedAt: now,
    };
  }

  private membershipExecution(
    experimentExecutionId: string,
    requests: FixedPayload<ExperimentRequestState>,
    entries: ExperimentRequestState[],
    now: Date,
    selections: Pick<ExperimentRevision, "baseline" | "taxonomy">,
  ): ExperimentExecution {
    return {
      experimentExecutionId,
      attemptNumber: 1,
      version: 1,
      requests,
      vectorFingerprint: fingerprintExperimentRequestVector(entries),
      ...selections,
      handlerSummary: {},
      reportTemplates: {},
      blocking: [],
      createdAt: now,
      updatedAt: now,
    };
  }

  private async archive(
    experiment: ExperimentDocument,
    archivedAt: Date,
  ): Promise<ExperimentExecutionHistoryDocument> {
    const rollover = experiment.execution.rollover;
    const {
      rollover: _rollover,
      ...execution
    } = experiment.execution;
    const history = parseHistory({
      ...execution,
      _id: execution.experimentExecutionId,
      experimentId: experiment.experimentId,
      projectId: experiment.projectId,
      storageProfileVersion: experiment.storageProfileVersion,
      revision: experiment.revision,
      archivedAt,
      ...(rollover
        ? {
            supersededAt: rollover.claimedAt,
            supersededByExperimentExecutionId:
              rollover.nextExecution.experimentExecutionId,
            supersededReason: rollover.reason,
          }
        : {}),
    });
    await this.collections.executions.updateOne(
      { _id: history._id } as Document,
      { $setOnInsert: history } as Document,
      { upsert: true },
    );
    const raw: unknown = await this.collections.executions.findOne({
      _id: history._id,
    } as Document);
    if (!raw) {
      throw new Error(
        `Experiment execution history ${history._id} was not persisted`,
      );
    }
    const persisted = parseHistory(raw);
    if (comparable(persisted) !== comparable(history)) {
      throw new Error(
        `Experiment execution history ${history._id} is immutable and does not match`,
      );
    }
    return persisted;
  }

  private async abortRequestStateUpdate(
    experiment: ExperimentDocument,
    updateId: string,
  ): Promise<void> {
    await this.collections.experiments.updateOne(
      {
        _id: experiment.experimentId,
        projectId: experiment.projectId,
        "execution.experimentExecutionId":
          experiment.execution.experimentExecutionId,
        "execution.version": experiment.execution.version,
        "execution.requestStateUpdate.updateId": updateId,
      } as Document,
      {
        $unset: { "execution.requestStateUpdate": "" },
        $set: { updatedAt: new Date() },
        $inc: { stateVersion: 1 },
      } as Document,
    );
  }
}
