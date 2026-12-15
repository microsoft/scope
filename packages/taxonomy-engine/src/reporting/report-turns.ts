// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { InteractiveReport } from "../interactive-report.js";
import { summarizeRunMetric } from "../interactive-report-metrics.js";

type Source = {
  members: ReadonlyArray<Pick<InteractiveReport["members"][number], "id" | "run">>;
  imported_results: Pick<InteractiveReport["imported_results"], "runs">;
};
type Gate = Pick<InteractiveReport["comparisons"][number], "kind" | "metric_key" | "label">;
type Completion = {
  state: "available" | "not-reached" | "missing" | "invalid";
  value?: number;
  observed_through?: number;
  first_pass_source_path?: string;
  reason: string;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Overall gate histories, not individual criterion first-pass indices, define completion. */
function completion(gate: unknown, path: string): Completion {
  const object = record(gate);
  if (object?.status === "unavailable") {
    return { state: "missing", reason: "The final gate iteration was interrupted before a judgment was returned." };
  }
  const history = object?.source_verdicts;
  if (history === undefined || history === null || (Array.isArray(history) && !history.length)) {
    return { state: "missing", reason: "Overall gate iteration history is unavailable; completion cannot be inferred from its summary or individual criteria." };
  }
  if (!Array.isArray(history)) return { state: "invalid", reason: "Malformed overall gate history: source_verdicts must be an array." };
  const entries: Array<{ iteration: number; passed: boolean; source_index: number }> = [];
  for (const [source_index, raw] of history.entries()) {
    const entry = record(raw);
    if (!entry || typeof entry.iteration !== "number" || !Number.isSafeInteger(entry.iteration) ||
      entry.iteration < 1 || typeof entry.passed !== "boolean") {
      return { state: "invalid", reason: "Malformed overall gate history: each iteration must be a positive safe integer with a boolean passed verdict." };
    }
    entries.push({ iteration: entry.iteration, passed: entry.passed, source_index });
  }
  entries.sort((a, b) => a.iteration - b.iteration);
  if (entries.some((entry, index) => entry.iteration !== index + 1)) {
    return { state: "invalid", reason: "Incomplete or duplicate overall gate history: contiguous iterations 1..N are required; first completion is not guessed." };
  }
  const observed_through = entries.length;
  const first = entries.find(entry => entry.passed);
  if (first) return { state: "available", value: first.iteration, observed_through,
    first_pass_source_path: `${path}[${first.source_index}]`,
    reason: `First recorded overall gate pass at iteration ${first.iteration}; history observed through iteration ${observed_through}.` };
  if (object?.status === "pass") {
    return { state: "invalid", observed_through, reason: "Gate summary reports pass but no recorded iteration passes; completion history is inconsistent." };
  }
  return { state: "not-reached", observed_through,
    reason: `Not reached: no overall gate pass observed through iteration ${observed_through}. Excluded from completion statistics, not a zero or an iteration-${observed_through} success.` };
}

/**
 * Derives one sample per selected original attempt without changing source JSON.
 * gate is the configured headline identity; profileId maps originals to displayed cohorts.
 */
export function deriveTurnsMetric(source: Source, gate: Gate | undefined, profileId = (id: string) => id) {
  const supported = gate?.kind === "imported-gate";
  const definition = { id: "turns_to_first_pass", unit: "iterations", label: "Turns to first gate pass",
    description: (!supported ? "Unavailable: the configured headline is not an imported overall gate; a gate is not selected implicitly. " : "") +
      `Benchmark coding/evaluation iterations until the first recorded overall ${supported ? `'${gate.metric_key}'` : "headline"} gate pass, not ATIF steps, messages or tool calls. ` +
      "Distributions, medians and means describe observed completions only. Not-reached attempts are disclosed separately, not assigned zero or their last observed iteration. " +
      "Contiguous overall gate histories are required; individual criterion first passes cannot establish completion. " +
      "Iteration samples are discrete; any KDE is descriptive smoothing, not additional observed turns." };
  const attempts = new Map<string, { run: Source["members"][number]["run"]; member_ids: string[] }>();
  for (const member of source.members) {
    const existing = attempts.get(member.run.id);
    if (existing && (existing.run.profile.id !== member.run.profile.id || existing.run.scenario.id !== member.run.scenario.id)) {
      throw new Error(`Turns metric attempt '${member.run.id}' has conflicting scenario/profile ownership`);
    }
    if (existing) {
      if (!existing.member_ids.includes(member.id)) existing.member_ids.push(member.id);
    } else attempts.set(member.run.id, { run: member.run, member_ids: [member.id] });
  }
  const samples = [...attempts.values()].map(({ run, member_ids }) => {
    const matches = source.imported_results.runs.flatMap((item, index) => item.id === run.id ? [{ item, index }] : []);
    const imported = matches.length === 1 ? matches[0] : undefined;
    const source_path = imported && supported
      ? `$.imported_results.runs[${imported.index}].gates[${JSON.stringify(gate.metric_key)}].source_verdicts`
      : "$.imported_results.runs";
    const raw = supported && imported ? imported.item.gates[gate.metric_key] : undefined;
    let result: Completion;
    if (!supported) result = { state: "missing", reason: "Unavailable: the configured headline is not an imported overall gate; no completion gate is inferred." };
    else if (matches.length > 1) result = { state: "invalid", reason: "Duplicate imported attempt records make gate-history ownership ambiguous." };
    else if (!imported) result = { state: "missing", reason: "The selected attempt has no imported gate-history record." };
    else if (imported.item.profileId !== run.profile.id || imported.item.scenarioId !== run.scenario.id) {
      result = { state: "invalid", reason: "Imported gate history does not match the selected attempt's original profile/scenario." };
    } else result = completion(raw, source_path);
    return { id: JSON.stringify([definition.id, run.scenario.id, run.profile.id, run.id]),
      metric_id: definition.id, run_id: run.id, scenario_id: run.scenario.id, profile_id: profileId(run.profile.id),
      original_profile_id: run.profile.id, member_ids, source_path, source_value: record(raw)?.source_verdicts, ...result };
  });

  // Pool original completion samples, never profile medians or percentages.
  const cohorts = new Map<string, typeof samples>();
  for (const sample of samples) {
    const key = JSON.stringify([sample.scenario_id, sample.profile_id]);
    const cohort = cohorts.get(key) ?? [];
    cohort.push(sample);
    cohorts.set(key, cohort);
  }
  const summaries = [...cohorts.entries()].map(([key, selected]) => {
    const valid = selected.filter(sample => sample.state === "available");
    const statistics = summarizeRunMetric(valid.map(sample => {
      if (sample.value === undefined) throw new Error(`Completed attempt '${sample.run_id}' has no iteration value`);
      return sample.value;
    }));
    return { id: JSON.stringify([definition.id, key]), scenario_id: selected[0]!.scenario_id,
      profile_id: selected[0]!.profile_id, metric_id: definition.id, population: selected.length,
      missing: selected.filter(sample => sample.state === "missing").length,
      invalid: selected.filter(sample => sample.state === "invalid").length,
      not_reached: selected.filter(sample => sample.state === "not-reached").length,
      mean: valid.length ? valid.reduce((sum, sample) => sum + sample.value!, 0) / valid.length : undefined,
      sample_ids: selected.map(sample => sample.id), valid_sample_ids: valid.map(sample => sample.id),
      outlier_sample_ids: valid.filter(sample => sample.value! < statistics.whisker_low! ||
        sample.value! > statistics.whisker_high!).map(sample => sample.id), ...statistics };
  });
  return { definition, samples, summaries };
}
