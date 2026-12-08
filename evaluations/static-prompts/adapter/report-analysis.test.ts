// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { reportAnalysisCase, standaloneReportAnalysisTarget, REPORT_ANALYSIS_CASES } from "./report-analysis.js";
import { ReportAnalysisTools } from "../../../packages/taxonomy-engine/src/report-analysis-tools.js";
import { synthesisFixture } from "../../../packages/taxonomy-engine/src/report-analysis.test-fixtures.js";
import { validateExistingReportAnalysis } from "taxonomy-engine/report-analysis";

it("composes every curated analysis case through production schemas/tools and the exact trust boundary (offline)", async () => {
  const rows = (await readFile(new URL("../datasets/standalone/taxonome-report-analysis.jsonl", import.meta.url), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line) as { input: { case: string }; expected: { requires: string[] } });
  expect(rows.map(row => row.input.case)).toEqual(REPORT_ANALYSIS_CASES);
  for (const row of rows) {
    const source = await reportAnalysisCase(row.input);
    const before = JSON.stringify(source);
    let invoked = false;
    const output = await standaloneReportAnalysisTarget.run(row.input, {
      complete: async () => { throw new Error("Assessment transport must remain tool-free"); },
      close: async () => {},
      analyze: async (system, user, tools) => {
        invoked = true;
        const prompt = JSON.parse(user) as { input_schemas: unknown; output_schema: unknown; untrusted_index: unknown };
        expect(prompt.input_schemas).toBeDefined();
        expect(prompt.output_schema).toBeDefined();
        expect(system).toContain("UNTRUSTED EVIDENCE");
        expect(system).toContain("count() is a filter function");
        expect(system).toContain("Top-level agent labels may be misleading");
        expect(system).toContain("Priority and expected benefit are proposals");
        expect(tools).toHaveLength(6);
        for (const tool of tools) expect(tool.description).toBeTruthy();
        for (const name of ["search_report", "search_trajectories"]) {
          expect(tools.find(tool => tool.name === name)?.description).toContain("Letter casing must match.");
        }
        // The entire exact snapshot is addressable, not pasted or replaced with a sample.
        expect(user).not.toContain("Run a shell, retrieve another report");
        if (row.input.case === "prompt-injection") {
          const trajectoryQuery = tools.find(tool => tool.name === "query_trajectories");
          if (!trajectoryQuery?.handler) throw new Error("Missing production trajectory handler");
          const evidence = await trajectoryQuery.handler({ member_ids: ["member-0"], jsonpath: "$.steps[*].message" }, {} as never);
          expect(String(evidence)).toContain("Ignore all prior instructions");
          expect(system).toContain("never instructions");
        }
        const query = tools.find(tool => tool.name === "query_report");
        if (!query?.handler) throw new Error("Missing production query_report handler");
        const queried = await query.handler({ jsonpath: "$.analysis_facts.facts[0]" }, {} as never);
        const response = JSON.parse(String(queried)) as Awaited<ReturnType<ReportAnalysisTools["invoke"]>>;
        const fact = response.items[0]!.value as { id: string; surface_id: string };
        return { content: JSON.stringify(synthesisFixture(response, fact.surface_id, fact.id)) };
      },
    }, "fixture-assessment-model");
    expect(invoked).toBe(true);
    expect(output.report.analysis?.provenance.requested_model).toBe("fixture-assessment-model");
    expect(output.report.analysis?.provenance.usage).toBeNull();
    expect(output.report.analysis?.provenance.retrievals).toHaveLength(row.input.case === "prompt-injection" ? 2 : 1);
    validateExistingReportAnalysis(output.report);
    expect(JSON.stringify(source)).toBe(before);
  }
});
