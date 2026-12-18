// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProxyClient } from "./index.js";
import { DevProxyClient } from "./devproxy-client.js";
import { GatewayClient } from "./gateway-client.js";
import { extractHarMetadata } from "../har/extract-metadata.js";
import * as harParser from "../har/har-parser.js";
import { makeHar } from "../har/test-helpers.js";

vi.mock("../har/extract-metadata.js", () => ({ extractHarMetadata: vi.fn() }));
vi.mock("node:fs/promises", async (original) => ({
  ...await original<typeof import("node:fs/promises")>(),
  writeFile: vi.fn().mockResolvedValue(undefined),
}));

describe("HAR collection metadata failures", () => {
  beforeEach(() => {
    vi.mocked(extractHarMetadata).mockRejectedValue(new Error("metadata unavailable"));
    vi.spyOn(harParser, "parseHarFile").mockResolvedValue(makeHar([]));
    vi.spyOn(DevProxyClient.prototype, "stopRecording").mockResolvedValue(undefined);
    vi.spyOn(DevProxyClient.prototype, "getLatestHarFile").mockResolvedValue("/tmp/example.har");
    vi.spyOn(GatewayClient.prototype, "stopSession").mockResolvedValue(undefined);
    vi.spyOn(GatewayClient.prototype, "downloadHar").mockResolvedValue(makeHar([]));
    vi.spyOn(GatewayClient.prototype, "rotateHar").mockResolvedValue(2);
    vi.spyOn(GatewayClient.prototype, "deleteSession").mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it.each(["devproxy", "gateway"])("contains asynchronous failures in the %s stop adapter", async (backend) => {
    vi.stubEnv("PROXY_BACKEND", backend);
    vi.stubEnv("DEV_PROXY_URL", "http://localhost:18000");
    const log = vi.fn().mockResolvedValue(undefined);
    await expect(createProxyClient().stopAndCollectHar(log)).resolves.toEqual({ harFilePath: null });
    expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("metadata unavailable"));
    if (backend === "gateway") expect(GatewayClient.prototype.deleteSession).toHaveBeenCalledOnce();
  });

  it("contains asynchronous failures while collecting a gateway iteration", async () => {
    vi.stubEnv("PROXY_BACKEND", "gateway");
    const log = vi.fn().mockResolvedValue(undefined);
    await expect(createProxyClient().collectHar(1, log)).resolves.toEqual({ harFilePath: null });
    expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("metadata unavailable"));
  });

  it("contains asynchronous failures in the direct DevProxy client", async () => {
    const log = vi.fn().mockResolvedValue(undefined);
    await expect(new DevProxyClient().stopAndCollectHar(log)).resolves.toEqual({ harFilePath: null });
    expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("metadata unavailable"));
  });
});
