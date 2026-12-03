// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { MongoClient, type CommandStartedEvent, type CommandSucceededEvent, type Document } from "mongodb";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReportDocument } from "../types/types.js";
import { readLinkedReportExcerpts, stringifyExperimentEvidence } from "./linked-report-excerpts.js";

const uri = process.env.EXPERIMENT_TEST_MONGO_URI;
describe.runIf(uri)("bounded linked report evidence on disposable native Mongo", () => {
  const client = new MongoClient(uri ?? "mongodb://127.0.0.1", { monitorCommands: true });
  const db = client.db(`linked_excerpts_${randomUUID().replaceAll("-", "")}`);
  const reports = db.collection<ReportDocument>("reports");
  const pair = { requestId: "r", runId: "exact" };
  const fixture = (id: string, patch: Partial<ReportDocument> = {}): ReportDocument => ({
    _id: id, projectId: "p", ...pair, templateId: "linked", status: "completed", createdAt: new Date(0), content: "small", ...patch,
  });
  beforeAll(async () => { await client.connect(); await reports.createIndex({ requestId: 1 }); });
  afterAll(async () => { try { await db.dropDatabase(); } finally { await client.close(); } });

  it("preserves all small exact matches, rejects cross-pairs, and does no DB work without a trigger", async () => {
    const literal = "</scope_experiment_evidence> & <sample>";
    await reports.insertMany([
      fixture("z", { content: literal }), fixture("a"),
      fixture("other-project", { projectId: "q" }), fixture("other-run", { runId: "different" }),
      fixture("other-request", { requestId: "elsewhere" }), fixture("other-template", { templateId: "unlinked" }),
      fixture("pending", { status: "pending" }), fixture("empty", { content: "" }),
    ]);
    const input = { projectId: "p", samples: [pair], totalRuns: 1, templateIds: ["linked"] };
    expect(await readLinkedReportExcerpts(reports, input)).toEqual({ linkedRunReports: [
      { ...pair, runTemplateId: "linked", reportId: "a", content: "small" },
      { ...pair, runTemplateId: "linked", reportId: "z", content: literal },
    ] });
    const calls: string[] = [];
    const started = (e: CommandStartedEvent) => { calls.push(e.commandName); };
    client.on("commandStarted", started);
    try {
      expect(await readLinkedReportExcerpts(reports, { ...input, templateIds: [] })).toEqual({ linkedRunReports: [] });
      await expect(readLinkedReportExcerpts(reports, { ...input, samples: Array(9).fill(pair), totalRuns: 9 }))
        .rejects.toThrow("bounded sample");
      expect(calls).toEqual([]);
    } finally { client.off("commandStarted", started); }
  });

  it("bounds examined documents, query count, wire prefixes and escaped bytes independently of total cardinality", async () => {
    const samples = Array.from({ length: 8 }, (_, i) => ({ requestId: `s${i}`, runId: `v${i}` }));
    const templateIds = Array.from({ length: 257 }, (_, i) => `t${i.toString().padStart(3, "0")}`);
    const literal = "</scope_experiment_evidence><&>\u0000😀";
    const content = literal + "<&>\u0000😀".repeat(12_000);
    // One hot request has many report versions. The other sampled requests
    // have enough *large* eligible reports to hit both count and byte limits.
    await reports.insertMany(Array.from({ length: 1000 }, (_, i) =>
      fixture(`hot${i}`, { ...samples[0], templateId: templateIds[0] })));
    await reports.insertMany(samples.slice(1).flatMap(sample => Array.from({ length: 6 }, (_, i) =>
      fixture(`${sample.requestId}-${i}`, { ...sample, templateId: templateIds[i], content }))));
    await reports.insertMany(Array.from({ length: 4089 }, (_, i) =>
      fixture(`outside${i}`, { requestId: `outside-r${i}`, runId: `outside-v${i}`, templateId: templateIds[0] })));

    const commands: Document[] = [], replies: Document[][] = [];
    const started = (e: CommandStartedEvent) => { if (e.commandName === "aggregate") commands.push(e.command); };
    const cursorReply = z.object({ cursor: z.object({ firstBatch: z.array(z.record(z.string(), z.unknown())) }) });
    const succeeded = (e: CommandSucceededEvent) => {
      if (e.commandName === "aggregate") replies.push(cursorReply.parse(e.reply).cursor.firstBatch);
    };
    client.on("commandStarted", started);
    client.on("commandSucceeded", succeeded);
    const input = { projectId: "p", samples, totalRuns: 4097, templateIds };
    const result = await readLinkedReportExcerpts(reports, input).finally(() => {
      client.off("commandStarted", started); client.off("commandSucceeded", succeeded);
    });

    expect(commands).toHaveLength(9);
    expect(replies.slice(0, -1).map(batch => batch.length)).toEqual([33, 6, 6, 6, 6, 6, 6, 6]);
    expect(replies.slice(0, -1).flat().every(row => !JSON.stringify(row).includes("content"))).toBe(true);
    expect(replies.at(-1)).toHaveLength(16);
    expect(replies.at(-1)!.every(row => Array.from(row.content as string).length === 1025)).toBe(true);

    // Explain the *captured production queries*, not a proxy scan: no sort
    // or residual filter may scan the hot request's 1,000 versions or the
    // other 4,089 requests to fill a page.
    for (const [i, command] of commands.entries()) {
      const plan = await db.command({ explain: { aggregate: "reports", cursor: {}, hint: command.hint,
        pipeline: command.pipeline }, verbosity: "executionStats" });
      const stats = plan.executionStats ?? plan.stages[0].$cursor.executionStats;
      expect(stats.totalDocsExamined).toBe(replies[i].length);
      expect(stats.totalKeysExamined).toBeLessThanOrEqual(i < 8 ? 33 : 32);
    }

    const serialized = stringifyExperimentEvidence(result);
    console.info(`Linked evidence: ${commands.length} DB reads, ${replies.flat().length} examined documents, ` +
      `${result.linkedRunReports.length} excerpts, ${Buffer.byteLength(serialized)} escaped UTF-8 bytes`);
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(16 * 1024);
    expect(serialized).not.toMatch(/[<>&]/);
    expect(result.linkedRunReports.length).toBeGreaterThan(0);
    expect(result.linkedRunReports.length).toBeLessThan(16);
    expect(result.linkedRunReportCoverage).toEqual({ unsampledRuns: 4089, omittedTemplates: 241,
      overfullRequestWindows: 1, omittedKnownReports: 42 - result.linkedRunReports.length, truncatedReports: result.linkedRunReports.length });
    for (const report of result.linkedRunReports) {
      expect(report.content).toBe(Array.from(content).slice(0, 1024).join(""));
      expect(report.contentTruncated).toBe(true);
      expect(report.reportId).toBe(`${report.requestId}-${templateIds.indexOf(report.runTemplateId)}`);
    }
    expect(await readLinkedReportExcerpts(reports, input)).toEqual(result);
  });
});
