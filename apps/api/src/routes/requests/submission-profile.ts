// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { parseProfileSpec, type ProfileVersionDocument } from "shared";
import type { RouteContext } from "../../route-context.js";

/** Expected submit-time rejection; preserve the API's status and structured diagnostics. */
export class SubmissionError extends Error {
  constructor(
    readonly status: number,
    readonly payload: { error: string } & Record<string, unknown>,
  ) {
    super(payload.error);
  }
}

/** Resolve a profile pin or its current version without leaving the submitting project. */
export async function resolveSubmissionProfile(
  ctx: RouteContext,
  projectId: string,
  spec: string,
): Promise<ProfileVersionDocument> {
  let parsed: ReturnType<typeof parseProfileSpec>;
  try {
    parsed = parseProfileSpec(spec);
  } catch (error) {
    throw new SubmissionError(400, { error: (error as Error).message });
  }
  const profile = await ctx.profileCollection.findOne({
    _id: parsed.profileId, projectId, deletedAt: { $exists: false },
  });
  if (!profile) throw new SubmissionError(404, { error: `Profile not found: ${parsed.profileId}` });

  const requestedVersion = parsed.version ?? profile.latestVersion;
  const version = await ctx.profileVersionCollection.findOne({ projectId, profileId: profile._id, version: requestedVersion });
  if (!version) throw new SubmissionError(404, { error: `Profile version not found for profile: ${profile._id}`, requestedVersion });
  return version;
}
