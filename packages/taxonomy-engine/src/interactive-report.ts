// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import { canonicalJsonSha256 } from "./canonical-json.js";
import { createInputIdentity } from "./input-identity.js";
import { buildEvidenceIndex, parseDefiniteJsonPath } from "./evidence.js";
import { buildReadoutV2, reportMemberOutcomeSchema, taxonomyRunResultSchema, type ReadoutEvaluationBinding, type ReadoutInput } from "./readout-v2.js";
import { validateAssessmentManifest } from "./assessment-reuse.js";
import type { Evaluation } from "./engine.js";
import type { NormalizedTaxonomy } from "./taxonomy.js";
import { buildRunMetricData, retainMetricSource } from "./interactive-report-metrics.js";
import { attemptTokenUsageSchema } from "./interactive-report-tokens.js";
import type { ReportAnalysis, ReportAnalysisFacts } from "./report-analysis-contract.js";

/** Imported structured verdicts are not Taxonome assessments. Unknown states stay visible. */
export const importedRunSchema = z.object({
  id: z.string().min(1),
  profileId: z.string().min(1),
  scenarioId: z.string().min(1),
  status: z.string(),
  gates: z.record(z.string(), z.object({ status: z.string() }).passthrough()),
  criteria: z.record(z.string(), z.object({
    result: z.string(),
    reason: z.string().optional(),
  }).passthrough()),
  source_metrics: z.object({
    tokens: z.unknown().optional(), durations: z.unknown().optional(), durationMs: z.unknown().optional(),
    token_usage: attemptTokenUsageSchema.optional(),
    /** Scope's observed subtotal when only some coding turns recorded usage. */
    partial_turn_tokens: z.object({ recorded_turns: z.number().int().nonnegative(), expected_turns: z.number().int().positive(),
      observed_tokens: z.unknown() }).optional(),
  }).optional(),
});
export type ImportedReportRun = z.infer<typeof importedRunSchema>;

/** A selected physical trajectory/root, including unavailable inputs. */
export interface ReportMember {
  id: string;
  run: z.infer<typeof taxonomyRunResultSchema>["run"];
  input: ReadoutInput;
  /** Explicit non-success terminal outcome from an exact Scope selection, distinct from ATIF availability. */
  outcome?: z.infer<typeof reportMemberOutcomeSchema>;
}

/** Authoritative profile identity; the baseline is selected by ID, never ordering. */
export interface ReportProfile {
  id: string;
  label: string;
  metadata?: unknown;
}

/** Explicit desirability for prevalence metrics; unspecified means difference only. */
export type MetricDirection = "higher" | "lower" | "undirected";
export type ComparisonVerdict = "Lift" | "Drag" | "No change" | "Mixed" | "Not comparable" | "Difference";

/** A measured value with the exact records contributing its numerator and denominator. */
export interface ReportMeasure {
  id: string;
  kind: "taxonomy" | "imported-criterion" | "imported-gate";
  scenario_id: string;
  profile_id: string;
  label: string;
  metric_key: string;
  direction: MetricDirection;
  numerator: number;
  denominator: number;
  population: number;
  positive_refs: string[];
  denominator_refs: string[];
  population_refs: string[];
  /** Known instrumentation gap; raw assessments remain retained, but rate deltas are not interpreted. */
  measurement_limitation?: string;
}

/** Compares rates in percentage points only when both full cohorts are assessed. */
export function compareMeasure(profile: ReportMeasure, baseline?: ReportMeasure) {
  const comparable = baseline !== undefined &&
    profile.measurement_limitation === undefined && baseline.measurement_limitation === undefined &&
    profile.scenario_id === baseline.scenario_id &&
    profile.kind === baseline.kind && profile.metric_key === baseline.metric_key &&
    profile.direction === baseline.direction &&
    profile.denominator > 0 && baseline.denominator > 0 &&
    profile.denominator === profile.population &&
    baseline.denominator === baseline.population;
  const delta_pp = comparable
    ? 100 * (profile.numerator / profile.denominator - baseline.numerator / baseline.denominator)
    : null;
  let verdict: ComparisonVerdict = "Not comparable";
  if (delta_pp !== null) {
    verdict = delta_pp === 0 ? "No change" : profile.direction === "undirected"
      ? "Difference" : (delta_pp > 0) === (profile.direction === "higher") ? "Lift" : "Drag";
  }
  return { delta_pp, verdict };
}

/** Retains mixed and incomparable dimensions instead of averaging unrelated metrics. */
export function summarizeComparisons(verdicts: readonly ComparisonVerdict[]): ComparisonVerdict {
  if (!verdicts.length || verdicts.includes("Not comparable")) return "Not comparable";
  if (verdicts.includes("Lift") && verdicts.includes("Drag")) return "Mixed";
  if (verdicts.includes("Lift")) return "Lift";
  if (verdicts.includes("Drag")) return "Drag";
  if (verdicts.includes("Difference")) return "Difference";
  return "No change";
}

/** Complete, bounded in-memory report; no evaluation or model transport is invoked. */
export function buildInteractiveReport(options: {
  title: string;
  taxonomy: NormalizedTaxonomy;
  members: readonly ReportMember[];
  results: readonly unknown[];
  profiles: readonly ReportProfile[];
  baselineProfileId: string;
  importedRuns?: readonly ImportedReportRun[];
  /** Identifies contemporary Scope attempts separately from imported legacy ZIP verdicts. */
  importedResultKind?: "legacy-criteria-gates" | "scope-attempts";
  importedCriterionNames?: readonly string[];
  directions?: Readonly<Record<string, MetricDirection>>;
  headlineMetric?: { kind: ReportMeasure["kind"]; metric_key: string };
  /** Explicit known telemetry gaps, keyed by exact taxonomy element identity. */
  metricLimitations?: Readonly<Record<string, string>>;
  /** Recorded model/harness/instruction context per profile; unequal contexts cannot yield a delta. */
  comparisonContexts?: Readonly<Record<string, unknown>>;
  provenance?: unknown;
}) {
  const { taxonomy, members } = options;
  if (!members.length) throw new Error("Report selection contains no inputs");
  if (members.length > 10_000) throw new Error("Report exceeds 10000 members; split the selection explicitly");
  if (options.results.length > 10_000) throw new Error("Report exceeds 10000 result envelopes; split the selection explicitly");
  for (const id of Object.keys(options.directions ?? {})) {
    if (!taxonomy.elementById.has(id)) throw new Error(`Unknown metric direction element '${id}'`);
  }
  for (const [id, limitation] of Object.entries(options.metricLimitations ?? {})) {
    if (!taxonomy.elementById.has(id) || !limitation.trim()) throw new Error(`Invalid metric limitation element '${id}'`);
  }
  if (options.comparisonContexts) {
    for (const profile of options.profiles) {
      if (!Object.hasOwn(options.comparisonContexts, profile.id)) throw new Error(`Missing comparison context for '${profile.id}'`);
      canonicalJsonSha256(options.comparisonContexts[profile.id]);
    }
    if (!Object.hasOwn(options.comparisonContexts, options.baselineProfileId)) throw new Error("Missing baseline comparison context");
  }
  if (new Set(members.map(member => member.id)).size !== members.length) {
    throw new Error("Report member IDs must be unique");
  }
  if (new Set(options.profiles.map(profile => profile.id)).size !== options.profiles.length) {
    throw new Error("Report profile IDs must be unique");
  }
  for (const member of members) {
    if (!options.profiles.some(profile => profile.id === member.run.profile.id)) {
      throw new Error(`Member '${member.id}' references an undeclared profile`);
    }
  }

  // Reuse the readout's digest, identity, assessment, evidence and error validation.
  const validInputs = members.filter(member => member.input.kind !== "invalid").map(member => member.input);
  const envelopes: Array<z.infer<typeof taxonomyRunResultSchema>> = [];
  const failures: unknown[] = [];
  for (const value of options.results) {
    const parsed = taxonomyRunResultSchema.safeParse(value);
    if (parsed.success) envelopes.push(parsed.data);
    else failures.push(value);
  }
  const validated = buildReadoutV2(failures, taxonomy, []);
  const failureRecords = validated.failed_runs.map((failure, index) => {
    const candidates = members.filter(member => {
      const input = member.input;
      const root = input.kind === "invalid" ? input.root : input.context?.archiveRoot ?? "input";
      if (failure.root !== root && failure.root !== input.origin?.archive_root) return false;
      if (failure.input_origin && (!input.origin ||
        canonicalJsonSha256(failure.input_origin) !== canonicalJsonSha256(input.origin))) return false;
      const requestId = input.kind === "invalid" ? input.requestId : input.context?.requestId;
      const runId = input.kind === "invalid" ? input.runId : input.context?.runId;
      return (failure.request_id === undefined || [member.run.id, requestId].includes(failure.request_id)) &&
        (failure.run_id === undefined || [member.run.id, runId].includes(failure.run_id));
    });
    if (candidates.length !== 1) {
      throw new Error(`Root failure '${failure.root}' must identify exactly one selected member (found ${candidates.length})`);
    }
    return { id: `failure-${index + 1}`, member_id: candidates[0].id, failure };
  });
  const identities = members.map(member => member.input.kind === "invalid"
    ? undefined : createInputIdentity(member.input.atif, member.input.context));
  // Physical roots may share a run, so a run key narrows candidates but never proves ownership.
  const memberIndicesByRun = new Map<string, number[]>();
  for (const [index, member] of members.entries()) {
    const indices = memberIndicesByRun.get(member.run.id) ?? [];
    indices.push(index);
    memberIndicesByRun.set(member.run.id, indices);
  }
  const records: Array<{
    id: string; envelope_id: string; member_id: string; evaluation: Evaluation;
    resolved_evidence: Array<{ path: string; role: string; occurrence: number; node: unknown }>;
  }> = [];
  const memberResults = new Map(members.map(member => [member.id, [] as Evaluation[]]));
  const memberMetadata = new Map<string, Record<string, unknown>>();
  const bindings = new Map(members.map(member => [member.id, new Map<string, ReadoutEvaluationBinding>()]));

  for (const [envelopeIndex, envelope] of envelopes.entries()) {
    const runIndices = memberIndicesByRun.get(envelope.run.id);
    if (!runIndices?.some(index => members[index].run.profile.id === envelope.run.profile.id &&
      members[index].run.scenario.id === envelope.run.scenario.id)) {
      throw new Error(`Result envelope '${envelope.run.id}' has no compatible selected member`);
    }
    // Validate original manifest membership before the aggregate re-keys envelopes to physical members.
    const assessment = validateAssessmentManifest(envelope.metadata, envelope.results, taxonomy);
    for (const [index, evaluation] of envelope.results.entries()) {
      const element = taxonomy.elementById.get(evaluation.element.id);
      if (!element) throw new Error(`Unknown evaluation element '${evaluation.element.id}'`);
      if ((!assessment?.elements[index].reused && (evaluation.taxonomy.id !== taxonomy.id || evaluation.taxonomy.version !== taxonomy.version)) ||
        evaluation.element.label !== element.label || evaluation.element.category_id !== element.category_id) {
        throw new Error(`Evaluation '${envelope.run.id}/${element.id}' identity metadata differs from the pinned taxonomy`);
      }
      const candidates = runIndices.filter(index => {
        const member = members[index];
        const identity = identities[index];
        if (!identity || identity.sha256 !== evaluation.input.sha256) return false;
        const source = envelope.metadata as { source?: { input_origin?: unknown } } | undefined;
        return source?.source?.input_origin === undefined ||
          (member.input.origin !== undefined &&
            canonicalJsonSha256(source.source.input_origin) === canonicalJsonSha256(member.input.origin));
      });
      if (candidates.length !== 1) {
        throw new Error(`Evaluation '${envelope.run.id}/${evaluation.element.id}' ${
          candidates.length ? "is ambiguous across selected inputs" : "has no matching --inputs evidence"}`);
      }
      const member = members[candidates[0]];
      if (assessment) memberMetadata.set(member.id, envelope.metadata as Record<string, unknown>);
      if (member.run.profile.id !== envelope.run.profile.id ||
        member.run.scenario.id !== envelope.run.scenario.id) {
        throw new Error(`Evaluation '${envelope.run.id}' has incompatible scenario/profile metadata`);
      }
      const memberBindings = bindings.get(member.id)!;
      if (memberBindings.has(element.id)) {
        throw new Error(`Duplicate assessment for member '${member.id}' element '${evaluation.element.id}'`);
      }
      memberResults.get(member.id)!.push(evaluation);
      memberBindings.set(element.id, { envelope, input: member.input });
      records.push({
        id: `evaluation-${records.length + 1}`,
        envelope_id: `envelope-${envelopeIndex + 1}`,
        member_id: member.id,
        evaluation: structuredClone(evaluation),
        resolved_evidence: [],
      });
    }
  }

  const manifest = members.map((member, index) => ({
    id: member.id,
    run: structuredClone(member.run),
    source: member.input.source,
    origin: member.input.origin,
    identity: identities[index],
    provenance: member.input.kind === "invalid" ? undefined : member.input.atif_provenance,
    input_state: member.input.kind === "invalid" ? "not-evaluable" as const : "available" as const,
    input_error: member.input.kind === "invalid" ? member.input.error : undefined,
    failure_ids: failureRecords.filter(record => record.member_id === member.id).map(record => record.id),
    diagnostic: member.input.kind === "invalid" ? member.input.atif_diagnostic : undefined,
    coverage: taxonomy.elements.map(element => {
      const record = records.find(item => item.member_id === member.id && item.evaluation.element.id === element.id);
      const evaluation = record?.evaluation;
      const state = !evaluation ? member.input.kind === "invalid" ? "not-evaluable" : "missing"
        : evaluation.status === "failed" ? "failed"
        : evaluation.result.state !== "completed" ? evaluation.result.state
        : evaluation.result.observed ? "observed" : "negative";
      return { element_id: element.id, state, evaluation_id: record?.id };
    }),
    // Local full normalized evidence makes every valid reference readable offline.
    evidence: member.input.kind === "invalid" ? undefined : member.input.atif,
  }));

  // This projection changes aggregation grain, not persisted evaluation granularity.
  const aggregate = buildReadoutV2(members.map(member => {
    const run = { ...member.run, id: member.id };
    const results = memberResults.get(member.id)!;
    if (member.outcome) {
      if (results.length) throw new Error(`Non-success member '${member.id}' contains evaluations`);
      return { ...member.outcome, run };
    }
    return { run, results, metadata: { ...memberMetadata.get(member.id), source: { input_origin: member.input.origin } } };
  }), taxonomy, validInputs, bindings);

  // Resolve only validated citations, using one node index per member with positive findings.
  const evidenceIndexes = new Map<string, ReturnType<typeof buildEvidenceIndex>>();
  for (const record of records) {
    const { evaluation, member_id } = record;
    if (evaluation.status !== "succeeded" || evaluation.result.state !== "completed" || !evaluation.result.observed) continue;
    const input = bindings.get(member_id)!.get(evaluation.element.id)!.input;
    if (input.kind === "invalid") throw new Error(`Observed evaluation belongs to invalid member '${member_id}'`);
    const index = evidenceIndexes.get(member_id) ?? buildEvidenceIndex(input.atif);
    evidenceIndexes.set(member_id, index);
    record.resolved_evidence = evaluation.result.occurrences.flatMap((occurrence, i) => occurrence.evidence.map(reference => ({
      path: reference.path, role: reference.role, occurrence: i,
      node: structuredClone(index.get(parseDefiniteJsonPath(reference.path).canonical)!.node),
    })));
  }
  const imported = (options.importedRuns ?? []).map(run => {
    const parsed = importedRunSchema.parse(run);
    if (parsed.source_metrics) parsed.source_metrics = {
      tokens: retainMetricSource(parsed.source_metrics.tokens),
      durations: retainMetricSource(parsed.source_metrics.durations),
      ...(Object.hasOwn(parsed.source_metrics, "durationMs")
        ? { durationMs: retainMetricSource(parsed.source_metrics.durationMs) } : {}),
      ...(parsed.source_metrics.token_usage ? { token_usage: parsed.source_metrics.token_usage } : {}),
      ...(parsed.source_metrics.partial_turn_tokens ? { partial_turn_tokens: { ...parsed.source_metrics.partial_turn_tokens,
        observed_tokens: retainMetricSource(parsed.source_metrics.partial_turn_tokens.observed_tokens) } } : {}),
    };
    return parsed;
  });
  if (new Set(imported.map(run => run.id)).size !== imported.length) throw new Error("Duplicate imported run ID");
  for (const run of imported) {
    if (!members.some(member => member.run.id === run.id &&
      member.run.profile.id === run.profileId && member.run.scenario.id === run.scenarioId)) {
      throw new Error(`Imported run '${run.id}' has no compatible selected member`);
    }
  }

  const measures: ReportMeasure[] = [];
  const scenarios = [...new Map(members.map(member => [member.run.scenario.id, member.run.scenario])).values()];
  for (const scenario of scenarios) {
    for (const profile of options.profiles) {
      const cohort = manifest.filter(member => member.run.scenario.id === scenario.id && member.run.profile.id === profile.id);
      if (!cohort.length) continue;
      for (const element of taxonomy.elements) {
        const states = cohort.map(member => ({ member, coverage: member.coverage.find(item => item.element_id === element.id)! }));
        const assessed = states.filter(item => ["observed", "negative"].includes(item.coverage.state));
        const positive = states.filter(item => item.coverage.state === "observed");
        measures.push({
          id: JSON.stringify(["taxonomy", scenario.id, profile.id, element.id]),
          kind: "taxonomy", scenario_id: scenario.id, profile_id: profile.id,
          label: element.label, metric_key: element.id, direction: options.directions?.[element.id] ?? "undirected",
          numerator: positive.length, denominator: assessed.length, population: cohort.length,
          positive_refs: positive.map(item => item.coverage.evaluation_id!),
          denominator_refs: assessed.map(item => item.coverage.evaluation_id!),
          population_refs: cohort.map(member => member.id),
          ...(options.metricLimitations?.[element.id] ? { measurement_limitation: options.metricLimitations[element.id] } : {}),
        });
      }
      const runs = imported.filter(run => run.scenarioId === scenario.id && run.profileId === profile.id);
      const runPopulation = [...new Set(cohort.map(member => member.run.id))];
      for (const kind of ["imported-criterion", "imported-gate"] as const) {
        const names = [...new Set([
          ...(kind === "imported-criterion" ? options.importedCriterionNames ?? [] : []),
          ...imported.filter(run => run.scenarioId === scenario.id)
            .flatMap(run => Object.keys(kind === "imported-gate" ? run.gates : run.criteria)),
        ])].sort();
        for (const label of names) {
          const verdict = (run: ImportedReportRun) => kind === "imported-gate" ? run.gates[label]?.status : run.criteria[label]?.result;
          const assessed = runs.filter(run => ["pass", "fail"].includes(verdict(run)));
          const positive = assessed.filter(run => verdict(run) === "pass");
          measures.push({
            id: JSON.stringify([kind, scenario.id, profile.id, label]),
            kind, scenario_id: scenario.id, profile_id: profile.id, label, metric_key: label, direction: "higher",
            numerator: positive.length, denominator: assessed.length, population: runPopulation.length,
            positive_refs: positive.map(run => run.id), denominator_refs: assessed.map(run => run.id),
            population_refs: runPopulation,
          });
        }
      }
    }
  }
  const comparisons = measures.map(measure => {
    const baseline = measures.find(other => other.profile_id === options.baselineProfileId &&
      other.scenario_id === measure.scenario_id && other.kind === measure.kind && other.metric_key === measure.metric_key);
    const compatible = !options.comparisonContexts ||
      canonicalJsonSha256(options.comparisonContexts[measure.profile_id]) ===
        canonicalJsonSha256(options.comparisonContexts[options.baselineProfileId]);
    const reason = measure.measurement_limitation ?? (!compatible ? "Recorded model, harness or instruction context differs from the reference." : undefined);
    return { ...measure, baseline, ...compareMeasure(measure, compatible ? baseline : undefined),
      ...(reason ? { not_comparable_reason: reason } : {}) };
  });
  const summaries = scenarios.flatMap(scenario => options.profiles.flatMap(profile =>
    (["taxonomy", "imported-criterion", "imported-gate"] as const).map(kind => {
      const cohort = comparisons.filter(item => item.scenario_id === scenario.id && item.profile_id === profile.id && item.kind === kind);
      return {
        scenario_id: scenario.id, profile_id: profile.id, kind,
        verdict: summarizeComparisons(cohort.map(item => item.verdict)),
        comparison_ids: cohort.map(item => item.id),
        comparable_dimensions: cohort.filter(item => item.delta_pp !== null).length,
        incomparable_dimensions: cohort.filter(item => item.delta_pp === null).length,
      };
    })));
  const headline = options.headlineMetric
    ? measures.find(item => item.kind === options.headlineMetric!.kind && item.metric_key === options.headlineMetric!.metric_key)
    : measures.find(item => item.kind === "imported-gate" && item.metric_key === "select") ??
      measures.find(item => item.kind === "imported-criterion") ?? measures[0];
  if (options.headlineMetric && !headline) throw new Error("Requested headline metric is not present in the report selection");
  return {
    schema_version: "taxonome/interactive-report/v1" as const,
    title: options.title,
    baseline_profile_id: options.baselineProfileId,
    headline_metric: headline ? { kind: headline.kind, metric_key: headline.metric_key, label: headline.label } : undefined,
    taxonomy: {
      id: taxonomy.id, version: taxonomy.version, digest: taxonomy.digest,
      elements: taxonomy.elements.map(element => ({
        id: element.id, label: element.label, category_id: element.category_id,
        ...(element.description ? { description: element.description } : {}),
        evidence_roles: Object.fromEntries(Object.entries(element.output.evidence_roles).map(([role, contract]) =>
          [role, { description: contract.description }])),
        direction: options.directions?.[element.id] ?? "undirected",
      })),
    },
    profiles: structuredClone(options.profiles),
    scenarios,
    members: manifest,
    evaluations: records,
    envelopes: envelopes.map((envelope, index) => ({
      id: `envelope-${index + 1}`, run: envelope.run, metadata: envelope.metadata,
      evaluation_ids: records.filter(record => record.envelope_id === `envelope-${index + 1}`).map(record => record.id),
    })),
    failures: validated.failed_runs,
    failure_records: failureRecords,
    imported_results: { kind: options.importedResultKind ?? "legacy-criteria-gates", runs: imported },
    ...(options.comparisonContexts ? { comparison_contexts: structuredClone(options.comparisonContexts) } : {}),
    run_metrics: buildRunMetricData(members, imported),
    aggregates: aggregate,
    comparisons,
    summaries,
    provenance: options.provenance,
    methodology: {
      unit: "taxonomy: selected trajectory; imported criteria/gates: distinct run",
      delta: "100 * (profile numerator/denominator - baseline numerator/denominator), percentage points",
      comparability: "same scenario and metric, nonempty fully assessed cohorts; unpaired descriptive comparison",
      missing: "missing, failed, indeterminate, inapplicable and not-evaluable are never negative assessments",
      interpretation: "No causal or statistical-significance claim. No overall weighted quality score.",
    },
  };
}

export type InteractiveReport = ReturnType<typeof buildInteractiveReport> & {
  /** Optional deterministic, pooled surface facts retained before analysis input hashing. */
  analysis_facts?: ReportAnalysisFacts;
  /** Optional validated synthesis of the frozen report; absent on historical/opt-out reports. */
  analysis?: ReportAnalysis;
};
