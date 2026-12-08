// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { analysisFixture, synthesisFixture } from "./report-analysis.test-fixtures.js";
import { generateInteractiveReport, validateExistingReportAnalysis, validateReportSynthesis } from "./report-analysis.js";
import { ReportAnalysisTools, ReportCitationValidationError, DEFAULT_ANALYSIS_TOOL_LIMITS, evidenceDigest, type AnalysisReference } from "./report-analysis-tools.js";
import { buildReportAnalysisFacts } from "./reporting/report-analysis-facts.js";
import { interactiveReportSchema, reportInputSchemas } from "./interactive-report-schema.js";
import { reportSynthesisSchema } from "./report-analysis-contract.js";
import { DEFAULT_MODEL } from "./taxonome-model.js";
import type { CopilotAnalysisTransport, openCopilotTransport } from "./copilot.js";

async function frozen() {
  const report = await analysisFixture();
  report.analysis_facts = buildReportAnalysisFacts(report);
  return report;
}

describe("frozen Taxonome analysis evidence", () => {
  it("exports exact input and synthesis schemas with normalized ATIF definitions and distinct contracts", async () => {
    const report = await frozen();
    expect(interactiveReportSchema.safeParse(report).success).toBe(true);
    const schemas = reportInputSchemas();
    expect(JSON.stringify(schemas.report)).toContain("taxonome/interactive-report/v1");
    expect(JSON.stringify(schemas.atif)).toContain("ATIF-v1.8");
    expect(JSON.stringify(schemas.atif)).toContain("source_call_id");
    expect(JSON.stringify(schemas.scope_extensions)).toContain("duration_ms");
    expect(JSON.stringify(z.toJSONSchema(reportSynthesisSchema))).not.toContain("baseline_profile_id");
    // Unknown versions and malformed normalized evidence fail before opening credentials.
    const open = vi.fn();
    await expect(generateInteractiveReport({ ...report, schema_version: "unsupported" } as never, { openTransport: open })).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
  });

  it("retains pooled software facts, missing coverage, contexts, baseline and chart arithmetic", async () => {
    const report = await frozen();
    const facts = report.analysis_facts!;
    const cli = facts.surfaces.find(surface => surface.profile_ids.includes("cli-a"))!;
    expect(cli.profile_ids).toContain("cli-b");
    expect(facts.context_counts.reduce((sum, cell) => sum + cell.count, 0)).toBe(3);
    expect(facts.facts.find(fact => fact.surface_id === cli.id && fact.key === "imported-gate:select:delta")?.value).toBe(100);
    expect(facts.facts.find(fact => fact.surface_id === cli.id && fact.kind === "behavior" && fact.key.endsWith(":delta"))?.value).toBeNull();
    expect(facts.facts.find(fact => fact.surface_id === cli.id && fact.key === "multi_turn_lift")?.value).toBe(100);
    expect(report.members[2]!.coverage.every(slot => slot.state === "not-evaluable")).toBe(true);
  });

  it("paginates original report values and rejects pointers, foreign cursors and unavailable trajectories", async () => {
    const tools = new ReportAnalysisTools(await frozen());
    const first = await tools.invoke("read_report", { pointer: "/profiles", max_items: 1 });
    expect(first).toMatchObject({ status: "ok", complete: false });
    expect(first.items[0]!.reference.pointer).toBe("/profiles/0");
    const next = await tools.invoke("read_report", { pointer: "/profiles", max_items: 1, cursor: first.next_cursor });
    expect(next.items[0]!.reference.pointer).toBe("/profiles/1");
    expect(next.items[0]!.value).toEqual(tools.report.profiles[1]);
    expect((await tools.invoke("read_report", { pointer: "/members", max_items: 1, cursor: first.next_cursor })).status).toBe("out-of-scope");
    expect((await tools.invoke("read_report", { pointer: "/profiles/~2" })).status).toBe("invalid");
    expect((await tools.invoke("read_report", { pointer: "/constructor" })).status).toBe("out-of-scope");
    expect((await tools.invoke("read_trajectory", { member_id: "member-2" })).status).toBe("unavailable");
    expect((await tools.invoke("read_trajectory", { member_id: "../../secret" })).status).toBe("out-of-scope");
    const steps = await tools.invoke("query_trajectories", { member_ids: ["member-0"], jsonpath: "$.steps[*].step_id", limit: 1 });
    expect(steps.items[0]).toMatchObject({ value: 1, step_id: 1, illustrative: true,
      reference: { dataset: "trajectory", member_id: "member-0", pointer: "/steps/0/step_id" } });
    tools.validateReference({ ...steps.items[0]!.reference, receipt_id: steps.receipt_id });
    expect(tools.ledger.every(receipt => receipt.request_sha256.length === 64 && receipt.result_sha256.length === 64)).toBe(true);
  });

  it("distinguishes literal no-match, invalid queries, unavailable populations and complete JSONPath selections", async () => {
    const tools = new ReportAnalysisTools(await frozen());
    const noMatch = await tools.invoke("search_report", { text: "definitely-not-recorded" });
    expect(noMatch).toMatchObject({ status: "ok", complete: true, items: [], coverage: { scan_complete: true, total_matches: 0 } });
    const report = await tools.invoke("query_report", { jsonpath: "$.profiles[*].id", limit: 1 });
    expect(report.coverage.total_matches).toBe(3);
    const second = await tools.invoke("query_report", { jsonpath: "$.profiles[*].id", limit: 1, cursor: report.next_cursor });
    expect(second.items[0]!.value).toBe("cli-a");
    expect((await tools.invoke("query_report", { jsonpath: "$.absent[*]" })).status).toBe("ok");
    expect((await tools.invoke("query_report", { jsonpath: "$[(@.constructor.constructor('return process')())]" })).status).toBe("invalid");
    const traces = await tools.invoke("search_trajectories", { text: "missing literal", limit: 1 });
    expect(traces).toMatchObject({ status: "ok", complete: true, items: [],
      coverage: { available_members: ["member-0", "member-1"], unavailable_members: ["member-2"], scan_complete: true } });
    const trace = await tools.invoke("read_trajectory", { member_id: "member-0", max_steps: 1 });
    expect(trace.status).toBe("ok");
    expect(trace.next_cursor).toBeDefined();
    const literal = await tools.invoke("search_report", { text: "Recorded", scope: "scenarios" });
    expect(literal.items[0]!.reference.pointer).toBe("/scenarios/0/label");
    expect((await tools.invoke("search_report", { text: "x", scope: "../other-report" })).status).toBe("out-of-scope");
    expect((await tools.invoke("search_report", { text: "x", filters: { surface_id: "imaginary" } })).status).toBe("out-of-scope");
  });

  it("bounds calls, scan work, wall time, bytes, oversized records and cancellation explicitly", async () => {
    const report = await frozen();
    const calls = new ReportAnalysisTools(report, { ...DEFAULT_ANALYSIS_TOOL_LIMITS, calls: 1 });
    await calls.invoke("read_report", { pointer: "/title" });
    expect((await calls.invoke("read_report", { pointer: "/title" })).status).toBe("budget");
    const scan = new ReportAnalysisTools(report, { ...DEFAULT_ANALYSIS_TOOL_LIMITS, nodes: 1 });
    expect((await scan.invoke("search_report", { text: "a" })).status).toBe("budget");
    const deadline = new ReportAnalysisTools(report, { ...DEFAULT_ANALYSIS_TOOL_LIMITS, callMs: 1 });
    expect((await deadline.invoke("query_report", { jsonpath: "$..*" })).status).toBe("budget");
    const output = new ReportAnalysisTools(report, { ...DEFAULT_ANALYSIS_TOOL_LIMITS, bytes: 1 });
    expect((await output.invoke("read_report", { pointer: "/title" })).status).toBe("budget");
    const oversized = new ReportAnalysisTools({ ...report, title: "x".repeat(40_000) });
    expect((await oversized.invoke("read_report", { pointer: "/title" })).status).toBe("oversized");
    const largeTrace = structuredClone(report);
    largeTrace.members[0]!.evidence!.steps[0]!.message = `${"x".repeat(40_000)}needle`;
    const trajectoryTools = new ReportAnalysisTools(largeTrace);
    expect((await trajectoryTools.invoke("read_trajectory", { member_id: "member-0" })).status).toBe("oversized");
    const snippet = await trajectoryTools.invoke("search_trajectories", { text: "needle", member_ids: ["member-0"] });
    expect(snippet.status).toBe("ok");
    expect(String(snippet.items[0]!.value).length).toBeLessThan(512);
    trajectoryTools.validateReference({ ...snippet.items[0]!.reference, receipt_id: snippet.receipt_id });
    const controller = new AbortController();
    controller.abort();
    expect((await new ReportAnalysisTools(report, DEFAULT_ANALYSIS_TOOL_LIMITS, controller.signal)
      .invoke("read_report", { pointer: "/title" })).status).toBe("budget");
  });

  it("uses standard RFC selections/functions and rejects invalid expressions even on empty selections", async () => {
    const report = await frozen();
    report.profiles[0]!.metadata = { "a/b~c'": null };
    const tools = new ReportAnalysisTools(report);
    for (const [jsonpath, expected] of [
      ["$.profiles[::-1].id", ["cli-b", "cli-a", "baseline"]],
      ["$.profiles[-1].id", ["cli-b"]],
      ["$.profiles[0,0].id", ["baseline", "baseline"]],
      ["$.profiles[?match(@.id, 'cli-.*')].id", ["cli-a", "cli-b"]],
      ["$.profiles[?search(@.id, 'cli')].id", ["cli-a", "cli-b"]],
      ["$.profiles[?length(@.id) == 5].id", ["cli-a", "cli-b"]],
      ["$.profiles[?value(@.id) == 'cli-a'].id", ["cli-a"]],
      ["$.analysis_facts.surfaces[?count(@.profile_ids[*]) == 2].profile_ids", [["cli-a", "cli-b"]]],
    ] as const) {
      const result = await tools.invoke("query_report", { jsonpath });
      expect(result.status, jsonpath).toBe("ok");
      expect(result.items.map(item => item.value), jsonpath).toEqual(expected);
    }
    const escaped = await tools.invoke("query_report", { jsonpath: '$.profiles[0].metadata["a/b~c\'"]' });
    expect(escaped.items[0]).toMatchObject({ value: null, reference: { pointer: "/profiles/0/metadata/a~1b~0c'" } });
    for (const jsonpath of ["$[9007199254740992]", "$[?count(1) == 2]", "$[?count(@)]", "$[?length() == 0]"]) {
      expect((await tools.invoke("query_report", { jsonpath })).status, jsonpath).toBe("invalid");
    }
  });

  it("retains concurrent retrieval identities, positive source matches and replayable pagination ranges", async () => {
    const tools = new ReportAnalysisTools(await frozen());
    const results = await Promise.all([
      tools.invoke("query_report", { jsonpath: "$.profiles[*].id", limit: 1 }),
      tools.invoke("search_trajectories", { text: "account/query", member_ids: ["member-0"] }),
    ]);
    expect(new Set(results.map(result => result.receipt_id)).size).toBe(2);
    expect(results[0]!.coverage).toMatchObject({ page_offset: 0, page_size: 1, next_offset: 1, scan_complete: true });
    expect(results[1]!.status).toBe("ok");
    expect(results[1]!.items.length).toBeGreaterThan(0);
    for (const item of results[1]!.items) tools.validateReference({ ...item.reference, receipt_id: results[1]!.receipt_id });
  });

  it("round-trips exact returned references from all six tools, including paginated child values", async () => {
    const tools = new ReportAnalysisTools(await frozen());
    const results = [
      await tools.invoke("read_report", { pointer: "/analysis_facts/facts", max_items: 1 }),
      await tools.invoke("search_report", { text: "Recorded", scope: "scenarios", limit: 1 }),
      await tools.invoke("query_report", { jsonpath: "$.analysis_facts.facts[0]", limit: 1 }),
      await tools.invoke("read_trajectory", { member_id: "member-0", max_steps: 1 }),
      await tools.invoke("search_trajectories", { text: "account/query", member_ids: ["member-0"], limit: 1 }),
      await tools.invoke("query_trajectories", { jsonpath: "$.steps[*].step_id", member_ids: ["member-0"], limit: 1 }),
    ];
    for (const result of results) {
      expect(result.status).toBe("ok");
      expect(result.items.length).toBeGreaterThan(0);
      for (const item of result.items) {
        expect(() => tools.validateReference({ ...item.reference, receipt_id: result.receipt_id })).not.toThrow();
      }
    }

    // A read of an array returns child references; its requested parent is not an implicit citation.
    const first = results[0]!;
    expect(first.items[0]!.reference.pointer).toBe("/analysis_facts/facts/0");
    try {
      tools.validateReference({ ...first.items[0]!.reference, receipt_id: first.receipt_id, pointer: "/analysis_facts/facts" });
      throw new Error("Unreturned parent citation was accepted");
    } catch (error) {
      if (!(error instanceof ReportCitationValidationError)) throw error;
      expect(error.diagnostic).toMatchObject({
        code: "pointer_mismatch", receipt_known: true, receipt_successful: true,
        dataset_matches: true, member_matches: true, pointer_matches: false, digest_matches: false,
        source_available: null,
      });
    }
  });

  it("distinguishes unsuccessful and empty receipts from later frozen-source corruption", async () => {
    const report = await frozen();
    const tools = new ReportAnalysisTools(report);
    const result = await tools.invoke("query_report", { jsonpath: "$.analysis_facts.facts[0]" });
    const reference: AnalysisReference = { ...result.items[0]!.reference, receipt_id: result.receipt_id };
    const unavailable = await tools.invoke("read_trajectory", { member_id: "member-2" });
    const empty = await tools.invoke("query_report", { jsonpath: "$.missing[*]" });
    for (const [receipt, code] of [[unavailable, "receipt_unsuccessful"], [empty, "receipt_empty"]] as const) {
      expect(() => tools.validateReference({ ...reference, receipt_id: receipt.receipt_id }))
        .toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({ code, receipt_known: true }) }));
    }

    // Production freezes these objects; simulate corruption to verify the independent source check.
    report.analysis_facts!.facts[0]!.value = 123456;
    expect(() => tools.validateReference(reference)).toThrow(expect.objectContaining({
      diagnostic: expect.objectContaining({
        code: "source_digest_mismatch", digest_matches: true,
        source_available: true, source_pointer_resolves: true, source_digest_matches: false,
      }),
    }));
    delete report.analysis_facts;
    expect(() => tools.validateReference(reference)).toThrow(expect.objectContaining({
      diagnostic: expect.objectContaining({
        code: "source_pointer_invalid", source_available: true, source_pointer_resolves: false, source_digest_matches: null,
      }),
    }));
  });

  it("validates actual citation receipts, digests and surface/insight relationships, not plausible references", async () => {
    const report = await frozen();
    const tools = new ReportAnalysisTools(report);
    const fact = report.analysis_facts!.facts[0]!;
    const evidence = await tools.invoke("query_report", { jsonpath: "$.analysis_facts.facts[0]" });
    const synthesis = synthesisFixture(evidence, fact.surface_id, fact.id);
    expect(validateReportSynthesis(synthesis, tools)).toEqual(synthesis);
    const forged = structuredClone(synthesis);
    forged.insights[0]!.sources[0]!.receipt_id = "retrieval-invented";
    expect(() => validateReportSynthesis(forged, tools)).toThrow("successful retrieval");
    const changed = structuredClone(synthesis);
    changed.insights[0]!.sources[0]!.sha256 = "0".repeat(64);
    expect(() => validateReportSynthesis(changed, tools)).toThrow();
    const unsafe = structuredClone(synthesis);
    unsafe.recommendations[0]!.proposed_change = '<script>alert("evidence")</script>';
    expect(() => validateReportSynthesis(unsafe, tools)).toThrow();
    const numeric = structuredClone(synthesis);
    numeric.insights[0]!.explanation = "Measured improvement is 99 percent.";
    expect(() => validateReportSynthesis(numeric, tools)).toThrow("numeric prose");
    numeric.insights[0]!.explanation = "Measured improvement is 99%.";
    expect(() => validateReportSynthesis(numeric, tools)).toThrow("numeric prose");
    const orphan = structuredClone(synthesis);
    orphan.recommendations[0]!.insight_ids = ["insight-does-not-exist"];
    expect(() => validateReportSynthesis(orphan, tools)).toThrow("same recorded surface");
  });
});

describe("analysis generation lifecycle", () => {
  it.each([
    { patch: { receipt_id: "private-receipt" }, code: "receipt_unknown" },
    { patch: { dataset: "trajectory" as const }, code: "dataset_mismatch" },
    { patch: { member_id: "private-member" }, code: "member_mismatch" },
    { patch: { pointer: "/private-pointer" }, code: "pointer_mismatch" },
    { patch: { sha256: "0".repeat(64) }, code: "digest_mismatch" },
    { patch: { receipt_id: "private-receipt" }, code: "receipt_unknown", recommendation: true },
    { patch: { receipt_id: "private-receipt" }, code: "receipt_unknown", counterexample: true },
  ])("rejects $code at production composition with safe source indices ($recommendation/$counterexample)", async variant => {
    const measured = await analysisFixture();
    const before = evidenceDigest(measured);
    const close = vi.fn(async () => {});
    const analyze = vi.fn(async (_system: string, _user: string, tools: Parameters<CopilotAnalysisTransport["analyze"]>[2]) => {
      const read = tools.find(tool => tool.name === "read_report")!;
      const raw: unknown = await read.handler({ pointer: "/analysis_facts/facts", max_items: 1 }, {} as never);
      const result = JSON.parse(String(raw)) as Awaited<ReturnType<ReportAnalysisTools["invoke"]>>;
      const fact = result.items[0]!.value as { id: string; surface_id: string };
      const synthesis = synthesisFixture(result, fact.surface_id, fact.id);
      const badReference = { ...synthesis.insights[0]!.sources[0]!, ...variant.patch };
      if (variant.recommendation) synthesis.recommendations[0]!.sources[0] = badReference;
      else if (variant.counterexample) synthesis.insights[0]!.counterexamples = [{
        explanation: "Private fixture explanation", sources: [badReference],
      }];
      else synthesis.insights[0]!.sources[0] = badReference;
      return { content: JSON.stringify(synthesis) };
    });
    const open = vi.fn(async () => ({
      complete: async () => { throw new Error("No assessment call"); }, analyze, close,
    }));
    const failure: unknown = await generateInteractiveReport(measured, { openTransport: open }).catch(error => error);
    if (!(failure instanceof ReportCitationValidationError)) throw new Error("Expected scoped citation failure");
    expect(failure.diagnostic).toMatchObject({
      code: variant.code,
      receipt_known: variant.code !== "receipt_unknown",
      receipt_successful: variant.code !== "receipt_unknown",
      source_available: null,
      context: {
        section: variant.recommendation ? "recommendations" : "insights", item_index: 0, source_index: 0,
        ...(variant.counterexample ? { counterexample_index: 0 } : {}),
      },
    });
    const logged = `${failure.message} ${JSON.stringify(failure)}`;
    for (const secret of ["private-receipt", "private-member", "/private-pointer", "Private fixture explanation", "0".repeat(64)]) {
      expect(logged).not.toContain(secret);
    }
    expect(analyze).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(evidenceDigest(measured)).toBe(before);
    expect(measured.analysis).toBeUndefined();
  });

  it("defaults on with the assessment model and preserves measured records and input; opt-out opens nothing", async () => {
    const measured = await analysisFixture();
    const before = evidenceDigest(measured);
    const close = vi.fn(async () => {});
    const open: typeof openCopilotTransport = vi.fn(async model => {
      expect(model).toBe(DEFAULT_MODEL);
      return {
        complete: async () => { throw new Error("Assessment method must not be used"); }, close,
        analyze: async (system, user, tools) => {
          expect(system).toContain("UNTRUSTED EVIDENCE");
          expect(user).not.toContain('"steps":[');
          expect(tools.map(tool => tool.name)).toEqual([
            "read_report", "search_report", "query_report", "read_trajectory", "search_trajectories", "query_trajectories",
          ]);
          const result: unknown = await tools[2]!.handler({ jsonpath: "$.analysis_facts.facts[0]" }, {} as never);
          const response = JSON.parse(String(result)) as Awaited<ReturnType<ReportAnalysisTools["invoke"]>>;
          const fact = response.items[0]!.value as { id: string; surface_id: string };
          return { content: JSON.stringify(synthesisFixture(response, fact.surface_id, fact.id)), usages: [{ model, inputTokens: 10, outputTokens: 20 }], modelAttempts: 2 };
        },
      } satisfies CopilotAnalysisTransport;
    });
    const generated = await generateInteractiveReport(measured, { openTransport: open });
    expect(close).toHaveBeenCalledOnce();
    expect(evidenceDigest(measured)).toBe(before);
    expect(generated.report.members).toEqual(measured.members);
    expect(generated.report.evaluations).toEqual(measured.evaluations);
    expect(generated.report.analysis!.provenance.input_sha256).not.toBe(evidenceDigest(generated.report));
    expect(generated.report.analysis!.markdown).toContain("## Product-surface improvements");
    expect(JSON.parse(generated.inputJson)).not.toHaveProperty("analysis");
    validateExistingReportAnalysis(generated.report);
    // Presentation validates existing content without opening another SDK transport.
    expect(open).toHaveBeenCalledOnce();
    const stale = structuredClone(generated.report);
    stale.members[0]!.source = "changed";
    expect(() => validateExistingReportAnalysis(stale)).toThrow("Stale");
    const modifiedProvenance = structuredClone(generated.report);
    modifiedProvenance.analysis!.provenance.prompt_version = "modified";
    expect(() => validateExistingReportAnalysis(modifiedProvenance)).toThrow("Stale");
    const disabled = await generateInteractiveReport(measured, { analysis: false, openTransport: open });
    expect(disabled.report.analysis).toBeUndefined();
    expect(open).toHaveBeenCalledOnce();
  });

  it("fails explicitly for absent credentials, schema/citation rejection, cancellation and cleanup, never deterministic success", async () => {
    const report = await analysisFixture();
    await expect(generateInteractiveReport(report, { openTransport: async () => { throw new Error("credentials absent"); } })).rejects.toThrow("credentials absent");
    const close = vi.fn(async () => { throw new Error("cleanup failed"); });
    const open: typeof openCopilotTransport = async () => ({
      complete: async () => ({ content: "" }), analyze: async () => ({ content: "{}" }), close,
    });
    const error = await generateInteractiveReport(report, { openTransport: open }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(2);
    expect(close).toHaveBeenCalledOnce();
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    const unused = vi.fn();
    await expect(generateInteractiveReport(report, { signal: controller.signal, openTransport: unused })).rejects.toThrow("cancelled");
    expect(unused).not.toHaveBeenCalled();
    await expect(generateInteractiveReport(report, { openTransport: async () => ({
      complete: async () => ({ content: "" }), close: async () => {},
      analyze: async () => ({ content: "{}", usages: [{ model: "different-model" }] }),
    }) })).rejects.toThrow("resolved model");
    const during = new AbortController();
    const cancelledClose = vi.fn(async () => {});
    await expect(generateInteractiveReport(report, { signal: during.signal, openTransport: async () => ({
      complete: async () => ({ content: "" }), close: cancelledClose,
      analyze: async () => { during.abort(new Error("cancelled during inference")); return { content: "{}" }; },
    }) })).rejects.toThrow("cancelled during inference");
    expect(cancelledClose).toHaveBeenCalledOnce();
  });
});
