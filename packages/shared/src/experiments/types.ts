// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

export const EXPERIMENT_STORAGE_PROFILE_VERSION = "cosmos-mongo-2mb-v1" as const;
export const EXPERIMENT_REQUEST_BUCKET_ASSIGNMENT_VERSION =
  "sha256-mod-v1" as const;

export type ExperimentStorageProfileVersion =
  typeof EXPERIMENT_STORAGE_PROFILE_VERSION;

export interface InlineFixedPayload<T> {
  storage: "inline";
  entryCount: number;
  payloadFingerprint: string;
  payloadVersion: number;
  entries: T[];
}

export interface ChunkedFixedPayload<T> {
  storage: "chunked";
  entryCount: number;
  payloadFingerprint: string;
  payloadVersion: number;
  assignmentVersion: typeof EXPERIMENT_REQUEST_BUCKET_ASSIGNMENT_VERSION;
  bucketCount: number;
  chunkIds: string[];
}

export type FixedPayload<T> =
  | InlineFixedPayload<T>
  | ChunkedFixedPayload<T>;

export type ExperimentLifecyclePhase =
  | "deleting"
  | "deleted"
  | "restoring";

export type ExperimentLifecycleTargetKind = "request" | "report";

export interface ExperimentLifecycleTarget {
  kind: ExperimentLifecycleTargetKind;
  id: string;
}

export interface ExperimentLifecycleBlocker {
  kind: ExperimentLifecycleTargetKind | "experiment";
  id: string;
  reason: "target-missing" | "target-conflict" | "reconciliation-failed";
  error?: string;
}

export interface ExperimentLifecycleProgress {
  expectedRequests: number;
  completedRequests: number;
  expectedReports: number;
  completedReports: number;
}

export interface ExperimentLifecycleState {
  operationId: string;
  phase: ExperimentLifecyclePhase;
  stateVersion: number;
  targets: FixedPayload<ExperimentRequestState>;
  targetFingerprint: string;
  progress: ExperimentLifecycleProgress;
  blocking: ExperimentLifecycleBlocker[];
  deleteRequestedAt: Date;
  deleteCompletedAt?: Date;
  restoreRequestedAt?: Date;
  /** Explicit restore of a blocked, partially applied delete; untouched targets need a stale-writer fence. */
  undoPartialDelete?: true;
}

export type ExperimentDependencyState =
  | "waiting"
  | "ready"
  | "failed"
  | "blocked";

export interface ExperimentDependencyProjection {
  handlerId: string;
  state: ExperimentDependencyState;
  version?: number;
  updatedAt?: Date;
  error?: string;
}

export type ExperimentBlockerReason =
  | "request-missing"
  | "run-changed"
  | "dependency-not-ready"
  | "dependency-failed"
  | "dependency-blocked";

export interface ExperimentBlocker {
  requestId?: string;
  runId?: string;
  handlerId: string;
  reason: ExperimentBlockerReason;
  error?: string;
}

/** Bounded, nonrecursive leaf stored in an experiment execution request vector. */
export interface ExperimentRequestState {
  requestId: string;
  runId: string;
  /** Write-once assessment selection; not part of the immutable request/run vector identity. */
  taxonomyOutcome?: ExperimentTaxonomyOutcome;
  dependencies: ExperimentDependencyProjection[];
  blockers: ExperimentBlocker[];
}

export type ExperimentTaxonomyOutcome =
  | { taxonomyRevisionId: string; assessmentId: string }
  | { taxonomyRevisionId: string; outcome: "missing" | "not-evaluable" | "failed"; reason?: string };

export interface ExperimentMetadata {
  name: string;
  description?: string;
  createdBy?: string;
}

/** Exact member profile identity, independent of any taxonomy. */
export interface ExperimentBaseline {
  profileId: string;
  profileVersionId: string;
}

export interface ExperimentTaxonomySelection {
  taxonomyRevisionId: string;
  ref: string;
  contentSha256: string;
  /** Read compatibility for snapshots created before baselines became independent. */
  baseline?: ExperimentBaseline;
}

/** Lift the old nested baseline when copying a snapshot. Never mutate archived snapshots. */
export function experimentSelections(snapshot: { taxonomy?: ExperimentTaxonomySelection; baseline?: ExperimentBaseline }) {
  const baseline = snapshot.baseline ?? snapshot.taxonomy?.baseline;
  const taxonomy = snapshot.taxonomy && {
    taxonomyRevisionId: snapshot.taxonomy.taxonomyRevisionId, ref: snapshot.taxonomy.ref, contentSha256: snapshot.taxonomy.contentSha256,
  };
  return { ...(taxonomy && { taxonomy }), ...(baseline && { baseline }) };
}

/** Prerequisites for each output, before inspecting individual member outcomes. */
export function taxonomyOutputEligibility(execution: Pick<ExperimentExecution, "requests" | "taxonomy" | "baseline">) {
  const summary = Boolean(execution.taxonomy && execution.requests.entryCount > 0);
  return { summary, comparison: summary && Boolean(experimentSelections(execution).baseline) };
}

/** A separately versioned complete document; summary JSON/Markdown are independent. */
export type TaxonomyInteractiveArtifact =
  | {
      status: "done";
      schemaVersion: "taxonome/interactive-report/v1";
      generation: string;
      memberCount: number;
      contentIntegrity: { sizeBytes: number; sha256: string };
      jsonUrl: string;
      jsonIntegrity: { sizeBytes: number; sha256: string };
      jsonGeneration?: string;
      partCount?: number;
    }
  | { status: "waiting"; reason: "baseline-required" }
  | { status: "unavailable"; reason: "population-limit"; memberCount: number; limit: number }
  | { status: "failed"; error: string };

export interface ExperimentRevision {
  experimentRevisionId: string;
  revisionNumber: number;
  memberCount: number;
  membershipFingerprint: string;
  reportTemplateIds: string[];
  taxonomy?: ExperimentTaxonomySelection;
  baseline?: ExperimentBaseline;
  definitionFingerprint: string;
  createdAt: Date;
}

export type ExperimentHandlerStatus =
  | "queued"
  | "processing"
  | "done"
  | "failed";

export interface ExperimentHandlerSummary {
  status: ExperimentHandlerStatus;
  version: number;
  claimToken?: string;
  /** Present on renewable processing generations, independently of queue visibility. */
  leaseExpiresAt?: Date;
  /** Winning report candidate. A redelivery can finish exposing it after a crash. */
  reportId?: string;
  updatedAt: Date;
  error?: string;
}

export interface ExperimentRolloverClaim {
  nextExecution: ExperimentExecution;
  nextRevision?: ExperimentRevision;
  /** Request-side anti-replay generation for this membership reservation. */
  membershipFence?: number;
  /** Irreversible decision precedes archive or release of claimed requests. */
  membershipDecision?: "publish" | "abort";
  /** Resolve native additions from the immutable request staging records for this successor. */
  nativeAddition?: string;
  reason: "rollover" | "retry" | "membership" | "templates" | "taxonomy" | "baseline";
  claimedAt: Date;
}

export interface ExperimentRequestStateUpdateClaim {
  updateId: string;
  expectedPayloadFingerprint: string;
  nextPayloadFingerprint: string;
  claimedAt: Date;
}

export interface ExperimentReportReference {
  reportId: string;
  url: string;
  updatedAt: Date;
}

export type ExperimentTemplateReportStatus =
  | "waiting"
  | "not-applicable"
  | "unavailable"
  | "queued"
  | "processing"
  | "done"
  | "failed";

export interface ExperimentTemplateReportBlocker {
  requestId?: string;
  runId?: string;
  runTemplateId?: string;
  reason:
    | "run-template-unused"
    | "run-report-pending"
    | "run-report-failed"
    | "template-unavailable";
  error?: string;
}

export interface ExperimentTemplateReportSummary {
  templateId: string;
  templateVersionId?: string;
  templateVersion?: number;
  templateContentFingerprint?: string;
  source: "always" | "linked" | "selected";
  status: ExperimentTemplateReportStatus;
  claimToken?: string;
  leaseExpiresAt?: Date;
  matchingRunCount: number;
  /** Total blockers, including those omitted from the bounded diagnostic sample. */
  blockerCount?: number;
  blockers: ExperimentTemplateReportBlocker[];
  report?: ExperimentReportReference;
  updatedAt: Date;
  error?: string;
}

export interface ExperimentExecution {
  experimentExecutionId: string;
  attemptNumber: number;
  version: number;
  requests: FixedPayload<ExperimentRequestState>;
  vectorFingerprint: string;
  taxonomy?: ExperimentTaxonomySelection;
  baseline?: ExperimentBaseline;
  handlerSummary: Record<string, ExperimentHandlerSummary>;
  reportTemplates: Record<string, ExperimentTemplateReportSummary>;
  /** Number of distinct candidates when the execution's 64 slots would overflow. */
  reportTemplateOverflow?: number;
  blocking: ExperimentBlocker[];
  report?: ExperimentReportReference;
  taxonomyReadout?: {
    status: "processing" | "done" | "failed";
    claimToken?: string;
    /** Durable generation identity and optional worker lease (older references omit these). */
    vectorFingerprint?: string;
    ownerToken?: string;
    leaseExpiresAt?: Date;
    experimentExecutionId: string;
    taxonomyRevisionId: string;
    jsonUrl?: string;
    markdownUrl?: string;
    jsonIntegrity?: { sizeBytes: number; sha256: string };
    /** Multipart only: pin verified reads to the winning immutable storage tree. */
    jsonGeneration?: string;
    partCount?: number;
    markdownIntegrity?: { sizeBytes: number; sha256: string };
    interactive?: TaxonomyInteractiveArtifact;
    updatedAt: Date;
    error?: string;
  };
  createdAt: Date;
  updatedAt: Date;
  startedAt?: Date;
  finishedAt?: Date;
  frozenAt?: Date;
  discardedAt?: Date;
  discardReason?: string;
  supersededAt?: Date;
  supersededByExperimentExecutionId?: string;
  supersededReason?: ExperimentRolloverClaim["reason"];
  requestStateUpdate?: ExperimentRequestStateUpdateClaim;
  rollover?: ExperimentRolloverClaim;
}

export interface ExperimentDocument {
  _id: string;
  experimentId: string;
  projectId: string;
  metadata: ExperimentMetadata;
  storageProfileVersion: ExperimentStorageProfileVersion;
  stateVersion: number;
  revision: ExperimentRevision;
  execution: ExperimentExecution;
  createdAt: Date;
  updatedAt: Date;
  finalizedAt?: Date;
  deletedAt?: Date;
  lifecycle?: ExperimentLifecycleState;
  /** Compact, post-publication receipt; derive the delta from the old archive and current membership. */
  membershipCleanup?: { previousExecutionId: string; operationId: string; nativeAddition?: string };
}

export interface ExperimentExecutionHistoryDocument
  extends Omit<ExperimentExecution, "rollover"> {
  _id: string;
  experimentId: string;
  projectId: string;
  storageProfileVersion: ExperimentStorageProfileVersion;
  revision: ExperimentRevision;
  archivedAt: Date;
}

export interface ExperimentPage {
  experiments: ExperimentDocument[];
  nextCursor?: string;
}

export type ExperimentRequestStateUpdateResult =
  | {
      status: "applied";
      experiment: ExperimentDocument;
      requests: ExperimentRequestState[];
    }
  | {
      status: "stale";
      reason: "experiment" | "execution" | "version" | "frozen";
    }
  | {
      status: "contention";
      activeUpdateId?: string;
    }
  | {
      status: "invariant";
      message: string;
    }
  | {
      status: "partial-failure";
      updateId: string;
      updatedChunkIds: string[];
      message: string;
      retryable: true;
    };
