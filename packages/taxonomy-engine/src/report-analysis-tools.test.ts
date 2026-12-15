// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { analysisFixture } from "./report-analysis.test-fixtures.js";
import { DEFAULT_ANALYSIS_TOOL_LIMITS, ReportAnalysisTools } from "./report-analysis-tools.js";

// Shared-host worker startup is not the contract under test; deadline behavior uses controlled workers.
const FIXTURE_LIMITS = { ...DEFAULT_ANALYSIS_TOOL_LIMITS, callMs: 10_000 };

describe("bounded report evidence contracts", () => {
  it("preserves requested member order and rejects unknown or duplicate identities", async () => {
    const tools = new ReportAnalysisTools(await analysisFixture(), FIXTURE_LIMITS);
    const result = await tools.invoke("query_trajectories", {
      member_ids: ["member-1", "member-2", "member-0"], jsonpath: "$.steps[0].step_id",
    });
    expect(result.status).toBe("ok");
    expect(result.items.map(item => item.reference.member_id)).toEqual(["member-1", "member-0"]);
    expect(result.coverage).toMatchObject({
      selected_members: ["member-1", "member-2", "member-0"],
      scanned_members: ["member-1", "member-0"], unavailable_members: ["member-2"],
    });
    for (const member_ids of [["member-0", "member-0"], ["member-0", "unknown"]]) {
      expect((await tools.invoke("query_trajectories", { member_ids, jsonpath: "$" })).status).toBe("out-of-scope");
    }
  });

  it("omits oversized identity disclosures without blocking scalar reads or losing exact identity access", async () => {
    const report = await analysisFixture();
    // A modest unavailable cohort with valid long IDs used to overflow even a title read.
    const unavailable = report.members[2]!;
    report.members = Array.from({ length: 40 }, (_, index) => ({
      ...unavailable, id: `member-${index}-${"identity".repeat(60)}`,
    }));
    const tools = new ReportAnalysisTools(report, FIXTURE_LIMITS);
    const title = await tools.invoke("read_report", { pointer: "/title" });
    expect(title.status).toBe("ok");
    expect(title.items[0]?.value).toBe(report.title);
    expect(Buffer.byteLength(JSON.stringify(title))).toBeLessThan(DEFAULT_ANALYSIS_TOOL_LIMITS.responseBytes);
    expect(title.coverage).toMatchObject({
      selected_member_count: 40, available_member_count: 0, unavailable_member_count: 40,
      scanned_member_count: 0, member_ids_complete: false, population_identity_query: "$.members[*].id",
    });
    expect(title.coverage).not.toHaveProperty("selected_members");
    expect(title.coverage).not.toHaveProperty("unavailable_members");

    // Follow every continuation: disclosures do not silently choose a first-N population.
    const ids: unknown[] = [];
    let cursor: string | undefined;
    do {
      const page = await tools.invoke("query_report", {
        jsonpath: String(title.coverage.population_identity_query), limit: 13, ...(cursor ? { cursor } : {}),
      });
      expect(page.status).toBe("ok");
      expect(page.coverage.total_matches).toBe(40);
      ids.push(...page.items.map(item => item.value));
      for (const item of page.items) tools.validateReference({ ...item.reference, receipt_id: page.receipt_id });
      cursor = page.next_cursor;
    } while (cursor);
    expect(ids).toEqual(report.members.map(member => member.id));
    const exact = await tools.invoke("read_trajectory", { member_id: report.members[39]!.id });
    expect(exact.status).toBe("unavailable");
    for (const field of ["available_identity_query", "unavailable_identity_query"]) {
      const population = await tools.invoke("query_report", { jsonpath: String(title.coverage[field]), limit: 1 });
      expect(population.status).toBe("ok");
      expect(population.coverage.total_matches).toBe(field === "available_identity_query" ? 0 : 40);
    }
  }, 15_000);

  it("scans the whole selected cohort before paging and discloses exact counts", async () => {
    const tools = new ReportAnalysisTools(await analysisFixture(), FIXTURE_LIMITS);
    const result = await tools.invoke("query_trajectories", { jsonpath: "$.steps[*].step_id", limit: 1 });
    expect(result.status).toBe("ok");
    expect(result.items).toHaveLength(1);
    expect(result.coverage).toMatchObject({
      selected_member_count: 3, available_member_count: 2, unavailable_member_count: 1,
      scanned_member_count: 2, member_ids_complete: true, scan_complete: true,
    });
    expect(Number(result.coverage.total_matches)).toBeGreaterThan(1);
    expect(result.next_cursor).toBeDefined();
  });

  it("validates selectors independently of evidence availability and recovers after invalid input", async () => {
    const tools = new ReportAnalysisTools(await analysisFixture(), FIXTURE_LIMITS);
    for (const member_ids of [["member-2"], ["member-2", "member-0"]]) {
      const invalid = await tools.invoke("query_trajectories", { member_ids, jsonpath: "$[" });
      expect(invalid).toMatchObject({ status: "invalid", complete: false, items: [] });
      expect(invalid.fatal).not.toBe(true);
    }
    const empty = await tools.invoke("query_trajectories", { member_ids: ["member-2"], jsonpath: "$.steps[*]" });
    expect(empty).toMatchObject({
      status: "ok", complete: true, items: [],
      coverage: { scan_complete: true, total_matches: 0, scanned_member_count: 0, unavailable_member_count: 1 },
    });
    expect((await tools.invoke("query_report", { jsonpath: "$.missing" })).status).toBe("ok");
  });

  it("returns identical original mappings for search and query of normalized source strings", async () => {
    const report = await analysisFixture();
    const member = report.members[0]!;
    // A wrapped source maps the same definite normalized node for either access method.
    member.provenance = {
      source: { file: "fixture.json" }, source_version: "ATIF-v1.8",
      container_prefix: "$.trajectory", upcasters: [],
      mappings: [{ normalized_prefix: "$", original_prefix: "$.trajectory" }],
    };
    const tools = new ReportAnalysisTools(report, FIXTURE_LIMITS);
    const search = await tools.invoke("search_trajectories", { text: "account/query", member_ids: [member.id] });
    expect(search.status).toBe("ok");
    expect(search.items.length).toBeGreaterThan(0);
    expect(search.items.find(item => item.reference.pointer === "/steps/1/message")).toMatchObject({
      step_id: 7, original_location: { path: "$.trajectory.steps[1].message" },
    });
    for (const item of search.items) {
      expect(item.jsonpath).toBeDefined();
      expect(item.original_location).toBeDefined();
      const query = await tools.invoke("query_trajectories", { jsonpath: item.jsonpath, member_ids: [member.id] });
      expect(query.status).toBe("ok");
      expect(query.items[0]?.reference).toEqual(item.reference);
      expect(query.items[0]?.original_location).toEqual(item.original_location);
      tools.validateReference({ ...item.reference, receipt_id: search.receipt_id });
    }
  });

  it("distinguishes recoverable request budgets from shared lifetime exhaustion", async () => {
    const report = await analysisFixture();
    const tools = new ReportAnalysisTools(report, { ...FIXTURE_LIMITS, calls: 1 });
    expect((await tools.invoke("read_report", { pointer: "/title" })).status).toBe("ok");
    expect(await tools.invoke("read_report", { pointer: "/title" })).toMatchObject({ status: "budget", fatal: true });
    const bounded = new ReportAnalysisTools(report, { ...FIXTURE_LIMITS, nodes: 1 });
    const scan = await bounded.invoke("search_report", { text: "not recorded" });
    expect(scan.status).toBe("budget");
    expect(scan.fatal).not.toBe(true);
    expect((await bounded.invoke("read_report", { pointer: "/title" })).status).toBe("ok");
    await expect(bounded.validateRetrievals(bounded.ledger)).resolves.toBeUndefined();
  });

  it("validates ordinary receipts and continuation cursors through the same bounded evaluator", async () => {
    const report = await analysisFixture();
    const tools = new ReportAnalysisTools(report, FIXTURE_LIMITS);
    await tools.invoke("read_report", { pointer: "/title", max_items: 0 });
    const first = await tools.invoke("query_report", { jsonpath: "$.profiles[*].id", limit: 1 });
    await tools.invoke("query_report", { jsonpath: "$.profiles[*].id", limit: 1, cursor: first.next_cursor });
    await tools.invoke("read_report", { pointer: "/title" });
    await tools.invoke("search_report", { text: "Recorded", scope: "scenarios" });
    await tools.invoke("read_trajectory", { member_id: "member-2" });
    await tools.invoke("search_trajectories", { text: "account/query", member_ids: ["member-0"] });
    await tools.invoke("query_trajectories", { jsonpath: "$.steps[0].step_id", member_ids: ["member-0"] });
    await tools.invoke("query_trajectories", { jsonpath: "$[", member_ids: ["member-2"] });
    expect(tools.ledger.map(receipt => receipt.status)).toEqual([
      "invalid", "ok", "ok", "ok", "ok", "unavailable", "ok", "ok", "invalid",
    ]);

    // Completion order is not receipt admission order; validation uses the original call IDs.
    const validator = new ReportAnalysisTools(report, FIXTURE_LIMITS);
    await expect(validator.validateRetrievals([...tools.ledger].reverse())).resolves.toBeUndefined();
    expect(validator.ledger).toEqual([]);
  }, 30_000);

  it("preflights saved call and retained-byte bounds using genuine ordinary receipts", async () => {
    const report = await analysisFixture();
    const tools = new ReportAnalysisTools(report, FIXTURE_LIMITS);
    await tools.invoke("read_report", { pointer: "/title" });
    await tools.invoke("read_report", { pointer: "/title" });
    const calls = new ReportAnalysisTools(report, { ...FIXTURE_LIMITS, calls: 1 });
    await expect(calls.validateRetrievals(tools.ledger)).rejects.toThrow("call budget");
    const bytes = new ReportAnalysisTools(report, { ...FIXTURE_LIMITS, bytes: 1 });
    await expect(bytes.validateRetrievals(tools.ledger)).rejects.toThrow("byte budget");
  });
});
