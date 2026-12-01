// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateWorkspace } from "./judge-agent.js";

const { resolveWithAncestors, getAll, evaluate, generateFeedback } = vi.hoisted(() => ({
  resolveWithAncestors: vi.fn(),
  getAll: vi.fn(),
  evaluate: vi.fn(),
  generateFeedback: vi.fn(),
}));
vi.mock("shared/criteria-provider-factory", () => ({
  getCriteriaProvider: () => ({ resolveWithAncestors, getAll }),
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
    expect(resolveWithAncestors).toHaveBeenCalledWith(["checked"]);
  });

  it("evaluates only the ready observation IDs, not their already judged ancestors", async () => {
    const child = { id: "checked", kind: "observation", subject: "iteration", prompt: "File exists.", dependsOn: ["run_parent"] };
    getAll.mockResolvedValue([child, { id: "run_parent", kind: "observation", prompt: "Parent." }]);

    await evaluateWorkspace({
      ...input, projectId: "project", iteration: 1, purpose: "observation", passedObservationParents: ["run_parent"],
    });
    expect(resolveWithAncestors).not.toHaveBeenCalled();
    expect(evaluate).toHaveBeenCalledWith(expect.objectContaining({ criteria: [{ ...child, dependsOn: [] }] }));
    // The projected graph must not change the provider's cached catalog.
    expect(child.dependsOn).toEqual(["run_parent"]);
  });

  it("rejects an exact batch if the active definition gained an unsatisfied parent", async () => {
    getAll.mockResolvedValue([{ id: "checked", kind: "observation", prompt: "File exists.", dependsOn: ["new_parent"] }]);
    await expect(evaluateWorkspace({
      ...input, projectId: "project", purpose: "observation", passedObservationParents: [],
    })).rejects.toThrow("not ready");
    expect(evaluate).not.toHaveBeenCalled();
  });
});
