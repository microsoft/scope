// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import type {
  Assessment,
  DeterministicHandler,
  TaxonomyInput as LoadedTaxonomyInput,
} from "taxonomy-engine";

export const timeoutConfigSchema = z.object({
  /** @deprecated Accepted for previously pinned element revisions; never used for classification. */
  threshold_ms: z.number().finite().positive().optional(),
}).strict();
export type TimeoutConfig = z.infer<typeof timeoutConfigSchema>;

/**
 * Count only an explicit tool/agent timeout recorded on the invocation.
 *
 * @param input - Frozen stitched/plain ATIF plus loaded taxonomy.
 */
function evaluateTimeout(
  input: LoadedTaxonomyInput,
): Assessment {
  const occurrences: Array<{
    evidence: Array<{ role: string; path: string }>;
  }> = [];
  let hasUnknownEvidence = input.atif.extra?.scope?.trajectory_state !== "complete";

  for (const [stepIndex, step] of input.atif.steps.entries()) {
    for (const [callIndex, call] of (step.tool_calls ?? []).entries()) {
      const evidence = call.extra?.scope;
      // Only a positively identified internal call is outside the element's domain.
      // Missing source attribution or missing timing alone says nothing about eligibility.
      if (evidence?.tool_role === "agent_internal" && !evidence.source_id) continue;
      const startedAt = evidence?.started_at ? Date.parse(evidence.started_at) : undefined;
      const endedAt = evidence?.ended_at ? Date.parse(evidence.ended_at) : undefined;
      const elapsedMs = startedAt !== undefined && endedAt !== undefined ? endedAt - startedAt : undefined;
      const status = evidence?.reported_status;
      const statusAt = status ? Date.parse(status.observed_at) : undefined;
      const reportedCompleted = status?.value === "completed";

      if (
        (elapsedMs !== undefined && elapsedMs < 0) ||
        (elapsedMs !== undefined && evidence?.duration_ms !== undefined && Math.abs(elapsedMs - evidence.duration_ms) > 1) ||
        (startedAt !== undefined && statusAt !== undefined && statusAt < startedAt) ||
        (status && endedAt !== undefined &&
          (!(reportedCompleted || status.value === "failed") || statusAt !== endedAt)) ||
        (reportedCompleted && evidence?.outcome !== undefined && evidence.outcome !== "completed") ||
        (status?.value === "failed" && evidence?.outcome === "completed")
      ) {
        hasUnknownEvidence = true;
        continue;
      }

      // This is the call's normalized outcome, not a reason inferred from failure,
      // untrusted tool output, elapsed time, or the worker's session deadline.
      if (evidence?.outcome === "timeout") {
        occurrences.push({
          evidence: [{
            role: "call",
            path: `$.steps[${stepIndex}].tool_calls[${callIndex}]`,
          }],
        });
      } else if (evidence?.outcome !== "completed" && !reportedCompleted) {
        hasUnknownEvidence = true;
      }
    }
  }

  if (occurrences.length) {
    return { state: "completed", observed: true, occurrences };
  }
  if (hasUnknownEvidence) {
    return {
      state: "indeterminate",
      reason: "The trajectory is incomplete or a tool call has a missing, ambiguous, or contradictory outcome.",
    };
  }
  return { state: "completed", observed: false };
}

/** Built-in registry entry referenced by YAML as `scope/timeout-v1`. */
export const timeoutHandler: DeterministicHandler<TimeoutConfig, Assessment> = {
  configSchema: timeoutConfigSchema,
  evaluate: evaluateTimeout,
};
