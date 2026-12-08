// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import {
  evaluate,
  parseScopeAtif,
  type Evaluation,
  type SucceededEvaluation,
} from "taxonomy-engine";
import {
  loadEvaluationInputs,
  loadGroundTruth,
} from "taxonomy-engine/evaluation-inputs";
import {
  agentBehaviorFixturePath,
  loadAgentBehaviorTaxonomy,
} from "./index.js";

async function taxonomy() {
  return loadAgentBehaviorTaxonomy();
}

function succeeded(evaluation: Evaluation): SucceededEvaluation {
  expect(evaluation.status).toBe("succeeded");
  if (evaluation.status !== "succeeded") {
    throw new Error(evaluation.error.message);
  }
  return evaluation;
}

/** Reads one evaluation input by ID from committed JSONL. */
async function caseAtif(id: string) {
  const rows = (await readFile(
    agentBehaviorFixturePath("skipped-invocation-test-inputs.jsonl"),
    "utf8",
  )).trim().split("\n").map(line => JSON.parse(line) as {
    id: string;
    atif: unknown;
  });
  return parseScopeAtif(rows.find(row => row.id === id)!.atif);
}

describe("Ax taxonomy catalog definitions and handlers", () => {
  it("reconciles all native discovery contracts without fabricating Scope events", async () => {
    const loaded = await taxonomy();
    const inputs = await loadEvaluationInputs(
      [agentBehaviorFixturePath("native-discovery-inputs.jsonl")], loaded,
    );
    const groundTruth = await loadGroundTruth([agentBehaviorFixturePath("native-discovery-ground-truth.json")]);
    for (const input of inputs) {
      expect(input.atif.steps.every(step => !step.extra?.scope?.discoveries?.length)).toBe(true);
      const before = structuredClone(input.atif);
      const executor = { evaluate: vi.fn(async element => ({
        status: "succeeded" as const, candidate: groundTruth.values[input.id][element.id], attempts: [],
      })) };
      const results = await evaluate({ atif: input.atif, taxonomy: loaded }, input.elements, executor);
      for (const result of results) {
        expect(succeeded(result).result.state).toBe(groundTruth.values[input.id][result.element.id].state);
      }
      expect(executor.evaluate).toHaveBeenCalled();
      expect(input.atif).toEqual(before);
    }

    // Historical annotation leaves are not silently coerced to the new step contract.
    const annotated = await caseAtif("final-login");
    const [invalid] = await evaluate({ atif: annotated, taxonomy: loaded }, ["beh-discovered"], {
      evaluate: vi.fn(async () => ({
        status: "succeeded" as const, candidate: { state: "completed", observed: true, reason: "The cited evidence establishes this fixture behavior.", occurrences: [{
          evidence: [{ role: "discovery", path: "$.steps[1].extra.scope.discoveries[0]" }],
        }] }, attempts: [],
      })),
    });
    expect(invalid.status).toBe("failed");
    if (invalid.status === "failed") expect(invalid.error.validation_errors?.map(item => item.code))
      .toContain("reference_type_mismatch");
  });

  it("evaluates deterministic Timeout with zero prompt executor calls", async () => {
    const loaded = await taxonomy();
    const atif = parseScopeAtif(JSON.parse(await readFile(
      agentBehaviorFixturePath("timeout.atif.json"),
      "utf8",
    )) as unknown);
    const executor = { evaluate: vi.fn() };
    const before = structuredClone(atif);

    const [evaluation] = await evaluate(
      { atif, taxonomy: loaded },
      ["beh-timeout"],
      executor,
    );

    expect(succeeded(evaluation)).toMatchObject({
      schema_version: "scope/taxonomy-evaluation/v1",
      taxonomy: {
        id: "ax-taxonomy",
        version: "1.0.0",
        digest: loaded.digest,
      },
      element: {
        id: "beh-timeout",
        label: "Timeout",
        category_id: "behavior-category-invocation",
      },
      implementation: {
        type: "deterministic",
        handler: "scope/timeout-v1",
        provider: { origin: "builtin" },
        attempts: [{ outcome: "succeeded" }],
      },
      status: "succeeded",
      result: {
        state: "completed",
        observed: true, reason: expect.any(String),
        occurrences: [{
          evidence: [{
            role: "call",
            path: "$.steps[1].tool_calls[0]",
          }],
        }],
      },
    });
    expect(executor.evaluate).not.toHaveBeenCalled();
    expect(atif).toEqual(before);
    expect(Object.isFrozen(atif)).toBe(false);
    expect(Object.isFrozen(atif.steps[0])).toBe(false);
  });

  it("uses loaded prompt instructions and grounds a positive discovery occurrence", async () => {
    const loaded = await taxonomy();
    const atif = await caseAtif("final-login");
    const executor = {
      evaluate: vi.fn(async element => {
        expect(element.implementation).toMatchObject({
          type: "prompt",
          prompt: expect.stringContaining("Assess Skipped Invocation"),
        });
        return {
          status: "succeeded" as const,
          candidate: {
            state: "completed",
            observed: true, reason: "The cited evidence establishes this fixture behavior.",
            occurrences: [{
              evidence: [{
                role: "discovery",
                path: "$.steps[1]",
              }],
            }],
          },
          attempts: [{
            attempt: 1 as const,
            kind: "initial" as const,
            outcome: "succeeded" as const,
          }],
        };
      }),
    };

    const [evaluation] = await evaluate(
      { atif, taxonomy: loaded },
      ["beh-skipped-invocation"],
      executor,
    );

    expect(succeeded(evaluation).result).toMatchObject({
      state: "completed",
      observed: true,
    });
    expect(executor.evaluate).toHaveBeenCalledOnce();
  });

  it("preflights incomplete absence claims without calling a prompt and keeps explicit Timeout positive", async () => {
    const loaded = await taxonomy();
    const atif = await caseAtif("final-partial-mixed");
    const executor = { evaluate: vi.fn() };

    const [skipped, timeout] = await evaluate(
      { atif, taxonomy: loaded },
      ["beh-skipped-invocation", "beh-timeout"],
      executor,
    );

    expect(succeeded(skipped).result).toMatchObject({ state: "indeterminate" });
    expect(succeeded(timeout).result).toMatchObject({ state: "completed", observed: true });
    expect(executor.evaluate).not.toHaveBeenCalled();
  });

  it("classifies native absence instead of preflighting absent Scope annotations", async () => {
    const loaded = await taxonomy();
    const atif = await caseAtif("final-available-only");
    const executor = { evaluate: vi.fn(async () => ({
      status: "succeeded" as const,
      candidate: { state: "completed", observed: false, reason: "The supplied fixture trajectory does not establish this behavior." },
      attempts: [],
    })) };

    const [evaluation] = await evaluate(
      { atif, taxonomy: loaded },
      ["beh-skipped-invocation"],
      executor,
    );

    expect(succeeded(evaluation).result).toEqual({
      state: "completed",
      observed: false, reason: "The supplied fixture trajectory does not establish this behavior.",
    });
    expect(atif.extra?.scope?.available_sources).toHaveLength(1);
    expect(atif.steps.every(step =>
      !(step.extra?.scope?.discoveries?.length)
    )).toBe(true);
    expect(executor.evaluate).toHaveBeenCalledOnce();
  });

  it("classifies native malformed inputs without annotations or source mutation", async () => {
    const loaded = await taxonomy();
    const inputs = await loadEvaluationInputs(
      [agentBehaviorFixturePath("malformed-invocation-inputs.jsonl")], loaded,
    );
    const groundTruth = await loadGroundTruth([
      agentBehaviorFixturePath("malformed-invocation-ground-truth.json"),
    ]);
    for (const input of inputs) {
      const before = structuredClone(input.atif);
      const executor = { evaluate: vi.fn(async () => ({
        status: "succeeded" as const,
        candidate: groundTruth.values[input.id]["beh-malformed-invocation"],
        attempts: [],
      })) };
      const [result] = await evaluate(
        { atif: input.atif, taxonomy: loaded }, input.elements, executor,
      );
      expect(succeeded(result).result).toEqual(groundTruth.values[input.id]["beh-malformed-invocation"]);
      expect(executor.evaluate).toHaveBeenCalledOnce();
      expect(input.atif).toEqual(before);
    }
  });

  it("rejects malformed-call citations with the wrong type, annotation role or result owner", async () => {
    const loaded = await taxonomy();
    const inputs = await loadEvaluationInputs(
      [agentBehaviorFixturePath("malformed-invocation-inputs.jsonl")], loaded,
    );
    const atif = structuredClone(inputs.find(input => input.id === "mi-03")!.atif);
    atif.steps[0].tool_calls!.push({
      tool_call_id: "other", function_name: "bash", arguments: { command: "echo hello" },
    });

    // Neither a containing step nor an unrelated call can stand in for the actual invocation.
    for (const evidence of [
      [{ role: "call", path: "$.steps[0]" }],
      [{ role: "call", path: "$.steps[0].tool_calls[0]" }, { role: "issue", path: "$.steps[0].observation.results[0]" }],
      [{ role: "call", path: "$.steps[0].tool_calls[1]" }, { role: "validation", path: "$.steps[0].observation.results[0]" }],
    ]) {
      const [result] = await evaluate({ atif, taxonomy: loaded }, ["beh-malformed-invocation"], {
        evaluate: vi.fn(async () => ({
          status: "succeeded" as const, candidate: {
            state: "completed", observed: true, reason: "The cited evidence establishes this fixture behavior.", occurrences: [{ evidence }],
          }, attempts: [],
        })),
      });
      expect(result.status).toBe("failed");
    }
  });

  it.each([
    [
      "wrong-discovery-inputs.jsonl",
      "wrong-discovery-ground-truth.json",
      "beh-wrong-discovery",
    ],
    [
      "content-misused-inputs.jsonl",
      "content-misused-ground-truth.json",
      "beh-content-misused",
    ],
  ])(
    "loads disjoint opaque prompt inputs %s with separate reviewed ground truth",
    async (inputsName, groundTruthName, elementId) => {
      const loaded = await taxonomy();
      const inputs = await loadEvaluationInputs(
        [agentBehaviorFixturePath(inputsName)],
        loaded,
      );
      const groundTruth = await loadGroundTruth([
        agentBehaviorFixturePath(groundTruthName),
      ]);

      expect(inputs).toHaveLength(9);
      expect(new Set(inputs.map(input => input.family)).size).toBe(9);
      expect(new Set(inputs.map(input => input.originating_run)).size).toBe(9);
      expect(inputs.every(input =>
        input.elements.join(",") === elementId
      )).toBe(true);
      expect(inputs.every(input =>
        typeof input.atif.session_id === "string" &&
        /^traj-\d+$/.test(input.atif.session_id)
      ))
        .toBe(true);
      expect(inputs.every(input =>
        groundTruth.values[input.id]?.[elementId]
      )).toBe(true);
    },
  );

  it("classifies native wrong-discovery absence but still preflights missing coverage/task", async () => {
    const loaded = await taxonomy();
    const wrongInputs = await loadEvaluationInputs(
      [agentBehaviorFixturePath("wrong-discovery-inputs.jsonl")],
      loaded,
    );
    const contentInputs = await loadEvaluationInputs(
      [agentBehaviorFixturePath("content-misused-inputs.jsonl")],
      loaded,
    );
    const executor = { evaluate: vi.fn(async () => ({
      status: "succeeded" as const,
      candidate: { state: "completed", observed: false, reason: "The supplied fixture trajectory does not establish this behavior." },
      attempts: [],
    })) };

    const [noDiscovery] = await evaluate(
      {
        atif: wrongInputs.find(input => input.id === "wd-input-03")!.atif,
        taxonomy: loaded,
      },
      ["beh-wrong-discovery"],
      executor,
    );
    const [partial] = await evaluate(
      {
        atif: contentInputs.find(input => input.id === "cm-input-06")!.atif,
        taxonomy: loaded,
      },
      ["beh-content-misused"],
      executor,
    );
    const [missingTask] = await evaluate(
      {
        atif: contentInputs.find(input => input.id === "cm-input-09")!.atif,
        taxonomy: loaded,
      },
      ["beh-content-misused"],
      executor,
    );

    expect(succeeded(noDiscovery).result).toEqual({
      state: "completed",
      observed: false, reason: expect.any(String),
    });
    expect(succeeded(partial).result).toMatchObject({ state: "indeterminate" });
    expect(succeeded(missingTask).result).toMatchObject({ state: "indeterminate" });
    expect(executor.evaluate).toHaveBeenCalledOnce();
  });

});
