// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { canonicalJsonSha256, createHandlerRegistry, evaluate, generateScopeInteractiveReport, ingestAtifJson,
  normalizeTaxonomyDocuments, validateAssessmentManifest, type NormalizedTaxonomy } from "taxonomy-engine";
import { taxonomyReportRun, type RequestDocument, type TaxonomyAssessmentHistoryEntry } from "shared";
import { assembleAssessment } from "./assessment-assembly.js";
import { finishPublishedReplay, publishAssessment, uploadAssessment } from "./assessment-publication.js";
import type { HandlerContext } from "./types.js";

const source = readFileSync(new URL("../../../../packages/taxonomy-engine/conformance/trajectory-taxonomy-format/valid/atif-v17.json", import.meta.url), "utf8");

/** Revisions are physical IDs, not semantic catalog ID/version aliases. */
function catalog(id: string, revisions: number[]): NormalizedTaxonomy {
  const elements = revisions.map((revision, i) => ({ id: `e${i}`, label: `Element ${i}`,
    implementation: { type: "prompt", prompt: `Check behavior ${i}, instruction ${revision}` },
    output: { evidence_roles: { step: { type: "atif.step", description: "Recorded step" } } } }));
  return { ...normalizeTaxonomyDocuments({ schema_version: "scope/taxonomy/v1", id, version: "1.0.0",
    surfaces: [{ id: "surface-mcp", label: "MCP" }], elements }, elements, { handlers: createHandlerRegistry() }),
    elementRevisionIds: new Map(elements.map(({ id }, i) => [id, `${id}@r${revisions[i]}`])) };
}

function harness() {
  const { atif, provenance } = ingestAtifJson(source);
  const request = { _id: "q", projectId: "p", profileVersionId: "base-v1", run: { _id: "r", status: "done",
    attemptNumber: 1, taxonomyAssessmentHistory: [] } } as unknown as RequestDocument;
  const blobs = new Map<string, Buffer>();
  const storage = {
    uploadBuffer: vi.fn(async (name: string, bytes: Buffer) => { blobs.set(name, bytes); return name; }),
    openBlobReadStream: vi.fn(async (url: string) => ({ body: Readable.from([blobs.get(url)!]) })),
  };
  const run = request.run!;
  const save = vi.fn(async (_guard: unknown, update: { $set?: Record<string, unknown> }) => {
    const checkpoint = update.$set?.["run.taxonomyAssessmentCheckpoint"];
    if (checkpoint) run.taxonomyAssessmentCheckpoint = checkpoint as typeof run.taxonomyAssessmentCheckpoint;
    return { matchedCount: 1 };
  });
  const ctx = { collection: { updateOne: save }, ownerFilter: { "run._id": "r" }, blobStorage: storage } as unknown as HandlerContext;
  const executions: string[] = [];
  let crashOn: string | undefined;

  async function assess(taxonomy: NormalizedTaxonomy, assessmentId: string, model = "test-model", evidence = atif) {
    const generation = { assessmentId, taxonomyRevisionId: `${assessmentId}-rev`, experimentId: "producer", experimentExecutionId: `exec-${assessmentId}` };
    const inputSha256 = canonicalJsonSha256(evidence);
    const assembled = await assembleAssessment({ ctx, request, taxonomy, atif: evidence, inputSha256, generation, model, prefix: assessmentId,
      execute: async ids => {
        if (ids.includes(crashOn ?? "")) throw new Error("worker interrupted");
        executions.push(...ids);
        return evaluate({ taxonomy, atif: evidence }, ids, { evaluate: async () => ({ status: "succeeded",
          attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }],
          candidate: { state: "completed", observed: false, reason: "The supplied steps do not establish this behavior." } }) },
        undefined, { requestId: request._id, runId: run._id });
      } });
    const result = { run: taxonomyReportRun(run._id, request._id, request), results: assembled.results, metadata: { ...generation,
      requestId: request._id, runId: run._id, projectId: request.projectId, assessment: assembled.assessment,
      wholeRunInput: { sha256: inputSha256, provenanceSha256: canonicalJsonSha256(provenance), atif: evidence, provenance } } };
    const reference = await uploadAssessment(ctx, `${assessmentId}/result.json.gz`, result, generation.taxonomyRevisionId);
    const entry: TaxonomyAssessmentHistoryEntry = { ...generation, assessedAt: new Date(), outcome: "completed", inputSha256, result: reference };
    await publishAssessment(ctx, request, entry, 3);
    run.taxonomyAssessmentHistory!.push(entry);
    run.taxonomyEvaluation = reference;
    delete run.taxonomyAssessmentCheckpoint;
    return result;
  }
  return { assess, executions, atif, request, ctx, save, blobs, storage, crashOn: (id?: string) => { crashOn = id; } };
}

describe("exact-attempt assessment publication", () => {
  it("reuses one changed-taxonomy sibling and directly preserves its original result across catalogs and report retries", async () => {
    const f = harness();
    const first = await f.assess(catalog("A", [1, 1]), "one");
    const second = await f.assess(catalog("A", [1, 2]), "two");
    const other = catalog("B", [1, 2]);
    const third = await f.assess(other, "three");
    expect(f.executions).toEqual(["e0", "e1", "e1"]);
    expect(f.blobs.size).toBe(3);
    expect(second.metadata.assessment.elements[0]).toEqual({ ...first.metadata.assessment.elements[0], reused: true,
      originContentSha256: f.request.run?.taxonomyAssessmentHistory?.[0].result?.contentSha256 });
    expect(third.metadata.assessment.elements[0]).toEqual(second.metadata.assessment.elements[0]);
    expect(third.results[0]).toEqual(first.results[0]);
    expect(third.metadata.assessment.elements[1].origin.assessmentId).toBe("two");
    // Both earlier and later reports retain their exact catalog and unchanged source envelopes.
    for (const [result, taxonomy] of [[first, catalog("A", [1, 1])], [third, other]] as const) {
      const generated = await generateScopeInteractiveReport({ title: "Test", baselineProfileId: "base-v1", taxonomy,
        members: [{ requestId: "q", run: result.run, state: "completed", result }], comparisonContexts: { "base-v1": {} }, provenance: {} });
      expect(generated.report.evaluations).toHaveLength(2);
    }
    expect(f.executions).toHaveLength(3);
    // Altering the stored origin, even on an otherwise compatible element, invalidates the report.
    const altered = structuredClone(third.metadata);
    altered.assessment.elements[0].origin.assessmentId = "two";
    expect(() => validateAssessmentManifest(altered, third.results, other)).toThrow(/provenance/);
  });

  it("reevaluates changed evidence and resolved models; corrupt candidates are not cache misses", async () => {
    const f = harness();
    const taxonomy = catalog("A", [1, 1]);
    await f.assess(taxonomy, "one");
    await f.assess(taxonomy, "two", "other-model");
    const changed = structuredClone(f.atif);
    changed.steps[0].message = "A different task";
    await f.assess(taxonomy, "three", "other-model", changed);
    expect(f.executions).toEqual(["e0", "e1", "e0", "e1", "e0", "e1"]);
    f.blobs.set("three/result.json.gz", Buffer.from("corrupt"));
    await expect(f.assess(taxonomy, "four", "other-model", changed)).rejects.toThrow(/gzip/);
    expect(f.request.run?.taxonomyAssessmentHistory).toHaveLength(3);
    expect(f.executions).toHaveLength(6);
  });

  it("recovers a matching batch checkpoint and executes only the unfinished element", async () => {
    const f = harness();
    const taxonomy = catalog("A", Array.from({ length: 9 }, () => 1));
    f.crashOn("e8");
    await expect(f.assess(taxonomy, "batch")).rejects.toThrow("interrupted");
    expect(f.request.run?.taxonomyAssessmentHistory).toHaveLength(0);
    expect([...f.blobs.keys()]).toEqual(["batch/work-0.json.gz"]);

    f.crashOn();
    const completed = await f.assess(taxonomy, "batch");
    expect(f.executions).toEqual(taxonomy.elements.map(element => element.id));
    expect(completed.metadata.assessment.elements.every(element => !element.reused)).toBe(true);
    expect(f.request.run?.taxonomyAssessmentCheckpoint).toBeUndefined();
  });

  it("recognizes a redelivered published job by its stable ID without appending or reopening its blob", async () => {
    const f = harness();
    await f.assess(catalog("A", [1]), "one");
    const count = f.storage.openBlobReadStream.mock.calls.length;
    f.request.run!.handlerStatus = { "pp-taxonomy": { status: "done", updatedAt: new Date(), version: 3 } };
    const writes = f.save.mock.calls.length;
    expect(await finishPublishedReplay(f.ctx, f.request, "one", 3)).toBe(true);
    expect(f.save).toHaveBeenCalledTimes(writes);
    expect(f.storage.openBlobReadStream).toHaveBeenCalledTimes(count);
    expect(f.request.run?.taxonomyAssessmentHistory).toHaveLength(1);
  });

  it("rejects a near-limit request before mutation and fences stale owners at publication", async () => {
    const f = harness();
    const entry: TaxonomyAssessmentHistoryEntry = { assessmentId: "first", taxonomyRevisionId: "rev", assessedAt: new Date(),
      outcome: "not-evaluable", reason: "no-atif" };
    const original = { ...f.request, personaInstructions: "x".repeat(2 * 1024 * 1024) };
    await expect(publishAssessment(f.ctx, original, entry, 3)).rejects.toThrow("BSON document limit");
    expect(f.save).not.toHaveBeenCalled();

    f.save.mockResolvedValueOnce({ matchedCount: 0 });
    await expect(publishAssessment(f.ctx, f.request, entry, 3)).rejects.toThrow("claim became stale");
    expect(f.save.mock.calls[0][0]).toMatchObject({ "run._id": "r", "run.taxonomyAssessmentHistory.assessmentId": { $ne: "first" } });
    expect(f.request.run?.taxonomyAssessmentHistory).toEqual([]);
  });
});
