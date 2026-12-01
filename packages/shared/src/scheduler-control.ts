// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Only accept a single bearer credential that can be transported unchanged (RFC 6750). */
export function isSchedulerControlToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._~+/-]+=*$/.test(value);
}

/** Headers for trusted scheduler mutations. Never send an anonymous request on misconfiguration. */
export function schedulerControlHeaders(token = process.env.SCHEDULER_CONTROL_TOKEN) {
  if (!isSchedulerControlToken(token)) {
    throw new Error("A valid SCHEDULER_CONTROL_TOKEN is required");
  }
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}
