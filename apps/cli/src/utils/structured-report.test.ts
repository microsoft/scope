// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { printStructuredReport } from "./structured-report.js";

describe("structured report output", () => {
  it("writes successive chunks before EOF, preserving the original UTF-8 bytes", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    const chunks: Buffer[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, done) { chunks.push(chunk); done(); } });
    const written = () => Buffer.concat(chunks);
    const report = { runs: Array.from({ length: 10_000 }, (_, i) => ({ runId: `r${i}` })), profiles: ["λ"] };
    const bytes = Buffer.from(JSON.stringify(report));
    const splitChar = bytes.indexOf("λ") + 1;

    // Unknown or misleading Content-Length must not select an unbounded JSON.parse path.
    const printing = printStructuredReport(new Response(body, { headers: { "Content-Length": "1" } }), output);
    controller.enqueue(bytes.subarray(0, 40_000));
    controller.enqueue(bytes.subarray(40_000, 80_000));
    await vi.waitFor(() => expect(written().length).toBe(80_000));
    controller.enqueue(bytes.subarray(80_000, splitChar));
    await vi.waitFor(() => expect(written().length).toBe(splitChar));
    controller.enqueue(bytes.subarray(splitChar));
    controller.close();
    await printing;

    expect(written().toString()).toBe(`${JSON.stringify(report)}\n`);
    expect(output.writableEnded).toBe(false);
  });

  it("rejects an interrupted response instead of reporting a successful partial JSON download", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    const wrote = vi.fn();
    const output = new Writable({ write(_chunk, _encoding, done) { wrote(); done(); } });
    const printing = printStructuredReport(new Response(body), output);
    controller.enqueue(Buffer.from('{"runs":[' + " ".repeat(70_000)));
    await vi.waitFor(() => expect(wrote).toHaveBeenCalled());
    controller.error(new Error("download interrupted"));
    await expect(printing).rejects.toThrow("download interrupted");
  });

  it("cancels the outstanding body read when the output pipe closes", async () => {
    // The response deliberately never reaches EOF; only cancellation can release it.
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Buffer.alloc(70_000, 32)); },
      cancel,
    });
    const output = new Writable({ write(_chunk, _encoding, done) { done(new Error("broken pipe")); } });
    await expect(printStructuredReport(new Response(body), output)).rejects.toThrow("broken pipe");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("does not drain the response into memory while the destination is blocked", async () => {
    let produced = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        produced++;
        if (produced === 1) controller.enqueue(Buffer.from('{"runs":['));
        else if (produced < 20) controller.enqueue(Buffer.alloc(70_000, 32));
        else { controller.enqueue(Buffer.from('],"profiles":[]}')); controller.close(); }
      },
    });
    let release: (() => void) | undefined;
    const output = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, done) { if (release) done(); else release = done; },
    });
    const printing = printStructuredReport(new Response(body), output);
    await vi.waitFor(() => expect(release).toBeDefined());
    // At most the bounded stream queues may fill, not all 20 pages.
    expect(produced).toBeLessThan(20);
    release!();
    await printing;
    expect(produced).toBe(20);
  });

  it("waits for the final write instead of succeeding on a truncated output file", async () => {
    const output = new Writable({
      write(_chunk, _encoding, done) { setImmediate(() => done(new Error("disk full"))); },
    });
    await expect(printStructuredReport(Response.json({ runs: [] }), output)).rejects.toThrow("disk full");
  });
});
