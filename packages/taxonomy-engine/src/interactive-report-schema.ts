// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import { importedRunSchema } from "./interactive-report.js";
import { inputIdentitySchema } from "./assessment.js";
import { persistedEvaluationSchema } from "./engine.js";
import { taxonomyReportSchema, taxonomyRunResultSchema } from "./readout-v2.js";
import { canonicalAtifV18Schema } from "./atif/validators/v1.8.js";
import { rootScopeSchema, stepScopeSchema, toolCallScopeSchema } from "./atif/scope-extensions.js";
import { reportAnalysisSchema, reportAnalysisFactsSchema } from "./report-analysis-contract.js";

const id = z.string().min(1);
const count = z.number().int().nonnegative();
const number = z.number().finite();
const direction = z.enum(["higher", "lower", "undirected"]);
const kind = z.enum(["taxonomy", "imported-criterion", "imported-gate"]);
const verdict = z.enum(["Lift", "Drag", "No change", "Mixed", "Not comparable", "Difference"]);
const run = taxonomyRunResultSchema.shape.run;
const measure = z.object({
  id, kind, scenario_id: id, profile_id: id, label: z.string(), metric_key: id, direction,
  numerator: count.describe("Positive recorded observations; not a count of tool calls or selected JSON nodes."),
  denominator: count.describe("Known binary outcomes: distinct attempts for imported metrics, observed plus negative trajectory slots for taxonomy."),
  population: count.describe("Selected attempts or trajectory slots, including missing and non-binary states."),
  positive_refs: z.array(id), denominator_refs: z.array(id), population_refs: z.array(id),
  measurement_limitation: id.optional(),
}).strict();
const summary = z.object({
  id, metric_id: id, scenario_id: id, profile_id: id,
  n: count, population: count, missing: count, invalid: count, partial: count.optional(),
  min: number.optional(), max: number.optional(), q1: number.optional(), median: number.optional(),
  q3: number.optional(), iqr: number.optional(), bandwidth: number.optional(),
  whisker_low: number.optional(), whisker_high: number.optional(),
  sample_ids: z.array(id), valid_sample_ids: z.array(id), outlier_sample_ids: z.array(id),
  density_state: z.enum(["estimated", "unavailable", "constant", "too-few-samples"]),
  density: z.array(z.object({ value: number, density: number.nonnegative() }).strict()).max(64),
}).strict();

/** One authoritative runtime/schema-export boundary; opaque provenance stays JSON data. */
export const interactiveReportSchema = z.object({
  schema_version: z.literal("taxonome/interactive-report/v1"),
  title: z.string(), baseline_profile_id: id,
  headline_metric: z.object({ kind, metric_key: id, label: z.string() }).strict().optional(),
  taxonomy: z.object({
    id, version: id, digest: id,
    elements: z.array(z.object({
      id, label: z.string(), direction, category_id: z.string().optional(), description: z.string().optional(),
      evidence_roles: z.record(z.string(), z.object({ description: z.string().optional() }).strict()).optional(),
    }).strict()),
  }).strict(),
  profiles: z.array(z.object({ id, label: z.string(), metadata: z.unknown().optional() }).strict()),
  scenarios: z.array(run.shape.scenario),
  members: z.array(z.object({
    id, run, source: z.string(), origin: z.unknown().optional(),
    identity: inputIdentitySchema.optional(), provenance: z.unknown().optional(),
    input_state: z.enum(["available", "not-evaluable"]), input_error: z.string().optional(),
    failure_ids: z.array(id), diagnostic: z.unknown().optional(),
    coverage: z.array(z.object({
      element_id: id, evaluation_id: id.optional(),
      state: z.enum(["observed", "negative", "indeterminate", "inapplicable", "failed", "missing", "not-evaluable"]),
    }).strict()),
    evidence: canonicalAtifV18Schema.optional(),
  }).strict()).max(10_000),
  evaluations: z.array(z.object({
    id, envelope_id: id, member_id: id, evaluation: persistedEvaluationSchema,
    resolved_evidence: z.array(z.object({ path: id, role: id, occurrence: count, node: z.unknown() }).strict()),
  }).strict()),
  envelopes: z.array(z.object({ id, run, metadata: z.unknown().optional(), evaluation_ids: z.array(id) }).strict()).max(10_000),
  failures: taxonomyReportSchema.shape.failed_runs,
  failure_records: z.array(z.object({ id, member_id: id, failure: taxonomyReportSchema.shape.failed_runs.element }).strict()),
  imported_results: z.object({ kind: z.enum(["legacy-criteria-gates", "scope-attempts"]), runs: z.array(importedRunSchema) }).strict(),
  run_metrics: z.object({
    definitions: z.array(z.object({ id, label: z.string(), unit: z.enum(["seconds", "tokens"]), source_path: id, description: z.string() }).strict()),
    samples: z.array(z.object({
      id, metric_id: id, run_id: id, scenario_id: id, profile_id: id, member_ids: z.array(id),
      state: z.enum(["available", "partial", "missing", "invalid"]), value: number.nonnegative().optional(),
      source_path: id, source_value: z.unknown().optional(), reason: z.string().optional(),
    }).strict()),
    summaries: z.array(summary), methodology: z.string(),
  }).strict(),
  aggregates: taxonomyReportSchema,
  comparisons: z.array(measure.extend({
    baseline: measure.optional(),
    delta_pp: number.nullable().describe("Absolute percentage-point difference from the exact baseline; null means not comparable, never zero."),
    verdict, not_comparable_reason: id.optional(),
  })),
  comparison_contexts: z.record(id, z.unknown()).optional(),
  summaries: z.array(z.object({
    scenario_id: id, profile_id: id, kind, verdict, comparison_ids: z.array(id),
    comparable_dimensions: count, incomparable_dimensions: count,
  }).strict()),
  provenance: z.unknown().optional(),
  methodology: z.record(z.string(), z.string()),
  analysis_facts: reportAnalysisFactsSchema.optional(),
  analysis: reportAnalysisSchema.optional(),
}).strict();

/** Exact normalized ATIF plus the authoritative owned extension definitions, not an output schema. */
export function reportInputSchemas() {
  const options = { io: "input" as const, reused: "ref" as const };
  return {
    report: z.toJSONSchema(interactiveReportSchema, options),
    atif: z.toJSONSchema(canonicalAtifV18Schema, options),
    scope_extensions: {
      root: z.toJSONSchema(rootScopeSchema, options),
      step: z.toJSONSchema(stepScopeSchema, options),
      tool_call: z.toJSONSchema(toolCallScopeSchema, options),
    },
  };
}
