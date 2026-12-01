// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { access, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import type { CopilotClientOptions } from "@github/copilot-sdk";
import { PortalCopilotClientPool } from "./copilot-client-pool.js";

const fixture = vi.hoisted(() => ({
  workspace: "",
  beforeRemove: vi.fn(),
  beforeForceStop: vi.fn<() => Promise<void>>(),
}));

vi.mock("@github/copilot-sdk", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@github/copilot-sdk")>();
  return {
    ...sdk,
    CopilotClient: class extends sdk.CopilotClient {
      constructor(options: CopilotClientOptions) {
        const path = fileURLToPath(new URL("../test/fixtures/portal-copilot-runtime.cjs", import.meta.url));
        fixture.workspace = options.workingDirectory!;
        super({
          ...options,
          connection: sdk.RuntimeConnection.forStdio({ path: process.execPath, args: [path] }),
        });
      }
      override async forceStop() {
        await fixture.beforeForceStop();
        await super.forceStop();
      }
    },
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    rm: (...args: Parameters<typeof fs.rm>) => {
      fixture.beforeRemove(args[0]);
      return fs.rm(...args);
    },
  };
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it.each(["drain", "unhealthy"] as const)("confirms child exit before removing files on %s retirement", async (cause) => {
  vi.stubEnv("PORTAL_COPILOT_POOL_SIZE", "1");
  vi.stubEnv("PORTAL_COPILOT_SHUTDOWN_TIMEOUT_MS", "250");
  const pool = new PortalCopilotClientPool({ acquireToken: async () => "unused-fixture-token" });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    // Warm up the actual SDK transport without creating an inference session.
    await expect(pool.complete({ model: "unavailable", systemPrompt: "", userPrompt: "" }))
      .rejects.toThrow("Unsupported Copilot model");
    const root = dirname(fixture.workspace);
    const pid = Number(await readFile(join(fixture.workspace, "pid"), "utf8"));
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    fixture.beforeRemove.mockImplementation((path) => {
      if (path === root) {
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      }
    });

    if (cause === "drain") {
      const shutdown = pool.shutdown();
      expect(pool.shutdown()).toBe(shutdown);
      await shutdown;
    } else {
      // Delay the real SDK call. The bounded waiter fails, but the live child
      // and its workspace remain quarantined, including during a new acquire.
      fixture.beforeForceStop.mockReturnValueOnce(gate);
      const request = { model: "local-fixture", systemPrompt: "", userPrompt: "" };
      await expect(pool.complete(request)).rejects.toThrow("runtime cleanup did not finish");
      await expect(pool.complete(request)).rejects.toThrow("capacity quarantined");
      expect(process.kill(pid, 0)).toBe(true);
      expect(pool.stats()).toMatchObject({ resources: 1, resourcesCreated: 1 });
      expect(fixture.beforeRemove).not.toHaveBeenCalledWith(root);
      await access(root);
      release();
    }

    await vi.waitFor(() => expect(pool.stats().resources).toBe(0));
    expect(fixture.beforeForceStop).toHaveBeenCalledOnce();
    expect(fixture.beforeRemove).toHaveBeenCalledWith(root);
    await expect(access(root)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    release();
    await Promise.allSettled([pool.shutdown()]);
  }
});
