// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { CopilotClient, type PermissionHandler } from "@github/copilot-sdk";
import { requireConfiguredModel, type LogEvent } from "shared";
import { composeReadoutNarrative, parseReadoutOutput, ReadoutOutputError } from "./readout-builder.js";
import type { ExperimentEvidence } from "./readout-evidence.js";
import { composeCorrectionPrompt, prepareReadoutPrompt, READOUT_SYSTEM_PROMPT } from "./prompt.js";

const approveNoTools: PermissionHandler = () => ({ kind: "denied-by-rules", rules: [] });
type ReadoutLog = (level: LogEvent["level"], message: string, data?: Record<string, unknown>) => Promise<void> | void;

/** At most two corrections, each with bounded evidence; transport is outside the correction boundary. */
export async function synthesizeReadout(
  evidence: ExperimentEvidence,
  send: (prompt: string) => Promise<string>,
  log: ReadoutLog,
) {
  const packet = prepareReadoutPrompt(evidence);
  let prompt = packet.prompt;
  for (let attempt = 1; ; attempt++) {
    await log("info", `Generating Experiment readout (${attempt}/3)`);
    const text = await send(prompt);
    try {
      return composeReadoutNarrative(evidence, parseReadoutOutput(text), new Date(), packet);
    } catch (error) {
      if (!(error instanceof ReadoutOutputError) || attempt === 3) throw error;
      // Only trusted, bounded diagnostics; never echo model/evidence strings as instructions.
      prompt = composeCorrectionPrompt(packet.prompt, error.message);
    }
  }
}

export async function generateReadoutNarrative(input: {
  evidence: ExperimentEvidence;
  model: string;
  githubToken: string;
  timeoutMs: number;
  log: ReadoutLog;
}) {
  const client = new CopilotClient({ gitHubToken: input.githubToken });
  try {
    await requireConfiguredModel(client, input.model);
    return await synthesizeReadout(input.evidence, async (prompt) => {
      // Start clean so a malformed/oversized previous response is not replayed unboundedly.
      const session = await client.createSession({
        model: input.model,
        streaming: false,
        availableTools: [],
        excludedTools: ["builtin:*", "mcp:*"],
        onPermissionRequest: approveNoTools,
        systemMessage: { mode: "replace", content: READOUT_SYSTEM_PROMPT },
      });
      const response = await session.sendAndWait({ prompt }, input.timeoutMs);
      return response?.data.content ?? "";
    }, input.log);
  } finally {
    await client.stop().catch(async (error: unknown) => {
      await input.log("warn", "Failed to stop Copilot SDK client cleanly", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}
