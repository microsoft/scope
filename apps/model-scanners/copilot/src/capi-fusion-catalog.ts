// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { FusionTier, ModelRoutingCatalog } from "shared";
import { CapiGatewayAuthError } from "./capi-gateway.js";
import { isFusionTier, parseFusionRoutingCatalog } from "./fusion-routing.js";
import type { FetchFn } from "./scan.js";

/** CAPI's versioned metadata endpoint, used by Copilot SDK 1.0.34 for models.list. */
const META_URL = "https://api.githubcopilot.com/meta";
const META_API_VERSION = "2026-09-21";
const INVALID_FIELD = Symbol("duplicate metadata field");

/** Validated projection of the service descriptor; level can be absent on older catalogs. */
interface WireTier {
  id: string;
  type: string;
  level?: FusionTier;
  status: {
    enabled: boolean;
    pickerVisible?: boolean;
    reason?: string;
    message?: string;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Ambiguous wire aliases are invalid, especially for picker visibility. */
function wireField(record: Record<string, unknown>, key: string, alias: string): unknown {
  if (key in record && alias in record) return INVALID_FIELD;
  return key in record ? record[key] : record[alias];
}

/** Do not interpret malformed entitlement/visibility data as permission. */
function readWireTier(value: unknown): WireTier | undefined {
  if (!isRecord(value) || !isRecord(value.status)) return;
  const { id, type, description, status } = value;
  const name = wireField(value, "display_name", "displayName");
  const level = wireField(value, "tier_level", "tierLevel");
  const visible = wireField(status, "tier_picker_enabled", "pickerVisible");
  if (
    typeof id !== "string" || !id || /[\s\p{Cc}]/u.test(id) ||
    typeof type !== "string" || !type.trim() ||
    typeof name !== "string" || !name.trim() ||
    typeof description !== "string" ||
    (level != null && typeof level !== "string")
  ) return;
  if (
    typeof status.enabled !== "boolean" ||
    (visible != null && typeof visible !== "boolean") ||
    (status.reason != null && typeof status.reason !== "string") ||
    (status.message != null && typeof status.message !== "string")
  ) return;

  return {
    id,
    type,
    level: isFusionTier(level) ? level : undefined,
    status: {
      enabled: status.enabled,
      pickerVisible: visible ?? undefined,
      reason: status.reason ?? undefined,
      message: status.message ?? undefined,
    },
  };
}

/** Resolve only advertised descriptors the pinned runtime knows how to execute. */
function publicTier(row: WireTier, hasPublicLevels: boolean): FusionTier | undefined {
  const legacyFusion = row.type === "fusion" &&
    (row.id === "hydrafusion" || row.id === "hydrafusion-max");
  if (row.type !== "auto" && !legacyFusion) return undefined;
  if (hasPublicLevels) return row.level;

  // With no recognized public levels, the runtime translates these IDs.
  // This is not a default entitlement: enabled and picker visibility are still required.
  if (legacyFusion) return row.id === "hydrafusion" ? "high" : "max";
  return row.id === "balance" ? "standard" : undefined;
}

function unavailable(error: string): ModelRoutingCatalog {
  return { engine: "fusion", status: "unavailable", tiers: [], discoveredAt: new Date(), error };
}

/** Convert signed wire metadata to the same selectable tier shape as the SDK. */
export function parseCapiFusionCatalog(body: unknown): ModelRoutingCatalog {
  const invalid = "Invalid Copilot Fusion metadata returned by CAPI /meta";
  if (!isRecord(body) || !isRecord(body.models) || !Array.isArray(body.models.data)) return unavailable(invalid);
  if (body.auto == null) return unavailable("CAPI /meta returned no Auto/Fusion metadata for the integration");

  const auto = body.auto;
  if (!isRecord(auto) || !Array.isArray(auto.tiers)) return unavailable(invalid);
  const defaultId = wireField(auto, "default_tier", "defaultTier");
  const rows: WireTier[] = [];
  for (const raw of auto.tiers) {
    const row = readWireTier(raw);
    if (!row) return unavailable(invalid);
    rows.push(row);
  }
  if (rows.length === 0) return parseFusionRoutingCatalog({});
  // Like the runtime, reject ambiguous IDs or an unusable Auto default as a unit.
  const validDefault = rows.some(row =>
    row.id === defaultId && row.type === "auto" && row.id !== "fast" && row.status.enabled);
  if (!validDefault || new Set(rows.map(row => row.id)).size !== rows.length) return unavailable(invalid);

  const hasPublicLevels = rows.some(row => row.level !== undefined);
  return parseFusionRoutingCatalog({
    auto: {
      defaultTier: defaultId,
      tiers: rows.map(row => ({ ...row, fusionTier: publicTier(row, hasPublicLevels) })),
    },
  });
}

/** Read in the signed session; the next scheduled scan retries a transient unavailability. */
export async function scanCapiFusionCatalog(fetchFn: FetchFn): Promise<ModelRoutingCatalog> {
  let response: Response;
  try {
    response = await fetchFn(META_URL, {
      headers: { Accept: "application/json", "X-GitHub-Api-Version": META_API_VERSION },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return unavailable(`Copilot Fusion metadata request returned HTTP ${response.status}`);
    }
  } catch (error) {
    // Transport errors can contain private proxy/session details; publish only a safe diagnostic.
    return unavailable(error instanceof CapiGatewayAuthError ? error.message :
      "Could not reach Copilot Fusion metadata through the CAPI gateway");
  }
  try {
    const body: unknown = await response.json();
    return parseCapiFusionCatalog(body);
  } catch {
    return unavailable("Could not read Copilot Fusion metadata JSON from CAPI /meta");
  }
}
