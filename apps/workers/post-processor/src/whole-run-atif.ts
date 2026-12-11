// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readTaxonomyBytes, type BlobStorage, type RequestDocument, type RunState } from "shared";
import { ingestAtif, normalizeScopeRunAtif, REPORT_LIMITS, type NormalizedTaxonomy, type RunAtifPart } from "taxonomy-engine";

/** Load the same complete, ordered evidence vector as a Scope archive, using only exact-turn blobs. */
export async function loadWholeRunAtif(request: RequestDocument, run: RunState, taxonomy: NormalizedTaxonomy,
  storage: Pick<BlobStorage, "downloadJson" | "openBlobReadStream">) {
  const turns = [...(run.turns ?? [])].sort((a, b) => a.iteration - b.iteration);
  if (turns.some(turn => !turn.atifUrl)) throw new Error("Incomplete ATIF iteration vector for exact run");
  const parts: RunAtifPart[] = [];
  let retained = 0;
  for (const turn of turns) {
    // Archive names are stable source locators, not the storage URL (which can change or contain a signature).
    const stem = `${request._id}/iteration-${turn.iteration}`;
    const raw = await storage.downloadJson<unknown>(turn.atifUrl!, REPORT_LIMITS.resourceBytes);
    const bytes = turn.toolCallsUrl
      ? await readTaxonomyBytes(storage, turn.toolCallsUrl, REPORT_LIMITS.resourceBytes)
      : undefined;
    retained += Buffer.byteLength(JSON.stringify(raw)) + (bytes?.length ?? 0);
    if (retained > REPORT_LIMITS.retainedBytes) throw new Error("Whole-run ATIF exceeds retained input limit");
    parts.push({ iteration: turn.iteration, ...ingestAtif(raw, { archive_entry: `${stem}.atif.trajectory.json` }),
      ...(bytes && { toolCalls: { bytes, source: { archive_entry: `${stem}.tool-calls.jsonl` } } }) });
  }
  return normalizeScopeRunAtif(request, run, parts, taxonomy, { archive_entry: `${request._id}/run.yaml` });
}
