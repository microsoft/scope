// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  PortableTaxonomyElementSchema, PortableTaxonomySchema, TaxonomyConflict, taxonomyWriteId,
  type CreateTaxonomyRootInput, type TaxonomyDocument, type TaxonomyRootStore,
} from "shared";
import type { TaxonomyRouteStores } from "./routes/taxonomies.js";
import type { RouteContext } from "./route-context.js";
import { importTaxonomy } from "./routes/taxonomies-import.js";
import { editTaxonomyPrompt } from "./routes/taxonomies-prompt.js";

const CATALOG_DIRECTORY = fileURLToPath(new URL("../../../packages/ax-taxonomy/taxonomy/", import.meta.url));

/** Validate the shipped manifest and all of its local files before seeding. */
async function loadBuiltin(directory: string) {
  const taxonomy = PortableTaxonomySchema.parse(parseYaml(await readFile(resolve(directory, "taxonomy.yaml"), "utf8")));
  const elements = await Promise.all(taxonomy.elements.map(async reference => {
    if (!("path" in reference)) throw new Error("Canonical built-in taxonomy must use local element paths");
    const yaml = await readFile(resolve(directory, reference.path), "utf8");
    return PortableTaxonomyElementSchema.parse(parseYaml(yaml));
  }));
  return { taxonomy, elements };
}

let canonical: ReturnType<typeof loadBuiltin> | undefined;

/** Accept legacy built-ins with random UUIDs, never adopt user-owned content. */
async function builtinRoot(
  store: TaxonomyRootStore<TaxonomyDocument>, kind: "taxonomy" | "element", input: CreateTaxonomyRootInput,
) {
  const existing = await store.getByBusinessId(input.projectId, input.id, true);
  if (!existing) return store.create(input, taxonomyWriteId("builtin", kind, input.projectId, input.id));
  if (existing.sourceType !== "builtin" || existing.deletedAt) {
    throw new TaxonomyConflict(`Built-in ${kind} id '${input.id}' is occupied in project '${input.projectId}'`);
  }
  return existing;
}

/** Seed or finish an interrupted seed. Immutable content is never upgraded implicitly. */
export async function ensureBuiltinTaxonomy(ctx: TaxonomyRouteStores, projectId: string, directory = CATALOG_DIRECTORY): Promise<void> {
  const { taxonomy, elements } = await (directory !== CATALOG_DIRECTORY ? loadBuiltin(directory)
    : canonical ??= loadBuiltin(directory).catch(error => { canonical = undefined; throw error; }));
  const metadata = { projectId, sourceType: "builtin" as const, creator: "system" };
  const root = await builtinRoot(ctx.taxonomyStore, "taxonomy", {
    ...metadata, id: taxonomy.id, name: taxonomy.id, description: `${taxonomy.id} ${taxonomy.version}`,
  });
  if (root.latestRevisionId) return;

  const refs: Array<{ ref: string }> = [];
  for (const element of elements) {
    const elementRoot = await builtinRoot(ctx.taxonomyElementStore, "element", {
      ...metadata, id: element.id, name: element.label, description: element.description,
    });
    const revision = elementRoot.latestRevisionId
      ? await ctx.taxonomyElementRevisionStore.get(elementRoot.latestRevisionId)
      : (await ctx.taxonomyElementRevisionStore.create(elementRoot._id, element, "system")).revision;
    if (!revision) throw new Error(`Missing published revision for built-in element '${element.id}'`);
    refs.push({ ref: revision.ref });
  }
  await ctx.taxonomyRevisionStore.create(root._id, { ...taxonomy, elements: refs }, "system");
}

/** Startup iterates active projects with a cursor instead of materializing their documents. */
export async function seedExistingTaxonomyProjects(ctx: TaxonomyRouteStores, projects: AsyncIterable<{ _id: string }>): Promise<void> {
  for await (const project of projects) {
    await ensureBuiltinTaxonomy(ctx, project._id);
    // Both compound operations persist the original intent before their first
    // dependent write. Recovery also works without the original client.
    for await (const { _id, pendingIntent } of ctx.taxonomyStore.pendingIntents(project._id)) {
      try {
        if (pendingIntent.kind === "edit-prompt") {
          await editTaxonomyPrompt(ctx, project._id, _id, pendingIntent.elementId, pendingIntent.input);
        } else if (pendingIntent.kind === "import") {
          await importTaxonomy(ctx, project._id, { ...pendingIntent.input, elements: Object.fromEntries(pendingIntent.files) });
        } else {
          await ctx.taxonomyRevisionStore.create(_id, PortableTaxonomySchema.parse(pendingIntent.content), pendingIntent.creator, pendingIntent);
        }
      } catch (error) {
        // A competing edit/import can legitimately win before restart.
        // Non-conflict failures must be retried, not mistaken for completion.
        if (!(error instanceof TaxonomyConflict)) throw error;
      }
    }
    for await (const { _id, pendingIntent } of ctx.taxonomyElementStore.pendingIntents(project._id)) {
      if (pendingIntent.kind === "append") {
        await ctx.taxonomyElementRevisionStore.create(_id, PortableTaxonomyElementSchema.parse(pendingIntent.content), pendingIntent.creator, pendingIntent);
      }
    }
  }
}

/**
 * Never implicitly create a Cosmos collection before its unique indexes.
 * The migration job records this marker only AFTER it verifies the indexes.
 */
export async function initializeTaxonomyCatalog(ctx: RouteContext): Promise<boolean> {
  const marker = await ctx.db.collection("_migrations").findOne(
    { file: "044-verify-taxonomy-indexes.ts" }, { projection: { _id: 1 } },
  );
  if (!marker) return false;
  const projects = ctx.projectCollection.find({ deletedAt: { $exists: false } }, { projection: { _id: 1 } });
  await seedExistingTaxonomyProjects(ctx, projects);
  return true;
}
