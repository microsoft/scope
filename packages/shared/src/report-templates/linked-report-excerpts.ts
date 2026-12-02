// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Collection } from "mongodb";
import type { ReportDocument } from "../types/types.js";
import { withRetry } from "../utils/retry.js";

/** Callers slice the model sample before mapping it to exact identities. */
export const MAX_LINKED_REPORT_PAIRS = 8;
const MAX_TEMPLATES = 16;
const REQUEST_WINDOW = 32;
const MAX_REPORTS = 16;
const CONTENT_CODE_POINTS = 1024;
const MAX_ID_LENGTH = 200;
const MAX_EVIDENCE_BYTES = 16 * 1024;

interface ExactPair {
  requestId: string;
  runId: string;
}

interface LinkedReportRef extends ExactPair {
  runTemplateId: string;
  reportId: string;
}

export interface LinkedRunReportEvidence {
  linkedRunReports: (LinkedReportRef & { content: string; contentTruncated?: true })[];
  /** Absent for complete, untruncated evidence. Never estimate an unread report count. */
  linkedRunReportCoverage?: {
    unsampledRuns: number;
    omittedTemplates: number;
    overfullRequestWindows: number;
    omittedKnownReports: number;
    truncatedReports: number;
  };
}

/** JSON that round-trips untrusted text without emitting literal markup. Use
 * the same serialization for the byte budget and the actual prompt envelope. */
export function stringifyExperimentEvidence(value: object): string {
  return JSON.stringify(value).replaceAll("&", "\\u0026").replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
}

/** Bound the index scan, not just its matching output. A request can have
 * many attempts/versions. Only exact, same-project, completed matches may
 * leave the DB; nonmatches contribute a null sentinel to the window size. */
async function readRequestWindow(
  reports: Collection<ReportDocument>, projectId: string, pair: ExactPair, templateIds: string[],
) {
  return withRetry(() => reports.aggregate<{
    match: Pick<LinkedReportRef, "reportId" | "runTemplateId"> | null;
  }>([
    { $match: { requestId: pair.requestId } },
    { $limit: REQUEST_WINDOW + 1 },
    { $project: { _id: 0, match: { $cond: [
      { $and: [
        { $eq: ["$projectId", { $literal: projectId }] }, { $eq: ["$runId", { $literal: pair.runId }] },
        { $eq: ["$status", "completed"] }, { $in: ["$templateId", { $literal: templateIds }] },
        { $ne: [{ $ifNull: ["$content", ""] }, ""] },
      ] },
      { reportId: { $substrCP: ["$_id", 0, MAX_ID_LENGTH + 1] }, runTemplateId: "$templateId" },
      null,
    ] } } },
  ], { hint: { requestId: 1 } }).toArray());
}

/** Recheck the complete tuple on bounded primary-key reads; project a prefix
 * in Mongo instead of transferring each potentially multi-megabyte body. */
async function readContentPrefixes(reports: Collection<ReportDocument>, projectId: string, selected: LinkedReportRef[]) {
  if (!selected.length) return new Map<string, string>();
  const rows = await withRetry(() => reports.aggregate<{ _id: string; content: string }>([
    { $match: { projectId, status: "completed", _id: { $in: selected.map(ref => ref.reportId) },
      $or: selected.map(ref => ({ _id: ref.reportId, requestId: ref.requestId, runId: ref.runId, templateId: ref.runTemplateId })) } },
    { $project: { content: { $substrCP: [{ $ifNull: ["$content", ""] }, 0, CONTENT_CODE_POINTS + 1] } } },
  ], { hint: { _id: 1 } }).toArray());
  return new Map(rows.map(row => [row._id, row.content]));
}

const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** Read excerpts for a bounded, ordered set of exact sampled pairs, never an
 * execution vector. `totalRuns` includes unsampled members; trigger IDs are in
 * frozen canonical order. Neither omitted runs nor omitted templates are queried. */
export async function readLinkedReportExcerpts(
  reports: Collection<ReportDocument>,
  input: { projectId: string; samples: readonly ExactPair[]; totalRuns: number; templateIds: readonly string[] },
): Promise<LinkedRunReportEvidence> {
  const { projectId, samples, totalRuns } = input;
  const evidence: LinkedRunReportEvidence = { linkedRunReports: [] };
  if (!input.templateIds.length) return evidence;
  if (samples.length > MAX_LINKED_REPORT_PAIRS || !Number.isSafeInteger(totalRuns) || totalRuns < samples.length ||
    new Set(samples.map(pair => pair.requestId)).size !== samples.length ||
    samples.some(pair => !pair.requestId || !pair.runId || pair.requestId.length > MAX_ID_LENGTH || pair.runId.length > MAX_ID_LENGTH)) {
    throw new Error("Linked reports require a bounded sample of unique, exact request/run pairs and the full run count");
  }
  const templateIds = input.templateIds.slice(0, MAX_TEMPLATES).filter(id => id.length > 0 && id.length <= MAX_ID_LENGTH);
  const coverage = { unsampledRuns: totalRuns - samples.length, omittedTemplates: input.templateIds.length - templateIds.length,
    overfullRequestWindows: 0, omittedKnownReports: 0, truncatedReports: 0 };
  const refs: LinkedReportRef[] = [];

  for (const pair of samples) {
    if (!templateIds.length) break;
    const window = await readRequestWindow(reports, projectId, pair, templateIds);
    // A partial unsorted window has no stable first report. Omit the whole
    // request rather than choose by physical insertion order or sort its history.
    if (window.length > REQUEST_WINDOW) {
      coverage.overfullRequestWindows++;
      continue;
    }
    for (const { match } of window) {
      if (!match) continue;
      if (match.reportId.length > MAX_ID_LENGTH) coverage.omittedKnownReports++;
      else refs.push({ requestId: pair.requestId, runId: pair.runId, ...match });
    }
  }

  refs.sort((a, b) => compareId(a.runTemplateId, b.runTemplateId) || compareId(a.requestId, b.requestId) ||
    compareId(a.runId, b.runId) || compareId(a.reportId, b.reportId));
  const selected = refs.slice(0, MAX_REPORTS);
  coverage.omittedKnownReports += refs.length - selected.length;
  const byId = await readContentPrefixes(reports, projectId, selected);

  // Reserve the coverage fields even for the largest possible final counts.
  // This includes key names, quotes and punctuation, not just report bodies.
  const reserve = { ...coverage, omittedKnownReports: MAX_LINKED_REPORT_PAIRS * REQUEST_WINDOW, truncatedReports: MAX_REPORTS };
  let bytes = Buffer.byteLength(stringifyExperimentEvidence({ linkedRunReports: [], linkedRunReportCoverage: reserve }));
  for (const ref of selected) {
    const prefix = byId.get(ref.reportId);
    if (!prefix) { coverage.omittedKnownReports++; continue; }
    const points = Array.from(prefix);
    const truncated = points.length > CONTENT_CODE_POINTS;
    const row = { ...ref, content: truncated ? points.slice(0, CONTENT_CODE_POINTS).join("") : prefix,
      ...(truncated ? { contentTruncated: true as const } : {}) };
    const rowBytes = Buffer.byteLength(stringifyExperimentEvidence(row)) + 1;
    if (bytes + rowBytes > MAX_EVIDENCE_BYTES) { coverage.omittedKnownReports++; continue; }
    evidence.linkedRunReports.push(row);
    bytes += rowBytes;
    if (truncated) coverage.truncatedReports++;
  }
  if (Object.values(coverage).some(Boolean)) evidence.linkedRunReportCoverage = coverage;
  return evidence;
}
