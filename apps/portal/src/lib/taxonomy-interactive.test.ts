// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { webcrypto, createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { buildInteractiveReport, normalizeTaxonomyDocuments, createHandlerRegistry } from "taxonomy-engine";
import { apiClient } from "./api-client";
import { loadTaxonomyInteractiveReport, type InteractiveReference } from "./taxonomy-interactive";

vi.mock("./api-client", () => ({ apiClient: { get: vi.fn() } }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

/** Real engine output, not a mock of the browser validator's implementation. */
function fixture() {
  vi.stubGlobal("crypto", webcrypto);
  const element = { id: "behavior", label: "Behavior", implementation: { type: "prompt", prompt: "Unused" },
    output: { evidence_roles: { step: { type: "atif.step", description: "Recorded step" } } } };
  const taxonomy = normalizeTaxonomyDocuments({ schema_version: "scope/taxonomy/v1", id: "catalog",
    version: "1.0.0", surfaces: [{ id: "surface", label: "Surface" }], elements: [element] },
  [element], { handlers: createHandlerRegistry() });
  const run = { id: "run", scenario: { id: "scenario", label: "Scenario" }, profile: { id: "base@1", label: "Base" } };
  const report = buildInteractiveReport({
    title: "Test report 🌍", taxonomy, members: [{ id: "run", run,
      input: { kind: "invalid", source: "fixture", root: "fixture", runId: "run", error: "No recorded ATIF" } }],
    results: [], profiles: [run.profile], baselineProfileId: "base@1", importedResultKind: "scope-attempts",
    comparisonContexts: { "base@1": { state: "recorded-context-incomplete" } },
    provenance: { projectId: "p", experimentId: "exp", experimentExecutionId: "exec", taxonomyRevisionId: "pin" },
  });
  const content = Buffer.from(JSON.stringify(report));
  const reference: Extract<InteractiveReference, { status: "done" }> = {
    status: "done", schemaVersion: "taxonome/interactive-report/v1", generation: "g", memberCount: 1,
    contentIntegrity: { sizeBytes: content.length, sha256: createHash("sha256").update(content).digest("hex") },
  };
  return { report, content, reference };
}
const options = () => ({ projectId: "p", experimentId: "exp", executionId: "exec", taxonomyRevisionId: "pin",
  signal: new AbortController().signal });

it("loads verified complete JSON through account-bound transport and retains all engine data", async () => {
  const { report, content, reference } = fixture();
  vi.mocked(apiClient.get).mockResolvedValue(new Response(content) as never);
  expect(await loadTaxonomyInteractiveReport({ ...options(), reference })).toEqual(report);
  expect(apiClient.get).toHaveBeenCalledWith(
    expect.stringContaining("projectId=p&executionId=exec&taxonomyRevisionId=pin&generation=g"),
    expect.objectContaining({ signal: expect.any(AbortSignal) }));
});

it("joins byte fragments before UTF-8 decoding and verifies the whole document", async () => {
  const { report, content, reference } = fixture();
  const split = content.indexOf(Buffer.from("🌍")) + 1;
  const index = { schemaVersion: "scope/taxonomy-readout-parts/v1", generation: "g", memberCount: 1,
    totalBytes: content.length, partCount: 2, sha256: reference.contentIntegrity.sha256 };
  vi.mocked(apiClient.get).mockResolvedValueOnce(Response.json(index) as never)
    .mockResolvedValueOnce(new Response(content.subarray(0, split)) as never)
    .mockResolvedValueOnce(new Response(content.subarray(split)) as never);
  expect(await loadTaxonomyInteractiveReport({ ...options(), reference: { ...reference, partCount: 2 } })).toEqual(report);
  expect(apiClient.get).toHaveBeenCalledTimes(3);
});

it("rejects corruption, source substitution and pre-aborted selections before rendering", async () => {
  const { content, reference } = fixture();
  vi.mocked(apiClient.get).mockResolvedValueOnce(new Response(Buffer.alloc(content.length)) as never)
    .mockResolvedValue(new Response(content) as never);
  await expect(loadTaxonomyInteractiveReport({ ...options(), reference })).rejects.toThrow("SHA-256");
  await expect(loadTaxonomyInteractiveReport({ ...options(), executionId: "different", reference })).rejects.toThrow("source identity");
  const requestsBeforeCancellation = vi.mocked(apiClient.get).mock.calls.length;
  await expect(loadTaxonomyInteractiveReport({ ...options(), reference, signal: AbortSignal.abort() })).rejects.toThrow();
  expect(apiClient.get).toHaveBeenCalledTimes(requestsBeforeCancellation);
});
