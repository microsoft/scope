// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { buildInteractiveReport, createHandlerRegistry, createInputIdentity, ingestAtifJson, loadTaxonomy,
  type ReportMember } from "taxonomy-engine";
import { summarizeRunMetric } from "../../../packages/taxonomy-engine/dist/interactive-report-metrics.js";
import { aggregateReportProfiles, completionByTurn, deriveTurnsMetric, integratedCompletionLift } from "./report-aggregation.js";

/** Unequal cohorts, two iterations of one attempt, and incomplete token records. */
async function fixture() {
  const root = new URL("../../../packages/taxonomy-engine/conformance/trajectory-taxonomy-format/valid/", import.meta.url);
  const taxonomy = await loadTaxonomy(fileURLToPath(new URL("taxonomy.yaml", root)), { handlers: createHandlerRegistry() });
  const raw = await readFile(new URL("atif-v17.json", root), "utf8");
  const profiles = ["pin", "old", "a", "b"].map((id, index) => ({ id, label: id, metadata: {
    model: "same-model", instructions: "same-instructions",
    resources: [{ ref: `github-simulator@r${index + 1}`, params: { START_MCP: index > 1 } }],
  } }));
  const attempts = [
    { profile: "pin", values: [10, 20] }, { profile: "old", values: [30] },
    { profile: "a", values: [1] }, { profile: "b", values: [2, 3, 100, 5000, null, -1] },
  ].flatMap(cohort => cohort.values.map((tokens, index) => ({
    id: `${cohort.profile}-${index}`, profileId: cohort.profile, scenarioId: "s", status: "Done",
    gates: { success: { status: index % 2 ? "fail" : "pass" } }, criteria: {},
    source_metrics: { tokens, durationMs: (index + 1) * 1000 },
  })));
  const members: ReportMember[] = attempts.flatMap(attempt =>
    Array.from({ length: attempt.id === "a-0" ? 2 : 1 }, (_, iteration) => ({
      id: `${attempt.id}/iteration-${iteration}`,
      run: { id: attempt.id, profile: { id: attempt.profileId, label: attempt.profileId }, scenario: { id: "s", label: "Scenario" } },
      input: { atif: ingestAtifJson(raw.replace("conformance-v17", `${attempt.id}-${iteration}`)).atif, source: `${attempt.id}-${iteration}` },
    })));
  const report = buildInteractiveReport({ title: "Aggregation", taxonomy, members, profiles, baselineProfileId: "pin",
    directions: { malformed: "lower" }, importedRuns: attempts,
    results: members.map((member, index) => {
      if (member.input.kind === "invalid") throw new Error("Invalid fixture");
      return { run: member.run, results: [{
        schema_version: "scope/taxonomy-evaluation/v1",
        taxonomy: { id: taxonomy.id, version: taxonomy.version, digest: taxonomy.digest },
        element: { id: "malformed", label: taxonomy.elementById.get("malformed")!.label },
        input: createInputIdentity(member.input.atif),
        implementation: { type: "prompt", attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }] },
        status: "succeeded",
        result: index % 2 ? { state: "completed", observed: false } : {
          state: "completed", observed: true, occurrences: [{ evidence: [
            { role: "call", path: "$.steps[1].tool_calls[0]" },
            { role: "issue", path: "$.steps[1].tool_calls[0].extra.scope.input_validation.issues[0]" },
          ] }],
        },
      }] };
    }),
  });
  // Partial attempt subtotals are retained but must never enter complete-token statistics.
  const partial = report.run_metrics.samples.find(sample => sample.metric_id === "total_tokens" && sample.run_id === "b-3")!;
  partial.state = "partial";
  partial.reason = "Only one of two selected sessions captured";
  return report;
}

it("pools original attempts and trajectory verdicts at different grains, retaining every tail and source identity", async () => {
  const source = await fixture();
  const before = JSON.stringify(source);
  const result = aggregateReportProfiles(source, true);
  const report = result.report;
  expect(report.profiles).toHaveLength(2);
  expect(result.projection.groups[0]!.profileIds).toEqual(["pin", "old"]);
  expect(report.baseline_profile_id).toBe(result.projection.identity("old").group.id);
  const pooledId = result.projection.identity("a").group.id;
  const summary = report.run_metrics.summaries.find(item => item.profile_id === pooledId && item.metric_id === "total_tokens")!;
  expect(summary).toMatchObject({ ...summarizeRunMetric([1, 2, 3, 100]), n: 4, population: 7,
    partial: 1, missing: 1, invalid: 1, median: 2.5 });
  expect(summary.outlier_sample_ids).toEqual(source.run_metrics.samples
    .filter(sample => sample.metric_id === "total_tokens" && sample.value === 100).map(sample => sample.id));
  expect(report.run_metrics.samples.filter(sample => sample.profile_id === pooledId && sample.metric_id === "total_tokens"))
    .toHaveLength(7);
  const gate = report.comparisons.find(item => item.profile_id === pooledId && item.kind === "imported-gate")!;
  expect(gate).toMatchObject({ numerator: 4, denominator: 7, population: 7, baseline: { numerator: 2, denominator: 3 } });
  expect(gate.delta_pp).toBeCloseTo(100 * (4 / 7 - 2 / 3));
  const taxonomy = report.comparisons.find(item => item.profile_id === pooledId && item.metric_key === "malformed")!;
  expect(taxonomy.population).toBe(8); // Two trajectories of a-0, but only one imported attempt.
  expect(taxonomy.denominator).toBe(8);
  expect(taxonomy.numerator).toBe(4);
  const behavior = report.aggregates.groups.find(group => group.profile.id === pooledId)!.behaviors
    .find(item => item.element_id === "malformed")!;
  expect(behavior).toMatchObject({ distinct_runs: 4, occurrences: 4, coverage: { total: 8, assessed: 8, negative: 4 } });
  // The merged aggregate contract retains occurrence evidence independently of source attribution.
  expect(behavior.evidence).toEqual(source.aggregates.groups.filter(group => ["a", "b"].includes(group.profile.id))
    .flatMap(group => group.behaviors.find(item => item.element_id === "malformed")!.evidence));
  for (const attribution of behavior.sources) {
    expect(attribution.occurrences).toBe(attribution.evidence.length);
    for (const evidence of attribution.evidence) {
      expect(result.originalMembers.has((evidence as { run_id: string }).run_id)).toBe(true);
    }
  }
  expect(behavior.sources.length).toBeGreaterThan(0);
  expect(report.evaluations).toBe(source.evaluations);
  expect(report.counts).toBe(source.counts);
  expect(JSON.stringify(source)).toBe(before);
  expect(aggregateReportProfiles(source, false).report).toBe(source);
});

it("deduplicates metric attempts without averaging, and rejects conflicting or cross-group ownership", async () => {
  const source = await fixture();
  const original = source.run_metrics.samples.find(sample => sample.run_id === "a-0" && sample.metric_id === "total_tokens")!;
  source.run_metrics.samples.push({ ...original, id: "duplicate-sample", profile_id: "b" });
  const result = aggregateReportProfiles(source, true);
  const retained = result.report.run_metrics.samples.filter(sample => sample.run_id === "a-0" && sample.metric_id === "total_tokens");
  expect(retained).toHaveLength(1);
  expect(retained[0]).toMatchObject({ value: 1, member_ids: original.member_ids,
    original_profile_ids: ["a", "b"], original_sample_ids: [original.id, "duplicate-sample"] });
  source.run_metrics.samples.at(-1)!.value = 2;
  expect(() => aggregateReportProfiles(source, true)).toThrow("Conflicting duplicate");
  source.run_metrics.samples.at(-1)!.value = 1;
  source.run_metrics.samples.at(-1)!.profile_id = "pin";
  expect(() => aggregateReportProfiles(source, true)).toThrow("incompatible component-version groups");
});

it("pools execution contexts descriptively while retaining missing-pin and incomplete-assessment guards", async () => {
  const source = await fixture();
  source.comparison_contexts = { pin: { model: "same", harness: "copilot" }, old: { model: "same", harness: "copilot" },
    a: { model: "one", harness: "claude-code" }, b: { model: "two", harness: "copilot" } };
  const result = aggregateReportProfiles(source, true);
  const pooledId = result.projection.identity("a").group.id;
  const gate = result.report.comparisons.find(item => item.profile_id === pooledId && item.kind === "imported-gate")!;
  expect(gate.delta_pp).toBeCloseTo(100 * (4 / 7 - 2 / 3));
  expect(result.report.methodology.comparability).toContain("not matched-context or causal");
  expect(source.comparison_contexts.a).toEqual({ model: "one", harness: "claude-code" });
  expect(source.comparison_contexts.b).toEqual({ model: "two", harness: "copilot" });
  expect(aggregateReportProfiles(source, false).report).toBe(source);
  expect(result.report.run_metrics.summaries.find(item => item.profile_id === pooledId && item.metric_id === "total_tokens")!.n).toBe(4);
  source.baseline_profile_id = "absent";
  expect(aggregateReportProfiles(source, true).report.comparisons
    .every(item => item.delta_pp === null && item.not_comparable_reason?.includes("original pin is not reselected"))).toBe(true);
  source.baseline_profile_id = "pin";
  source.comparison_contexts = undefined;
  source.members.find(member => member.run.profile.id === "a")!.coverage.find(item => item.element_id === "malformed")!.state = "indeterminate";
  const incomplete = aggregateReportProfiles(source, true).report.comparisons.find(item =>
    item.profile_id === pooledId && item.metric_key === "malformed")!;
  expect(incomplete).toMatchObject({ denominator: 7, population: 8, delta_pp: null, verdict: "Not comparable" });
});

it("integrates pooled original gate histories across contexts instead of averaging profile scores", async () => {
  const source = await fixture();
  const gate = { kind: "imported-gate", metric_key: "success", label: "Success" };
  // The singleton treatment revision passes immediately; its larger sibling is slower and partly fails.
  for (const run of source.imported_results.runs) {
    const success = run.gates.success!.status === "pass";
    const first = run.profileId === "a" ? 1 : run.profileId === "b" ? 3 : 2;
    run.gates.success!.source_verdicts = Array.from({ length: 3 }, (_, index) =>
      ({ iteration: index + 1, passed: success && index + 1 >= first }));
  }
  const integrate = () => {
    const aggregation = aggregateReportProfiles(source, true);
    const samples = deriveTurnsMetric(source, gate, id => aggregation.projection.identity(id).group.id).samples;
    const effects = integratedCompletionLift(completionByTurn(source, samples, gate), aggregation.report.baseline_profile_id,
      aggregation.report.comparisons.filter(item => item.kind === gate.kind && item.metric_key === gate.metric_key));
    return effects.find(item => item.profile_id === aggregation.projection.identity("a").group.id)!;
  };
  expect(integrate()).toMatchObject({ horizon: 3, population: 7, known: 7, baseline_population: 3, verdict: "Drag" });
  expect(integrate().score).toBeCloseTo(2 / 7);
  expect(integrate().baseline_score).toBeCloseTo(4 / 9);
  expect(integrate().delta_pp).toBeCloseTo(100 * (2 / 7 - 4 / 9));

  // Execution contexts are an inspectable mix, not a prohibition on descriptive surface comparisons.
  source.comparison_contexts = { pin: { model: "same" }, old: { model: "same" },
    a: { model: "one" }, b: { model: "two" } };
  expect(integrate().delta_pp).toBeCloseTo(100 * (2 / 7 - 4 / 9));
  expect(integrate().verdict).toBe("Drag");
});
