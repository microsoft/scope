// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ExperimentStore, TAXONOMY_LIMITS, TaxonomyArtifactError, TaxonomyPartsSummarySchema, TaxonomyRunResultResponseSchema, taxonomyExecutionFilter,
  type TaxonomyReadoutJob,
} from "shared";
import { apiRoute } from "../openapi/api-route.js";
import type { RouteContext } from "../route-context.js";
import { ProjectIdQuerySchema, getQueryProjectId } from "../utils/project-scope.js";
import { loadTaxonomyDownload } from "./taxonomy-readout-download.js";

/** Strip internal delivery/ownership tokens from the public job status. */
const TaxonomyReadoutReferenceSchema = z.object({
  status: z.enum(["processing", "done", "failed"]),
  experimentExecutionId: z.string(),
  taxonomyRevisionId: z.string(),
  jsonUrl: z.string().optional(),
  markdownUrl: z.string().optional(),
  partCount: z.number().int().min(2).optional(),
  updatedAt: z.coerce.date(),
  error: z.string().max(2048).optional(),
}).openapi("TaxonomyReadoutReference");

/** A part is a byte slice of this document, not independently parseable JSON. */
const TaxonomyReadoutSchema = z.object({
  schemaVersion: z.literal("scope/taxonomy-experiment-readout/v1"),
  projectId: z.string(), experimentId: z.string(), experimentExecutionId: z.string(),
  taxonomy: z.object({ taxonomyRevisionId: z.string(), ref: z.string(), contentSha256: z.string() }),
  generatedAt: z.string().datetime(),
  runs: z.array(z.object({ requestId: z.string(), runId: z.string() }).and(z.discriminatedUnion("state", [
    z.object({ state: z.literal("completed"), result: TaxonomyRunResultResponseSchema }),
    z.object({ state: z.literal("runtime-failure"), error: z.string().optional() }),
    z.object({ state: z.literal("not-evaluable"), reason: z.literal("no-atif") }),
    z.object({ state: z.literal("missing") }),
  ]))),
}).openapi("TaxonomyExperimentReadout");

function experimentStore(ctx: RouteContext) {
  return new ExperimentStore({
    experiments: ctx.experimentCollection, executions: ctx.experimentExecutionsCollection, chunks: ctx.experimentChunksCollection,
  });
}

/** Registers the user-facing boundary; hiding the feature never interrupts accepted work. */
export function registerTaxonomyReadoutRoutes(ctx: RouteContext): void {
  const enabled = () => ctx.featureFlagCollection.findOne({ key: "taxonome", enabled: true });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/experiments/:id/taxonomy-readout",
    tags: ["Experiments"],
    summary: "Get typed Taxonome readout status",
    query: ProjectIdQuerySchema,
    response: TaxonomyReadoutReferenceSchema,
    handler: async (req, res, next) => {
      try {
        if (!(await enabled())) { res.status(404).json({ error: "Taxonome is not enabled" }); return; }
        const experiment = await experimentStore(ctx).get(getQueryProjectId(req), req.params.id);
        const ref = experiment?.execution.taxonomyReadout;
        if (!ref || ref.experimentExecutionId !== experiment?.execution.experimentExecutionId ||
            ref.taxonomyRevisionId !== experiment.execution.taxonomy?.taxonomyRevisionId) {
          res.status(404).json({ error: "Taxonome readout not available" }); return;
        }
        // Old synchronous jobs cannot be resumed by the dispatcher. Do not leave a
        // client polling forever or advertise downloads without integrity metadata.
        if (ref.status !== "failed" && (ref.vectorFingerprint !== experiment.execution.vectorFingerprint ||
            (ref.status === "processing" ? !ref.claimToken : !ref.jsonIntegrity || !ref.markdownIntegrity))) {
          res.json(TaxonomyReadoutReferenceSchema.parse({
            status: "failed", error: "Regenerate this readout using the current execution",
            updatedAt: ref.updatedAt, experimentExecutionId: ref.experimentExecutionId, taxonomyRevisionId: ref.taxonomyRevisionId,
          }));
          return;
        }
        res.json(TaxonomyReadoutReferenceSchema.parse(ref));
      } catch (error) { next(error); }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "post",
    path: "/api/v1/experiments/:id/taxonomy-readout/retry",
    tags: ["Experiments"],
    summary: "Queue generation of the typed Taxonome readout",
    query: ProjectIdQuerySchema,
    response: TaxonomyReadoutReferenceSchema,
    successStatus: 202,
    errorResponses: { 409: { description: "Experiment changed or is frozen" }, 413: { description: "Population exceeds the native Experiment limit" } },
    handler: async (req, res, next) => {
      try {
        if (!(await enabled())) { res.status(404).json({ error: "Taxonome is not enabled" }); return; }
        const projectId = getQueryProjectId(req);
        const experiment = await experimentStore(ctx).get(projectId, req.params.id);
        const execution = experiment?.execution;
        if (!execution?.taxonomy) {
          res.status(404).json({ error: "Taxonomy-enabled Experiment not found" }); return;
        }
        if (execution.requests.entryCount > TAXONOMY_LIMITS.members) {
          res.status(413).json({ error: "Population exceeds the native Experiment member limit" }); return;
        }
        const job: TaxonomyReadoutJob = {
          type: "taxonomy-readout", experimentId: req.params.id, projectId,
          experimentExecutionId: execution.experimentExecutionId, taxonomyRevisionId: execution.taxonomy.taxonomyRevisionId,
          vectorFingerprint: execution.vectorFingerprint, claimToken: randomUUID(),
        };
        const now = new Date();
        const ref = {
          status: "processing" as const, experimentExecutionId: job.experimentExecutionId, taxonomyRevisionId: job.taxonomyRevisionId,
          vectorFingerprint: job.vectorFingerprint, claimToken: job.claimToken, updatedAt: now,
        };
        // This single authoritative write is the outbox. The dispatcher can recover a lost send without another POST.
        const result = await ctx.experimentCollection.updateOne({
          ...taxonomyExecutionFilter(job), "execution.version": execution.version,
        }, {
          $set: { "execution.taxonomyReadout": ref, "execution.updatedAt": now, updatedAt: now },
          $inc: { "execution.version": 1, stateVersion: 1 },
        });
        if (result.matchedCount !== 1) {
          res.status(409).json({ error: "Experiment execution changed" }); return;
        }
        res.status(202).json(TaxonomyReadoutReferenceSchema.parse(ref));
      } catch (error) { next(error); }
    },
  });

  for (const format of ["json", "markdown"] as const) {
    const query = format === "json" ? ProjectIdQuerySchema.extend({
      part: z.string().regex(/^(0|[1-9]\d{0,6})$/).optional().describe("Zero-based v1 byte fragment; requires generation"),
      generation: z.string().min(1).max(200).optional().describe("Immutable generation from the parts index; requires part"),
    }) : ProjectIdQuerySchema;
    apiRoute(ctx.app, ctx.registry, {
      method: "get",
      path: `/api/v1/experiments/:id/taxonomy-readout/${format}`,
      tags: ["Experiments"],
      summary: `Download verified Taxonome readout ${format}`,
      query,
      ...(format === "json" && {
        errorResponses: { 400: { description: "Invalid part/generation pair" }, 409: { description: "Stale generation or corrupt index/part" },
          416: { description: "Part number outside the published range" } },
      }),
      response: z.any(),
      rawResponse: format === "json" ? {
        description: "Ordinary v1 JSON up to 32 MiB, or a parts index. Download ?part=N&generation=... in order " +
          "and concatenate the verified bytes to recover the complete v1 document with the index's size and SHA-256.",
        headers: { "X-Taxonome-Parts": { description: "Present only on a multipart index; equals partCount.",
          schema: { type: "integer", minimum: 2 } } },
        content: {
          "application/json": { schema: z.union([TaxonomyReadoutSchema, TaxonomyPartsSummarySchema.openapi("TaxonomyReadoutPartsIndex")]) },
          "application/octet-stream": { schema: { type: "string", format: "binary" } },
        },
      } : true,
      handler: async (req, res, next) => {
        try {
          if (!(await enabled())) { res.status(404).json({ error: "Taxonome is not enabled" }); return; }
          const { part, generation } = req.query;
          if ((part !== undefined || generation !== undefined) &&
              (format !== "json" || typeof part !== "string" || typeof generation !== "string")) {
            res.status(400).json({ error: "JSON part and generation must be supplied together" }); return;
          }
          const experiment = await experimentStore(ctx).get(getQueryProjectId(req), req.params.id);
          const ref = experiment?.execution.taxonomyReadout;
          if (part !== undefined && experiment && (ref?.status !== "done" || ref.jsonGeneration !== generation)) {
            res.status(409).json({ error: "Readout generation changed" }); return;
          }
          const url = format === "json" ? ref?.jsonUrl : ref?.markdownUrl;
          if (!ref || ref.status !== "done" || !url || ref.experimentExecutionId !== experiment?.execution.experimentExecutionId ||
              ref.taxonomyRevisionId !== experiment.execution.taxonomy?.taxonomyRevisionId) {
            res.status(404).json({ error: "Taxonome readout not available" }); return;
          }
          if (ref.vectorFingerprint !== experiment.execution.vectorFingerprint) {
            res.status(409).json({ error: "Regenerate this readout to verify its integrity" }); return;
          }
          const artifact = await loadTaxonomyDownload(ctx.blobStorage, ref, experiment.execution.requests.entryCount, format,
            typeof part === "string" && typeof generation === "string" ? { index: Number(part), generation } : undefined);
          if (artifact.partCount) res.set("X-Taxonome-Parts", String(artifact.partCount));
          res.attachment(artifact.filename).type(artifact.type)
            .set("Cache-Control", "private, no-store").set("X-Content-Type-Options", "nosniff").send(artifact.bytes);
        } catch (error) {
          if (error instanceof TaxonomyArtifactError) { res.status(error.status).json({ error: error.message }); return; }
          next(error);
        }
      },
    });
  }
}
