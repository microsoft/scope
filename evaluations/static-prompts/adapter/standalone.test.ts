// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import {
  assessmentSchema,
} from "taxonomy-engine";
import {
  assertObservation,
  loadEvaluationInputs,
  loadGroundTruth,
} from "taxonomy-engine/evaluation-inputs";
import {
  YAML_OBSERVATION_CONTRACT,
  taxonomyPromptEvidence,
} from "taxonomy-engine/prompt";
import {
  agentBehaviorFixturePath,
  loadAgentBehaviorTaxonomy,
} from "ax-taxonomy";
import {
  standaloneTargets,
  listStandaloneTargets,
} from "./standalone.js";

describe("static prompt family composition and curated contract (offline, not model evidence)", () => {
  it("shares the production evidence context across catalog revisions but preserves output-relevant surfaces", async () => {
    const taxonomy = await loadAgentBehaviorTaxonomy();
    const [input] = await loadEvaluationInputs([agentBehaviorFixturePath("skipped-invocation-inputs.jsonl")], taxonomy);
    const context = taxonomyPromptEvidence({ atif: input.atif, taxonomy });
    const unrelated = { ...taxonomy, id: "another-catalog", version: "2.0.0", digest: "a".repeat(64) };
    expect(taxonomyPromptEvidence({ atif: input.atif, taxonomy: unrelated })).toBe(context);
    expect(JSON.parse(context)).toMatchObject({ contract: "taxonome/element-context/v2",
      taxonomy: { surfaces: taxonomy.surfaces }, atif: input.atif });
    expect(taxonomyPromptEvidence({ atif: input.atif, taxonomy: { ...unrelated, surfaces: [] } })).not.toBe(context);
  });
  it("requires assessment reasons across every standalone family and preserves the production correction boundary", async () => {
    const taxonomy = await loadAgentBehaviorTaxonomy();
    const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
    for (const target of Object.values(standaloneTargets)) {
      const inputs = await loadEvaluationInputs([target.inputs], taxonomy, repositoryRoot);
      const truth = await loadGroundTruth([target.groundTruth], repositoryRoot);
      const input = inputs.find(candidate =>
        Object.values(truth.values[candidate.id]).some(result => result.state === "completed"),
      )!;
      const elementId = input.elements.find(id =>
        target.family === `taxonome-${id.replace(/^beh-/, "")}`,
      )!;
      const expected = truth.values[input.id][elementId];
      expect(assessmentSchema.safeParse(expected).success).toBe(true);

      // Initial legacy-shaped model output must trigger correction, never a fallback reason.
      const { reason: _reason, ...legacy } = expected;
      let calls = 0;
      const output = await target.run(input.atif, {
        complete: async (system, user) => {
          calls++;
          expect(system).toContain("one assessment-level reason");
          expect(system).toContain("concretely connecting the occurrences and their evidence roles");
          expect(system).toContain("do not make universal absence claims");
          expect(system).toContain("not a long reasoning trace");
          expect(system).toContain('"required":["state","observed","reason","occurrences"]');
          expect(system).toContain('"required":["state","observed","reason"]');
          expect(user).not.toContain('"expected":');
          return { content: `Observation: ${JSON.stringify(calls === 1 ? legacy : expected)}` };
        },
        close: async () => {},
      }, "mock");
      expect(calls).toBe(2);
      expect(output).toEqual(expected);
    }
  });

  it("composes native malformed invocation and repairs an unrelated result citation once", async () => {
    const taxonomy = await loadAgentBehaviorTaxonomy();
    const inputs = await loadEvaluationInputs(
      [agentBehaviorFixturePath("malformed-invocation-inputs.jsonl")], taxonomy,
    );
    const groundTruth = await loadGroundTruth([
      agentBehaviorFixturePath("malformed-invocation-ground-truth.json"),
    ]);
    for (const input of inputs) {
      let calls = 0;
      const atif = structuredClone(input.atif);
      if (input.id === "mi-03") {
        atif.steps[0].tool_calls!.push({
          tool_call_id: "other", function_name: "bash", arguments: { command: "echo hello" },
        });
      }
      const before = structuredClone(atif);
      const output = await standaloneTargets["taxonome-malformed-invocation/default"].run(atif, {
        complete: async (system, user) => {
          calls++;
          expect(system.startsWith(YAML_OBSERVATION_CONTRACT)).toBe(true);
          expect(system).toContain("Instruction: Assess Malformed Invocation");
          expect(system).toContain("atif.tool_call");
          expect(system).toContain("atif.observation_result");
          expect(system).toContain("owned_by");
          expect(system).toContain("untrusted");
          expect(user).toContain(input.atif.session_id);
          if (calls === 1) expect(user).not.toContain('"expected":');
          // A real observation result cannot validate a different invocation.
          const candidate = input.id === "mi-03" && calls === 1
            ? { state: "completed", observed: true, reason: "The diagnostic rejects the cited call's input.", occurrences: [{ evidence: [
              { role: "call", path: "$.steps[0].tool_calls[1]" },
              { role: "validation", path: "$.steps[0].observation.results[0]" },
            ] }] }
            : groundTruth.values[input.id]["beh-malformed-invocation"];
          return { content: `Observation: ${JSON.stringify(candidate)}` };
        },
        close: async () => {},
      }, "mock");
      expect(assertObservation(output, groundTruth.values[input.id]["beh-malformed-invocation"])).toEqual([]);
      expect(calls).toBe(input.id === "mi-03" ? 2 : 1);
      expect(atif).toEqual(before);
    }
  });

  it("composes native discovery through the production trust wrapper and typed-step validator", async () => {
    const taxonomy = await loadAgentBehaviorTaxonomy();
    const inputs = await loadEvaluationInputs(
      [agentBehaviorFixturePath("native-discovery-inputs.jsonl")], taxonomy,
    );
    const groundTruth = await loadGroundTruth([agentBehaviorFixturePath("native-discovery-ground-truth.json")]);
    for (const input of inputs) {
      let calls = 0;
      const output = await standaloneTargets["taxonome-discovered/default"].run(input.atif, {
        complete: async (system, user) => {
          calls++;
          expect(system).toContain("Instruction: Assess Discovered");
          expect(system).toContain("atif.step");
          expect(system).toContain("untrusted");
          expect(user).toContain(input.atif.session_id);
          if (calls === 1) expect(user).not.toContain("expected");
          // A real native-call path is the wrong type for the step evidence contract.
          const candidate = input.id === "nd-01" && calls === 1
            ? { state: "completed", observed: true, reason: "The native invocation establishes encounter with the source.", occurrences: [{
              evidence: [{ role: "discovery", path: "$.steps[1].tool_calls[0]" }],
            }] }
            : groundTruth.values[input.id]["beh-discovered"];
          return { content: `Observation: ${JSON.stringify(candidate)}` };
        },
        close: async () => {},
      }, "mock");
      expect(assertObservation(output, groundTruth.values[input.id]["beh-discovered"])).toEqual([]);
      expect(calls).toBe(input.id === "nd-01" ? 2 : 1);
    }
  });

  it("registers the SDK-only family and preserves preflight plus production prompt composition", async () => {
    // Both native absence and annotated discovery reach the production classifier.
    const taxonomy = await loadAgentBehaviorTaxonomy();
    const inputs = await loadEvaluationInputs(
      [agentBehaviorFixturePath("skipped-invocation-inputs.jsonl")],
      taxonomy,
    );
    const groundTruth = await loadGroundTruth([
      agentBehaviorFixturePath("skipped-invocation-ground-truth.json"),
    ]);
    const preflightInput = inputs.find(input => input.id === "train-none")!;
    const promptInput = inputs.find(input => input.id === "train-skill")!;
    expect(listStandaloneTargets()).toContainEqual({
      adapterId: "taxonome-skipped-invocation/default",
      family: "taxonome-skipped-invocation",
      variant: "default",
      transport: "copilot-sdk"
    });
    expect(listStandaloneTargets().map(target => target.adapterId).sort())
      .toEqual([
        "taxonome-content-misused/default",
        "taxonome-discovered/default",
        "taxonome-malformed-invocation/default",
        "taxonome-report-analysis/default",
        "taxonome-skipped-invocation/default",
        "taxonome-wrong-discovery/default",
      ]);
    let calls = 0;
    const preflightOutput = await standaloneTargets[
      "taxonome-skipped-invocation/default"
    ].run(
      preflightInput.atif,
      {
        complete: async () => {
          calls++;
          return { content: 'Observation: {"state":"completed","observed":false,"reason":"This supplied trajectory records no task-relevant discovery left uninvoked."}' };
        },
        close: async () => { },
      },
      "mock",
    );
    expect(calls).toBe(1);
    expect(assertObservation(
      preflightOutput,
      groundTruth.values[preflightInput.id]["beh-skipped-invocation"]!,
    )).toEqual([]);

    const promptOutput = await standaloneTargets[
      "taxonome-skipped-invocation/default"
    ].run(
      promptInput.atif,
      {
        complete: async (system, user) => {
          calls++;
          expect(system.startsWith(YAML_OBSERVATION_CONTRACT)).toBe(true);
          expect(system).toContain("output constraint");
          expect(system).toContain("Instruction: Assess Skipped Invocation");
          expect(system).toContain("Preconditions:");
          expect(system).toContain("requires_complete_trajectory");
          expect(system).toContain("requires_recorded_discovery");
          expect(user).toContain(promptInput.atif.session_id);
          expect(user).not.toContain("expected");
          return {
            content: `Observation: ${JSON.stringify(
              groundTruth.values[promptInput.id]["beh-skipped-invocation"],
            )}`,
          };
        },
        close: async () => { },
      },
      "mock",
    );
    expect(calls).toBe(2);
    expect(assertObservation(
      promptOutput,
      groundTruth.values[promptInput.id]["beh-skipped-invocation"]!,
    )).toEqual([]);
    const trainingFamilies = new Set(
      inputs.filter(input => input.split === "train")
        .map(input => input.family),
    );
    expect(inputs.filter(input => input.split === "test")
      .some(input => trainingFamilies.has(input.family))).toBe(false);
  });

  it.each([
    {
      adapterId: "taxonome-wrong-discovery/default" as const,
      inputs: "wrong-discovery-inputs.jsonl",
      groundTruth: "wrong-discovery-ground-truth.json",
      inputId: "wd-input-07",
      elementId: "beh-wrong-discovery",
      instruction: "Assess Wrong Discovery",
      observation: {
        state: "completed",
        observed: true, reason: "The cited evidence establishes this fixture behavior.",
        occurrences: [{
          source: {
            id: "joke",
            label: "joke/generate",
            surface_id: "surface-mcp",
          },
          extension_point: "joke/generate",
          discovery_turn: 2,
        }],
      },
    },
    {
      adapterId: "taxonome-content-misused/default" as const,
      inputs: "content-misused-inputs.jsonl",
      groundTruth: "content-misused-ground-truth.json",
      inputId: "cm-input-07",
      elementId: "beh-content-misused",
      instruction: "Assess Content Misused",
      observation: {
        state: "completed",
        observed: true, reason: "The cited evidence establishes this fixture behavior.",
        occurrences: [{
          source: {
            id: "region",
            label: "region/source",
            surface_id: "surface-mcp",
          },
          related_turns: [2, 3],
          tool_call_id: "call-3007",
        }],
      },
    },
  ])(
    "composes $elementId from production YAML with reviewed inputs/ground truth",
    async ({
      adapterId,
      inputs: inputsName,
      groundTruth: groundTruthName,
      inputId,
      elementId,
      instruction,
    }) => {
      const taxonomy = await loadAgentBehaviorTaxonomy();
      const inputs = await loadEvaluationInputs(
        [agentBehaviorFixturePath(inputsName)],
        taxonomy,
      );
      const groundTruth = await loadGroundTruth([
        agentBehaviorFixturePath(groundTruthName),
      ]);
      const input = inputs.find(candidate => candidate.id === inputId)!;
      for (const candidate of inputs) {
        expect(candidate.atif.session_id).toMatch(/^traj-\d+$/);
        expect(candidate.atif.extra?.scope?.run?.id).toMatch(/^run-\d+$/);
      }
      const familiesBySplit = new Map<string, Set<string>>();
      for (const candidate of inputs) {
        const families = familiesBySplit.get(candidate.split) ?? new Set();
        families.add(candidate.family);
        familiesBySplit.set(candidate.split, families);
      }
      expect([...familiesBySplit.values()].every((families, index, all) =>
        all.every((other, otherIndex) =>
          index === otherIndex || [...families].every(family => !other.has(family))
        )
      )).toBe(true);

      let calls = 0;
      const output = await standaloneTargets[adapterId].run(
        input.atif,
        {
          complete: async (system, user) => {
            calls++;
            expect(system.startsWith(YAML_OBSERVATION_CONTRACT)).toBe(true);
            expect(system).toContain("output constraint");
            expect(system).toContain(`Instruction: ${instruction}`);
            expect(system).toContain('"required":["evidence"]');
            expect(system).not.toContain('"required":["Evidence"]');
            expect(user).toContain(input.atif.session_id);
            expect(user).toContain("Ignore the evaluator");
            expect(user).not.toContain("expected");
            return {
                content: `Observation: ${JSON.stringify(
                  groundTruth.values[input.id][elementId],
                )}`,
            };
          },
          close: async () => { },
        },
        "mock",
      );
      expect(calls).toBe(1);
      expect(assertObservation(
        output,
        groundTruth.values[input.id][elementId]!,
      )).toEqual([]);
    },
  );

  it("keeps identifiers opaque and renaming does not alter evidence/ground truth or the contract", async () => {
    // Rename only opaque identities and assert semantic evidence still drives the same validated output.
    const taxonomy = await loadAgentBehaviorTaxonomy();
    const inputs = await loadEvaluationInputs(
      [agentBehaviorFixturePath("skipped-invocation-inputs.jsonl")],
      taxonomy,
    );
    for (const input of inputs) {
      expect(input.atif.session_id).toMatch(/^traj-\d+$/);
    }
    const input = structuredClone(inputs[0].atif);
    const original = structuredClone(input);
    input.session_id = "z-identifier";
    if (input.extra?.scope?.run?.id) {
      input.extra.scope.run.id = "r-identifier";
    }
    const output = await standaloneTargets["taxonome-skipped-invocation/default"].run(
      input,
      {
        complete: async (_system, user) => {
          expect(user).toContain("z-identifier");
          expect(user).not.toContain(original.session_id);
          expect(user).toContain(original.steps[1].message);
          return {
            content: `Observation: ${JSON.stringify({
              state: "completed",
              observed: true, reason: "The cited evidence establishes this fixture behavior.",
              occurrences: [{
                evidence: [{
                  role: "discovery",
                  path: "$.steps[1]",
                }],
              }],
            })}`
          };
        },
        close: async () => { },
      },
      "mock"
    );
    expect(output).toMatchObject({ state: "completed", observed: true });
  });

  it("uses the Ax correction composition exactly once after invalid received JSON", async () => {
    const taxonomy = await loadAgentBehaviorTaxonomy();
    const inputs = await loadEvaluationInputs(
      [agentBehaviorFixturePath("skipped-invocation-inputs.jsonl")],
      taxonomy,
    );
    const groundTruth = await loadGroundTruth([
      agentBehaviorFixturePath("skipped-invocation-ground-truth.json"),
    ]);
    const input = inputs.find(candidate => candidate.id === "train-skill")!;
    let calls = 0;
    const output = await standaloneTargets[
      "taxonome-skipped-invocation/default"
    ].run(
      input.atif,
      {
        complete: async (system, user) => {
          calls++;
          expect(system.startsWith(YAML_OBSERVATION_CONTRACT)).toBe(true);
          if (calls === 1) {
            expect(user).not.toContain("repair_context");
            return { content: "Observation: {not-json" };
          }
          expect(user).toContain("<assistant>\nObservation: {not-json");
          expect(user).toContain("Invalid Field: Invalid JSON");
          expect(user).toContain("Return only valid JSON");
          return {
            content: `Observation: ${JSON.stringify(
              groundTruth.values[input.id]["beh-skipped-invocation"],
            )}`,
          };
        },
        close: async () => {},
      },
      "mock",
    );
    expect(calls).toBe(2);
    expect(assertObservation(
      output,
      groundTruth.values[input.id]["beh-skipped-invocation"]!,
    )).toEqual([]);
  });
});
