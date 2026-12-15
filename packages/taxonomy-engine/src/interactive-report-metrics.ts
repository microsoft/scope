// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { ImportedReportRun, ReportMember } from "./interactive-report.js";

/** Source fields have explicit units; unqualified duration aliases are not inferred. */
const definitions = [
  { id: "coding_seconds", label: "Coding duration", unit: "seconds", source_path: "results.durations.codingSeconds",
    description: "Recorded coding-stage seconds, not end-to-end wall-clock time; evaluation time is excluded. Unqualified durations.coding values are retained but not assumed to be seconds." },
  { id: "total_tokens", label: "Total tokens", unit: "tokens", source_path: "results.tokens",
    description: "Reported run token total, not dollar cost or billable-token accounting." },
] as const;

/** Retains non-finite numeric source values explicitly rather than JSON's silent null conversion. */
export function retainMetricSource(value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) return { non_finite_number: String(value) };
  if (Array.isArray(value)) return value.map(retainMetricSource);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, retainMetricSource(item)]));
  }
  if (["bigint", "function", "symbol"].includes(typeof value)) throw new Error("Run metric source is not JSON data");
  return value;
}

/** Linear interpolation between ordered samples (R-7), including all valid tails. */
function quantile(values: readonly number[], probability: number): number {
  const index = (values.length - 1) * probability;
  const lower = Math.floor(index);
  return values[lower] + (values[Math.ceil(index)] - values[lower]) * (index - lower);
}

/** Descriptive box statistics and a bounded Gaussian KDE; neither removes outliers. */
export function summarizeRunMetric(values: readonly number[]): {
  /** Valid sample count. Quantiles and limits are absent when this is zero. */
  n: number;
  min?: number; max?: number; q1?: number; median?: number; q3?: number; iqr?: number;
  /** Observed values inside the 1.5 IQR fences, in the metric's original units. */
  whisker_low?: number; whisker_high?: number;
  /** Gaussian kernel bandwidth, absent when no density is estimated. */
  bandwidth?: number;
  density_state: "unavailable" | "constant" | "too-few-samples" | "estimated";
  density: Array<{ value: number; density: number }>;
} {
  if (values.some(value => !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER)) {
    throw new Error("Statistics require finite non-negative samples within the safe numeric range");
  }
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return { n: 0, density_state: "unavailable" as const, density: [] };
  const n = sorted.length;
  const min = sorted[0];
  const max = sorted[n - 1];
  const q1 = quantile(sorted, 0.25);
  const median = quantile(sorted, 0.5);
  const q3 = quantile(sorted, 0.75);
  const iqr = q3 - q1;
  const whiskerLow = sorted.find(value => value >= q1 - 1.5 * iqr)!;
  const whiskerHigh = sorted.filter(value => value <= q3 + 1.5 * iqr).at(-1)!;
  const common = { n, min, max, q1, median, q3, iqr, whisker_low: whiskerLow, whisker_high: whiskerHigh };
  if (min === max || n < 3) {
    return { ...common, density_state: min === max ? "constant" as const : "too-few-samples" as const, density: [] };
  }

  // Silverman's robust bandwidth; equal quartiles fall back to sample deviation.
  const mean = sorted.reduce((total, value) => total + value, 0) / n;
  const deviation = Math.sqrt(sorted.reduce((total, value) => total + (value - mean) ** 2, 0) / (n - 1));
  const scale = iqr > 0 ? Math.min(deviation, iqr / 1.34) : deviation;
  const bandwidth = 0.9 * scale * n ** -0.2;
  if (!Number.isFinite(bandwidth) || bandwidth <= 0) {
    throw new Error("Run metric density exceeds supported numeric precision; correct the source measurement scale");
  }
  const density = Array.from({ length: 64 }, (_, index) => {
    const value = min + (max - min) * index / 63;
    const weight = sorted.reduce((total, sample) => total + Math.exp(-0.5 * ((value - sample) / bandwidth) ** 2), 0);
    return { value, density: weight / (n * bandwidth * Math.sqrt(2 * Math.PI)) };
  });
  return { ...common, bandwidth, density_state: "estimated" as const, density };
}

/** Complete run-level samples, missing/invalid slots and exact member/source associations. */
export function buildRunMetricData(members: readonly ReportMember[], imported: readonly ImportedReportRun[]) {
  const metricDefinitions = imported.some(run => run.source_metrics && Object.hasOwn(run.source_metrics, "durationMs"))
    ? [...definitions, { id: "elapsed_seconds", label: "Attempt elapsed duration", unit: "seconds", source_path: "attempt.durationMs",
      description: "Recorded attempt.durationMs divided by 1000. This is reported attempt elapsed time, not coding-stage duration; no coding/evaluation stage breakdown is inferred." } as const]
    : definitions;
  const selectedDefinitions = metricDefinitions.map(definition =>
    definition.id === "total_tokens" && imported.some(run => run.source_metrics?.token_usage)
      ? { ...definition,
        source_path: imported.every(run => run.source_metrics?.token_usage)
          ? "source_metrics.token_usage.total_tokens" : "results.tokens | source_metrics.token_usage.total_tokens",
        description: "Recorded prompt + completion over audited, distinct captured sessions per attempt; cached input is already included in prompt, not added again. Only complete attempt coverage enters medians. Inspect per-sample source paths and retained partial subtotals." }
      : definition);
  const runs = [...new Map(members.map(member => [
    JSON.stringify([member.run.scenario.id, member.run.profile.id, member.run.id]), member.run,
  ])).values()];
  const samples = runs.flatMap(run => selectedDefinitions.map(definition => {
    const source = imported.find(item => item.id === run.id)?.source_metrics;
    const durations = source?.durations;
    const usage = definition.id === "total_tokens" ? source?.token_usage : undefined;
    const partial = definition.id === "total_tokens" ? source?.partial_turn_tokens : undefined;
    const raw = definition.id === "elapsed_seconds" ? source?.durationMs : definition.id === "total_tokens"
      ? partial ? partial.observed_tokens : usage ? usage.total_tokens : source?.tokens
      : durations !== null && typeof durations === "object" && !Array.isArray(durations) && "codingSeconds" in durations
        ? durations.codingSeconds : undefined;
    const numeric = typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= Number.MAX_SAFE_INTEGER &&
      (definition.unit !== "tokens" || Number.isSafeInteger(raw)) ? raw / (definition.id === "elapsed_seconds" ? 1000 : 1) : undefined;
    const state = partial ? numeric === undefined ? "invalid" as const : "partial" as const : usage && usage.state !== "complete" ? usage.state
      : raw === undefined || raw === null ? "missing" as const
      : numeric !== undefined ? "available" as const : "invalid" as const;
    return {
      id: JSON.stringify([definition.id, run.scenario.id, run.profile.id, run.id]),
      metric_id: definition.id, run_id: run.id, scenario_id: run.scenario.id, profile_id: run.profile.id,
      member_ids: members.filter(member => member.run.id === run.id && member.run.scenario.id === run.scenario.id &&
        member.run.profile.id === run.profile.id).map(member => member.id),
      state, value: state === "available" ? numeric : undefined,
      source_path: partial ? "source_metrics.partial_turn_tokens" : usage ? "source_metrics.token_usage.total_tokens"
        : definition.id === "total_tokens" ? "results.tokens" : definition.source_path,
      source_value: partial ?? usage ?? retainMetricSource(raw),
      reason: partial && state === "partial" ? `Only ${partial.recorded_turns}/${partial.expected_turns} turns recorded usage; the subtotal is not an attempt total.`
        : usage ? usage.reason : state === "missing" ? "The explicitly unit-bearing source field is absent or null."
        : state === "invalid" ? "Expected a finite non-negative number (a safe integer for tokens)." : undefined,
    };
  }));
  const cohorts = [...new Map(runs.map(run => [
    JSON.stringify([run.scenario.id, run.profile.id]), { scenario_id: run.scenario.id, profile_id: run.profile.id },
  ])).values()];
  const summaries = cohorts.flatMap(cohort => selectedDefinitions.map(definition => {
    const selected = samples.filter(sample => sample.scenario_id === cohort.scenario_id &&
      sample.profile_id === cohort.profile_id && sample.metric_id === definition.id);
    const valid = selected.filter(sample => sample.state === "available");
    const statistics = summarizeRunMetric(valid.map(sample => sample.value!));
    return {
      id: JSON.stringify([definition.id, cohort.scenario_id, cohort.profile_id]),
      ...cohort, metric_id: definition.id, population: selected.length,
      missing: selected.filter(sample => sample.state === "missing").length,
      ...(selected.some(sample => sample.metric_id === "total_tokens" &&
        (sample.source_path === "source_metrics.token_usage.total_tokens" || sample.state === "partial"))
        ? { partial: selected.filter(sample => sample.state === "partial").length } : {}),
      invalid: selected.filter(sample => sample.state === "invalid").length,
      sample_ids: selected.map(sample => sample.id), valid_sample_ids: valid.map(sample => sample.id),
      outlier_sample_ids: statistics.n ? valid.filter(sample =>
        sample.value! < statistics.whisker_low! || sample.value! > statistics.whisker_high!).map(sample => sample.id) : [],
      ...statistics,
    };
  }));
  return {
    definitions: selectedDefinitions, samples, summaries,
    methodology: "All valid samples, including tails, are retained. R-7 quartiles; whiskers end at observed values within 1.5 IQR. Gaussian KDE uses robust Silverman bandwidth, 64 points trimmed to the observed range, only for at least 3 nonconstant samples. Violin widths are normalized per profile, not sample counts; each axis label reports n. Densities with n<10 are illustrative, not reliable population estimates. No outliers excluded.",
  };
}
