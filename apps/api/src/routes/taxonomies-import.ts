// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import { parse as parseYaml } from "yaml";
import {
  PortableTaxonomyElementSchema, PortableTaxonomySchema, TaxonomyConflict,
  taxonomyContentSha256, taxonomyWriteId, type PortableTaxonomyElementDocument,
} from "shared";
import type { TaxonomyRouteStores } from "./taxonomies.js";

export class CatalogInputError extends Error {}

export const ImportTaxonomyYamlInputSchema = z.object({
  name: z.string().trim().min(1).max(256),
  description: z.string().max(4096).optional(),
  creator: z.string().optional(),
  taxonomyYaml: z.string().min(1),
  elements: z.record(z.string(), z.string()).default({}),
}).strict().openapi("ImportTaxonomyYamlInput");

/** Present parser/schema failures as input errors with a filename and field. */
function parseFile<T>(name: string, text: string, schema: z.ZodType<T>): T {
  try {
    const yaml: unknown = parseYaml(text);
    // Unknown JSON-schema/config fields still have to be portable JSON. YAML
    // aliases can otherwise introduce cycles that fail later during hashing.
    JSON.stringify(yaml, (_key, value: unknown) => {
      if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Non-finite number in portable YAML");
      return value;
    });
    const result = schema.safeParse(yaml);
    if (!result.success) {
      const issue = result.error.issues[0];
      throw new Error(`${issue.path.join(".")}: ${issue.message}`);
    }
    return result.data;
  } catch (error) {
    throw new CatalogInputError(`Invalid ${name}: ${error instanceof Error ? error.message : "invalid YAML"}`);
  }
}

/** Validate the entire bundle, reserve all names, then publish immutable revisions. */
export async function importTaxonomy(
  ctx: TaxonomyRouteStores, projectId: string, input: z.infer<typeof ImportTaxonomyYamlInputSchema>,
) {
  const taxonomy = parseFile("taxonomy YAML", input.taxonomyYaml, PortableTaxonomySchema);
  const files = new Map(Object.entries(input.elements).map(([name, text]) =>
    [name, parseFile(name, text, PortableTaxonomyElementSchema)] as const));
  const referencedPaths = new Set(taxonomy.elements.flatMap(ref => "path" in ref ? [ref.path] : []));
  for (const name of files.keys()) {
    if (!referencedPaths.has(name)) throw new CatalogInputError(`Unreferenced element file '${name}'`);
  }

  const externalRefs = taxonomy.elements.flatMap(reference => "ref" in reference ? [reference.ref] : []);
  const resolved = await ctx.taxonomyElementRevisionStore.getPublishedByRefs(projectId, externalRefs);
  const byRef = new Map(resolved.map(revision => [revision.ref, revision]));
  const ids = new Set<string>();
  const elements: PortableTaxonomyElementDocument[] = [];
  const refs = taxonomy.elements.map(reference => {
    let id: string;
    let ref: string;
    if ("path" in reference) {
      const content = files.get(reference.path);
      if (!content) throw new CatalogInputError(`Missing element file '${reference.path}'`);
      elements.push(content);
      id = content.id;
      ref = `${id}@r1`;
    } else {
      const revision = byRef.get(reference.ref);
      if (!revision) throw new CatalogInputError(`Element revision '${reference.ref}' was not found in this project`);
      id = revision.id;
      ref = revision.ref;
    }
    if (ids.has(id)) throw new CatalogInputError(`Duplicate element id '${id}'`);
    ids.add(id);
    return { ref };
  });

  // Semantic request identity makes an interrupted write resumable without
  // granting a different import permission to overwrite the same business id.
  const content = { ...taxonomy, elements: refs };
  const operation = taxonomyWriteId("import", projectId, input.name, input.description ?? "",
    input.creator ?? "", taxonomyContentSha256(content), ...elements.map(taxonomyContentSha256));
  const taxonomyId = taxonomyWriteId(operation, "taxonomy", taxonomy.id);
  const rootIds = elements.map(element => taxonomyWriteId(operation, "element", element.id));
  const names = [
    { store: ctx.taxonomyStore, id: taxonomy.id, uuid: taxonomyId },
    ...elements.map((element, index) => ({ store: ctx.taxonomyElementStore, id: element.id, uuid: rootIds[index] })),
  ];
  const discardReservations = async () => {
    // Keep the durable parent intent until all child reservations are gone;
    // a disconnect during compensation must itself be recoverable.
    for (const uuid of rootIds) await ctx.taxonomyElementStore.discardEmpty(uuid);
    await ctx.taxonomyStore.discardEmpty(taxonomyId);
  };

  // No inserts before every project-scoped name (including deleted names)
  // has been checked. The unique indexes close the race after this preflight.
  let resuming = false;
  for (const name of names) {
    const existing = await name.store.getByBusinessId(projectId, name.id, true);
    if (existing && (existing._id !== name.uuid || existing.deletedAt)) {
      if (resuming) await discardReservations();
      throw new TaxonomyConflict(`Catalog id '${name.id}' is already in use in this project`);
    }
    if (existing?._id === taxonomyId) {
      if (existing.latestRevisionId) return existing;
      resuming = true;
    }
  }
  const metadata = { projectId, sourceType: "user" as const, creator: input.creator };
  // Store filenames as values, not BSON keys (paths can contain dots).
  const { elements: sourceFiles, ...source } = input;
  try {
    await ctx.taxonomyStore.create({
      ...metadata, id: taxonomy.id, name: input.name, description: input.description,
    }, taxonomyId, { kind: "import", input: source, files: Object.entries(sourceFiles) });
    for (const [index, element] of elements.entries()) {
      await ctx.taxonomyElementStore.create({
        ...metadata, id: element.id, name: element.label, description: element.description,
      }, rootIds[index]);
    }
  } catch (error) {
    if (error instanceof TaxonomyConflict) {
      await discardReservations();
    }
    throw error;
  }

  // Never republish an older revision on replay, even if an imported element
  // has since been independently edited. The taxonomy always pins its r1.
  for (const [index, element] of elements.entries()) {
    await ctx.taxonomyElementRevisionStore.createInitial(rootIds[index], element, input.creator);
  }
  await ctx.taxonomyRevisionStore.createInitial(taxonomyId, content, input.creator);
  const published = await ctx.taxonomyStore.get(taxonomyId);
  if (!published?.latestRevisionId) throw new TaxonomyConflict(`Catalog id '${taxonomy.id}' is no longer active`);
  return published;
}
