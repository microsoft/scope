// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { buildRunMetricData, retainMetricSource, summarizeRunMetric } from "./interactive-report-metrics.js";
import type { ReportMember } from "./interactive-report.js";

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
});
