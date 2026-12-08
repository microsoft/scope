// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import { createInputIdentity } from "./input-identity.js";
import { inputIdentitySchema } from "./assessment.js";
import type { ReportMember } from "./interactive-report.js";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const componentSchema = z.object({
  member_id: z.string(), source: z.string(),
  state: z.enum(["available", "missing", "invalid"]), reason: z.string().optional(),
  input_identity: inputIdentitySchema.optional(), session_id: z.string().optional(),
  prompt_tokens: count.optional(), completion_tokens: count.optional(), cached_tokens: count.optional(),
  start: z.string().optional(), end: z.string().optional(),
});

/** Audited captured-session totals, not billing or an inferred native attempt counter. */
export const attemptTokenUsageSchema = z.object({
  policy: z.literal("session-local/prompt-includes-cached"),
  state: z.enum(["complete", "partial", "missing", "invalid"]), reason: z.string(),
  expected_trajectories: count, recorded_trajectories: count,
  total_tokens: count.optional(), observed_tokens: count.optional(),
  components: z.array(componentSchema),
}).refine(value => (value.state === "complete") === (value.total_tokens !== undefined), {
  message: "Only complete token coverage may provide an attempt total",
});

/** Safe token counters; absent, fractional and overflowing values are not measurements. */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Reconciles final counters against individual calls before accepting a session total. */
function component(member: ReportMember): z.infer<typeof componentSchema> {
  const base = { member_id: member.id, source: member.input.source };
  if (member.input.kind === "invalid") return { ...base, state: "missing", reason: "ATIF artifact is not evaluable; see member diagnostics." };
  const atif = member.input.atif;
  const identity = { ...base, input_identity: member.input.identity ?? createInputIdentity(atif, member.input.context),
    ...(atif.session_id ? { session_id: atif.session_id } : {}) };
  const invalid = (reason: string): z.infer<typeof componentSchema> => ({ ...identity, state: "invalid", reason });
  if (!atif.session_id || atif.continued_trajectory_ref || atif.subagent_trajectories?.length ||
      atif.steps.some(step => step.is_copied_context)) {
    return invalid("Independent session identity is required; continued, copied or nested sessions need an explicit source adapter.");
  }
  const final = atif.final_metrics;
  if (final?.total_prompt_tokens == null || final.total_completion_tokens == null) {
    return { ...identity, state: "missing", reason: "Recorded final prompt/completion token counters are absent." };
  }
  if (!isCount(final.total_prompt_tokens) || !isCount(final.total_completion_tokens)) return invalid("Final token counters are not safe non-negative integers.");
  const agents = atif.steps.filter(step => step.source === "agent");
  if (!agents.length) return invalid("No agent calls are available to reconcile the final counters.");
  let prompt = 0;
  let completion = 0;
  let cached = 0;
  let start = Infinity;
  let end = -Infinity;
  for (const step of agents) {
    const metrics = step.metrics;
    if (!isCount(metrics?.prompt_tokens) || !isCount(metrics?.completion_tokens) ||
        (metrics?.cached_tokens !== undefined && (!isCount(metrics.cached_tokens) || metrics.cached_tokens > metrics.prompt_tokens))) {
      return invalid(`Agent step ${step.step_id} has incomplete or invalid per-call token counters.`);
    }
    const timestamp = Date.parse(step.timestamp ?? "");
    if (!Number.isFinite(timestamp)) return invalid(`Agent step ${step.step_id} needs a timestamp to rule out overlapping exports.`);
    start = Math.min(start, timestamp);
    end = Math.max(end, timestamp);
    prompt += metrics.prompt_tokens;
    completion += metrics.completion_tokens;
    cached += typeof metrics.cached_tokens === "number" ? metrics.cached_tokens : 0;
  }
  if (!isCount(prompt + completion) || prompt !== final.total_prompt_tokens || completion !== final.total_completion_tokens ||
      (final.total_cached_tokens !== undefined && (!isCount(final.total_cached_tokens) ||
        final.total_cached_tokens > prompt || final.total_cached_tokens !== cached))) {
    return invalid("Final counters do not reconcile to per-call usage, or cached tokens are not a subset of prompt tokens.");
  }
  return { ...identity, state: "available", prompt_tokens: prompt, completion_tokens: completion,
    ...(final.total_cached_tokens !== undefined ? { cached_tokens: final.total_cached_tokens } : {}),
    start: new Date(start).toISOString(), end: new Date(end).toISOString() };
}

/**
 * Sums one attempt's audited, disjoint captured sessions, only after the caller
 * establishes that this source's prompt counter includes cached input tokens.
 * Missing sessions retain a known subtotal but never become a complete median sample.
 */
export function aggregateAttemptTokenUsage(
  members: readonly ReportMember[],
  policy: "session-local/prompt-includes-cached",
): z.infer<typeof attemptTokenUsageSchema> {
  if (!members.length || new Set(members.map(member =>
    JSON.stringify([member.run.id, member.run.profile.id, member.run.scenario.id]))).size !== 1 ||
    new Set(members.map(member => member.id)).size !== members.length) {
    throw new Error("Token aggregation requires unique trajectory members of exactly one attempt/profile/scenario.");
  }
  const components = members.map(component);
  const available = components.filter(item => item.state === "available");
  const observed = available.reduce((sum, item) => sum + item.prompt_tokens! + item.completion_tokens!, 0);
  const common = { policy, expected_trajectories: members.length, recorded_trajectories: available.length,
    ...(isCount(observed) ? { observed_tokens: observed } : {}), components };
  const invalid = (reason: string) => attemptTokenUsageSchema.parse({ ...common, state: "invalid", reason });
  if (components.some(item => item.state === "invalid") || !isCount(observed)) {
    return invalid("An invalid or unsupported session prevents an attempt total; inspect the retained components.");
  }
  if (new Set(available.map(item => item.session_id)).size !== available.length) {
    return invalid("Repeated session IDs may be duplicate or cumulative exports; no token total is inferred.");
  }
  const ordered = [...available].sort((a, b) => Date.parse(a.start!) - Date.parse(b.start!));
  if (ordered.some((item, index) => index > 0 && Date.parse(item.start!) <= Date.parse(ordered[index - 1].end!))) {
    return invalid("Captured session time ranges overlap; disjoint usage must be established before summing.");
  }
  if (available.length !== members.length) return attemptTokenUsageSchema.parse({ ...common,
    state: available.length ? "partial" : "missing",
    reason: `${available.length}/${members.length} trajectory sessions have reconciled token usage. The known subtotal is not a complete attempt total.` });
  return attemptTokenUsageSchema.parse({ ...common, state: "complete", total_tokens: observed,
    reason: `Sum of ${available.length} distinct, non-overlapping captured sessions: prompt + completion. Cached input is already included in prompt; it is not added again.` });
}
