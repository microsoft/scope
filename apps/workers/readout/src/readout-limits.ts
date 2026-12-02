// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Operational limits are independent: a large manifest is not a large model message. */
export const READOUT_LIMITS = {
  vectorMembers: 4096,
  pageMembers: 8,
  sampledMembers: 8,
  turnsPerMember: 4,
  criteriaPerMember: 12,
  trajectoriesPerMember: 2,
  blobBytes: 256 * 1024,
  trajectoryBytes: 4 * 1024,
  promptBytes: 64 * 1024,
  modelOutputBytes: 64 * 1024,
  artifactBytes: 8 * 1024 * 1024,
  markdownBytes: 256 * 1024,
} as const;

/** Clip on a Unicode scalar boundary; allocate at most a bounded prefix. */
export function clipText(value: string, maxBytes: number): string {
  if (value.length <= maxBytes && Buffer.byteLength(value) <= maxBytes) return value;
  const suffix = "…";
  let bytes = Buffer.byteLength(suffix);
  let end = 0;
  for (const char of value) {
    bytes += Buffer.byteLength(char);
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return value.slice(0, end) + suffix;
}
