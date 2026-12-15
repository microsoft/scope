// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { buildInteractiveReport, compareMeasure, summarizeComparisons, type ReportMeasure, type ReportMember } from "./interactive-report.js";
import { loadTaxonomy } from "./taxonomy.js";
import { ingestAtifJson } from "./atif/index.js";
import { createHandlerRegistry } from "./handlers.js";
import { createInputIdentity } from "./input-identity.js";
import * as identities from "./input-identity.js";
import type { Assessment } from "./assessment.js";
import type { Evaluation } from "./engine.js";
import { freshElementRecord } from "./assessment-reuse.js";

const fixtures = fileURLToPath(new URL("../conformance/trajectory-taxonomy-format/valid/", import.meta.url));

/** Builds unique physical roots while retaining their shared scenario/profile identity. */
async function setup() {
  const taxonomy = await loadTaxonomy(`${fixtures}/taxonomy.yaml`, { handlers: createHandlerRegistry() });
  const raw = await readFile(`${fixtures}/atif-v17.json`, "utf8");
  const members: ReportMember[] = [];
  for (let index = 0; index < 7; index++) {
    const loaded = ingestAtifJson(raw.replace("conformance-v17", `trajectory-${index}`));
    members.push({
      id: `member-${index}`,
      run: { id: `run-${index}`, scenario: { id: "scenario", label: "Scenario" }, profile: { id: "profile", label: "Profile" } },
      input: { atif: loaded.atif, source: `root-${index}`, atif_provenance: loaded.provenance },
    });
  }
  function evaluation(index: number, result: Assessment, elementId = "malformed"): Evaluation {
    const input = members[index].input;
    if (input.kind === "invalid") throw new Error("test fixture must be valid");
    const element = taxonomy.elementById.get(elementId)!;
    return {
      schema_version: "scope/taxonomy-evaluation/v1",
      taxonomy: { id: taxonomy.id, version: taxonomy.version, digest: taxonomy.digest },
      element: { id: element.id, label: element.label },
      input: createInputIdentity(input.atif),
      implementation: { type: "prompt", attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }] },
      status: "succeeded", result,
    };
  }
  return {
    taxonomy, members, evaluation,
    options: { title: "Fixture", taxonomy, members, profiles: [{ id: "profile", label: "Profile" }], baselineProfileId: "profile" },
  };
}
const positive: Assessment = { state: "completed", observed: true, occurrences: [{ evidence: [
  { role: "call", path: "$.steps[1].tool_calls[0]" },
  { role: "issue", path: "$.steps[1].tool_calls[0].extra.scope.input_validation.issues[0]" },
] }] };

describe("complete interactive report", () => {
  it("retains every result state, original envelopes, resolved evidence, roots and missing members", async () => {
    const fixture = await setup();
    const evaluations = [
      fixture.evaluation(0, positive),
      fixture.evaluation(1, { state: "completed", observed: false }),
      fixture.evaluation(2, { state: "indeterminate", reason: "Evidence unavailable" }),
      fixture.evaluation(3, { state: "inapplicable", reason: "Not relevant" }),
    ];
    const { result: _result, ...base } = fixture.evaluation(4, { state: "completed", observed: false }) as Extract<Evaluation, { status: "succeeded" }>;
    const failed: Evaluation = { ...base, status: "failed", error: { code: "execution_failed", message: "provider unavailable" } };
    const results = [...evaluations, failed].map((evaluation, index) => ({ run: fixture.members[index].run, results: [evaluation], metadata: { retained: index } }));
    fixture.members[6].input = { kind: "invalid", root: "bad", source: "bad", error: "Malformed ATIF" };
    const report = buildInteractiveReport({ ...fixture.options, results });

    // Nothing non-positive may disappear or turn into an invented negative.
    expect(report.members.map(member => member.coverage[0].state))
      .toEqual(["observed", "negative", "indeterminate", "inapplicable", "failed", "missing", "not-evaluable"]);
    expect(report.evaluations.map(record => record.evaluation)).toEqual([...evaluations, failed]);
    expect(report.envelopes.map(envelope => envelope.metadata)).toEqual(results.map(item => item.metadata));
    expect(report.evaluations[0].resolved_evidence[0].node).toHaveProperty("function_name", "account/query");
    expect(report.evaluations[0].resolved_evidence).toHaveLength(2);
    const aggregate = report.aggregates.groups[0].behaviors[0];
    expect(aggregate).toMatchObject({ distinct_runs: 1, occurrences: 1, coverage: { total: 7, assessed: 2, negative: 1, error: 1, inapplicable: 1, missing: 2 } });
    expect(aggregate.sources[0]).toMatchObject({ distinct_runs: 1, occurrences: 1 });
    const measure = report.comparisons.find(item => item.metric_key === "malformed")!;
    expect(measure).toMatchObject({ numerator: 1, denominator: 2, population: 7, verdict: "Not comparable", delta_pp: null });
    expect(measure.denominator_refs).toEqual(report.evaluations.slice(0, 2).map(item => item.id));
    expect(measure.population_refs).toEqual(report.members.map(item => item.id));
  });

  it("keeps multi-root/same-run evaluations at their original granularity and reconciles multi-element records", async () => {
    const fixture = await setup();
    fixture.members[1].run.id = fixture.members[0].run.id;
    const first = fixture.evaluation(0, positive);
    const second = fixture.evaluation(1, { state: "completed", observed: false });
    const otherElement = fixture.evaluation(0, { state: "indeterminate", reason: "Unavailable" }, "content");
    const report = buildInteractiveReport({ ...fixture.options, results: [
      { run: fixture.members[0].run, results: [first, otherElement] },
      { run: fixture.members[1].run, results: [second] },
    ] });
    expect(report.envelopes.map(item => item.evaluation_ids.length)).toEqual([2, 1]);
    expect(report.evaluations.map(item => item.member_id)).toEqual(["member-0", "member-0", "member-1"]);
    expect(report.evaluations).toHaveLength(3);
    expect(report.aggregates.groups[0].behaviors[0].coverage.assessed).toBe(2);
    expect(report.members[2].coverage.every(item => item.state === "missing")).toBe(true);
  });

  it("rejects orphan/ambiguous/duplicate evaluations, digest changes, invalid references and changed inputs", async () => {
    const fixture = await setup();
    const evaluation = fixture.evaluation(0, positive);
    const envelope = { run: fixture.members[0].run, results: [evaluation] };
    expect(() => buildInteractiveReport({ ...fixture.options, results: [envelope, envelope] })).toThrow("Duplicate assessment");
    expect(() => buildInteractiveReport({ ...fixture.options, results: [{ ...envelope, run: { ...envelope.run, id: "orphan" } }] })).toThrow("no compatible selected member");
    const changed = structuredClone(evaluation);
    changed.taxonomy.digest = "0".repeat(64);
    expect(() => buildInteractiveReport({ ...fixture.options, results: [{ ...envelope, results: [changed] }] })).toThrow("does not match");
    const invalid = structuredClone(evaluation);
    if (invalid.status === "succeeded" && invalid.result.state === "completed" && invalid.result.observed) {
      invalid.result.occurrences[0].evidence[0].path = "$.steps[999]";
    }
    expect(() => buildInteractiveReport({ ...fixture.options, results: [{ ...envelope, results: [invalid] }] })).toThrow("invalid evidence");
    const input = fixture.members[0].input;
    if (input.kind !== "invalid") input.atif.steps[0].message = "Changed";
    expect(() => buildInteractiveReport({ ...fixture.options, results: [envelope] })).toThrow("no matching --inputs");
  });

  it("validates the original envelope's request and origin, not a more specific synthesized aggregate", async () => {
    const f = await setup();
    const first = f.members[0].input, second = f.members[1].input;
    if (first.kind === "invalid" || second.kind === "invalid") throw new Error("Expected valid fixture inputs");
    second.atif = first.atif;
    first.origin = { selected_input: "first" };
    second.origin = { selected_input: "second" };
    first.context = { requestId: "q" };
    const evaluation = f.evaluation(0, positive);
    const envelope = { run: f.members[0].run, results: [evaluation] };

    // The local member is unique by run, but the original hash-only result was ambiguous.
    expect(() => buildInteractiveReport({ ...f.options, results: [envelope] })).toThrow("ambiguous");
    const metadata = { requestId: "q", source: { input_origin: first.origin } };
    evaluation.input = createInputIdentity(first.atif, first.context);
    expect(buildInteractiveReport({ ...f.options, results: [{ ...envelope, metadata }] }).evaluations[0].member_id).toBe(f.members[0].id);
    expect(() => buildInteractiveReport({ ...f.options, results: [{ ...envelope, metadata: { ...metadata, requestId: "wrong" } }] }))
      .toThrow("exact request");
  });

  it("requires a valid complete bundle manifest before retaining a prior revision's assessment", async () => {
    const f = await setup();
    const member = f.members[0];
    if (member.input.kind === "invalid") throw new Error("Expected valid fixture input");
    const context = { runId: member.run.id, requestId: "q" };
    member.input.context = context;
    const input = createInputIdentity(member.input.atif, context);
    const origin = { assessmentId: "prior", taxonomyRevisionId: "rev1", taxonomyDigest: "a".repeat(64) };
    const results = f.taxonomy.elements.map(element => ({
      ...f.evaluation(0, { state: "completed", observed: false }, element.id), input,
      taxonomy: { id: f.taxonomy.id, version: "older", digest: origin.taxonomyDigest },
    }));
    const elements = results.map((result, index) => ({
      ...freshElementRecord(f.taxonomy, f.taxonomy.elements[index], `el-${index}`, result, origin, "fixture-model"),
      reused: true, originContentSha256: "b".repeat(64),
    }));
    const metadata = { ...context, taxonomyRevisionId: "rev2", assessment: { contract: "scope/assessment-bundle/v1",
      assessmentId: "current", taxonomyRevisionId: "rev2", taxonomyDigest: f.taxonomy.digest, inputSha256: input.sha256, elements } };
    const options = { ...f.options, results: [{ run: member.run, results, metadata }] };
    expect(buildInteractiveReport(options).evaluations.map(row => row.evaluation)).toEqual(results);
    elements[0].resultId = "c".repeat(64);
    expect(() => buildInteractiveReport(options)).toThrow("Invalid assessment provenance");
  });

  it("does not rehash the full cohort for every evaluation", async () => {
    const f = await setup();
    const results = f.members.map((member, index) => ({ run: member.run, results: ["malformed", "content"].map(id =>
      f.evaluation(index, { state: "indeterminate", reason: "Synthetic evidence" }, id)) }));
    const hashes = vi.spyOn(identities, "createInputIdentity");
    try {
      expect(buildInteractiveReport({ ...f.options, results }).evaluations).toHaveLength(2 * f.members.length);
      // Allow per-member and per-assessment verification, but not members × assessments full-input hashes.
      expect(hashes.mock.calls.length).toBeLessThanOrEqual(2 * f.members.length + 2 * results.length * 2);
    } finally { hashes.mockRestore(); }
  });

  it("retains imported verdicts without importing legacy narrative or pretending absent criteria failed", async () => {
    const fixture = await setup();
    const imported = fixture.members.map((member, index) => ({
      id: member.run.id, profileId: "profile", scenarioId: "scenario", status: "Done",
      gates: { select: { status: index === 0 ? "pass" : "fail" }, test: { status: "skipped" } },
      criteria: index === 0 ? { version: { result: "pass", reason: "Exact version" } } : {},
    }));
    const report = buildInteractiveReport({ ...fixture.options, results: [], importedRuns: imported, importedCriterionNames: ["version", "entirely absent"] });
    expect(report.imported_results.runs).toEqual(imported);
    expect(report.evaluations).toEqual([]);
    expect(report.comparisons.find(item => item.label === "version")).toMatchObject({ numerator: 1, denominator: 1, population: 7, verdict: "Not comparable" });
    expect(report.comparisons.find(item => item.label === "entirely absent")).toMatchObject({ numerator: 0, denominator: 0, population: 7 });
    expect(report.comparisons.find(item => item.label === "test")).toMatchObject({ denominator: 0, delta_pp: null });
    expect(() => buildInteractiveReport({ ...fixture.options, results: [], members: Array(10_001).fill(fixture.members[0]) })).toThrow("exceeds 10000");
  });

  it("retains original assessments but prevents telemetry-limited and context-incompatible rate deltas", async () => {
    const fixture = await setup();
    fixture.members[0].run.profile = { id: "base", label: "Base" };
    const options = { ...fixture.options, members: fixture.members.slice(0, 2),
      profiles: [{ id: "base", label: "Base" }, { id: "profile", label: "Profile" }], baselineProfileId: "base",
      results: [
        { run: fixture.members[0].run, results: [fixture.evaluation(0, positive)] },
        { run: fixture.members[1].run, results: [fixture.evaluation(1, { state: "completed" as const, observed: false })] },
      ], directions: { malformed: "lower" as const },
    };
    // Both cohorts are completely assessed: only the explicit context/telemetry
    // boundary may suppress this otherwise valid -100 percentage-point delta.
    const contexts = { base: { model: "same", harness: "same", instructions: "same" },
      profile: { model: "different", harness: "same", instructions: "same" } };
    const different = buildInteractiveReport({ ...options, comparisonContexts: contexts });
    expect(different.comparisons.find(item => item.profile_id === "profile" && item.metric_key === "malformed"))
      .toMatchObject({ denominator: 1, population: 1, delta_pp: null, verdict: "Not comparable", not_comparable_reason: expect.stringContaining("context differs") });
    const same = buildInteractiveReport({ ...options, comparisonContexts: { ...contexts, profile: contexts.base } });
    expect(same.comparisons.find(item => item.profile_id === "profile" && item.metric_key === "malformed"))
      .toMatchObject({ delta_pp: -100, verdict: "Lift" });
    const limited = buildInteractiveReport({ ...options, metricLimitations: { malformed: "No recorded validation telemetry" } });
    expect(limited.evaluations.map(item => item.evaluation)).toEqual(options.results.flatMap(item => item.results));
    expect(limited.comparisons.find(item => item.profile_id === "profile" && item.metric_key === "malformed"))
      .toMatchObject({ numerator: 0, denominator: 1, population: 1, delta_pp: null, verdict: "Not comparable",
        measurement_limitation: "No recorded validation telemetry" });
    expect(() => buildInteractiveReport({ ...options, comparisonContexts: { base: {} } })).toThrow("Missing comparison context");
    expect(() => buildInteractiveReport({ ...options, metricLimitations: { guessed: "Unknown" } })).toThrow("Invalid metric limitation");
  });

  it("binds root failures explicitly without fabricating failed element assessments", async () => {
    const fixture = await setup();
    const failure = {
      schema_version: "scope/taxonome-run-error/v1", root: "input",
      run_id: "run-0", stage: "evaluation", error: "Cancelled before element selection",
    };
    const report = buildInteractiveReport({ ...fixture.options, results: [failure] });
    expect(report.failures).toEqual([failure]);
    expect(report.failure_records).toEqual([{ id: "failure-1", member_id: "member-0", failure }]);
    expect(report.members[0].failure_ids).toEqual(["failure-1"]);
    expect(report.members[0].coverage.every(item => item.state === "missing")).toBe(true);
    expect(report.evaluations).toEqual([]);
    expect(() => buildInteractiveReport({ ...fixture.options, results: [{ ...failure, run_id: "absent" }] })).toThrow("exactly one selected member");
  });
});

describe("baseline comparisons", () => {
  const measure: ReportMeasure = { id: "m", kind: "imported-criterion", metric_key: "criterion", scenario_id: "s", profile_id: "p", label: "Criterion", direction: "higher", numerator: 1, denominator: 5, population: 5, positive_refs: [], denominator_refs: [], population_refs: [] };
  it("uses percentage points, respects explicit adverse direction, and never calls differences lift", () => {
    expect(compareMeasure({ ...measure, numerator: 2 }, measure)).toEqual({ delta_pp: 20, verdict: "Lift" });
    expect(compareMeasure({ ...measure, numerator: 0 }, measure)).toEqual({ delta_pp: -20, verdict: "Drag" });
    expect(compareMeasure({ ...measure, numerator: 0, direction: "lower" }, { ...measure, direction: "lower" })).toEqual({ delta_pp: -20, verdict: "Lift" });
    expect(compareMeasure({ ...measure, numerator: 0, direction: "undirected" }, { ...measure, direction: "undirected" }).verdict).toBe("Difference");
    expect(compareMeasure(measure, measure).verdict).toBe("No change");
    expect(compareMeasure(measure).verdict).toBe("Not comparable");
    expect(compareMeasure({ ...measure, denominator: 4 }, measure).delta_pp).toBeNull();
    expect(compareMeasure({ ...measure, scenario_id: "other" }, measure).delta_pp).toBeNull();
    expect(summarizeComparisons(["Lift", "Drag"])).toBe("Mixed");
    expect(summarizeComparisons(["Lift", "Not comparable"])).toBe("Not comparable");
  });
});
