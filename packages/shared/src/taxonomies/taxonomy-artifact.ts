// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { BlobStorage } from "../storage/blob-storage.js";
import type { RunState } from "../types/types.js";
import { TaxonomyRunResultResponseSchema } from "./taxonomy-run-result-schema.js";

const inflate = promisify(gunzip);
const configured = Number(process.env.TAXONOMY_RESULT_MAX_BYTES);
const MiB = 1024 * 1024;
/** Hard bounds apply even to corrupt references or an accidental environment override. */
export const TAXONOMY_LIMITS = Object.freeze({
  resultBytes: Number.isSafeInteger(configured) && configured > 0 ? Math.min(configured, 32 * MiB) : 10 * MiB,
  elements: 4096,
  members: 4096,
  page: 16,
  totalBytes: 32 * MiB,
  markdownBytes: 256 * 1024,
});

export class TaxonomyArtifactError extends Error {
  constructor(readonly status: 409 | 413 | 502, message: string) { super(message); }
}

export function taxonomySha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type BlobReader = Pick<BlobStorage, "openBlobReadStream">;

/** Cap the actual stream as well as Content-Length, and cancel the Azure read on every exit. */
export async function readTaxonomyBytes(storage: BlobReader, url: string, limit: number): Promise<Buffer> {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > TAXONOMY_LIMITS.totalBytes) {
    throw new RangeError("Invalid taxonomy artifact byte limit");
  }
  const abort = new AbortController();
  try {
    const { body, contentLength } = await storage.openBlobReadStream(url, abort.signal);
    try {
      if ((contentLength ?? 0) > limit) throw new TaxonomyArtifactError(413, "Taxonomy artifact exceeds the byte limit");
      // Grow a bounded buffer, not an array of potentially millions of tiny chunks.
      let bytes = Buffer.alloc(0);
      let length = 0;
      for await (const chunk of body as AsyncIterable<Buffer>) {
        const next = length + chunk.byteLength;
        if (next > limit) throw new TaxonomyArtifactError(413, "Taxonomy artifact exceeds the byte limit");
        if (next > bytes.length) {
          const grown = Buffer.allocUnsafe(Math.min(limit, Math.max(next, bytes.length * 2)));
          bytes.copy(grown, 0, 0, length);
          bytes = grown;
        }
        bytes.set(chunk, length);
        length = next;
      }
      return bytes.subarray(0, length);
    } finally {
      body.destroy();
    }
  } catch (error) {
    if (error instanceof TaxonomyArtifactError) throw error;
    throw new TaxonomyArtifactError(502, "Taxonomy artifact is unavailable");
  } finally {
    abort.abort();
  }
}

/** A readout charges even corrupt members against its cumulative compressed and expanded budgets. */
export interface TaxonomyInputBudget { wire: number; expanded: number }

/** Verify the stored (expanded) SHA and size while retaining the original gzip download bytes. */
export async function readTaxonomyEvaluation(
  storage: BlobReader,
  ref: NonNullable<RunState["taxonomyEvaluation"]>,
  budget?: TaxonomyInputBudget,
) {
  if (!Number.isSafeInteger(ref.sizeBytes) || ref.sizeBytes <= 0) {
    throw new TaxonomyArtifactError(409, "Invalid taxonomy evaluation size");
  }
  if (ref.sizeBytes > Math.min(TAXONOMY_LIMITS.resultBytes, budget?.expanded ?? Infinity)) {
    throw new TaxonomyArtifactError(413, "Taxonomy evaluation exceeds the expanded byte limit");
  }
  const compressed = await readTaxonomyBytes(storage, ref.url, Math.min(TAXONOMY_LIMITS.resultBytes, budget?.wire ?? Infinity));
  if (budget) {
    budget.wire -= compressed.length;
    budget.expanded -= ref.sizeBytes;
  }
  let bytes: Buffer;
  try {
    bytes = await inflate(compressed, { maxOutputLength: ref.sizeBytes });
  } catch {
    throw new TaxonomyArtifactError(409, "Invalid gzip or expanded size mismatch");
  }
  if (bytes.length !== ref.sizeBytes || taxonomySha256(bytes) !== ref.contentSha256) {
    throw new TaxonomyArtifactError(409, "Taxonomy evaluation size or SHA-256 mismatch");
  }
  return { compressed, bytes };
}

/** Validate before returning JSON; don't construct an unbounded Zod issue list for malformed results. */
export function parseTaxonomyEvaluation(bytes: Buffer, runId: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new TaxonomyArtifactError(409, "Invalid taxonomy evaluation JSON");
  }
  if (raw && typeof raw === "object" && "results" in raw && Array.isArray(raw.results) &&
      raw.results.length > TAXONOMY_LIMITS.elements) {
    throw new TaxonomyArtifactError(413, "Taxonomy evaluation exceeds the result count limit");
  }
  const parsed = TaxonomyRunResultResponseSchema.safeParse(raw);
  if (!parsed.success || parsed.data.run.id !== runId) {
    throw new TaxonomyArtifactError(409, "Invalid taxonomy evaluation schema or exact run");
  }
  return parsed.data;
}
