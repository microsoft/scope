// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { access, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import type { CopilotClientOptions } from "@github/copilot-sdk";
import { PortalCopilotClientPool } from "./copilot-client-pool.js";

const fixture = vi.hoisted(() => ({ workspace: "", beforeRemove: vi.fn() }));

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

afterEach(() => vi.unstubAllEnvs());

// Windows does not deliver catchable SIGTERM to a Node child.
it.skipIf(process.platform === "win32")("keeps tracking a delayed graceful exit after the drain deadline", async () => {
  vi.stubEnv("PORTAL_COPILOT_SHUTDOWN_TIMEOUT_MS", "100");
  const pool = new PortalCopilotClientPool({ acquireToken: async () => "unused-fixture-token" });
  try {
    // Warm up the actual SDK transport without creating an inference session.
    await expect(pool.complete({ model: "unavailable", systemPrompt: "", userPrompt: "" }))
      .rejects.toThrow("Unsupported Copilot model");
    const root = dirname(fixture.workspace);
    const pid = Number(await readFile(join(fixture.workspace, "pid"), "utf8"));
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    fixture.beforeRemove.mockImplementation((path) => {
      expect(path).toBe(root);
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    });

    // A second drain joins the first one; neither a timeout nor SIGTERM is
    // evidence of exit. Probe only the PID published inside this unique root.
    const shutdown = pool.shutdown();
    expect(pool.shutdown()).toBe(shutdown);
    await expect(shutdown).rejects.toThrow("runtime cleanup did not finish");
    await vi.waitFor(() => access(join(fixture.workspace, "term-received")));
    expect(process.kill(pid, 0)).toBe(true);
    expect(pool.stats().resources).toBe(1);
    expect(fixture.beforeRemove).not.toHaveBeenCalled();

    await writeFile(join(fixture.workspace, "allow-exit"), "");
    await vi.waitFor(() => expect(pool.stats().resources).toBe(0));
    expect(fixture.beforeRemove).toHaveBeenCalledOnce();
    await expect(access(root)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    // Also release the fixture if an assertion fails before its normal exit.
    if (fixture.workspace) {
      await writeFile(join(fixture.workspace, "allow-exit"), "").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    await Promise.allSettled([pool.shutdown()]);
  }
});
