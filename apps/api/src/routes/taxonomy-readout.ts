// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { Response } from "express";
import { z } from "zod";
import { taxonomyReportJsonSchema } from "taxonomy-engine";
import { MAX_OFFLINE_REPORT_BYTES } from "taxonome-report/export";
import {
  ExperimentStore, TAXONOMY_LIMITS, TaxonomyArtifactError, TaxonomyPartsSummarySchema, taxonomyExecutionFilter,
  type TaxonomyReadoutJob, type ExperimentExecution, type TaxonomyInteractiveArtifact,
} from "shared";
import { apiRoute } from "../openapi/api-route.js";
import type { RouteContext } from "../route-context.js";
import { ProjectIdQuerySchema, getQueryProjectId } from "../utils/project-scope.js";
import { loadTaxonomyDownload } from "./taxonomy-readout-download.js";
import { sendTaxonomeHtml } from "./taxonome-html.js";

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

const exactRead = ProjectIdQuerySchema.extend({ executionId: z.string().min(1).max(200).optional() });
const interactiveRead = ProjectIdQuerySchema.extend({
  generation: z.string().min(1), executionId: z.string().min(1).max(200), taxonomyRevisionId: z.string().min(1),
});

/** Unqualified reads serve the head; an explicit execution ID never falls back to another generation. */
async function selectedExecution(ctx: RouteContext, projectId: string, experimentId: string, executionId?: string) {
  const root = await experimentStore(ctx).get(projectId, experimentId);
  if (!root || !executionId || executionId === root.execution.experimentExecutionId) return root?.execution;
  return ctx.experimentExecutionsCollection.findOne({ _id: executionId, experimentExecutionId: executionId, experimentId, projectId }, {
    projection: { experimentExecutionId: 1, taxonomy: 1, taxonomyReadout: 1, vectorFingerprint: 1, "requests.entryCount": 1, supersededAt: 1 },
  });
}

/** JSON and HTML must select exactly the same published interactive artifact, independent of the summary's transport. */
async function completePublication(ctx: RouteContext, res: Response, projectId: string, experimentId: string,
  selectors: z.infer<typeof interactiveRead>) {
  const execution = await selectedExecution(ctx, projectId, experimentId, selectors.executionId);
  if (!execution) {
    res.status(execution === null ? 409 : 404).json({ error: "Selected Taxonome report execution is not available" });
    return;
  }
  const ref = execution.taxonomyReadout;
  const artifact = ref?.interactive;
  if (ref?.status !== "done" || artifact?.status !== "done" || ref.experimentExecutionId !== execution.experimentExecutionId ||
      ref.taxonomyRevisionId !== execution.taxonomy?.taxonomyRevisionId || ref.vectorFingerprint !== execution.vectorFingerprint) {
    res.status(404).json({ error: "Complete Taxonome report is not available" });
    return;
  }
  if (selectors.generation !== artifact.generation || selectors.taxonomyRevisionId !== ref.taxonomyRevisionId) {
    res.status(409).json({ error: "Complete Taxonome report generation changed" });
    return;
  }
  return { artifact, downloadRef: { ...ref, jsonUrl: artifact.jsonUrl, jsonIntegrity: artifact.jsonIntegrity,
    jsonGeneration: artifact.jsonGeneration, partCount: artifact.partCount } };
}

/** Feed verified fragments into the same bounded, cancellable exporter as an ordinary report download. */
async function sendInteractiveHtml(ctx: RouteContext, res: Response, executionId: string,
  artifact: Extract<TaxonomyInteractiveArtifact, {status:"done"}>, ref: NonNullable<ExperimentExecution["taxonomyReadout"]>) {
  const { sizeBytes, sha256 } = artifact.contentIntegrity;
  if (sizeBytes > MAX_OFFLINE_REPORT_BYTES) throw new TaxonomyArtifactError(413, "Offline HTML exceeds the 32 MiB input limit");
  if (!artifact.jsonGeneration && (artifact.partCount !== undefined ||
      artifact.jsonIntegrity.sizeBytes !== sizeBytes || artifact.jsonIntegrity.sha256 !== sha256)) {
    throw new TaxonomyArtifactError(409, "Interactive report content does not match the stored reference");
  }
  const generation = artifact.jsonGeneration;
  const storage = !generation ? ctx.blobStorage : {
    async openBlobReadStream(_url: string, signal?: AbortSignal) {
      const { bytes } = await loadTaxonomyDownload(ctx.blobStorage, ref, artifact.memberCount, "json", undefined, signal);
      const index = TaxonomyPartsSummarySchema.parse(JSON.parse(bytes.toString("utf8")) as unknown);
      if (index.totalBytes !== sizeBytes || index.sha256 !== sha256) {
        throw new TaxonomyArtifactError(409, "Interactive report parts do not match the complete artifact");
      }
      async function* content() {
        for (let part = 0; part < index.partCount; part++) {
          signal?.throwIfAborted();
          yield (await loadTaxonomyDownload(ctx.blobStorage, ref, artifact.memberCount, "json",
            { index: part, generation: index.generation }, signal)).bytes;
        }
      }
      return { contentLength: sizeBytes, body: Readable.from(content(), { objectMode: false }) };
    },
  };
  await sendTaxonomeHtml(res, storage, `taxonome-${executionId}-${artifact.generation}`, {
    schemaId: "taxonome/interactive-report", schemaVersion: "1", contentType: "application/json",
    url: artifact.jsonUrl, contentIntegrity: artifact.contentIntegrity,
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
    query: interactiveRead.extend({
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
        const selected = await completePublication(ctx, res, getQueryProjectId(req), req.params.id, req.query);
        if (!selected) return;
        const { artifact, downloadRef } = selected;
        const part = req.query.part === undefined ? undefined : {
          index: Number(req.query.part), generation: artifact.jsonGeneration ?? artifact.generation,
        };
        if (part && !artifact.jsonGeneration) throw new TaxonomyArtifactError(416, "Complete report is not multipart");
        const download = await loadTaxonomyDownload(ctx.blobStorage, downloadRef, artifact.memberCount, "json", part);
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
    method: "get", path: "/api/v1/experiments/:id/taxonomy-readout/interactive/html", tags: ["Experiments"],
    summary: "Download the selected Taxonome comparison as one offline HTML file", query: interactiveRead,
    response: z.unknown(), rawResponse: { description: "Self-contained interactive HTML attachment",
      content: { "text/html": { schema: { type: "string" } } } },
    errorResponses: { 404: { description: "Complete report not available" }, 409: { description: "Stale or corrupt selection" },
      413: { description: "Offline export resource limit" }, 422: { description: "Invalid stored report" },
      429: { description: "Another HTML export is in progress" } },
    handler: async (req, res, next) => {
      try {
        if (!(await enabled())) { res.status(404).json({ error: "Taxonome is not enabled" }); return; }
        const selected = await completePublication(ctx, res, getQueryProjectId(req), req.params.id, req.query);
        if (selected) await sendInteractiveHtml(ctx, res, req.query.executionId, selected.artifact, selected.downloadRef);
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
    query: exactRead,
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
          res.json(TaxonomyReadoutReferenceSchema.parse({ status: "failed", error: "Execution superseded before readout publication",
            updatedAt: ref.updatedAt, experimentExecutionId: ref.experimentExecutionId, taxonomyRevisionId: ref.taxonomyRevisionId }));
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
        // The API is the download boundary. Never return storage URLs or obsolete links to a newer execution.
        const query = new URLSearchParams({ projectId: getQueryProjectId(req), executionId: execution.experimentExecutionId });
        const path = `/api/v1/experiments/${encodeURIComponent(req.params.id)}/taxonomy-readout`;
        res.json(TaxonomyReadoutReferenceSchema.parse({ ...ref,
          jsonUrl: ref.jsonUrl && `${path}/json?${query}`, markdownUrl: ref.markdownUrl && `${path}/markdown?${query}` }));
      } catch (error) { next(error); }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "post",
    path: "/api/v1/experiments/:id/taxonomy-readout/retry",
    tags: ["Experiments"],
    summary: "Queue generation of the typed Taxonome readout",
    query: exactRead,
    response: TaxonomyReadoutReferenceSchema,
    successStatus: 202,
    errorResponses: { 409: { description: "Experiment changed or is frozen" }, 413: { description: "Population exceeds the native Experiment limit" } },
    handler: async (req, res, next) => {
      try {
        if (!(await enabled())) { res.status(404).json({ error: "Taxonome is not enabled" }); return; }
        const projectId = getQueryProjectId(req);
        const experiment = await experimentStore(ctx).get(projectId, req.params.id);
        const execution = experiment?.execution;
        if (req.query.executionId && execution && req.query.executionId !== execution.experimentExecutionId) {
          res.status(409).json({ error: "Cannot retry an archived taxonomy readout" }); return;
        }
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
    const query = format === "json" ? exactRead.extend({
      part: z.string().regex(/^(0|[1-9]\d{0,6})$/).optional().describe("Zero-based v1 byte fragment; requires generation"),
      generation: z.string().min(1).max(200).optional().describe("Immutable generation from the parts index; requires part"),
    }) : exactRead;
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
