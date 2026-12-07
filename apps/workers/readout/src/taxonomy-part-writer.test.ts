// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { describe, expect, it, vi } from "vitest";
import { TaxonomyPartsIndexSchema, TaxonomyPartsGroupSchema, taxonomySha256 } from "shared";
import { writeTaxonomyParts } from "./taxonomy-part-writer.js";

function fixture() {
  const blobs = new Map<string, Buffer>();
  const storage = {
    uploadJsonStream: vi.fn(async (path: string, stream: Readable) => { blobs.set(path, await buffer(stream)); return path; }),
    uploadText: vi.fn(async (path: string, text: string) => { blobs.set(path, Buffer.from(text)); return path; }),
  };
  return { storage, blobs };
}

async function* segments(bytes: Buffer) {
  // Neither incoming chunk boundaries nor UTF-8 character boundaries need align with the storage layout.
  yield bytes.subarray(0, 3);
  yield bytes.subarray(3, 5);
  yield bytes.subarray(5);
}

describe("typed JSON partition writer", () => {
  it("keeps an exactly full single part as ordinary JSON without an empty second part", async () => {
    const { storage, blobs } = fixture();
    const bytes = Buffer.from('{"id":"λ"}');
    const ref = await writeTaxonomyParts(storage, "root", "g", 1, segments(bytes), async () => {}, { partBytes: bytes.length });
    expect(ref).toEqual({ jsonUrl: "root/readout.json", jsonIntegrity: { sizeBytes: bytes.length, sha256: taxonomySha256(bytes) } });
    expect(blobs.get(ref.jsonUrl)).toEqual(bytes);
    expect(storage.uploadText).not.toHaveBeenCalled();
  });

  it.each([30, 31])("authenticates all parts across group boundaries without changing any of %i source bytes", async length => {
    const { storage, blobs } = fixture();
    const bytes = Buffer.from("abc🙂def".repeat(4)).subarray(0, length);
    const ref = await writeTaxonomyParts(storage, "root", "g", 3, segments(bytes), async () => {}, { partBytes: 5, partsPerGroup: 2 });
    const rootBytes = blobs.get(ref.jsonUrl)!;
    expect(ref.jsonIntegrity).toEqual({ sizeBytes: rootBytes.length, sha256: taxonomySha256(rootBytes) });
    const index = TaxonomyPartsIndexSchema.parse(JSON.parse(rootBytes.toString()));
    expect(index).toMatchObject({ generation: "g", memberCount: 3, totalBytes: length, partCount: Math.ceil(length / 5),
      sha256: taxonomySha256(bytes) });

    const reassembled: Buffer[] = [];
    for (const [page, descriptor] of index.groups.entries()) {
      const groupBytes = blobs.get(`root/indexes/${page}.json`)!;
      expect(descriptor).toEqual({ sizeBytes: groupBytes.length, sha256: taxonomySha256(groupBytes) });
      const group = TaxonomyPartsGroupSchema.parse(JSON.parse(groupBytes.toString()));
      expect(group.firstPart).toBe(reassembled.length);
      for (const part of group.parts) {
        const n = reassembled.length;
        const fragment = blobs.get(n ? `root/parts/${n}.bin` : "root/readout.json")!;
        expect(part).toEqual({ sizeBytes: fragment.length, sha256: taxonomySha256(fragment) });
        reassembled.push(fragment);
      }
    }
    expect(Buffer.concat(reassembled)).toEqual(bytes);
  });

  it("does not construct a published index from an uploader that discards a prefix", async () => {
    const { storage } = fixture();
    storage.uploadJsonStream.mockImplementation(async (path, stream) => { stream.destroy(); return path; });
    await expect(writeTaxonomyParts(storage, "root", "g", 1, segments(Buffer.alloc(10)), async () => {}, { partBytes: 4 }))
      .rejects.toThrow("Incomplete typed readout part");
    expect(storage.uploadText).not.toHaveBeenCalled();
  });
});
