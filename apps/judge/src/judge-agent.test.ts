// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateWorkspace } from "./judge-agent.js";

const { resolveWithAncestors, evaluate, generateFeedback } = vi.hoisted(() => ({
  resolveWithAncestors: vi.fn(),
  evaluate: vi.fn(),
  generateFeedback: vi.fn(),
}));
vi.mock("shared/criteria-provider-factory", () => ({
  getCriteriaProvider: () => ({ resolveWithAncestors }),
}));
vi.mock("./judge-strategies.js", () => ({ createJudgeStrategy: () => ({ evaluate }) }));
vi.mock("./feedback-generator.js", () => ({
  FeedbackGenerator: class { generateFeedback = generateFeedback; },
}));

describe("judge feedback", () => {
  const input = { workspacePath: ".", criteria: ["checked"], conversationHistory: [] };
  const failed = { criterionId: "checked", evaluated: true, passed: false, feedback: "file absent" };

  beforeEach(() => {
    vi.clearAllMocks();
    resolveWithAncestors.mockResolvedValue([{ id: "checked", prompt: "File exists." }]);
    evaluate.mockResolvedValue({ allPassed: false, results: [failed] });
    generateFeedback.mockResolvedValue({ feedback: "Add the file.", selectedCriteriaIds: ["checked"] });
  });

  it("records false observation evidence without starting the developer feedback session", async () => {
    const result = await evaluateWorkspace({ ...input, purpose: "observation" });
    expect(result).toEqual({ passed: false, criteriaResults: [failed], feedback: "" });
    expect(generateFeedback).not.toHaveBeenCalled();
  });

  it("still generates developer feedback for a failed gate by default", async () => {
    const result = await evaluateWorkspace(input);
    expect(generateFeedback).toHaveBeenCalledOnce();
    expect(result.feedback).toBe("Add the file.");
  });
});
