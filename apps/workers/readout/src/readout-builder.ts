// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { z } from "zod";
import {
  EXPERIMENT_READOUT_SCHEMA_ID,
  EXPERIMENT_READOUT_SCHEMA_VERSION,
  experimentReadoutSchema,
  type ExperimentReadout,
} from "shared";
import type { ExperimentEvidence, ExactRunEvidence } from "./readout-evidence.js";
import { prepareReadoutPrompt } from "./prompt.js";
import { READOUT_LIMITS as L, clipText } from "./readout-limits.js";
import { defaultProfileSummary, type ReadoutNarrative } from "./readout-manifest.js";

export type { ExperimentEvidence, ExactRunEvidence } from "./readout-evidence.js";

/** Only this error type may trigger a model correction. Messages are fixed trusted diagnostics. */
export class ReadoutOutputError extends Error {}

const id = z.string().trim().min(1).max(1024);
const short = z.string().trim().min(1).max(512);
const prose = z.string().trim().min(1).max(4096);
const evidenceReferenceSchema = z.strictObject({
  requestId: id,
  runId: id,
  iteration: z.number().int().min(0).optional(),
  criterionId: id.optional(),
  excerpt: z.string().trim().min(1).max(1024),
});

export const readoutSynthesisSchema = z.strictObject({
  title: short,
  executiveSummary: prose,
  profiles: z.array(z.strictObject({
    profileId: id.optional(),
    requestIds: z.array(id).min(1).max(L.sampledMembers),
    summary: prose,
  })).max(L.sampledMembers),
  runs: z.array(z.strictObject({
    requestId: id,
    runId: id,
    trajectoryHighlights: z.array(short).max(8),
  })).max(L.sampledMembers),
  findings: z.array(z.strictObject({
    id,
    title: short,
    description: prose,
    severity: z.enum(["critical", "high", "medium", "low", "info"]),
    evidence: z.array(evidenceReferenceSchema).min(1).max(8),
  })).max(32),
  actions: z.array(z.strictObject({
    id,
    title: short,
    priority: z.enum(["critical", "high", "medium", "low"]),
    description: prose,
    relatedFindingIds: z.array(id).max(32),
  })).max(32),
});

export type ReadoutSynthesis = z.infer<typeof readoutSynthesisSchema>;

function unique(values: (string | undefined)[], message: string): void {
  if (new Set(values).size !== values.length) throw new ReadoutOutputError(message);
}

/** Match actual string data, not a string spanning JSON keys, syntax or unrelated iterations. */
function containsExcerpt(value: unknown, excerpt: string): boolean {
  if (typeof value === "string") return value.includes(excerpt);
  return value !== null && typeof value === "object" &&
    Object.values(value).some((item: unknown) => containsExcerpt(item, excerpt));
}

function validateCitation(sample: ExactRunEvidence, ref: z.infer<typeof evidenceReferenceSchema>): void {
  const turn = sample.run.turns.find((entry) => entry.iteration === ref.iteration);
  if (ref.iteration !== undefined && !turn) throw new ReadoutOutputError("Finding cited an unknown iteration.");
  if (ref.criterionId) {
    const observed = (turn ? [turn] : sample.run.turns).some((entry) =>
      entry.criteriaResults?.some((result) => result.criterionId === ref.criterionId));
    const declared = !turn && (sample.criteria.some(({ id }) => id === ref.criterionId) ||
      sample.request.scenario.criteria.includes(ref.criterionId) ||
      sample.request.gates?.some((gate) => gate.criteria.includes(ref.criterionId!)));
    if (!observed && !declared) throw new ReadoutOutputError("Finding cited an unknown criterion for that member/iteration.");
  }
  const relevantTurns = turn ? [turn] : sample.run.turns.filter((entry) =>
    !ref.criterionId || entry.criteriaResults?.some((result) => result.criterionId === ref.criterionId));
  const source = !turn && !ref.criterionId ? sample : [
    ...(turn ? [] : sample.criteria.filter((criterion) => criterion.id === ref.criterionId)),
    ...relevantTurns.map((entry) => ({
      ...entry, criteriaResults: entry.criteriaResults?.filter((result) => !ref.criterionId || result.criterionId === ref.criterionId),
    })),
    ...sample.trajectories.filter(({ iteration }) => relevantTurns.some((entry) => entry.iteration === iteration)),
  ];
  if (!containsExcerpt(source, ref.excerpt)) throw new ReadoutOutputError("Copy the excerpt verbatim from the cited evidence.");
}

const narrativeSchema = experimentReadoutSchema.omit({ runs: true, profiles: true }).extend({
  runPreview: experimentReadoutSchema.shape.runs,
  profilePreview: experimentReadoutSchema.shape.profiles,
});

/** Validate bounded model prose against the actual sample. The manifest writer owns the exhaustive arrays. */
export function composeReadoutNarrative(
  evidence: ExperimentEvidence,
  synthesis: ReadoutSynthesis,
  generatedAt = new Date(),
  packet = prepareReadoutPrompt(evidence),
): ReadoutNarrative {
  const samples = new Map(packet.samples.map((entry) => [entry.request._id, entry]));
  unique(synthesis.runs.map((entry) => entry.requestId), "Duplicate run highlights.");
  unique(synthesis.findings.map((entry) => entry.id), "Duplicate finding ID.");
  unique(synthesis.actions.map((entry) => entry.id), "Duplicate action ID.");
  const highlights = new Map<string, string[]>();
  for (const entry of synthesis.runs) {
    const sample = samples.get(entry.requestId);
    if (!sample || sample.run._id !== entry.runId) throw new ReadoutOutputError("Highlights referenced a non-vector run or unsampled member.");
    if (entry.trajectoryHighlights.length && !sample.trajectories.length) throw new ReadoutOutputError("Do not add trajectory highlights without sampled trajectories.");
    highlights.set(entry.requestId, entry.trajectoryHighlights);
  }

  for (const finding of synthesis.findings) {
    for (const reference of finding.evidence) {
      const sample = samples.get(reference.requestId);
      if (!sample || sample.run._id !== reference.runId) throw new ReadoutOutputError("Finding referenced a non-vector run or unsampled member.");
      validateCitation(sample, reference);
    }
  }

  const runs = evidence.manifest.slice(0, L.previewMembers).map((member) => ({
    ...member,
    evidenceSampled: samples.has(member.requestId),
    trajectoryHighlights: highlights.get(member.requestId) ?? [],
  }));
  unique(synthesis.profiles.map((profile) => profile.profileId), "Duplicate profile summary.");
  unique(synthesis.profiles.flatMap((profile) => profile.requestIds), "Duplicate profile request.");
  for (const profile of synthesis.profiles) {
    for (const requestId of profile.requestIds) {
      const sample = samples.get(requestId);
      if (!sample || sample.request.profileId !== profile.profileId) throw new ReadoutOutputError("Profile membership does not match the sampled requests.");
    }
  }
  const synthesisProfiles = new Map(
    synthesis.profiles.map((profile) => [profile.profileId ?? "", profile]),
  );
  const requestIdsByProfile = new Map<string, string[]>();
  for (const member of runs) {
    const key = member.profileId ?? "";
    const group = requestIdsByProfile.get(key);
    if (group) group.push(member.requestId);
    else requestIdsByProfile.set(key, [member.requestId]);
  }
  const profiles = [...requestIdsByProfile].map(([profileId, requestIds]) => ({
    ...(profileId ? { profileId } : {}),
    requestIds,
    rollup: packet.profileTotals.get(profileId),
    summary:
      synthesisProfiles.get(profileId)?.summary ??
      defaultProfileSummary(packet.profileTotals.get(profileId)!.totalRuns),
  }));
  const findingIds = new Set(synthesis.findings.map((finding) => finding.id));
  for (const action of synthesis.actions) {
    unique(action.relatedFindingIds, "Action has duplicate finding references.");
    if (action.relatedFindingIds.some((id) => !findingIds.has(id))) throw new ReadoutOutputError("Action referenced an unknown finding.");
  }

  return narrativeSchema.parse({
    meta: {
      schemaId: EXPERIMENT_READOUT_SCHEMA_ID,
      schemaVersion: EXPERIMENT_READOUT_SCHEMA_VERSION,
      generatedAt: generatedAt.toISOString(),
      experimentId: evidence.experimentId,
      experimentExecutionId: evidence.experimentExecutionId,
    },
    summary: {
      title: synthesis.title,
      executiveSummary: synthesis.executiveSummary,
      ...packet.totals,
      sampling: packet.sampling,
    },
    profilePreview: profiles,
    runPreview: runs,
    findings: synthesis.findings.map((finding) => ({
      ...finding,
      evidence: finding.evidence.map((reference) => ({
        experimentExecutionId: evidence.experimentExecutionId,
        ...reference,
      })),
    })),
    actions: synthesis.actions,
  });
}

/** Limit raw bytes before trimming, parsing, or allocating schema diagnostics. */
export function parseReadoutOutput(text: string): ReadoutSynthesis {
  if (Buffer.byteLength(text) > L.modelOutputBytes) throw new ReadoutOutputError("Response exceeds the model output byte limit.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")) as unknown;
  } catch {
    throw new ReadoutOutputError("Response must be nonempty valid JSON.");
  }
  const synthesis = readoutSynthesisSchema.safeParse(parsed);
  if (!synthesis.success) {
    // Schema paths come only from the fixed object fields and array indices;
    // avoid issue.message/keys, which may contain model-supplied values.
    const diagnostics = synthesis.error.issues.slice(0, 3).map((issue) =>
      `${issue.path.join(".") || "root"}: ${issue.code}`);
    throw new ReadoutOutputError(`Match the required synthesis schema (${diagnostics.join("; ")}).`);
  }
  return synthesis.data;
}

export function renderExperimentReadoutMarkdown(readout: ExperimentReadout | ReadoutNarrative): string {
  const lines = [
    `# ${readout.summary.title}`,
    "",
    readout.summary.executiveSummary,
    "",
    "## Summary",
    "",
    `- Runs: ${readout.summary.totalRuns}`,
    `- Succeeded: ${readout.summary.succeededRuns}`,
    `- Failed: ${readout.summary.failedRuns}`,
    "",
  ];
  const { sampling, counts } = readout.summary;
  if (sampling && counts) {
    lines.push(
      `Evidence coverage: ${sampling.sampledRuns}/${readout.summary.totalRuns} runs, ${sampling.sampledTurns}/${counts.turns} turns, ${sampling.sampledTrajectories}/${counts.recordedTrajectories} recorded trajectories.`,
      ...(sampling.truncated ? [`Details were sampled or truncated (${sampling.oversizedTrajectories} oversized trajectories omitted). Counts and structured run membership are exact.`] : []),
      "",
    );
  }
  lines.push("## Runs", "");
  const displayed = "runPreview" in readout ? readout.runPreview : readout.runs.slice(0, L.previewMembers);
  if (displayed.length < readout.summary.totalRuns) {
    lines.push(`Showing ${displayed.length} of ${readout.summary.totalRuns} runs. The structured artifact contains the complete manifest.`, "");
  }
  for (const run of displayed) {
    lines.push(
      `### ${run.task || run.requestId}`,
      "",
      `- Request: \`${run.requestId}\``,
      `- Run: \`${run.runId}\``,
      `- Status: ${run.status}${run.outcome ? ` / ${run.outcome}` : ""}`,
      `- Profile: ${run.profileId ?? "none"}`,
      "",
    );
    if (run.trajectoryHighlights.length > 0) {
      lines.push(
        "**Trajectory highlights**",
        "",
        ...run.trajectoryHighlights.map((highlight) => `- ${highlight}`),
        "",
      );
    }
  }
  lines.push("## Findings", "");
  if (readout.findings.length === 0) {
    lines.push("No cross-run findings were identified.", "");
  } else {
    for (const finding of readout.findings) {
      lines.push(
        `### ${finding.title}`,
        "",
        `**Severity:** ${finding.severity}`,
        "",
        finding.description,
        "",
        ...finding.evidence.map(
          (evidence) =>
            `- \`${evidence.requestId}/${evidence.runId}\`${evidence.iteration === undefined ? "" : ` iteration ${evidence.iteration}`}: ${evidence.excerpt}`,
        ),
        "",
      );
    }
  }
  lines.push("## Actions", "");
  if (readout.actions.length === 0) {
    lines.push("No follow-up actions were generated.", "");
  } else {
    for (const action of readout.actions) {
      lines.push(
        `- **${action.title}** (${action.priority}): ${action.description}`,
      );
    }
    lines.push("");
  }
  lines.push(
    "---",
    `Schema: \`${readout.meta.schemaId}@${readout.meta.schemaVersion}\``,
    `Experiment execution: \`${readout.meta.experimentExecutionId}\``,
  );
  const markdown = lines.join("\n");
  if (Buffer.byteLength(markdown) <= L.markdownBytes) return markdown;
  const suffix = "\n\nMarkdown truncated. See the structured artifact for the complete readout.";
  return clipText(markdown, L.markdownBytes - Buffer.byteLength(suffix)) + suffix;
}
