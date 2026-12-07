// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import {
  TaxonomyRunResultResponseSchema, TaxonomyArtifactError, parseTaxonomyEvaluation, readTaxonomyEvaluation,
} from "shared";
import { apiRoute } from "../../openapi/api-route.js";
import type { RouteContext } from "../../route-context.js";
import { resolveRunForRequest } from "./resolve-run.js";

const TaxonomyEvaluationReferenceSchema = z
  .object({
    url: z.string(),
    schemaVersion: z.string(),
    contentSha256: z.string(),
    sizeBytes: z.number().int().nonnegative(),
    taxonomyRevisionId: z.string().optional(),
  })
  .openapi("TaxonomyEvaluationReference");

async function enabled(ctx: RouteContext): Promise<boolean> {
  return Boolean(
    await ctx.featureFlagCollection.findOne({
      key: "taxonome",
      enabled: true,
    }),
  );
}

/** Registers exact-run Taxonome result metadata and stable blob proxy routes. */
export function registerRequestsTaxonomyEvaluationRoutes(
  ctx: RouteContext,
): void {
  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/requests/:id/runs/:runId/taxonomy-evaluation",
    tags: ["Requests"],
    summary: "Get the exact-run Taxonome result reference",
    response: TaxonomyEvaluationReferenceSchema,
    handler: async (req, res, next) => {
      try {
        if (!(await enabled(ctx))) {
          res.status(404).json({ error: "Taxonome is not enabled" });
          return;
        }
        const resolved = await resolveRunForRequest(
          ctx,
          req.params.id,
          req.params.runId,
        );
        if ("error" in resolved) {
          res.status(resolved.status).json({ error: resolved.error });
          return;
        }
        if (!resolved.run.taxonomyEvaluation) {
          res.status(404).json({ error: "Taxonomy evaluation not available" });
          return;
        }
        res.json(resolved.run.taxonomyEvaluation);
      } catch (error) {
        next(error);
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/requests/:id/runs/:runId/taxonomy-evaluation/json",
    tags: ["Requests"],
    summary: "Get the validated exact-run Taxonome result JSON",
    response: TaxonomyRunResultResponseSchema,
    handler: async (req, res, next) => {
      try {
        if (!(await enabled(ctx))) {
          res.status(404).json({ error: "Taxonome is not enabled" });
          return;
        }
        const resolved = await resolveRunForRequest(
          ctx,
          req.params.id,
          req.params.runId,
        );
        if ("error" in resolved) {
          res.status(resolved.status).json({ error: resolved.error });
          return;
        }
        const reference = resolved.run.taxonomyEvaluation;
        if (!reference) {
          res.status(404).json({ error: "Taxonomy evaluation not available" });
          return;
        }
        const { bytes } = await readTaxonomyEvaluation(ctx.blobStorage, reference);
        res.json(parseTaxonomyEvaluation(bytes, req.params.runId));
      } catch (error) {
        if (error instanceof TaxonomyArtifactError) { res.status(error.status).json({ error: error.message }); return; }
        next(error);
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/requests/:id/runs/:runId/taxonomy-evaluation/content",
    tags: ["Requests"],
    summary: "Download the exact-run Taxonome .json.gz file",
    response: z.any(),
    rawResponse: true,
    responseDescription: "Verified gzip file (application/gzip, no Content-Encoding)",
    handler: async (req, res, next) => {
      try {
        if (!(await enabled(ctx))) {
          res.status(404).json({ error: "Taxonome is not enabled" });
          return;
        }
        const resolved = await resolveRunForRequest(
          ctx,
          req.params.id,
          req.params.runId,
        );
        if ("error" in resolved) {
          res.status(resolved.status).json({ error: resolved.error });
          return;
        }
        const reference = resolved.run.taxonomyEvaluation;
        if (!reference) {
          res.status(404).json({ error: "Taxonomy evaluation not available" });
          return;
        }
        const { compressed } = await readTaxonomyEvaluation(ctx.blobStorage, reference);
        // Gzip is the file format, not a transport encoding. Never ask a client to unwrap it.
        res.attachment(`taxonomy-${req.params.runId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100)}.json.gz`)
          .type("application/gzip").set("X-Content-Type-Options", "nosniff").send(compressed);
      } catch (error) {
        if (error instanceof TaxonomyArtifactError) { res.status(error.status).json({ error: error.message }); return; }
        next(error);
      }
    },
  });
}
