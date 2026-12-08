// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash, randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import { canonicalJsonSha256 } from "./canonical-json.js";
import type { InteractiveReport } from "./interactive-report.js";
import { analysisReferenceSchema, retrievalReceiptSchema } from "./report-analysis-contract.js";
import { boundedErrorMessage } from "./errors.js";

const id = z.string().min(1).max(512);
const paging = { cursor: z.string().max(512).optional() };
const limit = z.number().int().min(1).max(100).default(20);
const members = z.array(id).min(1).max(10_000).optional();
const filters = z.object({
  surface_id: id.optional(), context_id: id.optional(),
  verdict: z.enum(["observed", "negative", "indeterminate", "inapplicable", "failed", "missing", "not-evaluable"]).optional(),
}).strict().optional();
const trajectoryFilters = z.object({
  role: z.enum(["system", "user", "agent"]).optional(), tool: id.optional(),
  step_id: z.number().int().positive().optional(),
}).strict().optional();

/** Closed analysis-only allowlist; every field is scoped data, never a host locator. */
export const reportAnalysisToolSchemas = {
  read_report: z.object({ pointer: z.string().max(4096), ...paging, max_items: limit }).strict(),
  search_report: z.object({ text: z.string().min(1).max(512), scope: id.optional(), filters, ...paging, limit }).strict(),
  query_report: z.object({ jsonpath: z.string().min(1).max(2048), ...paging, limit }).strict(),
  read_trajectory: z.object({ member_id: id, ...paging, max_steps: limit }).strict(),
  search_trajectories: z.object({ text: z.string().min(1).max(512), member_ids: members, filters: trajectoryFilters, ...paging, limit }).strict(),
  query_trajectories: z.object({ jsonpath: z.string().min(1).max(2048), member_ids: members, ...paging, limit }).strict(),
} as const;
export type AnalysisToolName = keyof typeof reportAnalysisToolSchemas;

/** Tool descriptions are trusted instructions; all returned strings are untrusted evidence. */
export const reportAnalysisToolDescriptions: Record<AnalysisToolName, string> = {
  read_report: "Read exact frozen report JSON via JSON Pointer. Arrays/objects paginate; oversized scalar values fail explicitly. Returned references cite original values. No paths or URLs.",
  search_report: "Literal text search of frozen report strings. Letter casing must match. Optional scope is a top-level report section. Surface/context/verdict filters select member-associated records, not a joined analytics dataset. No match is not absence of behavior.",
  query_report: "RFC 9535 JSONPath selection with $ bound to the exact report. No host scripts, custom functions, sorting, joins or aggregate pipeline. count() is a filter function. Node counts are not attempts or prevalence. Full selection precedes output pagination; budget failure is explicit.",
  read_trajectory: "Read bounded normalized ATIF metadata and ordered steps for an exact report member. Available unassessed traces are illustrative, never new assessments. No fetching. Preserve step IDs and original source locations.",
  search_trajectories: "Literal text search of normalized messages, reasoning, tool calls and observations across selected report members. Letter casing must match. Reports selected/available/unavailable populations and scan completeness. Snippets are not full evidence or assessments.",
  query_trajectories: "RFC 9535 selection separately on each selected member's normalized ATIF with $ bound to that document. Not a joined wrapper, grouping or sum/avg pipeline. Original member/trajectory/step references and scan coverage are retained. Output pagination never limits the selection scan.",
};

export interface AnalysisToolLimits {
  /** Shared lifetime call and returned UTF-8 byte ceilings, including error responses. */
  calls: number; bytes: number;
  /** Per-call traversal node ceiling and worker deadline; shared lifetime wall deadline. */
  nodes: number; callMs: number; totalMs: number; responseBytes: number;
}
export const DEFAULT_ANALYSIS_TOOL_LIMITS: Readonly<AnalysisToolLimits> = Object.freeze({
  calls: 48, bytes: 768 * 1024, nodes: 1_000_000, callMs: 4000, totalMs: 120_000, responseBytes: 32 * 1024,
});
export type RetrievalReceipt = z.infer<typeof retrievalReceiptSchema>;
export type AnalysisReference = z.infer<typeof analysisReferenceSchema>;
export type EvidenceLocation = Omit<AnalysisReference, "receipt_id">;
export interface EvidenceItem {
  reference: EvidenceLocation;
  value: unknown;
  /** Location in the normalized source; original IDs are never replaced with display IDs. */
  jsonpath?: string; trajectory_id?: string; step_id?: number; original_location?: unknown;
  illustrative?: boolean;
}
export interface ToolResult {
  status: RetrievalReceipt["status"]; complete: boolean;
  items: EvidenceItem[]; coverage: Record<string, unknown>;
  message?: string; next_cursor?: string; receipt_id: string;
}

/** Trusted synthesis positions, never report paths or model-authored insight IDs. Indices are zero-based. */
export interface CitationValidationContext {
  section: "insights" | "recommendations";
  item_index: number;
  source_index: number;
  counterexample_index?: number;
}

type CitationFailureCode = "receipt_unknown" | "receipt_unsuccessful" | "receipt_empty" |
  "dataset_mismatch" | "member_mismatch" | "pointer_mismatch" | "digest_mismatch" |
  "source_unavailable" | "source_identity_mismatch" | "source_pointer_invalid" | "source_digest_mismatch";

/** Match flags are cumulative within one receipt; null source checks have not run. */
interface CitationChecks {
  receipt_known: boolean;
  receipt_successful: boolean;
  dataset_matches: boolean;
  member_matches: boolean;
  pointer_matches: boolean;
  digest_matches: boolean;
  source_available: boolean | null;
  source_pointer_resolves: boolean | null;
  source_digest_matches: boolean | null;
}

/** Safe failure metadata contains no reference values, hashes, evidence, prompts or prose. */
export class ReportCitationValidationError extends Error {
  readonly diagnostic: Readonly<CitationChecks & { code: CitationFailureCode; context?: CitationValidationContext }>;

  constructor(code: CitationFailureCode, checks: CitationChecks, context?: CitationValidationContext) {
    const diagnostic = Object.freeze({ code, ...checks, ...(context ? { context: Object.freeze({
      section: context.section, item_index: context.item_index, source_index: context.source_index,
      ...(context.counterexample_index !== undefined ? { counterexample_index: context.counterexample_index } : {}),
    }) } : {}) });
    super(`Citation was not returned by a successful retrieval in this exact report or no longer resolves; diagnostic=${JSON.stringify(diagnostic)}`);
    this.name = "ReportCitationValidationError";
    this.diagnostic = diagnostic;
  }
}

class ReportPointerError extends Error {}

/** Resolves own JSON properties only, with strict RFC 6901 escaping and array indices. */
export function resolveReportPointer(root: unknown, pointer: string): unknown {
  if (pointer === "") return root;
  if (!pointer.startsWith("/") || /~(?![01])/u.test(pointer)) throw new ReportPointerError("Invalid JSON Pointer");
  let value = root;
  for (const encoded of pointer.slice(1).split("/")) {
    const key = encoded.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key) ||
      (Array.isArray(value) && !/^(?:0|[1-9]\d*)$/.test(key))) throw new ReportPointerError("Pointer is outside the frozen source");
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
/** Hash the serialized JSON contract (optional undefined properties do not cross the boundary). */
export const evidenceDigest = (value: unknown) => canonicalJsonSha256(JSON.parse(JSON.stringify(value ?? null)) as unknown);
export const jsonBytesDigest = (json: string) => createHash("sha256").update(json).digest("hex");

/** Frozen report-scoped retrieval capability; it has no filesystem/network/shell interface. */
export class ReportAnalysisTools {
  readonly ledger: RetrievalReceipt[] = [];
  readonly sourceHashes: Record<string, string>;
  private calls = 0;
  private bytes = 0;
  private readonly started = Date.now();
  private readonly cursors = new Map<string, { request: string; offset: number }>();
  private readonly reportJson: string;
  readonly inputHash: string;

  constructor(readonly report: InteractiveReport, readonly limits = DEFAULT_ANALYSIS_TOOL_LIMITS, private readonly signal?: AbortSignal) {
    this.reportJson = JSON.stringify(report);
    this.inputHash = jsonBytesDigest(this.reportJson);
    this.sourceHashes = Object.fromEntries(report.members.flatMap(member =>
      member.evidence ? [[member.id, evidenceDigest(member.evidence)]] : []));
  }

  /** Runs one typed bounded request and records actual access, including rejected requests. */
  async invoke(tool: AnalysisToolName, raw: unknown): Promise<ToolResult> {
    const receiptId = `retrieval-${++this.calls}`;
    const parsed = reportAnalysisToolSchemas[tool].safeParse(raw);
    const request = parsed.success ? parsed.data : { rejected_arguments_sha256: evidenceDigest(raw) };
    const requestHash = evidenceDigest([tool, request]);
    let result: Omit<ToolResult, "receipt_id">;
    let sourceHash = this.inputHash;
    try {
      if (this.calls > this.limits.calls || this.bytes >= this.limits.bytes ||
        Date.now() - this.started >= this.limits.totalMs || this.signal?.aborted) {
        throw new ToolFailure("budget", "Shared evidence call, byte, time or cancellation budget exhausted");
      }
      if (!parsed.success) throw new ToolFailure("invalid", "Arguments do not match the closed tool schema");
      const { cursor, ...selection } = parsed.data;
      const selectionHash = evidenceDigest([tool, selection, this.inputHash]);
      let offset = 0;
      if (cursor) {
        const page = this.cursors.get(cursor);
        if (!page || page.request !== selectionHash) throw new ToolFailure("out-of-scope", "Cursor does not belong to this exact selection and snapshot");
        offset = page.offset;
      }
      const selectedIds = "member_id" in selection ? [selection.member_id]
        : "member_ids" in selection && selection.member_ids ? selection.member_ids : this.report.members.map(member => member.id);
      if (selectedIds.some(id => !this.report.members.some(member => member.id === id)) ||
        new Set(selectedIds).size !== selectedIds.length) throw new ToolFailure("out-of-scope", "Unknown or duplicate cohort member");
      if ("scope" in selection && selection.scope && !Object.hasOwn(this.report, selection.scope)) {
        throw new ToolFailure("out-of-scope", "Unknown report section");
      }
      const filtered = "filters" in selection ? selection.filters : undefined;
      if (tool === "search_report" && filtered) {
        if ("surface_id" in filtered && filtered.surface_id &&
          !this.report.analysis_facts?.surfaces.some(surface => surface.id === filtered.surface_id)) {
          throw new ToolFailure("out-of-scope", "Unknown recorded surface");
        }
        if ("context_id" in filtered && filtered.context_id &&
          !this.report.analysis_facts?.context_counts.some(context => context.context_id === filtered.context_id)) {
          throw new ToolFailure("out-of-scope", "Unknown recorded context");
        }
      }
      sourceHash = tool === "read_trajectory" && selectedIds.length === 1
        ? this.sourceHashes[selectedIds[0]!] ?? this.inputHash
        : this.inputHash;
      const response = await this.worker(tool, selection, selectedIds, offset);
      result = response.result;
      if (response.nextOffset !== undefined) {
        const cursor = randomUUID();
        this.cursors.set(cursor, { request: selectionHash, offset: response.nextOffset });
        result.next_cursor = cursor;
      }
    } catch (error) {
      if (!(error instanceof ToolFailure)) throw error;
      result = { status: error.status, complete: false, items: [], coverage: { scan_complete: false }, message: error.message };
    }
    let full: ToolResult = { ...result, receipt_id: receiptId };
    let bytes = Buffer.byteLength(JSON.stringify(full));
    if (bytes > this.limits.responseBytes || this.bytes + bytes > this.limits.bytes) {
      full = { status: "budget", complete: false, items: [], coverage: { scan_complete: false },
        message: "Shared or per-response output byte budget exceeded; narrow the request", receipt_id: receiptId };
      bytes = Buffer.byteLength(JSON.stringify(full));
    }
    this.bytes += bytes;
    this.ledger.push({
      id: receiptId, tool, request, request_sha256: requestHash, source_sha256: sourceHash,
      result_sha256: evidenceDigest(full), status: full.status, complete: full.complete,
      locations: full.items.map(item => item.reference), coverage: full.coverage,
    });
    return full;
  }

  /** A citation must have been returned by an actual successful access to this snapshot. */
  validateReference(reference: AnalysisReference, context?: CitationValidationContext): void {
    const receipt = this.ledger.find(receipt => receipt.id === reference.receipt_id);
    const datasets = receipt?.locations.filter(location => location.dataset === reference.dataset) ?? [];
    const members = datasets.filter(location => location.member_id === reference.member_id);
    const pointers = members.filter(location => location.pointer === reference.pointer);
    const checks: CitationChecks = {
      receipt_known: receipt !== undefined, receipt_successful: receipt?.status === "ok",
      dataset_matches: datasets.length > 0, member_matches: members.length > 0,
      pointer_matches: pointers.length > 0, digest_matches: pointers.some(location => location.sha256 === reference.sha256),
      source_available: null, source_pointer_resolves: null, source_digest_matches: null,
    };
    if (!receipt) throw new ReportCitationValidationError("receipt_unknown", checks, context);
    const fail = (code: CitationFailureCode): never => { throw new ReportCitationValidationError(code, checks, context); };
    if (!checks.receipt_successful) fail("receipt_unsuccessful");
    if (!receipt.locations.length) fail("receipt_empty");
    if (!checks.dataset_matches) fail("dataset_mismatch");
    if (!checks.member_matches) fail("member_mismatch");
    if (!checks.pointer_matches) fail("pointer_mismatch");
    if (!checks.digest_matches) fail("digest_mismatch");

    const source = reference.dataset === "report" ? this.report
      : this.report.members.find(member => member.id === reference.member_id)?.evidence;
    checks.source_available = source !== undefined;
    if (!source) fail("source_unavailable");
    if (reference.dataset === "report" && reference.member_id !== undefined) fail("source_identity_mismatch");
    let value: unknown;
    try {
      value = resolveReportPointer(source, reference.pointer);
      checks.source_pointer_resolves = true;
    } catch (error) {
      if (!(error instanceof ReportPointerError)) throw error;
      checks.source_pointer_resolves = false;
      fail("source_pointer_invalid");
    }
    checks.source_digest_matches = evidenceDigest(value) === reference.sha256;
    if (!checks.source_digest_matches) fail("source_digest_mismatch");
  }

  private async worker(tool: AnalysisToolName, selection: unknown, selectedIds: string[], offset: number) {
    const worker = new Worker(new URL(import.meta.url.endsWith(".ts")
      ? "./report-analysis-worker.ts" : "./report-analysis-worker.js", import.meta.url), {
      workerData: { json: this.reportJson, tool, selection, selectedIds, offset, limits: this.limits },
      env: {}, resourceLimits: { maxOldGenerationSizeMb: 512, stackSizeMb: 4 },
      // String-input flags are invalid for file workers; retain source-condition/loader flags.
      execArgv: process.execArgv.filter((argument, index, arguments_) =>
        argument !== "--input-type" && !argument.startsWith("--input-type=") && arguments_[index - 1] !== "--input-type"),
    });
    type Response = { result: Omit<ToolResult, "receipt_id">; nextOffset?: number };
    let primary: unknown;
    try {
      return await new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => reject(new ToolFailure("budget", "Evidence worker traversal/regex deadline exceeded")),
          Math.max(1, Math.min(this.limits.callMs, this.limits.totalMs - (Date.now() - this.started))));
        const abort = () => reject(new ToolFailure("budget", "Evidence access cancelled"));
        this.signal?.addEventListener("abort", abort, { once: true });
        const clean = () => { clearTimeout(timer); this.signal?.removeEventListener("abort", abort); };
        worker.once("message", (value: Response) => { clean(); resolve(value); });
        worker.once("error", error => { clean(); reject(new ToolFailure("error", `Evidence worker failed: ${boundedErrorMessage(error)}`)); });
        worker.once("exit", code => {
          clean();
          reject(new ToolFailure(code === 0 ? "error" : "budget", "Evidence worker stopped before returning a completed response"));
        });
      });
    } catch (error) {
      primary = error;
      throw error;
    } finally {
      try {
        await worker.terminate();
      } catch (cleanup) {
        if (primary !== undefined) throw new AggregateError([primary, cleanup], "Evidence access and worker cleanup failed");
        throw cleanup;
      }
    }
  }
}

class ToolFailure extends Error {
  constructor(readonly status: RetrievalReceipt["status"], message: string) { super(message); }
}
