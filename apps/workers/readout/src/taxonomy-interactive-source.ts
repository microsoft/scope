// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { ImportedReportRun } from "taxonomy-engine";
import type { RunState } from "shared";

/** Project actual recorded attempt verdicts; preserve histories and skipped criteria, never infer missing ones. */
export function interactiveAttempt(run: RunState, profileId: string, scenarioId: string): ImportedReportRun {
  const gates: ImportedReportRun["gates"] = {};
  const criteria: ImportedReportRun["criteria"] = {};
  for (const [index, turn] of (run.turns ?? []).entries()) {
    // Scope's documented legacy default is Select; retain the original iteration number.
    const gate = turn.gate ?? "select";
    const previous = gates[gate];
    const history = previous?.source_verdicts as unknown[] | undefined;
    gates[gate] = { status: turn.passed ? "pass" : "fail",
      source_verdicts: [...(history ?? []), { iteration: turn.iteration, passed: turn.passed,
        source_path: `run.turns[${index}]` }] };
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
  return {
    id: run._id, profileId, scenarioId, status: run.status, gates, criteria,
    source_metrics: { ...(run.tokenUsage ? { tokens: run.tokenUsage.totalTokens } : {}), ...timing },
  };
}
