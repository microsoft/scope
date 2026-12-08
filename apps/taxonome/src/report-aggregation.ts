// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { InteractiveReport } from "taxonomy-engine";
import { summarizeRunMetric } from "../../../packages/taxonomy-engine/dist/interactive-report-metrics.js";
import { profileExecutionContext, reportProfilePresentation } from "./report-comparison.js";
export * from "./report-comparison.js";
export * from "./report-format.js";
export * from "./report-turns.js";
export * from "./report-balance.js";
export * from "./report-completion.js";
export * from "./report-output-turns.js";
export * from "./report-output-steps.js";
export * from "./report-evidence.js";

type Comparison = InteractiveReport["comparisons"][number];
type Sample = InteractiveReport["run_metrics"]["samples"][number];
type Summary = InteractiveReport["run_metrics"]["summaries"][number];

/** Stable JSON equality for already-validated report values, independent of object key order. */
function canonical(value: unknown): string {
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Derived browser view only: source JSON and all original evidence remain untouched. */
export function aggregateReportProfiles(source: InteractiveReport, enabled: boolean) {
  const projection = reportProfilePresentation(source, enabled);
  const originalMembers = new Map(source.members.map(member => [member.id, member]));
  const originalSamples = new Map(source.run_metrics.samples.map(sample => [sample.id, sample]));
  if (!projection.active) return { report: source, enabled: false, projection, originalMembers, originalSamples };

  const groupId = (id: string) => projection.identity(id).group.id;
  const profiles = projection.groups.map(group => ({
    id: group.id, label: group.title,
    metadata: {
      configured_capabilities: group.configuration,
      source_profiles: source.profiles.filter(profile => group.profileIds.includes(profile.id)),
      ...(group.baseline ? { report_reference: `Pooled reference contains the explicit original pin ${source.baseline_profile_id}. ` +
        `${group.profileIds.length} exact profile versions contribute retained records; denominators are shown beside each measurement. ` +
        "This is an unpaired descriptive reference, not a new experimental pin." } : {}),
    },
  }));
  const baselineId = projection.groups.find(group => group.profileIds.includes(source.baseline_profile_id))?.id ?? source.baseline_profile_id;
  const members = source.members.map(member => ({ ...member, run: { ...member.run,
    profile: { id: groupId(member.run.profile.id), label: projection.identity(member.run.profile.id).group.title },
  } }));
  const imported = source.imported_results.runs.map(run => ({ ...run, profileId: groupId(run.profileId) }));
  if (new Set(imported.map(run => run.id)).size !== imported.length) throw new Error("Duplicate original attempt identity in grouped report");

  // Deduplicate at metric × scenario × original attempt grain, never by value or iteration.
  const sampleMap = new Map<string, Sample & { original_profile_ids: string[]; original_sample_ids: string[] }>();
  const owners = new Map<string, string>();
  for (const sample of source.run_metrics.samples) {
    const key = canonical([sample.metric_id, sample.scenario_id, sample.run_id]);
    const owner = groupId(sample.profile_id);
    if (owners.has(key) && owners.get(key) !== owner) throw new Error("One metric attempt belongs to incompatible component-version groups");
    owners.set(key, owner);
    const existing = sampleMap.get(key);
    if (existing) {
      if (canonical([existing.state, existing.value, existing.source_path, existing.source_value]) !==
          canonical([sample.state, sample.value, sample.source_path, sample.source_value])) {
        throw new Error(`Conflicting duplicate metric sample for original attempt ${sample.run_id}`);
      }
      existing.member_ids = [...new Set([...existing.member_ids, ...sample.member_ids])];
      existing.original_profile_ids = [...new Set([...existing.original_profile_ids, sample.profile_id])];
      existing.original_sample_ids = [...new Set([...existing.original_sample_ids, sample.id])];
    } else sampleMap.set(key, { ...sample, member_ids: [...sample.member_ids], profile_id: owner,
      original_profile_ids: [sample.profile_id], original_sample_ids: [sample.id] });
  }
  const samples = [...sampleMap.values()];
  const summaries: Summary[] = source.scenarios.flatMap(scenario => profiles.flatMap(profile =>
    source.run_metrics.definitions.flatMap(definition => {
      const selected = samples.filter(sample => sample.scenario_id === scenario.id &&
        sample.profile_id === profile.id && sample.metric_id === definition.id);
      if (!selected.length) return [];
      const valid = selected.filter(sample => sample.state === "available");
      const statistics = summarizeRunMetric(valid.map(sample => {
        if (sample.value === undefined) throw new Error(`Available sample ${sample.id} has no value`);
        return sample.value;
      }));
      return [{ id: canonical([definition.id, scenario.id, profile.id]), scenario_id: scenario.id,
        profile_id: profile.id, metric_id: definition.id, population: selected.length,
        missing: selected.filter(sample => sample.state === "missing").length,
        partial: selected.filter(sample => sample.state === "partial").length,
        invalid: selected.filter(sample => sample.state === "invalid").length,
        sample_ids: selected.map(sample => sample.id), valid_sample_ids: valid.map(sample => sample.id),
        outlier_sample_ids: valid.filter(sample => sample.value! < statistics.whisker_low! ||
          sample.value! > statistics.whisker_high!).map(sample => sample.id), ...statistics }];
    })));

  // Rebuild every rate from its eligible underlying members/attempts, not profile percentages.
  const measures: Array<Omit<Comparison, "baseline" | "delta_pp" | "verdict" | "not_comparable_reason">> = [];
  for (const scenario of source.scenarios) for (const profile of profiles) {
    const cohort = members.filter(member => member.run.scenario.id === scenario.id && member.run.profile.id === profile.id);
    if (!cohort.length) continue;
    const originals = projection.groups.find(group => group.id === profile.id)!.profileIds;
    const definitions = [...new Map(source.comparisons.filter(item => item.scenario_id === scenario.id &&
      originals.includes(item.profile_id)).map(item => [canonical([item.kind, item.metric_key]), item])).values()];
    for (const definition of definitions) {
      let population: string[], positive: string[], assessed: string[];
      let numerator: number, denominator: number;
      if (definition.kind === "taxonomy") {
        const states = cohort.map(member => ({ id: member.id,
          coverage: member.coverage.find(item => item.element_id === definition.metric_key) }));
        if (states.some(item => !item.coverage)) throw new Error("Grouped taxonomy member is missing its coverage slot");
        population = [...new Set(states.map(item => item.id))];
        positive = states.filter(item => item.coverage!.state === "observed").map(item => item.coverage!.evaluation_id!);
        assessed = states.filter(item => ["observed", "negative"].includes(item.coverage!.state)).map(item => item.coverage!.evaluation_id!);
        numerator = positive.length;
        denominator = assessed.length;
      } else {
        population = [...new Set(cohort.map(member => member.run.id))];
        const runs = imported.filter(run => run.scenarioId === scenario.id && run.profileId === profile.id);
        const verdict = (run: typeof runs[number]) => definition.kind === "imported-gate"
          ? run.gates[definition.metric_key]?.status : run.criteria[definition.metric_key]?.result;
        positive = runs.filter(run => verdict(run) === "pass").map(run => run.id);
        assessed = runs.filter(run => ["pass", "fail"].includes(verdict(run))).map(run => run.id);
        numerator = new Set(positive).size;
        denominator = new Set(assessed).size;
      }
      const limitations = [...new Set(source.comparisons.filter(item => originals.includes(item.profile_id) &&
        item.scenario_id === scenario.id && item.kind === definition.kind && item.metric_key === definition.metric_key)
        .map(item => item.measurement_limitation).filter((value): value is string => value !== undefined))];
      const positiveRefs = [...new Set(positive)], denominatorRefs = [...new Set(assessed)];
      measures.push({ id: canonical([definition.kind, scenario.id, profile.id, definition.metric_key]),
        kind: definition.kind, scenario_id: scenario.id, profile_id: profile.id,
        label: definition.label, metric_key: definition.metric_key, direction: definition.direction,
        numerator, denominator, population: population.length,
        positive_refs: positiveRefs, denominator_refs: denominatorRefs, population_refs: population,
        ...(limitations.length ? { measurement_limitation: limitations.join(" ") } : {}) });
    }
  }
  const contexts = new Map(projection.groups.map(group => [group.id, [...new Set(group.profileIds.map(id =>
    canonical(profileExecutionContext(source, id).value)))]]));
  const comparisons: Comparison[] = measures.map(measure => {
    const baseline = measures.find(item => item.profile_id === baselineId && item.scenario_id === measure.scenario_id &&
      item.kind === measure.kind && item.metric_key === measure.metric_key);
    const context = contexts.get(measure.profile_id)!, reference = contexts.get(baselineId);
    const reason = measure.measurement_limitation ?? baseline?.measurement_limitation ??
      (!baseline || !reference ? "No recorded baseline cohort for this measurement; the original pin is not reselected."
        : context.length !== 1 || reference.length !== 1
        ? "Pooled members have different recorded model, harness or instruction contexts; effects are Not comparable."
        : context[0] !== reference[0] ? "Recorded model, harness or instruction context differs from the pooled reference." : undefined);
    // Same complete-cohort/direction boundary as compareMeasure; no average of prior deltas.
    const comparable = !reason && baseline && measure.direction === baseline.direction &&
      measure.denominator > 0 && baseline.denominator > 0 &&
      measure.denominator === measure.population && baseline.denominator === baseline.population;
    const delta = comparable ? 100 * (measure.numerator / measure.denominator - baseline.numerator / baseline.denominator) : null;
    const verdict: Comparison["verdict"] = delta === null ? "Not comparable" : delta === 0 ? "No change"
      : measure.direction === "undirected" ? "Difference" : (delta > 0) === (measure.direction === "higher") ? "Lift" : "Drag";
    return { ...measure, baseline, delta_pp: delta, verdict, ...(reason ? { not_comparable_reason: reason } : {}) };
  });

  const groups = source.scenarios.flatMap(scenario => profiles.flatMap(profile => {
    const cohort = members.filter(member => member.run.scenario.id === scenario.id && member.run.profile.id === profile.id);
    if (!cohort.length) return [];
    const originals = projection.groups.find(group => group.id === profile.id)!.profileIds;
    const originalGroups = source.aggregates.groups.filter(group => group.scenario.id === scenario.id && originals.includes(group.profile.id));
    const behaviors = source.taxonomy.elements.map(element => {
      const states = cohort.map(member => member.coverage.find(item => item.element_id === element.id)!.state);
      const evaluations = source.evaluations.filter(record => cohort.some(member => member.id === record.member_id) &&
        record.evaluation.element.id === element.id);
      const sources = new Map<string, { source: Record<string, unknown>; evidence: Map<string, unknown>; runs: Set<string> }>();
      for (const group of originalGroups) {
        for (const attribution of group.behaviors.find(item => item.element_id === element.id)?.sources ?? []) {
          const key = canonical([attribution.source.surface_id, attribution.source.id]);
          const target = sources.get(key) ?? { source: attribution.source, evidence: new Map(), runs: new Set<string>() };
          for (const value of attribution.evidence) {
            if (!value || typeof value !== "object" || !("run_id" in value) || typeof value.run_id !== "string" ||
                !("occurrence" in value) || typeof value.occurrence !== "number" || !originalMembers.has(value.run_id)) {
              throw new Error("Grouped source evidence needs an original member and occurrence identity");
            }
            const event = canonical([value.run_id, value.occurrence]);
            if (target.evidence.has(event) && canonical(target.evidence.get(event)) !== canonical(value)) {
              throw new Error("Conflicting duplicate source occurrence");
            }
            target.evidence.set(event, value);
            target.runs.add(value.run_id);
          }
          sources.set(key, target);
        }
      }
      return { element_id: element.id, label: element.label, ...(element.category_id ? { category_id: element.category_id } : {}),
        coverage: { total: states.length, assessed: states.filter(state => ["observed", "negative"].includes(state)).length,
          negative: states.filter(state => state === "negative").length,
          unknown: states.filter(state => ["indeterminate", "missing", "not-evaluable"].includes(state)).length,
          inapplicable: states.filter(state => state === "inapplicable").length, error: states.filter(state => state === "failed").length,
          missing: states.filter(state => ["missing", "not-evaluable"].includes(state)).length,
          not_evaluable: originalGroups.reduce((count, group) =>
            count + (group.behaviors.find(item => item.element_id === element.id)?.coverage.not_evaluable ?? 0), 0) },
        distinct_runs: states.filter(state => state === "observed").length,
        occurrences: evaluations.reduce((count, record) => count + (record.evaluation.status === "succeeded" && record.evaluation.result.state === "completed" &&
          record.evaluation.result.observed ? record.evaluation.result.occurrences.length : 0), 0),
        evidence: originalGroups.flatMap(group => group.behaviors.find(item => item.element_id === element.id)?.evidence ?? []),
        sources: [...sources.values()].map(item => ({ source: item.source, occurrences: item.evidence.size,
          distinct_runs: item.runs.size, evidence: [...item.evidence.values()] })) };
    });
    return [{ scenario, profile: { id: profile.id, label: profile.label }, behaviors }];
  }));
  const pooled: InteractiveReport = { ...source, profiles, members, baseline_profile_id: baselineId,
    imported_results: { ...source.imported_results, runs: imported }, comparisons,
    run_metrics: { ...source.run_metrics, samples, summaries,
      methodology: `${source.run_metrics.methodology} Grouping ON pools eligible original attempt samples across component revisions; original profile/sample IDs remain available in evidence. Partial token totals remain excluded.` },
    aggregates: { ...source.aggregates, groups },
    summaries: source.scenarios.flatMap(scenario => profiles.flatMap(profile =>
      (["taxonomy", "imported-criterion", "imported-gate"] as const).map(kind => {
        const selected = comparisons.filter(item => item.scenario_id === scenario.id && item.profile_id === profile.id && item.kind === kind);
        const verdicts = new Set(selected.map(item => item.verdict));
        const verdict: InteractiveReport["summaries"][number]["verdict"] = !selected.length || verdicts.has("Not comparable") ? "Not comparable"
          : verdicts.has("Lift") && verdicts.has("Drag") ? "Mixed" : verdicts.has("Lift") ? "Lift"
            : verdicts.has("Drag") ? "Drag" : verdicts.has("Difference") ? "Difference" : "No change";
        return { scenario_id: scenario.id, profile_id: profile.id, kind, verdict,
          comparison_ids: selected.map(item => item.id), comparable_dimensions: selected.filter(item => item.delta_pp !== null).length,
          incomparable_dimensions: selected.filter(item => item.delta_pp === null).length };
      }))),
  };
  return { report: pooled, enabled: true, projection, originalMembers, originalSamples };
}
