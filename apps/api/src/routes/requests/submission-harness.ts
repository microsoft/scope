// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import {
  MULTI_TURN_DEFAULTS, isCriterionCompatibleWithGate, orderGates, validateGateConfigs,
  type GateConfig, type GateId,
} from "shared";
import type { RouteContext } from "../../route-context.js";
import { createCodebaseArchiveUploader, resolveCodebaseSpec } from "../../utils/codebase-helpers.js";
import { SubmissionError } from "./submission-profile.js";
import type { SubmissionInput } from "./submission-config.js";

/** Resolve once per shared intent: bare Git slugs create a revision and must not drift between profiles. */
export async function resolveSubmissionCodebase(ctx: RouteContext, projectId: string, input: SubmissionInput) {
  const spec = (input.codebase ?? input.codebaseRevisionId)?.trim();
  if (!spec) return undefined;
  const result = await resolveCodebaseSpec(spec, {
    projectId, codebaseStore: ctx.codebaseStore, codebaseRevisionStore: ctx.codebaseRevisionStore,
    codebaseResolver: ctx.codebaseResolver, uploadArchive: createCodebaseArchiveUploader(ctx),
  });
  if (!result.revisionId) throw new SubmissionError(400, { error: result.error ?? "Failed to resolve codebase" });
  return result.revisionId;
}

/** Keep user-authored AGENTS.md content in the prompt store; requests retain only its ID and lineage. */
export async function resolveAgentsMdFields(ctx: RouteContext, projectId: string, input: SubmissionInput) {
  const prompt = input.agentsMd?.trim()
    ? await ctx.taskPromptStore.findOrCreate(projectId, input.agentsMd, "agents.md") : undefined;
  return {
    ...(prompt ? { agentsMdPromptId: prompt._id } : {}),
    ...(input.agentsMdParentIds?.length ? { agentsMdParentIds: input.agentsMdParentIds } : {}),
  };
}

/** Validate shared evaluation/workspace references; defer task and instruction writes until all entries pass. */
export async function prepareSubmissionHarness(ctx: RouteContext, projectId: string, input: SubmissionInput) {
  const { scenario, maxIterations, persona, personaInstructions } = input;
  if (!scenario.task) throw new SubmissionError(400, { error: "scenario.task is required and must be a string" });
  if ((maxIterations ?? MULTI_TURN_DEFAULTS.MAX_ITERATIONS) !== 1 && !scenario.criteria.length) {
    throw new SubmissionError(400, { error: "At least one criterion is required in scenario.criteria when maxIterations > 1" });
  }

  const observations = [...new Set(input.observations)];
  const observationError = await validateObservationsForSubmit(ctx, observations, projectId);
  if (observationError) throw new SubmissionError(400, { error: observationError });
  let gates: GateConfig[] | undefined;
  if (input.gates?.length) {
    gates = await resolveGatePromptText(ctx, input.gates, projectId);
    const error = await validateGatesForSubmit(ctx, gates, maxIterations, projectId);
    if (error) throw new SubmissionError(400, { error });
  }
  const codebaseRevisionId = await resolveSubmissionCodebase(ctx, projectId, input);
  return async () => {
    const task = await ctx.taskPromptStore.findOrCreate(projectId, scenario.task);
    const instructions = await resolveAgentsMdFields(ctx, projectId, input);
    return {
      projectId,
      scenario,
      taskPromptId: task._id,
      priority: input.priority ?? 0,
      ...instructions,
      ...(gates ? { gates: orderGates(gates).map(g => g.gate === "select" ? { ...g, promptId: task._id } : g) } : {}),
      ...(observations.length ? { observations } : {}),
      ...(codebaseRevisionId ? { codebaseRevisionId } : {}),
      ...(maxIterations ? { maxIterations } : {}),
      ...(persona ? { persona } : {}),
      ...(personaInstructions ? { personaInstructions } : {}),
    };
  };
}

/**
 * Server-side validation of a request's gate configuration (docs/design/gates.md
 * §4.3). Returns an error string when invalid, or null when valid.
 *
 * Store-backed checks layered on top of the pure `validateGateConfigs` shape
 * check: every criterion must exist and be compatible with its gate, and every
 * gate's prompt must resolve to a prompt whose `type` equals the gate. The
 * downward-closed compatibility invariant (enforced by the criteria editor)
 * guarantees a compatible criterion's ancestors are also compatible, so no
 * extra dependency check is needed here.
 */
export async function validateGatesForSubmit(
  ctx: RouteContext,
  gates: GateConfig[],
  defaultMaxIterations: number | undefined,
  projectId: string,
): Promise<string | null> {
  const shapeErrors = validateGateConfigs(gates, defaultMaxIterations);
  if (shapeErrors.length > 0) return shapeErrors.join(" ");

  // Collect all referenced criterion ids and resolve them in one query, scoped
  // to the run's project so a gate can only reference criteria in its project.
  const allCriterionIds = [...new Set(gates.flatMap((g) => g.criteria ?? []))];
  const criteriaDocs = allCriterionIds.length
    ? await ctx.criteriaCollection.find({ id: { $in: allCriterionIds }, projectId }).toArray()
    : [];
  const criteriaById = new Map(criteriaDocs.map((c) => [c.id, c]));

  for (const gc of gates) {
    for (const cid of gc.criteria ?? []) {
      const doc = criteriaById.get(cid);
      if (!doc) {
        return `Gate '${gc.gate}' references unknown criterion '${cid}'.`;
      }
      if ((doc.kind ?? "gate") !== "gate") {
        return `Criterion '${cid}' is an observation and cannot be used as a gate criterion.`;
      }
      if (!isCriterionCompatibleWithGate(doc.gates as GateId[] | undefined, gc.gate)) {
        return `Criterion '${cid}' is not compatible with the '${gc.gate}' gate.`;
      }
    }

    // Every configured gate must reference a prompt whose type === gate.
    // The Select gate's prompt is the request task (resolved separately and
    // guaranteed to exist), so its prompt is not checked here.
    if (gc.gate === "select") continue;
    if (!gc.promptId) {
      return `Gate '${gc.gate}' is missing a prompt.`;
    }
    const prompt = await ctx.taskPromptCollection.findOne({ _id: gc.promptId, projectId });
    if (!prompt) {
      return `Gate '${gc.gate}' references unknown prompt '${gc.promptId}'.`;
    }
    // Legacy prompts without a type are treated as 'select'.
    const promptType = (prompt as { type?: string }).type ?? "select";
    if (promptType !== gc.gate) {
      return `Gate '${gc.gate}' prompt '${gc.promptId}' has type '${promptType}' (expected '${gc.gate}').`;
    }
  }

  return null;
}

/**
 * Validate the submit payload's observation-criteria ids: each must be an
 * active kind:"observation" criterion. Gate ids are rejected. Empty/absent is
 * valid (no observations evaluated). See issue #1156.
 */
async function validateObservationsForSubmit(
  ctx: RouteContext,
  observations: string[],
  projectId: string,
): Promise<string | null> {
  if (observations.length === 0) return null;
  const ids = [...new Set(observations)];
  const docs = await ctx.criteriaCollection
    .find({ projectId, id: { $in: ids }, deletedAt: { $exists: false } })
    .toArray();
  const byId = new Map(docs.map((c) => [c.id, c]));
  for (const id of ids) {
    const doc = byId.get(id);
    if (!doc) return `Observation references unknown criterion '${id}'.`;
    if ((doc.kind ?? "gate") !== "observation") {
      return `Criterion '${id}' is a gate and cannot be used as an observation.`;
    }
  }
  return null;
}

/**
 * Resolve free-text gate prompts into typed prompt entities before validation (see
 * gates.md §4.3/§4.4). For every non-Select gate that supplies `promptText`, the
 * text is content-addressed via `taskPromptStore.findOrCreate(text, gate)` —
 * idempotent and parallel to how the request task prompt is materialized — and
 * the resulting id is written to `promptId`. `promptText` supersedes any provided
 * `promptId` (an edited prompt wins over a stale picked id) and is stripped from
 * the returned config so it never reaches the persisted/running gate.
 *
 * The Select gate is left untouched here: its prompt is the request task, which
 * is resolved separately and stamped onto the Select gate's `promptId` later.
 */
export async function resolveGatePromptText(
  ctx: RouteContext,
  gates: GateConfig[],
  projectId: string,
): Promise<GateConfig[]> {
  return Promise.all(
    gates.map(async (gc) => {
      const text = gc.promptText?.trim();
      if (gc.gate === "select" || !text) {
        // Drop any stray promptText so it never persists.
        const { promptText: _ignored, ...rest } = gc;
        return rest;
      }
      const prompt = await ctx.taskPromptStore.findOrCreate(projectId, text, gc.gate);
      const { promptText: _ignored, ...rest } = gc;
      return { ...rest, promptId: prompt._id };
    }),
  );
}
