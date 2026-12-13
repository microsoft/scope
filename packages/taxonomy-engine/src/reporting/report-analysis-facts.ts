// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { InteractiveReport } from "../interactive-report.js";
import { reportAnalysisFactsSchema, type ReportAnalysisFacts } from "../report-analysis-contract.js";
import { aggregateReportProfiles } from "./report-aggregation.js";
import { deriveContextBalance } from "./report-balance.js";
import { completionByTurn, integratedCompletionLift } from "./report-completion.js";
import { deriveTurnsMetric } from "./report-turns.js";

/** Freezes the same pooled statistics used by charts, never model-authored arithmetic. */
export function buildReportAnalysisFacts(source: InteractiveReport): ReportAnalysisFacts {
  const { report, projection } = aggregateReportProfiles(source, true);
  const facts: ReportAnalysisFacts["facts"] = [];
  const add = (fact: Omit<typeof facts[number], "id">) => facts.push({ id: `fact-${facts.length + 1}`, ...fact });
  const surfaces = projection.active ? projection.groups.map(group => ({
    id: group.id, label: group.title, profile_ids: [...group.profileIds],
  })) : source.profiles.map(profile => ({ id: profile.id, label: profile.label, profile_ids: [profile.id] }));
  const surfacesByProfile = new Map(surfaces.flatMap(surface =>
    surface.profile_ids.map(profileId => [profileId, surface] as const)));
  const turns = deriveTurnsMetric(source, source.headline_metric,
    id => projection.active ? projection.identity(id).group.id : id);
  const context_counts: ReportAnalysisFacts["context_counts"] = [];
  for (const scenario of source.scenarios) {
    const balance = deriveContextBalance(source, scenario.id, true);
    const attempts = new Map(balance.attempts.map(attempt => [attempt.id, attempt]));
    const columns = new Map(balance.columns.map(column => [column.id, column]));
    for (const row of balance.rows) for (const cell of row.cells) {
      // Balance columns can merge equal inventories while analysis retains exact unversioned profiles.
      const column = columns.get(cell.column_id)!;
      const bySurface = new Map<string, string[]>();
      for (const profileId of column.profile_ids) {
        const surface = surfacesByProfile.get(profileId);
        if (!surface) throw new Error("Context balance surface does not resolve in frozen report");
        if (!bySurface.has(surface.id)) bySurface.set(surface.id, []);
      }
      for (const attemptId of cell.attempt_ids) {
        const attempt = attempts.get(attemptId);
        const surface = attempt && surfacesByProfile.get(attempt.profile_id);
        const population = surface && bySurface.get(surface.id);
        if (!population) throw new Error("Context balance attempt surface does not resolve in frozen report");
        population.push(attemptId);
      }
      for (const [surfaceId, attemptIds] of bySurface) {
        context_counts.push({ scenario_id: scenario.id, context_id: row.id, surface_id: surfaceId,
          count: attemptIds.length, attempt_ids: attemptIds,
          recorded_profile_context: row.profile_context, native_agents: row.native_agents });
      }
    }
    const curve = completionByTurn(source, turns.samples.filter(sample => sample.scenario_id === scenario.id), source.headline_metric);
    for (const lift of integratedCompletionLift(curve, report.baseline_profile_id,
      report.comparisons.filter(item => item.scenario_id === scenario.id &&
        item.kind === source.headline_metric?.kind && item.metric_key === source.headline_metric?.metric_key))) {
      add({ surface_id: lift.profile_id, scenario_id: scenario.id, kind: "completion", key: "multi_turn_lift",
        value: lift.delta_pp, unit: "percentage-points", grain: "attempt", denominator: lift.known,
        population: lift.population, source_pointers: ["/imported_results/runs", "/members", ...(source.provenance !== undefined ? ["/provenance"] : [])],
        limitation: `${lift.not_comparable_reason ?? "Descriptive, unpaired; observed context mix, not causality."} ` +
          `Common horizon ${curve.horizon} turns (${curve.horizon_basis}); baseline known ${lift.baseline_known}/${lift.baseline_population}.` });
      add({ surface_id: lift.profile_id, scenario_id: scenario.id, kind: "completion", key: "common_horizon",
        value: curve.horizon, unit: "turns", grain: "attempt", denominator: lift.known, population: lift.population,
        source_pointers: ["/imported_results/runs"], limitation: curve.horizon_basis });
    }
  }
  for (const comparison of report.comparisons) {
    const base = { surface_id: comparison.profile_id, scenario_id: comparison.scenario_id,
      grain: comparison.kind === "taxonomy" ? "trajectory" as const : "attempt" as const,
      denominator: comparison.denominator, population: comparison.population,
      source_pointers: [comparison.kind === "taxonomy" ? "/members" : "/imported_results/runs"],
      limitation: comparison.not_comparable_reason ?? comparison.measurement_limitation ??
        "Descriptive, unpaired pooled context mix; missing is not negative. Direction: " + comparison.direction };
    add({ ...base, kind: comparison.kind === "taxonomy" ? "behavior" : "outcome",
      key: `${comparison.kind}:${comparison.metric_key}:positive`, value: comparison.numerator, unit: "count" });
    add({ ...base, kind: "coverage", key: `${comparison.kind}:${comparison.metric_key}:assessed`,
      value: comparison.denominator, unit: "count" });
    add({ ...base, kind: comparison.kind === "taxonomy" ? "behavior" : "outcome",
      key: `${comparison.kind}:${comparison.metric_key}:delta`, value: comparison.delta_pp, unit: "percentage-points" });
  }
  for (const summary of report.run_metrics.summaries) {
    const definition = report.run_metrics.definitions.find(item => item.id === summary.metric_id)!;
    for (const field of ["min", "q1", "median", "q3", "max", "whisker_low", "whisker_high"] as const) {
      add({ surface_id: summary.profile_id, scenario_id: summary.scenario_id,
        kind: definition.unit === "tokens" ? "tokens" : "duration", key: `${definition.id}:${field}`,
        value: summary[field] ?? null, unit: definition.unit, grain: "attempt", denominator: summary.n,
        population: summary.population, source_pointers: ["/run_metrics/samples", "/imported_results/runs"],
        limitation: `${definition.description} Missing ${summary.missing}, invalid ${summary.invalid}, partial ${summary.partial ?? 0}; only available samples enter distributions.` });
    }
  }
  return reportAnalysisFactsSchema.parse({
    version: "taxonome/report-facts/v1", grouping: "product-surface-pooled",
    baseline_profile_id: source.baseline_profile_id, baseline_surface_id: report.baseline_profile_id,
    surfaces, context_counts, facts,
  });
}
