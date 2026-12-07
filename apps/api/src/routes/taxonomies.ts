// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import { stringify as stringifyYaml } from "yaml";
import type { NextFunction, Response } from "express";
import {
  CopyBuiltinTaxonomyRevisionInputSchema,
  CreateTaxonomyElementInputSchema,
  CreateTaxonomyElementRevisionInputSchema,
  CreateTaxonomyInputSchema,
  CreateTaxonomyRevisionInputSchema,
  TaxonomyConflict,
  TaxonomyElementResponseSchema,
  TaxonomyElementRevisionResponseSchema,
  TaxonomyDetailResponseSchema,
  TaxonomyListItemResponseSchema,
  TaxonomyResponseSchema,
  TaxonomyRevisionResponseSchema,
  UpdateTaxonomyMetadataInputSchema,
  type PortableTaxonomyDocument,
  type TaxonomyDocument,
  type TaxonomyElementDocument,
  type TaxonomyDetail,
  type TaxonomyListItem,
} from "shared";
import { apiRoute } from "../openapi/api-route.js";
import type { RouteContext } from "../route-context.js";
import {
  ProjectIdQuerySchema,
  getQueryProjectId,
} from "../utils/project-scope.js";
import { CatalogInputError, ImportTaxonomyYamlInputSchema, importTaxonomy } from "./taxonomies-import.js";
import { EditTaxonomyPromptSchema, editTaxonomyPrompt, portableElement } from "./taxonomies-prompt.js";

/** Do not translate infrastructure failures into input errors. */
function catalogError(error: unknown, res: Response, next: NextFunction): void {
  if (error instanceof CatalogInputError || error instanceof TaxonomyConflict) {
    res.status(error instanceof CatalogInputError ? 400 : 409).json({ error: error.message });
  } else {
    next(error);
  }
}

const TaxonomyDetailQuerySchema = ProjectIdQuerySchema.extend({
  revisionId: z.string().optional(),
}).openapi("TaxonomyDetailQuery");

export type TaxonomyRouteStores = Pick<
  RouteContext,
  | "taxonomyStore"
  | "taxonomyRevisionStore"
  | "taxonomyElementStore"
  | "taxonomyElementRevisionStore"
>;

/** Taxonome entry points are hidden unless the operator explicitly enables them. */
async function requireTaxonome(ctx: RouteContext, response: {
  status(code: number): { json(body: unknown): void };
}): Promise<boolean> {
  const flag = await ctx.featureFlagCollection.findOne({
    key: "taxonome",
    enabled: true,
  });
  if (!flag) {
    response.status(404).json({ error: "Taxonome is not enabled" });
    return false;
  }
  if (!ctx.taxonomyCatalogReady) {
    response.status(503).json({ error: "Taxonomy catalog is awaiting migration verification or initialization" });
    return false;
  }
  return true;
}

function assertUserRoot(
  root: TaxonomyDocument | TaxonomyElementDocument,
): void {
  if (root.sourceType !== "user") {
    throw new TaxonomyConflict("Built-in taxonomy content is read-only");
  }
}

function portableTaxonomyRevision(revision: {
  schema_version: "scope/taxonomy/v1";
  id: string;
  version: string;
  surfaces: PortableTaxonomyDocument["surfaces"];
  elements: PortableTaxonomyDocument["elements"];
}): PortableTaxonomyDocument {
  return {
    schema_version: revision.schema_version,
    id: revision.id,
    version: revision.version,
    surfaces: revision.surfaces,
    elements: revision.elements,
  };
}

async function validateResolvedTaxonomyElements(
  ctx: RouteContext,
  projectId: string,
  content: PortableTaxonomyDocument,
): Promise<string | undefined> {
  const refs = [];
  for (const reference of content.elements) {
    if ("path" in reference) return `Unresolved element path '${reference.path}'; use the YAML import endpoint`;
    refs.push(reference.ref);
  }
  const published = await ctx.taxonomyElementRevisionStore.getPublishedByRefs(projectId, refs);
  const byRef = new Map(published.map(revision => [revision.ref, revision]));
  const elementIds = new Set<string>();
  for (const ref of refs) {
    const revision = byRef.get(ref);
    if (!revision) {
      return `Element revision '${ref}' was not found in this project`;
    }
    if (elementIds.has(revision.id)) {
      return `Duplicate element id '${revision.id}'`;
    }
    elementIds.add(revision.id);
  }
  return undefined;
}

/** Builds list rows with one bulk latest-revision read, avoiding per-row lookups. */
export async function listTaxonomyRows(
  ctx: TaxonomyRouteStores,
  projectId: string,
): Promise<TaxonomyListItem[]> {
  const roots = await ctx.taxonomyStore.list(projectId);
  const revisions = await ctx.taxonomyRevisionStore.getMany(
    roots.flatMap(root => root.latestRevisionId ? [root.latestRevisionId] : []),
  );
  const revisionsById = new Map(revisions.map(revision => [
    revision._id,
    revision,
  ]));
  return roots.map(root => {
    const revision = root.latestRevisionId
      ? revisionsById.get(root.latestRevisionId)
      : undefined;
    if (!revision) {
      throw new Error(`Taxonomy root '${root._id}' has no latest revision`);
    }
    return {
      ...root,
      ref: revision.ref,
      version: revision.version,
      elementCount: revision.elements.length,
    };
  });
}

/**
 * Resolves one taxonomy revision and its exact ordered element revision vector
 * using bulk reads scoped to the taxonomy's project.
 */
export async function resolveTaxonomyDetail(
  ctx: TaxonomyRouteStores,
  projectId: string,
  taxonomyId: string,
  revisionId?: string,
): Promise<TaxonomyDetail | null> {
  const taxonomy = await ctx.taxonomyStore.get(taxonomyId, true);
  if (!taxonomy?.latestRevisionId || taxonomy.projectId !== projectId) return null;

  const revisions = await ctx.taxonomyRevisionStore.list(taxonomy._id, taxonomy.latestRevision);
  const selectedRevision = revisionId
    ? revisions.find(revision =>
        revision._id === revisionId ||
        revision.ref === revisionId ||
        String(revision.revision) === revisionId
      )
    : revisions.find(revision =>
        revision._id === taxonomy.latestRevisionId
      );
  if (!selectedRevision) return null;

  const refs = selectedRevision.elements.map(reference => {
    if (!("ref" in reference)) {
      throw new Error(
        `Stored taxonomy revision '${selectedRevision.ref}' contains unresolved element paths`,
      );
    }
    return reference.ref;
  });
  const elementRevisions = await ctx.taxonomyElementRevisionStore.getByRefs(
    projectId,
    refs,
  );
  const revisionsByRef = new Map(elementRevisions.map(revision => [
    revision.ref,
    revision,
  ]));
  const elementRoots = await ctx.taxonomyElementStore.getMany(
    elementRevisions.map(revision => revision.elementId),
    true,
  );
  const rootsById = new Map(elementRoots.map(root => [root._id, root]));
  const elements = refs.map((ref, position) => {
    const revision = revisionsByRef.get(ref);
    if (!revision) {
      throw new Error(
        `Element revision '${ref}' referenced by '${selectedRevision.ref}' was not found`,
      );
    }
    const root = rootsById.get(revision.elementId);
    if (!root || root.projectId !== projectId) {
      throw new Error(`Element root for '${ref}' was not found in this project`);
    }
    return { position, root, revision };
  });

  return {
    taxonomy,
    selectedRevision,
    revisions: revisions.map(revision => ({
      _id: revision._id,
      revision: revision.revision,
      ref: revision.ref,
      version: revision.version,
      elementCount: revision.elements.length,
      contentSha256: revision.contentSha256,
      ...(revision.creator ? { creator: revision.creator } : {}),
      createdAt: revision.createdAt,
      isLatest: revision._id === taxonomy.latestRevisionId,
    })),
    elements,
  };
}

/** Registers the complete project-scoped taxonomy and element product API. */
export function registerTaxonomyRoutes(ctx: RouteContext): void {
  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/taxonomy-elements",
    tags: ["Taxonomies"],
    summary: "List project taxonomy elements",
    query: ProjectIdQuerySchema,
    response: z.array(TaxonomyElementResponseSchema),
    handler: async (req, res, next) => {
      try {
        if (!(await requireTaxonome(ctx, res))) return;
        res.json(
          await ctx.taxonomyElementStore.list(getQueryProjectId(req)),
        );
      } catch (error) {
        next(error);
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "post",
    path: "/api/v1/taxonomy-elements",
    tags: ["Taxonomies"],
    summary: "Create a user taxonomy element and revision 1",
    query: ProjectIdQuerySchema,
    body: CreateTaxonomyElementInputSchema,
    response: TaxonomyElementResponseSchema,
    successStatus: 201,
    handler: async (req, res, next) => {
      try {
        if (!(await requireTaxonome(ctx, res))) return;
        if (req.body.sourceType !== "user") {
          res.status(400).json({ error: "Only user taxonomy elements can be created" });
          return;
        }
        if (req.body.id && req.body.id !== req.body.content.id) {
          res.status(400).json({ error: "Root id must match content id" });
          return;
        }
        const root = await ctx.taxonomyElementRevisionStore.createRoot({
          projectId: getQueryProjectId(req),
          id: req.body.content.id,
          name: req.body.name,
          ...(req.body.description
            ? { description: req.body.description }
            : {}),
          sourceType: "user",
          ...(req.body.creator ? { creator: req.body.creator } : {}),
        }, req.body.content);
        res.status(201).json(root);
      } catch (error) {
        catalogError(error, res, next);
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/taxonomies",
    tags: ["Taxonomies"],
    summary: "List project taxonomies",
    query: ProjectIdQuerySchema,
    response: z.array(TaxonomyListItemResponseSchema),
    handler: async (req, res, next) => {
      try {
        if (!(await requireTaxonome(ctx, res))) return;
        res.json(await listTaxonomyRows(ctx, getQueryProjectId(req)));
      } catch (error) {
        next(error);
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/taxonomies/:id/detail",
    tags: ["Taxonomies"],
    summary: "Get taxonomy detail with exact ordered element revisions",
    query: TaxonomyDetailQuerySchema,
    response: TaxonomyDetailResponseSchema,
    handler: async (req, res, next) => {
      try {
        if (!(await requireTaxonome(ctx, res))) return;
        const detail = await resolveTaxonomyDetail(
          ctx,
          getQueryProjectId(req),
          req.params.id,
          req.query.revisionId,
        );
        if (!detail) {
          res.status(404).json({ error: "Taxonomy or revision not found" });
          return;
        }
        res.json(detail);
      } catch (error) {
        next(error);
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/taxonomy-element-revisions/:revisionId/export",
    tags: ["Taxonomies"],
    summary: "Export an exact taxonomy element revision as portable YAML",
    response: z.string(),
    rawResponse: true,
    handler: async (req, res, next) => {
      try {
        if (!(await requireTaxonome(ctx, res))) return;
        const revision = await ctx.taxonomyElementRevisionStore.get(
          req.params.revisionId,
        );
        if (!revision) {
          res.status(404).json({ error: "Taxonomy element revision not found" });
          return;
        }
        res.type("application/yaml").send(stringifyYaml(portableElement(revision)));
      } catch (error) {
        next(error);
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "post",
    path: "/api/v1/taxonomies",
    tags: ["Taxonomies"],
    summary: "Create a user taxonomy and revision 1",
    query: ProjectIdQuerySchema,
    body: CreateTaxonomyInputSchema,
    response: TaxonomyResponseSchema,
    successStatus: 201,
    handler: async (req, res, next) => {
      try {
        if (!(await requireTaxonome(ctx, res))) return;
        if (req.body.sourceType !== "user") {
          res.status(400).json({ error: "Only user taxonomies can be created" });
          return;
        }
        if (req.body.id && req.body.id !== req.body.content.id) {
          res.status(400).json({ error: "Root id must match content id" });
          return;
        }
        const elementError = await validateResolvedTaxonomyElements(
          ctx,
          getQueryProjectId(req),
          req.body.content,
        );
        if (elementError) {
          res.status(400).json({ error: elementError });
          return;
        }
        const root = await ctx.taxonomyRevisionStore.createRoot({
          projectId: getQueryProjectId(req),
          id: req.body.content.id,
          name: req.body.name,
          ...(req.body.description
            ? { description: req.body.description }
            : {}),
          sourceType: "user",
          ...(req.body.creator ? { creator: req.body.creator } : {}),
        }, req.body.content);
        res.status(201).json(root);
      } catch (error) {
        catalogError(error, res, next);
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "post",
    path: "/api/v1/taxonomies/import",
    tags: ["Taxonomies"],
    summary: "Import taxonomy YAML and referenced element YAML",
    query: ProjectIdQuerySchema,
    body: ImportTaxonomyYamlInputSchema,
    response: TaxonomyResponseSchema,
    successStatus: 201,
    errorResponses: { 400: { description: "Invalid YAML, element file, or exact reference" }, 409: { description: "A project catalog name is already in use" } },
    handler: async (req, res, next) => {
      try {
        if (!(await requireTaxonome(ctx, res))) return;
        res.status(201).json(await importTaxonomy(ctx, getQueryProjectId(req), req.body));
      } catch (error) {
        catalogError(error, res, next);
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "post",
    path: "/api/v1/taxonomies/:id/elements/:elementId/prompt",
    tags: ["Taxonomies"],
    summary: "Edit a pinned user prompt and publish its new exact taxonomy revision",
    query: ProjectIdQuerySchema,
    body: EditTaxonomyPromptSchema,
    response: TaxonomyRevisionResponseSchema,
    successStatus: 200,
    errorResponses: {
      400: { description: "Invalid prompt edit" },
      404: { description: "Taxonomy or element not found in this project" },
      409: { description: "Stale pin, conflicting edit, or read-only content" },
    },
    handler: async (req, res, next) => {
      try {
        if (!(await requireTaxonome(ctx, res))) return;
        const revision = await editTaxonomyPrompt(ctx, getQueryProjectId(req), req.params.id, req.params.elementId, req.body);
        if (!revision) {
          res.status(404).json({ error: "Taxonomy or element not found in this project" });
          return;
        }
        res.json(revision);
      } catch (error) {
        catalogError(error, res, next);
      }
    },
  });

  for (const operation of [
    { path: "/api/v1/taxonomies/:id", element: false },
    { path: "/api/v1/taxonomy-elements/:id", element: true },
  ] as const) {
    const responseSchema = operation.element
      ? TaxonomyElementResponseSchema
      : TaxonomyResponseSchema;

    apiRoute(ctx.app, ctx.registry, {
      method: "get",
      path: operation.path,
      tags: ["Taxonomies"],
      summary: `Get a taxonomy${operation.element ? " element" : ""}`,
      response: responseSchema,
      handler: async (req, res, next) => {
        try {
          if (!(await requireTaxonome(ctx, res))) return;
          const rootStore = operation.element
            ? ctx.taxonomyElementStore
            : ctx.taxonomyStore;
          const root = await rootStore.get(req.params.id);
          if (!root?.latestRevisionId) {
            res.status(404).json({ error: "Taxonomy root not found" });
            return;
          }
          res.json(root);
        } catch (error) {
          next(error);
        }
      },
    });

    apiRoute(ctx.app, ctx.registry, {
      method: "patch",
      path: operation.path,
      tags: ["Taxonomies"],
      summary: `Update taxonomy${operation.element ? " element" : ""} metadata`,
      body: UpdateTaxonomyMetadataInputSchema,
      response: responseSchema,
      handler: async (req, res, next) => {
        try {
          if (!(await requireTaxonome(ctx, res))) return;
          const rootStore = operation.element
            ? ctx.taxonomyElementStore
            : ctx.taxonomyStore;
          const root = await rootStore.get(req.params.id);
          if (!root?.latestRevisionId) {
            res.status(404).json({ error: "Taxonomy root not found" });
            return;
          }
          assertUserRoot(root);
          res.json(await rootStore.updateMetadata(req.params.id, req.body));
        } catch (error) {
          catalogError(error, res, next);
        }
      },
    });

    apiRoute(ctx.app, ctx.registry, {
      method: "delete",
      path: operation.path,
      tags: ["Taxonomies"],
      summary: `Soft-delete a taxonomy${operation.element ? " element" : ""}`,
      response: z.any(),
      rawResponse: true,
      successStatus: 204,
      handler: async (req, res, next) => {
        try {
          if (!(await requireTaxonome(ctx, res))) return;
          const rootStore = operation.element
            ? ctx.taxonomyElementStore
            : ctx.taxonomyStore;
          if (!(await rootStore.softDelete(req.params.id))) {
            res.status(404).json({ error: "User taxonomy root not found" });
            return;
          }
          res.status(204).send();
        } catch (error) {
          next(error);
        }
      },
    });

    apiRoute(ctx.app, ctx.registry, {
      method: "post",
      path: `${operation.path}/restore`,
      tags: ["Taxonomies"],
      summary: `Restore a taxonomy${operation.element ? " element" : ""}`,
      response: responseSchema,
      handler: async (req, res, next) => {
        try {
          if (!(await requireTaxonome(ctx, res))) return;
          const rootStore = operation.element
            ? ctx.taxonomyElementStore
            : ctx.taxonomyStore;
          const restored = await rootStore.restore(req.params.id);
          if (!restored) {
            res.status(404).json({ error: "Deleted user taxonomy root not found" });
            return;
          }
          res.json(restored);
        } catch (error) {
          next(error);
        }
      },
    });
  }

  for (const operation of [
    { path: "/api/v1/taxonomies/:id/revisions", element: false },
    { path: "/api/v1/taxonomy-elements/:id/revisions", element: true },
  ] as const) {
    const bodySchema = operation.element
      ? CreateTaxonomyElementRevisionInputSchema
      : CreateTaxonomyRevisionInputSchema;
    const responseSchema = operation.element
      ? TaxonomyElementRevisionResponseSchema
      : TaxonomyRevisionResponseSchema;

    apiRoute(ctx.app, ctx.registry, {
      method: "get",
      path: operation.path,
      tags: ["Taxonomies"],
      summary: `List taxonomy${operation.element ? " element" : ""} revisions`,
      response: z.array(responseSchema),
      handler: async (req, res, next) => {
        try {
          if (!(await requireTaxonome(ctx, res))) return;
          const rootStore = operation.element
            ? ctx.taxonomyElementStore
            : ctx.taxonomyStore;
          const revisionStore = operation.element
            ? ctx.taxonomyElementRevisionStore
            : ctx.taxonomyRevisionStore;
          const root = await rootStore.get(req.params.id, true);
          if (!root?.latestRevisionId) {
            res.status(404).json({ error: "Taxonomy root not found" });
            return;
          }
          res.json(await revisionStore.list(root._id, root.latestRevision));
        } catch (error) {
          next(error);
        }
      },
    });

    apiRoute(ctx.app, ctx.registry, {
      method: "post",
      path: operation.path,
      tags: ["Taxonomies"],
      summary: `Create taxonomy${operation.element ? " element" : ""} revision`,
      body: bodySchema,
      response: responseSchema,
      successStatus: 201,
      handler: async (req, res, next) => {
        try {
          if (!(await requireTaxonome(ctx, res))) return;
          const rootStore = operation.element
            ? ctx.taxonomyElementStore
            : ctx.taxonomyStore;
          const revisionStore = operation.element
            ? ctx.taxonomyElementRevisionStore
            : ctx.taxonomyRevisionStore;
          const root = await rootStore.get(req.params.id);
          if (!root?.latestRevisionId) {
            res.status(404).json({ error: "Taxonomy root not found" });
            return;
          }
          assertUserRoot(root);
          if (req.body.content.id !== root.id) {
            res.status(400).json({ error: "Revision id must match root id" });
            return;
          }
          if (!operation.element) {
            const elementError = await validateResolvedTaxonomyElements(
              ctx,
              root.projectId,
              req.body.content as PortableTaxonomyDocument,
            );
            if (elementError) {
              res.status(400).json({ error: elementError });
              return;
            }
          }
          const result = await revisionStore.create(
            root._id,
            req.body.content as never,
            req.body.creator,
          );
          res.status(result.deduplicated ? 200 : 201).json(result.revision);
        } catch (error) {
          catalogError(error, res, next);
        }
      },
    });
  }

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/taxonomy-revisions/:revisionId",
    tags: ["Taxonomies"],
    summary: "Get an exact taxonomy revision",
    response: TaxonomyRevisionResponseSchema,
    handler: async (req, res, next) => {
      try {
        if (!(await requireTaxonome(ctx, res))) return;
        const revision = await ctx.taxonomyRevisionStore.get(
          req.params.revisionId,
        );
        if (!revision) {
          res.status(404).json({ error: "Taxonomy revision not found" });
          return;
        }
        res.json(revision);
      } catch (error) {
        next(error);
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/taxonomy-element-revisions/:revisionId",
    tags: ["Taxonomies"],
    summary: "Get an exact taxonomy element revision",
    response: TaxonomyElementRevisionResponseSchema,
    handler: async (req, res, next) => {
      try {
        if (!(await requireTaxonome(ctx, res))) return;
        const revision = await ctx.taxonomyElementRevisionStore.get(
          req.params.revisionId,
        );
        if (!revision) {
          res.status(404).json({ error: "Taxonomy element revision not found" });
          return;
        }
        res.json(revision);
      } catch (error) {
        next(error);
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "get",
    path: "/api/v1/taxonomy-revisions/:revisionId/export",
    tags: ["Taxonomies"],
    summary: "Export an exact taxonomy revision as portable YAML",
    response: z.string(),
    rawResponse: true,
    handler: async (req, res, next) => {
      try {
        if (!(await requireTaxonome(ctx, res))) return;
        const revision = await ctx.taxonomyRevisionStore.get(
          req.params.revisionId,
        );
        if (!revision) {
          res.status(404).json({ error: "Taxonomy revision not found" });
          return;
        }
        // Export one complete exact pin. Never make a URL consumer resolve database refs as latest.
        const refs = revision.elements.map(element => {
          if (!("ref" in element)) throw new Error("Stored taxonomy revision contains an unresolved path");
          return element.ref;
        });
        const elements = await ctx.taxonomyElementRevisionStore.getByRefs(revision.projectId, refs);
        const byRef = new Map(elements.map(element => [element.ref, element]));
        const resolved = refs.map(ref => {
          const element = byRef.get(ref);
          if (!element) throw new Error(`Pinned taxonomy element '${ref}' was not found`);
          return portableElement(element);
        });
        res.type("application/yaml").send(stringifyYaml({
          ...portableTaxonomyRevision(revision), elements: resolved,
        }));
      } catch (error) {
        next(error);
      }
    },
  });

  apiRoute(ctx.app, ctx.registry, {
    method: "post",
    path: "/api/v1/taxonomy-revisions/:revisionId/copy",
    tags: ["Taxonomies"],
    summary: "Copy an exact built-in revision to user revision 1",
    query: ProjectIdQuerySchema,
    body: CopyBuiltinTaxonomyRevisionInputSchema,
    response: TaxonomyResponseSchema,
    successStatus: 201,
    handler: async (req, res, next) => {
      try {
        if (!(await requireTaxonome(ctx, res))) return;
        const source = await ctx.taxonomyRevisionStore.get(req.params.revisionId);
        if (!source || source.sourceType !== "builtin") {
          res.status(404).json({ error: "Built-in taxonomy revision not found" });
          return;
        }
        if (source.projectId !== getQueryProjectId(req)) {
          res.status(400).json({ error: "Taxonomy revision project mismatch" });
          return;
        }
        const content = portableTaxonomyRevision(source);
        const id = req.body.id ?? `${source.id}-copy`;
        const root = await ctx.taxonomyRevisionStore.createRoot({
          projectId: source.projectId,
          id,
          name: req.body.name,
          ...(req.body.description
            ? { description: req.body.description }
            : {}),
          sourceType: "user",
          ...(req.body.creator ? { creator: req.body.creator } : {}),
        }, { ...content, id });
        res.status(201).json(root);
      } catch (error) {
        catalogError(error, res, next);
      }
    },
  });
}
