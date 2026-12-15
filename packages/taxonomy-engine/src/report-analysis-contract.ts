// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";

const id = z.string().min(1).max(512);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
// Model prose is plain text. Only trusted composition creates Markdown links/structure.
const prose = z.string().trim().min(1).max(2400).refine(
  value => !/[<>]|\b(?:https?:|javascript:|data:)/i.test(value),
  "Analysis prose must be plain text without HTML or URLs",
);

/** Software-computed scalar; grain, eligibility and exact source paths travel with it. */
export const reportFactSchema = z.object({
  id, surface_id: id, scenario_id: id,
  kind: z.enum(["outcome", "behavior", "coverage", "duration", "tokens", "completion"]),
  key: id, value: z.number().finite().nullable(),
  unit: z.enum(["count", "seconds", "tokens", "percentage-points", "turns"]).describe("Recorded unit; percentage-points are absolute differences, not relative impact."),
  grain: z.enum(["attempt", "trajectory"]).describe("Eligibility unit. Attempt outcomes and assessed trajectory behavior slots are not interchangeable."),
  denominator: z.number().int().nonnegative().describe("Eligible/known observations used by this shared-software statistic; never the number of JSONPath matches."),
  population: z.number().int().nonnegative().describe("Full selected population at this grain, including unavailable/ineligible observations."),
  source_pointers: z.array(z.string()).min(1).describe("RFC 6901 pointers into the exact frozen report that retain source measurements and provenance."),
  limitation: z.string(),
}).strict();

export const reportAnalysisFactsSchema = z.object({
  version: z.literal("taxonome/report-facts/v1"),
  grouping: z.literal("product-surface-pooled"),
  baseline_profile_id: id,
  baseline_surface_id: id,
  surfaces: z.array(z.object({ id, label: z.string(), profile_ids: z.array(id).min(1) }).strict()),
  context_counts: z.array(z.object({
    scenario_id: id, context_id: id, surface_id: id, count: z.number().int().nonnegative(),
    attempt_ids: z.array(id), recorded_profile_context: z.unknown(),
    native_agents: z.array(z.record(z.string(), z.string())),
  }).strict()),
  facts: z.array(reportFactSchema),
}).strict();
export type ReportAnalysisFacts = z.infer<typeof reportAnalysisFactsSchema>;

/** References are data locators, never paths to read from the host or URLs to retrieve. */
export const analysisReferenceSchema = z.object({
  dataset: z.enum(["report", "trajectory"]),
  member_id: id.optional(),
  pointer: z.string().max(4096),
  sha256: digest,
  receipt_id: id,
}).strict();

const insightSchema = z.object({
  id: z.string().regex(/^insight-[a-z0-9-]+$/),
  surface_ids: z.array(id).min(1).max(20),
  kind: z.enum(["fact", "example", "hypothesis"]),
  title: prose, explanation: prose,
  fact_ids: z.array(id).max(30),
  sources: z.array(analysisReferenceSchema).min(1).max(20),
  counterexamples: z.array(z.object({
    explanation: prose, sources: z.array(analysisReferenceSchema).min(1).max(10),
  }).strict()).max(10),
  limitations: z.array(prose).min(1).max(10),
}).strict();

/** The SDK may synthesize commentary, never replace measurements or author arbitrary patches. */
export const reportSynthesisSchema = z.object({
  insights: z.array(insightSchema).min(1).max(16),
  recommendations: z.array(z.object({
    id: z.string().regex(/^recommendation-[a-z0-9-]+$/),
    surface_id: id,
    title: prose, recorded_friction: prose, proposed_change: prose,
    priority: z.enum(["proposed-high", "proposed-medium", "proposed-low"]),
    expected_benefit_hypothesis: prose, validation_exercise: prose,
    insight_ids: z.array(id).min(1).max(16),
    sources: z.array(analysisReferenceSchema).min(1).max(20),
  }).strict()).min(1).max(12),
}).strict();
export type ReportSynthesis = z.infer<typeof reportSynthesisSchema>;

export const retrievalReceiptSchema = z.object({
  id, tool: id, request: z.record(z.string(), z.unknown()),
  request_sha256: digest, source_sha256: digest, result_sha256: digest,
  status: z.enum(["ok", "invalid", "unavailable", "out-of-scope", "budget", "oversized", "error"]),
  complete: z.boolean(),
  /** Exact returned locators/digests, not every node traversed during a search. */
  locations: z.array(z.object({
    dataset: z.enum(["report", "trajectory"]), member_id: id.optional(),
    pointer: z.string(), sha256: digest,
  }).strict()),
  coverage: z.record(z.string(), z.unknown()),
  /** Bounded failed-access response; non-evidence only, never a citation authority. */
  failure_result: z.object({
    status: z.enum(["invalid", "unavailable", "out-of-scope", "budget", "oversized"]),
    complete: z.literal(false),
    items: z.tuple([]),
    coverage: z.record(z.string(), z.unknown()),
    message: z.string().max(512).optional(),
    receipt_id: id,
    fatal: z.literal(false).optional(),
  }).strict().optional(),
}).strict();

export const reportAnalysisSchema = z.object({
  version: z.literal("taxonome/report-analysis/v1"),
  synthesis: reportSynthesisSchema,
  markdown: z.string().max(256 * 1024),
  provenance: z.object({
    input_sha256: digest, source_hashes: z.record(id, digest),
    report_schema_sha256: digest, atif_schema_sha256: digest,
    prompt_version: id, prompt_sha256: digest, output_schema_sha256: digest,
    configuration_sha256: digest,
    requested_model: id, resolved_models: z.array(id),
    reasoning_effort: z.union([z.literal("low"), z.literal(false)]),
    started_at: z.iso.datetime(), finished_at: z.iso.datetime(),
    scope: z.object({
      grouping: z.literal("product-surface-pooled"), baseline_profile_id: id,
      scenario_ids: z.array(id), member_ids: z.array(id), fact_version: id,
      completion_horizons: z.array(reportFactSchema),
    }).strict(),
    usage: z.array(z.record(z.string(), z.unknown())).nullable(),
    model_attempts: z.number().int().positive(),
    retrievals: z.array(retrievalReceiptSchema),
  }).strict(),
}).strict();
export type ReportAnalysis = z.infer<typeof reportAnalysisSchema>;
