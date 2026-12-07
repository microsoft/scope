// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import {
  TAXONOMY_PARTS as P, TaxonomyPartsIndexSchema, taxonomyGroupFile, taxonomyPartFile, taxonomySha256,
  type BlobStorage, type TaxonomyBlobIntegrity,
} from "shared";

type Writer = Pick<BlobStorage, "uploadJsonStream" | "uploadText">;

/** Reblock small JSON tokens (or one large member) without retaining a whole output part. */
async function* blocks(source: AsyncIterable<Buffer>, capacity: number) {
  let block = Buffer.allocUnsafe(capacity);
  let used = 0;
  for await (const bytes of source) {
    let offset = 0;
    while (offset < bytes.length) {
      const length = Math.min(capacity - used, bytes.length - offset);
      bytes.copy(block, used, offset, offset + length);
      used += length;
      offset += length;
      if (used === capacity) {
        yield block;
        block = Buffer.allocUnsafe(capacity);
        used = 0;
      }
    }
  }
  if (used) yield block.subarray(0, used);
}

/** Upload and authenticate a bounded descriptor, never the manifest of all parts at once. */
async function indexBlob(storage: Writer, path: string, value: unknown) {
  const text = JSON.stringify(value);
  const bytes = Buffer.from(text);
  if (bytes.length > P.indexBytes) throw new Error("Typed readout index exceeds its byte limit");
  const url = await storage.uploadText(path, text, "application/json");
  return { url, integrity: { sizeBytes: bytes.length, sha256: taxonomySha256(bytes) } };
}

/**
 * Persist one stream of canonical v1 bytes. Part zero alone is an ordinary v1 download.
 * The worker stages other parts and the two-level index under the same private lease path.
 */
export async function writeTaxonomyParts(
  storage: Writer, prefix: string, generation: string, memberCount: number, source: AsyncIterable<Buffer>,
  assertOwned: () => Promise<void>, { partBytes = P.partBytes, partsPerGroup = P.partsPerGroup }:
    { partBytes?: number; partsPerGroup?: number } = {},
) {
  if (!Number.isSafeInteger(partBytes) || partBytes < 1 || partBytes > P.partBytes ||
      !Number.isSafeInteger(partsPerGroup) || partsPerGroup < 1 || partsPerGroup > P.partsPerGroup) {
    throw new Error("Invalid typed readout partition bounds");
  }
  const iterator = blocks(source, Math.min(P.blockBytes, partBytes));
  const groups: TaxonomyBlobIntegrity[] = [];
  let parts: TaxonomyBlobIntegrity[] = [];
  let partCount = 0;
  let totalBytes = 0;
  const wholeHash = createHash("sha256");

  try {
    let next = await iterator.next();
    let offset = 0;
    if (next.done) throw new Error("Empty typed readout JSON");
    while (!next.done) {
      await assertOwned();
      const partHash = createHash("sha256");
      let sizeBytes = 0;
      let drained = false;
      async function* part() {
        while (!next.done && sizeBytes < partBytes) {
          const bytes = next.value.subarray(offset, offset + partBytes - sizeBytes);
          sizeBytes += bytes.length;
          offset += bytes.length;
          partHash.update(bytes);
          wholeHash.update(bytes);
          yield bytes;
          if (offset === next.value.length) {
            next = await iterator.next();
            offset = 0;
          }
        }
        drained = true;
      }
      const stream = Readable.from(part(), { objectMode: false, highWaterMark: P.blockBytes });
      const url = await storage.uploadJsonStream(`${prefix}/${taxonomyPartFile(partCount)}`, stream);
      if (!drained || !stream.readableEnded) throw new Error("Incomplete typed readout part upload");
      const integrity = { sizeBytes, sha256: partHash.digest("hex") };
      totalBytes += sizeBytes;
      partCount++;
      if (partCount === 1 && next.done) return { jsonUrl: url, jsonIntegrity: integrity };

      parts.push(integrity);
      if (parts.length === partsPerGroup || next.done) {
        if (groups.length >= P.maxGroups) throw new Error("Invalid typed readout descriptor count");
        const group = await indexBlob(storage, `${prefix}/${taxonomyGroupFile(groups.length)}`,
          { generation, firstPart: partCount - parts.length, parts });
        groups.push(group.integrity);
        parts = [];
      }
    }
    const root = TaxonomyPartsIndexSchema.parse({
      schemaVersion: "scope/taxonomy-readout-parts/v1", generation, memberCount, partCount, totalBytes,
      sha256: wholeHash.digest("hex"), partBytes, partsPerGroup, groups,
    });
    const index = await indexBlob(storage, `${prefix}/readout-index.json`, root);
    return { jsonUrl: index.url, jsonIntegrity: index.integrity, jsonGeneration: generation, partCount };
  } finally {
    // Close the vector's disk-backed iterator on an upload error or lost lease.
    await iterator.return(undefined);
  }
}
