// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PostProcessHandler, PostProcessorMessage, HandlerContext } from "../types.js";
import type { Trajectory } from "atifact/dist/src/types.js";
import { readHandlerDocument, toolCallObservationSchema, type ToolCall } from "shared";

/**
 * Extracts the blob name (path within the container) from a full blob storage URL.
 * Handles both Azure and Azurite URL formats.
 *
 * Note: The container name ("snapshots") is coupled to the BlobStorage client config.
 * Both use the same container — HAR blobs and ATIF blobs live in "snapshots".
 */
function extractBlobName(url: string, container = "snapshots"): string | null {
  const parsed = new URL(url);
  const prefix = `/${container}/`;
  const idx = parsed.pathname.indexOf(prefix);
  if (idx === -1) return null;
  return parsed.pathname.substring(idx + prefix.length);
}

/** Enrich only one-to-one call IDs. Never synthesize calls or treat the HAR timestamp as a start. */
function applyToolCallTimings(trajectory: Trajectory, rows: ToolCall[]): void {
  const calls = trajectory.steps.flatMap(step => step.tool_calls ?? []);
  const candidates = new Map(calls.map(call => [call.tool_call_id, call]));
  const seen = new Set<string>();
  for (const { tool_call_id: id } of calls) {
    if (seen.has(id)) candidates.delete(id);
    seen.add(id);
  }
  seen.clear();
  for (const { id } of rows) {
    if (seen.has(id)) candidates.delete(id);
    seen.add(id);
  }
  for (const { id, name, timing } of rows) {
    const call = candidates.get(id);
    if (!call || call.function_name !== name || !timing) continue;
    const parsed = toolCallObservationSchema.safeParse(timing);
    if (!parsed.success) continue;
    // atifact currently emits no Scope namespace. Never overwrite another producer's evidence.
    if (call.extra?.scope === undefined) call.extra = { ...call.extra, scope: parsed.data };
  }
}

/**
 * ATIF Handler: converts per-iteration HAR captures into ATIF trajectory JSON files.
 *
 * For each iteration turn that has a `harUrl`, downloads the HAR from blob storage,
 * converts it to ATIF v1.7 using the `atifact` package, and uploads the resulting
 * trajectory.json back to blob storage.
 */
export class AtifHandler implements PostProcessHandler {
  readonly type = "atif";
  readonly version: number;
  readonly autoBackfill: boolean;

  constructor() {
    const metadata = readHandlerDocument(process.env.HANDLER_YAML_PATH ?? new URL("../../handler.yaml", import.meta.url));
    if (metadata.selector !== this.type) throw new Error(`ATIF handler cannot execute selector '${metadata.selector}'`);
    this.version = metadata.version;
    this.autoBackfill = metadata.autoBackfill;
  }

  async process(message: PostProcessorMessage, ctx: HandlerContext): Promise<void> {
    const { requestId, runId, iteration } = message;

    // Fetch the current document to get turn data
    const doc = await ctx.collection.findOne(ctx.ownerFilter);
    if (!doc?.run?.turns?.length) {
      await ctx.log("info", "No turns found, skipping ATIF generation");
      return;
    }

    const turns = doc.run.turns;
    const turnsToProcess = iteration
      ? turns.filter((t) => t.iteration === iteration)
      : turns;

    // Lazily import parseHar (atifact is a CLI package with ESM parser modules)
    const { parseHar } = await import("atifact/dist/src/parsers/har.js");

    let processedCount = 0;

    for (const turn of turnsToProcess) {
      if (!turn.harUrl) {
        await ctx.log("info", `Iteration ${turn.iteration}: no HAR available, skipping`);
        continue;
      }

      const blobName = extractBlobName(turn.harUrl);
      if (!blobName) {
        await ctx.log("warn", `Iteration ${turn.iteration}: invalid HAR URL format`);
        continue;
      }

      // Download HAR to temp file (parseHar requires a file path)
      const tempDir = await mkdtemp(join(tmpdir(), "atif-"));
      const tempHarPath = join(tempDir, "capture.har");

      try {
        // Download HAR blob content
        const harContent = await ctx.blobStorage.downloadBlobToBuffer(blobName);
        await writeFile(tempHarPath, harContent);

        // Parse HAR → ATIF trajectory
        const result = await parseHar(tempHarPath);

        // Historical captures can lack a sidecar or use legacy paths. Never join
        // timing rows from another attempt/iteration, even if its call IDs match.
        const prefix = `${requestId}/runs/${runId}/iteration-${turn.iteration}/`;
        if (turn.toolCallsUrl && result.trajectory.steps.some(step => step.tool_calls?.length)) {
          try {
            if (blobName.startsWith(prefix) && extractBlobName(turn.toolCallsUrl) === `${prefix}tool-calls.jsonl`) {
              const rows = await ctx.blobStorage.getToolCalls(requestId, runId, turn.iteration);
              applyToolCallTimings(result.trajectory, rows);
            } else {
              await ctx.log("warn", `Iteration ${turn.iteration}: artifact paths do not match this attempt; omitting tool timing`);
            }
          } catch (error) {
            // Timing is supplemental: a damaged sidecar must not discard a valid HAR trajectory.
            await ctx.log("warn", `Iteration ${turn.iteration}: unable to read tool timing: ${error instanceof Error ? error.message : String(error)}`);
          }
        }

        // Upload trajectory.json
        const trajectoryBlobName = `${requestId}/runs/${runId}/iteration-${turn.iteration}/${ctx.claimId}/atif.trajectory.json`;
        const trajectoryUrl = await ctx.blobStorage.uploadJson(
          trajectoryBlobName,
          result.trajectory,
        );

        // Update the turn's atifUrl in the document
        const published = await ctx.collection.updateOne(
          { ...ctx.ownerFilter, "run.turns.iteration": turn.iteration },
          { $set: { "run.turns.$.atifUrl": trajectoryUrl } },
        );
        if (!published.matchedCount) return; // A successor owns publication.

        processedCount++;
        await ctx.log("info", `Iteration ${turn.iteration}: ATIF generated`);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        // "No LLM API calls found" is expected for some HARs (e.g. setup-only iterations)
        if (errMsg.includes("No LLM API calls found")) {
          await ctx.log("info", `Iteration ${turn.iteration}: no LLM calls in HAR, skipping`);
        } else {
          await ctx.log("warn", `Iteration ${turn.iteration}: ATIF generation failed: ${errMsg}`);
        }
      } finally {
        // Clean up temp files
        await rm(tempDir, { recursive: true }).catch((e) => {
          ctx.log("info", `Cleanup failed for ${tempDir}: ${e}`);
        });
      }
    }

    await ctx.log("info", `ATIF generation complete: ${processedCount}/${turnsToProcess.length} iterations processed`);
  }
}
