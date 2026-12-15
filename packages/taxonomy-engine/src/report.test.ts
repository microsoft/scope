// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { gzipSync } from "node:zlib";
import { parse, stringify } from "yaml";
import { afterEach, expect, it, vi } from "vitest";
import { generateTaxonomyReport, mergeAtifDocuments, REPORT_LIMITS, type TaxonomyReportMember as ReportMember } from "./report.js";
import { createHandlerRegistry } from "./handlers.js";
import { loadTaxonomy } from "./taxonomy.js";
import { parseScopeAtif } from "./scope-atif.js";
import { createInputIdentity } from "./input-identity.js";
import { canonicalJsonSha256 } from "./canonical-json.js";
import { buildReadoutV2, readoutMarkdownV2 } from "./readout-v2.js";
import { loadBytes } from "./input.js";
import { generateScopeInteractiveReport } from "./scope-interactive-report.js";

const fixture = new URL("../conformance/trajectory-taxonomy-format/valid/", import.meta.url);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixtures() {
  const taxonomy = await loadTaxonomy(new URL("taxonomy.yaml", fixture).pathname, { handlers: createHandlerRegistry() });
  const bytes = await readFile(new URL("atif-v17.json", fixture));
  const atif = parseScopeAtif(JSON.parse(bytes.toString()) as unknown);
  return { taxonomy, bytes, atif };
}

function member(taxonomy: Awaited<ReturnType<typeof fixtures>>["taxonomy"],
  atif: Awaited<ReturnType<typeof fixtures>>["atif"], requestId = "q1", runId = "r1"): ReportMember {
  const run = { id: runId, scenario: { id: "task", label: "Same task" }, profile: { id: "profile@r1", label: "Profile" } };
  return { requestId, run, state: "completed", trajectories: ["atif"], result: {
    run, metadata: { requestId, runId },
    results: [{ schema_version: "scope/taxonomy-evaluation/v1", taxonomy: {
      id: taxonomy.id, version: taxonomy.version, digest: taxonomy.digest },
      element: { id: "malformed", label: "Malformed Invocation" }, input: createInputIdentity(atif, { requestId, runId }),
      implementation: { type: "prompt", attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }] },
      status: "succeeded", result: { state: "completed", observed: true, reason: "Recorded malformed tool call.", occurrences: [{
        evidence: [{ role: "call", path: "$.steps[1].tool_calls[0]" }, { role: "issue",
          path: "$.steps[1].tool_calls[0].extra.scope.input_validation.issues[0]" }],
      }] } }],
  } };
}

/** Real local HTTP transport, bound only to loopback with an OS-selected test port. */
async function serve(handler: Parameters<typeof createServer>[0]) {
  const server: Server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server has no TCP port");
  return `http://127.0.0.1:${address.port}`;
}

it("delegates aggregation and Markdown with exact shared semantics and no executor", async () => {
  const { taxonomy, bytes, atif } = await fixtures();
  const members = [member(taxonomy, atif), member(taxonomy, atif, "q2", "r2")];
  const output = await generateTaxonomyReport({ taxonomy, members, readResource: async () => bytes });
  const expected = buildReadoutV2(members.map(item => item.result), taxonomy, members.map(item => ({
    atif, source: "atif", context: { requestId: item.requestId, runId: item.run.id },
  })));
  expect(output.report).toEqual(expected);
  expect(output.markdown).toBe(readoutMarkdownV2(expected));
  expect(output.report.groups).toHaveLength(1);
  expect(output.report.groups[0].behaviors.find(item => item.element_id === "malformed"))
    .toMatchObject({ distinct_runs: 2, occurrences: 2, coverage: { total: 2, assessed: 2 } });
});

it("publishes complete validated evaluations, exact evidence, and honest missing members", async () => {
  const { taxonomy, atif, bytes } = await fixtures();
  const evaluated = member(taxonomy, atif);
  const missing: ReportMember = { requestId: "q2", run: { ...evaluated.run, id: "r2" }, state: "missing" };
  const failed: ReportMember = { requestId: "q3", run: { ...evaluated.run, id: "r3" },
    state: "runtime-failure", error: "Recorded processing failure" };
  const unavailable: ReportMember = { requestId: "q4", run: { ...evaluated.run, id: "r4" }, state: "not-evaluable", reason: "no-atif" };
  const complete = await generateScopeInteractiveReport({
    taxonomy, title: "Complete Scope report", members: [evaluated, missing, failed, unavailable],
    baselineProfileId: evaluated.run.profile.id, comparisonContexts: { [evaluated.run.profile.id]: {} },
    provenance: { exact: true }, readResource: async () => bytes,
  });
  expect(complete.report.schema_version).toBe("taxonome/interactive-report/v1");
  expect(complete.report.members).toHaveLength(4);
  expect(complete.report.evaluations).toHaveLength(1);
  expect(complete.report.aggregates.coverage).toEqual({ total: 4, completed: 1, missing: 1, runtime_failure: 1, not_evaluable: 1 });
  expect(complete.report.members[0].evidence).toEqual(atif);
  expect(complete.report.failure_records.some(value => value.failure.error === failed.error)).toBe(true);
  expect(JSON.parse(complete.json)).toEqual(complete.report);
});

it("requires the designated baseline in the actual vector and bounds interactive sources before reading", async () => {
  const { taxonomy, atif } = await fixtures();
  const selected = member(taxonomy, atif);
  const readResource = vi.fn();
  const options = { taxonomy, title: "Bounded report", members: [selected], baselineProfileId: "absent",
    comparisonContexts: {}, provenance: {}, readResource };
  await expect(generateScopeInteractiveReport(options)).rejects.toThrow("designated exact baseline");
  await expect(generateScopeInteractiveReport({ ...options, members: Array(10_001).fill(selected) })).rejects.toThrow("1..10000");
  expect(readResource).not.toHaveBeenCalled();
});

it("keeps local unassessed parse failures but never downgrades transport, limits or invalid completed evidence", async () => {
  const { taxonomy, atif, bytes } = await fixtures();
  const good = member(taxonomy, atif);
  const missing: ReportMember = { requestId: "q2", run: { ...good.run, id: "r2" }, state: "missing", trajectories: ["bad"] };
  const options = { taxonomy, title: "Complete", members: [good, missing], baselineProfileId: good.run.profile.id,
    comparisonContexts: { [good.run.profile.id]: {} }, provenance: {} };
  for (const bad of [Buffer.from("{"), Buffer.from('{"schema_version":"unknown"}')]) {
    const readResource = async (location: string) => location === "bad" ? bad : bytes;
    const { report } = await generateScopeInteractiveReport({ ...options, readResource });
    expect(report.members[1]).toMatchObject({ id: "r2", input_state: "not-evaluable", input_error: expect.any(String) });
    expect(report.evaluations).toHaveLength(1);
    expect(report.aggregates.coverage).toMatchObject({ completed: 1, missing: 1 });
    await expect(generateScopeInteractiveReport({ ...options, readResource: async () => bad })).rejects.toThrow();
  }
  // A read throwing even a SyntaxError did not return bytes: it is not a member-local JSON parse failure.
  await expect(generateScopeInteractiveReport({ ...options, readResource: async location => {
    if (location === "bad") throw new SyntaxError("storage failure");
    return bytes;
  } })).rejects.toThrow("storage failure");
  await expect(generateScopeInteractiveReport({ ...options, signal: AbortSignal.abort(Error("lease lost")) })).rejects.toThrow("lease lost");
  await expect(generateScopeInteractiveReport({ ...options, readResource: async location =>
    location === "bad" ? Buffer.alloc(REPORT_LIMITS.resourceBytes + 1) : bytes })).rejects.toThrow("resource byte limit");

  // A member-local diagnostic is retained report data, not a bypass around the shared byte budget.
  const byteLength = Buffer.byteLength;
  const size = vi.spyOn(Buffer, "byteLength").mockImplementation((value, encoding) =>
    typeof value === "string" && value.startsWith('{"kind":"invalid"') ? REPORT_LIMITS.retainedBytes + 1 : byteLength(value, encoding));
  try {
    await expect(generateScopeInteractiveReport({ ...options, readResource: async location =>
      location === "bad" ? Buffer.from("{") : bytes })).rejects.toThrow("retained input byte limit");
  } finally { size.mockRestore(); }
});

it("accounts for all terminal members in denominators without fabricated assessments", async () => {
  const { taxonomy } = await fixtures();
  const run = { scenario: { id: "task", label: "<script>task</script>" }, profile: { id: "profile", label: "Profile" } };
  const members: ReportMember[] = [
    { requestId: "q1", run: { id: "r1", ...run }, state: "runtime-failure", error: "<img src=x onerror=bad>" },
    { requestId: "q2", run: { id: "r2", ...run }, state: "missing" },
    { requestId: "q3", run: { id: "r3", ...run }, state: "not-evaluable", reason: "no-atif" },
  ];
  const output = await generateTaxonomyReport({ taxonomy, members });
  expect(output.report.coverage).toEqual({ total: 3, completed: 0, runtime_failure: 1, missing: 1, not_evaluable: 1 });
  expect(output.report.groups[0].behaviors[0].coverage).toMatchObject({
    total: 3, assessed: 0, unknown: 0, error: 1, missing: 1, not_evaluable: 1,
  });
  expect(output.markdown).toContain("Non-success members");
  expect(output.markdown).not.toContain("<script>");
  expect(output.markdown).not.toContain("<img");
  await expect(generateTaxonomyReport({ taxonomy, members: [members[0], members[0]] })).rejects.toThrow("Duplicate");
});

it("loads disk and URL collections identically, resolving references from the redirected exact manifest", async () => {
  const { taxonomy, atif, bytes } = await fixtures();
  const directory = await mkdtemp(join(tmpdir(), "taxonome-report-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const original = member(taxonomy, atif);
  // Plain collection inputs retain their original self-described identity. Transport is not that identity.
  const result = original.result as { results: { input: unknown }[] };
  result.results[0].input = createInputIdentity(atif);
  const serialized = JSON.stringify(original.result);
  await writeFile(join(directory, "result.json"), serialized);
  await writeFile(join(directory, "atif.json"), bytes);
  const document = parse(await readFile(new URL("taxonomy.yaml", fixture), "utf8")) as { elements: unknown[] };
  const elementBytes = stringify(document.elements[0]);
  const manifest = stringify({ ...document, elements: [{ path: "malformed.yaml" }, ...document.elements.slice(1)] });
  const requests: string[] = [];
  const base = await serve((req, res) => {
    requests.push(req.url!);
    if (req.url === "/start") { res.writeHead(302, { Location: "/exact/r1/taxonomy.yaml" }); res.end(); }
    else if (req.url === "/exact/r1/taxonomy.yaml") res.end(manifest);
    else if (req.url === "/exact/r1/malformed.yaml") res.end(elementBytes);
    else if (req.url === "/result") res.end(gzipSync(serialized));
    else if (req.url === "/atif") res.end(bytes);
    else { res.statusCode = 404; res.end(); }
  });
  const local = await generateTaxonomyReport({ taxonomy, results: [join(directory, "result.json")], inputs: [join(directory, "atif.json")] });
  const remote = await generateTaxonomyReport({ taxonomy: { source: `${base}/start`, options: { handlers: createHandlerRegistry() } },
    results: [`${base}/result`], inputs: [`${base}/atif`] });
  expect(remote.json).toBe(local.json);
  expect(remote.markdown).toBe(local.markdown);
  expect(requests).toContain("/exact/r1/malformed.yaml");
});

it("fails explicitly for HTTP authentication, unsafe redirects, cancellation and byte overflow", async () => {
  const base = await serve((req, res) => {
    if (req.url === "/auth") { res.statusCode = 401; res.end(); }
    else if (req.url === "/redirect") { res.writeHead(302, { Location: "http://user:password@localhost/private" }); res.end(); }
    else if (req.url === "/wait") { /* The caller must cancel this response. */ }
    else res.end("too many bytes");
  });
  await expect(loadBytes(`${base}/auth`)).rejects.toThrow("HTTP 401");
  await expect(loadBytes(`${base}/redirect`)).rejects.toThrow("Unsafe ATIF redirect");
  await expect(loadBytes(`${base}/size`, { maxBytes: 1 })).rejects.toThrow("exceeds");
  const controller = new AbortController();
  const pending = loadBytes(`${base}/wait`, { signal: controller.signal });
  controller.abort(new Error("cancel report"));
  await expect(pending).rejects.toThrow("cancel report");
});

it("rejects stored hash, exact identity and evidence-path tampering without evaluating", async () => {
  const { taxonomy, atif, bytes } = await fixtures();
  const original = member(taxonomy, atif);
  const readResource = async () => bytes;
  for (const change of [
    (value: Record<string, unknown>) => { value.sha256 = "f".repeat(64); },
    (value: Record<string, unknown>) => { value.run_id = "other-run"; },
  ]) {
    const corrupted = structuredClone(original);
    const result = corrupted.result as { results: { input: Record<string, unknown> }[] };
    change(result.results[0].input);
    await expect(generateTaxonomyReport({ taxonomy, members: [corrupted], readResource })).rejects.toThrow();
  }
  const corrupted = structuredClone(original);
  const result = corrupted.result as { results: { result: { occurrences: { evidence: { path: string }[] }[] } }[] };
  result.results[0].result.occurrences[0].evidence[0].path = "$.steps[999]";
  await expect(generateTaxonomyReport({ taxonomy, members: [corrupted], readResource })).rejects.toThrow("invalid evidence");
});

it("preserves the evaluation's merged-turn hash and evidence indices", async () => {
  const { taxonomy, atif, bytes } = await fixtures();
  const raw = JSON.parse(bytes.toString()) as { steps: unknown[] };
  const first = { ...raw, steps: raw.steps.slice(0, 1) };
  const second = { ...raw, steps: raw.steps.slice(1) };
  expect(mergeAtifDocuments([first, second]).steps.map(step => step.extra?.scope?.origin))
    .toEqual([{ iteration: 1, step_id: 1 }, { iteration: 2, step_id: 7 }, { iteration: 2, step_id: 9 }]);
  const selected = { ...member(taxonomy, atif), trajectories: ["turn-1", "turn-2"] };
  const output = await generateTaxonomyReport({ taxonomy, members: [selected],
    readResource: async location => Buffer.from(JSON.stringify(location === "turn-1" ? first : second)) });
  expect(output.report.groups[0].behaviors.find(item => item.element_id === "malformed")?.evidence[0].references)
    .toContainEqual({ role: "call", path: "$.steps[1].tool_calls[0]" });
  // An invalid role on the second turn must diagnose its original file/index, not the synthetic merged index.
  const invalid = structuredClone(selected);
  const result = invalid.result as { results: { result: { occurrences: { evidence: { path: string }[] }[] } }[] };
  result.results[0].result.occurrences[0].evidence[0].path = "$.steps[1]";
  await expect(generateTaxonomyReport({ taxonomy, members: [invalid],
    readResource: async location => Buffer.from(JSON.stringify(location === "turn-1" ? first : second)) }))
    .rejects.toMatchObject({ diagnostic: { file: "turn-2", original_path: "$.steps[0]", normalized_path: "$.steps[1]" } });
});

it("reopens a content-addressed whole-run input without loading mutable turn locations", async () => {
  const { taxonomy, atif, bytes } = await fixtures();
  const selected = member(taxonomy, atif);
  const result = selected.result as { metadata: Record<string, unknown> };
  const { ingestAtif } = await import("./atif/index.js");
  const saved = ingestAtif(JSON.parse(bytes.toString()) as unknown, { archive_entry: "r1/iteration-1.trajectory.json" });
  const input = { ...saved, sha256: createInputIdentity(saved.atif).sha256, provenanceSha256: canonicalJsonSha256(saved.provenance) };
  result.metadata.wholeRunInput = input;
  const readResource = vi.fn();
  const options = { taxonomy, members: [{ ...selected, trajectories: undefined }], readResource };
  expect((await generateTaxonomyReport(options)).report.coverage.completed).toBe(1);
  expect(readResource).not.toHaveBeenCalled();
  input.sha256 = "f".repeat(64);
  await expect(generateTaxonomyReport(options)).rejects.toThrow("input hash mismatch");
});

it("keeps matching intrinsic identities and historical hashes on ordinary multi-turn sources", async () => {
  const { taxonomy, bytes } = await fixtures();
  const raw = JSON.parse(bytes.toString()) as { steps: unknown[]; extra: { scope: Record<string, unknown> } };
  raw.extra.scope.run = { request_id: "q1", id: "r1" };
  const atif = parseScopeAtif(raw);
  const turns = [{ ...raw, steps: raw.steps.slice(0, 1) }, { ...raw, steps: raw.steps.slice(1) }];
  const stitched = mergeAtifDocuments(turns);
  expect(createInputIdentity(stitched).sha256).not.toBe(createInputIdentity(atif).sha256);
  // Both the historical unstitched hash and current stitched hash retain valid evidence.
  for (const input of [atif, stitched]) {
    const selected = { ...member(taxonomy, input), trajectories: ["first", "second"] };
    const output = await generateTaxonomyReport({ taxonomy, members: [selected],
      readResource: async location => Buffer.from(JSON.stringify(turns[location === "first" ? 0 : 1])) });
    expect(output.report.members).toMatchObject([{ request_id: "q1", run_id: "r1", state: "completed" }]);
  }
});

it("refuses oversized complete Markdown instead of silently truncating member failures", async () => {
  const { taxonomy } = await fixtures();
  const members: ReportMember[] = [{
    requestId: "q", run: { id: "r", scenario: { id: "task", label: "Task" }, profile: { id: "p", label: "P" } },
    state: "runtime-failure", error: "x".repeat(REPORT_LIMITS.markdownBytes),
  }];
  await expect(generateTaxonomyReport({ taxonomy, members })).rejects.toThrow("Markdown exceeds the output byte limit");
  // JSON-only callers do not render or enforce an unrequested Markdown artifact.
  const jsonOnly = await generateTaxonomyReport({ taxonomy, members, markdown: false });
  expect(jsonOnly.markdown).toBeUndefined();
  expect(Buffer.byteLength(jsonOnly.json)).toBeLessThan(REPORT_LIMITS.jsonBytes);
  expect(jsonOnly.report.coverage.runtime_failure).toBe(1);
});

it.each(["runtime-failure", "missing", "not-evaluable"] as const)(
  "accounts for retained %s member metadata before aggregation",
  async state => {
    const { taxonomy } = await fixtures();
    const selected: ReportMember = { requestId: "budget", run: { id: "r",
      scenario: { id: "task", label: "Task", task: "Retained task" }, profile: { id: "p", label: "P" } },
      state, ...(state === "not-evaluable" ? { reason: "no-atif" } : {}) };
    const byteLength = Buffer.byteLength;
    // Simulate the byte boundary with one small descriptor rather than allocating 128 MiB.
    vi.spyOn(Buffer, "byteLength").mockImplementation((value, encoding) =>
      typeof value === "string" && value.includes('"requestId":"budget"')
        ? REPORT_LIMITS.retainedBytes + 1 : byteLength(value, encoding));
    await expect(generateTaxonomyReport({ taxonomy, members: [selected] }))
      .rejects.toThrow("retained input byte limit");
    await expect(generateScopeInteractiveReport({ taxonomy, members: [selected], title: "Budgeted outcomes",
      baselineProfileId: selected.run.profile.id, comparisonContexts: {}, provenance: {} }))
      .rejects.toThrow("retained input byte limit");
  },
);

it("counts interactive provenance before loading evidence without burdening summary-only callers", async () => {
  const { taxonomy, atif, bytes } = await fixtures();
  const selected = member(taxonomy, atif);
  const readResource = vi.fn(async () => bytes);
  const byteLength = Buffer.byteLength;
  vi.spyOn(Buffer, "byteLength").mockImplementation((value, encoding) =>
    typeof value === "string" && value.includes('"provenance":{"budget":"interactive"}')
      ? REPORT_LIMITS.retainedBytes + 1 : byteLength(value, encoding));
  await expect(generateScopeInteractiveReport({ taxonomy, members: [selected], title: "Budgeted provenance",
    baselineProfileId: selected.run.profile.id, comparisonContexts: {}, provenance: { budget: "interactive" },
    readResource })).rejects.toThrow("retained input byte limit");
  expect(readResource).not.toHaveBeenCalled();
  expect((await generateTaxonomyReport({ taxonomy, members: [selected], readResource })).report.coverage.completed).toBe(1);
});

it("retains the validated request identity when optional saved metadata is absent", async () => {
  const { taxonomy, atif, bytes } = await fixtures();
  const selected = member(taxonomy, atif);
  const result = selected.result as { metadata?: unknown };
  delete result.metadata;
  const output = await generateTaxonomyReport({ taxonomy, members: [selected], readResource: async () => bytes });
  expect(output.report.members).toMatchObject([{ request_id: selected.requestId, run_id: selected.run.id, state: "completed" }]);
});

it("bounds gzip expansion and rejects URL element traversal without contacting a different resource", async () => {
  const { taxonomy } = await fixtures();
  const manifest = { schema_version: "scope/taxonomy/v1", id: "catalog", version: "1.0.0",
    surfaces: [], elements: [{ path: "%2e%2e/latest.yaml" }] };
  const bomb = gzipSync(Buffer.alloc(REPORT_LIMITS.resourceBytes + 1, 0x20));
  const paths: string[] = [];
  const base = await serve((req, res) => {
    paths.push(req.url!);
    res.end(req.url === "/bomb" ? bomb : stringify(manifest));
  });
  await expect(generateTaxonomyReport({ taxonomy, results: [`${base}/bomb`] })).rejects.toThrow("malformed JSON");
  await expect(generateTaxonomyReport({ taxonomy: { source: `${base}/r1/taxonomy.yaml`,
    options: { handlers: createHandlerRegistry() } } })).rejects.toThrow();
  expect(paths).toEqual(["/bomb", "/r1/taxonomy.yaml"]);
});
