// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import type { AgentVersion } from "./types/types.js";

extendZodWithOpenApi(z);

/** Public Copilot Fusion tiers accepted by Scope. */
export const FUSION_TIERS = ["standard", "high", "max"] as const;

/** Public Copilot Fusion tier name. */
export type FusionTier = (typeof FUSION_TIERS)[number];

/** Immutable requested model-routing intent stored on profiles and requests. */
export interface ModelRouting {
  engine: "fusion";
  tier: FusionTier;
}

/** One discovered Fusion tier in provider presentation order. */
export interface FusionRoutingTier {
  tier: FusionTier;
  enabled: boolean;
  pickerVisible: boolean;
  reason?: string;
  message?: string;
}

/** Latest worker-identity routing discovery persisted on an agent. */
export interface ModelRoutingCatalog {
  engine: "fusion";
  status: "available" | "unavailable";
  tiers: FusionRoutingTier[];
  discoveredAt: Date;
  defaultTier?: FusionTier;
  error?: string;
}

/** First Copilot CLI version verified to support Fusion routing end to end. */
export const MINIMUM_FUSION_COPILOT_CLI_VERSION = "1.0.124";

export const FusionTierSchema = z.enum(FUSION_TIERS).openapi("FusionTier");

export const ModelRoutingSchema = z
  .object({
    engine: z.literal("fusion"),
    tier: FusionTierSchema,
  })
  .strict()
  .openapi("ModelRouting");

export const FusionRoutingTierSchema = z
  .object({
    tier: FusionTierSchema,
    enabled: z.boolean(),
    pickerVisible: z.boolean(),
    reason: z.string().optional(),
    message: z.string().optional(),
  })
  .strict()
  .openapi("FusionRoutingTier");

export const ModelRoutingCatalogSchema = z
  .object({
    engine: z.literal("fusion"),
    status: z.enum(["available", "unavailable"]),
    tiers: z.array(FusionRoutingTierSchema),
    discoveredAt: z.coerce.date(),
    defaultTier: FusionTierSchema.optional(),
    error: z.string().optional(),
  })
  .strict()
  .openapi("ModelRoutingCatalog");

/** Human-readable requested routing label used by CLI and Portal. */
export function formatModelRouting(modelRouting: ModelRouting): string {
  const tier = modelRouting.tier[0].toUpperCase() + modelRouting.tier.slice(1);
  return `Fusion · ${tier}`;
}

function compareNumericVersions(left: string, right: string): number {
  const leftParts = left.split(/[.-]/).map((part) => Number.parseInt(part, 10));
  const rightParts = right.split(/[.-]/).map((part) => Number.parseInt(part, 10));
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * Whether the selected worker identity is verified for Fusion routing.
 *
 * The worker ID prevents similarly versioned non-Copilot agents from opting in,
 * while the registered component version pins the exact runtime capability.
 */
export function supportsFusionRouting(
  workerType: string,
  version: AgentVersion,
): boolean {
  const cliVersion = version.components.COPILOT_CLI_VERSION;
  return (
    workerType === "coder-acp-copilot" &&
    typeof cliVersion === "string" &&
    compareNumericVersions(cliVersion, MINIMUM_FUSION_COPILOT_CLI_VERSION) >= 0
  );
}

/** Enabled, picker-visible public Fusion tiers in provider order. */
export function selectableFusionTiers(
  catalog: ModelRoutingCatalog | undefined,
): FusionTier[] {
  if (catalog?.status !== "available") return [];
  return catalog.tiers
    .filter((entry) => entry.enabled && entry.pickerVisible)
    .map((entry) => entry.tier);
}
