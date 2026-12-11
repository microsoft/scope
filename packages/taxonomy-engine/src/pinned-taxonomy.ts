// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { TaxonomyElementRevisionDocument, TaxonomyRevisionDocument } from "shared";
import type { HandlerRegistry } from "./handlers.js";
import { normalizeTaxonomyDocuments } from "./taxonomy.js";

/** Resolve the immutable ref vector in authored order, stripping database metadata before validation. */
export function normalizePinnedTaxonomy(
  revision: TaxonomyRevisionDocument,
  revisions: readonly TaxonomyElementRevisionDocument[],
  handlers: HandlerRegistry,
) {
  const byRef = new Map(revisions.filter(row => row.projectId === revision.projectId).map(row => [row.ref, row]));
  const elements = revision.elements.map(reference => {
    if (!("ref" in reference)) throw new Error(`Stored taxonomy '${revision.ref}' contains an unresolved path`);
    const row = byRef.get(reference.ref);
    if (!row) throw new Error(`Pinned taxonomy element '${reference.ref}' was not found`);
    const { schema_version, id, label, description, category_id, implementation, preconditions, output } = row;
    return { schema_version, id, label, description, category_id, implementation, preconditions, output };
  });
  const { schema_version, id, version, surfaces } = revision;
  const normalized = normalizeTaxonomyDocuments({ schema_version, id, version, surfaces, elements }, elements, { handlers });
  return Object.freeze({ ...normalized, elementRevisionIds: new Map([...byRef.values()].map(row => [row.id, row._id])) });
}
