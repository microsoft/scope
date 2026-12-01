// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface MockClient {
  start: ReturnType<typeof vi.fn>;
  ping: ReturnType<typeof vi.fn>;
  listModels: ReturnType<typeof vi.fn>;
  createSession: ReturnType<typeof vi.fn>;
  deleteSession: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  forceStop: ReturnType<typeof vi.fn>;
}

const mocks = vi.hoisted(() => ({
  clientOptions: [] as Array<Record<string, unknown>>,
  clients: [] as MockClient[],
  mkdir: vi.fn(),
  mkdtemp: vi.fn(),
  rm: vi.fn(),
  ping: vi.fn(),
  models: [{ id: "test-default-model", name: "Test Default", capabilities: {} }],
  sessionFactory: vi.fn(),
}));

interface MockSession {
  sessionId: string;
  on: ReturnType<typeof vi.fn>;
  sendAndWait: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

vi.mock("@github/copilot-sdk", () => ({
  CopilotClient: class implements MockClient {
    start = vi.fn(async () => undefined);
    ping = vi.fn((message: string) => mocks.ping(message));
    listModels = vi.fn(async () => mocks.models);
    createSession = vi.fn((options: Record<string, unknown>) =>
      mocks.sessionFactory(options),
    );
    deleteSession = vi.fn(async () => undefined);
    stop = vi.fn(async () => []);
    forceStop = vi.fn(async () => undefined);

    constructor(options: Record<string, unknown>) {
      mocks.clientOptions.push(options);
      mocks.clients.push(this);
    }
  },
}));

vi.mock("node:fs/promises", () => ({
  mkdir: mocks.mkdir,
  mkdtemp: mocks.mkdtemp,
  rm: mocks.rm,
}));

vi.mock("node:os", () => ({
  tmpdir: () => "/scope-tests",
}));

vi.mock("shared", async () => ({
  TokenManagerClient: class {},
  withRetry: (await import("shared/retry")).withRetry,
}));

import {
  CopilotCredentialUnavailableError,
  PortalCopilotClientPool,
} from "./copilot-client-pool.js";

const pools: PortalCopilotClientPool[] = [];
let sessionNumber = 0;

function makeSession(overrides: Partial<MockSession> = {}): MockSession {
  const sessionId = `session-${++sessionNumber}`;
  return {
    sessionId,
    on: vi.fn(() => vi.fn()),
    sendAndWait: vi.fn(async () => ({
      data: { content: `response-${sessionId}` },
    })),
    abort: vi.fn(async () => undefined),
    disconnect: vi.fn(async () => undefined),
    ...overrides,
  };
}

function makePool(acquireToken = vi.fn(async () => "copilot-token")): PortalCopilotClientPool {
  const pool = new PortalCopilotClientPool({ acquireToken });
  pools.push(pool);
  return pool;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function complete(pool: PortalCopilotClientPool, suffix = ""): Promise<string> {
  return pool.complete({
    systemPrompt: `system${suffix}`,
    userPrompt: `user${suffix}`,
    model: "test-model",
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.clientOptions.length = 0;
  mocks.clients.length = 0;
  mocks.models = [
    { id: "test-default-model", name: "Test Default", capabilities: {} },
    { id: "test-model", name: "Test Override", capabilities: {} },
  ];
  pools.length = 0;
  sessionNumber = 0;
  vi.stubEnv("PORTAL_COPILOT_POOL_SIZE", "1");
  vi.stubEnv("PATH", "/usr/bin");
  vi.stubEnv("LANG", "en_US.UTF-8");
  vi.stubEnv("HOME", "/sensitive/home");
  vi.stubEnv("GITHUB_TOKEN", "must-not-leak");
  mocks.mkdtemp.mockResolvedValue("/scope-tests/runtime");
  mocks.mkdir.mockResolvedValue(undefined);
  mocks.rm.mockResolvedValue(undefined);
  mocks.ping.mockResolvedValue({ message: "pong" });
  mocks.sessionFactory.mockImplementation(() => makeSession());
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.allSettled(pools.map((pool) => pool.shutdown()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("PortalCopilotClientPool", () => {
  it("rejects an unsupported override before inference and reuses the cached catalog", async () => {
    mocks.models.push({ id: "gpt-5.4-mini", name: "Preferred default", capabilities: {} });
    const pool = makePool();
    const request = { systemPrompt: "system", userPrompt: "prompt" };

    // Transport-like text in a model name is still a configuration error.
    await expect(pool.complete({ ...request, model: "connection ETIMEDOUT" })).rejects.toThrow(
      'Unsupported Copilot model "connection ETIMEDOUT"',
    );
    expect(mocks.sessionFactory).not.toHaveBeenCalled();
    await pool.complete(request);
    expect(mocks.clients).toHaveLength(1);
    expect(mocks.clients[0].listModels).toHaveBeenCalledOnce();
    expect(mocks.sessionFactory).toHaveBeenCalledWith(expect.objectContaining({ model: "gpt-5.4-mini" }));
  });

  it.each(["Unauthorized", "Forbidden", "invalid token", "not entitled"])(
    "retires a client on '%s' without credential fallback, then acquires a fresh token",
    async (message) => {
      const acquire = vi.fn().mockResolvedValueOnce("revoked").mockResolvedValueOnce("rotated");
      const session = makeSession({
        sendAndWait: vi.fn().mockRejectedValue(new Error(message)),
      });
      mocks.sessionFactory.mockResolvedValueOnce(session);
      const pool = makePool(acquire);

      await expect(complete(pool)).rejects.toThrow(`Copilot SDK request failed: ${message}`);
      expect(mocks.clients[0].forceStop).toHaveBeenCalledOnce();
      expect(mocks.clients[0].ping).not.toHaveBeenCalledWith("scope-portal-ai-health");
      await expect(complete(pool)).resolves.toBe("response-session-2");
      expect(mocks.clientOptions.map((options) => options.gitHubToken)).toEqual(["revoked", "rotated"]);
    },
  );

  it("does not turn a retry's startup failure into permission to switch providers", async () => {
    vi.useFakeTimers();
    const acquire = vi.fn().mockResolvedValueOnce("first").mockRejectedValueOnce(new Error("no key"));
    const session = makeSession({
      sendAndWait: vi.fn().mockRejectedValue(new Error("connection lost: ECONNRESET")),
    });
    mocks.sessionFactory.mockResolvedValueOnce(session);
    const failed = expect(complete(makePool(acquire))).rejects.toThrow(
      "Copilot SDK request failed: No Copilot SDK credential",
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await failed;
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(session.sendAndWait).toHaveBeenCalledOnce();
  });

  it("fails a hung create on time and never sends on a late-created session", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PORTAL_COPILOT_REQUEST_TIMEOUT_MS", "40");
    const creation = deferred<MockSession>();
    const teardown = deferred<void>();
    mocks.sessionFactory.mockReturnValueOnce(creation.promise);
    const pool = makePool();

    // Keep teardown outstanding past the deadline to distinguish rejection
    // of the caller from retirement of its lease.
    const failed = expect(complete(pool)).rejects.toThrow("response deadline exceeded (40ms)");
    await vi.advanceTimersByTimeAsync(0);
    mocks.clients[0].forceStop.mockReturnValueOnce(teardown.promise);
    await vi.advanceTimersByTimeAsync(40);
    await failed;
    expect(pool.stats().used).toBe(1);

    const next = complete(pool);
    const late = makeSession();
    creation.resolve(late);
    await vi.advanceTimersByTimeAsync(1);
    expect(late.sendAndWait).not.toHaveBeenCalled();
    expect(mocks.clients).toHaveLength(1);

    teardown.resolve();
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toBe("response-session-2");
    expect(mocks.clients).toHaveLength(2);
    expect(mocks.clients[0].ping).not.toHaveBeenCalledWith("scope-portal-ai-health");
  });

  it("uses one response budget across creation and the entire send, even before acknowledgement", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PORTAL_COPILOT_REQUEST_TIMEOUT_MS", "40");
    const creation = deferred<MockSession>();
    const ack = deferred<{ data: { content: string } }>();
    const session = makeSession({ sendAndWait: vi.fn(() => ack.promise) });
    mocks.sessionFactory.mockReturnValueOnce(creation.promise);
    const pool = makePool();

    const failed = expect(complete(pool)).rejects.toThrow("response deadline exceeded");
    await vi.advanceTimersByTimeAsync(30);
    creation.resolve(session);
    await vi.advanceTimersByTimeAsync(9);
    expect(session.sendAndWait).toHaveBeenCalledOnce();
    expect(mocks.clients[0].forceStop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await failed;

    // A reply from the expired operation cannot release the old lease twice
    // or make it available for a new prompt.
    ack.resolve({ data: { content: "too late" } });
    const next = complete(pool);
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toBe("response-session-2");
    expect(mocks.clients[0].forceStop).toHaveBeenCalledOnce();
    expect(mocks.clients[0].createSession).toHaveBeenCalledOnce();
    expect(mocks.clients[1].createSession).toHaveBeenCalledOnce();
  });

  it("does not spend the response budget while waiting for a lease", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PORTAL_COPILOT_REQUEST_TIMEOUT_MS", "40");
    const firstLease = deferred<MockSession>();
    const secondLease = deferred<MockSession>();
    mocks.sessionFactory.mockReturnValueOnce(firstLease.promise).mockReturnValueOnce(secondLease.promise);
    const pool = makePool();

    const first = complete(pool);
    const second = complete(pool);
    await vi.advanceTimersByTimeAsync(35);
    expect(pool.stats().pendingAcquires).toBe(1);
    firstLease.resolve(makeSession());
    await first;

    // At 70 ms wall time the second request has used only 35 ms of its lease.
    await vi.advanceTimersByTimeAsync(35);
    secondLease.resolve(makeSession());
    await expect(second).resolves.toBe("response-session-2");
    expect(mocks.clients[0].forceStop).not.toHaveBeenCalled();
  });

  it("fails a queued request at its first acquisition deadline", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PORTAL_COPILOT_ACQUIRE_TIMEOUT_MS", "40");
    const hold = deferred<MockSession>();
    mocks.sessionFactory.mockReturnValueOnce(hold.promise);
    const pool = makePool();

    // Keep the sole lease occupied; a retry would still be waiting at 40 ms.
    const first = complete(pool);
    await vi.advanceTimersByTimeAsync(0);
    const second = expect(complete(pool)).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(40);
    await second;
    expect(pool.stats().pendingAcquires).toBe(0);
    hold.resolve(makeSession());
    await first;
  });

  it("does not retry the SDK's session.idle deadline", async () => {
    const session = makeSession({
      sendAndWait: vi.fn().mockRejectedValue(new Error("Timeout after 300000ms waiting for session.idle")),
    });
    mocks.sessionFactory.mockResolvedValueOnce(session);
    const pool = makePool();
    await expect(complete(pool)).rejects.toThrow("waiting for session.idle");
    expect(mocks.sessionFactory).toHaveBeenCalledOnce();
  });

  it("still retries transport timeouts, but at most twice", async () => {
    vi.useFakeTimers();
    mocks.sessionFactory.mockRejectedValue(new Error("connect ETIMEDOUT"));
    const pool = makePool();
    const failed = expect(complete(pool)).rejects.toThrow("ETIMEDOUT");
    await vi.advanceTimersByTimeAsync(20_000);
    await failed;
    expect(mocks.sessionFactory).toHaveBeenCalledTimes(3);
  });

  it("starts an empty, sanitized runtime and creates a tool-free denied-permission session", async () => {
    const pool = makePool();

    await expect(complete(pool)).resolves.toBe("response-session-1");

    expect(mocks.clientOptions).toHaveLength(1);
    expect(mocks.clientOptions[0]).toMatchObject({
      connection: { kind: "stdio", path: expect.stringMatching(/[/\\]@github[/\\]copilot[/\\]index\.js$/) },
      gitHubToken: "copilot-token",
      useLoggedInUser: false,
      mode: "empty",
      enableRemoteSessions: false,
      env: {
        PATH: "/usr/bin",
        LANG: "en_US.UTF-8",
      },
    });
    expect(mocks.clientOptions[0].env).not.toHaveProperty("HOME");
    expect(mocks.clientOptions[0].env).not.toHaveProperty("GITHUB_TOKEN");

    const sessionOptions = mocks.clients[0].createSession.mock.calls[0][0];
    expect(sessionOptions).toMatchObject({
      model: "test-model",
      availableTools: [],
      excludedTools: ["builtin:*", "mcp:*"],
      tools: [],
      mcpServers: {},
      skillDirectories: [],
      customAgents: [],
      enableConfigDiscovery: false,
      skipCustomInstructions: true,
      requestExtensions: false,
      enableMcpApps: false,
    });
    expect(
      (sessionOptions.onPermissionRequest as () => unknown)(),
    ).toEqual({
      kind: "reject",
      feedback: "Portal AI completions do not permit tool execution.",
    });

    const session = await mocks.clients[0].createSession.mock.results[0].value;
    expect(session.disconnect).toHaveBeenCalledOnce();
    expect(mocks.clients[0].deleteSession).toHaveBeenCalledWith(session.sessionId);
  });

  it("does not release a resource for bounded reuse until its health ping succeeds", async () => {
    let releaseHealthPing: (() => void) | undefined;
    const healthGate = new Promise<void>((resolve) => {
      releaseHealthPing = resolve;
    });
    mocks.ping.mockImplementation(async (message: string) => {
      if (message === "scope-portal-ai-health") await healthGate;
      return { message: "pong" };
    });
    const pool = makePool();

    const first = complete(pool, "-first");
    await vi.waitFor(() => {
      expect(mocks.ping).toHaveBeenCalledWith("scope-portal-ai-health");
    });

    const second = complete(pool, "-second");
    await Promise.resolve();
    expect(mocks.clients).toHaveLength(1);
    expect(mocks.clients[0].createSession).toHaveBeenCalledTimes(1);

    releaseHealthPing?.();
    await expect(Promise.all([first, second])).resolves.toEqual([
      "response-session-1",
      "response-session-2",
    ]);
    expect(mocks.clients).toHaveLength(1);
    expect(mocks.clients[0].createSession).toHaveBeenCalledTimes(2);
  });

  it("invalidates the pooled client when session cleanup fails", async () => {
    const failedCleanupSession = makeSession({
      disconnect: vi.fn(async () => {
        throw new Error("disconnect failed");
      }),
    });
    mocks.sessionFactory
      .mockResolvedValueOnce(failedCleanupSession)
      .mockImplementation(() => makeSession());
    const pool = makePool();

    await expect(complete(pool, "-first")).resolves.toBe(
      `response-${failedCleanupSession.sessionId}`,
    );
    await expect(complete(pool, "-second")).resolves.toBe("response-session-2");

    expect(mocks.clients).toHaveLength(2);
    expect(mocks.clients[0].forceStop).toHaveBeenCalledOnce();
    expect(mocks.clients[1].createSession).toHaveBeenCalledOnce();
  });

  it("drains resources on shutdown and rejects subsequent completions", async () => {
    const pool = makePool();
    await complete(pool);

    await pool.shutdown();

    expect(mocks.clients[0].forceStop).toHaveBeenCalledOnce();
    expect(mocks.clients[0].stop).not.toHaveBeenCalled();
    expect(mocks.rm).toHaveBeenCalledWith(
      "/scope-tests/runtime",
      { recursive: true, force: true },
    );
    expect(pool.stats()).toEqual({
      used: 0,
      free: 0,
      pendingAcquires: 0,
      pendingCreates: 0,
      resources: 0,
      resourcesCreated: 1,
      sessionsCreated: 1,
      sessionsDeleted: 1,
    });

    await expect(complete(pool)).rejects.toThrow(
      "Copilot SDK pool is shutting down",
    );
  });

  it("force-retires an idle runtime once, then creates a replacement on demand", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PORTAL_COPILOT_IDLE_TIMEOUT_MS", "500");
    const pool = makePool();
    await complete(pool);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pool.stats().resources).toBe(0);
    expect(mocks.clients[0].forceStop).toHaveBeenCalledOnce();
    expect(mocks.clients[0].stop).not.toHaveBeenCalled();

    await complete(pool);
    expect(mocks.clients).toHaveLength(2);
    expect(mocks.clients[1].createSession).toHaveBeenCalledOnce();
  });

  it("treats an account with no Copilot models as an unavailable credential", async () => {
    mocks.models = [];
    const pool = makePool();

    await expect(complete(pool)).rejects.toBeInstanceOf(
      CopilotCredentialUnavailableError,
    );
    expect(mocks.clients[0].forceStop).toHaveBeenCalledOnce();
    expect(mocks.rm).toHaveBeenCalledWith(
      "/scope-tests/runtime",
      { recursive: true, force: true },
    );
  });

  it("reports failed exit confirmation and never spends the quarantined process slot", async () => {
    const pool = makePool();
    await complete(pool);
    const client = mocks.clients[0];
    client.forceStop.mockRejectedValueOnce(new Error("ETIMEDOUT waiting for exit"));
    mocks.sessionFactory.mockRejectedValueOnce(new Error("Unauthorized"));

    await expect(complete(pool)).rejects.toThrow("Copilot runtime quarantined: ETIMEDOUT waiting for exit");
    expect(mocks.rm).not.toHaveBeenCalled();
    expect(pool.stats().resources).toBe(1);
    await expect(complete(pool)).rejects.toThrow("capacity quarantined");
    await expect(pool.shutdown()).rejects.toThrow("Copilot runtime quarantined");
    expect(mocks.clients).toHaveLength(1);
    expect(client.createSession).toHaveBeenCalledTimes(2);
    expect(client.forceStop).toHaveBeenCalledOnce();
    expect(client.stop).not.toHaveBeenCalled();
  });
});
