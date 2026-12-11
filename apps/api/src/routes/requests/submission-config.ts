// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import {
  CreateRequestInputBaseSchema, ExtensionClient, parseExtensionSpec,
  getRequestModelSelectionIssues,
  validateRequestModelSelection,
  type CodingAgentDocument,
} from "shared";
import { z } from "zod";
import type { RequestDocument, RouteContext } from "../../route-context.js";
import { requestedAgentCapabilities, validateAgentTarget } from "../../utils/agent-helpers.js";
import { findMissingExtensionSlugs } from "../../utils/extension-helpers.js";
import { resolveSkillSpecs } from "../../utils/skill-helpers.js";
import { normalizeResourceBindingSpecs, resolveResourceBindings } from "./submission-resources.js";
import { resolveSubmissionProfile, SubmissionError } from "./submission-profile.js";

/** Submission aliases and agent pin accepted by both public creation surfaces. */
export const SubmissionInputBaseSchema = CreateRequestInputBaseSchema.extend({
  skills: z.array(z.string()).optional(),
  codebase: z.string().optional(),
  agentVersion: z.string().optional(),
});
export const SubmissionInputSchema = SubmissionInputBaseSchema.superRefine(
  validateRequestModelSelection
);
export type SubmissionInput = z.infer<typeof SubmissionInputSchema>;

/**
 * Validate and pin one member's agent configuration before any request is published.
 * @param worker Explicit inline worker; a saved profile can supply it instead.
 * @param requireModel Comparative profiles must each resolve a registered model.
 */
export async function resolveSubmissionConfig(
  ctx: RouteContext,
  projectId: string,
  input: SubmissionInput,
  worker?: string,
  requireModel = false,
) {
  const profile = input.profileId ? await resolveSubmissionProfile(ctx, projectId, input.profileId) : undefined;
  const workerType = profile?.workerType ?? worker;
  if (!workerType) throw new SubmissionError(400, { error: "Worker query parameter is required", example: "/api/v1/requests?worker=worker-1" });

  const requestedSkills = input.skills ?? input.skillRevisions;
  const resourceResult = await resolveResourceBindings(
    ctx, projectId, normalizeResourceBindingSpecs(input.resources), normalizeResourceBindingSpecs(profile?.resources),
  );
  if (resourceResult.errors.length) {
    throw new SubmissionError(400, { error: resourceResult.errors.join("; "), errors: resourceResult.errors });
  }

  // A single saved profile accepts matching explicit settings from older clients.
  if (profile) {
    const conflicts = resourceResult.conflicts;
    if (worker && worker !== profile.workerType) conflicts.push(`worker: sent "${worker}", profile requires "${profile.workerType}"`);
    if (input.model && input.model !== profile.model) conflicts.push(`model: sent "${input.model}", profile requires "${profile.model ?? "automatic routing"}"`);
    if (
      input.modelRouting &&
      JSON.stringify(input.modelRouting) !== JSON.stringify(profile.modelRouting)
    ) {
      conflicts.push(
        `modelRouting: sent ${JSON.stringify(input.modelRouting)}, profile requires ${JSON.stringify(profile.modelRouting)}`,
      );
    }
    for (const [field, supplied, configured] of [
      ["mcpServers", input.mcpServers, profile.mcpServers],
      ["skills", requestedSkills, profile.skillRevisions],
      ["extensions", input.extensions, profile.extensions],
    ] as const) {
      if (supplied && JSON.stringify([...supplied].sort()) !== JSON.stringify([...(configured ?? [])].sort())) {
        conflicts.push(`${field}: sent ${JSON.stringify(supplied)}, profile requires ${JSON.stringify(configured ?? [])}`);
      }
    }
    if (conflicts.length) throw new SubmissionError(400, {
      error: `Profile "${profile.profileId}" controls these fields. Either omit them or match the profile values.`, conflicts,
    });
  }

  const reasoningEffort = profile?.reasoningEffort ?? input.reasoningEffort;
  const model = profile?.model ?? input.model;
  const modelRouting = profile?.modelRouting ?? input.modelRouting;
  assertValidResolvedModelSelection({ model, modelRouting, reasoningEffort });
  const mcpServers = profile ? profile.mcpServers : input.mcpServers;
  const skills = profile ? profile.skillRevisions : requestedSkills;
  const extensions = profile ? profile.extensions : input.extensions;
  const resources = resourceResult.bindings;
  const target = await validateAgentTarget(ctx.agentCollection, {
    workerType,
    requestedVersion: profile?.agentVersion ?? input.agentVersion,
    model,
    modelRouting,
    requireModel,
    requirements: requestedAgentCapabilities({ reasoningEffort, mcpServers, skillRevisions: skills, extensions, resources }),
    strictCapabilities: ctx.strictAgentCapabilities,
  });
  if (!target.ok) {
    const { ok: _ok, status, ...payload } = target;
    throw new SubmissionError(status, payload);
  }
  const diagnostics = await validateSubmissionModel(ctx, workerType, target.agent, target.model, reasoningEffort);

  if (mcpServers?.length) {
    const registered = await ctx.mcpServerCollection.find({
      projectId, $or: [{ slug: { $in: mcpServers } }, { _id: { $in: mcpServers } }], deletedAt: { $exists: false },
    }).toArray();
    const slugs = new Set(registered.map(doc => doc.slug ?? doc._id));
    const missing = mcpServers.filter(slug => !slugs.has(slug));
    if (missing.length) throw new SubmissionError(400, { error: `MCP server(s) not found: ${missing.join(", ")}` });
  }

  const revisions = skills?.length ? await resolveSkillSpecs(skills, ctx, projectId) : undefined;
  if (revisions?.error) throw new SubmissionError(revisions.error.startsWith("Failed to resolve") ? 422 : 400, { error: revisions.error });
  const resolvedExtensions = extensions?.length ? await resolveSubmissionExtensions(ctx, projectId, extensions) : undefined;

  return {
    ...diagnostics,
    fields: {
      workerType,
      agentVersion: target.agentVersion,
      ...(target.model ? { model: target.model } : {}),
      ...(target.modelRouting ? { modelRouting: target.modelRouting } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(mcpServers?.length ? { mcpServers } : {}),
      ...(revisions?.refs ? { skillRevisions: revisions.refs } : {}),
      ...(resources ? { resources } : {}),
      ...(resolvedExtensions ? { extensions: resolvedExtensions } : {}),
      ...(profile ? { profileId: profile.profileId, profileVersionId: profile.ref ?? profile._id } : {}),
    },
  };
}

/** Reject invalid combinations after profile and request values have been merged. */
export function assertValidResolvedModelSelection(selection: {
  model?: string;
  modelRouting?: SubmissionInput["modelRouting"];
  reasoningEffort?: string;
}): void {
  const issues = getRequestModelSelectionIssues(selection);
  if (issues.length === 0) return;

  throw new SubmissionError(400, {
    error: issues[0].message,
    issues,
  });
}

/** Pin unversioned extensions at submission, after checking registration in the project. */
async function resolveSubmissionExtensions(ctx: RouteContext, projectId: string, extensions: string[]) {
  const specs = extensions.map(parseExtensionSpec);
  const missing = await findMissingExtensionSlugs(specs.map(spec => spec.id), ctx.extensionCollection, projectId);
  if (missing.length) throw new SubmissionError(400, { error: `Extension(s) not found: ${missing.join(", ")}` });
  const client = new ExtensionClient("");
  const result: string[] = [];
  for (const { id, version } of specs) {
    const pin = version ?? (await client.getVersions(id, false))[0]?.version;
    if (!pin) throw new SubmissionError(422, { error: `No stable versions found for extension "${id}"` });
    result.push(`${id}@${pin}`);
  }
  return result;
}

/** Build the first attempt only after configuration has resolved; publication belongs to the caller. */
export function newPendingRequest(
  ctx: RouteContext,
  fields: Omit<RequestDocument, "_id" | "createdAt" | "run">,
  now: Date,
): RequestDocument & { run: NonNullable<RequestDocument["run"]> } {
  const requestId = randomUUID();
  const runId = randomUUID();
  return {
    ...fields,
    _id: requestId,
    createdAt: now,
    run: {
      _id: runId,
      attemptNumber: 1,
      status: "pending",
      logsUrl: ctx.blobStorage.getLogsBlobUrl(`${requestId}/runs/${runId}/run.jsonl`),
    },
  };
}

/** Apply scanner disappearance and reasoning-effort checks; retain non-fatal warnings for legacy responses. */
async function validateSubmissionModel(
  ctx: RouteContext, workerType: string, agent: CodingAgentDocument, model?: string, effort?: string,
) {
  const warnings: string[] = [];
  const modelDoc = model ? await ctx.modelCollection.findOne({ _id: `${workerType}:${model}` }) : null;
  if (modelDoc?.disappearedAt) {
    const daysMissing = (Date.now() - new Date(modelDoc.disappearedAt).getTime()) / 86_400_000;
    if (daysMissing >= 1) throw new SubmissionError(400, {
      error: `Model "${model}" is no longer available for agent "${workerType}"`,
      errorCode: "model_unavailable_for_worker", disappearedAt: modelDoc.disappearedAt, lastSeenAt: modelDoc.lastSeenAt,
      supportedModels: agent.supportedModels?.filter(m => m !== model),
    });
    warnings.push(`Model "${model}" was last seen at ${modelDoc.lastSeenAt.toISOString()} and disappeared at ${modelDoc.disappearedAt.toISOString()}. It may not be available at runtime.`);
  }
  const supported = modelDoc?.capabilities?.reasoningEffort;
  if (supported?.length) {
    if (effort && !supported.includes(effort)) throw new SubmissionError(400, {
      error: `Reasoning effort "${effort}" is not supported by model "${model}"`, supportedReasoningEfforts: supported,
    });
    if (!effort && supported.length === 1) warnings.push(`Model "${model}" only supports reasoning effort "${supported[0]}". The agent extension may send an incompatible effort level.`);
    else if (!effort && supported.length < 4) warnings.push(`Model "${model}" supports limited reasoning efforts: ${supported.join(", ")}. The agent extension may send an incompatible effort level.`);
  }
  if (effort && !agent.capabilities?.supportsReasoningEffort) {
    warnings.push(`Worker "${workerType}" does not declare support for reasoning effort. The effort setting "${effort}" may be ignored.`);
  }
  return { warnings, modelCapabilities: modelDoc?.capabilities };
}
