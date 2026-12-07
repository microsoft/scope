// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import type { RunState } from "../types/types.js";
import { taxonomyHandlerSummary } from "./taxonomy-handler-summary.js";

function run(
  status?: "queued" | "processing" | "done" | "failed",
  resultAvailable = false,
): RunState {
  return {
    _id: "run-1",
    attemptNumber: 1,
    status: "done",
    ...(status
      ? {
          handlerStatus: {
            "pp-taxonomy": {
              status,
              updatedAt: new Date("2026-10-30T00:00:00.000Z"),
              ...(status === "failed" ? { error: "evaluation failed" } : {}),
            },
          },
        }
      : {}),
    ...(resultAvailable
      ? {
          taxonomyEvaluation: {
            url: "https://blob/result.json.gz",
            schemaVersion: "scope/taxonomy-run-result/v1",
            contentSha256: "a".repeat(64),
            sizeBytes: 123,
          },
        }
      : {}),
  };
}

describe("taxonomyHandlerSummary", () => {
  it.each([undefined, "queued", "processing", "failed", "done"] as const)("ignores legacy %s bookkeeping without an expectation or result", status => {
    expect(taxonomyHandlerSummary(run(status))).toBeUndefined();
  });

  it("derives pending only when the exact run is expected to be assessed", () => {
    expect(taxonomyHandlerSummary(run(), true)).toEqual({
      status: "pending",
      resultAvailable: false,
    });
  });

  it.each(["queued", "processing", "failed"] as const)(
    "preserves %s without inferring progress",
    (status) => {
      expect(taxonomyHandlerSummary(run(status), "revision-1")).toMatchObject({
        status,
        resultAvailable: false,
      });
    },
  );

  it("recognizes a legacy artifact, but not a legacy skip-done stamp, as a completion", () => {
    expect(taxonomyHandlerSummary(run("done"), "new-pin")).toEqual({ status: "pending", resultAvailable: false });
    expect(taxonomyHandlerSummary(run("done", true))).toMatchObject({
      status: "done",
      resultAvailable: true,
    });
  });

  it("does not attribute old artifacts or no-input decisions to another selection", () => {
    const stale = run("done", true);
    stale.taxonomyEvaluation!.taxonomyRevisionId = "revision-old";
    expect(taxonomyHandlerSummary(stale, "revision-new")).toEqual({ status: "pending", resultAvailable: false });

    const noInput = { ...run("done"), taxonomyNotEvaluable: { taxonomyRevisionId: "revision-old", reason: "no-atif" as const } };
    expect(taxonomyHandlerSummary(noInput, "revision-new")).toEqual({ status: "pending", resultAvailable: false });
    expect(taxonomyHandlerSummary(noInput, "revision-old")).toEqual({ status: "not-evaluable", resultAvailable: false });
  });

  it("distinguishes an opted-in attempt awaiting its handler from a completed handler with missing output", () => {
    const target = {
      taxonomyRevisionId: "revision-1", experimentId: "experiment-1", experimentExecutionId: "execution-1",
      ref: "catalog@r1", contentSha256: "a".repeat(64),
    };
    expect(taxonomyHandlerSummary({ taxonomyTarget: target })).toEqual({ status: "pending", resultAvailable: false });
    expect(taxonomyHandlerSummary({ ...run("done"), taxonomyTarget: target })).toMatchObject({ status: "done", resultAvailable: false });
  });
});
