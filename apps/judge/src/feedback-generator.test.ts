// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CriteriaConfig, CriterionResult } from "shared";
import {
  buildFeedbackPromptRequestFromCriteria,
  FeedbackGenerator,
} from "./feedback-generator.js";

const { createSession, stop } = vi.hoisted(() => ({
  createSession: vi.fn(),
  stop: vi.fn(),
}));

// Keep the real DependencyGraph; only the token service is replaced.
vi.mock("shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("shared")>()),
  TokenManagerClient: class {
    acquireToken = vi.fn().mockResolvedValue("test-token");
  },
}));

vi.mock("@github/copilot-sdk", () => ({
  CopilotClient: class {
    createSession = createSession;
    stop = stop;
  },
}));

// A three-level chain (server -> health -> tests) plus an unrelated root.
const criteria: CriteriaConfig[] = [
  { id: "server", prompt: "Has an HTTP server" },
  { id: "health", prompt: "Exposes a health endpoint", dependsOn: ["server"] },
  { id: "tests", prompt: "Tests the health endpoint", dependsOn: ["health"] },
  { id: "readme", prompt: "Has a README" },
];

/** Builds a judge result whose feedback text identifies its criterion. */
function result(criterionId: string, passed: boolean): CriterionResult {
  return { criterionId, passed, feedback: `feedback for ${criterionId}`, evaluated: true };
}

describe("buildFeedbackPromptRequestFromCriteria", () => {
  it("returns null when every criterion passed", () => {
    const request = buildFeedbackPromptRequestFromCriteria({
      criteria,
      judgeResults: criteria.map((criterion) => result(criterion.id, true)),
    });

    expect(request).toBeNull();
  });

  it("reports only root failures, not the failures they cause", () => {
    const request = buildFeedbackPromptRequestFromCriteria({
      criteria,
      judgeResults: [result("server", false), result("health", false), result("readme", false)],
      maxCriteria: 5,
    });

    expect(request?.selectedCriteriaIds).toEqual(["server", "readme"]);
    expect(request?.userPrompt).not.toContain("feedback for health");
  });

  it("selects a single failure by default", () => {
    const request = buildFeedbackPromptRequestFromCriteria({
      criteria,
      judgeResults: [result("server", false), result("readme", false)],
    });

    expect(request?.selectedCriteriaIds).toEqual(["server"]);
    expect(request?.fallbackFeedback).toBe("What needs work:\n- feedback for server");
  });

  it("forbids hinting at every transitive descendant of the selected failure", () => {
    const request = buildFeedbackPromptRequestFromCriteria({
      criteria,
      judgeResults: [result("server", false)],
    });

    expect(request?.systemPrompt).toContain("- Exposes a health endpoint\n");
    expect(request?.systemPrompt).toContain("- Tests the health endpoint\n");
    // Unrelated criteria are not "future requirements" and must not be listed.
    expect(request?.systemPrompt).not.toContain("Has a README");
    // Hidden requirements must never reach the user prompt or the raw fallback.
    expect(request?.userPrompt).not.toContain("health endpoint");
    expect(request?.fallbackFeedback).not.toContain("health endpoint");
  });

  it("keeps persona instructions first and appends the guard to them", () => {
    const request = buildFeedbackPromptRequestFromCriteria({
      criteria,
      judgeResults: [result("server", false)],
      personaInstructions: "Be terse.",
    });

    expect(request?.systemPrompt.startsWith("Be terse.\n\n**CRITICAL CONSTRAINT**")).toBe(true);
  });

  it("omits the guard when it is disabled", () => {
    const request = buildFeedbackPromptRequestFromCriteria({
      criteria,
      judgeResults: [result("server", false)],
      personaInstructions: "Be terse.",
      includeDescendantGuard: false,
    });

    expect(request?.systemPrompt).toBe("Be terse.");
  });
});

describe("FeedbackGenerator.generateFeedback", () => {
  const context = {
    judgeResults: [result("server", false)],
    criteria,
  };

  /** Runs the generator against the same graph the prompt builder would use. */
  async function generate(judgeResults: CriterionResult[]) {
    const { DependencyGraph } = await import("shared");
    return new FeedbackGenerator("test-model").generateFeedback({
      judgeResults,
      criteriaGraph: new DependencyGraph(context.criteria),
      criteriaRegistry: new Map(context.criteria.map((c) => [c.id, c])),
    });
  }

  beforeEach(() => {
    createSession.mockReset();
    stop.mockReset();
  });

  it("does not call the model when there is nothing to fix", async () => {
    const generated = await generate([result("server", true)]);

    expect(generated).toEqual({ feedback: "All requirements met.", selectedCriteriaIds: [] });
    expect(createSession).not.toHaveBeenCalled();
  });

  it("joins streamed deltas and trims the response", async () => {
    let emit: (event: unknown) => void = () => {};
    createSession.mockResolvedValue({
      on: (handler: typeof emit) => {
        emit = handler;
      },
      sendAndWait: async () => {
        for (const deltaContent of ["  Add a ", "server.  "]) {
          emit({ type: "assistant.message_delta", data: { deltaContent } });
        }
      },
    });

    const generated = await generate(context.judgeResults);

    expect(generated).toEqual({ feedback: "Add a server.", selectedCriteriaIds: ["server"] });
    expect(stop).toHaveBeenCalledOnce();
  });

  it("falls back to the raw judge feedback when the model call fails", async () => {
    createSession.mockRejectedValue(new Error("model unavailable"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    const generated = await generate(context.judgeResults);

    expect(generated.feedback).toBe("What needs work:\n- feedback for server");
    expect(generated.selectedCriteriaIds).toEqual(["server"]);
    consoleError.mockRestore();
  });
});
