// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it, vi } from "vitest";
import * as inputSchemas from "./interactive-report-schema.js";
import { generateInteractiveReport } from "./report-analysis.js";
import { analysisFixture } from "./report-analysis.test-fixtures.js";
import { reportAnalysisPrompt, REPORT_ANALYSIS_PROMPT_MAX_BYTES } from "./report-analysis-prompt.js";

it("keeps the initial index bounded while accounting for every member and assessment slot", async () => {
  const report = await analysisFixture();
  const small = reportAnalysisPrompt(report, "a".repeat(64));
  // Repeated ordinary fixture members isolate composition growth without constructing large trajectories.
  const members = report.members;
  report.members = Array.from({ length: 600 }, (_, index) => ({
    ...members[index % members.length]!, id: `indexed-member-${index}`,
  }));
  const prompt = reportAnalysisPrompt(report, "a".repeat(64));
  const envelope = JSON.parse(prompt.user) as {
    untrusted_index: { members: {
      count: number; input_states: Record<string, number>; assessment_states: Record<string, number>;
      identity_query: string;
    } };
  };
  const index = envelope.untrusted_index.members;
  expect(index.count).toBe(600);
  expect(Object.values(index.input_states).reduce((sum, count) => sum + count, 0)).toBe(600);
  expect(Object.values(index.assessment_states).reduce((sum, count) => sum + count, 0))
    .toBe(report.members.reduce((sum, member) => sum + member.coverage.length, 0));
  expect(index.identity_query).toBe("$.members[*].id");
  expect(prompt.user).not.toContain("indexed-member-599");
  expect(Buffer.byteLength(prompt.user) - Buffer.byteLength(small.user)).toBeLessThan(256);
  expect(Buffer.byteLength(JSON.stringify({ system: prompt.system, user: prompt.user, tools: prompt.tools })))
    .toBeLessThanOrEqual(REPORT_ANALYSIS_PROMPT_MAX_BYTES);
});

it("rejects an oversized authoritative schema envelope before opening any transport", async () => {
  const report = await analysisFixture();
  const schemas = inputSchemas.reportInputSchemas();
  const schemaExport = vi.spyOn(inputSchemas, "reportInputSchemas").mockReturnValue({
    ...schemas,
    report: { ...schemas.report, description: "x".repeat(REPORT_ANALYSIS_PROMPT_MAX_BYTES) },
  });
  const openTransport = vi.fn(async () => { throw new Error("Transport must not open"); });
  try {
    // Schema evolution can exceed the envelope even when the member index stays compact.
    await expect(generateInteractiveReport(report, { model: "fixture-assessment-model", openTransport }))
      .rejects.toThrow(/initial prompt exceeds UTF-8 envelope limit/);
    expect(openTransport).not.toHaveBeenCalled();
  } finally {
    schemaExport.mockRestore();
  }
});
