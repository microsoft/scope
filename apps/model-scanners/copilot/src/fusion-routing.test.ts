// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { access } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import {
  parseFusionRoutingCatalog,
  scanFusionRoutingCatalog,
} from "./fusion-routing.js";

describe("Fusion routing discovery", () => {
  it("preserves selectable public tiers in provider order and resolves the default", () => {
    const discoveredAt = new Date("2026-12-10T00:00:00Z");
    const catalog = parseFusionRoutingCatalog({
      auto: {
        defaultTier: "hydrafusion",
        tiers: [
          {
            id: "balance",
            type: "fusion",
            fusionTier: "standard",
            status: { enabled: true, pickerVisible: true },
          },
          {
            id: "hydrafusion",
            type: "fusion",
            fusionTier: "high",
            status: { enabled: true },
          },
          {
            id: "hydrafusion-max",
            type: "fusion",
            fusionTier: "max",
            status: {
              enabled: false,
              pickerVisible: true,
              reason: "license",
              message: "Upgrade required",
            },
          },
        ],
      },
    }, discoveredAt);

    expect(catalog).toEqual({
      engine: "fusion",
      status: "available",
      tiers: [
        { tier: "standard", enabled: true, pickerVisible: true },
        { tier: "high", enabled: true, pickerVisible: true },
      ],
      defaultTier: "high",
      discoveredAt,
    });
  });

  it("does not invent a fallback when no selectable Fusion tiers are advertised", () => {
    const catalog = parseFusionRoutingCatalog({
      auto: {
        defaultTier: "balance",
        tiers: [{ id: "balance", type: "auto", status: { enabled: true } }],
      },
    });

    expect(catalog.status).toBe("unavailable");
    expect(catalog.tiers).toEqual([]);
    expect(catalog.error).toContain(
      "no enabled, picker-visible Fusion tiers"
    );
  });

  it("surfaces discovery failures as unavailable catalog state", async () => {
    const forceStop = vi.fn().mockResolvedValue(undefined);
    let sessionDirectory = "";
    const catalog = await scanFusionRoutingCatalog(
      "token",
      (_token, directory) => {
        sessionDirectory = directory;
        return {
          start: vi.fn().mockRejectedValue(new Error("catalog offline")),
          forceStop,
          rpc: { models: { list: vi.fn() } },
        };
      },
    );

    expect(catalog).toMatchObject({
      engine: "fusion",
      status: "unavailable",
      tiers: [],
      error: "catalog offline",
    });
    expect(forceStop).toHaveBeenCalledOnce();
    expect(sessionDirectory).toContain("scope-fusion-catalog-");
    await expect(access(sessionDirectory)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
