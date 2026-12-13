// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, writeFileSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { TAXONOMY_PARTS, TaxonomyPartsSummarySchema } from "shared/taxonomy-readout-parts";
import { apiFetch, readApiError } from "./api-client.js";

/** Do not trust Content-Length or assume that a stream chunk ends on a character boundary. */
async function* responseBytes(response: Response, maxBytes: number): AsyncGenerator<Uint8Array> {
  if (!response.body) throw new Error("Missing Taxonome download body");
  const reader = response.body.getReader();
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      size += value.byteLength;
      if (size > maxBytes) throw new Error("Taxonome download exceeds the response limit");
      yield value;
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

/** Validate the public reconstruction contract; never send credentials to a URL supplied by an index. */
async function readIndex(response: Response) {
  const buffer = Buffer.allocUnsafe(TAXONOMY_PARTS.indexBytes);
  let length = 0;
  for await (const chunk of responseBytes(response, buffer.length)) {
    buffer.set(chunk, length);
    length += chunk.byteLength;
  }
  const raw: unknown = JSON.parse(buffer.toString("utf8", 0, length));
  const parsed = TaxonomyPartsSummarySchema.safeParse(raw);
  if (!parsed.success || String(parsed.data.partCount) !== response.headers.get("X-Taxonome-Parts") ||
      parsed.data.totalBytes < parsed.data.partCount || parsed.data.totalBytes > parsed.data.partCount * TAXONOMY_PARTS.partBytes) {
    throw new Error("Invalid Taxonome readout parts index");
  }
  return parsed.data;
}

/** Reassemble a single immutable generation, verifying the logical document before publishing it. */
export async function downloadPartitionedReadout(
  response: Response, url: string, path: string, projectId: string, output?: string,
  expected?: { generation: string; memberCount: number; sizeBytes: number; sha256: string },
): Promise<void> {
  const index = await readIndex(response);
  if (expected && (index.partCount > 4 || index.generation !== expected.generation || index.memberCount !== expected.memberCount ||
      index.totalBytes !== expected.sizeBytes || index.sha256 !== expected.sha256)) {
    throw new Error("Complete readout index does not match the selected publication");
  }
  async function* parts() {
    const hash = createHash("sha256");
    let size = 0;
    for (let part = 0; part < index.partCount; part++) {
      const request = new URL(path, "https://scope.invalid");
      request.searchParams.set("part", String(part));
      request.searchParams.set("generation", index.generation);
      const fragment = await apiFetch(url, `${request.pathname}${request.search}`, { projectId });
      if (!fragment.ok) throw await readApiError(fragment);
      if (fragment.headers.get("content-type")?.split(";")[0] !== "application/octet-stream") {
        await fragment.body?.cancel();
        throw new Error(`Unexpected Taxonome readout part ${part} content type`);
      }

      let partBytes = 0;
      for await (const bytes of responseBytes(fragment, Math.min(TAXONOMY_PARTS.partBytes, index.totalBytes - size))) {
        size += bytes.byteLength;
        partBytes += bytes.byteLength;
        hash.update(bytes);
        yield bytes;
      }
      if (!partBytes) throw new Error(`Empty Taxonome readout part ${part}`);
    }
    if (size !== index.totalBytes || hash.digest("hex") !== index.sha256) {
      throw new Error("Taxonome readout size or SHA-256 mismatch");
    }
  }

  await publishReadout(parts(), output);
}

/** Stage privately in the destination directory: only a complete, verified write replaces the old file. */
async function publishReadout(bytes: Iterable<Uint8Array> | AsyncIterable<Uint8Array>, output?: string): Promise<void> {
  const temp = join(output ? dirname(resolve(output)) : tmpdir(), `.scope-taxonomy-${randomUUID()}.partial`);
  const file = await open(temp, "wx", 0o600);
  try {
    await pipeline(Readable.from(bytes, { objectMode: false }), file.createWriteStream());
    if (output) await rename(temp, resolve(output));
    else await pipeline(createReadStream(temp), process.stdout, { end: false });
  } finally {
    await file.close();
    await rm(temp, { force: true });
  }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Validate public selectors and integrity before issuing authenticated artifact requests. */
function completeReference(value: unknown) {
  const status = record(value);
  const artifact = record(status.interactive);
  const integrity = record(artifact.contentIntegrity);
  const { experimentExecutionId, taxonomyRevisionId } = status;
  const { generation, memberCount } = artifact;
  const { sizeBytes, sha256 } = integrity;
  if (status.status !== "done" || artifact.status !== "done" || artifact.schemaVersion !== "taxonome/interactive-report/v1" ||
      typeof experimentExecutionId !== "string" || !experimentExecutionId || typeof taxonomyRevisionId !== "string" || !taxonomyRevisionId ||
      typeof generation !== "string" || !generation || typeof memberCount !== "number" || !Number.isSafeInteger(memberCount) ||
      memberCount < 1 || memberCount > 10_000 || typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 1 || sizeBytes > 128 * 1024 * 1024 || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error("The complete interactive report is not ready or exceeds its safety limit; summary JSON/Markdown remain available.");
  }
  return { experimentExecutionId, taxonomyRevisionId, generation, memberCount, sizeBytes, sha256 };
}

/** Download the same complete generation as Portal, never arbitrary artifact-selected URLs. */
export async function downloadCompleteTaxonomyReadout(
  url: string, path: string, projectId: string, output?: string, executionId?: string, html = false,
): Promise<void> {
  const statusResponse = await apiFetch(url, executionId ? `${path}?executionId=${encodeURIComponent(executionId)}` : path, { projectId });
  if (!statusResponse.ok) throw await readApiError(statusResponse);
  const status: unknown = await statusResponse.json();
  const reference = completeReference(status);
  if (executionId && reference.experimentExecutionId !== executionId) throw new Error("Readout execution mismatch");
  const params = new URLSearchParams({ executionId: reference.experimentExecutionId,
    taxonomyRevisionId: reference.taxonomyRevisionId, generation: reference.generation });
  const completePath = `${path}/interactive/${html ? "html" : "json"}?${params}`;
  const response = await apiFetch(url, completePath, { projectId });
  if (!response.ok) throw await readApiError(response);
  if (html) {
    if (!output) throw new Error("Offline HTML requires an output file");
    if (response.headers.get("content-type")?.split(";")[0] !== "text/html") throw new Error("Invalid offline HTML response");
    const chunks: Uint8Array[] = [];
    for await (const chunk of responseBytes(response, 128 * 1024 * 1024)) chunks.push(chunk);
    writeFileSync(resolve(output), Buffer.concat(chunks));
    return;
  }
  if (response.headers.has("X-Taxonome-Parts")) {
    await downloadPartitionedReadout(response, url, completePath, projectId, output, reference);
    return;
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of responseBytes(response, reference.sizeBytes)) chunks.push(chunk);
  const content = Buffer.concat(chunks);
  if (content.length !== reference.sizeBytes || createHash("sha256").update(content).digest("hex") !== reference.sha256) {
    throw new Error("Complete readout size or SHA-256 mismatch");
  }
  if (output) await publishReadout([content], output);
  else process.stdout.write(content);
}
