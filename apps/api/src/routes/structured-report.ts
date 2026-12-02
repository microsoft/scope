// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { once } from "node:events";
import { addAbortSignal } from "node:stream";
import type { Response } from "express";
import type { BlobStorage } from "shared";

/** Proxy the selected report's trusted, worker-published JSON; never redirect to storage. */
export async function sendStructuredReport(
  res: Response,
  storage: Pick<BlobStorage, "openBlobReadStream">,
  reportId: string,
  artifactUrl: string,
): Promise<void> {
  // The client may already have disconnected during the report lookup.
  if (res.destroyed) return;
  const controller = new AbortController();
  const onClose = () => { if (!res.writableFinished) controller.abort(); };
  res.once("close", onClose);
  try {
    // Azure handles retries/resumption; never replay bytes after starting the response.
    const { body, contentLength } = await storage.openBlobReadStream(artifactUrl, controller.signal);
    res.attachment(`${reportId}.structured.json`);
    if (contentLength !== undefined) res.setHeader("Content-Length", contentLength);

    // Unlike pipeline(body, res), this leaves the socket usable for a JSON error if
    // the very first read fails, but never pulls another chunk while the socket is full.
    for await (const bytes of addAbortSignal(controller.signal, body)) {
      if (!res.write(bytes)) await once(res, "drain", { signal: controller.signal });
    }
    res.end();
  } catch (error) {
    // An interrupted stream is a failed download, not successful JSON with an error appended.
    if (res.destroyed) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    // Storage exceptions can include the account URL and signed query parameters.
    res.removeHeader("Content-Disposition");
    res.removeHeader("Content-Length");
    const missing = typeof error === "object" && error !== null && "statusCode" in error && error.statusCode === 404;
    res.status(missing ? 404 : 500).json({
      error: missing ? "Structured report artifact not found" : "Could not download structured report artifact",
    });
  } finally {
    res.off("close", onClose);
    controller.abort();
  }
}
