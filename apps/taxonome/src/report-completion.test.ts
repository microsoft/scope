// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import { completionByTurn, completionSeriesStyles } from "./report-completion.js";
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

it("keeps product hues stable through version aggregation, source ordering and baseline selection", () => {
  const source = { baseline_profile_id: "a1", profiles: [
    { id: "a1", label: "A1", metadata: { resources: [{ ref: "product@r1", params: { mode: "a" } }] } },
    { id: "a2", label: "A2", metadata: { resources: [{ ref: "product@r2", params: { mode: "a" } }] } },
    { id: "b", label: "B", metadata: { resources: [{ ref: "product@r3", params: { mode: "b" } }] } },
  ] };
  const exact = completionSeriesStyles(source, false);
  const pooled = completionSeriesStyles(source, true);
  const projection = reportProfilePresentation(source, true);
  expect(exact.get("a1")!.color).toBe(exact.get("a2")!.color);
  expect(exact.get("a1")!.color).not.toBe(exact.get("b")!.color);
  expect(exact.get("a1")!.dash).not.toBe(exact.get("a2")!.dash);
  for (const profile of source.profiles) {
    expect(pooled.get(projection.identity(profile.id).group.id)!.color).toBe(exact.get(profile.id)!.color);
  }
  const changed = completionSeriesStyles({ profiles: [...source.profiles].reverse(), baseline_profile_id: "b" }, false);
  expect(changed).toEqual(exact);
});
