// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";

/** Storage and transfer bounds, independent of the total bytes in an exact-vector readout. */
export const TAXONOMY_PARTS = Object.freeze({
  partBytes: 32 * 1024 * 1024,
  blockBytes: 64 * 1024,
  partsPerGroup: 512,
  indexBytes: 256 * 1024,
  // 1,048,576 slots cover 250k maximum-size results, even with 3x UTF-8 replacement expansion.
  maxGroups: 2048,
  members: 250_000,
});

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const generation = z.string().min(1).max(200);
const descriptor = z.object({ sizeBytes: z.number().int().positive(), sha256: digest }).strict();
export type TaxonomyBlobIntegrity = z.infer<typeof descriptor>;

/** The public index has constant size; only the API traverses its authenticated storage tree. */
export const TaxonomyPartsSummarySchema = z.object({
  schemaVersion: z.literal("scope/taxonomy-readout-parts/v1"),
  generation,
  memberCount: z.number().int().min(0).max(TAXONOMY_PARTS.members),
  partCount: z.number().int().min(2).max(TAXONOMY_PARTS.partsPerGroup * TAXONOMY_PARTS.maxGroups),
  totalBytes: z.number().int().positive(),
  sha256: digest,
});

export const TaxonomyPartsIndexSchema = TaxonomyPartsSummarySchema.extend({
  partBytes: z.number().int().positive().max(TAXONOMY_PARTS.partBytes),
  partsPerGroup: z.number().int().positive().max(TAXONOMY_PARTS.partsPerGroup),
  groups: z.array(descriptor).min(1).max(TAXONOMY_PARTS.maxGroups),
}).strict().refine(root =>
  Math.ceil(root.totalBytes / root.partBytes) === root.partCount &&
  Math.ceil(root.partCount / root.partsPerGroup) === root.groups.length &&
  root.groups.every(group => group.sizeBytes <= TAXONOMY_PARTS.indexBytes));

export const TaxonomyPartsGroupSchema = z.object({
  generation, firstPart: z.number().int().nonnegative(),
  parts: z.array(descriptor).min(1).max(TAXONOMY_PARTS.partsPerGroup),
}).strict();

/** Child paths use only validated numeric positions; indexes never select arbitrary URLs. */
export function taxonomyPartFile(part: number): string {
  return part === 0 ? "readout.json" : `parts/${part}.bin`;
}

export function taxonomyGroupFile(group: number): string {
  return `indexes/${group}.json`;
}
