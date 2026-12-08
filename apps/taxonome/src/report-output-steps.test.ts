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

it("renders one exact step/output point per attempt with integer coordinates and no smoothing", async () => {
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
    expect(spec.data).toHaveLength(1);
    expect(spec.marks?.map(mark => mark.name)).toEqual(["output_points"]);
    expect(spec.axes?.[0]?.values).toEqual([7]);
    expect(spec.description).toContain("steps");
  } finally { view.finalize(); }
});
