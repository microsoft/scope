// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import { findingExplanation, findingVerdict, safeEvidenceUrl } from "./report-evidence.js";

it("preserves the recorded assessment explanation, including its structured text and citations", () => {
  const reason = "Returned content: $.steps[3].observation.results[0]\n\n- The later action at $.steps[5] uses a different value.\n- <script>untrusted text</script>";
  expect(findingExplanation({ state: "completed", observed: true, reason })).toEqual({ recorded: true, text: reason });
  expect(findingExplanation({ state: "completed", observed: false, reason })).toEqual({ recorded: true, text: reason });
  expect(findingExplanation({ state: "indeterminate", reason })).toEqual({ recorded: true, text: reason });
});

it("never manufactures a legacy explanation from aliases, occurrence observations or evidence content", () => {
  const historical = { state: "completed", observed: true, rationale: "Not the shared reason field",
    occurrences: [{ reason: "Not an assessment-level explanation", evidence: [{ content: "Not an explanation" }] }] };
  for (const result of [historical, undefined, { reason: "" }, { reason: { text: "Not a valid shared reason" } }]) {
    expect(findingExplanation(result)).toMatchObject({ recorded: false });
    expect(findingExplanation(result).text).toContain("Explanation not recorded");
  }
  // A successful evaluator execution is not a successful coding attempt or a positive verdict.
  expect(findingVerdict({ status: "succeeded", result: { state: "completed", observed: false } })).toBe("Not observed");
  expect(findingVerdict({ status: "failed" })).toBe("Evaluation failed");
});

it("keeps artifact-supplied executable URLs and credential-bearing links inert", () => {
  for (const url of ["javascript:alert(1)", "data:text/html,<script>", "//example.test/path",
    "https://user:password@example.test/", "https://[broken", undefined]) {
    expect(safeEvidenceUrl(url)).toBeUndefined();
  }
  expect(safeEvidenceUrl("https://github.com/microsoft/scope/issues/42#issuecomment-1"))
    .toBe("https://github.com/microsoft/scope/issues/42#issuecomment-1");
});
