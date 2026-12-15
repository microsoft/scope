// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { bsonSize, EXPERIMENT_STORAGE_PROFILE, legacyTaxonomyAssessment, readTaxonomyEvaluation,
  TAXONOMY_LIMITS, taxonomySha256, type RequestDocument, type TaxonomyAssessmentHistoryEntry,
  type TaxonomyEvaluationRef } from "shared";
import { canonicalJsonSha256 } from "taxonomy-engine";
import type { HandlerContext, PostProcessorMessage } from "./types.js";

const compress = promisify(gzip);
export class AssessmentHistoryCapacityError extends Error {}

/** Claim IDs change on takeover. The exact target and its ATIF generation do not. */
export function publicationIdentity(request: RequestDocument, message: PostProcessorMessage, producerVersion: number, inputs = "failure") {
  const target = request.run!.taxonomyTarget!;
  return {
    assessmentId: canonicalJsonSha256([request.projectId, request._id, message.runId,
      target.experimentId, target.experimentExecutionId, target.taxonomyRevisionId, message.dependencyClaims ?? {}, producerVersion, inputs]),
    experimentId: target.experimentId, experimentExecutionId: target.experimentExecutionId,
    taxonomyRevisionId: target.taxonomyRevisionId,
  };
}

/** A job can be rearmed after its publication. Never append again or advertise
 * another generation as this one's result. The ordinary done case needs no write. */
export async function finishPublishedReplay(ctx: HandlerContext, request: RequestDocument, assessmentId: string, version: number) {
  const run = request.run!;
  const published = run.taxonomyAssessmentHistory?.find(entry => entry.assessmentId === assessmentId);
  if (!published) return false;
  if (published.result?.url !== run.taxonomyEvaluation?.url || published.result?.contentSha256 !== run.taxonomyEvaluation?.contentSha256 ||
      published.outcome === "failed" ||
      (published.outcome === "not-evaluable" && run.taxonomyNotEvaluable?.taxonomyRevisionId !== published.taxonomyRevisionId)) {
    throw new Error("Cannot replay superseded taxonomy assessment publication");
  }
  if (run.handlerStatus?.["pp-taxonomy"]?.status !== "done") {
    const updated = await ctx.collection.updateOne(ctx.ownerFilter, {
      $set: { "run.handlerStatus.pp-taxonomy.status": "done", "run.handlerStatus.pp-taxonomy.version": version,
        "run.handlerStatus.pp-taxonomy.updatedAt": new Date() },
      $unset: { "run.handlerStatus.pp-taxonomy.leaseExpiresAt": "", "run.taxonomyAssessmentCheckpoint": "" },
    });
    if (updated.matchedCount !== 1) throw new Error("Taxonomy claim became stale before replay");
  }
  return true;
}

/** Only publish bytes the existing download path can actually read and verify. */
export async function uploadAssessment(ctx: HandlerContext, path: string, value: unknown, taxonomyRevisionId: string) {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > TAXONOMY_LIMITS.resultBytes) throw new Error("Taxonomy assessment exceeds the expanded byte limit");
  const compressed = await compress(bytes);
  if (compressed.length > TAXONOMY_LIMITS.resultBytes) throw new Error("Taxonomy assessment exceeds the compressed byte limit");
  const url = await ctx.blobStorage.uploadBuffer(path, compressed, "application/json", "gzip");
  const result: TaxonomyEvaluationRef = { url, taxonomyRevisionId, schemaVersion: "scope/taxonomy-run-result/v1",
    sizeBytes: bytes.length, contentSha256: taxonomySha256(bytes) };
  await readTaxonomyEvaluation(ctx.blobStorage, result);
  return result;
}

/** Anchor a legacy pointer and append the new publication in the very same
 * guarded update as its status. Never truncate history to fit the document. */
export async function publishAssessment(
  ctx: Pick<HandlerContext, "collection" | "ownerFilter">, request: RequestDocument,
  entry: TaxonomyAssessmentHistoryEntry, version: number,
) {
  const run = request.run!;
  const history = run.taxonomyAssessmentHistory ?? [];
  const active = run.taxonomyEvaluation;
  const entries = active && !history.some(row => row.result?.contentSha256 === active.contentSha256)
    ? [legacyTaxonomyAssessment(active), entry] : [entry];
  const status = { ...run.handlerStatus?.["pp-taxonomy"], version, updatedAt: entry.assessedAt ?? new Date(),
    status: entry.outcome === "failed" ? "failed" as const : "done" as const };
  delete status.leaseExpiresAt;
  delete status.error;
  if (entry.outcome === "failed") status.error = entry.reason;
  const next = { ...run, handlerStatus: { ...run.handlerStatus, "pp-taxonomy": status },
    taxonomyAssessmentHistory: [...history, ...entries] };
  delete next.taxonomyAssessmentCheckpoint;
  delete next.taxonomyEvaluation;
  delete next.taxonomyNotEvaluable;
  if (entry.result) next.taxonomyEvaluation = entry.result;
  if (entry.outcome === "not-evaluable") next.taxonomyNotEvaluable = { taxonomyRevisionId: entry.taxonomyRevisionId!, reason: "no-atif" };
  if (bsonSize({ ...request, run: next }) > EXPERIMENT_STORAGE_PROFILE.maxDocumentBytes) {
    throw new AssessmentHistoryCapacityError("Taxonomy assessment history append exceeds the BSON document limit");
  }

  const published = await ctx.collection.updateOne({
    ...ctx.ownerFilter, "run.taxonomyAssessmentHistory.assessmentId": { $ne: entry.assessmentId },
  }, {
    $push: { "run.taxonomyAssessmentHistory": { $each: entries } },
    $set: { "run.handlerStatus.pp-taxonomy": status, ...(entry.result && { "run.taxonomyEvaluation": entry.result }),
      ...(next.taxonomyNotEvaluable && { "run.taxonomyNotEvaluable": next.taxonomyNotEvaluable }) },
    $unset: { "run.taxonomyAssessmentCheckpoint": "", ...(!entry.result && { "run.taxonomyEvaluation": "" }),
      ...(!next.taxonomyNotEvaluable && { "run.taxonomyNotEvaluable": "" }) },
  }).catch((error: unknown) => {
    // Another writer may have enlarged the document between our size check and
    // the server's atomic write. Treat that rejection exactly like preflight.
    if (error instanceof Error && (("code" in error && error.code === 10334) ||
        /BSONObjectTooLarge|request entity too large|document exceeds maximum allowed bson size/i.test(error.message))) {
      throw new AssessmentHistoryCapacityError("Taxonomy assessment history append exceeds the BSON document limit", { cause: error });
    }
    throw error;
  });
  if (published.matchedCount !== 1) throw new Error("Taxonomy evaluation claim became stale before publication");
}
