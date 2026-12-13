// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { ImportedReportRun } from "taxonomy-engine";
import type { RunState } from "shared";

/** Older partial turns have no marker. Recognize only the loop's recorded terminal errors, not an exhausted gate. */
function legacyInterruption(run: RunState, index: number): boolean {
  const turns = run.turns ?? [];
  const turn = turns[index];
  if (!turn || index !== turns.length - 1 || turn.passed || turn.criteriaResults || run.outcome !== "failed") return false;
  const prefix = `Gate '${turn.gate ?? "select"}' failed: `;
  const error = run.error?.startsWith(prefix) ? run.error.slice(prefix.length) : run.error;
  return ["Coding agent failed", "Snapshot upload failed", "Judge evaluation failed",
    "Judge infrastructure error (evaluation could not run — not a criteria failure)"]
    .some(label => error?.startsWith(`${label} on iteration ${turn.iteration}:`));
}

/** Project actual recorded attempt verdicts; preserve histories and skipped criteria, never infer missing ones. */
export function interactiveAttempt(run: RunState, profileId: string, scenarioId: string): ImportedReportRun {
  const gates: ImportedReportRun["gates"] = {};
  const criteria: ImportedReportRun["criteria"] = {};
  for (const [index, turn] of (run.turns ?? []).entries()) {
    // Scope's documented legacy default is Select; retain the original iteration number.
    const gate = turn.gate ?? "select";
    const previous = gates[gate];
    const history = previous?.source_verdicts as unknown[] | undefined;
    const unavailable = turn.judgmentUnavailable || legacyInterruption(run, index);
    gates[gate] = { status: unavailable ? "unavailable" : turn.passed ? "pass" : "fail",
      source_verdicts: [...(history ?? []), { iteration: turn.iteration, passed: turn.passed,
        ...(unavailable && { judgment_unavailable: true }),
        source_path: `run.turns[${index}]` }] };
    if (unavailable) {
      // Earlier verdicts remain in their histories, not as the affected gate's final criterion values.
      for (const [key, prior] of Object.entries(criteria)) {
        if (key.startsWith(`${gate}/`)) criteria[key] = { result: "unavailable", source_verdicts: prior.source_verdicts };
      }
      continue;
    }
    for (const criterion of turn.criteriaResults ?? []) {
      const key = `${gate}/${criterion.criterionId}`;
      const prior = criteria[key]?.source_verdicts as unknown[] | undefined;
      criteria[key] = {
        result: !criterion.evaluated ? "skipped" : criterion.passed ? "pass" : "fail",
        reason: criterion.feedback,
        source_verdicts: [...(prior ?? []), { ...criterion, iteration: turn.iteration, gate,
          source_path: `run.turns[${index}].criteriaResults` }],
      };
    }
  }
  const timing = run.startedAt && run.finishedAt ? {
    durationMs: new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime(),
    durations: { recordedStartedAt: run.startedAt, recordedFinishedAt: run.finishedAt,
      derivation: "elapsed milliseconds = recorded finishedAt - startedAt; not coding time" },
  } : {};
  const turns = run.turns ?? [];
  const measured = turns.flatMap(turn => turn.tokenUsage ? [turn.tokenUsage.totalTokens] : []);
  // A historical aggregate can cover a single turn; it cannot establish complete coverage of several.
  const partial = turns.length > 1 && measured.length < turns.length && (measured.length > 0 || run.tokenUsage) ? {
    recorded_turns: measured.length, expected_turns: turns.length,
    observed_tokens: run.tokenUsage?.totalTokens ?? measured.reduce((total, tokens) => total + tokens, 0),
  } : undefined;
  return {
    id: run._id, profileId, scenarioId, status: run.status, gates, criteria,
    source_metrics: { ...(partial ? { partial_turn_tokens: partial } : run.tokenUsage ? { tokens: run.tokenUsage.totalTokens } : {}), ...timing },
  };
}
