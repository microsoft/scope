// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Spec } from "vega";
import type { InteractiveReport } from "taxonomy-engine";
import type { completionByTurn } from "./report-completion.js";
import { distributionDomain } from "./report-comparison.js";
import { computeBagplot } from "./report-bagplot.js";

type Attempt = ReturnType<typeof completionByTurn>["attempts"][number];
type Source = {
  members: Pick<InteractiveReport["members"][number], "id" | "run" | "identity">[];
  imported_results: { runs: Pick<InteractiveReport["imported_results"]["runs"][number],
    "id" | "profileId" | "scenarioId" | "source_metrics">[] };
};
type Component = NonNullable<Source["imported_results"]["runs"][number]["source_metrics"]>["token_usage"];
type State = "available" | "partial" | "missing" | "invalid";

/** Prefix-only token pairing: one original attempt, one explicit endpoint, no metric-slot join. */
export function deriveOutputTurns(source: Source, attempts: readonly Attempt[]) {
  const members = new Map(source.members.map(member => [member.id, member]));
  if (members.size !== source.members.length) throw new Error("Duplicate output/turn member identity");
  if (new Set(attempts.map(attempt => attempt.run_id)).size !== attempts.length) {
    throw new Error("Duplicate output/turn attempt identity");
  }
  if (new Set(attempts.map(attempt => attempt.scenario_id)).size > 1) {
    throw new Error("Output/turn pairs must be scoped to one scenario; do not pool task histories");
  }
  const pairs = attempts.map(attempt => {
    const outcome = attempt.state === "available" ? "completed"
      : attempt.terminal_failure ? "terminal-failure" : "no-pass-observed";
    const turn = attempt.state === "available" ? attempt.value : attempt.observed_through;
    const refs: Array<{ member_id: string; iteration: number; completion_tokens: number;
      source_path: string; input_sha256: string; session_id: string }> = [];
    const base = { run_id: attempt.run_id, profile_id: attempt.profile_id, original_profile_id: attempt.original_profile_id,
      scenario_id: attempt.scenario_id, member_ids: attempt.member_ids, outcome, turn,
      gate_source_path: attempt.source_path, first_pass_source_path: attempt.first_pass_source_path,
      component_refs: refs };
    const unavailable = (state: State, reason: string): typeof base & { state: State; reason: string; output_tokens: number | undefined } =>
      ({ ...base, state, reason, output_tokens: undefined });
    if (!attempt.known || !turn) return unavailable(attempt.state === "invalid" || attempt.budget_conflict ? "invalid" : "missing",
      "No unambiguous supported first-pass/stopping iteration; missing or invalid gate histories are not paired.");
    if (!Number.isSafeInteger(turn) || turn > 10_000) throw new Error("Output/turn pairing requires a supported positive endpoint at most 10,000 iterations.");
    const matches = source.imported_results.runs.flatMap((run, index) => run.id === attempt.run_id ? [{ run, index }] : []);
    if (matches.length !== 1) return unavailable(matches.length ? "invalid" : "missing", "Original token-usage attempt association is absent or ambiguous.");
    const { run, index } = matches[0]!;
    if (run.profileId !== attempt.original_profile_id || run.scenarioId !== attempt.scenario_id) {
      return unavailable("invalid", "Token usage belongs to a different original profile or scenario.");
    }
    const usage: Component = run.source_metrics?.token_usage;
    if (!usage) return unavailable("missing", "Audited per-session output counters are unavailable; undifferentiated total tokens cannot establish output tokens.");
    if (usage.policy !== "session-local/prompt-includes-cached" || usage.state === "invalid") {
      return unavailable("invalid", "Token source policy is unsupported or its captured-session audit is invalid.");
    }
    const sessions = new Set<string>();
    let output = 0, priorEnd = -Infinity;
    for (let iteration = 1; iteration <= turn; iteration++) {
      // This explicit imported manifest identity is not inferred from array order or prose labels.
      const id = `${attempt.run_id}/iteration/${iteration}`;
      const member = members.get(id);
      if (!member || !attempt.member_ids.includes(id)) {
        return unavailable("missing", "Explicit attempt/iteration member identity is unavailable; a trajectory order is not guessed.");
      }
      if (member.run.id !== attempt.run_id || member.run.profile.id !== attempt.original_profile_id ||
        member.run.scenario.id !== attempt.scenario_id) return unavailable("invalid", "Iteration member ownership does not match the paired original attempt.");
      const components = usage.components.flatMap((component, componentIndex) =>
        component.member_id === id ? [{ component, componentIndex }] : []);
      if (components.length !== 1) return unavailable(components.length ? "invalid" : "partial", "A prefix iteration has missing or duplicate token components.");
      const { component, componentIndex } = components[0]!;
      if (component.state !== "available") return unavailable(component.state === "invalid" ? "invalid" : "partial",
        "Not every iteration through this endpoint has audited output tokens; a partial subtotal is not a complete pair.");
      const value = component.completion_tokens;
      const identity = component.input_identity;
      const session = component.session_id;
      const start = Date.parse(component.start ?? ""), end = Date.parse(component.end ?? "");
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 ||
        !identity || !member.identity || identity.sha256 !== member.identity.sha256 ||
        identity.normalization !== member.identity.normalization || !session || session !== identity.session_id ||
        session !== member.identity.session_id || sessions.has(session) ||
        !Number.isFinite(start) || !Number.isFinite(end) || end < start || start <= priorEnd) {
        return unavailable("invalid", "Output counter, input hash, session identity or disjoint ordered time ranges do not reconcile.");
      }
      sessions.add(session);
      priorEnd = end;
      output += value;
      if (!Number.isSafeInteger(output)) return unavailable("invalid", "Cumulative output tokens exceed safe integer precision.");
      refs.push({ member_id: id, iteration, completion_tokens: value,
        source_path: `$.imported_results.runs[${index}].source_metrics.token_usage.components[${componentIndex}].completion_tokens`,
        input_sha256: identity.sha256, session_id: session });
    }
    return { ...base, output_tokens: output, state: "available" as const,
      reason: outcome === "completed" ? `Audited output tokens summed over iterations 1..${turn}, ending at the first overall gate pass.`
        : `Audited output tokens summed over actual observed iterations 1..${turn}; no completion is assigned.` };
  });
  return { pairs, summaries: outputPairSummaries(pairs) };
}

/** Counts paired and excluded original attempts consistently across aligned scatter views. */
export function outputPairSummaries(pairs: readonly { profile_id: string; state: State; outcome: string }[]) {
  return [...new Set(pairs.map(pair => pair.profile_id))].map(profile_id => {
    const cohort = pairs.filter(pair => pair.profile_id === profile_id);
    return { profile_id, population: cohort.length, paired: cohort.filter(pair => pair.state === "available").length,
      completed: cohort.filter(pair => pair.state === "available" && pair.outcome === "completed").length,
      stopped: cohort.filter(pair => pair.state === "available" && pair.outcome !== "completed").length,
      missing: cohort.filter(pair => pair.state === "missing").length,
      partial: cohort.filter(pair => pair.state === "partial").length,
      invalid: cohort.filter(pair => pair.state === "invalid").length };
  });
}

/** Exact observed scatter pairs on shared linear scales, without smoothing or jitter. */
export function outputTurnsSpec(
  points: Array<{ run_id: string; profile_id: string; turn: number; output_tokens: number; outcome: string; label: string }>,
  configurations: Array<{ id: string; color: string }>,
): Spec {
  return outputScatterSpec(points, configurations, "turn");
}

/** One canonical ATIF-step total per attempt, with the original endpoint turn retained. */
export function outputStepsSpec(
  points: Array<{ run_id: string; profile_id: string; turn: number; steps: number; output_tokens: number; outcome: string; label: string }>,
  configurations: Array<{ id: string; color: string; dash?: number[] }>,
  bagplots = outputStepsBagplots(points),
): Spec {
  return outputScatterSpec(points, configurations, "steps", bagplots);
}

/** Completed original-attempt pairs only; unsuccessful endpoints never enter depth geometry. */
export function outputStepsBagplots(points: readonly {
  run_id: string; profile_id: string; steps?: number; output_tokens: number; outcome: string;
}[]) {
  return [...new Set(points.map(point => point.profile_id))].map(profile_id => ({
    profile_id, ...computeBagplot(points.filter(point => point.profile_id === profile_id && point.outcome === "completed")
      .map(point => {
        if (point.steps === undefined) throw new Error("Completed bagplot pair is missing its step coordinate");
        return { id: point.run_id, x: point.steps, y: point.output_tokens };
      })),
  }));
}

/** Shared presentation only: both coordinates keep their exact, separately derived measurements. */
function outputScatterSpec(
  points: Array<{ run_id: string; profile_id: string; turn: number; steps?: number; output_tokens: number; outcome: string; label: string }>,
  configurations: Array<{ id: string; color: string; dash?: number[] }>,
  coordinate: "turn" | "steps",
  bagplots: ReturnType<typeof outputStepsBagplots> = [],
): Spec {
  if (!points.length) throw new Error("Output/turn plot requires at least one complete observed pair");
  const coordinates = points.map(point => {
    const value = point[coordinate];
    if (value === undefined || !Number.isSafeInteger(value) || value <= 0) throw new Error("Output scatter coordinate must be a positive safe integer");
    return value;
  });
  const outputs = points.map(point => point.output_tokens);
  const minimum = Math.min(...coordinates), maximum = Math.max(...coordinates);
  const x = distributionDomain(minimum, maximum);
  const y = distributionDomain(Math.min(...outputs), Math.max(...outputs));
  const stride = Math.max(1, Math.ceil(maximum / 12));
  const ticks = new Set([minimum, maximum]);
  for (let value = Math.ceil(minimum / stride) * stride; value <= maximum; value += stride) ticks.add(value);
  const steps = coordinate === "steps";
  return {
    $schema: "https://vega.github.io/schema/vega/v6.json", width: 640, height: 340,
    description: `Output tokens vs ${steps ? "steps" : "turns"}; exact observed scatter points. Exact paired values and provenance follow. Scroll horizontally on narrow screens.`,
    padding: { left: 90, right: 28, top: 24, bottom: 60 }, autosize: "pad",
    signals: [{ name: "output_ticks", value: [] }, { name: "output_labels", value: {} },
      ...(steps ? [{ name: "show_step_bagplot", value: false }] : []),
      { name: "selected_pair", value: null, on: [{ events: "@output_points:click", update: "datum" }] }],
    data: [{ name: "pairs", values: points.map(point => ({ ...point, ...(steps ? {
      bagplot_region: point.outcome !== "completed" ? "Not summarized: noncompletion"
        : bagplots.find(group => group.profile_id === point.profile_id)?.members.find(member => member.id === point.run_id)?.region,
    } : {}) })) }, ...(steps ? [
      { name: "bagplot_vertices", values: bagplots.flatMap(group => ["loop", "bag"].flatMap(kind => {
        const polygon = kind === "bag" ? group.bag : group.loop;
        return polygon.length < 3 ? [] : [...polygon, polygon[0]!].map(point => ({ ...point, kind, profile_id: group.profile_id }));
      })), transform: [{ type: "filter" as const, expr: "show_step_bagplot" }] },
      { name: "bagplot_median_data", values: bagplots.filter(group => group.median).map(group => ({
        ...group.median, profile_id: group.profile_id, n: group.n, method: group.method,
      })), transform: [{ type: "filter" as const, expr: "show_step_bagplot" }] },
      { name: "bagplot_spoke_data", values: bagplots.filter(group => group.median && group.method !== "bagplot").flatMap(group =>
        points.filter(point => point.profile_id === group.profile_id && point.outcome === "completed")
          .map(point => ({ profile_id: group.profile_id, x: point.steps, y: point.output_tokens,
            mx: group.median!.x, my: group.median!.y }))),
        transform: [{ type: "filter" as const, expr: "show_step_bagplot" }] },
      { name: "bagplot_outlier_data", source: "pairs", transform: [
        { type: "filter" as const, expr: "show_step_bagplot && datum.bagplot_region === 'geometric-outlier'" },
      ] },
    ] : [])],
    scales: [
      { name: coordinate, type: "linear", domain: x, range: "width", zero: false, nice: false },
      { name: "output", type: "linear", domain: y, range: "height", zero: false, nice: false },
      { name: "configuration", type: "ordinal", domain: configurations.map(item => item.id),
        range: configurations.map(item => item.color) },
      ...(steps ? [{ name: "step_pattern", type: "ordinal" as const, domain: configurations.map(item => item.id),
        range: configurations.map(item => item.dash ?? []) }] : []),
      { name: "outcome", type: "ordinal", domain: ["completed", "terminal-failure", "no-pass-observed"],
        range: ["circle", "triangle-down", "cross"] },
    ],
    axes: [
      { scale: coordinate, orient: "bottom", title: steps ? "Canonical ATIF step records through endpoint"
        : "Endpoint iteration · first pass / observed stop", grid: true, values: [...ticks].sort((a, b) => a - b) },
      { scale: "output", orient: "left", title: "Cumulative output tokens through that endpoint (linear)",
        grid: true, values: { signal: "output_ticks" },
        encode: { labels: { update: { text: { signal: "output_labels[datum.value]" } } } } },
    ],
    marks: [
      ...(steps ? [
        { name: "bagplot_shapes", type: "group" as const,
          from: { facet: { name: "polygon", data: "bagplot_vertices", groupby: ["profile_id", "kind"] } },
          marks: [{ name: "bagplot_polygon", type: "line" as const, from: { data: "polygon" },
            interactive: false, encode: { update: {
              x: { scale: "steps", field: "x" }, y: { scale: "output", field: "y" },
              stroke: { scale: "configuration", field: "profile_id" }, strokeWidth: { value: 1.25 },
              strokeDash: { scale: "step_pattern", field: "profile_id" },
              fill: { scale: "configuration", field: "profile_id" },
              fillOpacity: { signal: "datum.kind === 'bag' ? 0.06 : 0" },
              description: { signal: "'Depth bagplot ' + datum.kind + '; configuration ' + datum.profile_id + '; not a confidence region'" },
            } } }] },
        { name: "bagplot_spokes", type: "rule" as const, from: { data: "bagplot_spoke_data" }, interactive: false,
          encode: { update: { x: { scale: "steps", field: "mx" }, y: { scale: "output", field: "my" },
            x2: { scale: "steps", field: "x" }, y2: { scale: "output", field: "y" },
            stroke: { scale: "configuration", field: "profile_id" }, strokeWidth: { value: 1 }, opacity: { value: 0.4 } } } },
        { name: "bagplot_medians", type: "symbol" as const, from: { data: "bagplot_median_data" },
          encode: { update: { x: { scale: "steps", field: "x" }, y: { scale: "output", field: "y" },
            shape: { value: "diamond" }, size: { value: 180 }, fill: { value: null },
            stroke: { scale: "configuration", field: "profile_id" }, strokeWidth: { value: 2 },
            tooltip: { signal: "{'Configuration': datum.profile_id, 'Depth median steps': datum.x, 'Depth median output tokens': datum.y, 'Completed n': datum.n, 'Method': datum.method}" },
            description: { signal: "'Depth median, not a recorded attempt; configuration ' + datum.profile_id + '; completed n=' + datum.n + '; steps=' + datum.x + '; output tokens=' + datum.y" },
          } } },
        { name: "bagplot_outliers", type: "symbol" as const, from: { data: "bagplot_outlier_data" }, interactive: false,
          encode: { update: { x: { scale: "steps", field: "steps" }, y: { scale: "output", field: "output_tokens" },
            size: { value: 185 }, fill: { value: null }, stroke: { scale: "configuration", field: "profile_id" },
            strokeWidth: { value: 1.5 } } } },
      ] : []),
      { name: "output_points", type: "symbol", from: { data: "pairs" },
        encode: { update: { x: { scale: coordinate, field: coordinate }, y: { scale: "output", field: "output_tokens" },
          size: { value: 85 }, shape: { scale: "outcome", field: "outcome" },
          fill: { scale: "configuration", field: "profile_id" },
          stroke: { value: "currentColor" }, strokeWidth: { value: 1 },
          tooltip: { signal: steps
            ? "{'Configuration': datum.label, 'Attempt': datum.run_id, 'Canonical ATIF steps': datum.steps, 'Endpoint turn': datum.turn, 'Output tokens': datum.output_tokens, 'Outcome': datum.outcome, 'Bagplot geometry (not task outcome)': datum.bagplot_region}"
            : "{'Configuration': datum.label, 'Attempt': datum.run_id, 'Endpoint turn': datum.turn, 'Output tokens': datum.output_tokens, 'Outcome': datum.outcome}" },
          description: { signal: "datum.label + '; attempt ' + datum.run_id + " +
            (steps ? "'; canonical ATIF steps ' + datum.steps + " : "") +
            "'; endpoint turn ' + datum.turn + '; output tokens ' + datum.output_tokens + '; ' + datum.outcome" } } } },
    ],
  };
}
