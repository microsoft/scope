// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { RouteContext } from "./route-context.js";
import type { RequestDocument } from "shared";

type Collections = Pick<RouteContext, "requestCollection" | "experimentCollection">;
type Member = Pick<RequestDocument, "_id" | "projectId" | "experimentId">;

/** A root read is not authorization: invalidate any deletion snapshot already in progress. */
export async function authorizeMemberMutation(ctx: Pick<Collections, "experimentCollection">, member: Member): Promise<boolean> {
  if (!member.experimentId) return true;
  const result = await ctx.experimentCollection.updateOne({
    _id: member.experimentId, projectId: member.projectId,
    deletedAt: { $exists: false }, lifecycle: { $exists: false },
  }, { $inc: { stateVersion: 1 } });
  return result.matchedCount === 1;
}

/** Reserve the exact member first. A delete that reads the root after authorization
 * either sees the new attempt or revokes the reservation before claiming its root. */
export async function reserveMemberRetry(ctx: Collections, member: Member, runId: string, token: string): Promise<boolean> {
  if (!member.experimentId) return true;
  const identity = { _id: member._id, projectId: member.projectId, experimentId: member.experimentId,
    "run._id": runId, deletedAt: { $exists: false }, "run.reportPublicationIds.0": { $exists: false } };
  if (!(await ctx.requestCollection.updateOne(identity, { $set: { retryReservation: token } })).matchedCount) return false;
  if (await authorizeMemberMutation(ctx, member)) return true;
  await ctx.requestCollection.updateOne({ ...identity, retryReservation: token }, { $unset: { retryReservation: "" } });
  return false;
}
