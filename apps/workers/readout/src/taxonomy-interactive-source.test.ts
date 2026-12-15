// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import type { RunState } from "shared";
import { interactiveAttempt } from "./taxonomy-interactive-source.js";
import { buildInteractiveReport, createHandlerRegistry, loadTaxonomy } from "taxonomy-engine";

it("preserves exact verdict histories and separates recorded elapsed duration from coding time", () => {
  const run: RunState = {
    _id: "attempt", attemptNumber: 1, status: "done", outcome: "failed",
    startedAt: new Date("2026-01-01T00:00:00Z"), finishedAt: new Date("2026-01-01T00:00:03Z"),
    tokenUsage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 },
    turns: [false, true].map((passed, index) => ({
      iteration: index + 1, gate: "select", passed, judgeFeedback: "", snapshotUrl: "", timestamp: new Date(0),
      criteriaResults: [{ criterionId: "criterion", passed, feedback: `Recorded verdict ${index + 1}`, evaluated: index === 0 }],
    })),
  };
  const projected = interactiveAttempt(run, "profile@1", "scenario");
  expect(projected.gates.select.source_verdicts).toMatchObject([
    { iteration: 1, passed: false }, { iteration: 2, passed: true },
  ]);
  expect(projected.criteria["select/criterion"]).toMatchObject({ result: "skipped", source_verdicts: [
    { evaluated: true }, { evaluated: false },
  ] });
  expect(projected.source_metrics).toMatchObject({ partial_turn_tokens: { observed_tokens: 10, recorded_turns: 0, expected_turns: 2 }, durationMs: 3000,
    durations: { recordedStartedAt: run.startedAt, recordedFinishedAt: run.finishedAt } });
  expect(projected.source_metrics?.durations).not.toHaveProperty("codingSeconds");
});

it("does not turn absent telemetry or gate verdicts into zero-valued measurements", () => {
  const projected = interactiveAttempt({ _id: "attempt", attemptNumber: 1, status: "done" }, "profile@1", "scenario");
  expect(projected.gates).toEqual({});
  expect(projected.criteria).toEqual({});
  expect(projected.source_metrics).toEqual({});
});

it("keeps historical judged gate-only and pass-through turns but distinguishes a known interruption", () => {
  const turn = { iteration: 1, passed: false, timestamp: new Date(0), judgeFeedback: "", snapshotUrl: "" };
  const run: RunState = { _id: "r", attemptNumber: 1, status: "done", outcome: "failed", turns: [turn] };
  for (const label of ["Coding agent failed", "Snapshot upload failed", "Judge evaluation failed",
    "Judge infrastructure error (evaluation could not run — not a criteria failure)"]) {
    expect(interactiveAttempt({ ...run, error: `${label} on iteration 1: unavailable` }, "p", "s").gates.select.status).toBe("unavailable");
  }
  // A recorded post-judgment timeout also has "failed" outcome but is not a partial turn.
  expect(interactiveAttempt({ ...run, error: "Iteration 1 exceeded timeout" }, "p", "s").gates.select.status).toBe("fail");
  expect(interactiveAttempt({ ...run, turns: [{ ...turn, passed: true }] }, "p", "s").gates.select.status).toBe("pass");
  expect(interactiveAttempt({ ...run, turns: [{ ...turn, judgmentUnavailable: true }] }, "p", "s").gates.select.status).toBe("unavailable");
});

it("excludes interrupted verdicts and partial token totals at the complete-report boundary", async () => {
  const fixture = new URL("../../../../packages/taxonomy-engine/conformance/trajectory-taxonomy-format/valid/taxonomy.yaml", import.meta.url);
  const taxonomy = await loadTaxonomy(fixture.pathname, { handlers: createHandlerRegistry() });
  const usage = { promptTokens: 7, completionTokens: 0, totalTokens: 7 };
  const judged = (passed: boolean) => ({
    passed, iteration: 1, timestamp: new Date(0), snapshotUrl: "snapshot", judgeFeedback: "Returned judgment",
    criteriaResults: [{ criterionId: "c", passed, evaluated: true, feedback: "Recorded verdict" }], tokenUsage: usage,
  });
  const attempts: RunState[] = [
    { _id: "interrupted", status: "done", outcome: "failed", error: "Gate 'select' failed: Coding agent failed on iteration 2: stopped",
      attemptNumber: 1, tokenUsage: usage, turns: [{ ...judged(true), passed: false },
        { iteration: 2, timestamp: new Date(0), judgeFeedback: "", snapshotUrl: "", passed: false }] },
    ...[false, true].map((passed): RunState => ({ _id: passed ? "passed" : "failed", attemptNumber: 1, status: "done",
      outcome: passed ? "succeeded" : "finished", turns: [judged(passed)], tokenUsage: usage })),
  ];
  const profile = { id: "p", label: "P" }, scenario = { id: "s", label: "S" };
  const report = buildInteractiveReport({ taxonomy, title: "Test", profiles: [profile], baselineProfileId: profile.id,
    results: [], members: attempts.map(({ _id: id }) => ({ id, run: { id, profile, scenario },
      input: { kind: "invalid", root: id, source: id, error: "No ATIF" } })),
    importedRuns: attempts.map(run => interactiveAttempt(run, profile.id, scenario.id)) });

  // Both comparisons keep the interrupted attempt in the population, not among judged passes/failures.
  for (const kind of ["imported-gate", "imported-criterion"]) {
    expect(report.comparisons.find(item => item.kind === kind)).toMatchObject({ numerator: 1, denominator: 2,
      population: 3, denominator_refs: ["failed", "passed"], verdict: "Not comparable" });
  }
  const interrupted = report.imported_results.runs[0];
  expect(interrupted.gates.select.source_verdicts).toMatchObject([{ passed: false }, { passed: false }]);
  expect(interrupted.criteria["select/c"].source_verdicts).toMatchObject([{ passed: true }]);
  expect(report.run_metrics.samples.find(sample => sample.metric_id === "total_tokens" && sample.run_id === "interrupted"))
    .toMatchObject({ state: "partial", value: undefined, source_value: { observed_tokens: 7, recorded_turns: 1, expected_turns: 2 } });
  expect(report.run_metrics.summaries.find(summary => summary.metric_id === "total_tokens")).toMatchObject({ n: 2, partial: 1 });
});
