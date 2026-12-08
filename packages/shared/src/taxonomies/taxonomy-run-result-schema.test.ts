// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { TaxonomyRunResultResponseSchema } from "./taxonomy-run-result-schema.js";
import { parseTaxonomyEvaluation } from "./taxonomy-artifact.js";

/** Exact-run platform artifact with complete evaluator provenance. */
function artifact(result: unknown) {
  return {
    run: {
      id: "run-1",
      scenario: { id: "scenario", label: "Scenario" },
      profile: { id: "profile", label: "Profile" },
    },
    results: [{
      schema_version: "scope/taxonomy-evaluation/v1",
      status: "succeeded",
      taxonomy: { id: "taxonomy", version: "1.0.0", digest: "a".repeat(64) },
      element: { id: "behavior", label: "Behavior" },
      implementation: {
        type: "prompt",
        provider: {
          name: "fixture", version: "1", origin: "local",
          entry: "./fixture.mjs", integrity: "b".repeat(64),
        },
        attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }],
      },
      input: {
        normalization: "scope/taxonome-normalized-atif/v1",
        sha256: "c".repeat(64), run_id: "run-1",
      },
      result,
    }],
    metadata: { model: "fixture-model", retained: { provenance: "unchanged" } },
  };
}

const assessments = [
  {
    state: "completed", observed: true,
    reason: "The returned_content result and later misuse step establish inconsistent use.",
    occurrences: [{ evidence: [
      { role: "returned_content", path: "$.steps[3].observation.results[0]" },
      { role: "misuse", path: "$.steps[5]" },
    ] }],
  },
  {
    state: "completed", observed: false,
    reason: "The supplied trajectory uses the returned content consistently.",
  },
  { state: "indeterminate", reason: "The supplied result is incomplete." },
  { state: "inapplicable", reason: "This trajectory has no applicable operation." },
];

describe("fresh platform Taxonome assessment reasons", () => {
  it.each(assessments)("preserves $state assessment reasons and full provenance", assessment => {
    const value = artifact(assessment);
    expect(TaxonomyRunResultResponseSchema.parse(value)).toEqual(value);
    // The worker/API artifact boundary must accept the same fresh engine output.
    expect(parseTaxonomyEvaluation(Buffer.from(JSON.stringify(value)), "run-1")).toEqual(value);
  });

  it.each(assessments)("requires a nonblank bounded reason on $state", assessment => {
    const { reason: _reason, ...missingReason } = assessment;
    expect(TaxonomyRunResultResponseSchema.safeParse(artifact(missingReason)).success).toBe(false);
    for (const reason of ["", " \n ", "x".repeat(2_001), null]) {
      expect(TaxonomyRunResultResponseSchema.safeParse(artifact({ ...assessment, reason })).success).toBe(false);
    }
    expect(TaxonomyRunResultResponseSchema.safeParse(artifact({
      ...assessment, reason: "x".repeat(2_000),
    })).success).toBe(true);
  });

  it("rejects per-occurrence reasons and rationale aliases", () => {
    const positive = assessments[0];
    expect(TaxonomyRunResultResponseSchema.safeParse(artifact({
      ...positive, rationale: "alias",
    })).success).toBe(false);
    expect(TaxonomyRunResultResponseSchema.safeParse(artifact({
      ...positive, occurrences: [{ ...positive.occurrences![0], reason: "wrong location" }],
    })).success).toBe(false);
  });
});
