// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { fileURLToPath } from "node:url";
import { CopilotClient, RuntimeConnection } from "@github/copilot-sdk";
import { withCopilotRuntime } from "shared/copilot-runtime";
import { expect, it, vi } from "vitest";

/** ESRCH is the only result that proves this PID is gone. */
function hasExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return true;
    throw error;
  }
}

it.skipIf(process.platform === "win32")("waits for OS exit of a CLI which survives SIGTERM", async () => {
  const client = new CopilotClient({
    connection: RuntimeConnection.forStdio({
      path: fileURLToPath(new URL("./fixtures/stubborn-runtime.js", import.meta.url)),
      env: {},
    }),
    useLoggedInUser: false,
  });
  let ownedPid: number | undefined;
  try {
    const stoppedPid = await withCopilotRuntime(client, async () => {
      await client.start();
      const pid = Number((await client.ping("pid")).message);
      if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) throw new Error("Invalid fixture PID");
      ownedPid = pid;

      process.kill(pid, "SIGTERM");
      // The fixture only replies once its signal handler ran and it is still serving.
      expect((await client.ping("await-sigterm")).message).toBe(String(pid));
      return pid;
    });

    // No polling here: the SDK must have reaped its own child *before* returning.
    expect(hasExited(stoppedPid)).toBe(true);
  } finally {
    const pid = ownedPid;
    if (pid !== undefined && !hasExited(pid)) {
      process.kill(pid, "SIGKILL");
      await vi.waitFor(() => expect(hasExited(pid)).toBe(true), { timeout: 5000 });
    }
  }
}, 40_000);
