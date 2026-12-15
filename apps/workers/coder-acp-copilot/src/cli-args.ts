// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { WorkerProcessorOptions } from "shared";

type CopilotLaunchOptions = Partial<
  Pick<WorkerProcessorOptions, "model" | "modelRouting" | "reasoningEffort">
>;

/**
 * Builds the Copilot CLI launch arguments from the persisted run intent.
 *
 * Fusion routing is a startup-only choice. It must not be translated into a
 * fixed model selection later in ACP session setup.
 */
export function buildCopilotCliArgs(
  options?: CopilotLaunchOptions,
  additionalMcpConfig?: string
): string[] {
  const args = ["--acp", "--yolo", "--no-auto-update"];

  if (options?.model && options.modelRouting) {
    throw new Error("model and modelRouting cannot be supplied together");
  }
  if (options?.modelRouting && options.reasoningEffort) {
    throw new Error("reasoningEffort cannot be supplied with automatic model routing");
  }

  if (options?.modelRouting) {
    args.push(
      "--model",
      options.modelRouting.engine,
      "--fusion-tier",
      options.modelRouting.tier
    );
  } else if (options?.model) {
    args.push("--model", options.model);
  }

  if (options?.reasoningEffort) {
    args.push("--reasoning-effort", options.reasoningEffort);
  }
  if (additionalMcpConfig) {
    args.push("--additional-mcp-config", additionalMcpConfig);
  }

  return args;
}
