// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { interactiveReportSchema, type InteractiveReport } from "taxonomy-engine";
import { z } from "zod";

export const MAX_OFFLINE_REPORT_BYTES = 32 * 1024 * 1024;
const integritySchema = z.object({
  sizeBytes: z.number().int().positive().max(MAX_OFFLINE_REPORT_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const presentationSchema = z.object({
  schema_version: z.literal("taxonome/report-presentation/v1").optional(),
  primary_outcome: z.object({
    kind: z.enum(["taxonomy", "imported-criterion", "imported-gate"]),
    metric_key: z.string().min(1), label: z.string(),
  }).strict().optional(),
}).strict();
let browserBundle: Promise<string> | undefined;

export interface TaxonomeHtmlOptions {
  /** Original stored UTF-8 bytes, not a parsed/re-serialized substitute. Maximum 32 MiB. */
  content: Uint8Array;
  /** Optional recorded size/hash; a mismatch fails before producing an attachment. */
  contentIntegrity?: { sizeBytes: number; sha256: string };
  /** Original non-executable presentation settings; defaults to the report's own headline. */
  presentation?: unknown;
  signal?: AbortSignal;
}

/** Isolate expensive validation/bundling from the API event loop with a bounded working heap. */
export function exportTaxonomeHtmlInWorker(options: TaxonomeHtmlOptions): Promise<string> {
  options.signal?.throwIfAborted();
  if (!options.content.length || options.content.length > MAX_OFFLINE_REPORT_BYTES) {
    return Promise.reject(new Error("Offline report exceeds the 32 MiB input boundary"));
  }
  return new Promise((resolve, reject) => {
    const content = new Uint8Array(options.content).buffer;
    const worker = new Worker(new URL("../dist/export-worker.js", import.meta.url), {
      workerData: { content, contentIntegrity: options.contentIntegrity, presentation: options.presentation },
      transferList: [content],
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    const abort = () => { reject(options.signal?.reason); void worker.terminate(); };
    const cleanup = () => options.signal?.removeEventListener("abort", abort);
    options.signal?.addEventListener("abort", abort, { once: true });
    let received = false;
    worker.once("message", (html: unknown) => {
      received = true;
      cleanup();
      if (typeof html !== "string") reject(new Error("Invalid offline export worker result"));
      else resolve(html);
    });
    worker.once("error", error => { cleanup(); reject(error); });
    worker.once("exit", code => {
      cleanup();
      if (!received) reject(new Error(`Offline export worker exited before producing HTML (${code})`));
    });
  });
}

/** Validate the original object rather than a projection: saved analysis is bound to the exact report. */
function assertReportShape(value: unknown): asserts value is InteractiveReport {
  interactiveReportSchema.parse(value);
}

/** Export original complete JSON and presentation through the same trusted interactive renderer.
 * The caller owns storage access. No inference, network access, or report regeneration occurs.
 */
export async function exportTaxonomeHtml(options: TaxonomeHtmlOptions): Promise<string> {
  const { signal } = options;
  signal?.throwIfAborted();
  if (!options.content.length || options.content.length > MAX_OFFLINE_REPORT_BYTES) throw new Error("Offline report exceeds the 32 MiB input boundary");
  // Keep the bytes immutable across the async replay/read before embedding the original download.
  const content = Buffer.from(options.content);
  const sha256 = createHash("sha256").update(content).digest("hex");
  if (options.contentIntegrity) {
    const integrity = integritySchema.parse(options.contentIntegrity);
    if (content.byteLength !== integrity.sizeBytes || sha256 !== integrity.sha256) throw new Error("Offline report integrity mismatch");
  }
  const report: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content));
  // Validate without projecting the source: original bytes and all retained records stay intact.
  assertReportShape(report);
  if (report.analysis) {
    const { validateExistingReportAnalysis } = await import("taxonomy-engine/report-analysis");
    await validateExistingReportAnalysis(report);
    signal?.throwIfAborted();
  }
  const presentation = presentationSchema.parse(options.presentation ?? {});
  browserBundle ??= readFile(new URL("../dist/offline-bundle.js", import.meta.url), "utf8").catch(error => {
    browserBundle = undefined;
    throw error;
  });
  const script = (await browserBundle).replace(/<\/script/gi, "<\\/script");
  signal?.throwIfAborted();
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="report-json-sha256" content="${sha256}">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'">
<title>Taxonome interactive report</title>
<script>(()=>{const theme=new URLSearchParams(location.search).get("clawpilotTheme")||(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light");document.documentElement.dataset.theme=theme;})();</script>
<style>:root{color-scheme:light}html[data-theme="dark"]{color-scheme:dark}body{margin:0;font:16px/1.5 "Segoe UI",Aptos,Calibri,sans-serif}main{max-width:1440px;margin:auto;padding:24px 40px}.offline-source{font-size:12px}</style>
</head><body><main>
<p class="offline-source">Offline Taxonome report · original assessments and provenance · <a id="source-json" download="taxonome-report.json">Download original JSON (byte-identical)</a></p>
<p id="load-status" role="status">Loading complete interactive report…</p><div id="report"></div>
<noscript>This interactive report requires JavaScript. All report data is embedded in this file.</noscript>
</main>
<script id="report-json" type="application/octet-stream">${content.toString("base64")}</script>
<script id="report-presentation" type="application/octet-stream">${Buffer.from(JSON.stringify(presentation)).toString("base64")}</script>
<script>${script}</script></body></html>`;
}
