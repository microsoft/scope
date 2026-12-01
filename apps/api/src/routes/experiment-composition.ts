// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { CreateRequestInputSchema } from "shared";
import { z } from "zod";

/** Limit the expanded vector, not just the number of submitted configurations. */
export const MAX_EXPERIMENT_MEMBERS = 250_000;

export const ExperimentRequestInputSchema = CreateRequestInputSchema.extend({
  workerType: z.string().trim().min(1).optional(),
  profileId: z.string().min(1).optional(),
  profileVariations: z.array(z.string().min(1)).max(24).optional(),
  count: z.number().int().min(1).max(10).default(1),
  skills: z.array(z.string()).optional(),
  codebase: z.string().optional(),
  agentVersion: z.string().optional(),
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

type CompositionEntry = z.infer<typeof ExperimentRequestInputSchema>;

/** Keep occurrences together so resolution runs once per profile, not once per run. */
export function* experimentConfigurations(entries: readonly CompositionEntry[]) {
  for (const { profileVariations, ...entry } of entries) {
    yield entry;
    for (const profileId of profileVariations ?? []) yield { ...entry, profileId };
  }
}
