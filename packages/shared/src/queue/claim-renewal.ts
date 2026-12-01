// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Database ownership is independent of Azure queue visibility (including for duplicate deliveries). */
export const PROCESSING_LEASE_MS = 120_000;

/** Renew only the caller's claim. A delayed or failed write must never renew a successor. */
export function startClaimRenewal(label: string, renew: (expiresAt: Date) => Promise<unknown>): () => void {
  let renewing = false;
  const timer = setInterval(async () => {
    if (renewing) return;
    renewing = true;
    try {
      await renew(new Date(Date.now() + PROCESSING_LEASE_MS));
    } catch (err) {
      console.warn(`Lease renewal failed for ${label}`, err);
    } finally {
      renewing = false;
    }
  }, PROCESSING_LEASE_MS / 3);
  return () => clearInterval(timer);
}
