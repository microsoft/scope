// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import { normalizePinnedAgentBehaviorTaxonomy } from "ax-taxonomy";
import { supportsPinnedTaxonomy, type ExperimentBaseline, type HandlerServiceDocument } from "shared";
import { ExperimentMembershipError } from "./experiment-request-claims.js";
import type { RouteContext } from "./route-context.js";

/** Unqualified names and aliases such as "latest" cannot identify an immutable revision. */
export const TaxonomyRefSchema = z.string().max(512).regex(/^[^@\s]+@r[1-9]\d*$/, "Expected an exact taxonomy ref such as ax-taxonomy@r2");

/** Fail before claiming requests or publishing a revision, including when an old worker is still registered. */
export async function resolveExperimentTaxonomy(ctx: RouteContext, projectId: string, ref: string) {
  if (!await ctx.featureFlagCollection.findOne({ key: "taxonome", enabled: true })) {
    throw new ExperimentMembershipError("Taxonome is not enabled", 404, "taxonome-disabled");
  }
  const revision = await ctx.taxonomyRevisionStore.getByRef(projectId, ref);
  if (!revision || revision.projectId !== projectId || revision.ref !== ref) {
    throw new ExperimentMembershipError("Taxonomy revision not found in this project", 400, "unknown-taxonomy-ref");
  }
  const producers = await ctx.db.collection<HandlerServiceDocument>("services").find({
    _id: { $in: ["pp-taxonomy", "pp-atif"] }, type: "post-process-handler",
  }).toArray();
  if (!supportsPinnedTaxonomy(producers)) {
    throw new ExperimentMembershipError("Cannot pin a taxonomy without a registered pp-taxonomy v3+ history-capable producer and pp-atif prerequisite",
      409, "taxonomy-producer-unavailable");
  }
  const refs = revision.elements.flatMap(element => "ref" in element ? [element.ref] : []);
  const elements = await ctx.taxonomyElementRevisionStore.getByRefs(projectId, refs);
  try {
    normalizePinnedAgentBehaviorTaxonomy(revision, elements);
  } catch (error) {
    throw new ExperimentMembershipError(`Taxonomy revision is not executable: ${error instanceof Error ? error.message : String(error)}`.slice(0, 2048),
      400, "invalid-taxonomy");
  }
  return { taxonomyRevisionId: revision._id, ref: revision.ref, contentSha256: revision.contentSha256 };
}

/** Never compare a profile slug alone: two immutable versions of a profile are distinct. */
export function matchesBaseline(candidate: Partial<ExperimentBaseline>, baseline: ExperimentBaseline) {
  return candidate.profileId === baseline.profileId && candidate.profileVersionId === baseline.profileVersionId;
}

/** Resolve the supplied version as an opaque key. A repeated member version is fine; two owners are not. */
export async function resolveMemberBaseline(
  profileVersionId: string,
  members: Iterable<Partial<ExperimentBaseline>> | AsyncIterable<Partial<ExperimentBaseline>>,
): Promise<ExperimentBaseline> {
  let profileId: string | undefined;
  for await (const member of members) {
    if (member.profileVersionId !== profileVersionId) continue;
    if (!member.profileId) {
      throw new ExperimentMembershipError("Baseline version has a member with no recorded profile ID", 400, "baseline-missing-profile");
    }
    if (profileId !== undefined && member.profileId !== profileId) {
      throw new ExperimentMembershipError("Baseline version belongs to multiple member profiles", 400, "baseline-ambiguous");
    }
    profileId = member.profileId;
  }
  if (profileId === undefined) {
    throw new ExperimentMembershipError("Baseline must be an exact profile version represented by a member", 400, "baseline-not-represented");
  }
  return { profileId, profileVersionId };
}
