// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import {
  BlobSizeLimitError, withRetry, type ConversationTurn, type CriteriaDocument,
  type ExperimentRequestState, type ReadoutCounts, type ReadoutRun,
  type RequestDocument, type RunHistoryDocument, type RunState,
} from "shared";
import { clipText, READOUT_LIMITS as L } from "./readout-limits.js";

type Member = Pick<ExperimentRequestState, "requestId" | "runId">;
type ManifestRun = Omit<ReadoutRun, "trajectoryHighlights" | "counts"> & { counts: ReadoutCounts };

/** Detailed evidence is deliberately distinct from the exhaustive, code-owned manifest. */
export interface ExactRunEvidence {
  request: Pick<RequestDocument, "_id" | "scenario" | "gates" | "workerType" | "model" | "profileId" | "profileVersionId">;
  run: Pick<RunState, "_id" | "attemptNumber" | "status" | "outcome" | "result" | "error"> & {
    turns: Pick<ConversationTurn, "iteration" | "gate" | "codingAgentResponse" | "judgeFeedback" | "passed" | "criteriaResults">[];
  };
  criteria: Pick<CriteriaDocument, "id" | "prompt">[];
  trajectories: { iteration: number; trajectory: unknown }[];
}

export interface ExperimentEvidence {
  experimentId: string;
  experimentExecutionId: string;
  /** Exactly one entry per fixed vector position, in stored order. */
  manifest: ManifestRun[];
  /** Only compact, sampled attempt details; never used to count vector members. */
  runs: ExactRunEvidence[];
  truncated: boolean;
  oversizedTrajectories: number;
}

interface EvidenceReader {
  vector(maxEntries: number): Promise<Member[] | null>;
  requests(ids: string[], projection: Record<string, 1>): Promise<RequestDocument[]>;
  history(refs: Member[], projection: Record<string, 1>): Promise<RunHistoryDocument[]>;
  criteria(ids: string[]): Promise<CriteriaDocument[]>;
  trajectory(url: string, maxBytes: number): Promise<unknown>;
}

/** Limit transferred fields even on detailed pages: no logs, snapshots or unrelated agent state. */
function projection(archive: boolean, detailed: boolean): Record<string, 1> {
  const fields = archive ? ["requestId"] : [
    "_id", "scenario.task", "workerType", "model", "profileId", "profileVersionId",
    ...(detailed ? ["scenario.criteria", "gates.gate", "gates.criteria"] : []),
  ];
  const runFields = [
    "_id", "status", "outcome", "turns.passed", "turns.atifUrl",
    "turns.criteriaResults.passed", "turns.criteriaResults.evaluated",
    ...(detailed ? ["attemptNumber", "error", "result", "turns.iteration", "turns.gate",
      "turns.judgeFeedback", "turns.codingAgentResponse", "turns.criteriaResults.criterionId",
      "turns.criteriaResults.feedback"] : []),
  ];
  fields.push(...runFields.map((field) => archive ? field : `run.${field}`));
  return Object.fromEntries(fields.map((field) => [field, 1]));
}

export function emptyCounts(): ReadoutCounts {
  return { turns: 0, passedTurns: 0, recordedTrajectories: 0, criteriaPassed: 0, criteriaFailed: 0, criteriaSkipped: 0 };
}

/** Count all turns/results, never just the sample sent to the model. */
function countAttempt(run: RunState): ReadoutCounts {
  const counts = emptyCounts();
  for (const turn of run.turns ?? []) {
    counts.turns++;
    if (turn.passed) counts.passedTurns++;
    if (turn.atifUrl) counts.recordedTrajectories++;
    for (const result of turn.criteriaResults ?? []) {
      if (!result.evaluated) counts.criteriaSkipped++;
      else if (result.passed) counts.criteriaPassed++;
      else counts.criteriaFailed++;
    }
  }
  return counts;
}

/** Shrink nested ATIF messages/tool results before retaining them; never stringify the raw tree. */
function trajectoryPreview(raw: unknown, evidence: ExperimentEvidence): unknown {
  let remaining = L.trajectoryBytes as number;
  function visit(value: unknown, depth: number): unknown {
    if (depth > 10 || remaining < 32) {
      evidence.truncated = true;
      return null;
    }
    if (value && typeof value === "object") {
      remaining -= 2;
      if (Array.isArray(value)) {
        const kept = [];
        for (const entry of value.slice(0, 5)) {
          if (remaining < 32) break;
          remaining--;
          kept.push(visit(entry, depth + 1));
        }
        if (kept.length !== value.length) evidence.truncated = true;
        return kept;
      }
      const object = value as Record<string, unknown>;
      // Prioritize native ATIF steps and their observations over optional metadata.
      const keys = Object.keys(object);
      const ordered = [...new Set(["steps", "observation", "results", ...keys])].filter((key) => Object.hasOwn(object, key));
      const kept: [string, unknown][] = [];
      for (const key of ordered.slice(0, 12)) {
        const keyBytes = Buffer.byteLength(JSON.stringify(key)) + 2;
        if (keyBytes > 160 || remaining - keyBytes < 32) continue;
        remaining -= keyBytes;
        kept.push([key, visit(object[key], depth + 1)]);
      }
      if (kept.length !== keys.length) evidence.truncated = true;
      return Object.fromEntries(kept);
    }
    let result = value;
    if (typeof value === "string") {
      // Each byte can expand sixfold when a JSON control character is escaped.
      result = clipText(value, Math.min(512, Math.floor((remaining - 2) / 6)));
      if (result !== value) evidence.truncated = true;
    }
    remaining -= Buffer.byteLength(JSON.stringify(result) ?? "null");
    return result;
  }
  return visit(raw, 0);
}

/** A malformed or unrepresentable identity must not be truncated into a different citation. */
function validateId(value: string): string {
  if (!value || Buffer.byteLength(value) > 1024) throw new Error("Readout identity exceeds its size limit or is empty");
  return value;
}

async function sampleAttempt(
  reader: EvidenceReader, evidence: ExperimentEvidence, member: ManifestRun, request: RequestDocument, run: RunState,
): Promise<ExactRunEvidence> {
  function text(value: string, max = 512): string {
    const clipped = clipText(value, max);
    if (clipped !== value) evidence.truncated = true;
    return clipped;
  }
  function take<T>(items: readonly T[], max: number): T[] {
    if (items.length > max) evidence.truncated = true;
    return items.slice(0, max);
  }
  const turns = take(run.turns ?? [], L.turnsPerMember);
  const taskCriteria = take(request.scenario.criteria, L.criteriaPerMember).map(validateId);
  const gates = take(request.gates ?? [], 5).map(({ gate, criteria }) => ({
    gate, criteria: take(criteria, L.criteriaPerMember).map(validateId),
  }));
  const sampledTurns = turns.map((turn) => ({
    iteration: turn.iteration, gate: turn.gate, passed: turn.passed,
    judgeFeedback: text(turn.judgeFeedback ?? ""),
    codingAgentResponse: turn.codingAgentResponse && text(turn.codingAgentResponse),
    criteriaResults: take(turn.criteriaResults ?? [], L.criteriaPerMember).map((result) => ({
      criterionId: validateId(result.criterionId), evaluated: result.evaluated, passed: result.passed,
      feedback: text(result.feedback ?? "", 256),
    })),
  }));
  const criterionIds = take([...new Set([
    ...taskCriteria, ...gates.flatMap((gate) => gate.criteria),
    ...sampledTurns.flatMap((turn) => turn.criteriaResults.map((result) => result.criterionId)),
  ])], L.criteriaPerMember);
  const criteria = criterionIds.length ? await withRetry(() => reader.criteria(criterionIds)) : [];
  const byId = new Map(criteria.map((criterion) => [criterion.id, criterion]));
  const trajectories: ExactRunEvidence["trajectories"] = [];
  // Sequential reads also bound concurrent downloads/decompressions across the whole page.
  for (const turn of take(turns.filter((entry) => entry.atifUrl), L.trajectoriesPerMember)) {
    try {
      const raw = await reader.trajectory(turn.atifUrl!, L.blobBytes);
      trajectories.push({ iteration: turn.iteration, trajectory: trajectoryPreview(raw, evidence) });
    } catch (error) {
      if (!(error instanceof BlobSizeLimitError)) throw error;
      evidence.oversizedTrajectories++;
      evidence.truncated = true;
    }
  }
  return {
    request: {
      _id: member.requestId, workerType: member.workerType, model: member.model,
      profileId: member.profileId, profileVersionId: member.profileVersionId,
      scenario: { task: member.task, criteria: taskCriteria }, gates,
    },
    run: {
      _id: member.runId, attemptNumber: run.attemptNumber, status: run.status, outcome: run.outcome,
      result: run.result && text(run.result), error: run.error && text(run.error), turns: sampledTurns,
    },
    criteria: criterionIds.flatMap((id) => {
      const criterion = byId.get(id);
      return criterion ? [{ id, prompt: text(criterion.prompt) }] : [];
    }),
    trajectories,
  };
}

/** Consume one bounded DB page at a time; the only per-vector allocation retained is compact metadata. */
export async function loadReadoutEvidence(
  { experimentId, experimentExecutionId }: Pick<ExperimentEvidence, "experimentId" | "experimentExecutionId">,
  reader: EvidenceReader,
): Promise<ExperimentEvidence> {
  const refs = await withRetry(() => reader.vector(L.vectorMembers));
  if (!refs?.length) throw new Error(`Missing or empty Experiment vector ${experimentId}/${experimentExecutionId}`);
  if (refs.length > L.vectorMembers) throw new Error("Experiment vector exceeds readout limit");
  if (new Set(refs.map((ref) => ref.requestId)).size !== refs.length) throw new Error("Duplicate request in Experiment vector");
  const evidence: ExperimentEvidence = {
    experimentId, experimentExecutionId, manifest: [], runs: [],
    truncated: refs.length > L.sampledMembers, oversizedTrajectories: 0,
  };
  let manifestBytes = 2;
  for (let offset = 0; offset < refs.length; offset += L.pageMembers) {
    const page = refs.slice(offset, offset + L.pageMembers);
    const detailed = offset < L.sampledMembers;
    const requests = await withRetry(() => reader.requests(page.map((ref) => ref.requestId), projection(false, detailed)));
    const byId = new Map(requests.map((request) => [request._id, request]));
    const archived = page.filter((ref) => byId.get(ref.requestId)?.run?._id !== ref.runId);
    const history = archived.length ? await withRetry(() => reader.history(archived, projection(true, detailed))) : [];
    const byRequest = new Map(history.map((run) => [run.requestId, run]));
    for (const ref of page) {
      const request = byId.get(ref.requestId);
      const run = request?.run?._id === ref.runId ? request.run : byRequest.get(ref.requestId);
      if (!request || !run || run._id !== ref.runId) throw new Error(`Missing exact-vector member ${ref.requestId}/${ref.runId}`);
      const task = clipText(request.scenario.task, 384);
      if (task !== request.scenario.task) evidence.truncated = true;
      const member: ManifestRun = {
        requestId: validateId(ref.requestId), runId: validateId(ref.runId), task, workerType: validateId(request.workerType),
        profileId: request.profileId && validateId(request.profileId),
        profileVersionId: request.profileVersionId && validateId(request.profileVersionId),
        model: request.model && validateId(request.model),
        status: run.status, outcome: run.outcome, counts: countAttempt(run),
      };
      manifestBytes += Buffer.byteLength(JSON.stringify(member)) + 1;
      if (manifestBytes > L.artifactBytes) throw new Error("Exact manifest exceeds structured artifact size limit");
      evidence.manifest.push(member);
      if (evidence.runs.length < L.sampledMembers) {
        evidence.runs.push(await sampleAttempt(reader, evidence, member, request, run));
      }
    }
  }
  return evidence;
}
