// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import { parse, View } from "vega";
import { completionByTurn } from "./report-completion.js";
import { deriveTurnsMetric } from "./report-turns.js";
import { deriveOutputTurns, outputTurnsSpec } from "./report-output-turns.js";

const gate = { kind: "imported-gate", metric_key: "quality", label: "Overall quality" } as const;
type Usage = NonNullable<Parameters<typeof deriveOutputTurns>[0]["imported_results"]["runs"][number]["source_metrics"]>["token_usage"];

/** Source components are already audited session counters, not synthetic benchmark claims. */
function fixture() {
  const histories = [[false, true, false], [false, false], [true]];
  const runs = histories.map((history, index) => {
    const id = `attempt-${index}`;
    const components = history.map((_, i) => ({
      member_id: `${id}/iteration/${i + 1}`, source: "fixture", state: "available" as const,
      session_id: `${id}-session-${i}`, input_identity: { normalization: "scope/taxonome-normalized-atif/v1" as const,
        sha256: `${index}${i}`.padEnd(64, "0"), session_id: `${id}-session-${i}` },
      prompt_tokens: 1000, completion_tokens: (i + 1) * 10,
      start: `2026-01-01T00:0${i}:00Z`, end: `2026-01-01T00:0${i}:30Z`,
    }));
    return { id, profileId: `profile@${index % 2 + 1}`, scenarioId: "scenario", status: "Done", criteria: {},
      gates: { quality: { status: history.includes(true) ? "pass" : "fail",
        source_verdicts: history.map((passed, i) => ({ iteration: i + 1, passed })) } },
      source_metrics: { token_usage: { policy: "session-local/prompt-includes-cached", state: "complete",
        reason: "Fixture", expected_trajectories: history.length, recorded_trajectories: history.length,
        total_tokens: components.reduce((sum, component) => sum + component.prompt_tokens + component.completion_tokens, 0),
        components } satisfies Usage },
    };
  });
  const members = runs.flatMap(run => run.source_metrics.token_usage.components.map(component => ({
    id: component.member_id, identity: component.input_identity, run: { id: run.id,
      profile: { id: run.profileId, label: run.profileId }, scenario: { id: run.scenarioId, label: run.scenarioId } },
  })));
  return { members, imported_results: { runs } };
}
function derive(source: ReturnType<typeof fixture>, pooled = false) {
  return completionByTurn({}, deriveTurnsMetric(source, gate, id => pooled ? "pooled" : id).samples, gate).attempts;
}

it("pairs audited output only through first overall pass, excluding later regressions and input tokens", () => {
  const source = fixture(), before = JSON.stringify(source);
  // Individual criteria are not used to invent an overall completion boundary.
  const pairs = deriveOutputTurns(source, derive(source));
  expect(pairs.pairs.map(pair => [pair.turn, pair.output_tokens, pair.outcome])).toEqual([
    [2, 30, "completed"], [2, 30, "no-pass-observed"], [1, 10, "completed"],
  ]);
  expect(pairs.pairs[0]!.component_refs.map(ref => ref.iteration)).toEqual([1, 2]);
  expect(pairs.pairs[0]!.first_pass_source_path).toContain("source_verdicts[1]");
  expect(pairs.pairs[0]!.component_refs[1]!.input_sha256).toBe(source.members[1]!.identity.sha256);
  expect(JSON.stringify(source)).toBe(before);
});

it("retains complete prefixes despite missing later usage, but never pairs incomplete prefixes or unknown gates", () => {
  const source = fixture();
  const usage: Usage = source.imported_results.runs[0]!.source_metrics.token_usage;
  usage.state = "partial";
  usage.components[2]!.state = "missing";
  delete usage.total_tokens;
  expect(deriveOutputTurns(source, derive(source)).pairs[0]).toMatchObject({ state: "available", output_tokens: 30 });
  usage.components[1]!.state = "missing";
  expect(deriveOutputTurns(source, derive(source)).pairs[0]).toMatchObject({ state: "partial", output_tokens: undefined });
  const attempts = derive(source);
  attempts[2]!.known = false;
  expect(deriveOutputTurns(source, attempts).pairs[2]).toMatchObject({ state: "missing", output_tokens: undefined });
});

it("rejects duplicate, overlapping, wrong-owner and mismatched input components without slot cross joins", () => {
  for (const corrupt of [
    (source: ReturnType<typeof fixture>) => { source.imported_results.runs[0]!.source_metrics.token_usage.components[1]!.session_id = "attempt-0-session-0"; },
    (source: ReturnType<typeof fixture>) => { source.imported_results.runs[0]!.source_metrics.token_usage.components[1]!.start = "2026-01-01T00:00:20Z"; },
    (source: ReturnType<typeof fixture>) => { source.imported_results.runs[0]!.source_metrics.token_usage.components[1]!.completion_tokens = -1; },
    (source: ReturnType<typeof fixture>) => { const component = source.imported_results.runs[0]!.source_metrics.token_usage.components[1]!;
      component.input_identity = { ...component.input_identity, sha256: "f".repeat(64) }; },
    (source: ReturnType<typeof fixture>) => { source.imported_results.runs[0]!.source_metrics.token_usage.components.push(structuredClone(source.imported_results.runs[0]!.source_metrics.token_usage.components[0]!)); },
  ]) {
    const source = fixture(), attempts = derive(source);
    corrupt(source);
    expect(deriveOutputTurns(source, attempts).pairs[0]!.state).toBe("invalid");
  }
  const source = fixture(), attempts = derive(source);
  // Mutate after turn derivation to exercise pairing's independent ownership guard.
  source.members[0]!.run.profile.id = "other";
  expect(deriveOutputTurns(source, attempts).pairs[0]!.state).toBe("invalid");
  expect(() => deriveOutputTurns(source, [...attempts, attempts[0]!])).toThrow("Duplicate output/turn attempt");
  attempts[2]!.scenario_id = "other-scenario";
  expect(() => deriveOutputTurns(source, attempts)).toThrow("one scenario");
});

it("pools original attempts and filters paired records without averaging or multiplying iteration slots", () => {
  const source = fixture(), attempts = derive(source, true);
  const pooled = deriveOutputTurns(source, attempts);
  expect(pooled.summaries).toEqual([{ profile_id: "pooled", population: 3, paired: 3, completed: 2,
    stopped: 1, missing: 0, partial: 0, invalid: 0 }]);
  expect(deriveOutputTurns(source, attempts.filter(attempt => attempt.run_id === "attempt-1")).pairs)
    .toMatchObject([{ run_id: "attempt-1", turn: 2, output_tokens: 30 }]);
  // Identical coordinates from distinct attempts remain distinct plotted observations.
  expect(pooled.pairs.filter(pair => pair.turn === 2)).toHaveLength(2);
});

it("normalizes each completed configuration density independently of n and renders every point above contours", async () => {
  const points = [
    { run_id: "a1", profile_id: "a", turn: 1, output_tokens: 0, outcome: "completed", label: "A" },
    { run_id: "a2", profile_id: "a", turn: 2, output_tokens: 20, outcome: "completed", label: "A" },
  ];
  // Doubling repeated coordinates doubles n, not probability density.
  const doubled = [0, 1].flatMap(copy => points.map(point => ({ ...point, run_id: `${point.run_id}-${copy}`, profile_id: "b" })));
  const failed = { ...points[0]!, run_id: "failed", turn: 3, outcome: "terminal-failure" };
  const spec = outputTurnsSpec([...points, ...doubled, failed],
    [{ id: "a", color: "#123456", dash: [] }, { id: "b", color: "#654321", dash: [4, 3] }]);
  const view = await new View(parse(spec), { renderer: "none" }).runAsync();
  try {
    expect(view.data("pairs")).toHaveLength(7);
    expect(view.data("completed")).toHaveLength(6);
    const grids: Array<{ grid: { values: number[] } }> = view.data("density");
    expect(grids).toHaveLength(2);
    expect(Array.from(grids[0]!.grid.values)).toEqual(Array.from(grids[1]!.grid.values));
    expect(view.data("contours").length).toBeGreaterThan(0);
    expect(spec.marks?.map(mark => mark.name)).toEqual(["exploratory_contours", "output_points"]);
  } finally { view.finalize(); }
});

it("supports zero/constant singleton pairs and explicit unavailable output rather than inferred totals", async () => {
  const source = fixture();
  delete (source.imported_results.runs[0]!.source_metrics as { token_usage?: Usage }).token_usage;
  expect(deriveOutputTurns(source, derive(source)).pairs[0]!.state).toBe("missing");
  const spec = outputTurnsSpec([{ run_id: "one", profile_id: "a", turn: 1, output_tokens: 0,
    outcome: "completed", label: "A" }], [{ id: "a", color: "#123456", dash: [] }]);
  const view = await new View(parse(spec), { renderer: "none" }).runAsync();
  expect(view.data("pairs")).toHaveLength(1);
  expect(view.data("contours").length).toBeGreaterThan(0);
  view.finalize();
});
