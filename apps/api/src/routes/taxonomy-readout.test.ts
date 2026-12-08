// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Readable } from "node:stream";
import express from "express";
import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import supertest from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExperimentStore, TAXONOMY_LIMITS, taxonomySha256, type ExperimentDocument } from "shared";
import type { RouteContext } from "../route-context.js";
import { useTestServer } from "../test-server.js";
import { registerTaxonomyReadoutRoutes } from "./taxonomy-readout.js";

describe("typed Taxonome readout routes", () => {
  const app = express();
  const server = useTestServer(app);
  const updateOne = vi.fn();
  const findOne = vi.fn();
  const openBlobReadStream = vi.fn();
  registerTaxonomyReadoutRoutes({
    app, registry: new OpenAPIRegistry(), featureFlagCollection: { findOne },
    experimentCollection: { updateOne }, blobStorage: { openBlobReadStream },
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
    updateOne.mockResolvedValue({ matchedCount: 1 });
    mockHead();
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

  /** Stage two authenticated descriptor levels as they would be published by the winning worker. */
  function multipart() {
    const bytes = Buffer.from('{"members":[\n{"request_id":"🌍"},\n{"request_id":"β"}\n]}');
    const partBytes = 17;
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
});
