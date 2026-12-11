// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import {
  TAXONOMY_LIMITS as L, TAXONOMY_PARTS as P, TaxonomyArtifactError, TaxonomyPartsGroupSchema,
  TaxonomyPartsIndexSchema, TaxonomyPartsSummarySchema, readTaxonomyBytes, taxonomyGroupFile, taxonomyPartFile,
  taxonomySha256, type BlobStorage, type ExperimentExecution, type TaxonomyBlobIntegrity,
} from "shared";

type Reader = Pick<BlobStorage, "openBlobReadStream">;
type Reference = NonNullable<ExperimentExecution["taxonomyReadout"]>;

/** Never send bytes before verifying their length and committed digest. */
async function verified(reader: Reader, url: string, integrity: TaxonomyBlobIntegrity | undefined, limit: number, signal?: AbortSignal) {
  if (!integrity) throw new TaxonomyArtifactError(409, "Regenerate this readout to verify its integrity");
  if (integrity.sizeBytes > limit) throw new TaxonomyArtifactError(413, "Readout exceeds the byte limit");
  const bytes = await readTaxonomyBytes(reader, url, integrity.sizeBytes, signal);
  if (bytes.length !== integrity.sizeBytes || taxonomySha256(bytes) !== integrity.sha256) {
    throw new TaxonomyArtifactError(409, "Taxonome readout size or SHA-256 mismatch");
  }
  return bytes;
}

function parseIndex(bytes: Buffer): unknown {
  try { return JSON.parse(bytes.toString("utf8")) as unknown; }
  catch { throw new TaxonomyArtifactError(409, "Corrupt Taxonome readout index JSON"); }
}

export async function loadTaxonomyDownload(
  reader: Reader, ref: Reference, memberCount: number, format: "json" | "markdown",
  part?: { index: number; generation: string }, signal?: AbortSignal,
): Promise<{ bytes: Buffer; type: string; filename: string; partCount?: number }> {
  if (format === "markdown") {
    return { bytes: await verified(reader, ref.markdownUrl!, ref.markdownIntegrity, L.markdownBytes, signal),
      type: "text/markdown", filename: "taxonomy-readout.md" };
  }
  if (part && part.generation !== ref.jsonGeneration) throw new TaxonomyArtifactError(409, "Readout generation changed");
  const url = ref.jsonUrl!;
  if (!ref.jsonGeneration && ref.partCount === undefined) {
    return { bytes: await verified(reader, url, ref.jsonIntegrity, P.partBytes, signal),
      type: "application/json", filename: "taxonomy-readout.json" };
  }

  const root = TaxonomyPartsIndexSchema.safeParse(parseIndex(await verified(reader, url, ref.jsonIntegrity, P.indexBytes, signal)));
  if (!root.success || root.data.generation !== ref.jsonGeneration || root.data.partCount !== ref.partCount ||
      root.data.memberCount !== memberCount || !url.endsWith("/readout-index.json")) {
    throw new TaxonomyArtifactError(409, "Taxonome readout index does not match the publication");
  }
  const index = root.data;
  if (!part) {
    // The download protocol does not expose storage paths or the internal index fan-out.
    const bytes = Buffer.from(JSON.stringify(TaxonomyPartsSummarySchema.parse(index)));
    return { bytes, type: "application/json", filename: "taxonomy-readout-index.json", partCount: index.partCount };
  }
  if (part.index >= index.partCount) throw new TaxonomyArtifactError(416, "Readout part is out of range");

  // Authenticate exactly one descriptor page, then exactly one part. Neither blob names nor
  // generations come from unverified client or index strings.
  const prefix = url.slice(0, -"/readout-index.json".length);
  const page = Math.floor(part.index / index.partsPerGroup);
  const firstPart = page * index.partsPerGroup;
  const group = TaxonomyPartsGroupSchema.safeParse(parseIndex(
    await verified(reader, `${prefix}/${taxonomyGroupFile(page)}`, index.groups[page], P.indexBytes, signal),
  ));
  if (!group.success || group.data.generation !== index.generation || group.data.firstPart !== firstPart ||
      group.data.parts.length !== Math.min(index.partsPerGroup, index.partCount - firstPart)) {
    throw new TaxonomyArtifactError(409, "Corrupt Taxonome part index");
  }
  const descriptor = group.data.parts[part.index - firstPart];
  const expectedSize = Math.min(index.partBytes, index.totalBytes - part.index * index.partBytes);
  if (descriptor?.sizeBytes !== expectedSize) throw new TaxonomyArtifactError(409, "Corrupt Taxonome part size");
  const bytes = await verified(reader, `${prefix}/${taxonomyPartFile(part.index)}`, descriptor, index.partBytes, signal);
  return { bytes, type: "application/octet-stream", filename: `taxonomy-readout.part-${part.index}.bin` };
}
