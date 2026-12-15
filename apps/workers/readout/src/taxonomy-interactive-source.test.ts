// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import type { RunState } from "shared";
import { interactiveAttempt } from "./taxonomy-interactive-source.js";

it("preserves exact verdict histories and separates recorded elapsed duration from coding time", () => {
  const run: RunState = {
    _id: "attempt", attemptNumber: 1, status: "done", outcome: "failed",
    startedAt: new Date("2026-01-01T00:00:00Z"), finishedAt: new Date("2026-01-01T00:00:03Z"),
    tokenUsage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 },
    turns: [false, true].map((passed, index) => ({
      iteration: index + 1, gate: "select", passed, judgeFeedback: "", snapshotUrl: "", timestamp: new Date(0),
      criteriaResults: [{ criterionId: "criterion", passed, feedback: `Recorded verdict ${index + 1}`, evaluated: index === 0 }],
    })),
  };
  const projected = interactiveAttempt(run, "profile@1", "scenario");
  expect(projected.gates.select.source_verdicts).toMatchObject([
    { iteration: 1, passed: false }, { iteration: 2, passed: true },
  ]);
  expect(projected.criteria["select/criterion"]).toMatchObject({ result: "skipped", source_verdicts: [
    { evaluated: true }, { evaluated: false },
  ] });
  expect(projected.source_metrics).toMatchObject({ tokens: 10, durationMs: 3000,
    durations: { recordedStartedAt: run.startedAt, recordedFinishedAt: run.finishedAt } });
  expect(projected.source_metrics?.durations).not.toHaveProperty("codingSeconds");
});

it("does not turn absent telemetry or gate verdicts into zero-valued measurements", () => {
  const projected = interactiveAttempt({ _id: "attempt", attemptNumber: 1, status: "done" }, "profile@1", "scenario");
  expect(projected.gates).toEqual({});
  expect(projected.criteria).toEqual({});
  expect(projected.source_metrics).toEqual({});
});
