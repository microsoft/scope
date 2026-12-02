// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { registerReportCommands } from "./report.js";
import { registerReportTemplateCommands } from "./report-template.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

it("routes an exact template version through a root with a global version option", async () => {
  const fetch = vi.fn(async (_request: Request) => ({
    ok: true, status: 200, json: async () => ({ _id: "rtv/1" }),
  }));
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const program = new Command().version("1.2.3").exitOverride();
  registerReportTemplateCommands(program);
  await program.parseAsync(["report-template", "versions", "--id", "summary",
    "--version-id", "rtv/1", "--project", "p", "-o", "json", "-u", "http://localhost:3100"], { from: "user" });
  expect(fetch.mock.calls.map(([req]) => req.url)).toEqual([
    "http://localhost:3100/api/v1/report-templates/summary/versions/rtv%2F1?projectId=p",
  ]);
});

describe("report get", () => {
  it("downloads Structured JSON through the standard report-by-ID command", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (request: Request) => {
      urls.push(request.url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          meta: { schemaId: "scope.experiment-readout" },
        }),
      };
    }));
    const output: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      output.push(parts.map(String).join(" "));
    });
    const program = new Command();
    registerReportCommands(program);

    await program.parseAsync(
      [
        "report",
        "get",
        "-i",
        "report-1",
        "--structured",
        "-u",
        "http://localhost:3100",
      ],
      { from: "user" },
    );

    expect(urls).toEqual([
      "http://localhost:3100/api/v1/reports/report-1/structured",
    ]);
    expect(output.join("\n")).toContain('"schemaId": "scope.experiment-readout"');
  });

  it("renders experiment subject metadata through standard report retrieval", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        id: "report-1",
        experimentId: "experiment-1",
        experimentExecutionId: "execution-1",
        status: "completed",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    })));
    const output: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      output.push(parts.map(String).join(" "));
    });
    const program = new Command();
    registerReportCommands(program);

    await program.parseAsync(
      [
        "report",
        "get",
        "-i",
        "report-1",
        "-o",
        "json",
        "-u",
        "http://localhost:3100",
      ],
      { from: "user" },
    );

    expect(output.join("\n")).toContain('"experimentId": "experiment-1"');
    expect(output.join("\n")).toContain(
      '"experimentExecutionId": "execution-1"',
    );
  });
});

describe("report list", () => {
  it("passes experiment filters to the global reports collection", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (request: Request) => {
      urls.push(request.url);
      return {
        ok: true,
        status: 200,
        json: async () => [],
      };
    }));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const program = new Command();
    registerReportCommands(program);

    await program.parseAsync(
      [
        "report",
        "list",
        "--experiment",
        "experiment-1",
        "--experiment-execution",
        "execution-1",
        "--project",
        "project-1",
        "-o",
        "json",
        "-u",
        "http://localhost:3100",
      ],
      { from: "user" },
    );

    expect(urls).toEqual([
      "http://localhost:3100/api/v1/reports?experimentId=experiment-1&experimentExecutionId=execution-1&projectId=project-1",
    ]);
  });
});
