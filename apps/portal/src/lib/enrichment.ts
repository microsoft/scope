// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { RunState } from "@/types";

/**
 * Use the reported handler states for both the enrichment badge and polling.
 * The legacy scalar can already be terminal while another handler is active;
 * use it only for attempts without per-handler status.
 */
export function deriveEnrichmentStatus(
  run: RunState | undefined,
): RunState["postProcessorStatus"] {
  const handlers = Object.values(run?.handlerStatus ?? {});
  if (!handlers.length) return run?.postProcessorStatus;

  if (handlers.some(({ status }) => status === "queued" || status === "processing")) {
    return "processing";
  }
  if (handlers.some(({ status }) => status === "failed")) return "failed";
  return "done";
}
