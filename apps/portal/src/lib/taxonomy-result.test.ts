// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { parseTaxonomyRunResult } from "./taxonomy-result";

const result = {
  run: {
    id: "run-1",
    scenario: { id: "scenario-1", label: "Scenario" },
    profile: { id: "profile-1", label: "Profile" },
  },
  results: [
    {
      schema_version: "scope/taxonomy-evaluation/v1",
      status: "succeeded",
      taxonomy: {
        id: "ax-taxonomy",
        version: "1.0.0",
        digest: "a".repeat(64),
      },
      element: { id: "element-1", label: "Element" },
      implementation: {
        type: "deterministic",
        handler: "element-1",
        attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }],
      },
      input: {
        normalization: "scope/taxonome-normalized-atif/v1",
        sha256: "b".repeat(64),
      },
      result: { state: "completed", observed: false },
    },
  ],
};

describe("parseTaxonomyRunResult", () => {
  it("parses the typed result envelope", () => {
    expect(parseTaxonomyRunResult(result)).toMatchObject({
      run: { id: "run-1" },
      results: [{ status: "succeeded", element: { id: "element-1" } }],
    });
  });

  it.each([true, false])("preserves the evaluator reason for completed observed=%s", observed => {
    const assessment = {
      state: "completed", observed,
      reason: observed
        ? "The call occurrence records a timeout that interrupted progress."
        : "The supplied call completes without establishing a timeout.",
      ...(observed ? { occurrences: [{ evidence: [
        { role: "call", path: "$.steps[1].tool_calls[0]" },
      ] }] } : {}),
    };
    const input = {
      ...result,
      results: [{ ...result.results[0], result: assessment }],
    };
    expect(parseTaxonomyRunResult(input).results[0].result).toEqual(assessment);
    expect(input.results[0].result).toEqual(assessment);
  });

  it.each([true, false])("keeps historical completed observed=%s reason absence explicit", observed => {
    const assessment = {
      state: "completed", observed,
      ...(observed ? { occurrences: [{ evidence: [
        { role: "call", path: "$.steps[1].tool_calls[0]" },
      ] }] } : {}),
    };
    const parsed = parseTaxonomyRunResult({
      ...result, results: [{ ...result.results[0], result: assessment }],
    }).results[0].result;
    expect(parsed).toEqual(assessment);
    expect(parsed).not.toHaveProperty("reason");
  });

  it.each(["", "x".repeat(2_001), null, 42])("rejects malformed completed reasons %#", reason => {
    expect(() => parseTaxonomyRunResult({
      ...result,
      results: [{ ...result.results[0], result: { state: "completed", observed: false, reason } }],
    })).toThrow(/reason/);
  });

  it.each([
    null,
    { ...result, results: null },
    {
      ...result,
      results: [{ ...result.results[0], status: "unexpected" }],
    },
    {
      ...result,
      results: [{ ...result.results[0], element: {} }],
    },
  ])("rejects malformed result data %#", (value) => {
    expect(() => parseTaxonomyRunResult(value)).toThrow();
  });
});
