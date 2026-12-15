// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { buildInteractiveReport, type InteractiveReport } from "./interactive-report.js";
import { createHandlerRegistry } from "./handlers.js";
import { ingestAtifJson } from "./atif/index.js";
import { loadTaxonomy } from "./taxonomy.js";
import type { ReportSynthesis } from "./report-analysis-contract.js";
import type { AnalysisReference, ToolResult } from "./report-analysis-tools.js";
import { generateInteractiveReport } from "./report-analysis.js";

/** Tiny checked-in evidence fixture, with mixed contexts, missing slots and an unavailable member. */
export async function analysisFixture(options: { conflicting?: boolean } = {}): Promise<InteractiveReport> {
  const root = new URL("../conformance/trajectory-taxonomy-format/valid/", import.meta.url);
  const taxonomy = await loadTaxonomy(fileURLToPath(new URL("taxonomy.yaml", root)), { handlers: createHandlerRegistry() });
  const atif = ingestAtifJson(await readFile(new URL("atif-v17.json", root), "utf8")).atif;
  const profiles = [
    { id: "baseline", label: "Baseline", metadata: { extensions: [], model: "original", harness: "original" } },
    { id: "cli-a", label: "CLI original", metadata: { extensions: ["fixture.cli@1.0.0"], model: "original", harness: "original" } },
    { id: "cli-b", label: "CLI alternative", metadata: { extensions: ["fixture.cli@2.0.0"], model: "alternative", harness: "alternative" } },
  ];
  const runs = profiles.map((profile, index) => ({
    id: `attempt-${index}`, profile: { id: profile.id, label: profile.label }, scenario: { id: "scenario", label: "Recorded task" },
  }));
  return buildInteractiveReport({
    title: "Frozen comparison", taxonomy, baselineProfileId: "baseline", profiles,
    results: [], members: runs.map((run, index) => ({
      id: `member-${index}`, run,
      input: index === 2 ? { kind: "invalid" as const, source: "fixture", root: "missing", error: "No ATIF" }
        : { atif, source: "fixture", context: { runId: run.id } },
    })),
    importedRuns: runs.map((run, index) => ({
      id: run.id, profileId: run.profile.id, scenarioId: "scenario", status: "done",
      gates: { select: { status: index && !(index === 2 && options.conflicting) ? "pass" : "fail",
        source_verdicts: [{ iteration: 1, passed: Boolean(index) && !(index === 2 && options.conflicting) }] } },
      criteria: {}, source_metrics: { tokens: index ? 100 : 200, durations: { codingSeconds: 10 + index } },
    })),
    comparisonContexts: Object.fromEntries(profiles.map(profile => [profile.id, { model: profile.metadata.model, harness: profile.metadata.harness }])),
    headlineMetric: { kind: "imported-gate", metric_key: "select" },
    provenance: { fixture: "checked-in ATIF, no live data" },
  });
}

/** Returns a scoped structured candidate based only on an actual tool response. */
export function synthesisFixture(result: ToolResult, surfaceId: string, factId: string): ReportSynthesis {
  const reference: AnalysisReference = { ...result.items[0]!.reference, receipt_id: result.receipt_id };
  return {
    insights: [{
      id: "insight-friction", surface_ids: [surfaceId], kind: "fact", title: "Recorded outcome with coverage limits",
      explanation: "The recorded outcome differs while behavior coverage remains incomplete.",
      fact_ids: [factId], sources: [reference], counterexamples: [],
      limitations: ["The cohorts are unpaired and describe only the observed context mix."],
    }],
    recommendations: [{
      id: "recommendation-friction", surface_id: surfaceId, title: "Clarify the recorded invocation surface",
      recorded_friction: "The cited trace records an invocation with a validation diagnostic.",
      proposed_change: "Show expected arguments beside the invocation affordance.",
      priority: "proposed-medium", expected_benefit_hypothesis: "Clearer arguments may reduce avoidable input friction.",
      validation_exercise: "Compare matched tasks with and without the proposed argument guidance and inspect counterexamples.",
      insight_ids: ["insight-friction"], sources: [reference],
    }],
  };
}

/** Authored commentary with a real, replayable software-fact receipt. Never opens an SDK client. */
export async function savedAnalysisFixture() {
  return generateInteractiveReport(await analysisFixture(), {
    model: "fixture-assessment-model",
    openTransport: async () => ({
      complete: async () => { throw new Error("No assessment permitted"); },
      close: async () => {},
      analyze: async (_system, _user, tools) => {
        const query = tools.find(tool => tool.name === "query_report");
        if (!query?.handler) throw new Error("Missing query_report handler");
        const result: ToolResult = JSON.parse(String(await query.handler({ jsonpath: "$.analysis_facts.facts[0]" }, {} as never)));
        const fact = result.items[0]!.value as { id: string; surface_id: string };
        return { content: JSON.stringify(synthesisFixture(result, fact.surface_id, fact.id)) };
      },
    }),
  });
}
