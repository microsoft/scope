// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerRunCommands } from "./run.js";

interface MockResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

/** Captures the outgoing request that the `ky` engine handed to `fetch`. */
interface CapturedRequest {
  url: string;
  method: string;
  body: string;
}

let lastRequest: CapturedRequest | undefined;

function makeProgram(): Command {
  const program = new Command();
  registerRunCommands(program);
  return program;
}

function mockFetchWith(body: unknown): void {
  lastRequest = undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (req: Request) => {
      // `ky` calls `fetch(request, options)`; capture the request before it is consumed.
      lastRequest = { url: req.url, method: req.method, body: await req.text() };
      const response: MockResponse = {
        ok: true,
        status: 200,
        json: async () => body,
      };
      return response;
    }),
  );
}

async function runListAndCaptureOutput(args: string[] = []): Promise<string> {
  const lines: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    lines.push(parts.map(String).join(" "));
  });

  try {
    const program = makeProgram();
    await program.parseAsync(["run", "list", "-u", "http://localhost:3100", "--project", "proj-test", ...args], { from: "user" });
  } finally {
    logSpy.mockRestore();
  }

  return lines.join("\n");
}

describe("run list", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders table output for paginated API response", async () => {
    mockFetchWith({
      data: [
        {
          id: "req-paginated-1",
          workerType: "coder-acp-copilot",
          run: { status: "done", outcome: "succeeded" },
          experimentId: "experiment-12345678",
        },
      ],
      pageInfo: {
        hasNextPage: false,
        hasPreviousPage: false,
      },
    });

    const output = await runListAndCaptureOutput();
    expect(output).toContain("Found 1 request(s):");
    expect(output).toContain("req-paginated-1");
    expect(output).toContain("coder-acp-copilot");
    expect(output).toContain("done");
    expect(output).not.toContain('"data"');
    expect(lastRequest?.url).toContain("projectId=proj-test");
    expect(new URL(lastRequest!.url).searchParams.has("experimentEligible")).toBe(false);
  });

  it("combines attach eligibility with existing run-list filters", async () => {
    mockFetchWith({ data: [] });
    await runListAndCaptureOutput(["--experiment-eligible", "--status", "done", "--search", "A & B"]);
    expect(Object.fromEntries(new URL(lastRequest!.url).searchParams)).toEqual({
      experimentEligible: "true", status: "done", search: "A & B", projectId: "proj-test",
    });
  });

  it("forwards requested routing filters independently from model filters", async () => {
    mockFetchWith({
      data: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: false },
    });

    await runListAndCaptureOutput([
      "--routing-engine",
      "fusion",
      "--routing-tier",
      "high",
      "max",
    ]);

    const url = new URL(lastRequest!.url);
    expect(url.searchParams.getAll("routingEngine")).toEqual(["fusion"]);
    expect(url.searchParams.getAll("routingTier")).toEqual(["high", "max"]);
    expect(url.searchParams.has("model")).toBe(false);
  });

  it("renders table output for legacy array API response", async () => {
    mockFetchWith([
      {
        id: "req-array-1",
        workerType: "coder-acp-claude-code",
        run: { status: "running", outcome: "finished" },
        experimentId: "experiment-abcdef12",
      },
    ]);

    const output = await runListAndCaptureOutput();
    expect(output).toContain("Found 1 request(s):");
    expect(output).toContain("req-array-1");
    expect(output).toContain("coder-acp-claude-code");
    expect(output).toContain("running");
  });

  it("keeps json output machine-readable for paginated API response", async () => {
    mockFetchWith({
      data: [
        {
          id: "req-json-1",
          workerType: "coder-acp-copilot",
          run: { status: "done", outcome: "succeeded" },
          experimentId: "experiment-feedbeef",
        },
      ],
      pageInfo: {
        hasNextPage: false,
        hasPreviousPage: false,
      },
    });

    const output = await runListAndCaptureOutput(["-o", "json"]);
    expect(output).toContain('"id": "req-json-1"');
    expect(output).toContain('"workerType": "coder-acp-copilot"');
    expect(output).not.toContain("Found 1 request(s):");
  });

  it("keeps tsv output machine-readable for paginated API response", async () => {
    mockFetchWith({
      data: [
        {
          id: "req-tsv-1",
          workerType: "coder-acp-copilot",
          run: { status: "done", outcome: "succeeded" },
          experimentId: "experiment-11223344",
          submissionId: "batch-id-12345",
        },
      ],
      pageInfo: {
        hasNextPage: false,
        hasPreviousPage: false,
      },
    });

    const output = await runListAndCaptureOutput(["-o", "tsv", "--experiment-id", "experime", "--submission-id", "batch-id"]);
    expect(output).toContain(
      "req-tsv-1\tcoder-acp-copilot\tunknown\tunknown\tdone\texperime\tbatch-id"
    );
    expect(lastRequest?.url).toContain("experimentId=experime");
    expect(lastRequest?.url).toContain("submissionId=batch-id");
    expect(output).not.toContain("Found 1 request(s):");
  });

  it("keeps yaml output machine-readable for paginated API response", async () => {
    mockFetchWith({
      data: [
        {
          id: "req-yaml-1",
          workerType: "coder-acp-copilot",
          run: { status: "done", outcome: "succeeded" },
          experimentId: "experiment-a1b2c3d4",
        },
      ],
      pageInfo: {
        hasNextPage: false,
        hasPreviousPage: false,
      },
    });

    const output = await runListAndCaptureOutput(["-o", "yaml"]);
    expect(output).toContain("- id: req-yaml-1");
    expect(output).toContain("workerType: coder-acp-copilot");
    expect(output).toContain("status: done");
    expect(output).not.toContain("Found 1 request(s):");
  });
});

describe("run download-batch", () => {
  it("uses the project-scoped legacy filter and archives the returned request IDs", async () => {
    const calls: CapturedRequest[] = [];
    vi.stubGlobal("fetch", vi.fn(async (req: Request) => {
      calls.push({ method: req.method, url: req.url, body: await req.text() });
      return req.method === "GET"
        ? Response.json({ data: [{ _id: "request-1" }, { _id: "request-2" }], cursors: { next: null } })
        : new Response("mock archive");
    }));
    const output = join(process.cwd(), `.scope-archive-test-${process.pid}.tar.gz`);
    try {
      await makeProgram().parseAsync(["run", "download-batch", "--submission-id", "legacy", "--project", "p", "--output", output, "-u", "http://localhost:3100"], { from: "user" });
      expect(Object.fromEntries(new URL(calls[0].url).searchParams)).toEqual({ submissionId: "legacy", projectId: "p", limit: "100" });
      expect(JSON.parse(calls[1].body)).toEqual({ ids: ["request-1", "request-2"] });
    } finally {
      rmSync(output, { force: true });
      vi.unstubAllGlobals();
    }
  });
});

describe("run submit", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function captureSubmit(): { url: string; body: Record<string, unknown> } {
    if (!lastRequest) throw new Error("No request was captured");
    return { url: lastRequest.url, body: JSON.parse(lastRequest.body) as Record<string, unknown> };
  }

  it("includes agentsMd in the submit body", async () => {
    mockFetchWith({ id: "req-submit-1", workerType: "coder-acp-copilot", status: "queued" });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const program = makeProgram();
      await program.parseAsync(
        [
          "run", "submit",
          "-m", "do the thing",
          "--worker", "dynamic-worker",
          "--agents-md", "# Be helpful",
          "--no-stream",
          "-u", "http://localhost:3100",
          "--project", "proj-test",
        ],
        { from: "user" },
      );
    } finally {
      logSpy.mockRestore();
    }

    const { url, body } = captureSubmit();
    expect(url).toContain("/api/v1/requests?worker=dynamic-worker");
    expect(url).toContain("projectId=proj-test");
    expect(body.agentsMd).toBe("# Be helpful");
  });

  it("submits a dedicated Fusion routing object", async () => {
    mockFetchWith({
      id: "req-routing",
      workerType: "coder-acp-copilot",
      status: "queued",
    });
    vi.spyOn(console, "log").mockImplementation(() => {});

    await makeProgram().parseAsync(
      [
        "run",
        "submit",
        "-m",
        "route this task",
        "--worker",
        "coder-acp-copilot",
        "--routing-tier",
        "max",
        "--no-stream",
        "-u",
        "http://localhost:3100",
        "--project",
        "proj-test",
      ],
      { from: "user" }
    );

    expect(JSON.parse(lastRequest!.body)).toMatchObject({
      modelRouting: { engine: "fusion", tier: "max" },
    });
    expect(JSON.parse(lastRequest!.body)).not.toHaveProperty("model");
  });

  it("omits agentsMd when not provided", async () => {
    mockFetchWith({ id: "req-submit-2", workerType: "coder-acp-copilot", status: "queued" });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const program = makeProgram();
      await program.parseAsync(
        ["run", "submit", "-m", "plain task", "--worker", "dynamic-worker", "--no-stream", "-u", "http://localhost:3100", "--project", "proj-test"],
        { from: "user" },
      );
    } finally {
      logSpy.mockRestore();
    }

    const { body } = captureSubmit();
    expect(body).not.toHaveProperty("agentsMd");
  });


  it("warns on deprecated multi-request composition", async () => {
    mockFetchWith({
      ids: ["req-submit-3", "req-submit-4"],
      submissionId: "legacy-batch-3",
      count: 2,
      status: "queued",
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await makeProgram().parseAsync(
      [
        "run", "submit",
        "-m", "repeat task",
        "--worker", "dynamic-worker",
        "--count", "2",
        "--no-stream",
        "-u", "http://localhost:3100",
        "--project", "proj-test",
      ],
      { from: "user" },
    );

    expect(warnSpy).toHaveBeenCalledOnce();
    expect(logSpy.mock.calls.flat().join(" ")).toContain("legacy-batch-3");
    expect(warnSpy.mock.calls.flat().join(" ")).toContain(
      "legacy-request-composition",
    );
  });

  it("does not warn for an ordinary single request", async () => {
    mockFetchWith({
      id: "req-submit-5",
      workerType: "coder-acp-copilot",
      status: "queued",
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await makeProgram().parseAsync(
      [
        "run", "submit",
        "-m", "single task",
        "--worker", "dynamic-worker",
        "--count", "1",
        "--no-stream",
        "-u", "http://localhost:3100",
        "--project", "proj-test",
      ],
      { from: "user" },
    );

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("sends profile references without profile-managed overrides", async () => {
    mockFetchWith({
      ids: ["req-base", "req-variation"],
      count: 2,
      variationCount: 2,
      status: "pending",
      variations: [],
    });

    // Exercise the file-based variation input used by the real CLI command.
    const tempDir = mkdtempSync(join(tmpdir(), "scope-profile-variations-"));
    const variationsPath = join(tempDir, "variations.json");
    writeFileSync(variationsPath, JSON.stringify(["comparison-profile@1"]));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const program = makeProgram();
      await program.parseAsync(
        [
          "run", "submit",
          "--message", "Compare profiles",
          "--max-iterations", "1",
          "--profile", "baseline-profile@1",
          "--profile-variations-file", variationsPath,
          "--no-stream",
          "-u", "http://localhost:3100",
          "--project", "proj-test",
        ],
        { from: "user" },
      );
    } finally {
      logSpy.mockRestore();
      rmSync(tempDir, { recursive: true, force: true });
    }

    // The thin client sends run-wide inputs and profile references, leaving
    // profile-managed configuration for the API to resolve.
    const { url, body } = captureSubmit();
    expect(url).toBe("http://localhost:3100/api/v1/requests?projectId=proj-test");
    expect(body).toEqual({
      scenario: { task: "Compare profiles", criteria: [] },
      maxIterations: 1,
      profileId: "baseline-profile@1",
      profileVariations: ["comparison-profile@1"],
    });
  });

  it("rejects profile-managed options before submitting variations", async () => {
    mockFetchWith({});

    // Combine representative profile-managed flags with a real variations file
    // to verify local validation of the conflicting CLI contract.
    const tempDir = mkdtempSync(join(tmpdir(), "scope-profile-variations-"));
    const variationsPath = join(tempDir, "variations.json");
    writeFileSync(variationsPath, JSON.stringify(["comparison-profile@1"]));
    const errorLines: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      errorLines.push(parts.map(String).join(" "));
    });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code}) called`);
    }) as never);

    try {
      const program = makeProgram();
      await expect(program.parseAsync(
        [
          "run", "submit",
          "--message", "Compare profiles",
          "--profile", "baseline-profile@1",
          "--profile-variations-file", variationsPath,
          "--model", "gpt-5.6-sol",
          "--resources", "github-simulator@r1",
          "--no-stream",
          "-u", "http://localhost:3100",
          "--project", "proj-test",
        ],
        { from: "user" },
      )).rejects.toThrow("process.exit(1) called");
    } finally {
      errSpy.mockRestore();
      exitSpy.mockRestore();
      rmSync(tempDir, { recursive: true, force: true });
    }

    // Invalid profile-managed overrides must fail before any network request.
    expect(lastRequest).toBeUndefined();
    expect(errorLines.join("\n")).toContain("--model, --resources cannot be used with --profile-variations-file");
  });
});

describe("run retry", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders attempt number when API returns it as a number (regression: styleText rejects non-strings)", async () => {
    mockFetchWith({
      requestId: "req-retry-1",
      runId: "run-retry-1",
      attemptNumber: 8,
    });

    const lines: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      lines.push(parts.map(String).join(" "));
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code}) called`);
    }) as never);

    try {
      const program = makeProgram();
      await program.parseAsync(
        ["run", "retry", "-i", "req-retry-1", "-u", "http://localhost:3100"],
        { from: "user" },
      );
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      exitSpy.mockRestore();
    }

    expect(exitSpy).not.toHaveBeenCalled();
    const output = lines.join("\n");
    expect(output).toContain("Retry started");
    expect(output).toContain("Attempt:");
    expect(output).toContain("8");
  });

  it("sends force=true when --force is provided", async () => {
    mockFetchWith({
      requestId: "req-retry-force",
      runId: "run-retry-force",
      attemptNumber: 2,
    });

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code}) called`);
    }) as never);

    try {
      const program = makeProgram();
      await program.parseAsync(
        ["run", "retry", "-i", "req-retry-force", "--force", "-u", "http://localhost:3100"],
        { from: "user" },
      );
    } finally {
      errSpy.mockRestore();
      exitSpy.mockRestore();
    }

    expect(exitSpy).not.toHaveBeenCalled();
    expect(lastRequest?.url).toBe("http://localhost:3100/api/v1/requests/req-retry-force/retry");
    expect(lastRequest?.method).toBe("POST");
    expect(lastRequest?.body).toBe(JSON.stringify({ force: true }));
  });
});

describe("run submit gates", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends parsed gates in the request body", async () => {
    mockFetchWith({
      id: "req-gates-1",
      workerType: "coder-acp-copilot",
      mode: "multi-turn",
      status: "queued",
    });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code}) called`);
    }) as never);

    try {
      const program = makeProgram();
      await program.parseAsync([
        "run",
        "submit",
        "--message",
        "Implement the task",
        "--worker",
        "dynamic-worker",
        "--max-iterations",
        "3",
        "--gates",
        JSON.stringify([
          { gate: "select", criteria: ["implements_task"] },
          { gate: "build", promptId: "build-prompt", criteria: [], maxIterations: 1 },
        ]),
        "--no-stream",
        "-u",
        "http://localhost:3100",
        "--project",
        "proj-test",
      ], { from: "user" });
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      exitSpy.mockRestore();
    }

    expect(exitSpy).not.toHaveBeenCalled();
    expect(lastRequest?.url).toBe("http://localhost:3100/api/v1/requests?worker=dynamic-worker&projectId=proj-test");
    expect(lastRequest?.method).toBe("POST");
    expect(lastRequest?.body).toBe(
      JSON.stringify({
        scenario: { task: "Implement the task", criteria: [] },
        maxIterations: 3,
        gates: [
          { gate: "select", criteria: ["implements_task"] },
          { gate: "build", promptId: "build-prompt", criteria: [], maxIterations: 1 },
        ],
      }),
    );
  });
});

describe("run submit codebase", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends codebase in the request body", async () => {
    mockFetchWith({
      id: "req-codebase-1",
      workerType: "coder-acp-copilot",
      mode: "one-shot",
      status: "queued",
    });

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code}) called`);
    }) as never);

    try {
      const program = makeProgram();
      await program.parseAsync([
        "run",
        "submit",
        "--message",
        "Implement the task",
        "--worker",
        "dynamic-worker",
        "--codebase",
        "scope-core@r3",
        "--no-stream",
        "-u",
        "http://localhost:3100",
        "--project",
        "proj-test",
      ], { from: "user" });
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      exitSpy.mockRestore();
    }

    expect(exitSpy).not.toHaveBeenCalled();
    expect(lastRequest?.url).toBe("http://localhost:3100/api/v1/requests?worker=dynamic-worker&projectId=proj-test");
    expect(lastRequest?.method).toBe("POST");
    expect(lastRequest?.body).toBe(
      JSON.stringify({
        scenario: { task: "Implement the task", criteria: [] },
        codebase: "scope-core@r3",
      }),
    );
  });
});
