// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { validateTrigger } from "./validate-trigger.js";

// Each selective trigger type names the ID list that decides when it fires.
const selectiveTriggers = [
  { type: "criteria", idsField: "criteriaIds" },
  { type: "taskPrompt", idsField: "taskPromptIds" },
  { type: "promptFeature", idsField: "featureIds" },
];

describe("validateTrigger", () => {
  it("accepts an always trigger", () => {
    expect(validateTrigger({ type: "always" })).toBeNull();
  });

  it.each([undefined, null, "always", 1])("rejects the non-object %j", (trigger) => {
    expect(validateTrigger(trigger)).toBe("trigger must be an object");
  });

  it.each([{}, { type: "" }, { type: 1 }])("rejects a missing or non-string type in %j", (trigger) => {
    expect(validateTrigger(trigger)).toBe("trigger.type is required and must be a string");
  });

  it("rejects an unknown type", () => {
    expect(validateTrigger({ type: "sometimes" })).toContain("Unknown trigger type: 'sometimes'");
  });

  describe.each(selectiveTriggers)("$type trigger", ({ type, idsField }) => {
    it("accepts a list of string IDs", () => {
      expect(validateTrigger({ type, [idsField]: ["a", "b"] })).toBeNull();
    });

    // The request schema allows empty arrays, so this function is what rejects them.
    it.each([[undefined], ["a"], [[]]])("rejects %j as the ID list", (ids) => {
      expect(validateTrigger({ type, [idsField]: ids })).toBe(
        `trigger.${idsField} must be a non-empty array of strings`,
      );
    });

    it("rejects a non-string ID", () => {
      expect(validateTrigger({ type, [idsField]: ["a", 2] })).toBe(
        `trigger.${idsField} must only contain strings`,
      );
    });
  });

  // Only these two trigger types support a match mode.
  describe.each([
    { type: "criteria", idsField: "criteriaIds" },
    { type: "promptFeature", idsField: "featureIds" },
  ])("$type match mode", ({ type, idsField }) => {
    it.each(["any", "all"])("accepts %s", (match) => {
      expect(validateTrigger({ type, [idsField]: ["a"], match })).toBeNull();
    });

    it("rejects any other value", () => {
      expect(validateTrigger({ type, [idsField]: ["a"], match: "some" })).toBe(
        "trigger.match must be 'any' or 'all'",
      );
    });
  });
});
