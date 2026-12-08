// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import { completionByTurn, completionSeriesStyles, integratedCompletionLift } from "./report-completion.js";
import { reportProfilePresentation } from "./report-comparison.js";
import { deriveTurnsMetric } from "./report-turns.js";

const gate = { kind: "imported-gate", metric_key: "quality", label: "Overall configured quality" } as const;
const history = (turns: number, pass = true) => Array.from({ length: turns },
  (_, index) => ({ iteration: index + 1, passed: pass && index + 1 === turns }));

/** Snapshot turns are independent copies, so inconsistent sources can be tested explicitly. */
function fixture(histories: unknown[], budgets = histories.map(() => 10)) {
  const runs = histories.map((source_verdicts, index) => ({
    id: `attempt-${index}`, profileId: `profile-${index % 2}`, scenarioId: "scenario", status: "failed",
    gates: { quality: { status: "fail", source_verdicts } }, criteria: {},
  }));
  return { imported_results: { runs }, members: runs.flatMap(run => [1, 2].map(turn => ({
    id: `${run.id}/${turn}`, run: { id: run.id, profile: { id: run.profileId, label: run.profileId },
      scenario: { id: run.scenarioId, label: run.scenarioId } },
  }))), provenance: { source_snapshot: { requests: runs.map((run, index) => ({
    request: { _id: `request-${index}`, maxIterations: budgets[index] },
    attempts: [{ _id: run.id, requestId: `request-${index}`, status: "done", outcome: "failed",
      finishedAt: "2026-11-02T10:20:29.526Z", turns: Array.isArray(histories[index])
        ? histories[index].map((turn: unknown): Record<string, unknown> => ({
          ...(turn && typeof turn === "object" ? turn : {}), gate: "quality" })) : [] }],
  })) } } };
}

it("uses the first overall configured gate pass rather than criterion maxima or later regression", () => {
  const source = fixture([history(3), [{ iteration: 2, passed: false }, { iteration: 1, passed: true }]]);
  source.imported_results.runs[0]!.criteria = {
    early: { result: "pass", source_history: [{ iteration: 1, passed: true }, { iteration: 2, passed: false }] },
    later: { result: "pass", source_history: [{ iteration: 2, passed: true }] },
  };
  const before = JSON.stringify(source);
  const samples = deriveTurnsMetric(source, gate).samples;
  const curve = completionByTurn(source, samples, gate);
  expect(curve.horizon).toBe(10);
  expect(curve.series.map(series => series.points.slice(0, 3).map(point => point.completed))).toEqual([[0, 0, 1], [1, 1, 1]]);
  expect(curve.series.every(series => series.points.every(point => point.denominator === 1))).toBe(true);
  expect(curve.attempts).toHaveLength(2);
  expect(JSON.stringify(source)).toBe(before);
});

it("retains confirmed terminal failures through a common configured budget without inventing executed turns", () => {
  const source = fixture([history(8), history(2, false), history(3)], [20, 20, 10]);
  const samples = deriveTurnsMetric(source, gate, () => "pooled").samples;
  const curve = completionByTurn(source, samples, gate);
  expect(curve).toMatchObject({ horizon: 10, horizon_basis: "common configured budget", population: 3, known: 3, unknown: 0 });
  expect(curve.configured_budgets).toEqual([10, 20]);
  const series = curve.series[0]!;
  expect(series).toMatchObject({ denominator: 3, population: 3, terminal_failures: 1, observed_noncompleters: 0 });
  expect(series.points.map(point => point.completed)).toEqual([0, 0, 1, 1, 1, 1, 1, 2, 2, 2]);
  expect(series.points[9]!.completed_ids).toEqual(["attempt-0", "attempt-2"]);
  expect(curve.attempts[1]!.value).toBeUndefined();
  expect(curve.attempts[1]).toMatchObject({ observed_through: 2, configured_budget: 20,
    snapshot_path: "$.provenance.source_snapshot.requests[1].attempts[0]",
    budget_source_path: "$.provenance.source_snapshot.requests[1].request.maxIterations", terminal_failure: true });
  expect(samples[1]!.state).toBe("not-reached");
  expect(samples[1]!.observed_through).toBe(2);
  // Nested membership is an explicit association even if the redundant requestId is absent.
  delete (source.provenance.source_snapshot.requests[0]!.attempts[0] as { requestId?: string }).requestId;
  expect(completionByTurn(source, samples, gate).horizon).toBe(10);
});

it("restricts open, unconfirmed or inconsistent noncompletion to observed support, never terminal-status guessing", () => {
  for (const change of ["processing", "missing-finished", "history-conflict", "missing-budget", "no-snapshot"] as const) {
    const source = fixture([history(8), history(2, false)]);
    const attempt = source.provenance.source_snapshot.requests[1]!.attempts[0]!;
    if (change === "processing") attempt.status = "processing";
    if (change === "missing-finished") attempt.finishedAt = "";
    if (change === "history-conflict") attempt.turns[1]!.passed = true;
    if (change === "missing-budget") source.provenance.source_snapshot.requests[1]!.request.maxIterations = 0;
    const samples = deriveTurnsMetric(source, gate).samples;
    const curve = completionByTurn(change === "no-snapshot" ? {} : source, samples, gate);
    expect(curve.horizon).toBe(2);
    expect(curve.restricted_by_open_history).toBe(true);
    expect(curve.attempts[1]!.terminal_failure).toBe(false);
    expect(curve.series[1]!.points.map(point => [point.completed, point.denominator])).toEqual([[0, 1], [0, 1]]);
  }
});

it("makes missing/invalid histories and contradictory budgets unknown, with exact partial-coverage denominators", () => {
  const source = fixture([history(2), undefined, [{ iteration: 2, passed: false }], history(4)], [10, 10, 10, 3]);
  const curve = completionByTurn(source, deriveTurnsMetric(source, gate, () => "pooled").samples, gate);
  expect(curve).toMatchObject({ horizon: 10, population: 4, known: 1, unknown: 3 });
  expect(curve.series[0]).toMatchObject({ denominator: 1, missing: 1, invalid: 2, unknown: 3 });
  expect(curve.series[0]!.points[1]).toMatchObject({ completed: 1, denominator: 1, population: 4, rate: 1 });
  const missing = fixture([undefined, []]);
  expect(completionByTurn(missing, deriveTurnsMetric(missing, gate).samples, gate)).toMatchObject({
    horizon: 0, known: 0, unknown: 2, series: [{ points: [] }, { points: [] }],
  });
  expect(completionByTurn(source, deriveTurnsMetric(source, undefined).samples, undefined).known).toBe(0);
});

it("retains flat-zero, singleton and absent-budget observations without inferring completion or extra support", () => {
  const failures = fixture([history(1, false), history(2, false)], [3, 5]);
  const zero = completionByTurn(failures, deriveTurnsMetric(failures, gate, () => "pooled").samples, gate);
  expect(zero).toMatchObject({ horizon: 3, known: 2, unknown: 0 });
  expect(zero.series[0]!.points.map(point => [point.completed, point.denominator])).toEqual([[0, 2], [0, 2], [0, 2]]);
  const singleton = fixture([history(1)]);
  const observed = completionByTurn({}, deriveTurnsMetric(singleton, gate).samples, gate);
  expect(observed).toMatchObject({ horizon: 1, horizon_basis: "recorded observation horizon" });
  expect(observed.series[0]!.points).toMatchObject([{ turn: 1, completed: 1, denominator: 1, rate: 1 }]);
  // A duplicated or explicitly conflicting source association cannot authorize a longer terminal tail.
  const ambiguous = fixture([history(2, false)]);
  ambiguous.provenance.source_snapshot.requests.push(structuredClone(ambiguous.provenance.source_snapshot.requests[0]!));
  expect(completionByTurn(ambiguous, deriveTurnsMetric(ambiguous, gate).samples, gate).horizon).toBe(2);
  ambiguous.provenance.source_snapshot.requests[0]!.attempts[0]!.requestId = "conflicting-owner";
  ambiguous.provenance.source_snapshot.requests[1]!.attempts[0]!.requestId = "conflicting-owner";
  expect(completionByTurn(ambiguous, deriveTurnsMetric(ambiguous, gate).samples, gate).horizon).toBe(2);
});

it("pools raw unequal attempt populations, filters exact groups, and rejects duplicate/cross-scenario/resource misuse", () => {
  const source = fixture([history(1), history(2), history(2), history(2, false)]);
  const exact = deriveTurnsMetric(source, gate).samples;
  const pooled = deriveTurnsMetric(source, gate, () => "pooled").samples;
  expect(completionByTurn(source, pooled, gate).series[0]!.points[1]).toMatchObject({
    completed: 3, denominator: 4, rate: 0.75,
  });
  expect(completionByTurn(source, exact.filter(sample => sample.profile_id === "profile-0"), gate).series[0]!.points[1])
    .toMatchObject({ completed: 2, denominator: 2, rate: 1 });
  expect(completionByTurn(source, [], gate)).toMatchObject({ horizon: 0, series: [] });
  expect(() => completionByTurn(source, [exact[0]!, exact[0]!], gate)).toThrow("Duplicate completion-curve attempt");
  expect(() => completionByTurn(source, [exact[0]!, { ...exact[1]!, scenario_id: "other" }], gate)).toThrow("one scenario");
  for (const request of source.provenance.source_snapshot.requests) request.request.maxIterations = 10001;
  expect(() => completionByTurn(source, exact, gate)).toThrow("10,000");
});

it("uses distinct solid colors before dash patterns, stable under source ordering and baseline selection", () => {
  const source = { baseline_profile_id: "a1", profiles: [
    { id: "a1", label: "A1", metadata: { resources: [{ ref: "product@r1", params: { mode: "a" } }] } },
    { id: "a2", label: "A2", metadata: { resources: [{ ref: "product@r2", params: { mode: "a" } }] } },
    { id: "b", label: "B", metadata: { resources: [{ ref: "product@r3", params: { mode: "b" } }] } },
  ] };
  const exact = completionSeriesStyles(source, false);
  const pooled = completionSeriesStyles(source, true);
  const projection = reportProfilePresentation(source, true);
  expect(new Set([...exact.values()].map(style => style.color)).size).toBe(3);
  expect(exact.get("a1")!.color).not.toBe(exact.get("b")!.color);
  expect([...exact.values()].every(style => style.dash === "")).toBe(true);
  for (const profile of [source.profiles[0]!, source.profiles[2]!]) {
    expect(pooled.get(projection.identity(profile.id).group.id)!.color).toBe(exact.get(profile.id)!.color);
  }
  const changed = completionSeriesStyles({ profiles: [...source.profiles].reverse(), baseline_profile_id: "b" }, false);
  expect(changed).toEqual(exact);

  // Unequal revision counts must not leave unused colors before introducing dashes.
  const crowded = { baseline_profile_id: "a1", profiles: [...Array.from({ length: 8 }, (_, index) =>
    ({ id: `a${index + 1}`, label: `A${index + 1}`,
      metadata: { resources: [{ ref: `product@r${index + 1}`, params: { mode: "a" } }] } })), source.profiles[2]!] };
  const styles = [...completionSeriesStyles(crowded, false).values()];
  expect(new Set(styles.map(style => style.color)).size).toBe(8);
  expect(styles.filter(style => style.dash === "")).toHaveLength(8);
  expect(styles.every(style => style.color_token.startsWith("--report-series-"))).toBe(true);
  const reused = styles.find(style => style.dash !== "")!;
  expect(styles.some(style => style.dash === "" && style.color === reused.color)).toBe(true);
});

/** Reuse the report's existing context-comparison decision, independent of curve scores. */
const compatible = [
  { profile_id: "profile-0", delta_pp: 0 },
  { profile_id: "profile-1", delta_pp: 0 },
];

it("integrates unequal attempt populations with terminal failures and first passes, without mutating histories", () => {
  // Baseline completes at turn 3; treatment has one turn-5 success and one failure.
  const source = fixture([history(3), history(5), history(3), history(2, false)]);
  const before = JSON.stringify(source);
  const curve = completionByTurn(source, deriveTurnsMetric(source, gate).samples, gate);
  const effects = integratedCompletionLift(curve, "profile-0", compatible);
  expect(effects[0]).toMatchObject({ horizon: 10, score: 0.8, baseline_score: 0.8, delta_pp: 0 });
  expect(effects[1]).toMatchObject({ population: 2, known: 2, score: 0.3, baseline_score: 0.8, delta_pp: -50, verdict: "Drag" });
  // A small fast cohort earns its own rate, not a pooled or mean-of-profiles score.
  const unequal = fixture([history(5), history(3), history(5)]);
  const lift = integratedCompletionLift(completionByTurn(unequal, deriveTurnsMetric(unequal, gate).samples, gate), "profile-0", compatible);
  expect(lift[1]).toMatchObject({ population: 1, known: 1, score: 0.8, baseline_score: 0.6, verdict: "Lift" });
  expect(lift[1]!.delta_pp).toBeCloseTo(20);
  expect(JSON.stringify(source)).toBe(before);
});

it("reduces exactly to the absolute success-rate difference for a one-turn horizon", () => {
  const source = fixture([history(1), history(1, false), history(1), history(1)], [1, 1, 1, 1]);
  const effects = integratedCompletionLift(completionByTurn(source, deriveTurnsMetric(source, gate).samples, gate), "profile-0", compatible);
  expect(effects[1]).toMatchObject({ horizon: 1, score: 0.5, baseline_score: 1, delta_pp: -50, verdict: "Drag" });
  // No completion anywhere is a measured tie, not missing coverage.
  const failures = fixture([history(1, false), history(1, false)], [1, 1]);
  expect(integratedCompletionLift(completionByTurn(failures, deriveTurnsMetric(failures, gate).samples, gate),
    "profile-0", compatible)[1]).toMatchObject({ score: 0, delta_pp: 0, verdict: "No change" });
});

it("does not score unknown histories or incompatible/missing baselines as lift", () => {
  const partial = fixture([history(2), history(1), undefined]);
  const unknown = integratedCompletionLift(completionByTurn(partial, deriveTurnsMetric(partial, gate).samples, gate),
    "profile-0", compatible);
  expect(unknown.every(item => item.delta_pp === null && item.verdict === "Not comparable")).toBe(true);
  expect(unknown[1]!.not_comparable_reason).toContain("unknown, not failures");
  const source = fixture([history(3), history(1)]);
  const curve = completionByTurn(source, deriveTurnsMetric(source, gate).samples, gate);
  expect(integratedCompletionLift(curve, "absent", compatible).every(item => item.delta_pp === null)).toBe(true);
  expect(integratedCompletionLift(curve, "profile-0", [
    compatible[0]!, { profile_id: "profile-1", delta_pp: null, not_comparable_reason: "Different recorded model." },
  ])[1]).toMatchObject({ delta_pp: null, verdict: "Not comparable", not_comparable_reason: "Different recorded model." });
  const unsupported = completionByTurn(source, deriveTurnsMetric(source, undefined).samples, undefined);
  expect(integratedCompletionLift(unsupported, "profile-0", compatible).every(item =>
    item.delta_pp === null && item.score === undefined)).toBe(true);
});

it("uses the same restricted observed horizon and gives final-turn completion nonzero credit", () => {
  const source = fixture([history(3), history(2, false)]);
  // An open no-pass history restricts all comparisons to B=2; no future success is invented.
  source.provenance.source_snapshot.requests[1]!.attempts[0]!.status = "processing";
  const curve = completionByTurn(source, deriveTurnsMetric(source, gate).samples, gate);
  expect(integratedCompletionLift(curve, "profile-0", compatible)[1]).toMatchObject({
    horizon: 2, score: 0, baseline_score: 0, delta_pp: 0,
  });
  const finalTurn = fixture([history(10), history(1, false)]);
  const effects = integratedCompletionLift(completionByTurn(finalTurn, deriveTurnsMetric(finalTurn, gate).samples, gate),
    "profile-0", compatible);
  expect(effects[0]!.score).toBe(0.1);
  expect(effects[1]!.delta_pp).toBe(-10);
});
