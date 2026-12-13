// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { CopilotClient } from "@github/copilot-sdk";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FUSION_TIERS,
  type FusionRoutingTier,
  type FusionTier,
  type ModelRoutingCatalog,
} from "shared";

interface AutoTierDescriptor {
  id?: unknown;
  type?: unknown;
  fusionTier?: unknown;
  status?: {
    enabled?: unknown;
    pickerVisible?: unknown;
    reason?: unknown;
    message?: unknown;
  };
}

interface ModelsListResult {
  auto?: {
    defaultTier?: unknown;
    tiers?: unknown;
  };
}

interface FusionCatalogClient {
  start(): Promise<void>;
  forceStop(): Promise<void>;
  rpc: {
    models: {
      list(input: Record<string, never>): Promise<unknown>;
    };
  };
}

type FusionCatalogClientFactory = (
  token: string,
  sessionDirectory: string,
) => FusionCatalogClient;

const publicTiers = new Set<string>(FUSION_TIERS);

export function isFusionTier(value: unknown): value is FusionTier {
  return typeof value === "string" && publicTiers.has(value);
}

/** Parse runtime-owned Auto metadata into Scope's public Fusion catalog. */
export function parseFusionRoutingCatalog(
  result: ModelsListResult,
  discoveredAt = new Date(),
): ModelRoutingCatalog {
  const rawTiers = Array.isArray(result.auto?.tiers)
    ? (result.auto.tiers as AutoTierDescriptor[])
    : [];
  const tiers: FusionRoutingTier[] = [];
  let defaultTier: FusionTier | undefined;
  for (const descriptor of rawTiers) {
    // The runtime also represents Standard with an "auto" execution descriptor.
    if (
      (descriptor.type !== "fusion" && descriptor.type !== "auto") ||
      typeof descriptor.id !== "string" ||
      descriptor.id === "fast" ||
      !isFusionTier(descriptor.fusionTier) ||
      descriptor.status?.enabled !== true ||
      descriptor.status?.pickerVisible === false
    ) {
      continue;
    }
    if (descriptor.id === result.auto?.defaultTier) defaultTier = descriptor.fusionTier;
    if (tiers.some(entry => entry.tier === descriptor.fusionTier)) continue;
    tiers.push({
      tier: descriptor.fusionTier,
      enabled: true,
      pickerVisible: true,
      ...(typeof descriptor.status?.reason === "string"
        ? { reason: descriptor.status.reason }
        : {}),
      ...(typeof descriptor.status?.message === "string"
        ? { message: descriptor.status.message }
        : {}),
    });
  }

  if (tiers.length === 0) {
    return {
      engine: "fusion",
      status: "unavailable",
      tiers: [],
      discoveredAt,
      error:
        "Copilot model discovery advertised no enabled, picker-visible Fusion tiers",
    };
  }

  return {
    engine: "fusion",
    status: "available",
    tiers,
    discoveredAt,
    ...(defaultTier ? { defaultTier } : {}),
  };
}

function defaultClientFactory(
  token: string,
  sessionDirectory: string,
): FusionCatalogClient {
  return new CopilotClient({
    gitHubToken: token,
    useLoggedInUser: false,
    mode: "empty",
    baseDirectory: sessionDirectory,
    workingDirectory: sessionDirectory,
    logLevel: "error",
    env: {
      HOME: sessionDirectory,
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
    },
  }) as FusionCatalogClient;
}

/**
 * Discover account-specific Fusion tiers through the Copilot runtime catalog.
 *
 * Discovery failures are returned as catalog state so API clients can surface
 * the outage instead of silently falling back to hardcoded tiers.
 */
export async function scanFusionRoutingCatalog(
  token: string,
  createClient: FusionCatalogClientFactory = defaultClientFactory,
): Promise<ModelRoutingCatalog> {
  const discoveredAt = new Date();
  const sessionDirectory = await mkdtemp(
    join(tmpdir(), "scope-fusion-catalog-"),
  );
  let client: FusionCatalogClient | undefined;

  try {
    client = createClient(token, sessionDirectory);
    await client.start();
    const result = await client.rpc.models.list({});
    return parseFusionRoutingCatalog(result as ModelsListResult, discoveredAt);
  } catch (error) {
    return {
      engine: "fusion",
      status: "unavailable",
      tiers: [],
      discoveredAt,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await client?.forceStop().catch(() => undefined);
    await rm(sessionDirectory, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}
