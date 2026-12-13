// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { buildInteractiveReport, type ImportedReportRun, type ReportMember, type ReportProfile } from "./interactive-report.js";
import { prepareTaxonomyReportSources, type TaxonomyReportOptions, type TaxonomyReportMember } from "./report.js";
import { reportMemberOutcomeSchema } from "./readout-v2.js";

/** Complete publication is bounded independently from the summary/download population. */
export const INTERACTIVE_REPORT_LIMITS = Object.freeze({ members: 10_000, jsonBytes: 128 * 1024 * 1024 });

/** Explicit physical Scope members; no inferred baseline, assessment, source or telemetry. */
export interface ScopeInteractiveReportOptions extends TaxonomyReportOptions {
  title: string;
  members: readonly TaxonomyReportMember[];
  baselineProfileId: string;
  profiles?: readonly ReportProfile[];
  importedRuns?: readonly ImportedReportRun[];
  comparisonContexts: Readonly<Record<string, unknown>>;
  provenance: unknown;
}

/** Reuses the exact loader and complete domain builder; never evaluates or shells out. */
export async function generateScopeInteractiveReport(options: ScopeInteractiveReportOptions) {
  if (!options.members.length || options.members.length > INTERACTIVE_REPORT_LIMITS.members) {
    throw new Error("Interactive reports require 1..10000 exact selected members");
  }
  const profiles = options.profiles ?? [...new Map(options.members.map(member => [member.run.profile.id, member.run.profile])).values()];
  if (!profiles.some(profile => profile.id === options.baselineProfileId) ||
      !options.members.some(member => member.run.profile.id === options.baselineProfileId)) {
    throw new Error("The designated exact baseline profile is not present in the selected members");
  }
  const metadataBytes = Buffer.byteLength(JSON.stringify({
    title: options.title, profiles, importedRuns: options.importedRuns,
    comparisonContexts: options.comparisonContexts, provenance: options.provenance,
  }));
  const { taxonomy, values, inputs } = await prepareTaxonomyReportSources(options, true, metadataBytes);
  const outcomes = new Map<string, NonNullable<ReportMember["outcome"]>>();
  const results: unknown[] = [];
  for (const value of values) {
    const outcome = reportMemberOutcomeSchema.safeParse(value);
    if (outcome.success) outcomes.set(outcome.data.run.id, outcome.data);
    else results.push(value);
  }
  const inputsByMember = new Map(inputs.map(input => [JSON.stringify(input.kind === "invalid"
    ? [input.requestId, input.runId] : [input.context?.requestId, input.context?.runId]), input]));
  const members: ReportMember[] = options.members.map(member => {
    const input = inputsByMember.get(JSON.stringify([member.requestId, member.run.id]));
    return {
      // One selected Scope attempt is one merged member; preserve its physical identity.
      id: member.run.id, run: member.run, outcome: outcomes.get(member.run.id),
      input: input ?? {
        kind: "invalid", source: `Scope exact member ${JSON.stringify([member.requestId, member.run.id])}`,
        root: member.run.id, requestId: member.requestId, runId: member.run.id,
        error: member.error ?? (member.reason === "no-atif" ? "No recorded ATIF artifact" : `Exact member ${member.state}; no available ATIF artifact`),
      },
    };
  });
  // Root-level processing failures stay associated with a member, never become element assessments.
  for (const [index, member] of options.members.entries()) {
    if (member.state !== "runtime-failure") continue;
    results.push({
      schema_version: "scope/taxonome-run-error/v1",
      root: members[index].input.kind === "invalid" ? member.run.id : "input",
      request_id: member.requestId, run_id: member.run.id, stage: "evaluation",
      error: member.error ?? "Exact member taxonomy processing failed",
    });
  }
  const report = buildInteractiveReport({
    title: options.title, taxonomy, members, results, profiles,
    baselineProfileId: options.baselineProfileId, importedRuns: options.importedRuns,
    importedResultKind: "scope-attempts", comparisonContexts: options.comparisonContexts,
    provenance: options.provenance,
  });
  const json = JSON.stringify(report);
  if (Buffer.byteLength(json) > INTERACTIVE_REPORT_LIMITS.jsonBytes) throw new Error("Interactive report exceeds 128 MiB; use summary downloads or split the selection");
  return { report, json };
}
