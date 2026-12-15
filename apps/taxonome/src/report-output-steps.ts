// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { InteractiveReport } from "taxonomy-engine";
import { outputPairSummaries, type deriveOutputTurns } from "./report-output-turns.js";

type Pair = ReturnType<typeof deriveOutputTurns>["pairs"][number];
type Source = { members: Pick<InteractiveReport["members"][number],
  "id" | "run" | "identity" | "input_state" | "evidence">[] };
type StepReference = {
  member_id: string; iteration: number; session_id: string; input_sha256: string;
  source_path: string; steps: number; sources: { user: number; agent: number; system: number };
};

/**
 * Counts canonical coding-ATIF records over exactly the already audited output prefix.
 * User/system/agent records each count once; nested actions/results are not extra steps.
 */
export function deriveOutputSteps(source: Source, outputPairs: readonly Pair[]) {
  const members = new Map(source.members.map((member, index) => [member.id, { member, index }]));
  if (members.size !== source.members.length) throw new Error("Duplicate output/steps member identity");
  if (new Set(outputPairs.map(pair => pair.run_id)).size !== outputPairs.length) throw new Error("Duplicate output/steps attempt identity");
  if (new Set(outputPairs.map(pair => pair.scenario_id)).size > 1) throw new Error("Output/steps pairs must be scoped to one scenario");
  // Global ownership keeps an ambiguous shared session excluded even after profile filtering.
  const owners = new Map<string, Set<string>>();
  for (const member of source.members) {
    const session = member.identity?.session_id;
    if (!session) continue;
    const runs = owners.get(session) ?? new Set<string>();
    runs.add(member.run.id);
    owners.set(session, runs);
  }
  const pairs = outputPairs.map(pair => {
    const step_refs: StepReference[] = [];
    const base: Pair & { steps: number | undefined; step_refs: StepReference[] } = { ...pair, steps: undefined, step_refs };
    const unavailable = (state: "missing" | "partial" | "invalid", reason: string) => ({ ...base, state, reason });
    if (pair.state !== "available") return base;
    if (pair.component_refs.length !== pair.turn || !Number.isSafeInteger(pair.output_tokens) ||
      pair.output_tokens! < 0 || pair.component_refs.some(ref => !Number.isSafeInteger(ref.completion_tokens) || ref.completion_tokens < 0) ||
      pair.component_refs.reduce((sum, ref) => sum + ref.completion_tokens, 0) !== pair.output_tokens) {
      return unavailable("invalid", "Step/output prefix boundaries or output counters do not match the recorded endpoint.");
    }
    const seen = new Set<string>();
    let total = 0;
    for (const ref of pair.component_refs) {
      const selected = members.get(ref.member_id);
      if (!selected || selected.member.input_state !== "available" || !selected.member.evidence) {
        const any = pair.component_refs.some(component => {
          const member = members.get(component.member_id)?.member;
          return member?.input_state === "available" && member.evidence;
        });
        return unavailable(any ? "partial" : "missing", "Canonical ATIF evidence is missing for an output-prefix session; no partial step total is plotted.");
      }
      const { member, index } = selected;
      const atif = member.evidence!;
      if (member.run.id !== pair.run_id || member.run.profile.id !== pair.original_profile_id ||
        member.run.scenario.id !== pair.scenario_id || !pair.member_ids.includes(member.id) ||
        !Number.isSafeInteger(ref.iteration) || ref.iteration <= 0 || ref.iteration > pair.turn! ||
        ref.member_id !== `${pair.run_id}/iteration/${ref.iteration}` ||
        member.identity?.sha256 !== ref.input_sha256 || member.identity?.session_id !== ref.session_id ||
        atif.session_id !== ref.session_id || seen.has(ref.session_id) || owners.get(ref.session_id)?.size !== 1) {
        return unavailable("invalid", "ATIF ownership/input identity is inconsistent or the same captured session is repeated/shared across attempts.");
      }
      if (atif.continued_trajectory_ref || atif.subagent_trajectories?.length ||
        atif.steps.some(step => step.is_copied_context)) {
        return unavailable("invalid", "Continued, nested or copied-context sessions require explicit accounting before counting canonical step records.");
      }
      if (!atif.steps.length || new Set(atif.steps.map(step => step.step_id)).size !== atif.steps.length ||
        atif.steps.some(step => !Number.isSafeInteger(step.step_id) || step.step_id <= 0 ||
          !["user", "agent", "system"].includes(step.source))) {
        return unavailable("invalid", "Canonical step records must be nonempty with unique positive integer IDs and supported sources.");
      }
      seen.add(ref.session_id);
      const sources = { user: 0, agent: 0, system: 0 };
      for (const step of atif.steps) sources[step.source]++;
      total += atif.steps.length;
      if (!Number.isSafeInteger(total)) return unavailable("invalid", "Canonical step total exceeds safe integer precision.");
      step_refs.push({ member_id: member.id, iteration: ref.iteration, session_id: ref.session_id,
        input_sha256: ref.input_sha256, source_path: `$.members[${index}].evidence.steps`,
        steps: atif.steps.length, sources });
    }
    return { ...base, state: "available" as const, steps: total,
      reason: `${pair.reason} Count of all user/system/agent records in the same ${step_refs.length} canonical coding ATIF sessions; nested tool calls/results are not additional steps.` };
  });
  return { pairs, summaries: outputPairSummaries(pairs) };
}
