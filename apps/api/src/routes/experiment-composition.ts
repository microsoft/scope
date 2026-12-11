// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import type { ExperimentBaseline } from "shared";
import { resolveMemberBaseline, matchesBaseline } from "../experiment-selections.js";
import type { RequestDocument, RouteContext } from "../route-context.js";
import { SubmissionError } from "./requests/submission-profile.js";
import { newPendingRequest, resolveSubmissionConfig, SubmissionInputSchema } from "./requests/submission-config.js";
import { prepareSubmissionHarness } from "./requests/submission-harness.js";

/** Limit the expanded vector, not just the number of submitted configurations. */
export const MAX_EXPERIMENT_MEMBERS = 250_000;

// Share the validators, not the entire standalone request surface: a new
// run-only field must not automatically become part of Experiment composition.
export const ExperimentRequestInputSchema = SubmissionInputSchema.pick({
  scenario: true, model: true, reasoningEffort: true, maxIterations: true,
  personaInstructions: true, persona: true, mcpServers: true, skills: true,
  skillRevisions: true, codebase: true, codebaseRevisionId: true, resources: true,
  extensions: true, priority: true, agentsMd: true, agentsMdParentIds: true,
  gates: true, agentVersion: true, reportTemplateIds: true,
}).extend({
  workerType: z.string().trim().min(1).optional(),
  profileId: z.string().min(1).optional(),
  profileVariations: z.array(z.string().min(1)).max(24).optional(),
  count: z.number().int().min(1).max(10).default(1),
}).strict().superRefine((entry, ctx) => {
  if (!entry.workerType && !entry.profileId) {
    ctx.addIssue({ code: "custom", message: "Each configuration needs workerType or profileId." });
  }
  if (!entry.profileVariations?.length) return;
  if (!entry.profileId) ctx.addIssue({ code: "custom", message: "Variations require a base profileId." });
  for (const field of ["workerType", "model", "agentVersion", "reasoningEffort", "mcpServers", "skills", "skillRevisions", "extensions", "resources"] as const) {
    if (entry[field] !== undefined) ctx.addIssue({ code: "custom", path: [field], message: `${field} is controlled independently by each variation profile.` });
  }
});

export type CompositionEntry = z.infer<typeof ExperimentRequestInputSchema>;

/** Resolve all configurations before the caller writes any member or publication journal. */
export async function prepareExperimentRequests(
  ctx: RouteContext, projectId: string, experimentId: string, entries: readonly CompositionEntry[], now: Date,
  selection: { deriveBaseline: boolean; baseline?: string } = { deriveBaseline: true },
): Promise<{ requests: RequestDocument[]; baseline?: ExperimentBaseline }> {
  const plans = [];
  let baseline: ExperimentBaseline | undefined;
  for (const entry of entries) {
    const materialize = await prepareSubmissionHarness(ctx, projectId, entry);
    // Keep the base and alternatives independent. Do not copy resolved fields from one to the next.
    const configs = [];
    for (const profileId of [entry.profileId, ...(entry.profileVariations ?? [])]) {
      const { fields } = await resolveSubmissionConfig(
        ctx, projectId, { ...entry, profileId }, entry.workerType, Boolean(entry.profileVariations?.length),
      );
      configs.push(fields);
    }
    if (selection.deriveBaseline && entry.profileId) {
      const base = configs[0];
      if (!base?.profileId || !base.profileVersionId) {
        throw new SubmissionError(400, { error: "Selected base profile has no immutable version." });
      }
      if (baseline && (baseline.profileId !== base.profileId || baseline.profileVersionId !== base.profileVersionId)) {
        throw new SubmissionError(400, { error: "Taxonomy comparison configurations designate distinct resolved base profiles; select one exact base profile." });
      }
      baseline = { profileId: base.profileId, profileVersionId: base.profileVersionId };
    }
    plans.push({ count: entry.count, configs, materialize, reportTemplateIds: entry.reportTemplateIds });
  }
  const explicit = selection.baseline === undefined ? undefined
    : await resolveMemberBaseline(selection.baseline, plans.flatMap(plan => plan.configs));
  if (baseline && explicit && !matchesBaseline(explicit, baseline)) {
    throw new SubmissionError(400, { error: "Explicit baseline conflicts with the designated composition base." });
  }
  // An inline configuration has no designated base; it does not implicitly opt a mixed
  // composition into comparison. An explicit matching member remains selectable.
  baseline = explicit ?? (entries.every(entry => entry.profileId) ? baseline : undefined);

  // Only fully validated configurations get task/AGENTS.md records and exact request/run identities.
  const docs: RequestDocument[] = [];
  const expectedCount = expandedMemberCount(entries);
  for (const { count, configs, materialize, reportTemplateIds } of plans) {
    const shared = await materialize();
    for (const fields of configs) {
      for (let occurrence = 0; occurrence < count; occurrence++) {
        const doc = newPendingRequest(ctx, { ...shared, ...fields }, now);
        docs.push({
          ...doc,
          run: { ...doc.run, ...(reportTemplateIds ? { reportTemplateIds: [...new Set(reportTemplateIds)].sort() } : {}) },
          experimentId,
          experimentExpectedRequestCount: expectedCount,
          experimentRequestIndex: docs.length,
          experimentInitialRunId: doc.run._id,
        });
      }
    }
  }
  return { requests: docs, baseline };
}

/** Sum before expanding so a collection of individually valid entries cannot exceed the vector limit. */
export function expandedMemberCount(entries: readonly CompositionEntry[]): number {
  return entries.reduce((sum, entry) => sum + entry.count * (1 + (entry.profileVariations?.length ?? 0)), 0);
}
