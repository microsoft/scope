// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { RunState, TaxonomyAssessmentHistoryEntry, TaxonomyEvaluationRef } from "../types/index.js";

/** Stable identity for both read-only legacy projection and first-write adoption. */
export function legacyTaxonomyAssessment(reference: TaxonomyEvaluationRef): TaxonomyAssessmentHistoryEntry {
  return {
    assessmentId: `legacy-${reference.contentSha256}`,
    ...(reference.taxonomyRevisionId !== undefined && { taxonomyRevisionId: reference.taxonomyRevisionId }),
    legacy: true,
    outcome: "completed",
    result: reference,
  };
}

/** Read the chronological metadata only. Never fetch blobs or persist a synthetic legacy row. */
export function taxonomyHistoryEntries(run: Pick<RunState, "taxonomyAssessmentHistory" | "taxonomyEvaluation">):
    readonly TaxonomyAssessmentHistoryEntry[] {
  if (run.taxonomyAssessmentHistory?.length) return run.taxonomyAssessmentHistory;
  return run.taxonomyEvaluation ? [legacyTaxonomyAssessment(run.taxonomyEvaluation)] : [];
}
