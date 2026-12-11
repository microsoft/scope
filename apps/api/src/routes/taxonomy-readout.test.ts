// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Readable } from "node:stream";
import express from "express";
import { OpenAPIRegistry, OpenApiGeneratorV31 } from "@asteasolutions/zod-to-openapi";
import supertest from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExperimentStore, TAXONOMY_LIMITS, taxonomySha256, type ExperimentDocument } from "shared";
import { buildInteractiveReport, createHandlerRegistry, normalizeTaxonomyDocuments } from "taxonomy-engine";
import type { RouteContext } from "../route-context.js";
import { useTestServer } from "../test-server.js";
import { registerTaxonomyReadoutRoutes } from "./taxonomy-readout.js";

describe("typed Taxonome readout routes", () => {
  const app = express();
  const server = useTestServer(app);
  const updateOne = vi.fn();
  const findOne = vi.fn();
  const archived = vi.fn();
  const openBlobReadStream = vi.fn();
  const registry = new OpenAPIRegistry();
  registerTaxonomyReadoutRoutes({
    app, registry, featureFlagCollection: { findOne },
    experimentCollection: { updateOne }, experimentExecutionsCollection: { findOne: archived }, blobStorage: { openBlobReadStream },
  } as unknown as RouteContext);
  const route = "/api/v1/experiments/exp/taxonomy-readout";
  const project = "?projectId=project";
  const execution = { experimentExecutionId: "exec", version: 5, vectorFingerprint: "vector",
    taxonomy: { taxonomyRevisionId: "rev" }, requests: { entryCount: 2 } };
  const mockHead = (overrides = {}) => vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue({
    _id: "exp", projectId: "project", execution: { ...execution, ...overrides },
  } as ExperimentDocument);

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    findOne.mockResolvedValue({ enabled: true });
    archived.mockResolvedValue(null);
    updateOne.mockResolvedValue({ matchedCount: 1 });
    mockHead();
  });

  it("documents complete documents, multipart indexes and byte fragments instead of index-only JSON", () => {
    const document = new OpenApiGeneratorV31(registry.definitions).generateDocument({
      openapi: "3.1.0", info: { title: "Test", version: "1" },
    });
    const response = document.paths["/api/v1/experiments/{id}/taxonomy-readout/interactive/json"]
      ?.get?.responses["200"];
    expect(response).toMatchObject({ content: {
      "application/json": { schema: { anyOf: expect.arrayContaining([
        { $ref: "#/components/schemas/TaxonomeInteractiveDocument" },
        expect.objectContaining({ type: "object", properties: expect.objectContaining({
          schemaVersion: { type: "string", enum: ["scope/taxonomy-readout-parts/v1"] },
        }) }),
      ]) } },
      "application/octet-stream": { schema: { type: "string", format: "binary" } },
    } });
  });

  it.each(["processing", "done"])("lets clients regenerate a legacy %s readout without mutating it on GET", async status => {
    mockHead({ taxonomyReadout: {
      status, experimentExecutionId: "exec", taxonomyRevisionId: "rev", updatedAt: new Date(0),
      jsonUrl: "legacy-json", markdownUrl: "legacy-markdown",
    } });
    const response = await supertest(server()).get(route + project);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: "failed", error: expect.stringMatching(/regenerate/i) });
    expect(response.body).not.toHaveProperty("jsonUrl");
    expect(updateOne).not.toHaveBeenCalled();
  });

  it("returns 202 only after accepting the exact durable job, without loading the vector or any blobs", async () => {
    const read = vi.spyOn(ExperimentStore.prototype, "readExecutionRequests");
    const response = await supertest(server()).post(`${route}/retry${project}`);
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ status: "processing", experimentExecutionId: "exec" });
    expect(response.body).not.toHaveProperty("claimToken");
    expect(updateOne).toHaveBeenCalledWith(expect.objectContaining({
      _id: "exp", projectId: "project", "execution.version": 5, "execution.experimentExecutionId": "exec",
      "execution.vectorFingerprint": "vector", "execution.taxonomy.taxonomyRevisionId": "rev",
      "execution.frozenAt": { $exists: false }, "execution.rollover": { $exists: false },
    }), expect.objectContaining({ $set: expect.objectContaining({ "execution.taxonomyReadout": expect.objectContaining({
      status: "processing", vectorFingerprint: "vector", claimToken: expect.any(String),
    }) }) }));
    expect(read).not.toHaveBeenCalled();
    expect(openBlobReadStream).not.toHaveBeenCalled();
  });

  it("accepts the native population without hydration, but rejects out-of-domain counts and lost races", async () => {
    mockHead({ requests: { entryCount: 250_000 } });
    expect((await supertest(server()).post(`${route}/retry${project}`)).status).toBe(202);
    expect(openBlobReadStream).not.toHaveBeenCalled();
    updateOne.mockClear();
    mockHead({ requests: { entryCount: TAXONOMY_LIMITS.members + 1 } });
    expect((await supertest(server()).post(`${route}/retry${project}`)).status).toBe(413);
    expect(updateOne).not.toHaveBeenCalled();
    mockHead();
    updateOne.mockResolvedValue({ matchedCount: 0 });
    expect((await supertest(server()).post(`${route}/retry${project}`)).status).toBe(409);
  });

  it.each(["json", "markdown"] as const)("downloads only bounded, verified %s as an attachment", async format => {
    const bytes = Buffer.from(format === "json" ? '{"schema_version":"scope/taxonomy-readout/v1","members":[]}' : "# Readout\n");
    const ref = {
      status: "done", experimentExecutionId: "exec", taxonomyRevisionId: "rev", vectorFingerprint: "vector",
      [`${format}Url`]: "blob", [`${format}Integrity`]: { sizeBytes: bytes.length, sha256: taxonomySha256(bytes) },
    };
    mockHead({ taxonomyReadout: ref });
    openBlobReadStream.mockImplementation(async () => ({ body: Readable.from([bytes]) }));
    const url = `${route}/${format}${project}`;
    const ok = await supertest(server()).get(url);
    expect(ok.status).toBe(200);
    expect(ok.headers["content-disposition"]).toMatch(/^attachment;/);
    expect(ok.headers["x-content-type-options"]).toBe("nosniff");

    // Neither a valid prefix with extra bytes nor a same-length substitution may be sent.
    openBlobReadStream.mockImplementation(async () => ({ body: Readable.from([bytes, Buffer.from("extra")]) }));
    expect((await supertest(server()).get(url)).status).toBe(413);
    openBlobReadStream.mockImplementation(async () => ({ body: Readable.from([Buffer.alloc(bytes.length)]) }));
    expect((await supertest(server()).get(url)).status).toBe(409);
    mockHead({ taxonomyReadout: { ...ref, experimentExecutionId: "old" } });
    expect((await supertest(server()).get(url)).status).toBe(404);
  });

  it("pins complete single-file JSON to execution and generation and hides private storage references", async () => {
    const bytes = Buffer.from('{"schema_version":"taxonome/interactive-report/v1"}');
    const integrity = { sizeBytes: bytes.length, sha256: taxonomySha256(bytes) };
    const interactive = { status: "done", schemaVersion: "taxonome/interactive-report/v1", generation: "complete-g",
      memberCount: 2, contentIntegrity: integrity, jsonUrl: "private-complete", jsonIntegrity: integrity };
    mockHead({ taxonomyReadout: { status: "done", experimentExecutionId: "exec", taxonomyRevisionId: "rev",
      vectorFingerprint: "vector", updatedAt: new Date(), jsonIntegrity: integrity, markdownIntegrity: integrity,
      // Summary transport can independently be multipart; complete transport must not inherit it.
      jsonGeneration: "summary-g", partCount: 7, interactive } });
    const status = await supertest(server()).get(route + project);
    expect(status.body.interactive).toMatchObject({ generation: "complete-g", contentIntegrity: integrity });
    expect(status.body.interactive).not.toHaveProperty("jsonUrl");
    expect(status.body.interactive).not.toHaveProperty("jsonIntegrity");
    openBlobReadStream.mockImplementation(async () => ({ body: Readable.from([bytes]) }));
    const url = `${route}/interactive/json${project}&executionId=exec&generation=complete-g&taxonomyRevisionId=rev`;
    const response = await supertest(server()).get(url);
    expect(response.status).toBe(200);
    expect(response.body.schema_version).toBe("taxonome/interactive-report/v1");
    expect(openBlobReadStream).toHaveBeenLastCalledWith("private-complete", expect.any(AbortSignal));
    openBlobReadStream.mockClear();
    expect((await supertest(server()).get(url.replace("complete-g", "stale"))).status).toBe(409);
    expect((await supertest(server()).get(url.replace("executionId=exec", "executionId=old"))).status).toBe(409);
    expect(openBlobReadStream).not.toHaveBeenCalled();
    openBlobReadStream.mockImplementation(async () => ({ body: Readable.from([Buffer.alloc(bytes.length)]) }));
    expect((await supertest(server()).get(url)).status).toBe(409);
  });

  it("serves the archived summary and complete generation without substituting current bytes", async () => {
    const bytes = Buffer.from('{"schema_version":"taxonome/interactive-report/v1"}');
    const integrity = { sizeBytes: bytes.length, sha256: taxonomySha256(bytes) };
    const ref = { experimentExecutionId: "archived", taxonomyRevisionId: "prior-taxonomy", vectorFingerprint: "old-vector",
      status: "done", updatedAt: new Date(), jsonUrl: "old-summary", jsonIntegrity: integrity,
      markdownUrl: "old-markdown", markdownIntegrity: integrity, interactive: { status: "done",
        schemaVersion: "taxonome/interactive-report/v1", generation: "old-generation", memberCount: 1,
        contentIntegrity: integrity, jsonUrl: "old-interactive", jsonIntegrity: integrity } };
    archived.mockImplementation(async (filter: { _id: string; projectId: string; experimentId: string }) =>
      filter._id === "archived" && filter.projectId === "project" && filter.experimentId === "exp"
      ? { experimentExecutionId: "archived", requests: { entryCount: 1 },
        vectorFingerprint: "old-vector", taxonomy: { taxonomyRevisionId: "prior-taxonomy" }, taxonomyReadout: ref } : null);
    openBlobReadStream.mockImplementation(async () => ({ body: Readable.from([bytes]) }));
    const query = `${project}&executionId=archived`;
    expect((await supertest(server()).get(route + query)).body.experimentExecutionId).toBe("archived");
    for (const [path, url] of [["json", "old-summary"], ["markdown", "old-markdown"], ["interactive/json", "old-interactive"]]) {
      const selected = path === "interactive/json" ? "&generation=old-generation&taxonomyRevisionId=prior-taxonomy" : "";
      expect((await supertest(server()).get(`${route}/${path}${query}${selected}`)).status).toBe(200);
      expect(openBlobReadStream).toHaveBeenLastCalledWith(url, expect.any(AbortSignal));
    }
    expect((await supertest(server()).get(`${route}/json?projectId=foreign&executionId=archived`)).status).toBe(404);
  });

  /** Stage two authenticated descriptor levels as they would be published by the winning worker. */
  function multipart(bytes = Buffer.from('{"members":[\n{"request_id":"🌍"},\n{"request_id":"β"}\n]}'), partBytes = 17) {
    const blobs = new Map<string, Buffer>();
    const integrity = (b: Buffer) => ({ sizeBytes: b.length, sha256: taxonomySha256(b) });
    const descriptors = [];
    for (let offset = 0; offset < bytes.length; offset += partBytes) {
      const b = bytes.subarray(offset, offset + partBytes);
      blobs.set(descriptors.length ? `root/parts/${descriptors.length}.bin` : "root/readout.json", b);
      descriptors.push(integrity(b));
    }
    const summary = { schemaVersion: "scope/taxonomy-readout-parts/v1", generation: "g1", totalBytes: bytes.length,
      partCount: descriptors.length, memberCount: execution.requests.entryCount, sha256: taxonomySha256(bytes) };
    const groups = [];
    for (let i = 0; i < descriptors.length; i += 2) {
      const group = Buffer.from(JSON.stringify({ generation: "g1", firstPart: i, parts: descriptors.slice(i, i + 2) }));
      blobs.set(`root/indexes/${i / 2}.json`, group);
      groups.push(integrity(group));
    }
    const root = Buffer.from(JSON.stringify({ ...summary, partBytes, partsPerGroup: 2, groups }));
    const ref = { status: "done", updatedAt: new Date(), experimentExecutionId: "exec", taxonomyRevisionId: "rev", vectorFingerprint: "vector",
      jsonGeneration: "g1", partCount: descriptors.length, jsonUrl: "root/readout-index.json", jsonIntegrity: integrity(root),
      markdownUrl: "preview.md", markdownIntegrity: integrity(Buffer.from("preview")) };
    blobs.set(ref.jsonUrl, root);
    mockHead({ taxonomyReadout: ref });
    openBlobReadStream.mockImplementation(async (url: string) => ({ body: Readable.from([blobs.get(url)!]) }));
    return { bytes, blobs, summary, ref };
  }

  it("serves a constant-size public index and exact byte fragments via verified direct page lookup", async () => {
    const { bytes, summary } = multipart();
    const url = `${route}/json${project}`;
    const status = await supertest(server()).get(route + project);
    expect(status.body.partCount).toBe(summary.partCount);
    expect(status.body).not.toHaveProperty("jsonGeneration");
    const index = await supertest(server()).get(url);
    expect(index.status).toBe(200);
    expect(index.headers["x-taxonome-parts"]).toBe(String(summary.partCount));
    expect(index.body).toEqual(summary);
    const fragments: Buffer[] = [];
    for (let part = 0; part < summary.partCount; part++) {
      openBlobReadStream.mockClear();
      const response = await supertest(server()).get(`${url}&part=${part}&generation=g1`);
      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toMatch(/^application\/octet-stream/);
      expect(openBlobReadStream.mock.calls.map(([path]) => path)).toEqual([
        "root/readout-index.json", `root/indexes/${Math.floor(part / 2)}.json`, !part ? "root/readout.json" : `root/parts/${part}.bin`,
      ]);
      fragments.push(response.body as Buffer);
    }
    expect(Buffer.concat(fragments)).toEqual(bytes);
  });

  it("uses the same verified part transport for a separately pinned complete artifact", async () => {
    const { bytes, blobs, summary, ref } = multipart();
    mockHead({ taxonomyReadout: { ...ref, interactive: {
      status: "done", schemaVersion: "taxonome/interactive-report/v1", generation: "g1", memberCount: 2,
      contentIntegrity: { sizeBytes: bytes.length, sha256: taxonomySha256(bytes) },
      jsonUrl: ref.jsonUrl, jsonIntegrity: ref.jsonIntegrity, jsonGeneration: ref.jsonGeneration, partCount: ref.partCount,
    } } });
    const url = `${route}/interactive/json${project}&executionId=exec&taxonomyRevisionId=rev&generation=g1`;
    const index = await supertest(server()).get(url);
    expect(index.status).toBe(200);
    expect(index.body).toEqual(summary);
    expect(index.headers["x-taxonome-parts"]).toBe(String(summary.partCount));
    const part = await supertest(server()).get(`${url}&part=0`);
    expect(part.status).toBe(200);
    expect(part.headers["content-type"]).toContain("application/octet-stream");
    blobs.set("root/readout.json", Buffer.alloc(blobs.get("root/readout.json")!.length));
    expect((await supertest(server()).get(`${url}&part=0`)).status).toBe(409);
  });

  it("rejects stale generations, bad selectors, and corrupt bytes at each level before sending any attachment", async () => {
    const { summary } = multipart();
    const url = `${route}/json${project}`;
    for (const [selectors, expected] of [["part=0", 400], ["generation=g1", 400], ["part=-1&generation=g1", 400],
      ["part=0&generation=old", 409], [`part=${summary.partCount}&generation=g1`, 416]] as const) {
      expect((await supertest(server()).get(`${url}&${selectors}`)).status).toBe(expected);
    }
    for (const path of ["root/readout-index.json", "root/indexes/0.json", "root/readout.json"]) {
      const { blobs } = multipart();
      blobs.set(path, Buffer.alloc(blobs.get(path)!.length));
      const response = await supertest(server()).get(`${url}&part=0&generation=g1`);
      expect(response.status).toBe(409);
      expect(response.headers["content-disposition"]).toBeUndefined();
    }
    const { ref } = multipart();
    mockHead({ taxonomyReadout: { ...ref, status: "processing" } });
    expect((await supertest(server()).get(`${url}&part=0&generation=g1`)).status).toBe(409);
  });

  /** Stage a previously published execution without modifying the live Experiment. */
  function archivedReadout(ref: NonNullable<ExperimentDocument["execution"]["taxonomyReadout"]>) {
    const now = new Date(0);
    const taxonomy = { taxonomyRevisionId: "rev", ref: "catalog@r1", contentSha256: "a".repeat(64) };
    const doc = {
      _id: "previous", experimentExecutionId: "previous", projectId: "project", experimentId: "exp",
      attemptNumber: 1, version: 1, storageProfileVersion: "cosmos-mongo-2mb-v1", archivedAt: now,
      taxonomyReadout: { ...ref, experimentExecutionId: "previous" }, vectorFingerprint: "vector", taxonomy,
      createdAt: now, updatedAt: now, handlerSummary: {}, blocking: [],
      requests: { storage: "inline", entryCount: 2, payloadFingerprint: "f", payloadVersion: 1,
        entries: ["a", "b"].map(id => ({ requestId: id, runId: id, dependencies: [], blockers: [] })) },
      revision: { experimentRevisionId: "revision-1", revisionNumber: 1, memberCount: 2,
        membershipFingerprint: "m", definitionFingerprint: "d", createdAt: now, taxonomy },
    };
    archived.mockImplementation(async (filter: Record<string, unknown>) => filter.projectId === doc.projectId &&
      filter.experimentId === doc.experimentId && filter._id === doc._id && filter.experimentExecutionId === doc._id ? doc : null);
  }

  it("reads summary status, exact JSON fragments and Markdown from a past execution, without allowing retries", async () => {
    const { bytes, blobs, ref } = multipart();
    blobs.set("preview.md", Buffer.from("preview"));
    archivedReadout({ ...ref, status: "done" });
    const q = `${project}&executionId=previous`;
    const status = await supertest(server()).get(route + q).expect(200);
    expect(status.body.experimentExecutionId).toBe("previous");
    expect(status.body.markdownUrl).toContain("executionId=previous");
    expect((await supertest(server()).get(`${route}/markdown${q}`).expect(200)).text).toBe("preview");
    const part = await supertest(server()).get(`${route}/json${q}&generation=g1&part=0`).expect(200);
    expect(part.body).toEqual(bytes.subarray(0, 17));
    await supertest(server()).post(`${route}/retry${q}`).expect(409);
    expect(updateOne).not.toHaveBeenCalled();

    // Archive data may outlive deletion. An invisible root never permits a history lookup.
    vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue(null);
    archived.mockClear();
    await supertest(server()).get(route + q).expect(404);
    expect(archived).not.toHaveBeenCalled();
  });

  it("exports the exact archived interactive generation as an offline HTML attachment", async () => {
    // Use real engine and worker export contracts, not marker HTML returned by a route stub.
    const element = { id: "seen", label: "Seen", implementation: { type: "prompt", prompt: "Unused" },
      output: { evidence_roles: { step: { type: "atif.step", description: "Recorded step" } } } };
    const taxonomy = normalizeTaxonomyDocuments({ schema_version: "scope/taxonomy/v1", id: "catalog", version: "1.0.0",
      surfaces: [], elements: [element] }, [element], { handlers: createHandlerRegistry() });
    const run = { id: "a", scenario: { id: "task", label: "Task" }, profile: { id: "p", label: "Profile" } };
    const report = buildInteractiveReport({ title: "Archived comparison", taxonomy, results: [], profiles: [run.profile],
      baselineProfileId: "p", members: [{ id: "a", run, input: { kind: "invalid", root: "a", source: "fixture", error: "No ATIF" } }] });
    const bytes = Buffer.from(JSON.stringify(report));
    const { ref, summary, blobs } = multipart(bytes, Math.ceil(bytes.length / 2));
    const contentIntegrity = { sizeBytes: bytes.length, sha256: taxonomySha256(bytes) };
    const artifact = { status: "done" as const, schemaVersion: "taxonome/interactive-report/v1" as const, generation: "g1",
      memberCount: 2, jsonUrl: ref.jsonUrl, jsonIntegrity: ref.jsonIntegrity, jsonGeneration: ref.jsonGeneration,
      partCount: summary.partCount, contentIntegrity };
    archivedReadout({ ...ref, status: "done", interactive: artifact });
    const url = `${route}/interactive/html${project}&executionId=previous&taxonomyRevisionId=rev&generation=g1`;

    const html = await supertest(server()).get(url).expect(200);
    expect(html.headers["content-disposition"]).toContain("attachment;");
    expect(html.headers["content-security-policy"]).toMatch(/^sandbox/);
    expect(html.headers["x-content-type-options"]).toBe("nosniff");
    expect(html.headers["cache-control"]).toContain("no-store");
    const embedded = html.text.match(/id="report-json" type="application\/octet-stream">([^<]+)<\/script>/)?.[1];
    expect(Buffer.from(embedded ?? "", "base64")).toEqual(bytes);

    // The usual single-blob route must embed the same canonical bytes without opening an index.
    const single = { ...artifact, jsonUrl: "one.json", jsonIntegrity: contentIntegrity,
      partCount: undefined, jsonGeneration: undefined };
    blobs.set("one.json", bytes);
    archivedReadout({ ...ref, status: "done", interactive: single });
    openBlobReadStream.mockClear();
    const ordinary = await supertest(server()).get(url).expect(200);
    expect(ordinary.text).toBe(html.text);
    expect(openBlobReadStream.mock.calls.map(([url]) => url)).toEqual(["one.json"]);

    // Reject stale selectors and oversized source declarations before reading any bytes.
    openBlobReadStream.mockClear();
    await supertest(server()).get(url.replace("generation=g1", "generation=later")).expect(409);
    await supertest(server()).get(url.replace("taxonomyRevisionId=rev", "taxonomyRevisionId=other")).expect(409);
    archivedReadout({ ...ref, status: "done", interactive: { ...artifact,
      contentIntegrity: { ...contentIntegrity, sizeBytes: 32 * 1024 * 1024 + 1 } } });
    await supertest(server()).get(url).expect(413);
    expect(openBlobReadStream).not.toHaveBeenCalled();
    archivedReadout({ ...ref, status: "done", interactive: artifact });
    blobs.set("root/readout.json", Buffer.alloc(blobs.get("root/readout.json")!.length));
    expect((await supertest(server()).get(url).expect(409)).headers["content-disposition"]).toBeUndefined();
  });
});
