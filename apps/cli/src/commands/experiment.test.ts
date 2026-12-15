// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { fileURLToPath } from "node:url";
import { registerExperimentCommands } from "./experiment.js";
import { registerRunCommands } from "./run.js";

interface CapturedRequest {
  url: string;
  method: string;
  body: string;
}

const experiment = {
  experimentId: "experiment-1",
  projectId: "project-1",
  metadata: { name: "Experiment 1" },
  revision: {
    experimentRevisionId: "revision-1",
    revisionNumber: 1,
    memberCount: 0,
  },
  execution: {
    experimentExecutionId: "execution-1",
    attemptNumber: 1,
    readiness: "ready",
    requests: [],
    handlerProgress: {},
    blocking: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  readiness: "ready",
  blocking: [],
  createdRequestIds: [],
  createdAt: "2026-01-01T00:00:00.000Z",
};

const lifecycle = {
  operationId: "operation-1",
  phase: "deleting",
  stateVersion: 2,
  progress: {
    expectedRequests: 1,
    completedRequests: 0,
    expectedReports: 1,
    completedReports: 0,
  },
  blocking: [],
};

function makeProgram(program = new Command()): Command {
  registerExperimentCommands(program);
  registerRunCommands(program);
  return program;
}

function mockFetchWith(
  body: unknown,
  { lookup, status = 200 }: { lookup?: string; status?: number } = {},
): { requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (request: Request) => {
      requests.push({
        url: request.url,
        method: request.method,
        body: await request.text(),
      });
      if (request.method === "GET" && lookup !== undefined && new URL(request.url).searchParams.has("requestLimit")) {
        return Response.json({ revision: { experimentRevisionId: lookup } });
      }
      return Response.json(body, { status });
    }),
  );
  return { requests };
}

describe("experiment commands", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("does not expose tags or Judge Observations on Experiment creation", () => {
    const experimentCommand = makeProgram().commands.find(
      (command) => command.name() === "experiment",
    );
    const createCommand = experimentCommand?.commands.find(
      (command) => command.name() === "create",
    );

    expect(createCommand).toBeDefined();
    const options = createCommand?.options.map((option) => option.long);
    expect(options).not.toContain("--tags");
    expect(options).not.toContain("--observations");
  });

  it.each([
    { args: ["--taxonomy-ref", "catalog@r1"], mode: "empty", attached: 0, selection: { taxonomyRef: "catalog@r1" } },
    { args: ["--request-id", "one", "--request-id", "two"], mode: "attach", attached: 2, selection: { requestIds: ["one", "two"] } },
  ])("previews $mode creation without submitting new runs or reading the API", async ({ args, mode, attached, selection }) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await makeProgram().parseAsync(
      [
        "experiment",
        "create",
        "--name",
        "Nightly",
        ...args,
        "--dry-run",
        "--output",
        "json",
        "--project",
        "project-1",
        "--url",
        "http://localhost:3100",
      ],
      { from: "user" },
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(JSON.parse(String(log.mock.calls[0][0]))).toEqual({
      expandedRunCount: 0, attachedRequestCount: attached,
      body: { mode, metadata: { name: "Nightly" }, reportTemplateIds: [], ...selection },
    });
  });

  it.each([
    ["experiment", "create", "--name", "Nightly"],
    ["run", "submit", "--experiment", "exp", "--profile", "base@1", "-m", "Task"],
  ])("rejects the removed --preview flag on %s %s", async (...args) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const program = makeProgram(new Command().configureOutput({ writeErr: () => {} }).exitOverride());

    await expect(program.parseAsync([...args, "--project", "p", "--preview"], { from: "user" }))
      .rejects.toThrow("unknown option '--preview'");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { args: [], selections: {} },
    { args: ["--empty"], selections: {} },
    { args: ["--taxonomy-ref", "catalog@r1"], selections: { taxonomyRef: "catalog@r1" } },
  ])("sends explicit empty mode for an Experiment with $args", async ({ args, selections }) => {
    const { requests } = mockFetchWith({
      experiment,
      requestIds: [],
    });
    vi.spyOn(console, "log").mockImplementation(() => {});

    await makeProgram().parseAsync(
      [
        "experiment",
        "create",
        "--name",
        "Empty",
        ...args,
        "--project",
        "project-1",
        "--url",
        "http://localhost:3100",
      ],
      { from: "user" },
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "POST",
      body: JSON.stringify({
        mode: "empty",
        metadata: { name: "Empty" },
        reportTemplateIds: [],
        ...selections,
      }),
    });

    expect(requests[0]?.url).toBe(
      "http://localhost:3100/api/v1/experiments?projectId=project-1",
    );
  });

  it.each([
    ["create", "--name", "Old form", "--message", "Implement it"],
    ["create", "--name", "Old form", "--request-id", "one", "--profile", "p@1"],
    ["add", "exp", "--message", "Implement it"],
    ["move", "exp", "--request-id", "one", "--count", "2"],
  ])("rejects removed configuration on %s and points to run submit", async (...args) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const writeErr = vi.fn();
    const program = makeProgram(new Command().configureOutput({ writeErr }).exitOverride());
    await expect(program.parseAsync(["experiment", ...args], { from: "user" })).rejects.toThrow("unknown option");
    expect(writeErr.mock.calls.flat().join(" ")).toContain("scope run submit --experiment <id>");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("creates an experiment from existing standalone requests", async () => {
      const { requests } = mockFetchWith({
        experiment: {
          ...experiment,
          revision: { ...experiment.revision, memberCount: 2 },
        },
        requestIds: ["request-1", "request-2"],
      });
      vi.spyOn(console, "log").mockImplementation(() => {});

      await makeProgram().parseAsync(
        [
          "experiment",
          "create",
          "--name",
          "Existing",
          "--baseline",
          "legacy-version-id",
          "--request-id",
          "request-1",
          "--request-id",
          "request-2",
          "--project",
          "project-1",
          "--url",
          "http://localhost:3100",
        ],
        { from: "user" },
      );

      expect(requests[0]).toMatchObject({
        method: "POST",
        body: JSON.stringify({
          mode: "attach",
          metadata: { name: "Existing" },
          requestIds: ["request-1", "request-2"],
          reportTemplateIds: [],
          baseline: "legacy-version-id",
        }),
      });
  });

  it.each([
    ["add", "POST"],
    ["remove", "DELETE"],
  ])(
    "%s sends one complete membership revision request",
    async (command, method) => {
        const { requests } = mockFetchWith({
          experiment: {
            ...experiment,
            revision: {
              ...experiment.revision,
              experimentRevisionId: "revision-2",
              revisionNumber: 2,
            },
          },
          attachedRequestIds: command === "add" ? ["request-1", "request-2"] : [],
          detachedRequestIds:
            command === "remove" ? ["request-1", "request-2"] : [],
        });
        vi.spyOn(console, "log").mockImplementation(() => {});

        await makeProgram().parseAsync(
          [
            "experiment",
            command,
            "experiment-1",
            "--expected-revision",
            "revision-1",
            "--request-id",
            "request-1",
            "--request-id",
            "request-2",
            "--project",
            "project-1",
            "--url",
            "http://localhost:3100",
          ],
          { from: "user" },
        );

        expect(requests[0]).toMatchObject({
          method,
          body: JSON.stringify({
            expectedExperimentRevisionId: "revision-1",
            ...(command === "add" ? { mode: "attach" } : {}),
            requestIds: ["request-1", "request-2"],
          }),
        });
        expect(requests[0]?.url).toBe(
          "http://localhost:3100/api/v1/experiments/experiment-1/requests?projectId=project-1",
        );
    },
  );

  it("gets an exact project-scoped execution", async () => {
    const { requests } = mockFetchWith({ ...experiment.execution, requestCount: 21, requestOffset: 20,
      requests: [{ requestId: "last", runId: "old-attempt", status: "deleted" }] });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await makeProgram().parseAsync(
      [
        "experiment",
        "executions",
        "experiment-1",
        "execution-1",
        "--request-offset", "20", "--request-limit", "10",
        "--routing-engine", "fusion",
        "--routing-tier", "high", "max",
        "--output", "json",
        "--project",
        "project-1",
        "--url",
        "http://localhost:3100",
      ],
      { from: "user" },
    );

    expect(requests[0]?.url).toBe(
      "http://localhost:3100/api/v1/experiments/experiment-1/executions/execution-1?requestOffset=20&requestLimit=10&routingEngine=fusion&routingTier=high&routingTier=max&projectId=project-1",
    );
    expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject([{
      requestCount: 21, requestOffset: 20, requests: [{ requestId: "last", runId: "old-attempt" }],
    }]);
  });

  it.each([true, false])("run submit sends one native batch (explicit guard: %s)", async (explicit) => {
    const { requests } = mockFetchWith(
      { experiment, attachedRequestIds: ["new-1", "new-2"] }, { lookup: "looked-up" },
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const guard = explicit ? ["--expected-revision", "explicit"] : [];
    await makeProgram().parseAsync(["run", "submit", "--experiment", "exp", ...guard, "--count", "2",
      "--profile", "base@1", "--message", "Implement it", "--project", "p", "--url", "http://localhost:3100"], { from: "user" });

    // Neither route creates a standalone request; the entire unexpanded configuration has one guard.
    const base = "http://localhost:3100/api/v1/experiments/exp";
    expect(requests.map(r => [r.method, r.url])).toEqual([
      ...(explicit ? [] : [["GET", `${base}?requestLimit=0&projectId=p`]]),
      ["POST", `${base}/requests?projectId=p`],
    ]);
    expect(JSON.parse(requests.at(-1)!.body)).toEqual({
      mode: "create", expectedExperimentRevisionId: explicit ? "explicit" : "looked-up",
      requests: [{ scenario: { task: "Implement it", criteria: [] }, profileId: "base@1", count: 2 }],
    });
    expect(warn).not.toHaveBeenCalled();
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain("new-1, new-2");
    expect(output).toContain("revision-1");
    expect(output).not.toContain("Streaming logs");
  });

  it("previews a profile with an explicit worker in the native entry without resolving a revision", async () => {
    const { requests } = mockFetchWith({});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await makeProgram().parseAsync(["run", "submit", "--experiment", "exp", "--profile", "base@1", "--worker", "coder",
      "--message", "Implement it", "--count", "3", "--dry-run", "-o", "json", "--project", "p"], { from: "user" });
    expect(requests).toHaveLength(0);
    expect(JSON.parse(String(log.mock.calls[0][0]))).toEqual({
      experimentId: "exp", expandedRunCount: 3, revisionLookupAtSubmit: true,
      body: { mode: "create", requests: [{ scenario: { task: "Implement it", criteria: [] }, profileId: "base@1", workerType: "coder", count: 3 }] },
    });
  });

  it("previews and submits the same unexpanded profile batch and prints only newly created IDs", async () => {
    const requestIds = ["a", "b", "c", "d"];
    const { requests } = mockFetchWith({
      experiment: { ...experiment, execution: { ...experiment.execution, requests: [{ requestId: "older", runId: "attempt" }] } },
      attachedRequestIds: requestIds,
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const file = fileURLToPath(new URL("./__fixtures__/experiment-profiles.json", import.meta.url));
    const args = ["run", "submit", "--experiment", "exp", "--expected-revision", "exact", "--message", "Task",
      "--profile", "base@1", "--profile-variations-file", file, "--count", "2", "--agents-md", "Shared instructions",
      "--project", "p", "--url", "http://localhost:3100", "-o", "json"];

    // The preview can count four eventual requests but must not expand the two profiles itself.
    await makeProgram().parseAsync([...args, "--dry-run"], { from: "user" });
    const preview = JSON.parse(String(log.mock.calls[0][0])) as { expandedRunCount: number; body: unknown };
    expect(preview.expandedRunCount).toBe(4);
    expect(preview.body).toEqual({ expectedExperimentRevisionId: "exact", mode: "create", requests: [{
      scenario: { task: "Task", criteria: [] }, profileId: "base@1", profileVariations: ["comparison@2"],
      count: 2, agentsMd: "Shared instructions",
    }] });
    expect(requests).toHaveLength(0);

    log.mockClear();
    await makeProgram().parseAsync(args, { from: "user" });
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0].body)).toEqual(preview.body);
    expect(JSON.parse(log.mock.calls.flat().join("\n"))).toEqual({
      experimentId: "experiment-1", experimentRevisionId: "revision-1", experimentExecutionId: "execution-1", requestIds,
    });
  });

  it.each([
    { args: ["--experiment", "exp"], error: "--profile is required" },
    { args: ["--experiment", "exp", "--dry-run"], error: "--profile is required" },
    { args: ["--dry-run"], error: "--dry-run requires --experiment" },
    { args: ["--expected-revision", "explicit"], error: "--expected-revision requires --experiment" },
  ])("rejects $args before any guard lookup or standalone submission", async ({ args, error }) => {
    const { requests } = mockFetchWith({});
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("CLI exited"); });
    await expect(makeProgram().parseAsync(["run", "submit", ...args, "-m", "Task", "-w", "coder",
      "--project", "p", "--url", "http://localhost:3100"], { from: "user" })).rejects.toThrow("CLI exited");
    expect(stderr.mock.calls.flat().join(" ")).toContain(error);
    expect(requests).toEqual([]);
  });

  it.each([
    ["set-taxonomy", ["--taxonomy-ref", "catalog@r3"], { taxonomyRef: "catalog@r3" }],
    ["set-baseline", ["--baseline", "p@2"], { baseline: "p@2" }],
  ] as const)("sends %s with the revision guard", async (command, args, expected) => {
    const { requests } = mockFetchWith(experiment);
    vi.spyOn(console, "log").mockImplementation(() => {});
    await makeProgram().parseAsync(["experiment", command, "exp", "--expected-revision", "r2", ...args,
      "--project", "p", "--url", "http://localhost:3100"], { from: "user" });
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe("PUT");
    expect(JSON.parse(requests[0].body)).toEqual({ expectedExperimentRevisionId: "r2", ...expected });
  });

  it.each([
    ["set-baseline", ["--baseline", "p@2"], "baseline", "PUT", { baseline: "p@2" }],
    ["set-taxonomy", ["--taxonomy-ref", "catalog@r3"], "taxonomy", "PUT", { taxonomyRef: "catalog@r3" }],
    ["move", ["--request-id", "existing"], "requests", "POST", { mode: "attach", requestIds: ["existing"] }],
    ["remove", ["--request-id", "existing"], "requests", "DELETE", { requestIds: ["existing"] }],
  ] as const)("reads the current Experiment revision only once for %s", async (command, args, suffix, method, intent) => {
    const { requests } = mockFetchWith(
      suffix === "requests" ? { experiment, attachedRequestIds: ["existing"], detachedRequestIds: ["existing"] } : experiment,
      { lookup: "current" },
    );
    vi.spyOn(console, "log").mockImplementation(() => {});
    await makeProgram().parseAsync(["experiment", command, "exp", ...args,
      "--project", "p", "--url", "http://localhost:3100"], { from: "user" });

    const base = "http://localhost:3100/api/v1/experiments/exp";
    expect(requests.map(r => [r.method, r.url])).toEqual([
      ["GET", `${base}?requestLimit=0&projectId=p`], [method, `${base}/${suffix}?projectId=p`],
    ]);
    expect(JSON.parse(requests[1].body)).toEqual({ expectedExperimentRevisionId: "current", ...intent });
  });

  it.each([
    { submit: true, explicit: true }, { submit: true, explicit: false },
    { submit: false, explicit: true }, { submit: false, explicit: false },
  ])("never refreshes or retries a 409 (submit: $submit, explicit: $explicit)", async ({ submit, explicit }) => {
    const { requests } = mockFetchWith({ error: "Experiment revision changed" }, { lookup: "stale", status: 409 });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("CLI exited"); });
    const command = submit ? ["run", "submit", "--experiment", "exp", "--profile", "base@1", "-m", "Task"]
      : ["experiment", "set-baseline", "exp", "--baseline", "base@1"];
    const result = makeProgram().parseAsync([...command, ...(explicit ? ["--expected-revision", "stale"] : []),
      "--project", "p", "--url", "http://localhost:3100"], { from: "user" });
    if (submit) await expect(result).rejects.toThrow("CLI exited");
    else { await result; expect(process.exitCode).toBe(1); }

    // A competing edit after a successful read must not turn into a second write with a fresh guard.
    expect(requests.map(r => r.method)).toEqual([...(explicit ? [] : ["GET"]), submit ? "POST" : "PUT"]);
    expect(JSON.parse(requests.at(-1)!.body).expectedExperimentRevisionId).toBe("stale");
    expect(error.mock.calls.flat().join("\n")).toContain("HTTP 409 Conflict: Experiment revision changed");
  });

  it.each([true, false])("forwards baseline-option filters as a single scoped read (explicit guard: %s)", async explicit => {
    const row = { profileId: "p1", profileVersionId: "opaque", name: "Recorded A", version: 1, createdAt: "2025-03-01T04:30:00Z" };
    const page = { data: [row], total: 3, baseline: { profileId: "p2", profileVersionId: "outside-page" } };
    const { requests } = mockFetchWith(page, { lookup: "looked-up" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await makeProgram().parseAsync(["experiment", "baseline-options", "exp", "--search", "A & B",
      "--created-from", "2025-03-01", "--created-to", "2025-03-02", "--offset", "1", "--limit", "1",
      ...(explicit ? ["--expected-revision", "explicit"] : []), "-o", "json", "--project", "p", "--url", "http://localhost:3100",
    ], { from: "user" });

    // The API owns filtering and paging; the CLI does not discard the out-of-page baseline.
    const guard = explicit ? "explicit" : "looked-up";
    expect(requests.map(r => r.method)).toEqual(explicit ? ["GET"] : ["GET", "GET"]);
    const url = new URL(requests.at(-1)!.url);
    expect(url.pathname).toBe("/api/v1/experiments/exp/represented-profile-revisions");
    expect(Object.fromEntries(url.searchParams)).toEqual({ projectId: "p", expectedExperimentRevisionId: guard,
      search: "A & B", createdFrom: "2025-03-01", createdTo: "2025-03-02", offset: "1", limit: "1" });
    expect(JSON.parse(log.mock.calls.flat().join("\n"))).toEqual({ ...page, expectedExperimentRevisionId: guard });
  });

  it("can request current metadata without printing a non-advancing member cursor", async () => {
    const { requests } = mockFetchWith({
      ...experiment, execution: { ...experiment.execution, requestCount: 80, requestOffset: 0 },
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await makeProgram().parseAsync([
      "experiment", "get", "experiment-1", "--request-limit", "0", "--project", "p", "--url", "http://localhost:3100",
    ], { from: "user" });
    expect(new URL(requests[0].url).searchParams.get("requestLimit")).toBe("0");
    expect(log.mock.calls.flat().join(" ")).not.toContain("Next page:");
  });

  it("retries with the current execution identifier", async () => {
    const { requests } = mockFetchWith({
      experimentId: "experiment-1",
      experimentExecutionId: "execution-2",
      attemptNumber: 2,
      readiness: "ready",
      blockers: [],
    });
    vi.spyOn(console, "log").mockImplementation(() => {});

    await makeProgram().parseAsync(
      [
        "experiment",
        "retry",
        "experiment-1",
        "--execution",
        "execution-1",
        "--project",
        "project-1",
        "--url",
        "http://localhost:3100",
      ],
      { from: "user" },
    );

    expect(requests[0]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ experimentExecutionId: "execution-1" }),
    });
    expect(requests[0]?.url).toBe(
      "http://localhost:3100/api/v1/experiments/experiment-1/retry?projectId=project-1",
    );
  });

  it("starts deletion without polling when --no-wait is set", async () => {
    const { requests } = mockFetchWith(lifecycle);
    const output: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      output.push(parts.map(String).join(" "));
    });

    await makeProgram().parseAsync(
      [
        "experiment",
        "delete",
        "experiment-1",
        "--no-wait",
        "--output",
        "json",
        "--project",
        "project-1",
        "--url",
        "http://localhost:3100",
      ],
      { from: "user" },
    );

    expect(requests).toEqual([
      expect.objectContaining({
        method: "DELETE",
        url: "http://localhost:3100/api/v1/experiments/experiment-1?projectId=project-1",
      }),
    ]);
    expect(output.join("\n")).toContain('"phase": "deleting"');
  });

  it("returns pending restore progress without polling with --no-wait", async () => {
    const { requests } = mockFetchWith({ ...lifecycle, phase: "restoring" });
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    await makeProgram().parseAsync(
      ["experiment", "restore", "experiment-1", "--no-wait", "--project", "project-1", "--url", "http://localhost:3100", "--output", "json"],
      { from: "user" },
    );
    expect(requests).toHaveLength(1);
    expect(output.mock.calls.flat().join("\n")).toContain('"phase": "restoring"');
    expect(process.exitCode).not.toBe(1);
  });

  it("polls restore until completion returns the active resource", async () => {
    vi.useFakeTimers();
    const requests: CapturedRequest[] = [];
    const responses = [
      { ...lifecycle, phase: "restoring" },
      experiment,
    ];
    vi.stubGlobal("fetch", vi.fn(async (request: Request) => {
      requests.push({
        url: request.url,
        method: request.method,
        body: await request.text(),
      });
      return new Response(JSON.stringify(responses.shift()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }));
    vi.spyOn(console, "log").mockImplementation(() => {});

    const command = makeProgram().parseAsync(
      [
        "experiment",
        "restore",
        "experiment-1",
        "--project",
        "project-1",
        "--url",
        "http://localhost:3100",
      ],
      { from: "user" },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await command;
    vi.useRealTimers();

    expect(requests.map(({ method, url }) => ({ method, url }))).toEqual([
      {
        method: "POST",
        url: "http://localhost:3100/api/v1/experiments/experiment-1/restore?projectId=project-1",
      },
      {
        method: "GET",
        url: "http://localhost:3100/api/v1/experiments/experiment-1/lifecycle?projectId=project-1",
      },
    ]);
    expect(process.exitCode).not.toBe(1);
  });

  it.each([{ waitOptions: [] }, { waitOptions: ["--no-wait"] }])("returns immediately for a completed/no-op restore $waitOptions", async ({ waitOptions }) => {
    const { requests } = mockFetchWith(experiment);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    await makeProgram().parseAsync(
      ["experiment", "restore", "experiment-1", "--project", "project-1", "--url", "http://localhost:3100", "--output", "json", ...waitOptions],
      { from: "user" },
    );
    expect(requests).toHaveLength(1);
    expect(process.exitCode).not.toBe(1);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject([
      { experimentId: "experiment-1", readiness: "ready" },
    ]);
  });

  it.each(["deleting", "deleted", "restoring"])("displays %s without changing machine-readable readiness", async (phase) => {
    const resource = { ...experiment, readiness: "done", lifecycle: { ...lifecycle, phase } };
    mockFetchWith(resource);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    await makeProgram().parseAsync(["experiment", "get", "experiment-1", "--project", "project-1", "--url", "http://localhost:3100"], { from: "user" });
    expect(output.mock.calls.flat().join("\n")).toContain(phase);
    output.mockClear();
    await makeProgram().parseAsync(["experiment", "get", "experiment-1", "--project", "project-1", "--url", "http://localhost:3100", "--output", "json"], { from: "user" });
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject([{ readiness: "done" }]);
  });

  it("surfaces lifecycle blockers without polling", async () => {
    const { requests } = mockFetchWith({
      ...lifecycle,
      blocking: [{
        kind: "request",
        id: "request-1",
        reason: "missing",
      }],
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await makeProgram().parseAsync(
      [
        "experiment",
        "delete",
        "experiment-1",
        "--project",
        "project-1",
        "--url",
        "http://localhost:3100",
      ],
      { from: "user" },
    );

    expect(requests).toHaveLength(1);
    expect(error.mock.calls.flat().join("\n")).toContain(
      "request:request-1 missing",
    );
    expect(process.exitCode).toBe(1);
  });

  it("retrieves structured JSON for one exact experiment execution", async () => {
    const requests: CapturedRequest[] = [];
    vi.stubGlobal("fetch", vi.fn(async (request: Request) => {
      requests.push({
        url: request.url,
        method: request.method,
        body: await request.text(),
      });
      const structured = request.url.endsWith(
        "/structured?projectId=project-1",
      );
      return new Response(JSON.stringify(
        structured
          ? { meta: { experimentExecutionId: "execution-1" } }
          : [{
              id: "report-1",
              experimentId: "experiment-1",
              experimentExecutionId: "execution-1",
              status: "completed",
              createdAt: "2026-01-01T00:00:00.000Z",
            }],
      ), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }));
    const output: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk, _encoding, done) => {
      output.push(chunk.toString());
      done?.();
      return true;
    });

    await makeProgram().parseAsync(
      [
        "experiment",
        "reports",
        "experiment-1",
        "execution-1",
        "--report",
        "report-1",
        "--structured",
        "--project",
        "project-1",
        "--url",
        "http://localhost:3100",
      ],
      { from: "user" },
    );

    expect(requests.map((item) => item.url)).toEqual([
      "http://localhost:3100/api/v1/experiments/experiment-1/executions/execution-1/reports?projectId=project-1",
      "http://localhost:3100/api/v1/experiments/experiment-1/executions/execution-1/reports/report-1/structured?projectId=project-1",
    ]);
    expect(output.join("\n")).toContain(
      '"experimentExecutionId": "execution-1"',
    );
  });
});
