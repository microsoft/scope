// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { buildRunMetricData, retainMetricSource, summarizeRunMetric } from "./interactive-report-metrics.js";
import type { ReportMember } from "./interactive-report.js";
import { aggregateAttemptTokenUsage } from "./interactive-report-tokens.js";
import { ingestAtifJson } from "./atif/index.js";

/** Separate captured sessions expose inclusive prompt/cache counts and exact call timestamps. */
function tokenMember(id: string, attempt: string, minute: number, prompt = 100, completion = 20) {
  const atif = ingestAtifJson(JSON.stringify({
    schema_version: "ATIF-v1.7", session_id: id, agent: { name: "fixture", version: "1" },
    steps: [{ step_id: 1, source: "agent", message: "done", timestamp: `2026-01-01T00:${String(minute).padStart(2, "0")}:00Z`,
      metrics: { prompt_tokens: prompt, completion_tokens: completion, cached_tokens: prompt / 2 } }],
    final_metrics: { total_prompt_tokens: prompt, total_completion_tokens: completion, total_cached_tokens: prompt / 2 },
  })).atif;
  return { id, run: { id: attempt, profile: { id: "p", label: "P" }, scenario: { id: "s", label: "S" } },
    input: { atif, source: id } } satisfies ReportMember;
}

describe("complete run metric distributions", () => {
  it("uses R-7 quartiles, retains real tails, and declines fabricated small/constant densities", () => {
    const stats = summarizeRunMetric([100, 4, 3, 2, 1]);
    expect(stats).toMatchObject({ n: 5, min: 1, q1: 2, median: 3, q3: 4, max: 100, whisker_low: 1, whisker_high: 4 });
    expect(stats.density).toHaveLength(64);
    expect(stats.density.at(-1)?.value).toBe(100);
    expect(stats.density.every(point => Number.isFinite(point.density))).toBe(true);
    expect(summarizeRunMetric([2, 4])).toMatchObject({ median: 3, density_state: "too-few-samples", density: [] });
    expect(summarizeRunMetric([3, 3, 3])).toMatchObject({ median: 3, density_state: "constant", density: [] });
    expect(summarizeRunMetric([])).toMatchObject({ n: 0, density_state: "unavailable", density: [] });
    expect(() => summarizeRunMetric([Infinity])).toThrow("finite");
    expect(() => summarizeRunMetric([0, Number.MIN_VALUE, Number.MIN_VALUE * 2])).toThrow("numeric precision");
  });

  it("retains each run once across roots, explicitly classifies gaps, and never infers duration aliases", () => {
    const members: ReportMember[] = Array.from({ length: 5 }, (_, index) => ({
      id: `m-${index}`, run: { id: `r-${index}`, scenario: { id: "s", label: "Scenario" }, profile: { id: "p", label: "Profile" } },
      input: { kind: "invalid", root: "input", source: `source-${index}`, error: "No ATIF needed for imported metric" },
    }));
    members.push({ ...members[0], id: "second-root" });
    const sources = [
      { tokens: 100, durations: { codingSeconds: 0, evaluationSeconds: 30 } },
      { tokens: 200, durations: { coding: 15 } },
      { tokens: 300, durations: { codingSeconds: -1 } },
      { tokens: "unknown", durations: { codingSeconds: null } },
      { tokens: retainMetricSource(Infinity), durations: { codingSeconds: 3 } },
    ];
    const data = buildRunMetricData(members, members.slice(0, 5).map((member, index) => ({
      id: member.run.id, profileId: "p", scenarioId: "s", status: "Done", gates: {}, criteria: {}, source_metrics: sources[index],
    })));
    const seconds = data.samples.filter(sample => sample.metric_id === "coding_seconds");
    expect(seconds.map(sample => sample.state)).toEqual(["available", "missing", "invalid", "missing", "available"]);
    expect(seconds[0]).toMatchObject({ value: 0, member_ids: ["m-0", "second-root"], source_path: "results.durations.codingSeconds" });
    expect(data.summaries.find(summary => summary.metric_id === "coding_seconds"))
      .toMatchObject({ n: 2, population: 5, missing: 2, invalid: 1, median: 1.5 });
    expect(data.samples).toHaveLength(10);
    expect(JSON.stringify(data)).toContain('"non_finite_number":"Infinity"');
  });

  it("keeps explicit attempt elapsed milliseconds distinct from coding seconds and counts attempts, not iterations", () => {
    const members: ReportMember[] = [0, 1, 2].map(index => ({
      id: `m-${index}`, run: { id: index < 2 ? "attempt-a" : "attempt-b",
        scenario: { id: "s", label: "S" }, profile: { id: "p", label: "P" } },
      input: { kind: "invalid", root: "input", source: `iteration-${index}`, error: "Artifact unavailable" },
    }));
    const data = buildRunMetricData(members, ["attempt-a", "attempt-b"].map((id, index) => ({
      id, profileId: "p", scenarioId: "s", status: "done", gates: {}, criteria: {},
      source_metrics: { durationMs: index ? null : 1250 },
    })));
    const elapsed = data.samples.filter(item => item.metric_id === "elapsed_seconds");
    expect(elapsed).toHaveLength(2);
    expect(elapsed[0]).toMatchObject({ value: 1.25, source_value: 1250, source_path: "attempt.durationMs", member_ids: ["m-0", "m-1"] });
    expect(data.summaries.find(item => item.metric_id === "elapsed_seconds")).toMatchObject({ n: 1, population: 2, missing: 1 });
    expect(data.samples.filter(item => item.metric_id === "coding_seconds").every(item => item.state === "missing")).toBe(true);
  });

  it("uses disjoint session prompt plus completion once per attempt without adding cached input again", () => {
    const members = [tokenMember("session-a", "attempt", 1), tokenMember("session-b", "attempt", 2, 200, 40)];
    const usage = aggregateAttemptTokenUsage(members, "session-local/prompt-includes-cached");
    expect(usage).toMatchObject({ state: "complete", total_tokens: 360, observed_tokens: 360, recorded_trajectories: 2 });
    const data = buildRunMetricData(members, [{
      id: "attempt", profileId: "p", scenarioId: "s", status: "done", gates: {}, criteria: {},
      source_metrics: { token_usage: usage },
    }]);
    expect(data.samples.find(sample => sample.metric_id === "total_tokens"))
      .toMatchObject({ state: "available", value: 360, member_ids: ["session-a", "session-b"],
        source_path: "source_metrics.token_usage.total_tokens", source_value: usage });
    expect(data.summaries.find(summary => summary.metric_id === "total_tokens")).toMatchObject({ n: 1, population: 1, median: 360 });
  });

  it("retains a partial attempt subtotal but excludes it from complete medians and ignores incomplete native counters", () => {
    const complete = tokenMember("complete", "complete-attempt", 1);
    const partial = tokenMember("partial", "partial-attempt", 2);
    const missing: ReportMember = { ...partial, id: "missing", input: { kind: "invalid", root: "missing", source: "missing", error: "HTTP 404" } };
    const usage = aggregateAttemptTokenUsage([partial, missing], "session-local/prompt-includes-cached");
    expect(usage).toMatchObject({ state: "partial", observed_tokens: 120, expected_trajectories: 2, recorded_trajectories: 1 });
    expect(usage.total_tokens).toBeUndefined();
    const data = buildRunMetricData([complete, partial, missing], [complete, partial].map(member => ({
      id: member.run.id, profileId: "p", scenarioId: "s", status: "done", gates: {}, criteria: {},
      source_metrics: { tokens: 999, token_usage: member === partial ? usage
        : aggregateAttemptTokenUsage([member], "session-local/prompt-includes-cached") },
    })));
    const samples = data.samples.filter(sample => sample.metric_id === "total_tokens");
    expect(samples.map(sample => [sample.state, sample.value])).toEqual([["available", 120], ["partial", undefined]]);
    expect(data.summaries.find(summary => summary.metric_id === "total_tokens"))
      .toMatchObject({ n: 1, population: 2, partial: 1, median: 120 });
  });

  it("refuses duplicate/cumulative sessions, overlapping exports and unreconciled counters", () => {
    const first = tokenMember("first", "attempt", 1);
    const duplicate = { ...first, id: "duplicate" };
    expect(aggregateAttemptTokenUsage([first, duplicate], "session-local/prompt-includes-cached"))
      .toMatchObject({ state: "invalid", reason: expect.stringContaining("Repeated session") });
    const overlapping = tokenMember("other-session", "attempt", 1);
    expect(aggregateAttemptTokenUsage([first, overlapping], "session-local/prompt-includes-cached"))
      .toMatchObject({ state: "invalid", reason: expect.stringContaining("overlap") });
    const corrupt = { ...first, input: { ...first.input, atif: { ...first.input.atif,
      final_metrics: { ...first.input.atif.final_metrics, total_prompt_tokens: 101 } } } };
    expect(aggregateAttemptTokenUsage([corrupt], "session-local/prompt-includes-cached").state).toBe("invalid");
    const cumulative = { ...first, input: { ...first.input, atif: { ...first.input.atif, continued_trajectory_ref: "previous" } } };
    expect(aggregateAttemptTokenUsage([cumulative], "session-local/prompt-includes-cached").state).toBe("invalid");
  });
});
