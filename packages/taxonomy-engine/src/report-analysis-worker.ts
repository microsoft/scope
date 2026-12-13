// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { parentPort, workerData } from "node:worker_threads";
import { JSONPath, serializedNormalizedPath, type JSONValue, type NormalizedPath } from "@jsonpath-tools/jsonpath";
import type { InteractiveReport } from "./interactive-report.js";
import type { AnalysisToolLimits, AnalysisToolName, EvidenceItem, ToolResult } from "./report-analysis-tools.js";

// Only this trusted worker program runs. JSONPath is interpreted by the RFC parser,
// never evaluated as host-language source. Parent termination also bounds regex work.
const input = workerData as {
  json: string; tool: AnalysisToolName; selectedIds: string[]; offset: number; limits: AnalysisToolLimits;
  selection: { pointer?: string; text?: string; jsonpath?: string; scope?: string; member_ids?: string[];
    max_items?: number; max_steps?: number; limit?: number;
    filters?: { surface_id?: string; context_id?: string; verdict?: string; role?: string; tool?: string; step_id?: number } };
};
const { canonicalJsonSha256 }: { canonicalJsonSha256(value: unknown): string } =
  await import(new URL(import.meta.url.endsWith(".ts") ? "./canonical-json.ts" : "./canonical-json.js", import.meta.url).href);
const { originalAtifPath }: { originalAtifPath: typeof import("./atif/source-map.js").originalAtifPath } =
  await import(new URL(import.meta.url.endsWith(".ts") ? "./atif/source-map.ts" : "./atif/source-map.js", import.meta.url).href);
const report: InteractiveReport = JSON.parse(input.json) as InteractiveReport;
const { selection, limits } = input;
const pageSize = selection.max_items ?? selection.max_steps ?? selection.limit ?? 20;
const items: EvidenceItem[] = [];
let matches = 0, visited = 0, outputBytes = 0;
const membersById = new Map(report.members.map(member => [member.id, member]));
const selected = input.selectedIds.map(id => membersById.get(id)!);
// Evidence presence also supports historical snapshots with no availability label.
const available = selected.filter(member => member.evidence);
const populations = {
  selected_members: input.selectedIds, available_members: available.map(member => member.id),
  unavailable_members: selected.filter(member => !member.evidence).map(member => member.id),
};
const discloseIds = Buffer.byteLength(JSON.stringify(populations)) <= Math.min(4096, limits.responseBytes / 4);
const scannedMembers: string[] = [];
const coverage: Record<string, unknown> = {
  selected_member_count: selected.length, available_member_count: available.length,
  unavailable_member_count: selected.length - available.length, scanned_member_count: 0,
  member_ids_complete: discloseIds,
  ...(discloseIds ? { ...populations, scanned_members: scannedMembers } : {
    population_identity_query: "$.members[*].id",
    available_identity_query: "$.members[?@.evidence].id",
    unavailable_identity_query: "$.members[?!@.evidence].id",
    selected_members_source: selectionMemberSource(),
    identity_access: "Use query_report with these JSONPaths and its next_cursor for exact identities; read_trajectory accepts an exact member_id. Population queries cover the report; intersect with request member IDs when supplied.",
  }),
  scan_complete: false, count_unit: "selected JSON nodes, not attempts or behavior prevalence",
  work_count_unit: "literal traversal visits and emitted selections; JSONPath internals/regex are bounded by worker time and memory",
};

function selectionMemberSource() {
  return input.tool === "read_trajectory" ? "request.member_id"
    : selection.member_ids ? "request.member_ids" : "report.members";
}

class Failure extends Error {
  readonly status: ToolResult["status"];
  constructor(status: ToolResult["status"], message: string) {
    super(message);
    this.status = status;
  }
}
const escape = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");

/** Constructs locators from evaluator-returned segments, never reparses a query as a locator. */
const pointerFromPath = (path: NormalizedPath) => path.map(segment => `/${escape(String(segment))}`).join("");

function resolve(root: unknown, pointer: string): unknown {
  if (!pointer) return root;
  if (!pointer.startsWith("/") || /~(?![01])/u.test(pointer)) throw new Failure("invalid", "Invalid JSON Pointer");
  let current = root;
  for (const segment of pointer.slice(1).split("/")) {
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!current || typeof current !== "object" || !Object.hasOwn(current, key) ||
      (Array.isArray(current) && !/^(?:0|[1-9]\d*)$/.test(key))) {
      throw new Failure("out-of-scope", "Pointer does not resolve in the frozen source");
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function work() {
  if (++visited > limits.nodes) throw new Failure("budget", "Traversal work budget exceeded; narrow the request");
}

/** Selection always runs to completion; only serialization is paginated. */
function emit(value: unknown, pointer: string, member?: typeof selected[number], jsonpath?: string) {
  work();
  const ordinal = matches++;
  if (ordinal < input.offset || items.length >= pageSize) return;
  const size = Buffer.byteLength(JSON.stringify(value));
  if (size > limits.responseBytes / 2) throw new Failure("oversized", "Selected value is oversized; read a child pointer or select smaller JSONPath values");
  const reference = { dataset: member ? "trajectory" as const : "report" as const,
    ...(member ? { member_id: member.id } : {}), pointer, sha256: canonicalJsonSha256(value) };
  const stepIndex = /^\/steps\/(\d+)(?:\/|$)/u.exec(pointer)?.[1];
  const step = stepIndex !== undefined ? member?.evidence?.steps[Number(stepIndex)] : undefined;
  const item: EvidenceItem = { reference, value, ...(jsonpath ? { jsonpath } : {}),
    ...(member ? {
      trajectory_id: member.evidence?.trajectory_id ?? member.evidence?.session_id ?? undefined,
      step_id: step?.step_id,
      illustrative: !member.coverage.some(slot => ["observed", "negative"].includes(slot.state)),
      ...(jsonpath && member.provenance ? { original_location: originalAtifPath(member.provenance, jsonpath) } : {}),
    } : {}),
  };
  outputBytes += Buffer.byteLength(JSON.stringify(item));
  if (outputBytes > limits.responseBytes - 4096) throw new Failure("oversized", "Selected page exceeds response bytes; request a smaller page");
  items.push(item);
}

function walk(root: unknown, visit: (value: string, pointer: string, path: NormalizedPath) => void,
  prefix = "", path: NormalizedPath = []) {
  const stack: Array<[unknown, string, NormalizedPath]> = [[root, prefix, path]];
  while (stack.length) {
    work();
    const [value, pointer, path] = stack.pop()!;
    if (typeof value === "string") visit(value, pointer, path);
    else if (value && typeof value === "object") {
      const entries = Object.entries(value);
      for (let index = entries.length - 1; index >= 0; index--) {
        const [key, child] = entries[index]!;
        stack.push([child, `${pointer}/${escape(key)}`, [...path, Array.isArray(value) ? Number(key) : key]]);
      }
    }
  }
}

function snippet(value: string) {
  const at = value.indexOf(selection.text!);
  return value.slice(Math.max(0, at - 100), at + selection.text!.length + 150);
}

/** Filters select recorded members; non-member records are not silently assigned contexts. */
function memberFilter(member: typeof selected[number]) {
  const filter = selection.filters;
  return (!filter?.surface_id || report.analysis_facts?.surfaces.some(surface =>
    surface.id === filter.surface_id && surface.profile_ids.includes(member.run.profile.id))) &&
    (!filter?.context_id || report.analysis_facts?.context_counts.some(context =>
      context.context_id === filter.context_id && context.scenario_id === member.run.scenario.id &&
      context.attempt_ids.includes(member.run.id))) &&
    (!filter?.verdict || member.coverage.some(slot => slot.state === filter.verdict));
}

function searchReport() {
  const scope = selection.scope ? `/${escape(selection.scope)}` : "";
  const value = resolve(report, scope);
  walk(value, (text, pointer) => {
    if (!text.includes(selection.text!)) return;
    if (selection.filters) {
      const memberIndex = /^\/members\/(\d+)(?:\/|$)/u.exec(pointer)?.[1];
      const evaluationIndex = /^\/evaluations\/(\d+)(?:\/|$)/u.exec(pointer)?.[1];
      const member = memberIndex !== undefined ? report.members[Number(memberIndex)] :
        evaluationIndex !== undefined ? membersById.get(report.evaluations[Number(evaluationIndex)]?.member_id ?? "") : undefined;
      if (!member || !memberFilter(member)) return;
    }
    const ordinal = matches;
    // Search returns a bounded excerpt, but the digest/citation always identifies the original full string.
    emit(text.length <= 512 ? text : snippet(text), pointer);
    if (matches > ordinal && items.length && ordinal >= input.offset && ordinal < input.offset + pageSize) {
      items.at(-1)!.reference.sha256 = canonicalJsonSha256(text);
    }
  }, scope);
  coverage.search_scope = scope;
  coverage.filtered_grain = selection.filters ? "member-associated fields only" : "all report strings";
}

function query(root: unknown, member?: typeof selected[number]) {
  try {
    // Both roots originate from JSON.parse of the exact validated frozen JSON.
    const selectionResult = JSONPath.select(selection.jsonpath!, root as JSONValue);
    for (const node of selectionResult.nodes) {
      const path = node.toNormalizedPath();
      emit(node.value, pointerFromPath(path), member, serializedNormalizedPath(path));
    }
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure("invalid", "Invalid RFC 9535 JSONPath expression; host-language scripts and nonstandard functions are not supported");
  }
}

function trajectories() {
  // Parse and type-check even when every selected source is unavailable.
  if (input.tool === "query_trajectories") {
    try { JSONPath.parse(selection.jsonpath!); }
    catch { throw new Failure("invalid", "Invalid RFC 9535 JSONPath expression; host-language scripts and nonstandard functions are not supported"); }
  }
  for (const member of selected) {
    if (!member.evidence) {
      if (input.tool === "read_trajectory") throw new Failure("unavailable", "This member has no available normalized ATIF");
      continue;
    }
    if (input.tool === "query_trajectories") query(member.evidence, member);
    else if (input.tool === "read_trajectory") {
      for (const [key, value] of Object.entries(member.evidence)) {
        if (key !== "steps") emit(value, `/${escape(key)}`, member, `$[${JSON.stringify(key)}]`);
      }
      member.evidence.steps.forEach((step, index) => emit(step, `/steps/${index}`, member, `$.steps[${index}]`));
    } else for (const [index, step] of member.evidence.steps.entries()) {
      work();
      const filter = selection.filters;
      if ((filter?.role && step.source !== filter.role) || (filter?.step_id && step.step_id !== filter.step_id) ||
        (filter?.tool && !step.tool_calls?.some(call => call.function_name === filter.tool))) continue;
      for (const field of ["message", "reasoning_content", "tool_calls", "observation"] as const) {
        if (step[field] === undefined) continue;
        walk(step[field], (text, pointer, path) => {
          if (!text.includes(selection.text!)) return;
          const ordinal = matches;
          emit(text.length <= 512 ? text : snippet(text), pointer, member, serializedNormalizedPath(path));
          if (matches > ordinal && items.length && ordinal >= input.offset && ordinal < input.offset + pageSize) {
            items.at(-1)!.reference.sha256 = canonicalJsonSha256(text);
            items.at(-1)!.step_id = step.step_id;
          }
        }, `/steps/${index}/${field}`, ["steps", index, field]);
      }
    }
    coverage.scanned_member_count = Number(coverage.scanned_member_count) + 1;
    if (discloseIds) scannedMembers.push(member.id);
  }
}

try {
  if (input.tool === "read_report") {
    const value = resolve(report, selection.pointer!);
    if (value && typeof value === "object" && Object.keys(value).length) for (const [key, child] of Object.entries(value)) {
      emit(child, `${selection.pointer}/${escape(key)}`);
    } else emit(value, selection.pointer!);
  } else if (input.tool === "search_report") searchReport();
  else if (input.tool === "query_report") query(report);
  else trajectories();
  coverage.scan_complete = true;
  coverage.total_matches = matches;
  coverage.visited_nodes = visited;
  const nextOffset = input.offset + items.length;
  coverage.page_offset = input.offset;
  coverage.page_size = pageSize;
  coverage.next_offset = nextOffset < matches ? nextOffset : null;
  parentPort!.postMessage({
    result: { status: "ok", items, coverage, complete: nextOffset >= matches },
    ...(nextOffset < matches ? { nextOffset } : {}),
  });
} catch (error) {
  if (!(error instanceof Failure)) throw error;
  parentPort!.postMessage({ result: { status: error.status, complete: false, items: [],
    coverage: { ...coverage, visited_nodes: visited, matches_seen: matches }, message: error.message } });
}
