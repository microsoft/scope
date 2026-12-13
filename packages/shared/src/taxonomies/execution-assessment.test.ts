// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import { inspectExecutionAssessment, selectExecutionAssessment } from "./execution-assessment.js";
import type { RunState, TaxonomyAssessmentHistoryEntry } from "../types/index.js";

const pin = { taxonomyRevisionId: "rev", ref: "catalog@r1", contentSha256: "a".repeat(64) };
const ref = { taxonomyRevisionId: "rev", schemaVersion: "scope/taxonomy-run-result/v1", contentSha256: "b".repeat(64), sizeBytes: 123, url: "one" };
const entry: TaxonomyAssessmentHistoryEntry = { assessmentId: "one", experimentId: "producer", experimentExecutionId: "first",
  taxonomyRevisionId: "rev", inputSha256: "c".repeat(64), outcome: "completed", result: ref };
const run: RunState = { _id: "r", attemptNumber: 1, status: "done", taxonomyEvaluation: ref,
  taxonomyTarget: { ...pin, experimentId: "producer", experimentExecutionId: "first" },
  taxonomyAssessmentHistory: [entry], handlerStatus: { "pp-taxonomy": { status: "done", updatedAt: new Date() } } };

it("recovers only the producing execution's publication and never redirects a saved selection", () => {
  const second: TaxonomyAssessmentHistoryEntry = { ...entry, assessmentId: "two", experimentExecutionId: "second",
    result: { ...ref, url: "two", contentSha256: "d".repeat(64) } };
  const later = { ...run, taxonomyEvaluation: second.result, taxonomyAssessmentHistory: [entry, second] };
  const selected = selectExecutionAssessment(later, pin, "producer", "first");
  expect(selected).toEqual({ taxonomyRevisionId: "rev", assessmentId: "one" });
  expect(selectExecutionAssessment(later, pin, "producer", "second", selected)).toEqual(selected);
  expect(inspectExecutionAssessment(later, false, pin, "consumer", "third", selected)).toMatchObject({ state: "completed", ref });
  expect(() => inspectExecutionAssessment({ ...later, taxonomyAssessmentHistory: [second] }, true, pin, "consumer", "third", selected))
    .toThrow("not found on exact run");
});

it("does not adopt a different owner's modern active result before the new evaluator has checked compatibility", () => {
  expect(selectExecutionAssessment(run, pin, "consumer", "third")).toBeUndefined();
  expect(inspectExecutionAssessment(run, true, pin, "consumer", "third")).toEqual({ state: "pending" });
  expect(inspectExecutionAssessment(run, true, pin, "consumer", "third", { taxonomyRevisionId: "rev", outcome: "failed", reason: "ATIF failed" }))
    .toEqual({ state: "runtime-failure", error: "ATIF failed" });
});

it("uses the registered ATIF policy before binding an unbound failure, without changing saved selections", () => {
  const failed: RunState = { ...run, taxonomyEvaluation: undefined, taxonomyAssessmentHistory: undefined,
    handlerStatus: { "pp-atif": { status: "failed", version: 1, error: "ATIF failed" } } };
  const upgraded = { version: 2, autoBackfill: true };
  expect(selectExecutionAssessment(failed, pin, "producer", "first", undefined, upgraded)).toBeUndefined();
  expect(inspectExecutionAssessment(failed, true, pin, "producer", "first", undefined, upgraded).state).toBe("pending");
  expect(inspectExecutionAssessment(failed, false, pin, "producer", "first", undefined, upgraded).state).toBe("runtime-failure");

  // A failure is selected only when the authoritative registration establishes finality.
  const selected = selectExecutionAssessment(failed, pin, "producer", "first", undefined, { version: 1, autoBackfill: true });
  expect(selected).toEqual({ taxonomyRevisionId: "rev", outcome: "failed", reason: "ATIF failed" });
  expect(selectExecutionAssessment(failed, pin, "producer", "first", selected, upgraded)).toEqual(selected);
  expect(inspectExecutionAssessment(failed, true, pin, "producer", "first", selected, upgraded).state).toBe("runtime-failure");
});
