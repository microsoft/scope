// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { NextFunction, Response } from "express";
import { z } from "zod";
import {
  TaxonomyRunResultResponseSchema, TaxonomyArtifactError, parseTaxonomyEvaluation,
  readTaxonomyEvaluation, taxonomyHistoryEntries, withRetry,
  type RunState, type TaxonomyAssessmentHistoryEntry, type TaxonomyEvaluationRef, type TaxonomyRevisionDocument,
} from "shared";
import { apiRoute } from "../../openapi/api-route.js";
import type { RouteContext } from "../../route-context.js";
import { OptionalProjectIdQuerySchema, ProjectIdQuerySchema } from "../../utils/project-scope.js";

const base = "/api/v1/requests/:id/runs/:runId";
const assessmentIdSchema = z.string().min(1).max(512);
const params = z.object({ id: z.string().min(1), runId: z.string().min(1) });
const selectionQuery = OptionalProjectIdQuerySchema.extend({ assessmentId: assessmentIdSchema.optional() });
const pageQuery = ProjectIdQuerySchema.extend({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  after: assessmentIdSchema.optional(),
});
const referenceSchema = z.object({
  url: z.string(), schemaVersion: z.string(), contentSha256: z.string(), sizeBytes: z.number().int().nonnegative(),
  taxonomyRevisionId: z.string().optional(),
}).openapi("TaxonomyEvaluationReference");
const summarySchema = z.object({
  assessmentId: assessmentIdSchema,
  taxonomyRevisionId: z.string().optional(),
  taxonomyRef: z.string().optional().describe("Exact readable catalog revision, when still available."),
  assessedAt: z.string().datetime().optional(),
  experimentId: z.string().optional(),
  experimentExecutionId: z.string().optional(),
  inputSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  outcome: z.enum(["completed", "not-evaluable", "failed"]),
  reason: z.string().optional(),
  legacy: z.literal(true).optional(),
  resultAvailable: z.boolean(),
}).openapi("TaxonomyAssessmentSummary");

/** Do not expose internal storage URLs or fabricate an assessment date for legacy results. */
function summary(entry: TaxonomyAssessmentHistoryEntry, refs: ReadonlyMap<string, string>): z.infer<typeof summarySchema> {
  return {
    assessmentId: entry.assessmentId,
    taxonomyRevisionId: entry.taxonomyRevisionId,
    taxonomyRef: entry.taxonomyRevisionId ? refs.get(entry.taxonomyRevisionId) : undefined,
    assessedAt: entry.assessedAt?.toISOString(),
    experimentId: entry.experimentId,
    experimentExecutionId: entry.experimentExecutionId,
    inputSha256: entry.inputSha256,
    outcome: entry.outcome,
    reason: entry.reason,
    legacy: entry.legacy,
    resultAvailable: Boolean(entry.result),
  };
}

/** Only resolve labels for the selected page, never load assessment blobs or another project's catalog. */
async function revisionRefs(ctx: RouteContext, projectId: string, entries: readonly TaxonomyAssessmentHistoryEntry[]) {
  const ids = [...new Set(entries.flatMap(entry => entry.taxonomyRevisionId ? [entry.taxonomyRevisionId] : []))];
  if (!ids.length) return new Map<string, string>();
  const rows = await withRetry(() => ctx.db.collection<TaxonomyRevisionDocument>("taxonomy-revisions")
    .find({ projectId, _id: { $in: ids } }, { projection: { _id: 1, ref: 1 } }).toArray());
  return new Map(rows.map(row => [row._id, row.ref]));
}

type AssessmentState = Pick<RunState, "_id" | "taxonomyEvaluation" | "taxonomyAssessmentHistory">;

/** Resolve the exact owner and attempt. Latest-result reads never project the history array or turns. */
async function loadAttempt(ctx: RouteContext, res: Response, id: string, runId: string,
  projectId: string | undefined, history: boolean): Promise<AssessmentState | undefined> {
  if (!await ctx.featureFlagCollection.findOne({ key: "taxonome", enabled: true })) {
    res.status(404).json({ error: "Taxonome is not enabled" });
    return;
  }
  const request = await ctx.requestCollection.findOne(
    { _id: id, ...(projectId && { projectId }) },
    { projection: { projectId: 1, "run._id": 1, "run.taxonomyEvaluation": 1,
      ...(history && { "run.taxonomyAssessmentHistory": 1 }) } },
  );
  if (!request || (projectId !== undefined && request.projectId !== projectId)) {
    res.status(404).json({ error: "Request not found" });
    return;
  }
  if (request.run?._id === runId) return request.run;

  // Never substitute the live attempt for a historical selection, including after a retry.
  const archived = await ctx.runsCollection.findOne(
    { _id: runId, requestId: id, projectId: request.projectId },
    { projection: { _id: 1, taxonomyEvaluation: 1, ...(history && { taxonomyAssessmentHistory: 1 }) } },
  );
  if (archived) return archived;
  res.status(404).json({ error: "Run not found for this request" });
}

/** Selection by ID is scoped to the attempt; an unknown ID cannot fall back to the latest file. */
function selectedReference(state: AssessmentState, res: Response, assessmentId?: string): TaxonomyEvaluationRef | undefined {
  if (assessmentId !== undefined) {
    const entry = taxonomyHistoryEntries(state).find(item => item.assessmentId === assessmentId);
    if (!entry) {
      res.status(404).json({ error: "Taxonomy assessment not found" });
      return;
    }
    if (!entry.result) {
      res.status(409).json({ error: "Taxonomy assessment has no result bundle", outcome: entry.outcome, reason: entry.reason });
      return;
    }
    return entry.result;
  }
  if (state.taxonomyEvaluation) return state.taxonomyEvaluation;
  res.status(404).json({ error: "Taxonomy evaluation not available" });
}

function artifactError(error: unknown, res: Response, next: NextFunction): void {
  if (error instanceof TaxonomyArtifactError) res.status(error.status).json({ error: error.message });
  else next(error);
}

/** A valid checksum is not enough if the stored bytes describe a different owner or revision. */
function parseSelectedBundle(bytes: Buffer, requestId: string, runId: string, revisionId?: string) {
  const result = parseTaxonomyEvaluation(bytes, runId);
  const metadata = result.metadata;
  if (metadata && typeof metadata === "object" && (
    ("requestId" in metadata && metadata.requestId !== requestId) ||
    ("runId" in metadata && metadata.runId !== runId) ||
    (revisionId !== undefined && "taxonomyRevisionId" in metadata && metadata.taxonomyRevisionId !== revisionId)
  )) throw new TaxonomyArtifactError(409, "Taxonomy bundle does not match the selected assessment");
  return result;
}

/** Stable latest/download routes plus immutable per-attempt history; none of these GETs performs writes. */
export function registerRequestsTaxonomyEvaluationRoutes(ctx: RouteContext): void {
  apiRoute(ctx.app, ctx.registry, {
    method: "get", path: `${base}/taxonomy-assessments`, tags: ["Requests"],
    summary: "List taxonomy assessments for this exact attempt, newest first",
    params, query: pageQuery,
    response: z.object({ data: z.array(summarySchema), nextCursor: assessmentIdSchema.optional() }),
    handler: async (req, res) => {
      const { id, runId } = req.params;
      const run = await loadAttempt(ctx, res, id, runId, req.query.projectId, true);
      if (!run) return;
      const entries = taxonomyHistoryEntries(run);
      // The cursor is the last returned ID, not an offset that shifts when newer assessments arrive.
      const before = req.query.after === undefined ? entries.length : entries.findIndex(item => item.assessmentId === req.query.after);
      if (before < 0) { res.status(400).json({ error: "Unknown assessment history cursor" }); return; }
      const start = Math.max(0, before - Number(req.query.limit ?? 50));
      const page = entries.slice(start, before).reverse();
      const refs = await revisionRefs(ctx, req.query.projectId, page);
      const data = page.map(entry => summary(entry, refs));
      res.json({ data, ...(start > 0 && { nextCursor: data[data.length - 1].assessmentId }) });
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get", path: `${base}/taxonomy-assessments/:assessmentId`, tags: ["Requests"],
    summary: "Read a selected taxonomy assessment and its verified element results",
    params: params.extend({ assessmentId: assessmentIdSchema }), query: ProjectIdQuerySchema,
    response: z.object({ assessment: summarySchema, result: TaxonomyRunResultResponseSchema.optional() }),
    handler: async (req, res, next) => {
      const { id, runId, assessmentId } = req.params;
      const run = await loadAttempt(ctx, res, id, runId, req.query.projectId, true);
      if (!run) return;
      const entry = taxonomyHistoryEntries(run).find(item => item.assessmentId === assessmentId);
      if (!entry) { res.status(404).json({ error: "Taxonomy assessment not found" }); return; }
      const assessment = summary(entry, await revisionRefs(ctx, req.query.projectId, [entry]));
      if (!entry.result) { res.json({ assessment }); return; }
      try {
        const { bytes } = await readTaxonomyEvaluation(ctx.blobStorage, entry.result);
        res.json({ assessment, result: parseSelectedBundle(bytes, id, runId, entry.taxonomyRevisionId) });
      } catch (error) { artifactError(error, res, next); }
    },
  });

  // Keep the existing latest reference/JSON/gzip contracts. A selector changes only which bundle is opened.
  for (const format of ["reference", "json", "content"] as const) {
    const suffix = format === "reference" ? "" : `/${format}`;
    apiRoute(ctx.app, ctx.registry, {
      method: "get", path: `${base}/taxonomy-evaluation${suffix}`, tags: ["Requests"], params, query: selectionQuery,
      summary: { reference: "Get the exact-run Taxonome result reference", json: "Get the validated exact-run Taxonome result JSON",
        content: "Download the exact-run Taxonome .json.gz file" }[format],
      response: format === "reference" ? referenceSchema : TaxonomyRunResultResponseSchema,
      ...(format === "content" && { rawResponse: true, responseDescription: "Verified gzip file (application/gzip, no Content-Encoding)" }),
      handler: async (req, res, next) => {
        const { id, runId } = req.params;
        const { assessmentId, projectId } = req.query;
        const run = await loadAttempt(ctx, res, id, runId, projectId, assessmentId !== undefined);
        if (!run) return;
        const ref = selectedReference(run, res, assessmentId);
        if (!ref) return;
        if (format === "reference") { res.json(ref); return; }
        try {
          const { bytes, compressed } = await readTaxonomyEvaluation(ctx.blobStorage, ref);
          if (format === "json") { res.json(parseSelectedBundle(bytes, id, runId, ref.taxonomyRevisionId)); return; }
          if (assessmentId !== undefined) parseSelectedBundle(bytes, id, runId, ref.taxonomyRevisionId);
          res.attachment(`taxonomy-${runId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100)}.json.gz`)
            .type("application/gzip").set("X-Content-Type-Options", "nosniff").send(compressed);
        } catch (error) { artifactError(error, res, next); }
      },
    });
  }
}
