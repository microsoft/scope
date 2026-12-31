// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { mapYamlCriterion, mapYamlReportTemplate } from "./yaml-mappers.js";

/** Map a criterion document with placeholder file metadata, which the mapper ignores. */
function mapCriterion(doc: Record<string, unknown>, options?: { includeGates?: boolean }) {
  return mapYamlCriterion(doc, "criterion.yaml", 0, options);
}

/** Map a valid minimal report template extended with the fields under test. */
function mapTemplate(fields: Record<string, unknown> = {}) {
  return mapYamlReportTemplate(
    { id: "summary", name: "Summary", user_prompt: "Summarize.", ...fields },
    "template.yaml",
    0,
  );
}

describe("mapYamlCriterion", () => {
  it.each([{ prompt: "Check it." }, { id: "check" }, { id: "", prompt: "Check it." }])(
    "rejects a document without both id and prompt: %j",
    (doc) => {
      expect(mapCriterion(doc)).toBeNull();
    },
  );

  it("trims id, prompt and dependency ids", () => {
    const result = mapCriterion({ id: " check ", prompt: " Check it.\n", depends_on: [" builds "] });

    expect(result).toEqual({ id: "check", prompt: "Check it.", dependsOn: ["builds"] });
  });

  it("accepts camelCase dependsOn but prefers snake_case when both exist", () => {
    const base = { id: "check", prompt: "Check it.", dependsOn: ["camel"] };

    expect(mapCriterion(base)?.dependsOn).toEqual(["camel"]);
    expect(mapCriterion({ ...base, depends_on: ["snake"] })?.dependsOn).toEqual(["snake"]);
  });

  it.each([[[]], ["builds"]])("omits dependsOn for empty or non-array value %j", (dependsOn) => {
    const result = mapCriterion({ id: "check", prompt: "Check it.", depends_on: dependsOn });

    expect(result).not.toHaveProperty("dependsOn");
  });

  it("parses gates only when the caller asks for them", () => {
    const doc = { id: "check", prompt: "Check it.", gates: "build, test" };

    expect(mapCriterion(doc)).not.toHaveProperty("gates");
    expect(mapCriterion(doc, { includeGates: true })?.gates).toEqual(["build", "test"]);
  });

  it("rejects an unknown gate when gates are included", () => {
    const doc = { id: "check", prompt: "Check it.", gates: ["ship"] };

    expect(() => mapCriterion(doc, { includeGates: true })).toThrow("Invalid gate(s): ship");
  });
});

describe("mapYamlReportTemplate", () => {
  it.each(["id", "name", "user_prompt"])("rejects a document without %s", (field) => {
    expect(mapTemplate({ [field]: undefined })).toBeNull();
  });

  it("maps snake_case optional fields to the API payload", () => {
    const result = mapTemplate({
      description: " Short ",
      model: " some-model ",
      timeout_ms: "5000",
      system_prompt: { mode: " append ", content: " Be brief. " },
    });

    expect(result).toEqual({
      id: "summary",
      name: "Summary",
      userPrompt: "Summarize.",
      description: "Short",
      model: "some-model",
      timeoutMs: 5000,
      systemPrompt: { mode: "append", content: "Be brief." },
    });
  });

  it("accepts the camelCase spellings", () => {
    const result = mapTemplate({
      user_prompt: undefined,
      userPrompt: "Camel prompt.",
      timeoutMs: 100,
      systemPrompt: { mode: "replace", content: "Be brief." },
    });

    expect(result).toMatchObject({
      userPrompt: "Camel prompt.",
      timeoutMs: 100,
      systemPrompt: { mode: "replace", content: "Be brief." },
    });
  });

  it.each([{ mode: "append" }, { content: "Be brief." }])(
    "drops an incomplete system prompt: %j",
    (systemPrompt) => {
      expect(mapTemplate({ system_prompt: systemPrompt })).not.toHaveProperty("systemPrompt");
    },
  );

  // Each trigger type has its own id field; promptFeature and criteria also carry `match`.
  it.each([
    ["criteria", "criteria_ids", "criteriaIds", { match: "any" }],
    ["criteria", "criteriaIds", "criteriaIds", { match: "any" }],
    ["taskPrompt", "task_prompt_ids", "taskPromptIds", {}],
    ["taskPrompt", "taskPromptIds", "taskPromptIds", {}],
    ["promptFeature", "feature_ids", "featureIds", { match: "any" }],
    ["promptFeature", "featureIds", "featureIds", { match: "any" }],
  ])("maps a %s trigger using %s", (type, inputKey, outputKey, expectedMatch) => {
    const result = mapTemplate({ trigger: { type, [inputKey]: [" a ", "b"], match: "any" } });

    expect(result?.trigger).toEqual({ type, [outputKey]: ["a", "b"], ...expectedMatch });
  });

  it("forwards an unknown trigger type on its own for the API to validate", () => {
    const result = mapTemplate({ trigger: { type: "nightly", criteria_ids: ["a"] } });

    expect(result?.trigger).toEqual({ type: "nightly" });
  });

  it("omits a trigger that has no type", () => {
    expect(mapTemplate({ trigger: { criteria_ids: ["a"] } })).not.toHaveProperty("trigger");
  });
});
