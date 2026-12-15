// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import express from "express";
import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { afterEach, expect, it, vi } from "vitest";
import { ExperimentStore, TaxonomyPartsSummarySchema, taxonomySha256, type ExperimentDocument } from "shared";
import { createHandlerRegistry, generateTaxonomyReport, normalizeTaxonomyDocuments } from "taxonomy-engine";
import { writeTaxonomyParts } from "../../../workers/readout/src/taxonomy-part-writer.js";
import type { RouteContext } from "../route-context.js";
import { useTestServer } from "../test-server.js";
import { registerTaxonomyReadoutRoutes } from "./taxonomy-readout.js";

afterEach(() => vi.restoreAllMocks());
const app = express();
const server = useTestServer(app);

it("reassembles the complete shared report through verified fragments without promising streaming aggregation", async () => {
  const element = { id: "behavior", label: "Behavior", implementation: { type: "prompt", prompt: "Unused" },
    output: { evidence_roles: { step: { type: "atif.step", description: "Grounded step" } } } };
  const taxonomy = normalizeTaxonomyDocuments({ schema_version: "scope/taxonomy/v1", id: "catalog", version: "1.0.0",
    surfaces: [], elements: [element] }, [element], { handlers: createHandlerRegistry() });
  const output = await generateTaxonomyReport({ taxonomy, members: [{
    requestId: "request", run: { id: "run", scenario: { id: "task", label: "Task" },
      profile: { id: "profile", label: "Profile" } }, state: "not-evaluable", reason: "no-atif",
  }] });
  const blobs = new Map<string, Buffer>();
  const storage = {
    uploadJsonStream: async (path: string, stream: Readable) => { blobs.set(path, await buffer(stream)); return path; },
    uploadText: async (path: string, text: string) => { blobs.set(path, Buffer.from(text)); return path; },
    openBlobReadStream: async (path: string) => ({ body: Readable.from([blobs.get(path)!]) }),
  };
  async function* content() { yield Buffer.from(output.json); }
  // Small transport fragments exercise boundaries without introducing a scale/report-builder requirement.
  const ref = { ...await writeTaxonomyParts(storage, "root", "generation", 1, content(), async () => {},
    { partBytes: 37, partsPerGroup: 3 }), status: "done", updatedAt: new Date(),
    experimentExecutionId: "execution", taxonomyRevisionId: "revision", vectorFingerprint: "vector",
    markdownUrl: "root/readout.md", markdownIntegrity: { sizeBytes: Buffer.byteLength(output.markdown),
      sha256: taxonomySha256(Buffer.from(output.markdown)) } };
  blobs.set(ref.markdownUrl, Buffer.from(output.markdown));
  const experiment = { _id: "exp", projectId: "project", execution: {
    experimentExecutionId: "execution", taxonomy: { taxonomyRevisionId: "revision" }, vectorFingerprint: "vector",
    requests: { entryCount: 1 }, taxonomyReadout: ref,
  } } as ExperimentDocument;
  vi.spyOn(ExperimentStore.prototype, "get").mockImplementation(async (projectId, id) =>
    projectId === "project" && id === "exp" ? experiment : null);
  registerTaxonomyReadoutRoutes({ app, registry: new OpenAPIRegistry(), blobStorage: storage,
    featureFlagCollection: { findOne: async () => ({ enabled: true }) } } as unknown as RouteContext);
  const address = server().address();
  if (!address || typeof address === "string") throw new Error("No test port");
  const route = `http://127.0.0.1:${address.port}/api/v1/experiments/exp/taxonomy-readout`;
  const response = await fetch(`${route}/json?projectId=project`);
  expect(response.status).toBe(200);
  const index = TaxonomyPartsSummarySchema.parse(await response.json());
  expect(index.memberCount).toBe(1);
  expect(Number(response.headers.get("X-Taxonome-Parts"))).toBe(index.partCount);
  const parts: Buffer[] = [];
  for (let part = 0; part < index.partCount; part++) {
    const response = await fetch(`${route}/json?projectId=project&part=${part}&generation=${index.generation}`);
    expect(response.status).toBe(200);
    parts.push(Buffer.from(await response.arrayBuffer()));
  }
  const bytes = Buffer.concat(parts);
  expect(bytes.toString()).toBe(output.json);
  expect(bytes.length).toBe(index.totalBytes);
  expect(taxonomySha256(bytes)).toBe(index.sha256);
  expect(await (await fetch(`${route}/markdown?projectId=project`)).text()).toBe(output.markdown);
  expect((await fetch(`${route}/json?projectId=project&part=0&generation=stale`)).status).toBe(409);
});
