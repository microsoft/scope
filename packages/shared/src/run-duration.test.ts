// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { durationSetFields, runDurationMs } from "./run-duration.js";

const startedAt = "2026-01-01T00:00:00.000Z";
const finishedAt = "2026-01-01T00:01:30.500Z";

describe("runDurationMs", () => {
  it("returns the elapsed milliseconds for Date and string timestamps", () => {
    expect(runDurationMs(startedAt, finishedAt)).toBe(90_500);
    expect(runDurationMs(new Date(startedAt), new Date(finishedAt))).toBe(90_500);
    expect(runDurationMs(new Date(startedAt), finishedAt)).toBe(90_500);
  });

  it.each([undefined, null, "", "not-a-date", new Date("invalid")])(
    "returns undefined when either timestamp is %s",
    (timestamp) => {
      expect(runDurationMs(timestamp, finishedAt)).toBeUndefined();
      expect(runDurationMs(startedAt, timestamp)).toBeUndefined();
    },
  );
});

describe("durationSetFields", () => {
  it("returns the dotted $set field", () => {
    expect(durationSetFields(startedAt, finishedAt)).toEqual({ "run.durationMs": 90_500 });
  });

  // A zero duration is a real value and must not be dropped as falsy.
  it("keeps a zero duration", () => {
    expect(durationSetFields(startedAt, startedAt)).toStrictEqual({ "run.durationMs": 0 });
  });

  // Spreading the result must not write an explicit undefined to the database.
  it("returns an empty fragment when the run has not finished", () => {
    expect(durationSetFields(startedAt, undefined)).toStrictEqual({});
  });
});
