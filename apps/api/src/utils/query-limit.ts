// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/**
 * Parse a `?limit=` query value and clamp it to `[1, max]`.
 *
 * A missing or non-numeric value falls back to `defaultLimit`. Without that
 * fallback `parseInt` yields NaN, `Math.min`/`Math.max` propagate it, and
 * MongoDB treats `limit(NaN)` as no limit at all, so the cap is bypassed.
 */
export function parseQueryLimit(raw: string | undefined, defaultLimit: number, max: number): number {
  const parsed = raw === undefined ? defaultLimit : parseInt(raw, 10);
  const value = Number.isNaN(parsed) ? defaultLimit : parsed;
  return Math.min(Math.max(value, 1), max);
}
