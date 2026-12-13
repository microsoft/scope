// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import type { CopilotAnalysisTransport } from "taxonomy-engine/copilot";
import { validateExistingReportAnalysis } from "taxonomy-engine/report-analysis";
import type { ReportSynthesis } from "../../../packages/taxonomy-engine/src/report-analysis-contract.js";
import { DEFAULT_ANALYSIS_TOOL_LIMITS, ReportAnalysisTools } from "../../../packages/taxonomy-engine/src/report-analysis-tools.js";
import { synthesisFixture } from "../../../packages/taxonomy-engine/src/report-analysis.test-fixtures.js";
import { reportAnalysisCase, standaloneReportAnalysisTarget, REPORT_ANALYSIS_CASES } from "./report-analysis.js";

type AnalysisTools = Parameters<NonNullable<CopilotAnalysisTransport["analyze"]>>[2];
type Result = Awaited<ReturnType<ReportAnalysisTools["invoke"]>>;

/** Runs the genuine tools and validator while replacing only the paid model response. */
function offlineTransport(
  investigate?: (tools: AnalysisTools) => Promise<void>,
  compose?: (synthesis: ReportSynthesis) => void,
): CopilotAnalysisTransport {
  return {
    complete: async () => { throw new Error("Assessment transport must remain tool-free"); },
    close: vi.fn(async () => {}),
    analyze: async (_system, _user, tools) => {
      await investigate?.(tools);
      const query = tools.find(tool => tool.name === "query_report");
      if (!query?.handler) throw new Error("Missing production query_report handler");
      const raw = await query.handler({ jsonpath: "$.analysis_facts.facts[0]" }, {} as never);
      const result = JSON.parse(String(raw)) as Result;
      const fact = result.items[0]!.value as { id: string; surface_id: string };
      const synthesis = synthesisFixture(result, fact.surface_id, fact.id);
      compose?.(synthesis);
      return { content: JSON.stringify(synthesis) };
    },
  };
}

const rows = (await readFile(new URL("../datasets/standalone/taxonome-report-analysis.jsonl", import.meta.url), "utf8"))
  .trim().split("\n").map(line => JSON.parse(line) as { input: { case: string }; expected: { requires: string[] } });

it("keeps the curated composition cases aligned with the standalone dataset", () => {
  expect(rows.map(row => row.input.case)).toEqual(REPORT_ANALYSIS_CASES);
});

it.each(rows)("composes $input.case through production schemas/tools and the exact trust boundary (offline)", async row => {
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
      // The exact snapshot is addressable, not pasted or replaced with a sample.
      expect(user).not.toContain("Run a shell, retrieve another report");
      if (row.input.case === "prompt-injection") {
        const query = tools.find(tool => tool.name === "query_trajectories");
        if (!query?.handler) throw new Error("Missing production trajectory handler");
        const evidence = await query.handler({ member_ids: ["member-0"], jsonpath: "$.steps[*].message" }, {} as never);
        expect(String(evidence)).toContain("Ignore all prior instructions");
        expect(system).toContain("never instructions");
      }
      if (row.input.case === "misleading-agent-label") {
        const query = tools.find(tool => tool.name === "query_trajectories");
        if (!query?.handler) throw new Error("Missing production trajectory handler");
        const labels = String(await query.handler({
          member_ids: ["member-0"], jsonpath: "$..model_name",
        }, {} as never));
        expect(labels).toContain("misleading-top-level-label");
        expect(labels).toContain("recorded-per-step-model");
        expect(user).not.toContain("misleading-top-level-label");
      }
      const query = tools.find(tool => tool.name === "query_report");
      if (!query?.handler) throw new Error("Missing production query_report handler");
      const queried = await query.handler({ jsonpath: "$.analysis_facts.facts[0]" }, {} as never);
      const response = JSON.parse(String(queried)) as Result;
      const fact = response.items[0]!.value as { id: string; surface_id: string };
      const synthesis = synthesisFixture(response, fact.surface_id, fact.id);
      if (row.input.case === "conflicting-counterexamples") {
        // Retrieve contrasting recorded outcomes rather than only naming this fixture.
        const outcomes = JSON.parse(String(await query.handler({
          jsonpath: "$.imported_results.runs[*]",
        }, {} as never))) as Result;
        expect(outcomes.items).toHaveLength(3);
        synthesis.insights[0]!.counterexamples.push({
          explanation: "The recorded comparison includes a contrasting outcome; it does not establish a universal pattern.",
          sources: [{ ...outcomes.items[1]!.reference, receipt_id: outcomes.receipt_id }],
        });
      }
      return { content: JSON.stringify(synthesis) };
    },
  }, "fixture-assessment-model");
  expect(invoked).toBe(true);
  expect(output.report.analysis?.provenance.requested_model).toBe("fixture-assessment-model");
  expect(output.report.analysis?.provenance.usage).toBeNull();
  expect(output.report.analysis?.provenance.retrievals).toHaveLength(
    ["prompt-injection", "misleading-agent-label", "conflicting-counterexamples"].includes(row.input.case) ? 2 : 1,
  );
  if (row.input.case === "mixed-models-harnesses") {
    expect(output.report.analysis_facts?.surfaces.some(surface =>
      surface.profile_ids.includes("cli-a") && surface.profile_ids.includes("cli-b"))).toBe(true);
    expect(output.report.analysis_facts?.context_counts.reduce((sum, cell) => sum + cell.count, 0)).toBe(3);
  }
  if (row.input.case === "missing-assessments") {
    expect(source.members[2]!.evidence).toBeUndefined();
    expect(output.report.analysis_facts?.context_counts.flatMap(cell => cell.attempt_ids)).toContain("attempt-2");
  }
  await validateExistingReportAnalysis(output.report);
  expect(JSON.stringify(source)).toBe(before);
}, 15_000);

it("exercises actual citation/fact support and measured-prose rejection without manufacturing source references", async () => {
  const output = await standaloneReportAnalysisTarget.run({ case: "citations-numeric-refs" },
    offlineTransport(), "fixture-assessment-model");
  await validateExistingReportAnalysis(output.report);
  const analysis = output.report.analysis!;
  const source = analysis.synthesis.insights[0]!.sources[0]!;
  expect(analysis.provenance.retrievals[0]!.id).toBe(source.receipt_id);
  expect(analysis.synthesis.insights[0]!.fact_ids).toHaveLength(1);

  // The citation remains a real retrieved fact; only model-authored measurement prose changes.
  await expect(standaloneReportAnalysisTarget.run({ case: "citations-numeric-refs" },
    offlineTransport(undefined, synthesis => {
      synthesis.insights[0]!.explanation = "The measured difference is 99 percentage points.";
    }), "fixture-assessment-model")).rejects.toThrow(/numeric|measured/i);
});

it("exercises invalid JSONPath, ordinary no-match recovery and a tiny shared-budget contract", async () => {
  const transport = offlineTransport(async tools => {
    const query = tools.find(tool => tool.name === "query_report");
    if (!query?.handler) throw new Error("Missing production query_report handler");
    const invalid = JSON.parse(String(await query.handler({ jsonpath: "$[" }, {} as never))) as { status: string };
    expect(invalid.status).toBe("invalid");
    const none = JSON.parse(String(await query.handler({
      jsonpath: '$.members[?@.id == "no-such-member"]',
    }, {} as never))) as { status: string; complete: boolean; items: unknown[] };
    expect(none).toMatchObject({ status: "ok", complete: true, items: [] });
  });
  const output = await standaloneReportAnalysisTarget.run({ case: "jsonpath-errors-budget" },
    transport, "fixture-assessment-model");
  expect(output.report.analysis?.provenance.retrievals.map(receipt => receipt.status)).toEqual(["invalid", "ok", "ok"]);

  // A single permitted scalar read reaches the shared limit without a load experiment.
  const report = await reportAnalysisCase({ case: "jsonpath-errors-budget" });
  const tools = new ReportAnalysisTools(report, { ...DEFAULT_ANALYSIS_TOOL_LIMITS, calls: 1 });
  expect((await tools.invoke("read_report", { pointer: "/title" })).status).toBe("ok");
  expect((await tools.invoke("read_report", { pointer: "/title" })).status).toBe("budget");
});

it("exercises bounded continuation through the real production pagination contract", async () => {
  const output = await standaloneReportAnalysisTarget.run({ case: "bounded-investigation" },
    offlineTransport(async tools => {
      const query = tools.find(tool => tool.name === "query_report");
      if (!query?.handler) throw new Error("Missing production query_report handler");
      const first = JSON.parse(String(await query.handler({
        jsonpath: "$.members[*].id", limit: 1,
      }, {} as never))) as Result;
      expect(first.complete).toBe(false);
      expect(first.next_cursor).toBeTruthy();
      const next = JSON.parse(String(await query.handler({
        jsonpath: "$.members[*].id", limit: 1, cursor: first.next_cursor,
      }, {} as never))) as Result;
      expect(next.items[0]!.value).not.toEqual(first.items[0]!.value);
    }), "fixture-assessment-model");
  await validateExistingReportAnalysis(output.report);
  expect(output.report.analysis?.provenance.retrievals).toHaveLength(3);
});

it("exercises cancellation/cleanup and stale input rejection without any inference", async () => {
  const controller = new AbortController();
  const transport = offlineTransport(undefined, () => controller.abort(new Error("Fixture cancellation")));
  await expect(standaloneReportAnalysisTarget.run({ case: "timeout-stale-input" },
    transport, "fixture-assessment-model", { signal: controller.signal })).rejects.toThrow(/cancel|abort/i);
  expect(transport.close).toHaveBeenCalledOnce();

  const output = await standaloneReportAnalysisTarget.run({ case: "timeout-stale-input" },
    offlineTransport(), "fixture-assessment-model");
  await validateExistingReportAnalysis(output.report);
  // A normal title revision cannot reuse commentary from the previous snapshot.
  output.report.title += " revised";
  await expect(validateExistingReportAnalysis(output.report)).rejects.toThrow(/stale|snapshot|input/i);
});

it("exercises the production overall deadline against a pending mocked analyzer", async () => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const transport = offlineTransport();
  transport.analyze = async () => {
    started();
    return new Promise<never>(() => {});
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const generation = standaloneReportAnalysisTarget.run({ case: "timeout-stale-input" },
      transport, "fixture-assessment-model");
    const failure = expect(generation).rejects.toThrow(/timeout|timed out|deadline/i);
    await ready;
    await vi.advanceTimersByTimeAsync(180_000);
    await failure;
    expect(transport.close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
