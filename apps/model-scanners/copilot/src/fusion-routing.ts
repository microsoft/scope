// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { CopilotClient } from "@github/copilot-sdk";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FUSION_TIERS,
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
  token: string | null,
  sessionDirectory: string,
) => FusionCatalogClient;

const publicTiers = new Set<string>(FUSION_TIERS);

function isFusionTier(value: unknown): value is FusionTier {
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
  const tiers = rawTiers.flatMap((descriptor) => {
    if (
      descriptor.type !== "fusion" ||
      !isFusionTier(descriptor.fusionTier) ||
      descriptor.status?.enabled !== true ||
      descriptor.status?.pickerVisible === false
    ) {
      return [];
    }
    return [{
      tier: descriptor.fusionTier,
      enabled: true,
      pickerVisible: true,
      ...(typeof descriptor.status?.reason === "string"
        ? { reason: descriptor.status.reason }
        : {}),
      ...(typeof descriptor.status?.message === "string"
        ? { message: descriptor.status.message }
        : {}),
    }];
  });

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

  const defaultDescriptor = rawTiers.find(
    (descriptor) => descriptor.id === result.auto?.defaultTier,
  );
  const defaultTier = defaultDescriptor?.fusionTier;
  return {
    engine: "fusion",
    status: "available",
    tiers,
    discoveredAt,
    ...(isFusionTier(defaultTier) &&
    tiers.some((tier) => tier.tier === defaultTier)
      ? { defaultTier }
      : {}),
  };
}

function defaultClientFactory(
  token: string | null,
  sessionDirectory: string,
): FusionCatalogClient {
  return new CopilotClient({
    ...(token ? { gitHubToken: token } : {}),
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
  token: string | null,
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
