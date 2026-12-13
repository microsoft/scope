// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { CopilotClient, RuntimeConnection } from "@github/copilot-sdk";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { scanCapiFusionCatalog } from "./capi-fusion-catalog.js";
import { parseFusionRoutingCatalog } from "./fusion-routing.js";

// Point at the platform binary packaged with the scanner's pinned SDK. No live credentials needed.
const runtimePath = process.env.SCOPE_TEST_COPILOT_RUNTIME;

it.skipIf(!runtimePath)("agrees with the packaged SDK on the same CAPI metadata", async () => {
  const home = await mkdtemp(join(tmpdir(), "scope-fusion-contract-"));
  const tiers = [
    { id: "balance", type: "auto", tier_level: "standard", status: { enabled: true } },
    { id: "hydrafusion", type: "fusion", tier_level: "max", status: { enabled: true } },
    { id: "hydrafusion-max", type: "fusion", tier_level: "high", status: { enabled: true, tier_picker_enabled: false } },
  ].map(row => ({ ...row, description: "", display_name: row.id }));
  const versions: Array<string | string[] | undefined> = [];

  // Both clients use this local service. Refuse all tunnels out of the fixture.
  const server = createServer((req, res) => {
    const endpoints = { api: base, proxy: base, telemetry: base };
    const path = new URL(req.url ?? "/", base).pathname;
    res.setHeader("Content-Type", "application/json");
    if (path === "/copilot_internal/user") {
      res.end(JSON.stringify({ login: "fixture", id: 1, copilot_plan: "enterprise", endpoints,
        access_type_sku: "copilot_for_business_seat", chat_enabled: true, cli_enabled: true }));
    } else if (path === "/meta") {
      versions.push(req.headers["x-github-api-version"]);
      res.end(JSON.stringify({ models: { data: [] }, auto: { default_tier: "balance", tiers } }));
    } else {
      res.writeHead(404).end();
    }
  });
  server.on("connect", (_req, socket) => socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture server address");
  const base = `http://127.0.0.1:${address.port}`;
  const sdk = new CopilotClient({
    connection: RuntimeConnection.forStdio({ path: runtimePath }),
    mode: "empty", useLoggedInUser: false, gitHubToken: "fixture-only",
    baseDirectory: home, workingDirectory: home,
    env: {
      HOME: home, PATH: process.env.PATH, TMPDIR: home,
      HTTP_PROXY: base, HTTPS_PROXY: base, NO_PROXY: "127.0.0.1,localhost",
      COPILOT_DEBUG_GITHUB_API_URL: base, COPILOT_API_URL: base,
    },
  });
  try {
    await sdk.start();
    const reference = parseFusionRoutingCatalog(await sdk.rpc.models.list({}));
    const actual = await scanCapiFusionCatalog((input, init) => fetch(base + new URL(input).pathname, init));

    // Verify the runtime really fetched this contract version and admitted the remapped level.
    expect(versions).toEqual(["2026-09-21", "2026-09-21"]);
    expect(reference.tiers.map(row => row.tier)).toEqual(["standard", "max"]);
    expect(actual).toEqual({ ...reference, discoveredAt: actual.discoveredAt });
  } finally {
    try {
      await sdk.forceStop();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done, fail) => server.close(err => err ? fail(err) : done()));
      await rm(home, { recursive: true, force: true });
    }
  }
});
