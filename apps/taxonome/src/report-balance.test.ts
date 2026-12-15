// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import { deriveContextBalance } from "./report-balance.js";

/** Repeated trajectory slots and unequal profile populations still represent four attempts. */
function fixture() {
  const profiles = ["a1", "a2", "b1"].map((id, index) => ({ id, label: id, metadata: {
    resources: [{ ref: `product@r${index + 1}`, params: { mode: id === "b1" ? "different" : "same" } }],
    harness: "Harness", harnessVersion: "1", model: "Model", reasoningEffort: "high", instructions: "fixed",
  } }));
  const runs = ["a1", "a1", "a2", "b1"].map((profileId, index) => ({
    id: `attempt-${index}`, profileId, scenarioId: "s", status: index === 3 ? "Failed" : "Done",
  }));
  return { profiles, baseline_profile_id: "a1", scenarios: [{ id: "s", label: "Scenario" }, { id: "other", label: "Other" }],
    imported_results: { runs }, members: runs.flatMap(run => [1, 2].map(iteration => ({
      id: `${run.id}/${iteration}`, run: { id: run.id, profile: { id: run.profileId, label: run.profileId },
        scenario: { id: run.scenarioId, label: run.scenarioId } }, evidence: undefined as unknown,
    }))) };
}

it("counts distinct attempts including failed/missing evidence, pools only product versions and restores exact columns", () => {
  const source = fixture();
  source.members.push(source.members[0]!);
  const before = JSON.stringify(source);
  const pooled = deriveContextBalance(source, "s", true);
  expect(pooled.total).toBe(4);
  expect(pooled.columns.map(column => column.profile_ids)).toEqual([["a1", "a2"], ["b1"]]);
  expect(pooled.rows).toHaveLength(1);
  expect(pooled.rows[0]!.cells.map(cell => cell.count)).toEqual([3, 1]);
  expect(pooled.attempts.find(attempt => attempt.status === "Failed")!.missing_trajectory_ids).toHaveLength(2);
  expect(pooled.attempts[0]!.member_ids).toHaveLength(2);
  const exact = deriveContextBalance(source, "s", false);
  expect(exact.rows[0]!.cells.map(cell => cell.count)).toEqual([2, 1, 1]);
  expect(deriveContextBalance(source, "s", true)).toEqual(pooled);
  expect(JSON.stringify(source)).toBe(before);
});

it("decomposes per-attempt native contexts, preserves mixed and unknown observations and retains zero cells", () => {
  const source = fixture();
  for (const [index, member] of source.members.entries()) {
    if (member.run.id === "attempt-3") continue;
    member.evidence = { agent: { name: "native", version: "1", model_name: index === 1 ? "B" : "A" },
      steps: [{ model_name: "step-model", reasoning_effort: "low" }] };
  }
  const result = deriveContextBalance(source, "s", true);
  expect(result.total).toBe(4);
  expect(result.rows).toHaveLength(3);
  expect(result.rows.find(row => row.native_agents.length === 2)!.attempt_ids).toEqual(["attempt-0"]);
  expect(result.rows.find(row => row.native_agents.length === 0)!.cells.map(cell => cell.count)).toEqual([0, 1]);
  expect(result.rows.flatMap(row => row.cells).filter(cell => cell.count === 0).length).toBeGreaterThan(0);
  expect(result.attempts[0]!.native_agents[1]!.source_paths).toEqual(["$.members[1].evidence.agent"]);
  expect(result.attempts[0]!.step_observations[0]!.source_paths).toHaveLength(2);
  // Step observations are not guessed to be the configured primary/subagent context.
  expect(result.rows.flatMap(row => row.native_agents).some(agent => agent.model_name === "step-model")).toBe(false);
});

it("reuses authoritative profile-context precedence and does not coalesce harness/model/instruction versions", () => {
  const source = fixture();
  source.profiles[1]!.metadata.harnessVersion = "2";
  source.profiles[1]!.metadata.model = "Model-2";
  source.profiles[1]!.metadata.instructions = "different";
  expect(deriveContextBalance(source, "s", true).rows).toHaveLength(2);
  const contexts = { a1: { model: "explicit" }, a2: { model: "explicit" }, b1: { model: "explicit" } };
  const authoritative = { ...source, comparison_contexts: contexts };
  const result = deriveContextBalance(authoritative, "s", true);
  expect(result.rows).toHaveLength(1);
  expect(result.attempts[2]!.context).toEqual({
    value: { model: "explicit" }, source_path: '$.comparison_contexts["a2"]', scope: "profile",
  });
  const missing = deriveContextBalance({ ...source, comparison_contexts: { a1: contexts.a1, a2: contexts.a2 } }, "s", true);
  expect(missing.rows).toHaveLength(2);
  expect(missing.rows[1]!.profile_context).toEqual({ recorded_context: "Not recorded" });
});

it("keeps scenarios and report member filters separate and rejects ambiguous attempt ownership", () => {
  const source = fixture();
  source.members.push({ ...source.members[0]!, id: "other-member", run: { ...source.members[0]!.run,
    id: "other-attempt", scenario: { id: "other", label: "Other" } } });
  expect(deriveContextBalance(source, "s", true).total).toBe(4);
  expect(deriveContextBalance(source, "other", true).total).toBe(1);
  expect(deriveContextBalance(source, "s", true, ["attempt-0/1", "attempt-0/2"]).total).toBe(1);
  expect(deriveContextBalance(source, "s", true, []).columns).toEqual([]);
  expect(() => deriveContextBalance(source, "absent", true)).toThrow("Unknown balance scenario");
  source.members[1]!.run = { ...source.members[1]!.run, profile: { id: "b1", label: "b1" } };
  expect(() => deriveContextBalance(source, "s", true)).toThrow("Conflicting balance ownership");
});

it("does not turn a baseline pin into a product dimension or invent equivalence for unavailable surfaces", () => {
  const source = fixture();
  source.profiles[1]!.metadata.resources = source.profiles[0]!.metadata.resources;
  expect(deriveContextBalance(source, "s", false).columns.map(column => column.profile_ids)).toEqual([["a1", "a2"], ["b1"]]);
  const unavailable = { ...source, profiles: source.profiles.map(profile => ({ id: profile.id, label: profile.label })) };
  const result = deriveContextBalance(unavailable, "s", true);
  expect(result.columns).toHaveLength(3);
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]!.native_agents).toEqual([]);
});
