// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import type { Collection } from "mongodb";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  TaxonomyRootStore, TaxonomyRevisionStore, TaxonomyConflict, type TaxonomyDocument,
  type TaxonomyRevisionDocument, type TaxonomyElementRevisionDocument,
  type PortableTaxonomyDocument, type PortableTaxonomyElementDocument,
} from "shared";
import type { RouteContext } from "../route-context.js";
import { ensureBuiltinTaxonomy, initializeTaxonomyCatalog, seedExistingTaxonomyProjects } from "../taxonomy-builtin-seeder.js";
import { useTestServer } from "../test-server.js";
import { registerProjectsRoutes } from "./projects.js";
import { registerTaxonomyRoutes } from "./taxonomies.js";

type Row = Record<string, unknown>;

/** Match only the Mongo predicates used by the real stores in these tests. */
function matches(doc: Row, filter: Row): boolean {
  return Object.entries(filter).every(([key, value]) => {
    if (key === "$or") return (value as Row[]).some(branch => matches(doc, branch));
    if (value && typeof value === "object") {
      if ("$exists" in value) return (key in doc) === value.$exists;
      if ("$in" in value) return (value.$in as unknown[]).includes(doc[key]);
      if ("$lte" in value) return Number(doc[key]) <= Number(value.$lte);
      throw new Error(`Unsupported test predicate: ${JSON.stringify(value)}`);
    }
    return doc[key] === value;
  });
}

/** Small atomic collection double with the catalog's actual unique constraints. */
function memoryCollection<T extends { _id: string }>(keys: string[]) {
  const rows: Row[] = [];
  function project(row: Row, options?: { projection?: Record<string, number> }) {
    const output = structuredClone(row);
    for (const [k, include] of Object.entries(options?.projection ?? {})) {
      if (!include) delete output[k];
    }
    return output;
  }
  const methods = {
    find: (filter: Row, options?: { projection?: Record<string, number> }) => {
      const docs = rows.filter(row => matches(row, filter)).map(row => project(row, options));
      const cursor = {
        toArray: async () => docs,
        sort: (order: Record<string, number>) => {
          const [key, direction] = Object.entries(order)[0];
          docs.sort((a, b) => direction * (Number(a[key]) - Number(b[key])));
          return cursor;
        },
        limit: () => cursor,
        next: async () => docs[0] ?? null,
        async *[Symbol.asyncIterator]() { yield* docs; },
      };
      return cursor;
    },
    findOne: async (filter: Row, options?: { projection?: Record<string, number> }) => {
      const row = rows.find(row => matches(row, filter));
      return row ? project(row, options) : null;
    },
    insertOne: vi.fn(async (row: Row) => {
      if (rows.some(other => other._id === row._id || keys.every(key => other[key] === row[key]))) {
        throw Object.assign(new Error("duplicate key"), { code: 11000 });
      }
      rows.push(structuredClone(row));
    }),
    updateOne: vi.fn(async (filter: Row, update: { $set?: Row; $unset?: Row }) => {
      const row = rows.find(row => matches(row, filter));
      if (!row) return { matchedCount: 0, modifiedCount: 0 };
      Object.assign(row, structuredClone(update.$set));
      for (const k of Object.keys(update.$unset ?? {})) delete row[k];
      return { matchedCount: 1, modifiedCount: 1 };
    }),
    deleteOne: vi.fn(async (filter: Row) => {
      const index = rows.findIndex(row => matches(row, filter));
      if (index >= 0) rows.splice(index, 1);
    }),
  };
  return { rows, methods, db: methods as unknown as Collection<T> };
}

function fixture() {
  const roots = memoryCollection<TaxonomyDocument>(["projectId", "id"]);
  const elements = memoryCollection<TaxonomyDocument>(["projectId", "id"]);
  const revisions = memoryCollection<TaxonomyRevisionDocument>(["taxonomyId", "revision"]);
  const elementRevisions = memoryCollection<TaxonomyElementRevisionDocument>(["elementId", "revision"]);
  const taxonomyStore = new TaxonomyRootStore(roots.db);
  const taxonomyElementStore = new TaxonomyRootStore(elements.db);
  const stores = {
    taxonomyStore, taxonomyElementStore,
    taxonomyRevisionStore: new TaxonomyRevisionStore<TaxonomyRevisionDocument, TaxonomyDocument, PortableTaxonomyDocument>(
      revisions.db, taxonomyStore, "taxonomyId"),
    taxonomyElementRevisionStore: new TaxonomyRevisionStore<TaxonomyElementRevisionDocument, TaxonomyDocument, PortableTaxonomyElementDocument>(
      elementRevisions.db, taxonomyElementStore, "elementId"),
  };
  return { stores, roots, elements, revisions, elementRevisions };
}

const element = {
  id: "prompt", label: "My prompt", implementation: { type: "prompt", prompt: "Before" },
  preconditions: {}, output: { evidence_roles: {} },
};
const other = { ...element, id: "other", implementation: { type: "deterministic", handler: "sample" } };
const taxonomy = {
  schema_version: "scope/taxonomy/v1", id: "custom", version: "1.0.0", surfaces: [],
  elements: [{ path: "other.yaml" }, { path: "prompt.yaml" }],
};
const bundle = {
  name: "Test", taxonomyYaml: JSON.stringify(taxonomy),
  elements: { "other.yaml": JSON.stringify(other), "prompt.yaml": JSON.stringify(element) },
};

describe("catalog mutation and recovery boundaries", () => {
  let state = fixture();
  let ready = true;
  const app = express();
  app.use(express.json());
  const ctx = {
    app, registry: new OpenAPIRegistry(),
    get taxonomyCatalogReady() { return ready; },
    get taxonomyStore() { return state.stores.taxonomyStore; },
    get taxonomyElementStore() { return state.stores.taxonomyElementStore; },
    get taxonomyRevisionStore() { return state.stores.taxonomyRevisionStore; },
    get taxonomyElementRevisionStore() { return state.stores.taxonomyElementRevisionStore; },
    featureFlagCollection: { findOne: async () => ({ enabled: true }) },
    projectStore: {
      create: vi.fn(async () => ({ _id: "project", name: "New" })),
      get: vi.fn(async () => ({ _id: "project", name: "New" })),
    },
  } as unknown as RouteContext;
  registerTaxonomyRoutes(ctx);
  registerProjectsRoutes(ctx);
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err.message });
  });
  const server = useTestServer(app);
  const postImport = (input: unknown = bundle) =>
    request(server()).post("/api/v1/taxonomies/import?projectId=project").send(input as object);
  const projects = async function* () { yield { _id: "project" }; };

  beforeEach(() => { state = fixture(); ready = true; vi.clearAllMocks(); });

  it("waits for verified index provisioning without touching catalog collections or creating projects", async () => {
    const marker = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ _id: "verified" });
    const scanProjects = vi.fn(projects);
    const startup = {
      ...ctx, db: { collection: () => ({ findOne: marker }) }, projectCollection: { find: scanProjects },
    } as unknown as RouteContext;
    ready = await initializeTaxonomyCatalog(startup);
    expect(ready).toBe(false);
    expect(scanProjects).not.toHaveBeenCalled();
    await postImport().expect(503);
    await request(server()).post("/api/v1/projects").send({ name: "New" }).expect(503);
    expect(ctx.projectStore.create).not.toHaveBeenCalled();
    expect(state.roots.rows).toHaveLength(0);

    // The next startup tick can see the recorded migration and seed the
    // existing project before accepting writes; no GET performs this work.
    ready = await initializeTaxonomyCatalog(startup);
    expect(marker).toHaveBeenLastCalledWith({ file: "044-verify-taxonomy-indexes.ts" }, expect.anything());
    expect(ready).toBe(true);
    const listed = await request(server()).get("/api/v1/taxonomies?projectId=project").expect(200);
    expect(listed.body[0].id).toBe("ax-taxonomy");
  });

  it.each([
    ["invalid taxonomy", { ...bundle, taxonomyYaml: ": [" }, /taxonomy YAML/],
    ["malformed later file", { ...bundle, elements: { ...bundle.elements, "prompt.yaml": "bad: [" } }, /prompt\.yaml/],
    ["invalid later schema", { ...bundle, elements: { ...bundle.elements, "prompt.yaml": "{}" } }, /prompt\.yaml/],
    ["missing later file", { ...bundle, elements: { "other.yaml": bundle.elements["other.yaml"] } }, /Missing element/],
    ["invalid extra file", { ...bundle, elements: { ...bundle.elements, "extra.yaml": "{}" } }, /extra\.yaml/],
    ["duplicate IDs", { ...bundle, elements: { ...bundle.elements, "prompt.yaml": bundle.elements["other.yaml"] } }, /Duplicate element id/],
    ["missing exact ref", { ...bundle, taxonomyYaml: JSON.stringify({ ...taxonomy, elements: [...taxonomy.elements, { ref: "missing@r1" }] }) }, /missing@r1/],
  ] as const)("returns 400 for %s without writing any files", async (_label, payload, expected) => {
    const response = await postImport(payload).expect(400);
    expect(response.body.error).toMatch(expected);
    expect(state.elements.methods.insertOne).not.toHaveBeenCalled();
    expect(state.roots.methods.insertOne).not.toHaveBeenCalled();
  });

  it("detects existing project-scoped IDs before writes; a racing name reservation is compensated", async () => {
    await state.stores.taxonomyElementStore.create({ projectId: "project", id: "prompt", name: "Existing", sourceType: "user" });
    const conflict = await postImport().expect(409);
    expect(conflict.body.error).toMatch(/prompt/);
    expect(state.roots.rows).toHaveLength(0);
    expect(state.elements.rows).toHaveLength(1);

    // The other writer wins the final reservation *after* initial preflight.
    state = fixture();
    const reserve = state.stores.taxonomyElementStore.create.bind(state.stores.taxonomyElementStore);
    vi.spyOn(state.stores.taxonomyElementStore, "create").mockImplementation(async (input, uuid) => {
      if (input.id === "prompt") await reserve({ ...input, name: "Concurrent" });
      return reserve(input, uuid);
    });
    await postImport().expect(409);
    expect(state.roots.rows).toHaveLength(0);
    expect(state.elements.rows.map(row => row.name)).toEqual(["Concurrent"]);
    expect(state.elementRevisions.rows).toHaveLength(0);
  });

  it("recovers a partial import on restart with no duplicate or republished element revisions", async () => {
    vi.spyOn(state.stores.taxonomyStore, "publishRevision").mockRejectedValueOnce(new Error("lost connection"));
    await postImport().expect(500);
    expect((await request(server()).get("/api/v1/taxonomies?projectId=project").expect(200)).body).toEqual([]);
    // Even an exact UUID cannot expose a staged revision before its root publishes.
    const staged = state.revisions.rows[0];
    await request(server()).get(`/api/v1/taxonomy-revisions/${staged._id}`).expect(404);

    // Restart uses the durable intent, not the original client or GET.
    await seedExistingTaxonomyProjects(ctx, projects());
    const replay = await postImport().expect(201);
    expect(replay.body).toMatchObject({ id: "custom", latestRevision: 1 });
    expect(state.elementRevisions.rows.filter(row => row.sourceType === "user")).toHaveLength(2);
    expect(state.revisions.rows.filter(row => row.id === "custom")).toHaveLength(1);
    expect(state.roots.rows.every(row => !row.pendingIntent && !row.pendingWrite)).toBe(true);
  });

  async function promptRequest() {
    const { body: root } = await postImport().expect(201);
    const detail = await request(server()).get(`/api/v1/taxonomies/${root._id}/detail?projectId=project`).expect(200);
    const pinned = detail.body.elements[1];
    const path = `/api/v1/taxonomies/${root._id}/elements/${pinned.root._id}/prompt?projectId=project`;
    const input = {
      expectedTaxonomyRevisionId: root.latestRevisionId,
      expectedElementRevisionId: pinned.revision._id, prompt: "After",
    };
    return { path, input, rootId: root._id as string };
  }

  it("protects the taxonomy head and finishes a partially published prompt edit without a client retry", async () => {
    const { path, input, rootId } = await promptRequest();
    // Interrupt after the element is committed but before its parent is inserted.
    state.revisions.methods.insertOne.mockRejectedValueOnce(new Error("disconnected"));
    await request(server()).post(path).send(input).expect(500);
    expect(state.elementRevisions.rows.filter(row => row.id === "prompt")).toHaveLength(2);
    const competing = await request(server()).post(path).send({ ...input, prompt: "Competitor" }).expect(409);
    expect(competing.body.error).toMatch(/pending edit/);
    const old = await state.stores.taxonomyStore.get(rootId);
    expect(old?.latestRevisionId).toBe(input.expectedTaxonomyRevisionId);

    await seedExistingTaxonomyProjects(ctx, projects());
    const replay = await request(server()).post(path).send(input).expect(200);
    expect(replay.body).toMatchObject({ ref: "custom@r2", elements: [{ ref: "other@r1" }, { ref: "prompt@r2" }] });
    expect(state.revisions.rows.filter(row => row.id === "custom")).toHaveLength(2);
    expect(state.elementRevisions.rows.filter(row => row.id === "prompt")).toHaveLength(2);
    expect((await state.stores.taxonomyStore.get(rootId))?.latestRevisionId).toBe(replay.body._id);
  });

  it("rejects cross-project edits, stale pins, deterministic targets and built-ins without appending", async () => {
    const { path, input } = await promptRequest();
    await request(server()).post(path.replace("projectId=project", "projectId=other")).send(input).expect(404);
    const deterministic = state.elementRevisions.rows.find(row => row.id === "other")!;
    const promptRoot = state.elements.rows.find(row => row.id === "prompt")!;
    const otherPath = path.replace(String(promptRoot._id), String(deterministic.elementId));
    await request(server()).post(otherPath).send({ ...input, expectedElementRevisionId: deterministic._id }).expect(409);
    promptRoot.sourceType = "builtin";
    await request(server()).post(path).send(input).expect(409);
    promptRoot.sourceType = "user";
    await request(server()).post(path).send({ ...input, expectedElementRevisionId: "stale" }).expect(409);
    promptRoot.deletedAt = new Date();
    await request(server()).post(path).send(input).expect(409);
    expect(state.revisions.rows).toHaveLength(1);
    expect(state.elementRevisions.rows).toHaveLength(2);
  });

  it("uses the supplied head for concurrent edits and keeps historical taxonomy pins immutable", async () => {
    const { path, input } = await promptRequest();
    const responses = await Promise.all(["First", "Second"].map(prompt =>
      request(server()).post(path).send({ ...input, prompt })));
    expect(responses.map(res => res.status).sort()).toEqual([200, 409]);
    const historical = await request(server()).get(`/api/v1/taxonomy-revisions/${input.expectedTaxonomyRevisionId}`).expect(200);
    expect(historical.body.elements).toEqual([{ ref: "other@r1" }, { ref: "prompt@r1" }]);
    expect(state.revisions.rows).toHaveLength(2);
    expect(state.elementRevisions.rows.filter(row => row.id === "prompt")).toHaveLength(2);
  });

  it("repairs an interrupted new project's seed without creating a second project", async () => {
    state.elementRevisions.methods.insertOne.mockRejectedValueOnce(new Error("interrupted"));
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const partial = await request(server()).post("/api/v1/projects").send({ name: "New" }).expect(503);
      expect(partial.body.id).toBe("project");
      await request(server()).post("/api/v1/projects/project/restore").expect(200);
      expect(ctx.projectStore.create).toHaveBeenCalledOnce();
      expect(state.revisions.rows).toHaveLength(1);
      expect(state.roots.rows[0]).toMatchObject({ id: "ax-taxonomy", latestRevision: 1 });
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves GETs read-only; seeds new/existing projects, converges concurrent partial seeds at r1", async () => {
    for (const resource of ["taxonomies", "taxonomy-elements"]) {
      expect((await request(server()).get(`/api/v1/${resource}?projectId=project`).expect(200)).body).toEqual([]);
    }
    expect(state.elements.rows).toHaveLength(0);
    expect(state.roots.rows).toHaveLength(0);
    await request(server()).post("/api/v1/projects").send({ name: "New" }).expect(201);
    const seeded = await request(server()).get("/api/v1/taxonomies?projectId=project").expect(200);
    expect(seeded.body).toEqual([expect.objectContaining({ id: "ax-taxonomy", sourceType: "builtin" })]);

    state = fixture();
    state.elementRevisions.methods.insertOne.mockRejectedValueOnce(new Error("interrupted"));
    await expect(ensureBuiltinTaxonomy(ctx, "project")).rejects.toThrow("interrupted");
    // Two API replicas repair the same existing project concurrently.
    await Promise.all([seedExistingTaxonomyProjects(ctx, projects()), seedExistingTaxonomyProjects(ctx, projects())]);
    expect(state.roots.rows).toHaveLength(1);
    expect(state.revisions.rows).toHaveLength(1);
    expect(state.elements.rows.length).toBeGreaterThan(1);
    expect(state.elements.rows.every(row => row.latestRevision === 1)).toBe(true);
    expect(state.elementRevisions.rows).toHaveLength(state.elements.rows.length);
  });

  it("never adopts a user element colliding with an unseeded built-in", async () => {
    await state.stores.taxonomyElementStore.create({ id: "beh-discovered", name: "Mine", projectId: "project", sourceType: "user" });
    await expect(ensureBuiltinTaxonomy(ctx, "project")).rejects.toBeInstanceOf(TaxonomyConflict);
    expect(state.revisions.rows).toHaveLength(0);
  });
});
