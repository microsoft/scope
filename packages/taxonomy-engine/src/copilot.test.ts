// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { CopilotSession, PermissionHandler, PermissionRequest, SessionEvent } from "@github/copilot-sdk";
import { access, readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdkMocks = vi.hoisted(() => ({
  clientOptions: [] as Array<{
    env?: Record<string, string | undefined>;
    [key: string]: unknown;
  }>,
  start: vi.fn(async (): Promise<void> => {}),
  getAuthStatus: vi.fn(async () => ({ isAuthenticated: true })),
  listModels: vi.fn(async () => [{
    id: "mock-model",
    name: "Mock model",
    capabilities: {},
  }]),
  stop: vi.fn(async (): Promise<Error[]> => []),
  forceStop: vi.fn(async () => {}),
  creating: vi.fn(async (): Promise<void> => {}),
  sendAndWait: vi.fn(async () => ({ data: { content: "ok" } })),
  disconnect: vi.fn(async () => {}),
  sessionOptions: [] as Array<Record<string, unknown>>,
  deleteSession: vi.fn(async () => undefined),
}));

vi.mock("@github/copilot-sdk", () => ({
  CopilotClient: class {
    start = sdkMocks.start;
    getAuthStatus = sdkMocks.getAuthStatus;
    listModels = sdkMocks.listModels;
    stop = sdkMocks.stop;
    forceStop = sdkMocks.forceStop;
    deleteSession = sdkMocks.deleteSession;
    createSession = vi.fn(async (options: Record<string, unknown>) => {
      sdkMocks.sessionOptions.push(options);
      await sdkMocks.creating();
      return {
        sessionId: "auth-test-session",
        on: vi.fn(() => () => { }),
        sendAndWait: sdkMocks.sendAndWait,
        abort: vi.fn(async () => { }),
        disconnect: sdkMocks.disconnect,
      };
    });

    constructor(options: {
      env?: Record<string, string | undefined>;
      [key: string]: unknown;
    }) {
      sdkMocks.clientOptions.push(options);
    }
  },
}));

import {
  closeTransports,
  copilotAI,
  openCopilotTransport,
  resolveCopilotCredential,
  taxonomyPromptExecutor,
} from "./copilot.js";
import { evaluate } from "./engine.js";
import { createHandlerRegistry } from "./handlers.js";
import { parseScopeAtif } from "./scope-atif.js";
import { loadTaxonomy } from "./taxonomy.js";
import { executeSdkCall } from "./sdk-call.js";
import { analysisFixture } from "./report-analysis.test-fixtures.js";
import { ReportAnalysisTools, type AnalysisToolName } from "./report-analysis-tools.js";
import { reportAnalysisPrompt } from "./report-analysis-prompt.js";

beforeEach(() => {
  vi.clearAllMocks();
  sdkMocks.clientOptions.length = 0;
  sdkMocks.sessionOptions.length = 0;
  sdkMocks.start.mockResolvedValue(undefined);
  sdkMocks.getAuthStatus.mockResolvedValue({ isAuthenticated: true });
  sdkMocks.listModels.mockResolvedValue([{
    id: "mock-model",
    name: "Mock model",
    capabilities: {},
  }]);
  sdkMocks.stop.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** @returns Observable SDK session mocks for lifecycle failure tests. */
function fixture() {
  const session: Pick<CopilotSession, "on" | "sendAndWait" | "abort" | "disconnect" | "sessionId"> = {
    sessionId: "mock",
    on: vi.fn(() => () => { }),
    sendAndWait: vi.fn(async () => undefined),
    abort: vi.fn(async () => { }),
    disconnect: vi.fn(async () => { }),
  };
  const deleted = vi.fn(async () => { });
  return { session, deleted };
}

describe("analysis-only SDK continuation capability", () => {
  it.each(["read_report", "read_trajectory"] as const)("executes permitted %s through the registered frozen evidence handler", async toolName => {
    const evidence = new ReportAnalysisTools(await analysisFixture());
    const prompt = reportAnalysisPrompt(evidence.report, evidence.inputHash);
    const tools = prompt.tools.map(tool => ({
      ...tool, handler: async (args: unknown) => JSON.stringify(await evidence.invoke(tool.name as AnalysisToolName, args)),
    }));
    const transport = await openCopilotTransport("mock-model", async () => ({ token: "fixture", source: "environment" }));
    sdkMocks.sendAndWait.mockImplementationOnce(async () => {
      // Exercise the same permission gate the SDK applies before dispatching its custom handler.
      const permission = sdkMocks.sessionOptions.at(-1)!.onPermissionRequest as PermissionHandler;
      const decision = await permission({ kind: "custom-tool", toolName, toolDescription: "fixture" }, { sessionId: "auth-test-session" });
      expect(decision).toEqual({ kind: "approve-once" });
      if (decision.kind !== "approve-once") throw new Error("Frozen evidence was denied");
      const tool = tools.find(tool => tool.name === toolName)!;
      await tool.handler(toolName === "read_report"
        ? { pointer: "/profiles", max_items: 1 } : { member_id: "member-0", max_steps: 1 });
      return { data: { content: "structured output" } };
    });
    try {
      await transport.analyze(prompt.system, prompt.user, tools);
      expect(evidence.ledger).toHaveLength(1);
      expect(evidence.ledger[0]).toMatchObject({ tool: toolName, status: "ok" });
      expect(sdkMocks.sendAndWait).toHaveBeenCalledOnce();
    } finally { await transport.close(); }
  });

  it("keeps assessments tool-free while analysis uses only the explicit allowlist", async () => {
    const transport = await openCopilotTransport("mock-model", async () => ({ token: "fixture", source: "environment" }));
    try {
      await transport.complete("system", "assessment");
      expect(sdkMocks.sessionOptions.at(-1)).toMatchObject({ availableTools: [], tools: [] });
      const assessmentPermission = sdkMocks.sessionOptions.at(-1)!.onPermissionRequest as PermissionHandler;
      const tools = ["read_report", "search_report", "query_report", "read_trajectory", "search_trajectories", "query_trajectories"]
        .map(name => ({ name, description: "fixture", parameters: { type: "object" as const, properties: {} }, handler: async () => "fixture" }));
      await transport.analyze("system", "analysis", tools);
      expect(sdkMocks.sessionOptions.at(-1)).toMatchObject({
        availableTools: tools.map(tool => tool.name), mcpServers: {}, enableConfigDiscovery: false,
        enableHostGitOperations: false, enableSkills: false,
      });
      const analysisPermission = sdkMocks.sessionOptions.at(-1)!.onPermissionRequest as PermissionHandler;
      const invocation = { sessionId: "auth-test-session" };
      for (const { name } of tools) {
        const request: PermissionRequest = { kind: "custom-tool", toolName: name, toolDescription: "untrusted description" };
        expect(analysisPermission(request, invocation)).toEqual({ kind: "approve-once" });
        expect(assessmentPermission(request, invocation)).toEqual({ kind: "denied-by-rules", rules: [] });
      }

      // Reusing an approved name in a different permission kind never grants capability.
      const denied: PermissionRequest[] = [
        { kind: "custom-tool", toolName: "shell", toolDescription: "read_report" },
        { kind: "custom-tool", toolName: "read_report_extra", toolDescription: "read_report" },
        { kind: "read", path: "read_report", intention: "fixture" },
        { kind: "write", fileName: "read_report", diff: "", intention: "fixture", canOfferSessionApproval: false },
        { kind: "url", url: "https://example.invalid/read_report", intention: "fixture" },
        { kind: "mcp", serverName: "fixture", toolName: "read_report", toolTitle: "fixture", readOnly: true },
        { kind: "hook", toolName: "read_report" },
        { kind: "memory", fact: "read_report" },
        { kind: "extension-management", operation: "read_report" },
        { kind: "shell", fullCommandText: "read_report", commands: [], possiblePaths: [], possibleUrls: [],
          intention: "fixture", hasWriteFileRedirection: false, canOfferSessionApproval: false },
      ];
      for (const request of denied) {
        expect(analysisPermission(request, invocation)).toEqual({ kind: "denied-by-rules", rules: [] });
      }
      expect(analysisPermission({ kind: "unknown", toolName: "read_report" } as never, invocation))
        .toEqual({ kind: "denied-by-rules", rules: [] });
      expect(() => transport.analyze("system", "analysis", [...tools, { ...tools[0]!, name: "shell" }])).toThrow("exact six");
    } finally { await transport.close(); }
  });

  it("accounts for tool continuations without relaxing the single-call assessment contract", async () => {
    const { session, deleted } = fixture();
    let listener: (event: SessionEvent) => void = () => {};
    session.on = vi.fn(callback => { listener = callback; return () => {}; }) as typeof session.on;
    session.sendAndWait = vi.fn(async () => {
      for (let index = 0; index < 2; index++) {
        listener({ type: "assistant.turn_start", data: {} } as SessionEvent);
        if (index === 0) {
          // Tool-only intermediate messages are valid; only terminal requests are rejected.
          listener({ type: "assistant.message", data: { content: "",
            toolRequests: [{ name: "read_report", toolCallId: "tool-1" }] } } as SessionEvent);
          listener({ type: "tool.execution_start", data: { toolCallId: "tool-1", toolName: "read_report" } } as SessionEvent);
          listener({ type: "tool.execution_complete", data: { toolCallId: "tool-1", success: true } } as SessionEvent);
        }
        listener({ type: "assistant.usage", data: { model: "mock", inputTokens: 10, outputTokens: 5 } } as SessionEvent);
      }
      return { data: { content: "structured output" } } as never;
    });
    const analysis = await executeSdkCall(session, "prompt", deleted, undefined, 120_000,
      { maxModelAttempts: 2, maxTokens: 100 });
    expect(analysis.modelAttempts).toBe(2);
    expect(analysis.usages).toHaveLength(2);
    await expect(executeSdkCall(session, "prompt", deleted)).rejects.toThrow("single-call contract");
    await expect(executeSdkCall(session, "prompt", deleted, undefined, 120_000,
      { maxModelAttempts: 1, maxTokens: 100 })).rejects.toThrow("budget exhausted");
    expect(session.abort).toHaveBeenCalled();
    expect(session.disconnect).toHaveBeenCalledTimes(3);
    expect(deleted).toHaveBeenCalledTimes(3);
  });

  it("propagates hook aborts that produce idle without an assistant message, without exposing raw errors", async () => {
    const transport = await openCopilotTransport("mock-model", async () => ({ token: "fixture", source: "environment" }));
    const tools = ["read_report", "search_report", "query_report", "read_trajectory", "search_trajectories", "query_trajectories"]
      .map(name => ({ name, description: "fixture", parameters: { type: "object" as const, properties: {} }, handler: async () => "fixture" }));
    sdkMocks.sendAndWait.mockImplementationOnce(async () => {
      const hooks = sdkMocks.sessionOptions.at(-1)!.hooks as {
        onErrorOccurred(input: { error: string; errorContext: "model_call"; recoverable: boolean }): unknown;
      };
      expect(hooks.onErrorOccurred({
        error: "Bearer private-credential and private trajectory payload",
        errorContext: "model_call", recoverable: true,
      })).toEqual({ errorHandling: "abort", retryCount: 0 });
      return { data: { content: "" } };
    });

    try {
      const error: unknown = await transport.analyze("system", "analysis", tools).catch(error => error);
      if (!(error instanceof Error)) throw new Error("Expected causal hook failure");
      expect(error.message).toBe("Analysis SDK runtime hook failed (context=model_call; recoverable=true); retries disabled");
      expect(sdkMocks.sendAndWait).toHaveBeenCalledOnce();
      expect(sdkMocks.disconnect).toHaveBeenCalledOnce();
      expect(sdkMocks.deleteSession).toHaveBeenCalledOnce();
      expect(transport.isHealthy?.()).toBe(false);
    } finally { await transport.close(); }
  });

  it.each(["idle", "pending"])("preserves model failure before abort-induced %s and independent cleanup errors", async end => {
    const { session, deleted } = fixture();
    let listener: (event: SessionEvent) => void = () => {};
    session.on = vi.fn(callback => { listener = callback; return () => {}; }) as typeof session.on;
    session.abort = vi.fn(async () => { listener({ type: "session.idle", data: { aborted: true } } as SessionEvent); });
    session.sendAndWait = vi.fn(async () => {
      listener({ type: "model.call_failure", data: {
        source: "top_level", statusCode: 400, errorMessage: "private provider payload",
      } } as SessionEvent);
      return end === "idle" ? undefined : await new Promise<never>(() => {});
    });
    deleted.mockRejectedValue(new Error("delete failed"));

    const error: unknown = await executeSdkCall(session, "prompt", deleted, undefined, 120_000,
      { maxModelAttempts: 2, maxTokens: 100 }).catch(error => error);
    if (!(error instanceof AggregateError)) throw new Error("Expected independent cleanup failure");
    expect(error.errors.map((cause: Error) => cause.message)).toEqual([
      "Analysis model call failed (source=top_level; status=400); ambiguous chargeable calls are not retried",
      "delete failed",
    ]);
    expect(session.sendAndWait).toHaveBeenCalledOnce();
    expect(session.abort).toHaveBeenCalledOnce();
    expect(session.disconnect).toHaveBeenCalledOnce();
  });

  it.each(["turns", "tokens"])("does not mask the %s budget with empty SDK output", async limit => {
    const { session, deleted } = fixture();
    session.on = vi.fn(callback => {
      session.sendAndWait = vi.fn(async () => {
        callback(limit === "turns"
          ? { type: "assistant.turn_start", data: {} } as SessionEvent
          : { type: "assistant.usage", data: { inputTokens: 101, outputTokens: 1 } } as SessionEvent);
        return undefined;
      });
      return () => {};
    }) as typeof session.on;
    await expect(executeSdkCall(session, "prompt", deleted, undefined, 120_000,
      { maxModelAttempts: limit === "turns" ? 0 : 1, maxTokens: 100 })).rejects.toThrow("budget exhausted");
    expect(session.sendAndWait).toHaveBeenCalledOnce();
    expect(session.abort).toHaveBeenCalledOnce();
  });

  it.each([undefined, ""])("distinguishes empty result %j with lifecycle counts, without message payloads", async content => {
    const { session, deleted } = fixture();
    session.on = vi.fn(callback => {
      session.sendAndWait = vi.fn(async () => {
        callback({ type: "assistant.turn_start", data: {} } as SessionEvent);
        callback({ type: "assistant.message", data: { content: "private intermediate text" } } as SessionEvent);
        callback({ type: "session.idle", data: {} } as SessionEvent);
        return content === undefined ? undefined : { data: { content } } as never;
      });
      return () => {};
    }) as typeof session.on;
    const error: unknown = await executeSdkCall(session, "prompt", deleted, undefined, 120_000,
      { maxModelAttempts: 2, maxTokens: 100 }).catch(error => error);
    if (!(error instanceof Error)) throw new Error("Expected empty completion failure");
    expect(error.message).toContain(content === undefined ? "missing message" : "empty message");
    expect(error.message).toContain('"assistant.message":1');
    expect(error.message).not.toContain("private intermediate text");
    expect(session.sendAndWait).toHaveBeenCalledOnce();
  });

  it.each(["", "intermediate narration"])("rejects terminal tool requests even with text %j", async content => {
    const { session, deleted } = fixture();
    vi.mocked(session.sendAndWait).mockResolvedValue({
      data: { content, toolRequests: [{ name: "read_report", toolCallId: "tool-1" }] },
    } as never);
    await expect(executeSdkCall(session, "prompt", deleted, undefined, 120_000,
      { maxModelAttempts: 2, maxTokens: 100 })).rejects.toThrow(content ? "unfinished tool requests" : "tool-only message");
    expect(session.sendAndWait).toHaveBeenCalledOnce();
    expect(deleted).toHaveBeenCalledOnce();
  });

  it.each(["cancel", "timeout"])("preserves %s over the empty response produced by abort-induced idle", async reason => {
    vi.useFakeTimers();
    const { session, deleted } = fixture();
    const controller = new AbortController();
    let finish!: (value: undefined) => void;
    session.sendAndWait = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    session.abort = vi.fn(async () => { finish(undefined); });
    const operation = executeSdkCall(session, "prompt", deleted, controller.signal, 10,
      { maxModelAttempts: 2, maxTokens: 100 });
    const rejection = expect(operation).rejects.toThrow(reason === "cancel" ? "cancelled" : "timed out");
    if (reason === "cancel") controller.abort();
    else await vi.advanceTimersByTimeAsync(10);
    await rejection;
    expect(session.sendAndWait).toHaveBeenCalledOnce();
    expect(session.abort).toHaveBeenCalledOnce();
    expect(deleted).toHaveBeenCalledOnce();
  });

  it("stops a failed SDK evidence execution before later synthesis can hide the failure", async () => {
    const { session, deleted } = fixture();
    session.on = vi.fn(callback => {
      session.sendAndWait = vi.fn(async () => {
        // SDK execution failure is different from a successful tool returning status=invalid/unavailable.
        callback({ type: "tool.execution_complete", data: {
          toolCallId: "tool-1", success: false, error: { code: "permission_denied", message: "private SDK payload" },
        } } as SessionEvent);
        return { data: { content: "unsupported synthesis" } } as never;
      });
      return () => {};
    }) as typeof session.on;
    await expect(executeSdkCall(session, "prompt", deleted, undefined, 120_000,
      { maxModelAttempts: 2, maxTokens: 100 })).rejects.toThrow("evidence tool execution failed");
    expect(session.sendAndWait).toHaveBeenCalledOnce();
    expect(session.abort).toHaveBeenCalledOnce();
    expect(session.disconnect).toHaveBeenCalledOnce();
    expect(deleted).toHaveBeenCalledOnce();
  });
});

describe("Copilot SDK authentication boundary (offline)", () => {
  it.each(["cancel", "timeout"])("retires interrupted startup and disposes a late client: %s", async mode => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let finishStartup!: () => void;
    sdkMocks.start.mockImplementationOnce(() => new Promise(resolve => { finishStartup = resolve; }));
    const opening = openCopilotTransport("mock-model", async () => ({ token: "fixture", source: "environment" }), { signal: controller.signal });
    await vi.waitFor(() => expect(sdkMocks.start).toHaveBeenCalledOnce());
    const home = sdkMocks.clientOptions[0].env!.HOME!;
    const rejection = expect(opening).rejects.toThrow(`startup ${mode === "cancel" ? "cancelled" : "timed out"}`);
    if (mode === "cancel") controller.abort();
    else await vi.advanceTimersByTimeAsync(30_000);
    await rejection;
    expect(sdkMocks.forceStop).toHaveBeenCalledOnce();
    await expect(access(home)).rejects.toMatchObject({ code: "ENOENT" });

    // A provider ignoring cancellation cannot advance to auth or publish the client.
    finishStartup();
    await vi.waitFor(() => expect(sdkMocks.forceStop).toHaveBeenCalledTimes(2));
    expect(sdkMocks.getAuthStatus).not.toHaveBeenCalled();
  });

  it.each(["cancel", "timeout"])("never submits to a late-created session: %s", async mode => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const transport = await openCopilotTransport("mock-model", async () => ({ token: "fixture", source: "environment" }));
    let finishCreation!: () => void;
    sdkMocks.creating.mockImplementationOnce(() => new Promise(resolve => { finishCreation = resolve; }));

    const call = transport.complete("system", "fixture", controller.signal);
    const rejection = expect(call).rejects.toThrow(`session creation ${mode === "cancel" ? "cancelled" : "timed out"}`);
    if (mode === "cancel") controller.abort();
    else await vi.advanceTimersByTimeAsync(30_000);
    await rejection;
    expect(transport.isHealthy?.()).toBe(false);
    await expect(transport.complete("system", "fixture")).rejects.toThrow("new transport");
    await transport.close();
    expect(sdkMocks.forceStop).toHaveBeenCalledOnce();

    finishCreation();
    await vi.waitFor(() => expect(sdkMocks.disconnect).toHaveBeenCalledOnce());
    expect(sdkMocks.sendAndWait).not.toHaveBeenCalled();
  });

  it("does not start credential resolution or a client after pre-cancellation", async () => {
    const credential = vi.fn(async () => ({ token: "fixture", source: "environment" as const }));
    await expect(openCopilotTransport("mock-model", credential, { signal: AbortSignal.abort() })).rejects.toThrow("cancelled");
    expect(credential).not.toHaveBeenCalled();
    expect(sdkMocks.start).not.toHaveBeenCalled();
  });

  it("bounds shutdown after interrupted session creation even when forceStop stalls", async () => {
    vi.useFakeTimers();
    const transport = await openCopilotTransport("mock-model", async () => ({ token: "fixture", source: "environment" }));
    const home = sdkMocks.clientOptions[0].env!.HOME!;
    sdkMocks.creating.mockImplementationOnce(() => new Promise(() => {}));
    sdkMocks.forceStop.mockImplementationOnce(() => new Promise(() => {}));
    const controller = new AbortController();
    const call = transport.complete("system", "fixture", controller.signal);
    const rejection = expect(call).rejects.toMatchObject({
      errors: [
        expect.objectContaining({ message: "Copilot SDK session creation cancelled" }),
        expect.objectContaining({ errors: [expect.objectContaining({ message: "Copilot SDK force stop timed out after 5000ms" })] }),
      ],
    });
    controller.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    await rejection;
    await expect(access(home)).rejects.toMatchObject({ code: "ENOENT" });
    expect(sdkMocks.sendAndWait).not.toHaveBeenCalled();
  });

  it("prefers supported environment tokens without invoking GitHub CLI", async () => {
    const readGhToken = vi.fn(async () => "unused-gh-token");

    await expect(resolveCopilotCredential({
      environment: {
        COPILOT_GITHUB_TOKEN: "copilot-override",
        GH_TOKEN: "gh-override",
        GITHUB_TOKEN: "actions-override",
      },
      readGhToken,
    })).resolves.toEqual({
      token: "copilot-override",
      source: "environment",
    });
    expect(readGhToken).not.toHaveBeenCalled();
  });

  it("trims the active GitHub CLI token and fails generically when unavailable", async () => {
    await expect(resolveCopilotCredential({
      environment: {},
      readGhToken: async () => " gh-keyring-token\n",
    })).resolves.toEqual({
      token: "gh-keyring-token",
      source: "gh-cli",
    });
    for (const readGhToken of [
      async () => undefined,
      async () => "   ",
      async () => {
        throw new Error("secret child-process details");
      },
    ]) {
      await expect(resolveCopilotCredential({
        environment: {},
        readGhToken,
      })).rejects.toThrow("GitHub authentication is unavailable");
      await expect(resolveCopilotCredential({
        environment: {},
        readGhToken,
      })).rejects.not.toThrow("secret child-process details");
    }
  });

  it("passes the resolved token directly into an isolated empty-mode client", async () => {
    vi.stubEnv("UNRELATED_SECRET", "must-not-be-forwarded");
    const token = "secret-marker-must-not-appear";

    const transport = await openCopilotTransport(
      "mock-model",
      async () => ({ token, source: "gh-cli" }),
    );
    try {
      const options = sdkMocks.clientOptions[0];
      const expectedEnvironment: Record<string, string | undefined> =
        Object.fromEntries(
        ["PATH", "TMPDIR"]
          .flatMap(name => process.env[name] ? [[name, process.env[name]]] : []),
      );
      if (typeof options?.baseDirectory === "string") {
        expectedEnvironment.HOME = options.baseDirectory;
      }

      expect(options).toMatchObject({
        mode: "empty",
        gitHubToken: token,
        useLoggedInUser: false,
        env: expectedEnvironment,
      });
      expect(options?.env).not.toHaveProperty("COPILOT_GITHUB_TOKEN");
      expect(options?.env).not.toHaveProperty("GH_TOKEN");
      expect(options?.env).not.toHaveProperty("GITHUB_TOKEN");
      expect(options?.env).not.toHaveProperty("UNRELATED_SECRET");
      expect(options?.env?.HOME).toBe(options?.baseDirectory);
      expect(options?.baseDirectory).toBe(options?.workingDirectory);
      expect(options?.baseDirectory).not.toBe(process.env.HOME);
    } finally {
      await transport.close();
    }
  });

  it("locks every ambient session capability off in empty mode", async () => {
    const transport = await openCopilotTransport(
      "mock-model",
      async () => ({ token: "test-token", source: "environment" }),
    );
    try {
      await expect(transport.complete("trusted system", "evidence"))
        .resolves.toEqual({ content: "ok", usage: undefined });
      expect(sdkMocks.sessionOptions[0]).toMatchObject({
        model: "mock-model",
        reasoningEffort: "low",
        availableTools: [],
        tools: [],
        mcpServers: {},
        skillDirectories: [],
        pluginDirectories: [],
        instructionDirectories: [],
        customAgents: [],
        skipCustomInstructions: true,
        enableConfigDiscovery: false,
        enableSkills: false,
        enableFileHooks: false,
        enableHostGitOperations: false,
        enableSessionStore: false,
        enableOnDemandInstructionDiscovery: false,
        enableSessionTelemetry: false,
        skipEmbeddingRetrieval: true,
        embeddingCacheStorage: "in-memory",
        infiniteSessions: { enabled: false },
        systemMessage: { mode: "replace", content: "trusted system" },
      });

      const permission = sdkMocks.sessionOptions[0]?.onPermissionRequest;
      expect(typeof permission).toBe("function");
      expect((permission as PermissionHandler)({ kind: "read", path: "/outside", intention: "fixture" }, { sessionId: "auth-test-session" })).toEqual({
        kind: "denied-by-rules",
        rules: [],
      });
      const hooks = sdkMocks.sessionOptions[0]?.hooks as {
        onErrorOccurred?: () => unknown;
      };
      expect(hooks.onErrorOccurred?.()).toEqual({
        errorHandling: "abort",
        retryCount: 0,
      });
      expect(sdkMocks.deleteSession).toHaveBeenCalledWith("auth-test-session");
    } finally {
      await transport.close();
    }
  });

  it("omits reasoning effort when the caller delegates capability choice", async () => {
    const transport = await openCopilotTransport(
      "mock-model",
      async () => ({ token: "test-token", source: "environment" }),
      { reasoningEffort: false },
    );
    try {
      await transport.complete("trusted system", "evidence");
      expect(sdkMocks.sessionOptions[0]).not.toHaveProperty("reasoningEffort");
    } finally {
      await transport.close();
    }
  });

  it("rejects an unavailable explicit model before session creation", async () => {
    sdkMocks.listModels.mockResolvedValueOnce([{
      id: "available-model",
      name: "Available model",
      capabilities: {},
    }]);

    await expect(openCopilotTransport(
      "invalid-model",
      async () => ({ token: "test-token", source: "environment" }),
    )).rejects.toThrow(
      "Configured Taxonome model 'invalid-model' is not available",
    );
    expect(sdkMocks.sessionOptions).toHaveLength(0);
    expect(sdkMocks.stop).toHaveBeenCalledOnce();
  });

  it("accepts provider-resolved auto without requiring a catalog entry", async () => {
    sdkMocks.listModels.mockResolvedValueOnce([]);
    const transport = await openCopilotTransport(
      "auto",
      async () => ({ token: "test-token", source: "environment" }),
      { reasoningEffort: false },
    );
    await expect(transport.close()).resolves.toBeUndefined();
  });

  it("reports SDK authentication guidance without exposing credentials", async () => {
    sdkMocks.getAuthStatus.mockResolvedValueOnce({ isAuthenticated: false });
    const token = "secret-marker-must-not-appear";

    const failure = openCopilotTransport(
      "mock-model",
      async () => ({ token, source: "gh-cli" }),
    );
    await expect(failure).rejects.toThrow("run `gh auth login`");
    await expect(failure).rejects.not.toThrow(token);
    expect(sdkMocks.stop).toHaveBeenCalledOnce();
  });
});

describe("Ax custom SDK provider contract (offline)", () => {
  it("forwards cancellation and rejects unsupported tools/streaming", async () => {
    const complete = vi.fn(async (_system: string, _user: string, _signal?: AbortSignal) => ({ content: "ok" }));
    const ai = copilotAI({ complete, close: async () => { } });
    const controller = new AbortController();
    await ai.chat({ chatPrompt: [{ role: "user", content: "data" }] }, { abortSignal: controller.signal });
    expect(complete.mock.calls[0]?.[2]).toBe(controller.signal);
    await expect(ai.chat({ chatPrompt: [], functions: [{ name: "tool", description: "" }] })).rejects.toThrow("tools");
    await expect(ai.chat({ chatPrompt: [] }, { stream: true })).rejects.toThrow("Streaming");
    await expect(ai.chat({ chatPrompt: [], responseFormat: { type: "json_schema", schema: {} } })).rejects.toThrow("Native structured");
    await expect(ai.chat({ chatPrompt: [], model: "different-model" })).rejects.toThrow("pinned");
  });

  it("allows provider-resolved auto usage but rejects explicit substitution", async () => {
    const complete = vi.fn(async () => ({
      content: "ok",
      usage: { model: "provider-selected-model" },
    }));

    await expect(
      copilotAI({ complete, close: async () => { } }, "auto").chat({
        chatPrompt: [{ role: "user", content: "data" }],
      }),
    ).resolves.toMatchObject({ results: [{ content: "ok" }] });
    await expect(
      copilotAI(
        { complete, close: async () => { } },
        "configured-model",
      ).chat({
        chatPrompt: [{ role: "user", content: "data" }],
      }),
    ).rejects.toThrow("unexpected model");
  });

  it("accepts Ax text-part correction messages and still rejects media", async () => {
    const complete = vi.fn(async (_system: string, user: string) => ({
      content: user,
    }));
    const ai = copilotAI({ complete, close: async () => { } });

    await ai.chat({
      chatPrompt: [{
        role: "user",
        content: [
          { type: "text", text: "first" },
          { type: "text", text: " second" },
        ],
      }],
    });
    expect(complete.mock.calls[0]?.[1]).toContain(
      "<user>\nfirst second\n</user>",
    );
    await expect(ai.chat({
      chatPrompt: [{
        role: "user",
        content: [{
          type: "image",
          mimeType: "image/png",
          image: "ignored",
        }],
      }],
    })).rejects.toThrow("text-only message arrays");
  });

  it("lets Ax perform one validation correction through the production path", async () => {
    const taxonomy = await loadTaxonomy(
      new URL("../fixtures/test-taxonomy.yaml", import.meta.url).pathname,
      { handlers: createHandlerRegistry() },
    );
    const atif = parseScopeAtif({
      schema_version: "ATIF-v1.8",
      agent: { name: "fixture", version: "1.0.0" },
      steps: [{ step_id: 1, source: "user", message: "Test." }],
    });
    const complete = vi.fn()
      .mockResolvedValueOnce({
        content: `Observation: ${JSON.stringify({
          state: "completed",
          observed: true, reason: "The cited evidence establishes this fixture behavior.",
          occurrences: [{
            evidence: [{ role: "step", path: "$.steps[99]" }],
          }],
        })}`,
      })
      .mockImplementationOnce(async (_system: string, user: string) => {
        expect(user).toContain("unresolved_reference");
        return {
          content: `Observation: ${JSON.stringify({
            state: "completed",
            observed: true, reason: "The cited evidence establishes this fixture behavior.",
            occurrences: [{
              evidence: [{ role: "step", path: "$.steps[0]" }],
            }],
          })}`,
        };
      });
    const [result] = await evaluate(
      { atif, taxonomy },
      ["test-observation"],
      taxonomyPromptExecutor(
        copilotAI({ complete, close: async () => { } }),
      ),
    );

    expect(result).toMatchObject({
      status: "succeeded",
      implementation: {
        attempts: [
          { attempt: 1, kind: "initial", outcome: "invalid_output" },
          { attempt: 2, kind: "repair", outcome: "succeeded" },
        ],
      },
      result: {
        state: "completed",
        observed: true, reason: "The cited evidence establishes this fixture behavior.",
      },
    });
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("lets Ax correct malformed observation JSON exactly once", async () => {
    const taxonomy = await loadTaxonomy(
      new URL("../fixtures/test-taxonomy.yaml", import.meta.url).pathname,
      { handlers: createHandlerRegistry() },
    );
    const atif = parseScopeAtif({
      schema_version: "ATIF-v1.8",
      agent: { name: "fixture", version: "1.0.0" },
      steps: [{ step_id: 1, source: "user", message: "Test." }],
    });
    const complete = vi.fn()
      .mockResolvedValueOnce({ content: "Observation: {not-json" })
      .mockResolvedValueOnce({
        content: `Observation: ${JSON.stringify({
          state: "completed",
          observed: false, reason: "The supplied fixture trajectory does not establish this behavior.",
        })}`,
      });

    const [result] = await evaluate(
      { atif, taxonomy },
      ["test-observation"],
      taxonomyPromptExecutor(
        copilotAI({ complete, close: async () => { } }),
      ),
    );
    expect(result).toMatchObject({
      status: "succeeded",
      implementation: {
        attempts: [
          { attempt: 1, kind: "initial", outcome: "invalid_output" },
          { attempt: 2, kind: "repair", outcome: "succeeded" },
        ],
      },
    });
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("corrects a capitalized nested Evidence key without accepting it", async () => {
    const taxonomy = await loadTaxonomy(
      new URL("../fixtures/test-taxonomy.yaml", import.meta.url).pathname,
      { handlers: createHandlerRegistry() },
    );
    const atif = parseScopeAtif({
      schema_version: "ATIF-v1.8",
      agent: { name: "fixture", version: "1.0.0" },
      steps: [{ step_id: 1, source: "user", message: "Test." }],
    });
    const complete = vi.fn()
      .mockResolvedValueOnce({
        content: `Observation: ${JSON.stringify({
          state: "completed",
          observed: true, reason: "The cited evidence establishes this fixture behavior.",
          occurrences: [{
            Evidence: [{ role: "step", path: "$.steps[0]" }],
          }],
        })}`,
      })
      .mockImplementationOnce(async (_system: string, user: string) => {
        expect(user).toContain(
          "JSON property-name casing is significant",
        );
        expect(user).toContain("$.occurrences[0].evidence");
        expect(user).toContain('"Evidence"');
        return {
          content: `Observation: ${JSON.stringify({
            state: "completed",
            observed: true, reason: "The cited evidence establishes this fixture behavior.",
            occurrences: [{
              evidence: [{ role: "step", path: "$.steps[0]" }],
            }],
          })}`,
        };
      });

    const [result] = await evaluate(
      { atif, taxonomy },
      ["test-observation"],
      taxonomyPromptExecutor(
        copilotAI({ complete, close: async () => { } }),
      ),
    );
    expect(result.status).toBe("succeeded");
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      state: "completed",
      observed: false, reason: "The supplied fixture trajectory does not establish this behavior.",
    },
    {
      state: "indeterminate",
      reason: "Evidence is incomplete.",
    },
    {
      state: "inapplicable",
      reason: "The behavior does not apply.",
    },
  ])("accepts every non-positive assessment variant in one completion", async candidate => {
    const taxonomy = await loadTaxonomy(
      new URL("../fixtures/test-taxonomy.yaml", import.meta.url).pathname,
      { handlers: createHandlerRegistry() },
    );
    const atif = parseScopeAtif({
      schema_version: "ATIF-v1.8",
      agent: { name: "fixture", version: "1.0.0" },
      steps: [{ step_id: 1, source: "user", message: "Test." }],
    });
    const complete = vi.fn(async () => ({
      content: `Observation: ${JSON.stringify(candidate)}`,
    }));

    const [result] = await evaluate(
      { atif, taxonomy },
      ["test-observation"],
      taxonomyPromptExecutor(
        copilotAI({ complete, close: async () => { } }),
      ),
    );
    expect(result).toMatchObject({
      status: "succeeded",
      result: candidate,
      implementation: {
        attempts: [{
          attempt: 1,
          kind: "initial",
          outcome: "succeeded",
        }],
      },
    });
    expect(complete).toHaveBeenCalledOnce();
  });

  it("rejects double encoding, exhausts after two outputs, and redacts raw Ax errors", async () => {
    const taxonomy = await loadTaxonomy(
      new URL("../fixtures/test-taxonomy.yaml", import.meta.url).pathname,
      { handlers: createHandlerRegistry() },
    );
    const atif = parseScopeAtif({
      schema_version: "ATIF-v1.8",
      agent: { name: "fixture", version: "1.0.0" },
      steps: [{ step_id: 1, source: "user", message: "Test." }],
    });
    const rawMarker = "RAW-CANDIDATE-MUST-NOT-PERSIST";
    const complete = vi.fn()
      .mockResolvedValueOnce({
        content: `Observation: ${JSON.stringify(
          JSON.stringify({ state: "completed", observed: false, reason: "The supplied fixture trajectory does not establish this behavior." }),
        )}`,
      })
      .mockResolvedValueOnce({
        content: `Observation: ${JSON.stringify({
          observed: false,
          secret: rawMarker,
        })}`,
      });
    const [result] = await evaluate(
      { atif, taxonomy },
      ["test-observation"],
      taxonomyPromptExecutor(
        copilotAI({ complete, close: async () => { } }),
      ),
    );

    expect(result).toMatchObject({
      status: "failed",
      error: {
        code: "invalid_output",
      },
      implementation: {
        attempts: [
          { attempt: 1, kind: "initial", outcome: "invalid_output" },
          { attempt: 2, kind: "repair", outcome: "invalid_output" },
        ],
      },
    });
    expect(
      result.status === "failed"
        ? result.error.validation_errors?.map(item => item.code)
        : [],
    ).toContain("schema_mismatch");
    expect(JSON.stringify(result)).not.toContain(rawMarker);
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["legacy reasonless completed assessment", {
      state: "completed", observed: false,
    }],
    ["wrong envelope depth", {
      observation: { state: "completed", observed: false, reason: "The supplied fixture trajectory does not establish this behavior." },
    }],
    ["extra assessment key", {
      state: "completed",
      observed: false, reason: "The supplied fixture trajectory does not establish this behavior.",
      extra: true,
    }],
    ["wrong nested evidence shape", {
      state: "completed",
      observed: true, reason: "The cited evidence establishes this fixture behavior.",
      occurrences: [{ evidence: { role: "step", path: "$.steps[0]" } }],
    }],
  ])("corrects %s through the shared assertion", async (_label, invalid) => {
    const taxonomy = await loadTaxonomy(
      new URL("../fixtures/test-taxonomy.yaml", import.meta.url).pathname,
      { handlers: createHandlerRegistry() },
    );
    const atif = parseScopeAtif({
      schema_version: "ATIF-v1.8",
      agent: { name: "fixture", version: "1.0.0" },
      steps: [{ step_id: 1, source: "user", message: "Test." }],
    });
    const complete = vi.fn()
      .mockResolvedValueOnce({
        content: `Observation: ${JSON.stringify(invalid)}`,
      })
      .mockResolvedValueOnce({
        content: `Observation: ${JSON.stringify({
          state: "completed",
          observed: false, reason: "The supplied fixture trajectory does not establish this behavior.",
        })}`,
      });

    const [result] = await evaluate(
      { atif, taxonomy },
      ["test-observation"],
      taxonomyPromptExecutor(
        copilotAI({ complete, close: async () => { } }),
      ),
    );
    expect(result.status).toBe("succeeded");
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("never retries a transport failure", async () => {
    const taxonomy = await loadTaxonomy(
      new URL("../fixtures/test-taxonomy.yaml", import.meta.url).pathname,
      { handlers: createHandlerRegistry() },
    );
    const atif = parseScopeAtif({
      schema_version: "ATIF-v1.8",
      agent: { name: "fixture", version: "1.0.0" },
      steps: [{ step_id: 1, source: "user", message: "Test." }],
    });
    const complete = vi.fn(async () => {
      throw new Error("transport unavailable");
    });
    const [result] = await evaluate(
      { atif, taxonomy },
      ["test-observation"],
      taxonomyPromptExecutor(
        copilotAI({ complete, close: async () => { } }),
      ),
    );

    expect(result).toMatchObject({
      status: "failed",
      error: { code: "execution_failed" },
      implementation: {
        attempts: [{
          attempt: 1,
          kind: "initial",
          outcome: "execution_failed",
        }],
      },
    });
    expect(complete).toHaveBeenCalledOnce();
  });

  it("records a failed correction transport after one invalid completion", async () => {
    const taxonomy = await loadTaxonomy(
      new URL("../fixtures/test-taxonomy.yaml", import.meta.url).pathname,
      { handlers: createHandlerRegistry() },
    );
    const atif = parseScopeAtif({
      schema_version: "ATIF-v1.8",
      agent: { name: "fixture", version: "1.0.0" },
      steps: [{ step_id: 1, source: "user", message: "Test." }],
    });
    const complete = vi.fn()
      .mockResolvedValueOnce({
        content: `Observation: ${JSON.stringify({ observed: false })}`,
      })
      .mockRejectedValueOnce(new Error("correction transport failed"));
    const [result] = await evaluate(
      { atif, taxonomy },
      ["test-observation"],
      taxonomyPromptExecutor(
        copilotAI({ complete, close: async () => { } }),
      ),
    );

    expect(result).toMatchObject({
      status: "failed",
      error: {
        code: "execution_failed",
      },
      implementation: {
        attempts: [
          { attempt: 1, kind: "initial", outcome: "invalid_output" },
          { attempt: 2, kind: "repair", outcome: "execution_failed" },
        ],
      },
    });
    expect(
      result.status === "failed"
        ? result.error.validation_errors?.map(item => item.code)
        : [],
    ).toContain("schema_mismatch");
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("reports the terminal parser failure instead of stale assertion diagnostics", async () => {
    const taxonomy = await loadTaxonomy(
      new URL("../fixtures/test-taxonomy.yaml", import.meta.url).pathname,
      { handlers: createHandlerRegistry() },
    );
    const atif = parseScopeAtif({
      schema_version: "ATIF-v1.8",
      agent: { name: "fixture", version: "1.0.0" },
      steps: [{ step_id: 1, source: "user", message: "Test." }],
    });
    const complete = vi.fn()
      .mockResolvedValueOnce({
        content: `Observation: ${JSON.stringify({ observed: false })}`,
      })
      .mockResolvedValueOnce({ content: "Observation: {still-bad" });
    const [result] = await evaluate(
      { atif, taxonomy },
      ["test-observation"],
      taxonomyPromptExecutor(
        copilotAI({ complete, close: async () => { } }),
      ),
    );

    expect(
      result.status === "failed"
        ? result.error.validation_errors
        : undefined,
    ).toEqual([{
      code: "invalid_json",
      output_path: "$.observation",
      message: "Ax could not parse the observation field as one JSON value.",
    }]);
  });

  it("routes ordering-constraint diagnostics through the Ax correction", async () => {
    const root = new URL(
      "../conformance/trajectory-taxonomy-format/",
      import.meta.url,
    );
    const taxonomy = await loadTaxonomy(
      new URL("valid/taxonomy.yaml", root).pathname,
      { handlers: createHandlerRegistry() },
    );
    const atif = parseScopeAtif(JSON.parse(await readFile(
      new URL("valid/atif-v17.json", root),
      "utf8",
    )) as unknown);
    const complete = vi.fn()
      .mockImplementationOnce(async (system: string) => {
        expect(system).toContain('"required":["evidence"]');
        expect(system).not.toContain('"required":["Evidence"]');
        expect(system).toContain(
          "Assessment JSON property-name casing is significant.",
        );
        return {
          content: `Observation: ${JSON.stringify({
            state: "completed",
            observed: true, reason: "The cited evidence establishes this fixture behavior.",
            occurrences: [{
              evidence: [
                {
                  role: "returned_content",
                  path: "$.steps[1].observation.results[0]",
                },
                { role: "misuse", path: "$.steps[0]" },
              ],
            }],
          })}`,
        };
      })
      .mockImplementationOnce(async (_system: string, user: string) => {
        expect(user).toContain(
          "JSON property-name casing is significant",
        );
        expect(user).toContain(
          "evidence, observed, occurrences, path, reason, role, state",
        );
        expect(user).toContain("reference_constraint_mismatch");
        return {
          content: `Observation: ${JSON.stringify({
            state: "completed",
            observed: true, reason: "The cited evidence establishes this fixture behavior.",
            occurrences: [{
              evidence: [
                {
                  role: "returned_content",
                  path: "$.steps[1].observation.results[0]",
                },
                { role: "misuse", path: "$.steps[2]" },
              ],
            }],
          })}`,
        };
      });

    const [result] = await evaluate(
      { atif, taxonomy },
      ["content"],
      taxonomyPromptExecutor(
        copilotAI({ complete, close: async () => { } }),
      ),
    );
    expect(result.status).toBe("succeeded");
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("routes evidence-type diagnostics through the Ax correction", async () => {
    const root = new URL(
      "../conformance/trajectory-taxonomy-format/",
      import.meta.url,
    );
    const taxonomy = await loadTaxonomy(
      new URL("valid/taxonomy.yaml", root).pathname,
      { handlers: createHandlerRegistry() },
    );
    const atif = parseScopeAtif(JSON.parse(await readFile(
      new URL("valid/atif-v17.json", root),
      "utf8",
    )) as unknown);
    const complete = vi.fn()
      .mockResolvedValueOnce({
        content: `Observation: ${JSON.stringify({
          state: "completed",
          observed: true, reason: "The cited evidence establishes this fixture behavior.",
          occurrences: [{
            evidence: [
              { role: "call", path: "$.steps[1]" },
              {
                role: "issue",
                path:
                  "$.steps[1].tool_calls[0].extra.scope.input_validation.issues[0]",
              },
            ],
          }],
        })}`,
      })
      .mockImplementationOnce(async (_system: string, user: string) => {
        expect(user).toContain("reference_type_mismatch");
        return {
          content: `Observation: ${JSON.stringify({
            state: "completed",
            observed: false, reason: "The supplied fixture trajectory does not establish this behavior.",
          })}`,
        };
      });

    const [result] = await evaluate(
      { atif, taxonomy },
      ["malformed"],
      taxonomyPromptExecutor(
        copilotAI({ complete, close: async () => { } }),
      ),
    );
    expect(result.status).toBe("succeeded");
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("keeps concurrent validation contexts isolated per forward call", async () => {
    const taxonomy = await loadTaxonomy(
      new URL("../fixtures/test-taxonomy.yaml", import.meta.url).pathname,
      { handlers: createHandlerRegistry() },
    );
    const twoSteps = parseScopeAtif({
      schema_version: "ATIF-v1.8",
      session_id: "two-steps",
      agent: { name: "fixture", version: "1.0.0" },
      steps: [
        { step_id: 1, source: "user", message: "one" },
        { step_id: 2, source: "agent", message: "two" },
      ],
    });
    const oneStep = parseScopeAtif({
      schema_version: "ATIF-v1.8",
      session_id: "one-step",
      agent: { name: "fixture", version: "1.0.0" },
      steps: [{ step_id: 1, source: "user", message: "one" }],
    });
    const complete = vi.fn(async (_system: string, user: string) => {
      await new Promise(resolve => setTimeout(resolve, 2));
      const path = user.includes("two-steps")
        ? "$.steps[1]"
        : "$.steps[0]";
      return {
        content: `Observation: ${JSON.stringify({
          state: "completed",
          observed: true, reason: "The cited evidence establishes this fixture behavior.",
          occurrences: [{
            evidence: [{ role: "step", path }],
          }],
        })}`,
      };
    });
    const executor = taxonomyPromptExecutor(
      copilotAI({ complete, close: async () => { } }),
    );

    const [first, second] = await Promise.all([
      evaluate(
        { atif: twoSteps, taxonomy },
        ["test-observation"],
        executor,
      ),
      evaluate(
        { atif: oneStep, taxonomy },
        ["test-observation"],
        executor,
      ),
    ]);
    expect(first[0].status).toBe("succeeded");
    expect(second[0].status).toBe("succeeded");
    expect(complete).toHaveBeenCalledTimes(2);
  });
});
describe("SDK lifecycle failures (offline)", () => {
  it("closes student and teacher independently and preserves the original optimization error", async () => {
    const student = {
      close: vi.fn(async () => {
        throw new Error("student cleanup");
      })
    };
    const teacher = {
      close: vi.fn(async () => {
        throw new Error("teacher cleanup");
      })
    };
    const failure: unknown = await closeTransports([student, teacher], new Error("optimization failed")).catch(e => e);
    expect(student.close).toHaveBeenCalledOnce();
    expect(teacher.close).toHaveBeenCalledOnce();
    if (!(failure instanceof AggregateError)) throw new Error("Expected aggregate cleanup failure");
    expect(failure.errors.map((e: Error) => e.message)).toEqual(["optimization failed", "student cleanup", "teacher cleanup"]);
  });
  it("preserves inference and independent cleanup failures", async () => {
    const { session, deleted } = fixture();
    vi.mocked(session.sendAndWait).mockRejectedValue(new Error("primary inference failure"));
    vi.mocked(session.disconnect).mockRejectedValue(new Error("disconnect failure"));
    deleted.mockRejectedValue(new Error("delete failure"));

    const failure: unknown = await executeSdkCall(session, "input", deleted)
      .catch(error => error);
    expect(failure).toBeInstanceOf(AggregateError);
    if (failure instanceof AggregateError) {
      expect(failure.errors.map((error: Error) => error.message)).toEqual([
        "primary inference failure",
        "disconnect failure",
        "delete failure",
      ]);
    }
    expect(session.abort).toHaveBeenCalled();
    expect(session.disconnect).toHaveBeenCalledOnce();
    expect(deleted).toHaveBeenCalledOnce();
  });
  it("aborts on caller cancellation and timeout, then cleans up", async () => {
    for (const cancelled of [true, false]) {
      const { session, deleted } = fixture();
      vi.mocked(session.sendAndWait).mockImplementation(() => new Promise(() => { }));
      const controller = new AbortController();
      const promise = executeSdkCall(
        session,
        "input",
        deleted,
        controller.signal,
        10,
      );
      if (cancelled) setTimeout(() => controller.abort(), 1);
      await expect(promise).rejects.toThrow(cancelled ? "cancelled" : "timed out");
      expect(session.abort).toHaveBeenCalled();
      expect(session.disconnect).toHaveBeenCalledOnce();
      expect(deleted).toHaveBeenCalledOnce();
    }
  });
  it("never sends after pre-cancellation", async () => {
    const { session, deleted } = fixture();
    const controller = new AbortController();
    controller.abort();

    await expect(executeSdkCall(
      session,
      "input",
      deleted,
      controller.signal,
    )).rejects.toThrow("cancelled before");
    expect(session.sendAndWait).not.toHaveBeenCalled();
  });
  it("aborts any model failure immediately rather than inviting a runtime retry", async () => {
    const { session, deleted } = fixture();
    vi.mocked(session.on).mockImplementation(handler => {
      vi.mocked(session.sendAndWait).mockImplementation(async () => {
        handler({ type: "model.call_failure", data: {} } as SessionEvent);
        throw new Error("model failed");
      });
      return () => { };
    });
    await expect(executeSdkCall(session, "input", deleted))
      .rejects.toThrow("model failed");
    expect(session.abort).toHaveBeenCalled();
  });
  it("returns successful content and reported usage", async () => {
    const { session, deleted } = fixture();
    vi.mocked(session.sendAndWait).mockResolvedValue({
      id: "event-1",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      type: "assistant.message",
      data: { messageId: "message-1", content: "response" },
    });

    await expect(executeSdkCall(session, "input", deleted))
      .resolves.toEqual({ content: "response", usage: undefined });
    expect(session.disconnect).toHaveBeenCalledOnce();
    expect(deleted).toHaveBeenCalledOnce();
  });
});
