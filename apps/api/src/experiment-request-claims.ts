// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { MongoBulkWriteError, type AnyBulkWriteOperation, type Collection, type Filter, type UpdateFilter } from "mongodb";
import type { RequestDocument } from "shared";

export class ExperimentMembershipError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
    readonly code: string,
    readonly conflicts?: Array<{ requestId: string; experimentId?: string }>,
  ) { super(message); }
}

export const CLAIM_BATCH_SIZE = 100;
export const memberProjection = {
  _id: 1, projectId: 1, "run._id": 1, deletedAt: 1, experimentId: 1,
  profileId: 1, profileVersionId: 1,
  experimentMembershipOperationId: 1, experimentClaimFence: 1,
};

/** Issue bounded conditional writes. Mongo returns a count, not the IDs of predicate misses. */
export async function claimBatch(
  requests: Collection<RequestDocument>,
  owner: { projectId: string; experimentId: string; operationId: string },
  members: readonly { requestId: string; runId: string }[],
  writes: AnyBulkWriteOperation<RequestDocument>[],
): Promise<void> {
  const { projectId, experimentId, operationId } = owner;
  const result = await requests.bulkWrite(writes, { ordered: false }).catch((error: unknown) => {
    if (error instanceof MongoBulkWriteError) {
      const failures = error.result.getWriteErrors().map(({ index }) => members[index]?.requestId);
      if (failures.length) throw new Error(`Request claim writes failed for ${failures.join(", ")}: ${error.message}`, { cause: error });
    }
    throw error;
  });
  if (result.matchedCount === members.length) return;

  const rows = await requests.find({
    projectId, _id: { $in: members.map(m => m.requestId) },
  }, { projection: memberProjection }).toArray();
  const byId = new Map(rows.map(row => [row._id, row]));
  const conflicts = members.flatMap(({ requestId, runId }) => {
    const row = byId.get(requestId);
    const ours = row?.experimentId === experimentId && row.experimentMembershipOperationId === operationId;
    if (ours && !row.deletedAt && row.run?._id === runId) return [];
    return [{ requestId, ...(row?.experimentId && !ours ? { experimentId: row.experimentId } : {}) }];
  });
  if (conflicts.length) throw new ExperimentMembershipError(
    "One or more requests could not be claimed", 409, "request-membership-conflict", conflicts,
  );
}

/** Roll back only provisional correlation fields; the request, its run, and its anti-replay fence survive. */
export const releaseClaim: UpdateFilter<RequestDocument> = { $unset: {
  experimentId: "", experimentMembershipOperationId: "", experimentMembershipRevisionId: "",
  experimentMembershipRevisionNumber: "", experimentExpectedRequestCount: "",
  experimentRequestIndex: "", experimentInitialRunId: "",
} };

/** Drain a sealed creation token. Each successful mark/release removes those IDs from the next page. */
export async function drainCreationClaims(
  requests: Collection<RequestDocument>, filter: Filter<RequestDocument>, update: UpdateFilter<RequestDocument>,
): Promise<void> {
  for (;;) {
    const page = await requests.find(filter, { projection: { _id: 1 } }).limit(CLAIM_BATCH_SIZE).toArray();
    if (!page.length) return;
    await requests.updateMany({ ...filter, _id: { $in: page.map(row => row._id) } }, update);
  }
}
