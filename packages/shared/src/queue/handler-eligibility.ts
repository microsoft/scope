// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Filter } from "mongodb";
import type { HandlerServiceDocument, RequestDocument } from "../types/types.js";
import { isSafeHandlerId } from "../handler-document.js";

/** Snapshot of the immediate parents that permitted this delivery (null = legacy done row). */
export type DependencyClaims = Record<string, string | null>;

/** V2 published only a replaceable pointer. Readers must precede the history-capable
 * producer; older workers defer a delivery explicitly requesting this version. */
export function supportsPinnedTaxonomy(handlers: readonly HandlerServiceDocument[]): boolean {
  const producer = handlers.find(service => service._id === "pp-taxonomy");
  const atif = handlers.find(service => service._id === "pp-atif");
  return Boolean(producer?.selector === "taxonomy" && Number.isSafeInteger(producer.version) && producer.version >= 3 &&
    producer.autoBackfill === false && Array.isArray(producer.dependsOn) &&
    producer.dependsOn.length === 1 && producer.dependsOn[0] === "pp-atif" &&
    atif?.selector === "atif" && Number.isSafeInteger(atif.version) && atif.version >= 1 &&
    Array.isArray(atif.dependsOn) && atif.dependsOn.length === 0);
}

export function isDependencyClaims(value: unknown): value is DependencyClaims {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([key, claim]) => isSafeHandlerId(key) && (claim === null || typeof claim === "string"));
}

/** Apply at the write, so a parent rerun during queue send or execution invalidates old output. */
export function dependencyClaimFilter(parents: DependencyClaims | undefined): Filter<RequestDocument> {
  const filter: Filter<RequestDocument> = {};
  for (const [id, claimId] of Object.entries(parents ?? {})) {
    filter[`run.handlerStatus.${id}.status`] = "done";
    filter[`run.handlerStatus.${id}.claimId`] = claimId ?? { $exists: false };
  }
  return filter;
}

/** Scheduler and workers use the same eligibility, except only a worker consumes `queued`. */
export function handlerEligibility(
  handlerId: string,
  handler: Pick<HandlerServiceDocument, "autoBackfill" | "version">,
  mode: "dispatch" | "claim",
): Filter<RequestDocument> {
  const path = `run.handlerStatus.${handlerId}`;
  const excluded = ["processing"];
  if (mode === "dispatch") excluded.push("queued");
  if (!handler.autoBackfill) excluded.push("done");
  return {
    // Taxonome is opt-in. A terminal coding run (or mere request ownership)
    // is not evidence that a published execution selected this exact attempt.
    ...(handlerId === "pp-taxonomy" && {
      "run.taxonomyTarget.taxonomyRevisionId": { $exists: true },
      experimentId: { $exists: true },
    }),
    // A legacy delivery without a target in the payload cannot downgrade a newer claim.
    [`${path}.targetVersion`]: { $not: { $gt: handler.version } },
    $or: [{
      [`${path}.status`]: { $nin: excluded },
      [`${path}.version`]: handler.autoBackfill ? { $not: { $gte: handler.version } } : { $exists: false },
    }, {
      // Migration-era processing rows may already carry the current version.
      // A stamp is not evidence of terminal success while the claim is active.
      [`${path}.status`]: "processing",
      [`${path}.leaseExpiresAt`]: { $not: { $gt: new Date() } },
      [`${path}.version`]: { $not: { $gt: handler.version } },
    }],
  };
}
