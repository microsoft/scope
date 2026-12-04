// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import type {
  Assessment,
  DeterministicHandler,
  TaxonomyInput as LoadedTaxonomyInput,
} from "taxonomy-engine";

export const timeoutConfigSchema = z.object({
  threshold_ms: z.number().finite().positive().optional(),
}).strict();
export type TimeoutConfig = z.infer<typeof timeoutConfigSchema>;

/**
 * Pure built-in Timeout handler over namespaced Scope call evidence.
 *
 * @param input - Frozen stitched/plain ATIF plus loaded taxonomy.
 * @param config - YAML policy; `threshold_ms` is optional milliseconds.
 */
function evaluateTimeout(
  input: LoadedTaxonomyInput,
  config: TimeoutConfig,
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
      const durationMs = evidence?.duration_ms ?? elapsedMs;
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

      // Tool output is untrusted even when the provider reported a failure.
      // Preserve explicitly attributed legacy evidence, but never upgrade that payload to a cause.
      const outcome = evidence?.outcome ?? (reportedCompleted ? "completed" : undefined);
      const progressInterrupted = evidence?.progress_interrupted;
      const explicitTimeout = outcome === "timeout";
      const exceedsPolicy = durationMs !== undefined &&
        config.threshold_ms !== undefined &&
        durationMs >= config.threshold_ms;
      const interrupted = progressInterrupted === true || outcome === "abandoned" ||
        outcome === "pending";

      if (explicitTimeout || (exceedsPolicy && interrupted)) {
        occurrences.push({
          evidence: [{
            role: "call",
            path: `$.steps[${stepIndex}].tool_calls[${callIndex}]`,
          }],
        });
      } else if (
        durationMs === undefined ||
        !outcome ||
        outcome === "pending" ||
        (config.threshold_ms === undefined && progressInterrupted !== false) ||
        (exceedsPolicy && progressInterrupted === undefined)
      ) {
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
      reason: "Complete evidence or reliable call timing/outcome and an applicable delay policy are missing or contradictory.",
    };
  }
  return { state: "completed", observed: false };
}

/** Built-in registry entry referenced by YAML as `scope/timeout-v1`. */
export const timeoutHandler: DeterministicHandler<TimeoutConfig, Assessment> = {
  configSchema: timeoutConfigSchema,
  evaluate: evaluateTimeout,
};
