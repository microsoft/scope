// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { buildCopilotCliArgs } from "./cli-args.js";

describe("buildCopilotCliArgs", () => {
  it.each(["standard", "high", "max"] as const)(
    "translates the persisted Fusion %s tier to CLI flags",
    (tier) => {
      expect(
        buildCopilotCliArgs({ modelRouting: { engine: "fusion", tier } })
      ).toEqual([
        "--acp",
        "--yolo",
        "--no-auto-update",
        "--model",
        "fusion",
        "--fusion-tier",
        tier,
      ]);
    }
  );

  it("preserves fixed model and reasoning effort behavior", () => {
    expect(
      buildCopilotCliArgs(
        { model: "claude-sonnet-5", reasoningEffort: "high" },
        '{"mcpServers":{}}'
      )
    ).toEqual([
      "--acp",
      "--yolo",
      "--no-auto-update",
      "--model",
      "claude-sonnet-5",
      "--reasoning-effort",
      "high",
      "--additional-mcp-config",
      '{"mcpServers":{}}',
    ]);
  });

  it("rejects conflicting fixed and routed model intent", () => {
    expect(() =>
      buildCopilotCliArgs({
        model: "gpt-5.3-codex",
        modelRouting: { engine: "fusion", tier: "high" },
      })
    ).toThrow("model and modelRouting cannot be supplied together");
  });

  it("rejects explicit reasoning effort with Fusion routing", () => {
    expect(() =>
      buildCopilotCliArgs({
        modelRouting: { engine: "fusion", tier: "max" },
        reasoningEffort: "high",
      })
    ).toThrow("reasoningEffort cannot be supplied with automatic model routing");
  });
});
