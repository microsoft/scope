// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it, vi } from "vitest";
import type { Collection } from "mongodb";
import type { CodingAgentDocument } from "shared";
import { validateAgentTarget } from "./agent-helpers.js";

function agent(
  overrides: Partial<CodingAgentDocument> = {}
): CodingAgentDocument {
  return {
    _id: "coder-acp-copilot",
    name: "Copilot",
    supportedModels: ["gpt-5.3-codex"],
    available: true,
    versions: [
      {
        agentVersion: "copilot-1.0.124",
        workerVersion: "copilot-1.0.124-build",
        components: { COPILOT_CLI_VERSION: "1.0.124" },
        gitCommit: "abc123",
        buildTime: "20260401T000000Z",
        imageTag: "copilot-1.0.124-build",
        queueName: "queue-coder-acp-copilot",
        status: "active",
        createdAt: new Date("2026-04-01T00:00:00Z"),
      },
    ],
    modelRoutingCatalog: {
      engine: "fusion",
      status: "available",
      tiers: [
        { tier: "standard", enabled: true, pickerVisible: true },
        { tier: "high", enabled: true, pickerVisible: true },
        { tier: "max", enabled: false, pickerVisible: true },
      ],
      discoveredAt: new Date("2026-04-01T00:00:00Z"),
      defaultTier: "standard",
    },
    createdAt: new Date("2026-04-01T00:00:00Z"),
    ...overrides,
  };
}

function collection(document: CodingAgentDocument): Collection<CodingAgentDocument> {
  return {
    findOne: vi.fn().mockResolvedValue(document),
  } as unknown as Collection<CodingAgentDocument>;
}

describe("validateAgentTarget model routing", () => {
  it("accepts an enabled, picker-visible tier on a supported Copilot version", async () => {
    const result = await validateAgentTarget(collection(agent()), {
      workerType: "coder-acp-copilot",
      modelRouting: { engine: "fusion", tier: "high" },
      requireModel: true,
    });

    expect(result).toMatchObject({
      ok: true,
      modelRouting: { engine: "fusion", tier: "high" },
    });
    expect(result).not.toHaveProperty("model");
  });

  it("rejects versions below the verified Copilot CLI minimum", async () => {
    const document = agent();
    document.versions![0]!.components.COPILOT_CLI_VERSION = "1.0.123";

    const result = await validateAgentTarget(collection(document), {
      workerType: document._id,
      modelRouting: { engine: "fusion", tier: "standard" },
    });

    expect(result).toMatchObject({
      ok: false,
      errorCode: "agent_model_routing_unsupported",
    });
  });

  it("rejects non-Copilot workers even when their version looks compatible", async () => {
    const document = agent({
      _id: "coder-acp-claude-code",
      name: "Claude Code",
    });

    const result = await validateAgentTarget(collection(document), {
      workerType: document._id,
      modelRouting: { engine: "fusion", tier: "standard" },
    });

    expect(result).toMatchObject({
      ok: false,
      errorCode: "agent_model_routing_unsupported",
    });
  });

  it("rejects unavailable catalogs and disabled historical tiers explicitly", async () => {
    const unavailable = agent({
      modelRoutingCatalog: {
        engine: "fusion",
        status: "unavailable",
        tiers: [],
        discoveredAt: new Date("2026-04-01T00:00:00Z"),
        error: "models.list failed",
      },
    });
    await expect(
      validateAgentTarget(collection(unavailable), {
        workerType: unavailable._id,
        modelRouting: { engine: "fusion", tier: "high" },
      })
    ).resolves.toMatchObject({
      ok: false,
      errorCode: "model_routing_catalog_unavailable",
      error: "models.list failed",
    });

    await expect(
      validateAgentTarget(collection(agent()), {
        workerType: "coder-acp-copilot",
        modelRouting: { engine: "fusion", tier: "max" },
      })
    ).resolves.toMatchObject({
      ok: false,
      errorCode: "model_routing_tier_unavailable",
      supportedRoutingTiers: ["standard", "high"],
    });
  });
});
