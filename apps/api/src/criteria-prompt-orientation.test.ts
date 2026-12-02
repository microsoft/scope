// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PortalCopilotClientPool } from "./copilot-client-pool.js";
import { buildEvidenceGraderSystem } from "./criteria-prompt-eval-grader.eval.js";
import { sampleCriteriaOrientation } from "./criteria-prompt-orientation.eval.js";

// Keep even a regression to the production provider chain offline.
vi.mock("./llm-token.js", () => ({
  completePortalLlm: async () => { throw new Error("Unexpected inference provider"); },
}));

describe("criteria orientation eval transport", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const key of ["PORTAL_COPILOT_MODEL", "LLM_MODEL", "CRITERIA_EVAL_MODEL", "CRITERIA_EVAL_GRADER_MODEL"]) {
      vi.stubEnv(key, undefined);
    }
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    [undefined, undefined],
    ["author-model", "grader-model"],
  ] as const)("separates generation (%s) from grading (%s) and drains the pool", async (author, grader) => {
    vi.stubEnv("CRITERIA_EVAL_MODEL", author);
    vi.stubEnv("CRITERIA_EVAL_GRADER_MODEL", grader);
    const complete = vi.spyOn(PortalCopilotClientPool.prototype, "complete")
      .mockResolvedValueOnce('{"prompt":"inspect the command output","suggestedId":"builds"}')
      .mockResolvedValueOnce('{"pass":false}');
    const shutdown = vi.spyOn(PortalCopilotClientPool.prototype, "shutdown");

    const grades = sampleCriteriaOrientation("build succeeds", ["build"], "tool-history", 1);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(grades).resolves.toEqual([false]);

    // The actual generator authored the artifact; an independent judge sees
    // only its rubric and that artifact, not the author's prompt or messages.
    expect(complete).toHaveBeenNthCalledWith(1, {
      systemPrompt: expect.stringContaining("writing evaluation criteria"),
      userPrompt: expect.stringContaining("build succeeds"),
      model: author,
    });
    expect(complete).toHaveBeenNthCalledWith(2, {
      systemPrompt: buildEvidenceGraderSystem("tool-history"),
      userPrompt: "inspect the command output",
      model: grader,
    });
    expect(shutdown).toHaveBeenCalledOnce();
    expect(shutdown.mock.contexts[0]).toBe(complete.mock.contexts[0]);
    expect(shutdown.mock.contexts[0]).toBe(complete.mock.contexts[1]);
  });

  it.each(["generate", "grade"])("propagates %s credential failure and still drains the pool", async (stage) => {
    const complete = vi.spyOn(PortalCopilotClientPool.prototype, "complete");
    if (stage === "grade") complete.mockResolvedValueOnce('{"prompt":"inspect source"}');
    complete.mockRejectedValue(new Error("Copilot credential rejected"));
    const shutdown = vi.spyOn(PortalCopilotClientPool.prototype, "shutdown");

    const failed = expect(sampleCriteriaOrientation("uses TypeScript", ["select"], "codebase", 3))
      .rejects.toThrow("Copilot credential rejected");
    await vi.advanceTimersByTimeAsync(1_500);
    await failed;
    expect(complete).toHaveBeenCalledTimes(stage === "grade" ? 2 : 1);
    expect(shutdown).toHaveBeenCalledOnce();
  });
});
