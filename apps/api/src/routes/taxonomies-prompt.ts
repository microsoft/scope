// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import {
  TaxonomyConflict, taxonomyWriteId, type PortableTaxonomyElementDocument,
  type TaxonomyElementRevisionDocument, type TaxonomyRevisionDocument,
} from "shared";
import type { TaxonomyRouteStores } from "./taxonomies.js";

export const EditTaxonomyPromptSchema = z.object({
  expectedTaxonomyRevisionId: z.string().min(1),
  expectedElementRevisionId: z.string().min(1),
  prompt: z.string().min(1).refine(value => Boolean(value.trim()), "A non-blank prompt is required"),
  creator: z.string().optional(),
}).strict().openapi("EditTaxonomyPrompt");

/** Strip database-only metadata before editing or hashing portable content. */
export function portableElement(revision: TaxonomyElementRevisionDocument): PortableTaxonomyElementDocument {
  const { schema_version, id, label, description, category_id, implementation, preconditions, output } = revision;
  return {
    ...(schema_version ? { schema_version } : {}), id, label,
    ...(description ? { description } : {}), ...(category_id ? { category_id } : {}),
    implementation, preconditions, output,
  };
}

/**
 * Pin one prompt edit to its parent, guarding both heads. A retry of the same
 * intent can finish either half after an uncertain insert/update response.
 */
export async function editTaxonomyPrompt(
  ctx: TaxonomyRouteStores, projectId: string, taxonomyId: string, elementId: string,
  input: z.infer<typeof EditTaxonomyPromptSchema>,
): Promise<TaxonomyRevisionDocument | null> {
  const [taxonomy, element, base, pinned] = await Promise.all([
    ctx.taxonomyStore.get(taxonomyId, true),
    ctx.taxonomyElementStore.get(elementId, true),
    ctx.taxonomyRevisionStore.get(input.expectedTaxonomyRevisionId),
    ctx.taxonomyElementRevisionStore.get(input.expectedElementRevisionId),
  ]);
  if (!taxonomy || !element || taxonomy.projectId !== projectId || element.projectId !== projectId) return null;
  if (!base || !pinned || base.taxonomyId !== taxonomyId || pinned.elementId !== elementId ||
      base.projectId !== projectId || pinned.projectId !== projectId ||
      !base.elements.some(reference => "ref" in reference && reference.ref === pinned.ref)) {
    throw new TaxonomyConflict("Expected revisions do not identify an element pinned by this taxonomy");
  }
  if (taxonomy.sourceType !== "user" || element.sourceType !== "user" ||
      pinned.implementation.type !== "prompt" || taxonomy.deletedAt) {
    throw new TaxonomyConflict("Only active user taxonomies and user prompt elements can be edited");
  }

  const operation = taxonomyWriteId("edit-prompt", taxonomyId, base._id, elementId, pinned._id,
    input.prompt, input.creator ?? "");
  const revisionId = taxonomyWriteId(taxonomyId, operation);
  const committed = await ctx.taxonomyRevisionStore.get(revisionId);
  if (committed) return committed;
  if (taxonomy.latestRevisionId !== base._id) throw new TaxonomyConflict("Taxonomy revision is stale");
  if (input.prompt === pinned.implementation.prompt) {
    if (element.deletedAt || element.latestRevisionId !== pinned._id) throw new TaxonomyConflict("Element revision is stale or deleted");
    return base;
  }

  // Claim the taxonomy BEFORE writing the element. Competing appends and
  // deletions cannot strand a new element revision through a stale parent.
  try {
    await ctx.taxonomyStore.claimWrite(taxonomyId, base._id, operation, { kind: "edit-prompt", elementId, input });
  } catch (error) {
    if (!(error instanceof TaxonomyConflict)) throw error;
    const replay = await ctx.taxonomyRevisionStore.get(revisionId);
    if (replay) return replay;
    throw error;
  }
  let newRef: string;
  try {
    const result = await ctx.taxonomyElementRevisionStore.create(elementId, {
      ...portableElement(pinned), implementation: { type: "prompt", prompt: input.prompt },
    }, input.creator, { operation, expectedRevisionId: pinned._id });
    newRef = result.revision.ref;
  } catch (error) {
    // A definite element precondition failure made no write. For an unknown
    // storage failure retain the claim so a retry can finish, never fork.
    if (error instanceof TaxonomyConflict) await ctx.taxonomyStore.releaseWrite(taxonomyId, operation);
    throw error;
  }

  const { schema_version, id, version, surfaces } = base;
  const result = await ctx.taxonomyRevisionStore.create(taxonomyId, {
    schema_version, id, version, surfaces,
    elements: base.elements.map(reference =>
      "ref" in reference && reference.ref === pinned.ref ? { ref: newRef } : reference),
  }, input.creator, { operation, expectedRevisionId: base._id });
  return result.revision;
}
