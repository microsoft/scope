// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServerConfig, ResourceConfig } from "shared";
import { ClaudeCodeProcessor } from "./index.js";
import { runACPSession } from "./acp-client.js";

const mocks = vi.hoisted(() => ({
  workspace: "",
  cleanup: vi.fn(),
  purge: vi.fn(async () => 0),
  register: vi.fn(async (_config: McpServerConfig) => {}),
  deregister: vi.fn(async (_slug: string) => {}),
  gatewayEnabled: true,
  acquireToken: vi.fn(async () => ({ value: "real-agent-token", keyType: "anthropic-oauth" })),
}));

vi.mock("shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("shared")>();
  return {
    ...actual,
    createFreshWorkspace: () => mocks.workspace,
    cleanupWorkspaces: mocks.cleanup,
    isProxyEnabled: () => false,
    TokenManagerClient: class {
      acquireTokenFull = mocks.acquireToken;
    },
    KubedockClient: class {
      static isEnabled = () => true;
      purgeContainers = mocks.purge;
    },
    McpGatewayClient: class {
      static isEnabled = () => mocks.gatewayEnabled;
      mcpEndpoint = "http://gateway/mcp";
      purgeAll = vi.fn(async () => {});
      registerServer = mocks.register;
      deregisterServer = mocks.deregister;
    },
  };
});

vi.mock("telemetry", () => ({
  initTelemetry: vi.fn(),
  trackMetric: vi.fn(),
  trackTrace: vi.fn(),
  trackEvent: vi.fn(),
}));

vi.mock("./acp-client.js", () => ({ runACPSession: vi.fn() }));

const log = vi.fn(async () => {});
const httpMcp: McpServerConfig = {
  type: "http",
  slug: "simulator",
  name: "Simulator",
  url: "${PUBLIC_URL}/mcp",
  headers: [{ name: "Authorization", value: "Bearer ${SIM_TOKEN}" }],
};

/** Real shell phases exercise the same runner the worker uses in production. */
function resource(slug: string, setup?: string): ResourceConfig {
  return {
    resourceId: `${slug}-id`,
    revisionId: `${slug}-revision`,
    ref: `${slug}@r3`,
    slug,
    name: slug,
    exports: [],
    params: { LABEL: slug },
    setup: {
      sh: setup ?? `printf '%s\\n' "$LABEL-setup" >> lifecycle`,
    },
    teardown: {
      sh: `test -f "$SCOPE_CONCEALED_ENV"\nprintf '%s\\n' "$LABEL-teardown" >> lifecycle`,
    },
  };
}

function simulator(): ResourceConfig {
  return {
    ...resource("simulator", `
printf '%s\\n' simulator-setup >> lifecycle
printf '%s' "$SCOPE_CONCEALED_ENV" > concealed-path
mkdir -p bin
printf '#!/bin/sh\\nprintf resource-tool-ok' > bin/resource-tool
chmod +x bin/resource-tool
printf 'PUBLIC_URL=http://simulator\\nPATH=%s/bin:%s\\nANTHROPIC_API_KEY=wrong\\nCLAUDE_CODE_OAUTH_TOKEN=wrong\\n' "$PWD" "$PATH" >> "$SCOPE_SETUP_ENV"
printf 'SIM_TOKEN=concealed-token\\n' >> "$SCOPE_CONCEALED_ENV"
`),
    exports: ["PUBLIC_URL", "PATH"],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.workspace = mkdtempSync(join(tmpdir(), "scope-claude-resources-"));
  mocks.gatewayEnabled = true;
  mocks.purge.mockResolvedValue(0);
  mocks.register.mockResolvedValue(undefined);
  vi.mocked(runACPSession).mockResolvedValue({ response: "done", stopReason: "end_turn" });
});

afterEach(() => {
  rmSync(mocks.workspace, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("Claude resource lifecycle", () => {
  it("provisions before MCP, propagates exports and PATH, and tears down in reverse order", async () => {
    const processor = new ClaudeCodeProcessor();
    vi.stubEnv("DOCKER_HOST", "unix:///worker-owned.sock");
    const cli = resource("cli", `
grep -q '^SIM_TOKEN=concealed-token$' "$SCOPE_CONCEALED_ENV"
test "$DOCKER_HOST" = unix:///worker-owned.sock
printf '%s\\n' cli-setup >> lifecycle
`);
    cli.params = { ...cli.params, DOCKER_HOST: "unix:///parameter.sock" };
    mocks.purge.mockImplementation(async () => {
      const lifecycle = join(mocks.workspace, "lifecycle");
      if (mocks.purge.mock.calls.length === 1) {
        expect(existsSync(lifecycle)).toBe(false);
      } else {
        expect(readFileSync(lifecycle, "utf8")).toContain("cli-teardown\nsimulator-teardown\n");
      }
      return 0;
    });
    const stdioMcp: McpServerConfig = {
      type: "stdio",
      slug: "cli",
      name: "CLI",
      command: "server",
      args: ["--endpoint", "${PUBLIC_URL}"],
      env: { PATH: "${PATH}", TOKEN: "${SIM_TOKEN}" },
    };
    mocks.register.mockImplementation(async () => {
      expect(readFileSync(join(mocks.workspace, "lifecycle"), "utf8"))
        .toBe("simulator-setup\ncli-setup\n");
    });

    await processor.setup(log, {
      resourceConfigs: [simulator(), cli],
      mcpServerConfigs: [httpMcp, stdioMcp],
    });
    const storePath = readFileSync(join(mocks.workspace, "concealed-path"), "utf8");

    // Both MCP transports receive substituted public and concealed values.
    expect(mocks.register).toHaveBeenNthCalledWith(1, {
      ...httpMcp,
      url: "http://simulator/mcp",
      headers: [{ name: "Authorization", value: "Bearer concealed-token" }],
    });
    expect(mocks.register).toHaveBeenNthCalledWith(2, expect.objectContaining({
      args: ["--endpoint", "http://simulator"],
      env: { PATH: expect.stringContaining(`${mocks.workspace}/bin:`), TOKEN: "concealed-token" },
    }));

    vi.mocked(runACPSession).mockImplementationOnce(async (_message, options) => {
      expect(existsSync(storePath)).toBe(true);
      expect(options.env).toMatchObject({
        PUBLIC_URL: "http://simulator",
        CLAUDE_CODE_OAUTH_TOKEN: "real-agent-token",
        ANTHROPIC_API_KEY: "",
        HTTP_PROXY: "",
      });
      expect(options.env).not.toHaveProperty("SIM_TOKEN");
      expect(execFileSync("resource-tool", { env: options.env, encoding: "utf8" }))
        .toBe("resource-tool-ok");
      return { response: "done", stopReason: "end_turn" };
    });
    try {
      await processor.processMessage("Use the configured tools", log);
    } finally {
      await processor.teardown(log);
    }

    expect(readFileSync(join(mocks.workspace, "lifecycle"), "utf8"))
      .toBe("simulator-setup\ncli-setup\ncli-teardown\nsimulator-teardown\n");
    expect(existsSync(storePath)).toBe(false);
    expect(mocks.purge).toHaveBeenCalledTimes(2);
    expect(mocks.deregister).toHaveBeenCalledTimes(2);
    expect(mocks.cleanup).toHaveBeenCalledOnce();
    expect(processor.getRunObservations()).toMatchObject({
      mcpRegistered: true,
      resources: [
        { revisionId: "simulator-revision", setupSucceeded: true, teardownRan: true },
        { revisionId: "cli-revision", setupSucceeded: true, teardownRan: true },
      ],
    });

    // A repeated cleanup cannot execute a teardown twice.
    await processor.teardown(log);
    expect(readFileSync(join(mocks.workspace, "lifecycle"), "utf8").match(/teardown/g))
      .toHaveLength(2);
  });

  it("unwinds successful and partially failed setups without attempting later resources", async () => {
    const processor = new ClaudeCodeProcessor();
    const failing = resource("failing", "printf 'failing-setup\\n' >> lifecycle\nexit 7");
    await expect(processor.setup(log, {
      resourceConfigs: [simulator(), failing, resource("unreached")],
      mcpServerConfigs: [httpMcp],
    })).rejects.toThrow(/failing.*setup failed.*exit 7/);

    const storePath = readFileSync(join(mocks.workspace, "concealed-path"), "utf8");
    expect(readFileSync(join(mocks.workspace, "lifecycle"), "utf8"))
      .toBe("simulator-setup\nfailing-setup\nfailing-teardown\nsimulator-teardown\n");
    expect(existsSync(storePath)).toBe(false);
    expect(mocks.register).not.toHaveBeenCalled();
    expect(runACPSession).not.toHaveBeenCalled();
    expect(processor.getRunObservations()).toMatchObject({
      mcpRegistered: false,
      resources: [
        { setupSucceeded: true, teardownRan: true },
        { setupSucceeded: false, teardownRan: true, error: expect.stringContaining("exit 7") },
      ],
    });
    await processor.teardown(log);
    expect(mocks.cleanup).toHaveBeenCalled();
  });

  it("reports an invalid later setup without mislabeling the successful resource", async () => {
    const processor = new ClaudeCodeProcessor();
    const invalid = { ...resource("invalid"), setup: {} };
    await expect(processor.setup(log, {
      resourceConfigs: [simulator(), invalid],
    })).rejects.toThrow(/invalid.*no 'sh' body/);
    expect(processor.getRunObservations().resources).toMatchObject([
      { setupSucceeded: true, teardownRan: true },
      { setupSucceeded: false, error: expect.stringContaining("no 'sh' body") },
    ]);
    await processor.teardown(log);
  });

  it.each(["MCP registration", "agent execution"])("cleans resources after failed %s", async (phase) => {
    const processor = new ClaudeCodeProcessor();
    if (phase === "MCP registration") {
      mocks.register.mockRejectedValueOnce(new Error("MCP unavailable"));
    } else {
      vi.mocked(runACPSession).mockRejectedValueOnce(new Error("agent failed"));
    }

    // The shared queue processor encloses setup and agent turns in this boundary.
    await expect((async () => {
      try {
        await processor.setup(log, { resourceConfigs: [simulator()], mcpServerConfigs: [httpMcp] });
        await processor.processMessage("hello", log);
      } finally {
        await processor.teardown(log);
      }
    })()).rejects.toThrow(phase === "MCP registration" ? "MCP unavailable" : "agent failed");

    expect(readFileSync(join(mocks.workspace, "lifecycle"), "utf8"))
      .toBe("simulator-setup\nsimulator-teardown\n");
    expect(existsSync(readFileSync(join(mocks.workspace, "concealed-path"), "utf8"))).toBe(false);
    expect(mocks.cleanup).toHaveBeenCalled();
  });

  it("reports partial MCP registration accurately when a later server fails", async () => {
    const processor = new ClaudeCodeProcessor();
    mocks.register.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("second server failed"));
    try {
      await expect(processor.setup(log, {
        resourceConfigs: [simulator()],
        mcpServerConfigs: [httpMcp, { ...httpMcp, slug: "second" }],
      })).rejects.toThrow("second server failed");
    } finally {
      await processor.teardown(log);
    }

    expect(processor.getRunObservations()).toMatchObject({
      mcpRegistered: true,
      resources: [{ setupSucceeded: true, teardownRan: true }],
    });
    expect(mocks.deregister).toHaveBeenCalledWith("simulator");
    expect(mocks.deregister).toHaveBeenCalledWith("second");
  });

  it("rejects public/concealed collisions across resources and releases both", async () => {
    const processor = new ClaudeCodeProcessor();
    const collision = resource("collision", `printf 'SIM_TOKEN=public-token\\n' >> "$SCOPE_SETUP_ENV"`);
    await expect(processor.setup(log, {
      resourceConfigs: [simulator(), collision],
    })).rejects.toThrow(/both the public and concealed channels: SIM_TOKEN/);
    await processor.teardown(log);
    expect(readFileSync(join(mocks.workspace, "lifecycle"), "utf8"))
      .toBe("simulator-setup\ncollision-teardown\nsimulator-teardown\n");
  });

  it("preserves resource-free runs and clears exports and observations when reused", async () => {
    const processor = new ClaudeCodeProcessor();
    await processor.setup(log, { resourceConfigs: [simulator()], mcpServerConfigs: [httpMcp] });
    await processor.teardown(log);

    await processor.setup(log);
    await processor.processMessage("hello", log);
    const options = vi.mocked(runACPSession).mock.calls.at(-1)?.[1];
    expect(options?.env).not.toHaveProperty("PUBLIC_URL");
    expect(options?.env).not.toHaveProperty("PATH");
    expect(options?.mcpServers).toEqual([]);
    expect(processor.getRunObservations()).toEqual({ resources: [], mcpRegistered: false });
    await processor.teardown(log);
  });
});
