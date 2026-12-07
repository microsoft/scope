// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { TAXONOMY_LIMITS, parseTaxonomyEvaluation, readTaxonomyBytes, readTaxonomyEvaluation, taxonomySha256 } from "./taxonomy-artifact.js";

describe("bounded taxonomy artifacts", () => {
  it("rejects oversized advertised or actual bytes, destroying the stream and aborting the request", async () => {
    for (const contentLength of [100, undefined, 1]) {
      const body = Readable.from([Buffer.alloc(4), Buffer.alloc(5)]);
      const openBlobReadStream = vi.fn(async (_url: string, _signal?: AbortSignal) => ({ body, contentLength }));
      await expect(readTaxonomyBytes({ openBlobReadStream }, "artifact", 8)).rejects.toMatchObject({ status: 413 });
      expect(openBlobReadStream.mock.calls[0][1]?.aborted).toBe(true);
      expect(body.destroyed).toBe(true);
    }
  });

  it("enforces each member's wire and expanded limits and caps inflation at the declared size", async () => {
    const bytes = Buffer.alloc(1024);
    const compressed = gzipSync(bytes);
    const storage = { openBlobReadStream: vi.fn(async () => ({ body: Readable.from([compressed]) })) };
    const ref = { url: "artifact", schemaVersion: "v1", contentSha256: taxonomySha256(bytes), sizeBytes: bytes.length };
    const verified = await readTaxonomyEvaluation(storage, ref);
    expect(verified.compressed).toEqual(compressed);
    await expect(readTaxonomyEvaluation(storage, { ...ref, sizeBytes: TAXONOMY_LIMITS.resultBytes + 1 }))
      .rejects.toMatchObject({ status: 413 });
    expect(storage.openBlobReadStream).toHaveBeenCalledTimes(1);
    await expect(readTaxonomyEvaluation(storage, { ...ref, sizeBytes: 1 })).rejects.toMatchObject({ status: 409 });
    storage.openBlobReadStream.mockResolvedValue(Object.assign({ body: Readable.from([compressed]) },
      { contentLength: TAXONOMY_LIMITS.resultBytes + 1 }));
    await expect(readTaxonomyEvaluation(storage, ref)).rejects.toMatchObject({ status: 413 });
  });

  it("rejects excessive result counts before trying to validate each item", () => {
    const bytes = Buffer.from(JSON.stringify({ results: Array(TAXONOMY_LIMITS.elements + 1).fill({}) }));
    expect(() => parseTaxonomyEvaluation(bytes, "run")).toThrow(/result count limit/);
  });
});
