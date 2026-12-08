// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import { compactMetric, exactMetric, measurementCoverage } from "./report-format.js";

it("formats metric magnitudes consistently without rounding small finite values to zero", () => {
  const examples = [[684.7055, "685"], [927000, "927K"], [1067018, "1.07M"], [999999, "1M"],
    [999.999, "1K"], [999999999, "1B"], [-1067018, "-1.07M"], [0, "0"], [-0, "0"],
    [1.2, "1.2"], [0.0012345, "0.00123"], [1.2345e-7, "0.000000123"]] as const;
  for (const [value, expected] of examples) expect(compactMetric(value)).toBe(expected);
  expect(exactMetric(1067018)).toBe("1,067,018");
  expect(exactMetric(400.48249999999996)).toBe("400.48249999999996");
  expect(Number(exactMetric(1.2345e-20))).toBe(1.2345e-20);
  for (const invalid of [NaN, Infinity, -Infinity]) {
    expect(() => compactMetric(invalid)).toThrow("finite");
    expect(() => exactMetric(invalid)).toThrow("finite");
  }
});

it("shows only incomplete/empty coverage, distinguishing partial and absent measurements from success", () => {
  const complete = { n: 9, population: 9, missing: 0, partial: 0, invalid: 0 };
  expect(measurementCoverage(complete, "tokens")).toBeUndefined();
  const partial = measurementCoverage({ ...complete, n: 8, partial: 1 }, "tokens")!;
  expect(partial.label).toBe(" (n=8/9)");
  expect(partial.explanation).toContain("8 usable complete token totals from 9 distinct coding attempts/runs");
  expect(partial.explanation).toContain("1 partial");
  expect(partial.explanation).toContain("not a success rate");
  expect(measurementCoverage({ n: 0, population: 2, missing: 1, invalid: 1 }, "seconds")!.explanation)
    .toContain("1 missing; 0 partial; 1 invalid");
  expect(measurementCoverage({ ...complete, n: 0, population: 0 }, "tokens")!.explanation)
    .toContain("no valid measurement is implied");
  const turns = measurementCoverage({ n: 8, population: 10, missing: 1, invalid: 0, not_reached: 1 }, "iterations")!;
  expect(turns.label).toBe(" (n=8/10)");
  expect(turns.explanation).toContain("8 usable observed completion turn counts");
  expect(turns.explanation).toContain("1 not reached; no completion turn is assigned");
  expect(turns.explanation).not.toContain("duration measurements");
});
