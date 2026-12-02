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
      const startedAt = evidence?.started_at ? Date.parse(evidence.started_at) : undefined;
      const endedAt = evidence?.ended_at ? Date.parse(evidence.ended_at) : undefined;
      const elapsedMs = startedAt !== undefined && endedAt !== undefined ? endedAt - startedAt : undefined;
      const status = evidence?.copilot_acp?.status;
      const statusAt = status ? Date.parse(status.observed_at) : undefined;
      // Only a *reported* pending status at this time proves the call was still waiting.
      // A prompt cancellation/deadline is not a call status, end time, or cause.
      const pendingMs = status?.value === "pending" && startedAt !== undefined && statusAt !== undefined
        ? statusAt - startedAt : undefined;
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

      // rawOutput is arbitrary tool output even on a failed ACP notification.
      // Preserve explicitly attributed legacy evidence, but never upgrade that payload to a cause.
      const outcome = evidence?.outcome ?? (reportedCompleted ? "completed" : undefined);
      const progressInterrupted = evidence?.progress_interrupted ?? (reportedCompleted ? false : undefined);
      const explicitTimeout = outcome === "timeout";
      const exceedsPolicy = durationMs !== undefined &&
        config.threshold_ms !== undefined &&
        durationMs >= config.threshold_ms;
      const interrupted = progressInterrupted === true || outcome === "abandoned" ||
        outcome === "pending";
      const observedStillPending = config.threshold_ms !== undefined &&
        pendingMs !== undefined && pendingMs >= config.threshold_ms;

      if (explicitTimeout || observedStillPending || (exceedsPolicy && interrupted)) {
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
