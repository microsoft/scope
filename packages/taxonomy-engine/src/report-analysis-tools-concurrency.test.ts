// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, describe, expect, it, vi } from "vitest";
import { analysisFixture } from "./report-analysis.test-fixtures.js";
import { DEFAULT_ANALYSIS_TOOL_LIMITS, ReportAnalysisTools } from "./report-analysis-tools.js";

const controlled = vi.hoisted(() => ({
  workers: [] as Array<{ emit(event: string, value: unknown): boolean; terminate: ReturnType<typeof vi.fn> }>,
}));
vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    Worker: class extends EventEmitter {
      terminate = vi.fn(async () => 0);
      constructor() { super(); controlled.workers.push(this); }
    },
  };
});

const finish = (index: number) => controlled.workers[index]!.emit("message", {
  result: { status: "ok", complete: true, items: [], coverage: { scan_complete: true } },
});
afterEach(() => { controlled.workers.length = 0; vi.useRealTimers(); });

describe("fresh worker admission", () => {
  it("bounds workers across investigations and starts a queued call only after termination", async () => {
    const report = await analysisFixture();
    const firstTools = new ReportAnalysisTools(report);
    const otherTools = new ReportAnalysisTools(report);
    const first = firstTools.invoke("read_report", { pointer: "/title" });
    const second = otherTools.invoke("read_report", { pointer: "/title" });
    const queued = firstTools.invoke("read_report", { pointer: "/title" });
    await vi.waitFor(() => expect(controlled.workers).toHaveLength(2));
    finish(0);
    expect((await first).status).toBe("ok");
    await vi.waitFor(() => expect(controlled.workers).toHaveLength(3));
    expect(controlled.workers[0]!.terminate).toHaveBeenCalledOnce();
    finish(1);
    finish(2);
    expect((await second).status).toBe("ok");
    expect((await queued).status).toBe("ok");
    expect(controlled.workers.every(worker => worker.terminate.mock.calls.length === 1)).toBe(true);
  });

  it("removes cancelled waiters without constructing a full-report worker", async () => {
    const report = await analysisFixture();
    const tools = new ReportAnalysisTools(report);
    const first = tools.invoke("read_report", { pointer: "/title" });
    const second = tools.invoke("read_report", { pointer: "/title" });
    const controller = new AbortController();
    const queued = new ReportAnalysisTools(report, DEFAULT_ANALYSIS_TOOL_LIMITS, controller.signal)
      .invoke("read_report", { pointer: "/title" });
    await vi.waitFor(() => expect(controlled.workers).toHaveLength(2));
    controller.abort();
    expect(await queued).toMatchObject({ status: "budget", fatal: true });
    finish(0);
    finish(1);
    await Promise.all([first, second]);
    expect(controlled.workers).toHaveLength(2);
    const next = tools.invoke("read_report", { pointer: "/title" });
    await vi.waitFor(() => expect(controlled.workers).toHaveLength(3));
    finish(2);
    expect((await next).status).toBe("ok");
  });

  it("bounds queue waiting by the shared lifetime deadline and releases its waiter", async () => {
    const report = await analysisFixture();
    vi.useFakeTimers();
    const tools = new ReportAnalysisTools(report);
    const first = tools.invoke("read_report", { pointer: "/title" });
    const second = tools.invoke("read_report", { pointer: "/title" });
    const queued = new ReportAnalysisTools(report, { ...DEFAULT_ANALYSIS_TOOL_LIMITS, totalMs: 1 })
      .invoke("read_report", { pointer: "/title" });
    await vi.advanceTimersByTimeAsync(1);
    expect(controlled.workers).toHaveLength(2);
    const result = await queued;
    expect(result.status).toBe("budget");
    expect(result.fatal).toBe(true);
    finish(0);
    finish(1);
    await Promise.all([first, second]);
    expect(controlled.workers).toHaveLength(2);
  });

  it("terminates a per-call deadline failure and admits a later recoverable request", async () => {
    const report = await analysisFixture();
    vi.useFakeTimers();
    const tools = new ReportAnalysisTools(report, { ...DEFAULT_ANALYSIS_TOOL_LIMITS, callMs: 1 });
    const timed = tools.invoke("read_report", { pointer: "/title" });
    await vi.advanceTimersByTimeAsync(1);
    const result = await timed;
    expect(result.status).toBe("budget");
    expect(result.fatal).not.toBe(true);
    expect(controlled.workers[0]!.terminate).toHaveBeenCalledOnce();

    const next = tools.invoke("read_report", { pointer: "/title" });
    await vi.advanceTimersByTimeAsync(0);
    expect(controlled.workers).toHaveLength(2);
    finish(1);
    expect((await next).status).toBe("ok");
  });

  it("charges only the returned narrowing envelope when a rejected payload exceeds both byte limits", async () => {
    const report = await analysisFixture();
    const limits = { ...DEFAULT_ANALYSIS_TOOL_LIMITS, responseBytes: 512, bytes: 800 };
    const tools = new ReportAnalysisTools(report, limits);
    const result = { status: "ok", complete: true, items: [], coverage: { scan_complete: true, padding: "x".repeat(900) } };
    expect(Buffer.byteLength(JSON.stringify({ ...result, receipt_id: "retrieval-1" }))).toBeGreaterThan(limits.bytes);
    const oversized = tools.invoke("read_report", { pointer: "/title" });
    await vi.waitFor(() => expect(controlled.workers).toHaveLength(1));
    controlled.workers[0]!.emit("message", { result });
    const narrowed = await oversized;
    expect(narrowed.status).toBe("budget");
    expect(narrowed.fatal).not.toBe(true);
    expect(Buffer.byteLength(JSON.stringify(narrowed))).toBeLessThan(limits.bytes);

    // The rejected hypothetical payload must not prevent a later small successful access.
    const next = tools.invoke("read_report", { pointer: "/title" });
    await vi.waitFor(() => expect(controlled.workers).toHaveLength(2));
    finish(1);
    expect((await next).status).toBe("ok");
  });

  it.each([
    { bytes: 400, padding: 300, responseOverflow: false },
    { bytes: 128, padding: 900, responseOverflow: true },
  ])("keeps actual shared admission or returned-envelope exhaustion fatal ($responseOverflow)", async scenario => {
    const report = await analysisFixture();
    const limits = { ...DEFAULT_ANALYSIS_TOOL_LIMITS, responseBytes: 512, bytes: scenario.bytes };
    const tools = new ReportAnalysisTools(report, limits);
    const result = { status: "ok", complete: true, items: [], coverage: { scan_complete: true, padding: "x".repeat(scenario.padding) } };
    const payloadBytes = Buffer.byteLength(JSON.stringify({ ...result, receipt_id: "retrieval-1" }));
    expect(payloadBytes > limits.responseBytes).toBe(scenario.responseOverflow);
    expect(payloadBytes).toBeGreaterThan(limits.bytes);
    const pending = tools.invoke("read_report", { pointer: "/title" });
    await vi.waitFor(() => expect(controlled.workers).toHaveLength(1));
    controlled.workers[0]!.emit("message", { result });
    expect(await pending).toMatchObject({ status: "budget", fatal: true });
  });
});
