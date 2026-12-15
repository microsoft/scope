// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import { experimentSelections, readExactProfileVersions, withRetry, type ExperimentBaseline, type ExperimentStore } from "shared";
import { apiRoute } from "../openapi/api-route.js";
import type { RouteContext } from "../route-context.js";
import { getQueryProjectId, ProjectIdQuerySchema } from "../utils/project-scope.js";
import { MAX_EXPERIMENT_MEMBERS } from "./experiment-composition.js";

const filters = ProjectIdQuerySchema.extend({
  projectId: z.string().trim().min(1),
  search: z.string().trim().max(256).optional(),
  createdFrom: z.iso.date().optional().describe("Inclusive revision creation day (UTC)"),
  createdTo: z.iso.date().optional().describe("Inclusive revision creation day (UTC)"),
  offset: z.coerce.number().int().min(0).max(MAX_EXPERIMENT_MEMBERS).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
const validRange = ({ createdFrom, createdTo }: z.infer<typeof filters>) => !createdFrom || !createdTo || createdFrom <= createdTo;
const rangeError = { path: ["createdTo"], message: "The end date must be on or after the start date." };
const rowSchema = z.object({
  profileId: z.string(),
  profileVersionId: z.string(),
  name: z.string().optional(),
  nameSource: z.enum(["revision", "profile"]).optional().describe("Whether the label was recorded or comes from the current profile identity"),
  version: z.number().int().positive().optional(),
  createdAt: z.coerce.date().optional().describe("Revision creation time, never profile creation time"),
});
const pageSchema = z.object({
  data: z.array(rowSchema),
  total: z.number().int().nonnegative(),
  baseline: rowSchema.optional().describe("Existing represented baseline, independent of filters or pagination"),
});
type Row = z.infer<typeof rowSchema>;
type MemberPage = readonly { requestId: string }[];
const batchSize = 512;

/** Split both inline vectors and pre-create request selections into bounded projection reads. */
function* batches<T>(items: readonly T[]) {
  for (let i = 0; i < items.length; i += batchSize) yield items.slice(i, i + batchSize);
}

/** Consume the complete published vector before deciding which opaque keys are unambiguous. */
async function representedPage(
  ctx: RouteContext, query: z.infer<typeof filters>, pages: Iterable<MemberPage> | AsyncIterable<MemberPage>,
  options: { standalone?: boolean; baseline?: ExperimentBaseline },
) {
  const { projectId, search, createdFrom, createdTo, offset, limit } = query;
  const owners = new Map<string, string | null>();
  for await (const page of pages) {
    const docs = await withRetry(() => ctx.requestCollection.find<Partial<ExperimentBaseline>>({
      projectId, _id: { $in: page.map(member => member.requestId) }, deletedAt: { $exists: false },
      ...(options.standalone && { experimentId: { $exists: false }, "run._id": { $gt: "" } }),
    }, { projection: { _id: 0, profileId: 1, profileVersionId: 1 } }).toArray());
    // Never preview a partial selection as though the whole batch were still eligible.
    if (options.standalone && (docs.length !== page.length || docs.some(doc => !doc.profileId || !doc.profileVersionId))) return null;
    for (const { profileId, profileVersionId } of docs) {
      if (!profileVersionId) continue;
      if (!owners.has(profileVersionId)) owners.set(profileVersionId, profileId || null);
      else if (owners.get(profileVersionId) !== profileId) owners.set(profileVersionId, null);
    }
  }

  // Keep even unresolved legacy keys selectable, but never invent their name, date or revision.
  const rows = new Map<string, Row>();
  for (const [profileVersionId, profileId] of owners) {
    if (profileId) rows.set(profileVersionId, { profileId, profileVersionId });
  }
  for (const batch of batches([...rows.values()])) {
    for (const version of await readExactProfileVersions(ctx.db, projectId, batch)) {
      if (owners.get(version.profileVersionId) === version.profileId) rows.set(version.profileVersionId, version);
    }
  }

  const needle = search?.toLowerCase();
  const matches = [...rows.values()].filter(row => {
    if (needle && !row.name?.toLowerCase().includes(needle)) return false;
    const day = row.createdAt?.toISOString().slice(0, 10);
    return (!createdFrom || (day !== undefined && day >= createdFrom)) && (!createdTo || (day !== undefined && day <= createdTo));
  });
  matches.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "")
    || (a.version ?? 0) - (b.version ?? 0) || (a.profileVersionId < b.profileVersionId ? -1 : a.profileVersionId > b.profileVersionId ? 1 : 0));
  const baseline = options.baseline && rows.get(options.baseline.profileVersionId);
  return { data: matches.slice(offset, offset + limit), total: matches.length,
    ...(baseline && baseline.profileId === options.baseline?.profileId && { baseline }) };
}

/** Register read-only picker queries; neither pre-create previews nor filter changes mutate membership. */
export function registerRepresentedProfileRoutes(ctx: RouteContext, store: () => ExperimentStore, visibility: object) {
  apiRoute(ctx.app, ctx.registry, {
    method: "get", path: "/api/v1/experiments/:id/represented-profile-revisions", tags: ["Experiments"],
    summary: "Find distinct, selectable profile revisions represented in an Experiment",
    params: z.object({ id: z.string().min(1) }),
    query: filters.extend({ expectedExperimentRevisionId: z.string().min(1) }).refine(validRange, rangeError),
    response: pageSchema, errorResponses: { 404: { description: "Experiment not found" }, 409: { description: "Experiment revision changed" } },
    handler: async (req, res) => {
      const projectId = getQueryProjectId(req);
      const experimentId = req.params.id;
      const root = await withRetry(() => ctx.experimentCollection.findOne({ projectId, _id: experimentId, finalizedAt: { $exists: true }, ...visibility },
        { projection: { "revision.experimentRevisionId": 1, "revision.baseline": 1, "revision.taxonomy.baseline": 1,
          "execution.experimentExecutionId": 1, "execution.requests.storage": 1, "execution.requests.entries.requestId": 1,
          "execution.requests.entryCount": 1 } }));
      if (!root) { res.status(404).json({ error: "Experiment not found" }); return; }
      if (root.revision.experimentRevisionId !== req.query.expectedExperimentRevisionId) {
        res.status(409).json({ error: "Experiment revision changed; reopen the baseline picker." }); return;
      }
      const { requests, experimentExecutionId } = root.execution;
      if (requests.storage === "inline" && requests.entries.length !== requests.entryCount) throw new Error("Incomplete inline membership");
      const pages = requests.storage === "inline" ? batches(requests.entries)
        : store().iterateExecutionRequestPages({ projectId, experimentId, experimentExecutionId }, batchSize);
      res.json(await representedPage(ctx, req.query, pages, { baseline: experimentSelections(root.revision).baseline }));
    },
  });
  apiRoute(ctx.app, ctx.registry, {
    method: "post", path: "/api/v1/experiments/represented-profile-revisions/preview", tags: ["Experiments"],
    summary: "Preview baseline choices for selected existing standalone requests before creating an Experiment",
    query: filters.refine(validRange, rangeError),
    body: z.object({ requestIds: z.array(z.string().min(1)).min(1).max(MAX_EXPERIMENT_MEMBERS)
      .refine(ids => new Set(ids).size === ids.length, "Duplicate request IDs") }).strict(),
    response: pageSchema, successStatus: 200, errorResponses: { 400: { description: "Ineligible request selection" } },
    handler: async (req, res) => {
      const page = await representedPage(ctx, req.query, batches(req.body.requestIds.map(requestId => ({ requestId }))), { standalone: true });
      if (!page) { res.status(400).json({ error: "Select available standalone runs with exact profile versions in this project." }); return; }
      res.json(page);
    },
  });
}
