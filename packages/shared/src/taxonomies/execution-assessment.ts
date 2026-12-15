// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { ExperimentTaxonomyOutcome, ExperimentTaxonomySelection } from "../experiments/types.js";
import type { RunState } from "../types/types.js";
import { inspectTaxonomyMember, type TaxonomyAttempt, type TaxonomyAtifHandler } from "./taxonomy-member.js";
import { legacyTaxonomyAssessment } from "./assessment-history.js";

type Attempt = TaxonomyAttempt & Pick<RunState, "taxonomyAssessmentHistory">;

/** Reconciliation makes a single selection from a target's actual publication,
 * not the newest assessment sharing a revision. The caller CASes the execution version. */
export function selectExecutionAssessment(run: Attempt | undefined, pin: ExperimentTaxonomySelection,
  experimentId: string, executionId: string, previous?: ExperimentTaxonomyOutcome,
  atifHandler?: TaxonomyAtifHandler): ExperimentTaxonomyOutcome | undefined {
  const { taxonomyRevisionId } = pin;
  if (previous?.taxonomyRevisionId === taxonomyRevisionId) return previous;
  if (!run) return undefined;
  const exact = run.taxonomyAssessmentHistory?.find(entry => entry.experimentId === experimentId &&
    entry.experimentExecutionId === executionId && entry.taxonomyRevisionId === taxonomyRevisionId);
  if (exact) return { taxonomyRevisionId, assessmentId: exact.assessmentId };
  const inspected = inspectTaxonomyMember(run, true, pin, experimentId, atifHandler);
  if (inspected.state === "completed") {
    const entry = run.taxonomyAssessmentHistory?.find(candidate =>
      candidate.result?.url === inspected.ref.url && candidate.result.contentSha256 === inspected.ref.contentSha256);
    if (entry && !entry.legacy && (run.taxonomyTarget?.experimentId !== experimentId ||
        run.taxonomyTarget.taxonomyRevisionId !== taxonomyRevisionId)) return undefined;
    return { taxonomyRevisionId, assessmentId: (entry ?? legacyTaxonomyAssessment(inspected.ref)).assessmentId };
  }
  if (inspected.state === "not-evaluable" || inspected.state === "runtime-failure") {
    // Baseline-only rollover preserves a still-running producer and its exact original target.
    const entry = run.taxonomyAssessmentHistory?.find(candidate => candidate.experimentId === experimentId &&
      candidate.taxonomyRevisionId === taxonomyRevisionId &&
      candidate.experimentExecutionId === run.taxonomyTarget?.experimentExecutionId &&
      candidate.outcome === (inspected.state === "not-evaluable" ? "not-evaluable" : "failed"));
    if (entry) return { taxonomyRevisionId, assessmentId: entry.assessmentId };
    if (inspected.state === "not-evaluable" && run.taxonomyAssessmentHistory?.some(row =>
      row.taxonomyRevisionId === taxonomyRevisionId && row.outcome === "not-evaluable") &&
      run.taxonomyTarget?.experimentId !== experimentId) return undefined;
    return inspected.state === "not-evaluable"
      ? { taxonomyRevisionId, outcome: "not-evaluable", reason: inspected.reason }
      : { taxonomyRevisionId, outcome: "failed", reason: inspected.error };
  }
  return inspected.state === "missing" ? { taxonomyRevisionId, outcome: "missing" } : undefined;
}

/** Resolve a saved member selection on its exact run. A broken selection cannot
 * silently fall through to a newer result. Legacy unbound executions keep their old read path. */
export function inspectExecutionAssessment(run: Attempt | undefined, live: boolean, pin: ExperimentTaxonomySelection,
  experimentId: string, executionId: string, selected?: ExperimentTaxonomyOutcome,
  atifHandler?: TaxonomyAtifHandler) {
  if (selected && selected.taxonomyRevisionId !== pin.taxonomyRevisionId) throw new Error("Member selection taxonomy mismatch");
  if (selected && "outcome" in selected) {
    if (selected.outcome === "not-evaluable") {
      if (selected.reason !== "no-atif") throw new Error("Unrecognized terminal taxonomy outcome");
      return { state: "not-evaluable", reason: "no-atif" } as const;
    }
    if (selected.outcome === "failed") return { state: "runtime-failure", error: selected.reason } as const;
    return { state: "missing" } as const;
  }
  const active = run?.taxonomyEvaluation;
  const legacy = active ? legacyTaxonomyAssessment(active) : undefined;
  const entry = selected
    ? run?.taxonomyAssessmentHistory?.find(row => row.assessmentId === selected.assessmentId) ??
        (legacy?.assessmentId === selected.assessmentId ? legacy : undefined)
    : run?.taxonomyAssessmentHistory?.find(row => row.experimentId === experimentId && row.experimentExecutionId === executionId &&
        row.taxonomyRevisionId === pin.taxonomyRevisionId);
  if (entry) {
    if (entry.taxonomyRevisionId !== pin.taxonomyRevisionId) throw new Error("Member history taxonomy mismatch");
    if (entry.outcome === "completed" && entry.result?.taxonomyRevisionId === pin.taxonomyRevisionId) {
      return { state: "completed", ref: entry.result, entry } as const;
    }
    if (entry.outcome === "not-evaluable" && entry.reason === "no-atif") return { state: "not-evaluable", reason: "no-atif" } as const;
    if (entry.outcome === "failed") return { state: "runtime-failure", error: entry.reason } as const;
    throw new Error("Selected history entry lacks its pinned result");
  }
  if (selected) throw new Error("Selected assessment not found on exact run");
  if (run?.taxonomyAssessmentHistory?.length) {
    // A compatible generation produced for another consumer requires a recorded selection.
    return live ? { state: "pending" } as const : { state: "missing" } as const;
  }
  return inspectTaxonomyMember(run, live, pin, experimentId, atifHandler);
}
