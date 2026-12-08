// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import { parse, View } from "vega";
import { deriveOutputSteps } from "./report-output-steps.js";
import { outputStepsSpec } from "./report-output-turns.js";

type Source = Parameters<typeof deriveOutputSteps>[0];
type Pair = Parameters<typeof deriveOutputSteps>[1][number];

/** Prefix sessions contain multiple record sources and nested calls, plus a later excluded session. */
function fixture() {
  const members: Source["members"] = [3, 4, 20].map((count, index) => {
    const identity = { normalization: "scope/taxonome-normalized-atif/v1" as const,
      sha256: `${index}`.padEnd(64, "0"), session_id: `session-${index}` };
    return { id: `attempt/iteration/${index + 1}`, input_state: "available", identity,
      run: { id: "attempt", profile: { id: "profile@1", label: "Profile" }, scenario: { id: "scenario", label: "Scenario" } },
      evidence: { schema_version: "ATIF-v1.8", session_id: identity.session_id, agent: { name: "fixture", version: "1" },
        steps: Array.from({ length: count }, (_, position) => ({
          step_id: position + 1, source: position === 0 ? "user" : position === 1 ? "system" : "agent",
          message: "Fixture record", ...(position === 2 ? {
            tool_calls: [1, 2, 3].map(id => ({ tool_call_id: String(id), function_name: "test", arguments: {} })),
          } : {}),
        })) } };
  });
  const pair: Pair = { run_id: "attempt", profile_id: "pooled", original_profile_id: "profile@1", scenario_id: "scenario",
    member_ids: members.map(member => member.id), outcome: "completed", turn: 2, state: "available", output_tokens: 30,
    reason: "Audited output through first overall pass at iteration 2", gate_source_path: "$.gate", first_pass_source_path: "$.gate[1]",
    component_refs: members.slice(0, 2).map((member, index) => ({
      member_id: member.id, iteration: index + 1, completion_tokens: (index + 1) * 10,
      source_path: `$.tokens[${index}]`, input_sha256: member.identity!.sha256, session_id: member.identity!.session_id!,
    })) };
  return { source: { members }, pairs: [pair] };
}

it("counts every canonical record only through the aligned endpoint, not nested calls or later iterations", () => {
  const { source, pairs } = fixture(), before = JSON.stringify({ source, pairs });
  const result = deriveOutputSteps(source, pairs);
  expect(result.pairs[0]).toMatchObject({ run_id: "attempt", steps: 7, output_tokens: 30, turn: 2, outcome: "completed" });
  expect(result.pairs[0]!.step_refs.map(ref => [ref.steps, ref.sources])).toEqual([
    [3, { user: 1, system: 1, agent: 1 }], [4, { user: 1, system: 1, agent: 2 }],
  ]);
  expect(result.pairs[0]!.step_refs[1]!.source_path).toBe("$.members[1].evidence.steps");
  expect(JSON.stringify({ source, pairs })).toBe(before);
  // Later evidence is unnecessary; prefix coverage, not whole-attempt slot coverage, is authoritative.
  delete source.members[2]!.evidence;
  expect(deriveOutputSteps(source, pairs).pairs[0]!.steps).toBe(7);
});

it("keeps actual no-pass endpoints and incomplete step/token coverage explicit without inventing zero", () => {
  const { source, pairs } = fixture();
  pairs[0]!.outcome = "terminal-failure";
  expect(deriveOutputSteps(source, pairs).pairs[0]).toMatchObject({ steps: 7, turn: 2, output_tokens: 30, outcome: "terminal-failure" });
  delete source.members[1]!.evidence;
  expect(deriveOutputSteps(source, pairs).pairs[0]).toMatchObject({ state: "partial", steps: undefined, output_tokens: 30 });
  delete source.members[0]!.evidence;
  expect(deriveOutputSteps(source, pairs).pairs[0]).toMatchObject({ state: "missing", steps: undefined });
  pairs[0]!.state = "invalid";
  expect(deriveOutputSteps(source, pairs).pairs[0]!.state).toBe("invalid");
});

it("rejects copied/continued/nested/duplicate records and mismatched identity or ownership", () => {
  const mutations: Array<(source: Source) => void> = [
    source => { source.members[0]!.evidence!.steps[2]!.is_copied_context = true; },
    source => { source.members[0]!.evidence!.continued_trajectory_ref = "earlier"; },
    source => { source.members[0]!.evidence!.subagent_trajectories = [{}]; },
    source => { source.members[0]!.evidence!.steps[1]!.step_id = 1; },
    source => { source.members[0]!.evidence!.session_id = "other"; },
    source => { source.members[0]!.identity!.sha256 = "f".repeat(64); },
    source => { source.members[0]!.run.profile.id = "different"; },
  ];
  for (const mutate of mutations) {
    const { source, pairs } = fixture();
    mutate(source);
    expect(deriveOutputSteps(source, pairs).pairs[0]).toMatchObject({ state: "invalid", steps: undefined });
  }
});

it("rejects shared session ownership even when the conflicting attempt is filtered out", () => {
  const { source, pairs } = fixture();
  const shared = structuredClone(source.members[0]!);
  shared.id = "other/iteration/1";
  shared.run.id = "other";
  source.members.push(shared);
  expect(deriveOutputSteps(source, pairs).pairs[0]!.reason).toContain("repeated/shared");
  expect(deriveOutputSteps(source, pairs).summaries[0]).toMatchObject({ population: 1, paired: 0, invalid: 1 });
  expect(() => deriveOutputSteps(source, [...pairs, pairs[0]!])).toThrow("Duplicate output/steps attempt");
  expect(() => deriveOutputSteps(source, [...pairs, { ...pairs[0]!, run_id: "other", scenario_id: "other" }])).toThrow("one scenario");
});

it("defaults to exact integer-coordinate scatter points, including constant and duplicate coordinates", async () => {
  const spec = outputStepsSpec([
    { run_id: "a", profile_id: "p", turn: 2, steps: 7, output_tokens: 30, outcome: "completed", label: "P" },
    { run_id: "b", profile_id: "p", turn: 2, steps: 7, output_tokens: 30, outcome: "terminal-failure", label: "P" },
  ], [{ id: "p", color: "#123456" }]);
  const view = await new View(parse(spec), { renderer: "none" }).runAsync();
  try {
    const observed: Array<{ run_id: string; steps: number; turn: number; output_tokens: number }> = view.data("pairs");
    expect(observed.map(({ run_id, steps, turn, output_tokens }) => ({ run_id, steps, turn, output_tokens }))).toEqual([
      { run_id: "a", steps: 7, turn: 2, output_tokens: 30 }, { run_id: "b", steps: 7, turn: 2, output_tokens: 30 },
    ]);
    expect(view.signal("show_step_contours")).toBe(false);
    expect(view.data("step_contours")).toEqual([]);
    expect(spec.marks?.map(mark => mark.name)).toEqual(["step_contour_lines", "output_points"]);
    expect(spec.axes?.[0]?.values).toEqual([7]);
    expect(spec.description).toContain("steps");
    // A singleton completed point can be explored, but neither a second sample nor confidence is invented.
    await view.signal("show_step_contours", true).runAsync();
    expect(view.data("step_completed")).toHaveLength(1);
    expect(view.data("step_contours")).toHaveLength(2);
    expect(view.data("pairs")).toHaveLength(2);
  } finally { view.finalize(); }
});

it("toggles exactly two shared unfilled completed-only levels below unchanged points", async () => {
  const points = [3, 7, 10, 5, 8, 15, 7].map((steps, index) => ({
    run_id: String(index), profile_id: index < 3 || index === 6 ? "p" : "q",
    turn: 2, steps, output_tokens: [15, 30, 65, 30, 50, 45, 30][index]!,
    outcome: index === 6 ? "terminal-failure" : "completed", label: index < 3 ? "P" : "Q",
  }));
  const spec = outputStepsSpec(points, [{ id: "p", color: "#123456", dash: [] }, { id: "q", color: "#654321", dash: [4, 3] }]);
  const view = await new View(parse(spec), { renderer: "none" }).runAsync();
  try {
    const before = JSON.stringify(view.data("pairs")), x = view.scale("steps").domain(), y = view.scale("output").domain();
    expect(view.data("step_contours")).toEqual([]);
    await view.signal("show_step_contours", true).runAsync();
    const contours: Array<{ profile_id: string; contour: { value: number; coordinates: unknown[] } }> = view.data("step_contours");
    expect(view.data("step_completed")).toHaveLength(6);
    expect(contours).toHaveLength(4);
    expect(new Set(contours.map(row => row.contour.value)).size).toBe(2);
    expect(contours.every(row => row.contour.coordinates.length > 0)).toBe(true);
    expect(contours.filter(row => row.profile_id === "p").map(row => row.contour.value))
      .toEqual(contours.filter(row => row.profile_id === "q").map(row => row.contour.value));
    expect(spec.marks?.[0]?.encode?.update).toMatchObject({
      fill: { value: null }, strokeWidth: { value: 1 }, strokeDash: { scale: "step_pattern", field: "profile_id" },
    });
    expect(spec.marks?.at(-1)?.name).toBe("output_points");
    await view.signal("show_step_contours", false).runAsync();
    expect(view.data("step_contours")).toEqual([]);
    expect(JSON.stringify(view.data("pairs"))).toBe(before);
    expect(view.scale("steps").domain()).toEqual(x);
    expect(view.scale("output").domain()).toEqual(y);
    await view.signal("show_step_contours", true).runAsync();
    expect(view.data("step_contours")).toHaveLength(4);
    expect(JSON.stringify(view.data("pairs"))).toBe(before);
  } finally { view.finalize(); }
});

it("normalizes each completed configuration density independently of its sample count", async () => {
  const configurations = [{ id: "p", color: "#123456" }];
  const points = [7, 14, 21].map((steps, index) => ({ run_id: String(index), profile_id: "p",
    turn: 1, steps, output_tokens: steps * 10, outcome: "completed", label: "P" }));
  const original = new View(parse(outputStepsSpec(points, configurations)), { renderer: "none" });
  const replicated = new View(parse(outputStepsSpec([...points, ...points.map(point =>
    ({ ...point, run_id: `other-${point.run_id}` }))], configurations)), { renderer: "none" });
  try {
    await original.signal("show_step_contours", true).runAsync();
    await replicated.signal("show_step_contours", true).runAsync();
    const grid = (view: View) => {
      const density: Array<{ grid: { values: number[] } }> = view.data("step_density");
      return [...density[0]!.grid.values];
    };
    expect(grid(replicated)).toEqual(grid(original));
    expect(original.data("pairs")).toHaveLength(3);
    expect(replicated.data("pairs")).toHaveLength(6);
  } finally { original.finalize(); replicated.finalize(); }
});

it("never invents completion density when only nonpassing endpoints are paired", async () => {
  const view = new View(parse(outputStepsSpec([
    { run_id: "failed", profile_id: "p", turn: 2, steps: 87, output_tokens: 21356, outcome: "terminal-failure", label: "P" },
  ], [{ id: "p", color: "#123456" }])), { renderer: "none" });
  try {
    await view.signal("show_step_contours", true).runAsync();
    expect(view.data("pairs")).toHaveLength(1);
    expect(view.data("step_completed")).toEqual([]);
    expect(view.data("step_contours")).toEqual([]);
  } finally { view.finalize(); }
});
