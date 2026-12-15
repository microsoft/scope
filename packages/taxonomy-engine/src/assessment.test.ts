// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import {
  ASSESSMENT_JSON_SCHEMA,
  assessmentSchema,
  persistedAssessmentSchema,
  type Assessment,
} from "./assessment.js";
import {
  evaluationSchema,
  generatedEvaluationSchema,
  persistedEvaluationSchema,
} from "./engine.js";
import { validateAssessment, validatePersistedAssessment } from "./evidence.js";
import { parseScopeAtif } from "./scope-atif.js";

const positive = {
  state: "completed",
  observed: true,
  reason: "The call occurrence and its owned validation result establish malformed arguments.",
  occurrences: [{
    evidence: [{ role: "call", path: "$.steps[0].tool_calls[0]" }],
  }],
} satisfies Assessment;
const negative = {
  state: "completed",
  observed: false,
  reason: "The supplied trajectory does not establish malformed invocation input.",
} satisfies Assessment;

const atif = parseScopeAtif({
  schema_version: "ATIF-v1.8",
  session_id: "reason-contract",
  agent: { name: "fixture", version: "1.0.0" },
  steps: [{
    step_id: 1, source: "agent", message: "Call.",
    tool_calls: [{ tool_call_id: "call", function_name: "test", arguments: {} }],
  }],
});
const contract = {
  evidence_roles: {
    call: { type: "atif.tool_call" as const, min: 1, max: 1, description: "Call." },
  },
  constraints: [],
};

/** Includes every provenance field to detect lossy historical parsing. */
function envelope(result: unknown) {
  return {
    schema_version: "scope/taxonomy-evaluation/v1",
    taxonomy: { id: "fixture", version: "1.0.0", digest: "a".repeat(64) },
    element: { id: "behavior", label: "Behavior", category_id: "category" },
    implementation: {
      type: "deterministic", handler: "fixture/handler",
      provider: {
        name: "fixture", version: "1.0.0", origin: "local",
        entry: "./fixture.mjs", integrity: "b".repeat(64),
      },
      attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }],
    },
    input: {
      normalization: "scope/taxonome-normalized-atif/v1", sha256: "c".repeat(64),
      trajectory_id: "trajectory", session_id: "session", request_id: "request",
      run_id: "run", archive_root: "root",
    },
    status: "succeeded",
    result,
  };
}

describe("assessment reason contract and historical-read boundary", () => {
  it.each([
    positive, negative,
    { state: "indeterminate", reason: "The recorded evidence is incomplete." },
    { state: "inapplicable", reason: "The element does not apply to this trajectory." },
  ])("requires a bounded assessment-level reason for $state/$observed", assessment => {
    expect(assessmentSchema.parse(assessment)).toEqual(assessment);
    for (const reason of [undefined, "", " \n ", "x".repeat(2_001), null]) {
      expect(assessmentSchema.safeParse({ ...assessment, reason }).success).toBe(false);
    }
    expect(assessmentSchema.safeParse({ ...assessment, reason: "x".repeat(2_000) }).success).toBe(true);
  });

  it.each([positive, negative])("accepts reasonless completed results only for historical reads", assessment => {
    const { reason: _reason, ...legacy } = assessment;
    expect(assessmentSchema.safeParse(legacy).success).toBe(false);
    expect(validateAssessment(legacy, contract, atif).assessment).toBeUndefined();
    expect(persistedAssessmentSchema.parse(legacy)).toEqual(legacy);
    expect(validatePersistedAssessment(legacy, contract, atif).assessment).toEqual(legacy);
    expect(persistedAssessmentSchema.parse(assessment)).toEqual(assessment);
    expect(generatedEvaluationSchema.safeParse(envelope(legacy)).success).toBe(false);
    expect(generatedEvaluationSchema.parse(envelope(assessment))).toEqual(envelope(assessment));
  });

  it("preserves historical envelopes at 97 trajectories × 6 assessments without adding reasons", () => {
    const { reason: _reason, ...legacyPositive } = positive;
    // Alternate positive and negative legacy results while retaining all provenance.
    const results = Array.from({ length: 97 * 6 }, (_, index) =>
      envelope(index % 2 ? legacyPositive : { state: "completed", observed: false }),
    );
    const parsed = results.map(result => persistedEvaluationSchema.parse(result));
    expect(parsed).toHaveLength(582);
    expect(parsed).toEqual(results);
    expect(parsed.every(item => item.status === "succeeded" && !("reason" in item.result))).toBe(true);
    // Existing report imports stay source-compatible, but explicitly mean historical reads.
    expect(evaluationSchema).toBe(persistedEvaluationSchema);
  });

  it("does not bypass old envelope, evidence, or reason requirements for historical reads", () => {
    const { reason: _reason, ...legacy } = positive;
    const wrongPath = {
      ...legacy, occurrences: [{ evidence: [{ role: "call", path: "$.steps[99]" }] }],
    };
    expect(validatePersistedAssessment(wrongPath, contract, atif).diagnostics)
      .toEqual(expect.arrayContaining([expect.objectContaining({ code: "unresolved_reference" })]));
    expect(persistedAssessmentSchema.safeParse({ state: "indeterminate" }).success).toBe(false);
    expect(persistedEvaluationSchema.safeParse({ ...envelope(legacy), provenance: {} }).success).toBe(false);
  });

  it("preserves the historical evaluation-550 content-misuse citations without inventing an explanation", () => {
    const legacy = {
      state: "completed", observed: true,
      occurrences: [{ evidence: [
        { role: "returned_content", path: "$.steps[3].observation.results[0]" },
        { role: "misuse", path: "$.steps[5]" },
      ] }],
    };
    const parsed = persistedEvaluationSchema.parse(envelope(legacy));
    expect(parsed.status === "succeeded" && parsed.result).toEqual(legacy);
    expect(assessmentSchema.safeParse(legacy).success).toBe(false);
  });

  it("rejects aliases and occurrence-level explanations while preserving the original reason text", () => {
    expect(assessmentSchema.parse({ ...positive, reason: "  grounded explanation  " }).reason)
      .toBe("  grounded explanation  ");
    for (const candidate of [
      { ...positive, rationale: "alias" },
      { ...positive, occurrences: [{ ...positive.occurrences[0], reason: "per-occurrence" }] },
    ]) {
      expect(assessmentSchema.safeParse(candidate).success).toBe(false);
      expect(persistedAssessmentSchema.safeParse(candidate).success).toBe(false);
    }
    for (const branch of ASSESSMENT_JSON_SCHEMA.oneOf) {
      expect(branch.required).toContain("reason");
      expect(branch.properties.reason.maxLength).toBe(2_000);
    }
  });
});
