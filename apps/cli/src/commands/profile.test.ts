// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerProfileCommands } from "./profile.js";

function makeProgram(): Command {
  const program = new Command();
  registerProfileCommands(program);
  return program;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

describe("profile routing commands", () => {
  it("creates a profile with the dedicated routing object", async () => {
    let captured: { url: string; body: string } | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (request: Request) => {
        captured = { url: request.url, body: await request.text() };
        return new Response(
          JSON.stringify({ _id: "profile-1", latestVersion: 1 }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        );
      })
    );
    vi.spyOn(console, "log").mockImplementation(() => {});

    await makeProgram().parseAsync(
      [
        "profile",
        "create",
        "--name",
        "Fusion profile",
        "--worker",
        "coder-acp-copilot",
        "--routing-tier",
        "high",
        "--project",
        "project-1",
        "--url",
        "http://localhost:3100",
      ],
      { from: "user" }
    );

    expect(captured?.url).toContain("/api/v1/profiles?projectId=project-1");
    expect(JSON.parse(captured!.body)).toMatchObject({
      workerType: "coder-acp-copilot",
      modelRouting: { engine: "fusion", tier: "high" },
    });
    expect(JSON.parse(captured!.body)).not.toHaveProperty("model");
  });

  it("displays requested routing when reading a profile", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            _id: "profile-1",
            name: "Fusion profile",
            latestVersion: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
            version: {
              version: 1,
              workerType: "coder-acp-copilot",
              modelRouting: { engine: "fusion", tier: "max" },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
    );
    const output: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      output.push(parts.map(String).join(" "));
    });

    await makeProgram().parseAsync(
      [
        "profile",
        "get",
        "--id",
        "profile-1",
        "--url",
        "http://localhost:3100",
      ],
      { from: "user" }
    );

    expect(output.join("\n")).toContain("Fusion · Max");
  });
});
