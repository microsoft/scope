// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import type { Server } from "node:http";
import express from "express";
import { MongoClient } from "mongodb";
import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BlobStorage, TaxonomyRootStore, TaxonomyRevisionStore, loadAuthConfigFromEnv, taxonomyContentSha256,
  taxonomySha256, type RequestDocument, type RunHistoryDocument, type TaxonomyDocument,
  type TaxonomyRevisionDocument, type TaxonomyElementDocument, type TaxonomyElementRevisionDocument,
} from "shared";
import {
  createHandlerRegistry, createInputIdentity, generateTaxonomyReport, normalizePinnedTaxonomy, parseScopeAtif,
} from "taxonomy-engine";
import { createAuthMiddleware } from "../auth/middleware.js";
import type { RouteContext } from "../route-context.js";
import { registerTaxonomyRoutes } from "./taxonomies.js";
import { registerRequestsAtifRoutes } from "./requests/atif.js";
import { registerRequestsTaxonomyEvaluationRoutes } from "./requests/taxonomy-evaluation.js";

const mongoUri = process.env.TAXONOME_REPORT_TEST_MONGO_URI;
const connection = process.env.TAXONOME_REPORT_TEST_STORAGE_CONNECTION_STRING;

// Opt-in real Mongo/Azurite validation. Never touch an application's database, storage or auth configuration.
describe.runIf(Boolean(mongoUri && connection))("isolated Scope-hosted exact report URLs", () => {
  const database = `taxonome-report-test-${randomUUID()}`;
  const projectId = "report-test";
  let mongo: MongoClient;
  let server: Server;
  let base: string;
  let local: Awaited<ReturnType<typeof generateTaxonomyReport>>;

  beforeAll(async () => {
    if (!mongoUri || !connection || new URL(mongoUri).hostname !== "127.0.0.1" ||
        !connection.includes("BlobEndpoint=http://127.0.0.1:")) {
      throw new Error("This test requires explicitly isolated loopback MongoDB and Azurite");
    }
    mongo = new MongoClient(mongoUri);
    await mongo.connect();
    const db = mongo.db(database);
    const roots = db.collection<TaxonomyDocument>("taxonomies");
    const elementRoots = db.collection<TaxonomyElementDocument>("taxonomy-elements");
    const revisions = db.collection<TaxonomyRevisionDocument>("taxonomy-revisions");
    const elementRevisions = db.collection<TaxonomyElementRevisionDocument>("taxonomy-element-revisions");
    const requests = db.collection<RequestDocument>("requests");
    const history = db.collection<RunHistoryDocument>("runs");
    const flags = db.collection("feature-flags");
    const createdAt = new Date();
    const portableElement = { id: "behavior", label: "Behavior", implementation: { type: "prompt" as const, prompt: "Pinned old prompt" },
      preconditions: {}, output: { evidence_roles: { step: { type: "atif.step" as const, description: "Grounded step" } } } };
    const element: TaxonomyElementRevisionDocument = { ...portableElement, _id: "element-r1", elementId: "element",
      projectId, sourceType: "user", revision: 1, ref: "behavior@r1", createdAt,
      contentSha256: taxonomyContentSha256(portableElement) };
    const portable = { schema_version: "scope/taxonomy/v1" as const, id: "catalog", version: "1.0.0",
      surfaces: [{ id: "surface-mcp", label: "MCP" }], elements: [{ ref: element.ref }] };
    const revision: TaxonomyRevisionDocument = { ...portable, _id: "taxonomy-r1", taxonomyId: "taxonomy", projectId,
      sourceType: "user", revision: 1, ref: "catalog@r1", createdAt, contentSha256: taxonomyContentSha256(portable) };
    await roots.insertOne({ _id: "taxonomy", projectId, id: "catalog", name: "Catalog", sourceType: "user",
      revisionCounter: 2, latestRevisionId: "taxonomy-r2", latestRevision: 2, createdAt });
    await elementRoots.insertOne({ _id: "element", projectId, id: "behavior", name: "Behavior", sourceType: "user",
      revisionCounter: 2, latestRevisionId: "element-r2", latestRevision: 2, createdAt });
    await elementRevisions.insertMany([element, { ...element, _id: "element-r2", revision: 2, ref: "behavior@r2",
      implementation: { type: "prompt", prompt: "Newer, unrelated prompt" } }]);
    await revisions.insertMany([revision, { ...revision, _id: "taxonomy-r2", revision: 2, ref: "catalog@r2",
      elements: [{ ref: "behavior@r2" }] }]);
    await flags.insertOne({ key: "taxonome", enabled: true });
    const taxonomy = normalizePinnedTaxonomy(revision, [element], createHandlerRegistry());
    const raw: unknown = JSON.parse(await readFile(new URL("../../../../packages/taxonomy-engine/conformance/trajectory-taxonomy-format/valid/atif-v17.json", import.meta.url), "utf8"));
    const atif = parseScopeAtif(raw);
    const storage = new BlobStorage({ storageAccountName: "devstoreaccount1", storageConnectionString: connection });
    await storage.ensureContainer();
    const atifUrl = await storage.uploadBuffer(`${database}/old.atif.json`, Buffer.from(JSON.stringify(raw)), "application/json");
    const newerUrl = await storage.uploadBuffer(`${database}/new.atif.json`, Buffer.from('{"wrong":"new attempt"}'), "application/json");
    const run = { id: "r1", scenario: { id: "task", label: "Task" }, profile: { id: "profile@r1", label: "Profile" } };
    const result = { run, metadata: { requestId: "q", runId: "r1", experimentId: "exp", taxonomyRevisionId: "taxonomy-r1", taxonomyRef: revision.ref },
      results: [{ schema_version: "scope/taxonomy-evaluation/v1", taxonomy: { id: taxonomy.id, version: taxonomy.version, digest: taxonomy.digest },
        element: { id: "behavior", label: "Behavior" }, input: createInputIdentity(atif, { requestId: "q", runId: "r1" }),
        implementation: { type: "prompt", attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }] },
        status: "succeeded", result: { state: "completed", observed: false } }] };
    const resultBytes = Buffer.from(JSON.stringify(result));
    const resultUrl = await storage.uploadBuffer(`${database}/result.json.gz`, gzipSync(resultBytes), "application/gzip");
    const turn = { iteration: 1, judgeFeedback: "", snapshotUrl: "", passed: true, timestamp: createdAt, atifUrl };
    await requests.insertOne({ _id: "q", projectId, workerType: "test", scenario: { task: "Task", criteria: [] }, createdAt,
      run: { _id: "r2", status: "done", attemptNumber: 2, turns: [{ ...turn, atifUrl: newerUrl }] } });
    await history.insertOne({ _id: "r1", requestId: "q", projectId, status: "done", attemptNumber: 1, turns: [turn],
      taxonomyEvaluation: { taxonomyRevisionId: "taxonomy-r1", url: resultUrl, schemaVersion: "scope/taxonomy-run-result/v1",
        contentSha256: taxonomySha256(resultBytes), sizeBytes: resultBytes.length } });
    const taxonomyStore = new TaxonomyRootStore(roots);
    const taxonomyElementStore = new TaxonomyRootStore(elementRoots);
    const app = express();
    // Existing anonymous configuration, confined to this test's private app and loopback listener.
    const runtime = loadAuthConfigFromEnv({});
    expect(runtime).toBeNull();
    app.use(createAuthMiddleware({ getProvider: () => runtime?.provider ?? null }));
    const ctx = { app, registry: new OpenAPIRegistry(), taxonomyCatalogReady: true,
      featureFlagCollection: flags, requestCollection: requests, runsCollection: history,
      storageConnectionString: connection, storageAccountName: "devstoreaccount1", blobStorage: storage,
      taxonomyStore, taxonomyElementStore, taxonomyRevisionStore: new TaxonomyRevisionStore(revisions, taxonomyStore, "taxonomyId"),
      taxonomyElementRevisionStore: new TaxonomyRevisionStore(elementRevisions, taxonomyElementStore, "elementId"),
    } as unknown as RouteContext;
    registerTaxonomyRoutes(ctx);
    registerRequestsAtifRoutes(ctx);
    registerRequestsTaxonomyEvaluationRoutes(ctx);
    server = await new Promise<Server>(resolve => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server has no TCP address");
    base = `http://127.0.0.1:${address.port}`;
    local = await generateTaxonomyReport({ taxonomy, members: [{ requestId: "q", run, state: "completed", result,
      trajectories: [atifUrl] }], readResource: url => storage.openBlobReadStream(url).then(async ({ body }) => {
        const chunks: Buffer[] = [];
        for await (const chunk of body as AsyncIterable<Buffer>) chunks.push(chunk);
        return Buffer.concat(chunks);
      }) });
  }, 60_000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    if (mongo) {
      await mongo.db(database).dropDatabase();
      await mongo.close();
    }
  });

  it("matches local shared output using real exact-revision and archived-attempt Scope routes with no credentials or AI", async () => {
    const options = {
      taxonomy: { source: `${base}/api/v1/taxonomy-revisions/taxonomy-r1/export`, options: { handlers: createHandlerRegistry() } },
      members: [{ requestId: "q", run: {
        id: "r1", scenario: local.report.members[0].scenario, profile: local.report.members[0].profile,
      }, state: "completed" as const, resultSource: `${base}/api/v1/requests/q/runs/r1/taxonomy-evaluation/json`,
        trajectories: [`${base}/api/v1/requests/q/runs/r1/atif?iteration=1`] }],
    };
    const remote = await generateTaxonomyReport(options);
    expect(remote.json).toBe(local.json);
    expect(remote.markdown).toBe(local.markdown);
    expect(remote.report.groups[0].behaviors[0].coverage.negative).toBe(1);
    expect(remote.report.coverage.total).toBe(1);
    const compressed = await generateTaxonomyReport({ ...options, members: [{
      ...options.members[0], resultSource: `${base}/api/v1/requests/q/runs/r1/taxonomy-evaluation/content`,
    }] });
    expect(compressed.json).toBe(local.json);
    expect(compressed.markdown).toBe(local.markdown);
    await expect(generateTaxonomyReport({ ...options, members: [{ ...options.members[0], requestId: "different" }] }))
      .rejects.toThrow("exact member metadata mismatch");
  });
});
