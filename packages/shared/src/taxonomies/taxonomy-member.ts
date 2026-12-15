// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { RunState, RequestDocument, HandlerServiceDocument } from "../types/types.js";
import type { ExperimentTaxonomySelection } from "../experiments/types.js";
import { computeTaskPromptId } from "../task-prompts/task-prompt-id.js";

export type TaxonomyAttempt = Pick<RunState, "_id" | "status" | "outcome" | "error" | "errorCode" |
  "taxonomyTarget" | "taxonomyEvaluation" | "taxonomyNotEvaluable" | "handlerStatus" | "turns">;

/** Authoritative registration, loaded once for each readiness scan/generation. */
export type TaxonomyAtifHandler = Pick<HandlerServiceDocument, "autoBackfill" | "version">;

/** Readiness uses only exact-attempt metadata; live/retryable producers are not missing evidence. */
export function inspectTaxonomyMember(
  run: TaxonomyAttempt | undefined, live: boolean, pin: ExperimentTaxonomySelection, experimentId: string,
  atifHandler?: TaxonomyAtifHandler,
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
  // The scheduler deliberately excludes cancelled paused attempts from post-processing.
  if (run.status === "done" && run.errorCode === "cancelled-while-paused") {
    return { state: "runtime-failure", error: run.error?.slice(0, 2048) ?? "Coding attempt cancelled while paused" } as const;
  }
  const atif = run.handlerStatus?.["pp-atif"];
  if (atif?.status === "failed") {
    // Missing registration cannot prove that a live failure is final. Unstamped or
    // older auto-backfill attempts remain eligible, while archived attempts cannot rearm.
    if (live && (!atifHandler || (atif.targetVersion ?? 0) > atifHandler.version ||
        atif.version === undefined || (atifHandler.autoBackfill && atif.version < atifHandler.version))) {
      return { state: "pending" } as const;
    }
    return { state: "runtime-failure", error: atif.error?.slice(0, 2048) ?? "ATIF failed" } as const;
  }
  const target = run.taxonomyTarget;
  if (handler?.status === "failed" && target?.taxonomyRevisionId === pin.taxonomyRevisionId &&
      target.experimentId === experimentId && handler.taxonomyExecutionId === target.experimentExecutionId) {
    return { state: "runtime-failure", error: handler.error?.slice(0, 2048) } as const;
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
    scenario: { id: task !== undefined ? computeTaskPromptId(task) : request?.taskPromptId ?? requestId,
      label: task ? task.slice(0, 160) : "Scope scenario", ...(task !== undefined ? { task } : {}) },
    profile: { id: request?.profileVersionId ?? request?.profileId ?? "unprofiled",
      label: request?.profileVersionId ?? request?.profileId ?? "Unprofiled" },
  };
}
