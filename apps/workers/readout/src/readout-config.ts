// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Pinned Experiment synthesis model used unless explicitly overridden. */
export const DEFAULT_READOUT_MODEL = "gpt-5.4";

/** Resolves the readout model while preserving the explicit environment override. */
export function resolveReadoutModel(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env.READOUT_MODEL || DEFAULT_READOUT_MODEL;
}
