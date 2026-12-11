// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { RunState, RequestDocument } from "../types/types.js";
import type { ExperimentTaxonomySelection } from "../experiments/types.js";
import { computeTaskPromptId } from "../task-prompts/task-prompt-id.js";

export type TaxonomyAttempt = Pick<RunState, "_id" | "status" | "outcome" | "error" | "errorCode" |
  "taxonomyTarget" | "taxonomyEvaluation" | "taxonomyNotEvaluable" | "handlerStatus" | "turns">;

/** Readiness uses only exact-attempt metadata; live/retryable producers are not missing evidence. */
export function inspectTaxonomyMember(
  run: TaxonomyAttempt | undefined, live: boolean, pin: ExperimentTaxonomySelection, experimentId: string,
) {
  if (!run) return { state: "missing" } as const;
  const handler = run.handlerStatus?.["pp-taxonomy"];
  if (handler?.status === "done") {
    if (run.taxonomyNotEvaluable?.taxonomyRevisionId === pin.taxonomyRevisionId) {
      return { state: "not-evaluable", reason: run.taxonomyNotEvaluable.reason } as const;
    }
    if (run.taxonomyEvaluation?.taxonomyRevisionId === pin.taxonomyRevisionId) {
      return { state: "completed", ref: run.taxonomyEvaluation } as const;
    }
  }
  const target = run.taxonomyTarget;
  if (handler?.status === "failed" && target?.taxonomyRevisionId === pin.taxonomyRevisionId &&
      target.experimentId === experimentId && handler.taxonomyExecutionId === target.experimentExecutionId) {
    return { state: "runtime-failure", error: handler.error?.slice(0, 2048) } as const;
  }
  const atif = run.handlerStatus?.["pp-atif"];
  if (atif?.status === "failed") return { state: "runtime-failure", error: atif.error?.slice(0, 2048) ?? "ATIF failed" } as const;
  // The scheduler deliberately excludes cancelled paused attempts from post-processing.
  if (run.status === "done" && run.errorCode === "cancelled-while-paused") {
    return { state: "runtime-failure", error: run.error?.slice(0, 2048) ?? "Coding attempt cancelled while paused" } as const;
  }
  // A completed producer without its published result cannot produce one without explicit recovery.
  if (handler?.status === "done" && target?.taxonomyRevisionId === pin.taxonomyRevisionId &&
      target.experimentId === experimentId && handler.taxonomyExecutionId === target.experimentExecutionId) {
    return { state: "missing" } as const;
  }
  if (live) return { state: "pending" } as const;
  return { state: "missing" } as const;
}

/** Group by immutable task and profile-version identities, never one scenario per request. */
export function taxonomyReportRun(
  runId: string, requestId: string,
  request?: Partial<Pick<RequestDocument, "scenario" | "taskPromptId" | "profileId" | "profileVersionId">>,
) {
  const task = request?.scenario?.task;
  return {
    id: runId,
    scenario: { id: request?.taskPromptId ?? (task !== undefined ? computeTaskPromptId(task) : requestId),
      label: task ? task.slice(0, 160) : "Scope scenario", ...(task !== undefined ? { task } : {}) },
    profile: { id: request?.profileVersionId ?? request?.profileId ?? "unprofiled",
      label: request?.profileVersionId ?? request?.profileId ?? "Unprofiled" },
  };
}
