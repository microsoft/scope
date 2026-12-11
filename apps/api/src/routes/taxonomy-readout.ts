// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { taxonomyReportJsonSchema } from "taxonomy-engine";
import {
  ExperimentStore, TAXONOMY_LIMITS, TaxonomyArtifactError, TaxonomyPartsSummarySchema, taxonomyExecutionFilter,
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
  interactive: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("done"), schemaVersion: z.literal("taxonome/interactive-report/v1"),
      generation: z.string(), memberCount: z.number().int().positive(),
      contentIntegrity: z.object({ sizeBytes: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }),
      partCount: z.number().int().min(2).optional(),
    }),
    z.object({ status: z.literal("waiting"), reason: z.literal("baseline-required") }),
    z.object({ status: z.literal("unavailable"), reason: z.literal("population-limit"),
      memberCount: z.number().int().nonnegative(), limit: z.number().int().positive() }),
    z.object({ status: z.literal("failed"), error: z.string().max(2048) }),
  ]).optional(),
}).openapi("TaxonomyReadoutReference");

// Rehydrate the engine-owned contract into this package's Zod instance for OpenAPI.
// The engine and API can pin different Zod runtimes; only JSON Schema crosses that boundary.
const reportJsonSchema: Parameters<typeof z.fromJSONSchema>[0] = JSON.parse(JSON.stringify(taxonomyReportJsonSchema));
const TaxonomyExperimentReadoutSchema = z.fromJSONSchema(reportJsonSchema).openapi("TaxonomyExperimentReadout");
// The engine owns the complete document; transport exposes its version without duplicating domain schemas.
const TaxonomeInteractiveDocumentSchema = z.object({
  schema_version: z.literal("taxonome/interactive-report/v1"),
}).passthrough().openapi("TaxonomeInteractiveDocument");
function experimentStore(ctx: RouteContext) {
  return new ExperimentStore({
    experiments: ctx.experimentCollection, executions: ctx.experimentExecutionsCollection, chunks: ctx.experimentChunksCollection,
  });
}

const ReadoutQuery = ProjectIdQuerySchema.extend({ executionId: z.string().min(1).max(200).optional() });

/** Require a visible parent before looking up an immutable archived publication by exact scoped key. */
async function selectedExecution(ctx: RouteContext, projectId: string, experimentId: string, executionId?: string) {
  const root = await experimentStore(ctx).get(projectId, experimentId);
  if (!root || !executionId || executionId === root.execution.experimentExecutionId) return root?.execution;
  return ctx.experimentExecutionsCollection.findOne({ _id: executionId, experimentExecutionId: executionId, experimentId, projectId }, {
    projection: { experimentExecutionId: 1, taxonomy: 1, taxonomyReadout: 1, vectorFingerprint: 1, "requests.entryCount": 1, supersededAt: 1 },
  });
}

/** Registers the user-facing boundary; hiding the feature never interrupts accepted work. */
export function registerTaxonomyReadoutRoutes(ctx: RouteContext): void {
  const enabled = () => ctx.featureFlagCollection.findOne({ key: "taxonome", enabled: true });
  ctx.registry.register("TaxonomyExperimentReadout", TaxonomyExperimentReadoutSchema);

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/experiments/:id/taxonomy-readout/interactive/json",
    tags: ["Experiments"],
    summary: "Download generation-pinned complete Taxonome JSON without executing artifact code",
    query: ProjectIdQuerySchema.extend({
      generation: z.string().min(1), executionId: z.string().min(1), taxonomyRevisionId: z.string().min(1),
      part: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative()).optional(),
    }),
    response: z.unknown(),
    rawResponse: {
      description: "Complete engine-owned taxonome/interactive-report/v1 JSON, or a generation-pinned parts index. " +
        "Concatenate byte fragments in order before UTF-8 decoding and verify the whole-document size and SHA-256.",
      headers: { "X-Taxonome-Parts": { description: "Present only on a multipart index; equals partCount.",
        schema: { type: "integer", minimum: 2, maximum: 4 } } },
      content: {
        "application/json": { schema: z.union([TaxonomeInteractiveDocumentSchema, TaxonomyPartsSummarySchema]) },
        "application/octet-stream": { schema: { type: "string", format: "binary" } },
      },
    },
    errorResponses: { 409: { description: "Selected execution, taxonomy revision or report generation changed" },
      416: { description: "Part number outside the published range or report is not multipart" } },
    handler: async (req, res, next) => {
      try {
        if (!(await enabled())) { res.status(404).json({ error: "Taxonome is not enabled" }); return; }
        const execution = await selectedExecution(ctx, getQueryProjectId(req), req.params.id, req.query.executionId);
        const ref = execution?.taxonomyReadout;
        const artifact = ref?.interactive;
        if (execution === null) { res.status(409).json({ error: "Complete Taxonome report generation changed" }); return; }
        if (!execution || ref?.status !== "done" || artifact?.status !== "done" ||
            ref.experimentExecutionId !== execution.experimentExecutionId ||
            ref.taxonomyRevisionId !== execution.taxonomy?.taxonomyRevisionId ||
            ref.vectorFingerprint !== execution.vectorFingerprint) {
          res.status(404).json({ error: "Complete Taxonome report is not available" }); return;
        }
        if (req.query.generation !== artifact.generation || req.query.executionId !== ref.experimentExecutionId ||
            req.query.taxonomyRevisionId !== ref.taxonomyRevisionId) {
          res.status(409).json({ error: "Complete Taxonome report generation changed" }); return;
        }
        const part = req.query.part === undefined ? undefined : {
          index: Number(req.query.part), generation: artifact.jsonGeneration ?? artifact.generation,
        };
        if (part && !artifact.jsonGeneration) throw new TaxonomyArtifactError(416, "Complete report is not multipart");
        const download = await loadTaxonomyDownload(ctx.blobStorage, { ...ref,
          jsonUrl: artifact.jsonUrl, jsonIntegrity: artifact.jsonIntegrity,
          jsonGeneration: artifact.jsonGeneration, partCount: artifact.partCount },
          artifact.memberCount, "json", part);
        res.setHeader("Content-Type", download.type);
        res.setHeader("Cache-Control", "private, no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Disposition", `attachment; filename="${download.filename}"`);
        if (download.partCount) res.setHeader("X-Taxonome-Parts", String(download.partCount));
        res.send(download.bytes);
      } catch (error) {
        if (error instanceof TaxonomyArtifactError) { res.status(error.status).json({ error: error.message }); return; }
        next(error);
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/experiments/:id/taxonomy-readout",
    tags: ["Experiments"],
    summary: "Get typed Taxonome readout status",
    query: ReadoutQuery,
    response: TaxonomyReadoutReferenceSchema,
    handler: async (req, res, next) => {
      try {
        if (!(await enabled())) { res.status(404).json({ error: "Taxonome is not enabled" }); return; }
        const execution = await selectedExecution(ctx, getQueryProjectId(req), req.params.id, req.query.executionId);
        const ref = execution?.taxonomyReadout;
        if (!ref || ref.experimentExecutionId !== execution?.experimentExecutionId ||
            ref.taxonomyRevisionId !== execution.taxonomy?.taxonomyRevisionId) {
          res.status(404).json({ error: "Taxonome readout not available" }); return;
        }
        // Old synchronous jobs cannot be resumed by the dispatcher. Do not leave a
        // client polling forever or advertise downloads without integrity metadata.
        if (ref.status === "processing" && execution.supersededAt) {
          res.json(TaxonomyReadoutReferenceSchema.parse({ ...ref, status: "failed", error: "Execution superseded before readout publication" }));
          return;
        }
        if (ref.status !== "failed" && (ref.vectorFingerprint !== execution.vectorFingerprint ||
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
        if (!execution.requests.entryCount) {
          res.status(409).json({ error: "Add members before generating a taxonomy readout" }); return;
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
    const query = format === "json" ? ReadoutQuery.extend({
      part: z.string().regex(/^(0|[1-9]\d{0,6})$/).optional().describe("Zero-based v1 byte fragment; requires generation"),
      generation: z.string().min(1).max(200).optional().describe("Immutable generation from the parts index; requires part"),
    }) : ReadoutQuery;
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
          "application/json": { schema: z.union([TaxonomyExperimentReadoutSchema, TaxonomyPartsSummarySchema]) },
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
          const execution = await selectedExecution(ctx, getQueryProjectId(req), req.params.id, req.query.executionId);
          const ref = execution?.taxonomyReadout;
          if (part !== undefined && execution && (ref?.status !== "done" || ref.jsonGeneration !== generation)) {
            res.status(409).json({ error: "Readout generation changed" }); return;
          }
          const url = format === "json" ? ref?.jsonUrl : ref?.markdownUrl;
          if (!ref || ref.status !== "done" || !url || ref.experimentExecutionId !== execution?.experimentExecutionId ||
              ref.taxonomyRevisionId !== execution.taxonomy?.taxonomyRevisionId) {
            res.status(404).json({ error: "Taxonome readout not available" }); return;
          }
          if (ref.vectorFingerprint !== execution.vectorFingerprint) {
            res.status(409).json({ error: "Regenerate this readout to verify its integrity" }); return;
          }
          const artifact = await loadTaxonomyDownload(ctx.blobStorage, ref, execution.requests.entryCount, format,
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
