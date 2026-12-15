// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { InteractiveReport } from "taxonomy-engine";

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 });
const exact = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 21 });

/** Compact measurement label; significant digits preserve finite subunit values. */
export function compactMetric(value: number): string {
  if (!Number.isFinite(value)) throw new Error("Report measurements must be finite");
  return compact.format(Object.is(value, -0) ? 0 : value);
}

/** Full-precision, locale-grouped text for hover and accessible measurement details. */
export function exactMetric(value: number): string {
  if (!Number.isFinite(value)) throw new Error("Report measurements must be finite");
  return exact.format(Object.is(value, -0) ? 0 : value);
}

/** Incomplete measurement coverage is not an outcome/pass fraction; empty is not complete. */
export function measurementCoverage(
  summary: Pick<InteractiveReport["run_metrics"]["summaries"][number], "n" | "population" | "missing" | "partial" | "invalid"> &
    { not_reached?: number },
  unit: string,
) {
  if (summary.population > 0 && summary.n === summary.population) return undefined;
  return {
    label: ` (n=${summary.n}/${summary.population})`,
    explanation: `${summary.n} usable ${unit === "tokens" ? "complete token totals" : unit === "iterations" ? "observed completion turn counts" : "duration measurements"} from ${summary.population} distinct coding attempts/runs. ` +
      `${summary.missing} missing; ${summary.partial ?? 0} partial; ${summary.invalid} invalid values excluded. ` +
      (unit === "iterations" ? `${summary.not_reached ?? 0} not reached; no completion turn is assigned to these attempts. ` : "") +
      (summary.population ? "This is measurement coverage, not a success rate." : "No attempts/runs in this cohort; no valid measurement is implied."),
  };
}
