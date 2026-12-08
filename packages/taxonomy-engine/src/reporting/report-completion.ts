// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { deriveTurnsMetric } from "./report-turns.js";
import type { InteractiveReport } from "../interactive-report.js";
import { reportProfilePresentation } from "./report-comparison.js";

type Sample = ReturnType<typeof deriveTurnsMetric>["samples"][number];
type Gate = Parameters<typeof deriveTurnsMetric>[1];
type Source = { provenance?: unknown };

/** Full-report product identities keep categorical hues stable under filtering and baseline changes. */
export function completionSeriesStyles(
  source: Parameters<typeof reportProfilePresentation>[0], aggregateVersions: boolean,
) {
  const families = reportProfilePresentation({ profiles: source.profiles, baseline_profile_id: "" }, true);
  const display = reportProfilePresentation(source, aggregateVersions);
  const keys = [...families.groups.map(group => group.key)].sort();
  // Give every displayed revision a color before reusing hues with a dash pattern.
  const revisions = families.groups.flatMap(group => [...group.profileIds].sort().map((id, revision) =>
    ({ id, revision, family: keys.indexOf(group.key) })))
    .sort((left, right) => left.revision - right.revision || left.family - right.family);
  const exactRanks = new Map(revisions.map((profile, rank) => [profile.id, rank]));
  // Reuse existing theme-aware report hues; their use here is categorical, never a verdict.
  const colors = ["hsl(var(--primary))", "var(--status-success)", "var(--status-danger)",
    "hsl(var(--foreground))", "hsl(var(--muted-foreground))"];
  const tokens = ["--primary", "--status-success", "--status-danger", "--foreground", "--muted-foreground"];
  return new Map(source.profiles.map(profile => {
    const family = families.identity(profile.id).group;
    const index = keys.indexOf(family.key);
    const rank = display.active ? index : exactRanks.get(profile.id)!;
    const cycle = Math.floor(rank / colors.length);
    return [display.active ? display.identity(profile.id).group.id : profile.id, {
      family_key: family.key, color: colors[rank % colors.length]!, color_token: tokens[rank % tokens.length]!,
      dash: cycle === 0 ? "" : `${2 + cycle * 2} ${3 + cycle % 3}`,
    }];
  }));
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/**
 * Optional recorded Scope snapshot evidence, not a guessed budget or status mapping.
 * A terminal failure must match the imported gate history exactly before carrying forward.
 */
function attemptSupport(source: Source, sample: Sample, gate: Gate) {
  const snapshot = object(object(source.provenance)?.source_snapshot);
  const requests = snapshot?.requests;
  const matches: Array<{ request: Record<string, unknown>; attempt: Record<string, unknown>; path: string }> = [];
  if (Array.isArray(requests)) for (const [requestIndex, entry] of requests.entries()) {
    const request = object(object(entry)?.request);
    const attempts = object(entry)?.attempts;
    if (!request || !Array.isArray(attempts)) continue;
    for (const [attemptIndex, raw] of attempts.entries()) {
      const attempt = object(raw);
      if (!attempt || (attempt._id ?? attempt.id) !== sample.run_id) continue;
      // Some immutable nested snapshots omit redundant requestId; explicit conflicts never match.
      if (attempt.requestId !== undefined && attempt.requestId !== (request._id ?? request.id)) continue;
      matches.push({ request, attempt,
        path: `$.provenance.source_snapshot.requests[${requestIndex}].attempts[${attemptIndex}]` });
    }
  }
  if (matches.length !== 1) return { terminal_failure: false, note: matches.length
    ? "Ambiguous snapshot attempt ownership; no configured budget or terminal carry-forward inferred."
    : "No uniquely linked original request/attempt snapshot; no configured budget or terminal carry-forward inferred." };
  const { request, attempt, path } = matches[0]!;
  const budget = request.maxIterations;
  const configured_budget = typeof budget === "number" && Number.isSafeInteger(budget) && budget > 0 ? budget : undefined;
  const turns = attempt.turns;
  const original = Array.isArray(turns) ? turns.map(object).filter(turn => turn?.gate === gate?.metric_key) : [];
  const history = sample.source_value;
  const complete = Array.isArray(history) && original.length === history.length &&
    original.every(turn => {
      const matching = history.map(object).filter(entry => entry?.iteration === turn?.iteration);
      return matching.length === 1 && matching[0]?.passed === turn?.passed;
    }) && new Set(original.map(turn => turn?.iteration)).size === original.length;
  const finished = typeof attempt.finishedAt === "string" && Number.isFinite(Date.parse(attempt.finishedAt));
  const terminal_failure = sample.state === "not-reached" && attempt.status === "done" &&
    attempt.outcome === "failed" && finished && complete && configured_budget !== undefined;
  return { configured_budget, terminal_failure, snapshot_path: path,
    budget_source_path: `${path.slice(0, path.lastIndexOf(".attempts["))}.request.maxIterations`,
    terminal_source: { status: attempt.status, outcome: attempt.outcome, finishedAt: attempt.finishedAt,
      gate_history_matches: complete },
    note: terminal_failure
      ? "Confirmed finished failed attempt with matching complete recorded gate history. Absorbing noncompletion for this submitted attempt, not hypothetical extra turns."
      : "Terminal noncompletion is not established; any no-pass history is supported only through its last observed iteration." };
}

/**
 * Fixed-denominator cumulative completion, never a Kaplan–Meier or completers-only estimate.
 * Missing/invalid histories remain unknown. One common horizon prevents unsupported tails.
 */
export function completionByTurn(source: Source, samples: readonly Sample[], gate: Gate) {
  const seen = new Set<string>();
  const attempts = samples.map(sample => {
    if (seen.has(sample.run_id)) throw new Error(`Duplicate completion-curve attempt ${sample.run_id}`);
    seen.add(sample.run_id);
    const support = attemptSupport(source, sample, gate);
    const budgetConflict = support.configured_budget !== undefined &&
      sample.observed_through !== undefined && sample.observed_through > support.configured_budget;
    const known = (sample.state === "available" || sample.state === "not-reached") && !budgetConflict;
    return { ...sample, ...support, known, budget_conflict: budgetConflict };
  });
  const known = attempts.filter(attempt => attempt.known);
  // A known first pass is an absorbing event. A still-open nonpass cannot be extended.
  const allBudgets = known.length > 0 && known.every(attempt => attempt.configured_budget !== undefined);
  const observedMaximum = Math.max(0, ...known.map(attempt => attempt.observed_through ?? 0));
  let horizon = known.length ? (allBudgets
    ? Math.min(...known.map(attempt => attempt.configured_budget!)) : observedMaximum) : 0;
  for (const attempt of known) {
    if (attempt.configured_budget !== undefined) horizon = Math.min(horizon, attempt.configured_budget);
    if (attempt.state === "not-reached" && !attempt.terminal_failure) {
      horizon = Math.min(horizon, attempt.observed_through ?? 0);
    }
  }
  if (horizon > 10_000) throw new Error("Completion curve exceeds 10,000 integer budgets; select a smaller supported cohort or add explicit large-budget rendering support.");
  const cohorts = new Map<string, typeof attempts>();
  for (const attempt of attempts) {
    const key = JSON.stringify([attempt.scenario_id, attempt.profile_id]);
    const cohort = cohorts.get(key) ?? [];
    cohort.push(attempt);
    cohorts.set(key, cohort);
  }
  if (new Set(attempts.map(attempt => attempt.scenario_id)).size > 1) {
    throw new Error("Completion curves must be scoped to one scenario; do not pool task histories");
  }
  const series = [...cohorts.values()].map(cohort => {
    const eligible = cohort.filter(attempt => attempt.known);
    return { profile_id: cohort[0]!.profile_id, population: cohort.length, denominator: eligible.length,
      missing: cohort.filter(attempt => attempt.state === "missing").length,
      invalid: cohort.filter(attempt => attempt.state === "invalid" || attempt.budget_conflict).length,
      unknown: cohort.length - eligible.length,
      terminal_failures: eligible.filter(attempt => attempt.terminal_failure).length,
      observed_noncompleters: eligible.filter(attempt => attempt.state === "not-reached" && !attempt.terminal_failure).length,
      attempt_ids: cohort.map(attempt => attempt.run_id),
      denominator_ids: eligible.map(attempt => attempt.run_id),
      points: eligible.length ? Array.from({ length: horizon }, (_, index) => {
        const turn = index + 1;
        const completed = eligible.filter(attempt => attempt.state === "available" && attempt.value! <= turn);
        return { turn, completed: completed.length, denominator: eligible.length, population: cohort.length,
          rate: completed.length / eligible.length, completed_ids: completed.map(attempt => attempt.run_id) };
      }) : [] };
  });
  const restricted = known.some(attempt => attempt.state === "not-reached" && !attempt.terminal_failure &&
    attempt.observed_through === horizon);
  return { horizon, horizon_basis: restricted ? "common observed support"
    : allBudgets ? "common configured budget" : "recorded observation horizon",
    configured_budgets: [...new Set(known.flatMap(attempt =>
      attempt.configured_budget === undefined ? [] : [attempt.configured_budget]))].sort((a, b) => a - b),
    restricted_by_open_history: restricted,
    population: attempts.length, known: known.length, unknown: attempts.length - known.length, attempts, series };
}

/**
 * Integrates first-completion shares at equally weighted integer budgets 1..B.
 * The caller supplies one scenario's full curve (including the pinned baseline)
 * and its existing primary-gate comparisons, which own context compatibility.
 * Missing histories never earn a zero score or an apparently favorable delta.
 */
export function integratedCompletionLift(
  curve: ReturnType<typeof completionByTurn>,
  baselineProfileId: string,
  comparisons: ReadonlyArray<Pick<InteractiveReport["comparisons"][number],
    "profile_id" | "delta_pp" | "not_comparable_reason">>,
) {
  const baseline = curve.series.find(series => series.profile_id === baselineProfileId);
  const score = (series: typeof baseline) => series?.denominator && curve.horizon > 0
    ? series.points.reduce((sum, point) => sum + point.completed, 0) / (curve.horizon * series.denominator)
    : undefined;
  return curve.series.map(series => {
    const comparison = comparisons.find(item => item.profile_id === series.profile_id);
    const reason = !baseline ? "The pinned baseline has no attempts in this scenario."
      : curve.horizon < 1 ? "No common supported turn budget or overall gate history is available."
      : series.unknown || baseline.unknown ? "Complete profile and baseline gate histories are required; missing or invalid histories are unknown, not failures."
      : !series.denominator || !baseline.denominator ? "Profile and baseline must both contain attempts."
      : !comparison || comparison.delta_pp === null
        ? comparison?.not_comparable_reason ?? "The primary gate has no complete, compatible baseline comparison."
        : undefined;
    const profileScore = !series.unknown ? score(series) : undefined;
    const baselineScore = baseline && !baseline.unknown ? score(baseline) : undefined;
    const delta = !reason && profileScore !== undefined && baselineScore !== undefined
      ? 100 * (profileScore - baselineScore) : null;
    return { profile_id: series.profile_id, horizon: curve.horizon,
      population: series.population, known: series.denominator, unknown: series.unknown,
      baseline_population: baseline?.population ?? 0, baseline_known: baseline?.denominator ?? 0,
      score: profileScore, baseline_score: baselineScore, delta_pp: delta,
      verdict: delta === null ? "Not comparable" : delta === 0 ? "No change" : delta > 0 ? "Lift" : "Drag",
      ...(reason ? { not_comparable_reason: reason } : {}) };
  });
}
