// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, describe, expect, it, vi } from "vitest";
import { TokenManagerClient } from "shared";
import * as gateway from "./capi-gateway.js";
import * as sdk from "./fusion-routing.js";
import { discoverCopilotCatalogs } from "./index.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const ordinary = { data: [{ id: "ordinary-model" }] };
const standard = {
  id: "balance", type: "auto", display_name: "Standard", description: "",
  status: { enabled: true },
};
const high = { ...standard, id: "hydrafusion", type: "fusion", display_name: "High" };
const max = { ...high, id: "hydrafusion-max", display_name: "Max" };

/** Drive the actual scanner branch, substituting only the live signed transport. */
async function signedScan(metadata: Response | Error) {
  vi.stubEnv("GATEWAY_CAPI_HMAC_ENABLED", "true");
  const acquire = vi.spyOn(TokenManagerClient.prototype, "acquireToken");
  const oauthCatalog = vi.spyOn(sdk, "scanFusionRoutingCatalog");
  const direct = vi.fn(() => { throw new Error("unexpected direct request"); });
  vi.stubGlobal("fetch", direct);
  const signedFetch = vi.fn()
    .mockResolvedValueOnce(Response.json(ordinary));
  if (metadata instanceof Error) signedFetch.mockRejectedValueOnce(metadata);
  else signedFetch.mockResolvedValueOnce(metadata);
  const session = vi.spyOn(gateway, "withCapiGatewayFetch").mockImplementation(fn => fn(signedFetch));

  const result = await discoverCopilotCatalogs();
  expect(result.models.map(model => model.id)).toEqual(["ordinary-model"]);
  expect(session).toHaveBeenCalledOnce();
  expect(signedFetch.mock.calls.map(([url]) => url)).toEqual([
    "https://api.githubcopilot.com/models", "https://api.githubcopilot.com/meta",
  ]);
  expect(signedFetch.mock.calls[1][1].headers).toHaveProperty("X-GitHub-Api-Version", "2026-09-21");
  expect(signedFetch.mock.calls[1][1].headers).not.toHaveProperty("Authorization");
  expect(acquire).not.toHaveBeenCalled();
  expect(oauthCatalog).not.toHaveBeenCalled();
  expect(direct).not.toHaveBeenCalled();
  return result.modelRoutingCatalog;
}

describe("Copilot catalog discovery identity", () => {
  it("uses the same signed session for both catalogs and filters legacy bindings by eligibility", async () => {
    const catalog = await signedScan(Response.json({ models: ordinary, auto: {
      default_tier: standard.id,
      tiers: [standard, { ...max, status: { enabled: true, tier_picker_enabled: false } }, high],
    } }));
    expect(catalog.status).toBe("available");
    expect(catalog.tiers.map(row => row.tier)).toEqual(["standard", "high"]);
    expect(catalog.defaultTier).toBe("standard");
  });

  it("uses advertised levels without filling gaps or offering unsupported execution", async () => {
    const catalog = await signedScan(Response.json({ models: ordinary, auto: {
      default_tier: standard.id,
      tiers: [standard, { ...high, tier_level: "max" }, { ...max, tier_level: "high", status: { enabled: false } },
        { ...high, id: "unknown-executor", tier_level: "high" }],
    } }));
    expect(catalog.tiers.map(row => row.tier)).toEqual(["max"]);
    expect(catalog.defaultTier).toBeUndefined();
  });

  it("honors the visibility alias and never infers a default from another descriptor of the same level", async () => {
    const catalog = await signedScan(Response.json({ models: ordinary, auto: {
      defaultTier: standard.id,
      tiers: [
        { ...standard, tierLevel: "standard", status: { enabled: true, pickerVisible: false } },
        { ...standard, id: "another-auto", tierLevel: "standard" },
      ],
    } }));
    expect(catalog.tiers.map(row => row.tier)).toEqual(["standard"]);
    expect(catalog.defaultTier).toBeUndefined();
  });

  it.each([
    ["no Auto section", () => Response.json({ models: ordinary }), /no Auto\/Fusion metadata/],
    ["no eligible tiers", () => Response.json({ models: ordinary, auto: {
      default_tier: standard.id, tiers: [{ ...standard, status: { enabled: true, tier_picker_enabled: false } }],
    } }), /no enabled, picker-visible/],
    ["malformed visibility", () => Response.json({ models: ordinary, auto: {
      default_tier: standard.id, tiers: [{ ...standard, status: { enabled: true, tier_picker_enabled: "false" } }],
    } }), /Invalid Copilot Fusion metadata/],
    ["unusable default", () => Response.json({ models: ordinary, auto: {
      default_tier: "unknown", tiers: [standard, high],
    } }), /Invalid Copilot Fusion metadata/],
    ["malformed JSON", () => new Response("{"), /metadata JSON/],
    ["gateway auth rejection", () => new gateway.CapiGatewayAuthError(401), /CAPI HMAC request \(HTTP 401\)/],
    ["service error", () => new Response("private upstream error detail", { status: 503 }), /HTTP 503/],
    ["transport error", () => new Error("private proxy detail"), /Could not reach/],
  ] as const)("retains ordinary models, fails closed and reports %s distinctly", async (_label, response, reason) => {
    const catalog = await signedScan(response());
    expect(catalog).toMatchObject({ status: "unavailable", tiers: [] });
    expect(catalog.error).toMatch(reason);
    expect(catalog.error).not.toContain("private");
  });

  it("uses the same managed OAuth token for REST and SDK when HMAC is off", async () => {
    vi.stubEnv("GATEWAY_CAPI_HMAC_ENABLED", "false");
    const session = vi.spyOn(gateway, "withCapiGatewayFetch");
    const acquire = vi.spyOn(TokenManagerClient.prototype, "acquireToken").mockResolvedValue("unit-test-token");
    const direct = vi.fn().mockResolvedValue(Response.json(ordinary));
    vi.stubGlobal("fetch", direct);
    const oauthCatalog = vi.spyOn(sdk, "scanFusionRoutingCatalog").mockResolvedValue({
      engine: "fusion", status: "unavailable", discoveredAt: new Date(), tiers: [],
    });

    await discoverCopilotCatalogs();
    expect(acquire).toHaveBeenCalledExactlyOnceWith("copilot-models");
    expect(direct.mock.calls[0][1].headers.Authorization).toBe("Bearer unit-test-token");
    expect(oauthCatalog).toHaveBeenCalledExactlyOnceWith("unit-test-token");
    expect(session).not.toHaveBeenCalled();
  });
});
