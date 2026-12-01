// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerCriteriaCommands } from "./criteria.js";

async function criteria(...args: string[]): Promise<void> {
  const program = new Command();
  registerCriteriaCommands(program);
  await program.parseAsync(["criteria", ...args, "--url", "http://localhost:3100"], { from: "user" });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("criteria portability", () => {
  it("exports observation YAML and imports it into the selected project's seed route without metadata loss", async () => {
    const observation = {
      id: "dependency_current", prompt: "Is the dependency current?", dependsOn: ["baseline"],
      kind: "observation", subject: "iteration", taxonomyElementId: "dimension:dependency-currency",
    };
    const requests: { url: URL; body: string }[] = [];
    vi.stubGlobal("fetch", async (req: Request) => {
      requests.push({ url: new URL(req.url), body: await req.text() });
      return Response.json(req.method === "GET" ? [observation] : { seeded: 1, errors: [] });
    });

    // Exercise the real exporter and YAML mapper rather than constructing the seed body by hand.
    const file = resolve(`criteria-test-${randomUUID()}.yaml`);
    try {
      await criteria("export", "--project", "source", "--output-file", file);
      await criteria("import", file, "--project", "destination");
    } finally {
      rmSync(file, { force: true });
    }

    expect(requests[0].url.searchParams.get("projectId")).toBe("source");
    expect(requests[1].url.pathname).toBe("/api/v1/criteria/seed");
    expect(requests[1].url.searchParams.get("projectId")).toBe("destination");
    expect(JSON.parse(requests[1].body)).toEqual({ criteria: [observation] });
  });
});

describe("criteria update", () => {
  it("clears the classification only when --clear-taxonomy is requested", async () => {
    const patches: unknown[] = [];
    vi.stubGlobal("fetch", async (req: Request) => {
      patches.push(await req.json());
      return Response.json({ id: "graded" });
    });

    // Ordinary edits must leave classification alone. A gate conversion can explicitly remove it.
    const update = ["update", "--project", "test", "--id", "graded"];
    await criteria(...update, "--prompt", "Reworded");
    await criteria(...update, "--kind", "gate", "--subject", "iteration", "--clear-taxonomy");
    expect(patches).toEqual([
      { prompt: "Reworded" }, { kind: "gate", subject: "iteration", taxonomyElementId: null },
    ]);
  });
});
