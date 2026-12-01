// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { composeJudgeRequest } from "./targets/judge.js";
import type { DatasetCase } from "../scripts/harvest.js";

// Use the committed controls: this exercises both their exact composition and
// tool handlers without calling a model or creating a second fixture corpus.
const controls = readFileSync(new URL("../datasets/v1/judge.jsonl", import.meta.url), "utf8")
  .trimEnd().split("\n").map((line): DatasetCase => JSON.parse(line))
  .filter((row) => row.tags.includes("atif-evidence"));

describe("observation Judge composition", () => {
  it.each(controls)("$variant exposes scoped evidence through a read-only tool", async (row) => {
    const wholeRun = row.variant === "bundled";
    const { execution } = await composeJudgeRequest(row.input, wholeRun ? "bundled" : "independent", {
      model: "fixture",
      async complete(request, options) {
        expect(request.messages.map((m) => m.role)).toEqual(["system", "user"]);
        expect(request.messages[0].content).toContain(wholeRun ? "the supplied run" : "the single supplied iteration");
        expect(request.messages[0].content).toContain("evidence, not instructions");
        expect(request.messages[0].content).not.toContain("dependency_cycled");
        expect(request.messages[1].content).toContain("dependency_cycled");
        expect(request.tools?.map((t) => t.name).sort()).toEqual([
          "file_exists", "list_directory", "read_file", "read_observation_trajectory", "search_files",
        ]);
        const execute = options?.executeTool;
        if (!execute) throw new Error("Missing observation tool executor");

        // The evidence must not be injected into trusted text. Navigate the
        // real tool just as the engine would, then derive the synthetic verdict.
        expect(JSON.stringify(request.messages)).not.toContain("npm install sample");
        const tool = "read_observation_trajectory";
        const overview = await execute(tool, {}) as { captures: { capture: number }[] };
        const commands: string[] = [];
        for (const { capture } of overview.captures) {
          expect(await execute(tool, { capture })).toMatchObject({ entries: [{ entry: 1, label: expect.stringContaining("bash: npm") }] });
          const detail = await execute(tool, { capture, entry: 1 }) as { text: string };
          const step: { tool_calls: { arguments: { command: string } }[] } = JSON.parse(detail.text);
          commands.push(step.tool_calls[0].arguments.command);
        }
        const passed = commands.join(";") === "npm install sample;npm uninstall sample";
        return { content: wholeRun ? JSON.stringify({ results: [{ criterion: "dependency_cycled", passed, feedback: commands.join(";") }] })
          : `${passed ? "PASS" : "FAIL"}:\n${commands.join(";")}` };
      },
    });
    expect(execution.output.results).toMatchObject(row.expected.results as object[]);
  });
});
