// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { InteractiveReport } from "taxonomy-engine";
import { z } from "zod";
import { apiClient } from "./api-client";
import { parseTaxonomyRunResult } from "./taxonomy-result";

const MAX_BYTES = 128 * 1024 * 1024;
const MAX_MEMBERS = 10_000;
const integritySchema = z.object({
  sizeBytes: z.number().int().positive().max(MAX_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

/** Public metadata only; storage paths, leases and claim credentials are never accepted. */
export const interactiveReferenceSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("waiting"), reason: z.literal("baseline-required") }).strict(),
  z.object({
    status: z.literal("done"), schemaVersion: z.literal("taxonome/interactive-report/v1"),
    generation: z.string().min(1), memberCount: z.number().int().positive().max(MAX_MEMBERS),
    contentIntegrity: integritySchema, partCount: z.number().int().min(2).max(4).optional(),
  }).strict(),
  z.object({ status: z.literal("unavailable"), reason: z.literal("population-limit"),
    memberCount: z.number().int().nonnegative(), limit: z.number().int().positive() }).strict(),
  z.object({ status: z.literal("failed"), error: z.string().max(2048) }).strict(),
]);
export type InteractiveReference = z.infer<typeof interactiveReferenceSchema>;

/** Bound streamed bytes before allocation; use the central account-bound authenticated transport. */
async function bytes(url: string, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  const response = await apiClient.get(url, { signal,
    // One bounded transport retry layer for immutable generation-pinned GETs.
    retry: { limit: 2, methods: ["get"], statusCodes: [429, 500, 502, 503, 504] } });
  if (!response.ok) throw new Error(`Complete report download failed (${response.status}); refresh or retry generation.`);
  const length = response.headers.get("content-length");
  if (length && Number(length) > limit) throw new Error("Complete report exceeds its byte limit");
  if (!response.body) throw new Error("Complete report response has no body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw new Error("Complete report exceeds its byte limit");
      chunks.push(value);
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

function parseJson(content: Uint8Array): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content)) as unknown;
}

const partsSchema = z.object({
  schemaVersion: z.literal("scope/taxonomy-readout-parts/v1"), generation: z.string(),
  memberCount: z.number().int().positive().max(MAX_MEMBERS),
  totalBytes: z.number().int().positive().max(MAX_BYTES), partCount: z.number().int().min(2).max(4),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

/** Fetch only one verified current generation; concatenate fragments before decoding UTF-8. */
export async function loadTaxonomyInteractiveReport(options: {
  projectId: string; experimentId: string; executionId: string; taxonomyRevisionId: string;
  reference: Extract<InteractiveReference, { status: "done" }>; signal: AbortSignal;
}): Promise<InteractiveReport> {
  const { projectId, experimentId, executionId, taxonomyRevisionId, signal } = options;
  signal.throwIfAborted();
  const reference = interactiveReferenceSchema.parse(options.reference);
  if (reference.status !== "done") throw new Error("Complete report is unavailable");
  const query = new URLSearchParams({ projectId, executionId, taxonomyRevisionId, generation: reference.generation });
  const url = `/api/v1/experiments/${encodeURIComponent(experimentId)}/taxonomy-readout/interactive/json?${query}`;
  let content = await bytes(url, reference.partCount ? 256 * 1024 : reference.contentIntegrity.sizeBytes, signal);
  if (reference.partCount) {
    const index = partsSchema.parse(parseJson(content));
    if (index.generation !== reference.generation || index.partCount !== reference.partCount ||
        index.totalBytes !== reference.contentIntegrity.sizeBytes || index.sha256 !== reference.contentIntegrity.sha256 ||
        index.memberCount !== reference.memberCount) throw new Error("Complete report index does not match the selected generation");
    const assembled = new Uint8Array(index.totalBytes);
    let offset = 0;
    for (let part = 0; part < index.partCount; part++) {
      const fragment = await bytes(`${url}&part=${part}`, Math.min(32 * 1024 * 1024, index.totalBytes - offset), signal);
      if (!fragment.length || offset + fragment.length > assembled.length) throw new Error("Invalid complete report fragment length");
      assembled.set(fragment, offset);
      offset += fragment.length;
    }
    if (offset !== assembled.length) throw new Error("Incomplete complete report download");
    content = assembled;
  }
  signal.throwIfAborted();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(content).buffer));
  const sha256 = [...digest].map(value => value.toString(16).padStart(2, "0")).join("");
  if (content.byteLength !== reference.contentIntegrity.sizeBytes || sha256 !== reference.contentIntegrity.sha256) {
    throw new Error("Complete report size or SHA-256 mismatch");
  }
  signal.throwIfAborted();
  const parsed: unknown = parseJson(content);
  assertCompleteReport(parsed);
  if (parsed.members.length !== reference.memberCount ||
      parsed.provenance.experimentExecutionId !== executionId || parsed.provenance.projectId !== projectId ||
      parsed.provenance.experimentId !== experimentId || parsed.provenance.taxonomyRevisionId !== taxonomyRevisionId) {
    throw new Error("Complete report source identity changed");
  }
  return parsed;
}

/** Narrow without projecting or replacing any part of the authenticated engine document. */
function assertCompleteReport(value: unknown): asserts value is InteractiveReport & {
  provenance: z.infer<typeof reportShape>["provenance"];
} {
  reportShape.parse(value);
}

/** Retained attachments keep their original provenance/granularity, not a fabricated live execution pin. */
export async function loadRetainedTaxonomyInteractiveReport(options: {
  reportId: string; contentIntegrity: { sizeBytes: number; sha256: string }; signal: AbortSignal;
}): Promise<InteractiveReport> {
  options.signal.throwIfAborted();
  const integrity = integritySchema.parse(options.contentIntegrity);
  const content = await bytes(`/api/v1/reports/${encodeURIComponent(options.reportId)}/structured`, integrity.sizeBytes, options.signal);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(content).buffer));
  const hash = [...digest].map(value => value.toString(16).padStart(2, "0")).join("");
  if (content.byteLength !== integrity.sizeBytes || hash !== integrity.sha256) {
    throw new Error("Retained report size or SHA-256 mismatch");
  }
  const parsed = parseJson(content);
  assertRetainedCompleteReport(parsed);
  return parsed;
}

function assertRetainedCompleteReport(value: unknown): asserts value is InteractiveReport {
  retainedReportShape.parse(value);
}

// Integrity authenticates the engine-generated document; this guard rejects wrong/versioned payloads
// before trusted rendering. Domain evaluation and aggregation remain server/engine-owned.
const id = z.string().min(1);
const count = z.number().int().nonnegative();
const metricKind = z.enum(["taxonomy", "imported-criterion", "imported-gate"]);
const verdict = z.enum(["Lift", "Drag", "No change", "Mixed", "Not comparable", "Difference"]);
const runShape = z.object({ id, scenario: z.object({ id, label: z.string(), task: z.string().optional() }).strict(),
  profile: z.object({ id, label: z.string() }).strict() }).strict();
const measure = z.object({ id, kind: metricKind, scenario_id: id, profile_id: id, label: z.string(), metric_key: id,
  direction: z.enum(["higher", "lower", "undirected"]), numerator: count, denominator: count, population: count,
  positive_refs: z.array(id), denominator_refs: z.array(id), population_refs: z.array(id),
  measurement_limitation: id.optional() }).strict();
const evaluation = z.unknown().superRefine((value, ctx) => {
  try {
    const parsed = parseTaxonomyRunResult({ run: { id: "validation", scenario: { id: "validation", label: "Validation" },
      profile: { id: "validation", label: "Validation" } }, results: [value] });
    const result = parsed.results[0].result;
    if (result?.state === "completed" &&
        (!("reason" in result) || typeof result.reason !== "string" || !result.reason.trim() || result.reason.length > 2000)) {
      throw new Error("Complete reports require a bounded assessment-level reason");
    }
  } catch (error) { ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid complete evaluation" }); }
});
const reportShape = z.object({
  schema_version: z.literal("taxonome/interactive-report/v1"), title: z.string(),
  baseline_profile_id: id,
  headline_metric: z.object({ kind: metricKind, metric_key: id, label: z.string() }).strict().optional(),
  taxonomy: z.object({ id, version: id, digest: z.string().regex(/^[a-f0-9]{64}$/),
    elements: z.array(z.object({ id, label: z.string(), direction: z.enum(["higher", "lower", "undirected"]) }).passthrough()) }).passthrough(),
  profiles: z.array(z.object({ id: z.string(), label: z.string() }).passthrough()).max(MAX_MEMBERS),
  scenarios: z.array(runShape.shape.scenario).max(MAX_MEMBERS),
  members: z.array(z.object({ id, run: runShape, source: z.string(),
    input_state: z.enum(["available", "not-evaluable"]), failure_ids: z.array(id),
    coverage: z.array(z.object({ element_id: id, evaluation_id: id.optional(),
      state: z.enum(["observed", "negative", "indeterminate", "inapplicable", "failed", "missing", "not-evaluable"]) }).strict()),
    evidence: z.object({ steps: z.array(z.unknown()) }).passthrough().optional() }).passthrough()).min(1).max(MAX_MEMBERS),
  evaluations: z.array(z.object({ id, envelope_id: id, member_id: id, evaluation,
    resolved_evidence: z.array(z.object({ path: id, role: id, occurrence: count, node: z.unknown() }).strict()) }).strict()),
  envelopes: z.array(z.object({ id, run: runShape, evaluation_ids: z.array(id), metadata: z.unknown().optional() }).strict()).max(MAX_MEMBERS),
  failures: z.array(z.unknown()), failure_records: z.array(z.object({ id, member_id: id, failure: z.unknown() }).strict()),
  imported_results: z.object({ kind: z.literal("scope-attempts"), runs: z.array(z.object({ id, profileId: id,
    scenarioId: id, status: z.string(), gates: z.record(z.string(), z.object({ status: z.string() }).passthrough()),
    criteria: z.record(z.string(), z.object({ result: z.string(), reason: z.string().optional() }).passthrough()) }).passthrough()).max(MAX_MEMBERS) }).strict(),
  run_metrics: z.object({
    definitions: z.array(z.object({ id, label: z.string(), unit: z.enum(["seconds", "tokens"]), source_path: id, description: z.string() }).strict()),
    samples: z.array(z.object({ id, metric_id: id, run_id: id, scenario_id: id, profile_id: id, member_ids: z.array(id),
      state: z.enum(["available", "partial", "missing", "invalid"]), value: z.number().finite().nonnegative().optional(), source_path: id }).passthrough()),
    summaries: z.array(z.object({ id, metric_id: id, scenario_id: id, profile_id: id, n: count, population: count,
      missing: count, invalid: count, sample_ids: z.array(id), valid_sample_ids: z.array(id), outlier_sample_ids: z.array(id),
      density_state: z.enum(["estimated", "unavailable", "constant", "too-few-samples"]),
      density: z.array(z.object({ value: z.number().finite(), density: z.number().finite().nonnegative() }).strict()).max(64) }).passthrough()),
    methodology: z.string(),
  }).strict(),
  aggregates: z.object({ groups: z.array(z.object({ scenario: runShape.shape.scenario, profile: runShape.shape.profile,
    behaviors: z.array(z.object({ element_id: id, label: z.string(), sources: z.array(z.object({
      source: z.object({ id }).passthrough(), occurrences: count, distinct_runs: count, evidence: z.array(z.unknown()),
    }).passthrough()) }).passthrough()) }).passthrough()) }).passthrough(),
  comparisons: z.array(measure.extend({ baseline: measure.optional(), delta_pp: z.number().finite().nullable(),
    verdict, not_comparable_reason: id.optional() }).strict()),
  comparison_contexts: z.record(id, z.unknown()),
  summaries: z.array(z.object({ scenario_id: id, profile_id: id, kind: metricKind, verdict, comparison_ids: z.array(id),
    comparable_dimensions: count, incomparable_dimensions: count }).strict()),
  methodology: z.record(z.string(), z.string()),
  provenance: z.object({ projectId: z.string(), experimentId: z.string(), experimentExecutionId: z.string(),
    taxonomyRevisionId: z.string() }).passthrough(),
}).strict();

// Keep native-generation identity validation above unchanged. Historical sources
// retain their own provenance and explicitly typed imported classic verdicts.
const retainedReportShape = reportShape.extend({
  imported_results: reportShape.shape.imported_results.extend({
    kind: z.enum(["scope-attempts", "legacy-criteria-gates"]),
  }),
  provenance: z.unknown().optional(),
});
