// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import { deriveTurnsMetric } from "./report-turns.js";

const gate = { kind: "imported-gate", metric_key: "quality", label: "Overall quality" } as const;
const history = (turns: number, passed = true) => Array.from({ length: turns },
  (_, index) => ({ iteration: index + 1, passed: passed && index + 1 === turns }));

/** Multiple trajectory iterations still belong to one imported coding attempt. */
function fixture(histories: unknown[]) {
  const runs = histories.map((source_verdicts, index) => ({
    id: `attempt-${index}`, profileId: "profile", scenarioId: "scenario", status: "Done",
    gates: { quality: { status: "fail", source_verdicts } }, criteria: {},
  }));
  return { imported_results: { runs }, members: runs.flatMap(run => [1, 2].map(iteration => ({
    id: `${run.id}/iteration/${iteration}`, run: { id: run.id,
      profile: { id: run.profileId, label: run.profileId }, scenario: { id: run.scenarioId, label: run.scenarioId } },
  }))) };
}

it("uses the first overall configured gate pass, not criterion maxima, terminal status or ATIF count", () => {
  const source = fixture([history(3), [{ iteration: 2, passed: false }, { iteration: 1, passed: true }], history(2, false)]);
  source.imported_results.runs[0]!.criteria = {
    early: { result: "pass", source_history: [{ iteration: 1, passed: true }, { iteration: 2, passed: false }] },
    later: { result: "pass", source_history: [{ iteration: 2, passed: true }] },
  };
  const before = JSON.stringify(source);
  const result = deriveTurnsMetric(source, gate);
  expect(result.samples.map(sample => [sample.state, sample.value])).toEqual([
    ["available", 3], ["available", 1], ["not-reached", undefined],
  ]);
  expect(result.samples[1]!.first_pass_source_path).toBe('$.imported_results.runs[1].gates["quality"].source_verdicts[1]');
  expect(result.samples[2]).toMatchObject({ observed_through: 2, original_profile_id: "profile" });
  expect(result.samples[2]!.reason).toContain("not a zero");
  expect(result.summaries[0]).toMatchObject({ population: 3, n: 2, not_reached: 1, missing: 0,
    min: 1, max: 3, median: 2, mean: 2, density_state: "too-few-samples" });
  expect(result.samples.every(sample => sample.member_ids.length === 2)).toBe(true);
  expect(JSON.stringify(source)).toBe(before);
});

it("keeps unavailable, malformed and incomplete histories distinct without guessing completions", () => {
  const source = fixture([undefined, [], "invalid", [{ iteration: 1, passed: "true" }],
    [{ iteration: 1, passed: false }, { iteration: 3, passed: true }],
    [{ iteration: 1, passed: false }, { iteration: 1, passed: true }], [{ iteration: 0.5, passed: true }]]);
  const result = deriveTurnsMetric(source, gate);
  expect(result.summaries[0]).toMatchObject({ population: 7, n: 0, missing: 2, invalid: 5, not_reached: 0, density_state: "unavailable" });
  expect(result.samples.every(sample => sample.value === undefined)).toBe(true);
  expect(deriveTurnsMetric(source, { ...gate, kind: "taxonomy" }).samples.every(sample => sample.state === "missing")).toBe(true);
  expect(deriveTurnsMetric(source, undefined).samples[0]!.reason).toContain("headline");
  const inconsistent = fixture([history(2, false)]);
  inconsistent.imported_results.runs[0]!.gates.quality.status = "pass";
  expect(deriveTurnsMetric(inconsistent, gate).samples[0]!.reason).toContain("inconsistent");
});

it("recomputes pooled success-only statistics from unequal original attempt populations", () => {
  const cohorts = [
    { profile: "baseline", values: [1, 1, 2, 2, 2, 2, 2, 3, 3, 3, 4, 4, 4, 4, 8] },
    { profile: "cli", values: [1, 2, 2, 2, 2, 2, 2, 3, 3, 3] },
    { profile: "mcp", values: [1, 2, 2, 2, 4, 5, 6, 9, null] },
  ];
  const attempts = cohorts.flatMap(cohort => cohort.values.map((value, index) => ({
    profile: `${cohort.profile}@${index % 2 + 1}`, history: history(value ?? 2, value !== null),
  })));
  const source = fixture(attempts.map(attempt => attempt.history));
  source.imported_results.runs.forEach((run, index) => { run.profileId = attempts[index]!.profile; });
  source.members.forEach(member => { member.run.profile.id = attempts[Number(member.run.id.split("-")[1])]!.profile; });
  const result = deriveTurnsMetric(source, gate, id => id.split("@")[0]!);
  expect(result.samples).toHaveLength(34);
  expect(result.samples.filter(sample => sample.state === "available")).toHaveLength(33);
  expect(result.summaries.map(summary => [summary.profile_id, summary.n, summary.population, summary.not_reached, summary.median, summary.mean]))
    .toEqual([["baseline", 15, 15, 0, 3, 3], ["cli", 10, 10, 0, 2, 2.2], ["mcp", 8, 9, 1, 3, 3.875]]);
  expect(result.samples.every(sample => sample.original_profile_id.includes("@"))).toBe(true);
});

it("retains singleton/constant cohorts and rejects inconsistent attempt/history ownership", () => {
  expect(deriveTurnsMetric(fixture([history(1)]), gate).summaries[0]).toMatchObject({ n: 1, median: 1, density_state: "constant" });
  expect(deriveTurnsMetric(fixture([history(2), history(2), history(2)]), gate).summaries[0])
    .toMatchObject({ n: 3, median: 2, density_state: "constant" });
  const censored = deriveTurnsMetric(fixture([history(2, false)]), gate).summaries[0]!;
  expect(censored).toMatchObject({ n: 0, population: 1, not_reached: 1, density_state: "unavailable" });
  expect(censored.mean).toBeUndefined();
  expect(censored.median).toBeUndefined();
  const duplicate = fixture([history(1)]);
  duplicate.imported_results.runs.push(structuredClone(duplicate.imported_results.runs[0]!));
  const ambiguous = deriveTurnsMetric(duplicate, gate);
  expect(ambiguous.samples).toHaveLength(1);
  expect(ambiguous.samples[0]!.reason).toContain("Duplicate imported attempt");
  const source = fixture([history(1)]);
  source.imported_results.runs[0]!.profileId = "wrong";
  expect(deriveTurnsMetric(source, gate).samples[0]!.state).toBe("invalid");
  source.members[1]!.run.profile.id = "different";
  expect(() => deriveTurnsMetric(source, gate)).toThrow("conflicting scenario/profile ownership");
});
