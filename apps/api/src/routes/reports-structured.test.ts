// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import { PassThrough, Readable } from "node:stream";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { ReportDocument } from "shared";
import { exportTaxonomeHtmlInWorker as exportTaxonomeHtml, MAX_OFFLINE_REPORT_BYTES } from "taxonome-report/export";
import type { RouteContext } from "../route-context.js";
import { registerReportsRoutes } from "./reports.js";

vi.mock("taxonome-report/export", async importOriginal => ({
  ...await importOriginal<typeof import("taxonome-report/export")>(),
  exportTaxonomeHtmlInWorker: vi.fn(),
}));

/** Only the report lookup supplies the internal blob location; the client never receives it. */
function downloadApp(
  openBlobReadStream: RouteContext["blobStorage"]["openBlobReadStream"],
  content?: string,
  overrides: Partial<ReportDocument> = {},
) {
  const app = express();
  const ctx = {
    app,
    registry: new OpenAPIRegistry(),
    reportCollection: {
      findOne: vi.fn().mockResolvedValue({
        _id: "report-1",
        projectId: "project-1",
        experimentId: "experiment-1",
        experimentExecutionId: "execution-1",
        status: "completed",
        ...(content !== undefined ? { content } : {}),
        structuredArtifact: {
          schemaId: "scope.experiment-readout",
          schemaVersion: "1.0",
          contentType: "application/json",
          url: "https://storage.example/snapshots/structured.json",
        },
        createdAt: new Date(),
        ...overrides,
      }),
    },
    blobStorage: { openBlobReadStream },
  } as unknown as RouteContext;
  registerReportsRoutes(ctx);
  return app;
}

const downloadPath = "/api/v1/reports/report-1/structured";

describe("offline Taxonome HTML download", () => {
  const structuredArtifact = {
    schemaId: "taxonome/interactive-report", schemaVersion: "1",
    contentType: "application/json" as const, url: "https://storage.example/frozen.json",
    contentIntegrity: { sizeBytes: 2, sha256: "a".repeat(64) },
    presentation: { schema_version: "taxonome/report-presentation/v1" as const },
  };

  it("exports original bytes and presentation as a sandboxed attachment without a selected project", async () => {
    const bytes = Buffer.from("{}");
    const open = vi.fn().mockResolvedValue({ body: Readable.from([bytes]), contentLength: bytes.length });
    vi.mocked(exportTaxonomeHtml).mockResolvedValueOnce("<!doctype html><title>Offline</title>");
    const response = await request(downloadApp(open, undefined, { structuredArtifact }))
      .get("/api/v1/reports/report-1/html");
    expect(response.status).toBe(200);
    expect(response.headers["content-disposition"]).toContain('attachment; filename="report-1.html"');
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["content-security-policy"]).toContain("sandbox");
    expect(response.headers["cache-control"]).toContain("no-store");
    expect(exportTaxonomeHtml).toHaveBeenLastCalledWith({
      content: bytes, contentIntegrity: structuredArtifact.contentIntegrity,
      presentation: structuredArtifact.presentation, signal: expect.any(AbortSignal),
    });
  });

  it("does not export non-Taxonome or incomplete reports", async () => {
    const open = vi.fn();
    expect((await request(downloadApp(open)).get("/api/v1/reports/report-1/html")).status).toBe(404);
    expect((await request(downloadApp(open, undefined, { structuredArtifact, status: "running" }))
      .get("/api/v1/reports/report-1/html")).status).toBe(404);
    expect(open).not.toHaveBeenCalled();
  });

  it("rejects integrity failures before sending HTML", async () => {
    vi.mocked(exportTaxonomeHtml).mockRejectedValueOnce(new Error("Integrity mismatch"));
    const response = await request(downloadApp(
      async () => ({ body: Readable.from(["{}"]) }), undefined, { structuredArtifact },
    )).get("/api/v1/reports/report-1/html");
    expect(response.status).toBe(422);
    expect(response.headers).not.toHaveProperty("content-disposition");
    expect(response.body.error).toContain("validation or integrity");
  });

  it("rejects oversized storage before reading or exporting it", async () => {
    const body = Readable.from(["{}"]);
    const response = await request(downloadApp(
      async () => ({ body, contentLength: MAX_OFFLINE_REPORT_BYTES + 1 }), undefined, { structuredArtifact },
    )).get("/api/v1/reports/report-1/html");
    expect(response.status).toBe(413);
    expect(body.destroyed).toBe(true);
    expect(response.headers).not.toHaveProperty("content-disposition");
  });

  it("limits simultaneous exports and aborts storage when the downloading client leaves", async () => {
    const body = new PassThrough();
    const open = vi.fn(async () => ({ body }));
    const app = downloadApp(open, undefined, { structuredArtifact });
    const first = request(app).get("/api/v1/reports/report-1/html");
    const ended = first.then(() => undefined, () => undefined);
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    const second = await request(app).get("/api/v1/reports/report-1/html");
    expect(second.status).toBe(429);
    expect(second.headers["retry-after"]).toBe("2");
    first.abort();
    await ended;
    await vi.waitFor(() => expect(body.destroyed).toBe(true));
  });
});

describe("stored report Markdown download", () => {
  it("downloads exact UTF-8 content without opening storage or generating a report", async () => {
    const markdown = "# Retained report\n\nOriginal evidence: caf\u00e9.\n";
    const open = vi.fn();
    const response = await request(downloadApp(open, markdown)).get("/api/v1/reports/report-1/markdown");
    expect(response.status).toBe(200);
    expect(response.headers["content-disposition"]).toContain("report-1.md");
    expect(response.headers["content-type"]).toContain("text/markdown");
    expect(response.text).toBe(markdown);
    expect(open).not.toHaveBeenCalled();
  });

  it("does not fabricate Markdown for a report without stored content", async () => {
    const response = await request(downloadApp(vi.fn())).get("/api/v1/reports/report-1/markdown");
    expect(response.status).toBe(404);
    expect(response.body.error).toBe("Report Markdown not found");
    expect(response.headers).not.toHaveProperty("content-disposition");
  });
});

describe("structured report download", () => {
  it("proxies ordinary stored JSON as a parseable attachment", async () => {
    const readout = { meta: { experimentExecutionId: "execution-1" }, runs: [], profiles: [] };
    const bytes = Buffer.from(JSON.stringify(readout));
    const open = vi.fn().mockResolvedValue({ body: Readable.from([bytes]), contentLength: bytes.length });
    const response = await request(downloadApp(open)).get(downloadPath);

    expect(response.status).toBe(200);
    expect(response.headers["content-disposition"]).toContain(
      "report-1.structured.json",
    );
    expect(response.headers["content-length"]).toBe(String(bytes.length));
    expect(response.body).toEqual(readout);
    expect(open).toHaveBeenCalledWith(
      "https://storage.example/snapshots/structured.json", expect.any(AbortSignal),
    );
  });

  it("delivers successive parts of a large v1 report before the blob finishes", async () => {
    const source = new PassThrough();
    const open = vi.fn().mockResolvedValue({ body: source });
    const readout = {
      runs: Array.from({ length: 10_000 }, (_, i) => ({ runId: `r${i}` })),
      profiles: [{ profileId: "p" }],
    };
    const [runs, profiles] = JSON.stringify(readout).split(',"profiles":');
    source.write(runs);

    // Neither subsequent part is available from storage until the preceding part reaches HTTP.
    const response = await request(downloadApp(open)).get(downloadPath).buffer(true)
      .timeout({ deadline: 3000 })
      .parse((incoming, done) => {
        let text = "";
        incoming.setEncoding("utf8");
        incoming.on("data", (chunk: string) => {
          text += chunk;
          if (text === runs) source.write(',"profiles":');
          if (text.endsWith(',"profiles":')) source.end(profiles);
        });
        incoming.on("end", () => done(null, JSON.parse(text)));
      });
    expect(response.status).toBe(200);
    expect(response.body).toEqual(readout);
  });

  it.each([404, 500])("returns a safe error if the blob cannot open (%i)", async (statusCode) => {
    const open = vi.fn().mockRejectedValue(Object.assign(new Error("https://storage.invalid/?sig=private"), { statusCode }));
    const response = await request(downloadApp(open)).get(downloadPath);
    expect(response.status).toBe(statusCode);
    expect(response.body.error).toMatch(/artifact/);
    expect(response.text).not.toContain("storage.invalid");
    expect(response.headers).not.toHaveProperty("location");
  });

  it("can still send a JSON error if the first storage read fails", async () => {
    const body = new Readable({ read() { this.destroy(new Error("https://storage.invalid")); } });
    const response = await request(downloadApp(async () => ({ body, contentLength: 900 }))).get(downloadPath);
    expect(response.status).toBe(500);
    expect(response.headers).not.toHaveProperty("content-disposition");
    expect(response.body.error).toBe("Could not download structured report artifact");
  });

  it("terminates rather than appending an error after headers have been sent", async () => {
    const source = new PassThrough();
    source.write('{"runs":[');
    const download = request(downloadApp(async () => ({ body: source }))).get(downloadPath)
      .timeout({ deadline: 3000 }).buffer(true)
      .parse((incoming, done) => {
        incoming.on("data", () => source.destroy(new Error("storage read failed")));
        incoming.on("end", () => done(null, {}));
      });
    await expect(download).rejects.toThrow(/aborted|reset/i);
  });

  it("aborts storage reads when the download client disconnects", async () => {
    const source = new PassThrough();
    const open = vi.fn(async (_url: string, signal?: AbortSignal) => {
      source.write('{"runs":[');
      return { body: source };
    });
    let received = false;
    await request(downloadApp(open)).get(downloadPath).buffer(true)
      .timeout({ deadline: 3000 })
      .parse((incoming, done) => {
        incoming.once("data", () => {
          received = true;
          incoming.destroy();
          done(null, {});
        });
      }).catch(() => undefined); // A cancelled transfer may surface ECONNRESET.
    expect(received).toBe(true);
    await vi.waitFor(() => expect(open.mock.calls[0]?.[1]?.aborted).toBe(true));
    expect(source.destroyed).toBe(true);
  });

  it("filters non-deleted experiment reports by the exact execution and project", async () => {
    const app = express();
    app.use(express.json());
    const toArray = vi.fn().mockResolvedValue([{
      _id: "report-1",
      projectId: "project-1",
      experimentId: "experiment-1",
      experimentExecutionId: "execution-1",
      status: "completed",
      createdAt: new Date("2026-10-13T12:00:00.000Z"),
    }]);
    const find = vi.fn(() => ({
      sort: vi.fn(() => ({ toArray })),
    }));
    const ctx = {
      app,
      registry: new OpenAPIRegistry(),
      reportCollection: { find },
      requestCollection: {
        find: vi.fn(() => ({ toArray: vi.fn().mockResolvedValue([]) })),
      },
    } as unknown as RouteContext;
    registerReportsRoutes(ctx);

    const response = await request(app).get(
      "/api/v1/reports?projectId=project-1&experimentId=experiment-1&experimentExecutionId=execution-1",
    );

    expect(response.status).toBe(200);
    expect(find).toHaveBeenCalledWith({
      deletedAt: { $exists: false },
      projectId: "project-1",
      experimentId: "experiment-1",
      experimentExecutionId: "execution-1",
      manualApprovalPending: { $exists: false },
    });
    expect(response.body[0]).toMatchObject({
      id: "report-1",
      experimentId: "experiment-1",
      experimentExecutionId: "execution-1",
    });
  });
});
