// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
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
): Promise<void> {
  const index = await readIndex(response);
  async function* parts() {
    const hash = createHash("sha256");
    let size = 0;
    for (let part = 0; part < index.partCount; part++) {
      const params = new URLSearchParams({ part: String(part), generation: index.generation });
      const fragment = await apiFetch(url, `${path}?${params}`, { projectId });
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

  // Keep the destination (including stdout) untouched on a stale generation, corrupt part, or failed download.
  const temp = join(output ? dirname(resolve(output)) : tmpdir(), `.scope-taxonomy-${randomUUID()}.partial`);
  const file = await open(temp, "wx", 0o600);
  try {
    await pipeline(Readable.from(parts(), { objectMode: false }), file.createWriteStream());
    if (output) await rename(temp, resolve(output));
    else await pipeline(createReadStream(temp), process.stdout, { end: false });
  } finally {
    await file.close();
    await rm(temp, { force: true });
  }
}
