// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { collectSampledGrades, type ChatComplete } from "llm-eval";
import type { GateId } from "shared";
import { onTestFinished } from "vitest";
import { PortalCopilotClientPool } from "./copilot-client-pool.js";
import { gradeCriteriaPrompt, type EvidenceSource } from "./criteria-prompt-eval-grader.eval.js";
import { generateCriteriaPrompt } from "./llm.js";

/** Generate and independently grade each sample in fresh, tool-free SDK sessions. */
export async function sampleCriteriaOrientation(
  behavior: string,
  gates: GateId[],
  expected: EvidenceSource,
  samples: number,
): Promise<boolean[]> {
  const pool = new PortalCopilotClientPool();
  // Vitest can time out the case before the sampling promise settles.
  // Both paths join the pool's same shutdown promise.
  onTestFinished(() => pool.shutdown());
  const complete: ChatComplete = ({ messages, model }) => {
    const [system, user] = messages;
    if (messages.length !== 2 || system?.role !== "system" || user?.role !== "user") {
      throw new Error("Criteria eval requires one system prompt and one user prompt");
    }
    return pool.complete({
      systemPrompt: system.content,
      userPrompt: user.content,
      model: model || process.env.PORTAL_COPILOT_MODEL || process.env.LLM_MODEL,
    });
  };

  try {
    return await collectSampledGrades({
      samples,
      generate: async () => {
        const { prompt } = await generateCriteriaPrompt(
          behavior, [], gates, process.env.CRITERIA_EVAL_MODEL,
          // Do not turn the request builder's REST default into an SDK override.
          ({ messages }, explicitModel) => complete({ messages, model: explicitModel }),
        );
        return prompt;
      },
      grade: (prompt) => gradeCriteriaPrompt(complete, prompt, expected, {
        model: process.env.CRITERIA_EVAL_GRADER_MODEL,
        // The SDK pool owns bounded transient retries for both calls.
        retry: (run) => run(),
      }),
    });
  } finally {
    await pool.shutdown();
  }
}
