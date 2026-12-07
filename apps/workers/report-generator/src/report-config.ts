// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Pinned run-report model used unless explicitly overridden. */
export const DEFAULT_REPORT_MODEL = "gpt-5.4-mini";

/** Resolves the report model while preserving the explicit environment override. */
export function resolveReportModel(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env.REPORT_MODEL || DEFAULT_REPORT_MODEL;
}
