// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { InteractiveReport } from "../interactive-report.js";
import { canonicalReportValue, profileExecutionContext, reportProfilePresentation } from "./report-comparison.js";

type Member = Pick<InteractiveReport["members"][number], "id" | "run"> & {
  input_state?: string;
  evidence?: unknown;
};
type BalanceSource = Pick<InteractiveReport, "profiles" | "baseline_profile_id" | "comparison_contexts" | "scenarios"> & {
  members: readonly Member[];
  imported_results: { runs: ReadonlyArray<{ id: string; profileId: string; scenarioId: string; status: string }> };
};
type Observation = { values: Record<string, string>; source_paths: string[] };

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Retain only explicit identity fields, never tool inventories, prompts or inferred aliases. */
function identity(value: unknown, fields: readonly string[]): Record<string, string> {
  const source = object(value);
  return Object.fromEntries(fields.flatMap(field => typeof source?.[field] === "string" && source[field] !== ""
    ? [[field, source[field]]] : []));
}

/** Equal observations count once in a context identity, with every original citation retained. */
function retain(observations: Map<string, Observation>, values: Record<string, string>, path: string) {
  if (!Object.keys(values).length) return;
  const key = canonicalReportValue(values);
  const observation = observations.get(key) ?? { values, source_paths: [] };
  if (!observation.source_paths.includes(path)) observation.source_paths.push(path);
  observations.set(key, observation);
}

/**
 * Counts original attempts within one scenario, independently of outcomes and assessment coverage.
 * Selected member IDs come from report filters; revisions affect product columns, never context rows.
 */
export function deriveContextBalance(
  source: BalanceSource, scenarioId: string, aggregateVersions: boolean, selectedMemberIds?: readonly string[],
) {
  const scenario = source.scenarios.find(item => item.id === scenarioId);
  if (!scenario) throw new Error(`Unknown balance scenario ${scenarioId}`);
  const selection = selectedMemberIds && new Set(selectedMemberIds);
  const imported = new Map(source.imported_results.runs.map(run => [run.id, run]));
  if (imported.size !== source.imported_results.runs.length) throw new Error("Duplicate original balance attempt identity");
  const attempts = new Map<string, {
    id: string; profile_id: string; scenario_id: string; status: string; member_ids: string[];
    missing_trajectory_ids: string[]; context: ReturnType<typeof profileExecutionContext>;
    native_agents: Map<string, Observation>; step_observations: Map<string, Observation>;
  }>();
  for (const [index, member] of source.members.entries()) {
    if (member.run.scenario.id !== scenarioId || (selection && !selection.has(member.id))) continue;
    const run = imported.get(member.run.id);
    if (run && (run.profileId !== member.run.profile.id || run.scenarioId !== scenarioId)) {
      throw new Error(`Conflicting balance ownership for attempt ${member.run.id}`);
    }
    const attempt = attempts.get(member.run.id) ?? {
      id: member.run.id, profile_id: member.run.profile.id, scenario_id: scenarioId,
      status: run?.status ?? "Not recorded", member_ids: [], missing_trajectory_ids: [],
      context: profileExecutionContext(source, member.run.profile.id),
      native_agents: new Map<string, Observation>(), step_observations: new Map<string, Observation>(),
    };
    if (attempt.profile_id !== member.run.profile.id) throw new Error(`Conflicting balance profile for attempt ${attempt.id}`);
    if (attempt.member_ids.includes(member.id)) continue;
    attempt.member_ids.push(member.id);
    const evidence = object(member.evidence);
    if (!evidence) attempt.missing_trajectory_ids.push(member.id);
    const path = `$.members[${index}].evidence`;
    retain(attempt.native_agents, identity(evidence?.agent,
      ["name", "version", "model_name", "model_version", "reasoning_effort"]), `${path}.agent`);
    // Per-step observations are execution evidence, not inferred configured primary/subagent settings.
    if (Array.isArray(evidence?.steps)) for (const [stepIndex, step] of evidence.steps.entries()) {
      retain(attempt.step_observations, identity(step, ["model_name", "reasoning_effort"]),
        `${path}.steps[${stepIndex}]`);
    }
    attempts.set(attempt.id, attempt);
  }

  // Baseline membership is provenance, not a product dimension. Reuse the exact surface classifier.
  const profiles = [...source.profiles].sort((a, b) =>
    Number(b.id === source.baseline_profile_id) - Number(a.id === source.baseline_profile_id));
  const projection = reportProfilePresentation({ profiles, baseline_profile_id: "" }, aggregateVersions);
  const columns = projection.groups.filter(group => [...attempts.values()].some(attempt => group.profileIds.includes(attempt.profile_id)))
    .map((group, index) => ({ id: `P${index + 1}`, label: group.label, configuration: group.configuration,
      profile_ids: group.profileIds.filter(id => [...attempts.values()].some(attempt => attempt.profile_id === id)),
      contains_baseline: group.profileIds.includes(source.baseline_profile_id) }));
  const records = [...attempts.values()].map(attempt => ({
    ...attempt, native_agents: [...attempt.native_agents.values()].sort((a, b) =>
      canonicalReportValue(a.values).localeCompare(canonicalReportValue(b.values))),
    step_observations: [...attempt.step_observations.values()],
  }));
  const rows = new Map<string, {
    id: string; profile_context: unknown; native_agents: Record<string, string>[]; attempt_ids: string[];
  }>();
  for (const attempt of records) {
    const profileContext = attempt.context.value ?? { recorded_context: "Not recorded" };
    const nativeAgents = attempt.native_agents.map(observation => observation.values);
    const key = canonicalReportValue([scenarioId, profileContext, nativeAgents]);
    const row = rows.get(key) ?? { id: `C${rows.size + 1}`, profile_context: profileContext,
      native_agents: nativeAgents, attempt_ids: [] };
    row.attempt_ids.push(attempt.id);
    rows.set(key, row);
  }
  const matrix = [...rows.values()].map(row => ({ ...row, cells: columns.map(column => ({
    column_id: column.id,
    attempt_ids: row.attempt_ids.filter(id => column.profile_ids.includes(attempts.get(id)!.profile_id)),
  })).map(cell => ({ ...cell, count: cell.attempt_ids.length })) }));
  const count = matrix.flatMap(row => row.cells).reduce((sum, cell) => sum + cell.count, 0);
  if (count !== records.length) throw new Error("Context balance attempt counts do not reconcile");
  return { scenario, columns, rows: matrix, attempts: records, total: count,
    maximum: Math.max(0, ...matrix.flatMap(row => row.cells.map(cell => cell.count))) };
}
