// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { addAbortSignal } from "node:stream";
import type { Response } from "express";
import { TaxonomyArtifactError, type BlobStorage, type StructuredReportArtifact } from "shared";
import { exportTaxonomeHtmlInWorker, MAX_OFFLINE_REPORT_BYTES } from "taxonome-report/export";

let exporting = false;

/** Export only the selected stored artifact; never accept a client-supplied storage URL or HTML. */
export async function sendTaxonomeHtml(
  res: Response,
  storage: Pick<BlobStorage, "openBlobReadStream">,
  reportId: string,
  artifact: StructuredReportArtifact,
): Promise<void> {
  if (res.destroyed) return;
  if (exporting) {
    res.setHeader("Retry-After", "2");
    res.status(429).json({ error: "Another offline report is exporting; retry shortly" });
    return;
  }
  exporting = true;
  const controller = new AbortController();
  const onClose = () => { if (!res.writableFinished) controller.abort(); };
  res.once("close", onClose);
  let stage: "storage" | "export" = "storage";
  let oversized = false;
  try {
    // Azure owns storage retries; enforce a hard bound before assembling bytes in memory.
    const { body, contentLength } = await storage.openBlobReadStream(artifact.url, controller.signal);
    if (contentLength !== undefined && contentLength > MAX_OFFLINE_REPORT_BYTES) {
      oversized = true;
      body.destroy();
      throw new Error("Offline report input boundary exceeded");
    }
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of addAbortSignal(controller.signal, body)) {
      const bytes = Buffer.from(chunk);
      length += bytes.length;
      if (length > MAX_OFFLINE_REPORT_BYTES) {
        oversized = true;
        throw new Error("Offline report input boundary exceeded");
      }
      chunks.push(bytes);
    }
    stage = "export";
    const html = await exportTaxonomeHtmlInWorker({
      content: Buffer.concat(chunks, length),
      contentIntegrity: artifact.contentIntegrity,
      presentation: artifact.presentation,
      signal: controller.signal,
    });
    controller.signal.throwIfAborted();
    const filename = reportId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 100) || "report";
    // Force download, never execute stored report data on the authenticated application origin.
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "sandbox allow-scripts allow-downloads");
    res.setHeader("Cache-Control", "private, no-store");
    res.attachment(`${filename}.html`).type("text/html").send(html);
  } catch (error) {
    if (res.destroyed || controller.signal.aborted) return;
    if (error instanceof TaxonomyArtifactError) {
      res.status(error.status).json({ error: "Could not verify the selected Taxonome artifact" });
      return;
    }
    const missing = typeof error === "object" && error !== null && "statusCode" in error && error.statusCode === 404;
    const memoryExceeded = typeof error === "object" && error !== null &&
      "code" in error && error.code === "ERR_WORKER_OUT_OF_MEMORY";
    const status = oversized || memoryExceeded ? 413 : stage === "export" ? 422 : missing ? 404 : 500;
    // Storage exceptions may contain signed URLs; report the stage, not their sensitive messages.
    console.error(`Taxonome HTML download failed for report ${reportId} (${stage}, ${status})`);
    res.status(status).json({ error: oversized
      ? "Offline report exceeds the 32 MiB input boundary"
      : memoryExceeded ? "Report exceeds the 256 MiB offline export working-memory boundary"
      : stage === "export" ? "Stored Taxonome report failed validation or integrity checks"
      : missing ? "Structured report artifact not found" : "Could not load Taxonome report artifact" });
  } finally {
    exporting = false;
    res.off("close", onClose);
    controller.abort();
  }
}
