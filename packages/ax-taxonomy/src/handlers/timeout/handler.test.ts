// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import {
  evaluate,
  parseScopeAtif,
  type ScopeAtif,
} from "taxonomy-engine";
import {
  loadAgentBehaviorTaxonomy,
  timeoutHandler,
} from "../../index.js";

async function taxonomy() {
  return loadAgentBehaviorTaxonomy();
}

/** Creates one minimal call whose namespaced evidence can be varied per test. */
function input(
  evidence: Record<string, unknown>,
  trajectoryState: "complete" | "partial" | "unknown" = "complete",
): ScopeAtif {
  return parseScopeAtif({
    schema_version: "ATIF-v1.7",
    session_id: "timeout-test",
    agent: { name: "fixture", version: "1.0.0" },
    steps: [
      { step_id: 1, source: "user", message: "Query the service." },
      {
        step_id: 2,
        source: "agent",
        message: "Calling query.",
        tool_calls: [{
          tool_call_id: "query-1",
          function_name: "query",
          arguments: {},
          extra: { scope: evidence },
        }],
      },
    ],
    extra: {
      scope: {
        schema_version: "scope.atif-extension.v1",
        trajectory_state: trajectoryState,
        available_sources: [],
      },
    },
  });
}

/** Evaluates only the YAML-backed built-in Timeout element. */
async function result(
  evidence: Record<string, unknown>,
  trajectoryState: "complete" | "partial" | "unknown" = "complete",
) {
  const loaded = await taxonomy();
  const evaluation = (await evaluate(
    { atif: input(evidence, trajectoryState), taxonomy: loaded },
    ["beh-timeout"],
  ))[0];
  if (evaluation.status !== "succeeded") {
    throw new Error(evaluation.error.message);
  }
  return evaluation.result as Record<string, unknown>;
}

describe("scope/timeout-v1", () => {
  it.each([
    ["explicit timeout after 5 ms", { outcome: "timeout", duration_ms: 5 }, "complete", "completed", true],
    ["explicit timeout on partial run", { outcome: "timeout" }, "partial", "completed", true],
    ["long abandonment, cause unknown", { outcome: "abandoned", duration_ms: 60000 }, "complete", "indeterminate", undefined],
    ["long pending call", { outcome: "pending", duration_ms: 60000 }, "complete", "indeterminate", undefined],
    ["long interrupted call with no outcome", { progress_interrupted: true, duration_ms: 60000 }, "complete", "indeterminate", undefined],
    ["normal completion", { outcome: "completed", duration_ms: 20, progress_interrupted: false }, "complete", "completed", false],
    ["slow without interruption", { outcome: "completed", duration_ms: 50000, progress_interrupted: false }, "complete", "completed", false],
    ["slow with interruption", { outcome: "completed", duration_ms: 50000, progress_interrupted: true }, "complete", "completed", false],
    ["slow missing interruption evidence", { outcome: "completed", duration_ms: 50000 }, "complete", "completed", false],
    ["slow reported completion, interruption unknown", {
      reported_status: { value: "completed", observed_at: "2026-01-01T00:00:50Z" }, duration_ms: 50000,
    }, "complete", "completed", false],
    ["slow reported completion, known uninterrupted", {
      reported_status: { value: "completed", observed_at: "2026-01-01T00:00:50Z" }, duration_ms: 50000, progress_interrupted: false,
    }, "complete", "completed", false],
    ["slow reported completion, known interruption", {
      reported_status: { value: "completed", observed_at: "2026-01-01T00:00:50Z" }, duration_ms: 50000, progress_interrupted: true,
    }, "complete", "completed", false],
    ["explicitly attributed extension with no timing", { source_id: "db" }, "complete", "indeterminate", undefined],
    ["generic error, cause unknown", { outcome: "error", duration_ms: 10 }, "complete", "indeterminate", undefined],
    ["known completion without timing", { outcome: "completed" }, "complete", "completed", false],
    ["contradictory timing", {
      outcome: "timeout",
      duration_ms: 10,
      started_at: "2026-01-01T00:00:00Z",
      ended_at: "2026-01-01T00:00:02Z",
    }, "complete", "indeterminate", undefined],
    ["reversed timing", {
      outcome: "timeout",
      started_at: "2026-01-01T00:00:02Z",
      ended_at: "2026-01-01T00:00:00Z",
    }, "complete", "indeterminate", undefined],
    ["long elapsed time from timestamps", {
      outcome: "abandoned",
      started_at: "2026-01-01T00:00:00Z",
      ended_at: "2026-01-01T00:00:30Z",
    }, "complete", "indeterminate", undefined],
  ] as const)("%s", async (_name, evidence, state, expectedState, observed) => {
    const actual = await result(evidence, state);
    expect(actual.state).toBe(expectedState);
    if (observed !== undefined) expect(actual.observed).toBe(observed);
  });

  it("accepts a previously pinned threshold without using it to produce a finding", async () => {
    const config = timeoutHandler.configSchema.parse({ threshold_ms: 1 });
    const loaded = await taxonomy();
    const atif = input({ outcome: "abandoned", progress_interrupted: true, duration_ms: 60000 });
    expect(timeoutHandler.evaluate({ atif, taxonomy: loaded }, config)).toMatchObject({ state: "indeterminate" });
  });

  it("cites only the call reporting a timeout in a mixed, partial trajectory", async () => {
    const loaded = await taxonomy();
    const atif = input({ outcome: "timeout", duration_ms: 5 }, "partial");
    // The abandoned sibling is long and interrupted, but did not report a timeout.
    atif.steps[1].tool_calls!.push({
      tool_call_id: "abandoned",
      function_name: "other",
      arguments: {},
      extra: { scope: { outcome: "abandoned", duration_ms: 60000, progress_interrupted: true } },
    });

    const evaluation = (await evaluate(
      { atif, taxonomy: loaded },
      ["beh-timeout"],
    ))[0];
    expect(evaluation.status).toBe("succeeded");
    if (evaluation.status !== "succeeded") return;
    expect(evaluation.result).toEqual({
      state: "completed",
      observed: true,
      occurrences: [{ evidence: [{ role: "call", path: "$.steps[1].tool_calls[0]" }] }],
    });
  });

  it("requires independent explicit evidence for a failed call, regardless of the raw error code", async () => {
    const observed_at = "2026-01-01T00:00:00.005Z";
    const evidence = {
      started_at: "2026-01-01T00:00:00.000Z", ended_at: observed_at, duration_ms: 5,
      reported_status: { value: "failed", observed_at },
      raw_output: { kind: "object", observed_at, error: { code: "ETIMEDOUT" } },
    };
    expect(await result(evidence)).toMatchObject({ state: "indeterminate" });
    expect(await result({ ...evidence, outcome: "timeout" })).toMatchObject({ state: "completed", observed: true });

    // Neither raw output nor contradictory explicit evidence overrides a reported completion.
    const completed = { ...evidence, reported_status: { value: "completed", observed_at } };
    expect(await result(completed)).toMatchObject({ state: "completed", observed: false });
    expect(await result({ ...completed, outcome: "timeout" })).toMatchObject({ state: "indeterminate" });
  });

  it("does not interpret transport pending or a worker deadline as a reported timeout", async () => {
    const started_at = "2026-01-01T00:00:00.000Z";
    const waiting = (observed_at: string) => ({
      started_at, reported_status: { value: "pending", observed_at },
      open_at_boundary: { scope: "session", reason: "deadline", observed_at: "2026-01-01T00:01:00.000Z" },
    });
    expect(await result(waiting("2026-01-01T00:00:29.999Z"))).toMatchObject({ state: "indeterminate" });
    expect(await result(waiting("2026-01-01T00:00:30.000Z"))).toMatchObject({ state: "indeterminate" });
  });
});
