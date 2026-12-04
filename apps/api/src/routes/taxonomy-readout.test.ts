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

  it("rejects oversized populations or a lost acceptance race before queueing work", async () => {
    mockHead({ requests: { entryCount: TAXONOMY_LIMITS.members + 1 } });
    expect((await supertest(server()).post(`${route}/retry${project}`)).status).toBe(413);
    expect(updateOne).not.toHaveBeenCalled();
    mockHead();
    updateOne.mockResolvedValue({ matchedCount: 0 });
    expect((await supertest(server()).post(`${route}/retry${project}`)).status).toBe(409);
  });

  it.each(["json", "markdown"] as const)("downloads only bounded, verified %s as an attachment", async format => {
    const bytes = Buffer.from(format === "json" ? '{"runs":[]}' : "# Readout\n");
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
});
