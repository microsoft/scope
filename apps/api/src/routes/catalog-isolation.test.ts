// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, it, expect, vi } from "vitest";
import { OpenAPIRegistry, extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import express from "express";
import request from "supertest";
import type { RouteContext } from "../route-context.js";
import { registerSkillsRoutes } from "./skills.js";
import { registerExtensionsRoutes } from "./extensions.js";
import { registerPromptFeaturesRoutes } from "./prompt-features.js";
import { registerCriteriaRoutes } from "./criteria.js";
import { useTestServer } from "../test-server.js";

extendZodWithOpenApi(z);

// ─── In-memory fake collection ───────────────────────────────────────────────
// Models the subset of the Mongo Collection API these catalog routes exercise:
// findOne (incl. $or / $exists), insertOne, updateOne ($set/$unset) and
// find().toArray(). Inserts accumulate so cross-project writes are observable.

function matches(doc: any, filter: any): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$or") {
      if (!(cond as any[]).some((sub) => matches(doc, sub))) return false;
      continue;
    }
    if (cond && typeof cond === "object" && "$exists" in (cond as any)) {
      const has = doc[key] !== undefined;
      if ((cond as any).$exists === true && !has) return false;
      if ((cond as any).$exists === false && has) return false;
      continue;
    }
    if (cond && typeof cond === "object" && "$in" in cond && Array.isArray(cond.$in)) {
      if (!cond.$in.includes(doc[key])) return false;
      continue;
    }
    if (doc[key] !== cond) return false;
  }
  return true;
}

function fakeCollection() {
  const docs: any[] = [];
  return {
    _docs: () => docs,
    findOne: vi.fn(async (filter: any) => docs.find((d) => matches(d, filter)) ?? null),
    insertOne: vi.fn(async (doc: any) => {
      docs.push({ ...doc });
      return { insertedId: doc._id };
    }),
    updateOne: vi.fn(async (filter: any, update: any, options?: { upsert?: boolean }) => {
      let doc = docs.find((d) => matches(d, filter));
      if (!doc && options?.upsert) {
        doc = { ...filter, ...update.$setOnInsert };
        docs.push(doc);
      }
      if (doc) {
        if (update.$set) Object.assign(doc, update.$set);
        if (update.$unset) for (const k of Object.keys(update.$unset)) delete doc[k];
      }
      return { matchedCount: doc ? 1 : 0, modifiedCount: doc ? 1 : 0 };
    }),
    deleteOne: vi.fn(async () => ({ deletedCount: 1 })),
    find: vi.fn((filter: any = {}) => ({
      toArray: async () => docs.filter((d) => matches(d, filter)),
    })),
  } as any;
}

function buildCtx(
  register: (c: RouteContext) => void,
  over: Partial<RouteContext>,
): { app: ReturnType<typeof express>; ctx: RouteContext } {
  const app = express();
  app.use(express.json());
  const registry = new OpenAPIRegistry();

  const ctx = {
    app,
    registry,
    db: {} as any,
    // A skill resolver that succeeds without touching GitHub (POST /skills
    // auto-resolves; failures are non-fatal but we keep it clean here).
    skillResolver: { resolve: vi.fn().mockResolvedValue(undefined) } as any,
    skillRevisionStore: {} as any,
    ...over,
  } as unknown as RouteContext;

  register(ctx);

  app.use(
    (err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(500).json({ error: err.message });
    },
  );
  return { app, ctx };
}

describe("criteria catalog — scoped mutations", () => {
  const criteriaCollection = fakeCollection();
  const { app } = buildCtx(registerCriteriaRoutes, { criteriaCollection });
  const server = useTestServer(app);
  const base = "/api/v1/criteria";

  it("round-trips observations, preserves existing content, and defaults legacy gates", async () => {
    // Same id in the source and destination projects must not interfere.
    const seed = (project: string, criteria: unknown[]) =>
      request(server()).post(`${base}/seed?projectId=${project}`).send({ criteria });
    const obs = {
      id: "dependency_current", prompt: "Is the dependency current?", kind: "observation",
      subject: "iteration", taxonomyElementId: "dimension:dependency-currency", dependsOn: ["baseline"],
    };
    await seed("source", [{ id: obs.id, prompt: "Original gate" }]).expect(200);
    // Forward references within the batch and references to future partial imports are legal.
    await seed("destination", [obs, { id: "baseline", prompt: "Baseline?", kind: "observation", dependsOn: ["future"] }])
      .expect(200, { seeded: 2, errors: [] });
    await seed("destination", [{ id: obs.id, prompt: "Do not replace" }]).expect(200);

    const read = (project: string, id: string) => request(server()).get(`${base}/${id}?projectId=${project}`);
    expect((await read("destination", obs.id).expect(200)).body).toMatchObject(obs);
    expect((await read("destination", "baseline").expect(200)).body).toMatchObject({ kind: "observation", subject: "run" });
    expect((await read("source", obs.id).expect(200)).body).toMatchObject({ prompt: "Original gate", kind: "gate", subject: "iteration" });

    // Revive the actual tombstone, not the would-be gate in the second seed payload.
    await request(server()).delete(`${base}/${obs.id}?projectId=destination`).expect(200);
    await seed("destination", [{ id: obs.id, prompt: "Still not a replacement" }]).expect(200);
    expect((await read("destination", obs.id).expect(200)).body).toMatchObject(obs);

    // A later import that resolves the previously absent parent must validate its reverse edge.
    await seed("destination", [{ id: "future", prompt: "A gate" }]).expect(400);
    await read("destination", "future").expect(404);
  });

  it("preserves omitted taxonomy, accepts reclassification and explicitly unsets it through PUT", async () => {
    const scope = "?projectId=taxonomy-edits";
    const url = `${base}/graded${scope}`;
    const classification = "dimension:idiomatic-use";
    await request(server()).post(`${base}${scope}`).send({
      id: "graded", prompt: "Idiomatic?", kind: "observation", taxonomyElementId: classification,
    }).expect(201);
    const update = (patch: Record<string, unknown>) => request(server()).put(url).send(patch);

    // Clearing must not be conflated with an unrelated edit or persisted as a JSON null.
    expect((await update({ prompt: "Reworded" }).expect(200)).body.taxonomyElementId).toBe(classification);
    await update({ taxonomyElementId: null }).expect(200);
    expect((await request(server()).get(url).expect(200)).body).not.toHaveProperty("taxonomyElementId");
    const reclassified = await update({ taxonomyElementId: "dimension:dependency-currency" }).expect(200);
    expect(reclassified.body.taxonomyElementId).toBe("dimension:dependency-currency");

    // A gate cannot silently retain a classification; the same mutation can remove it.
    await update({ kind: "gate", subject: "iteration" }).expect(400);
    await update({ kind: "gate", subject: "iteration", taxonomyElementId: null }).expect(200);
    const converted = await request(server()).get(url).expect(200);
    expect(converted.body).toMatchObject({ kind: "gate", subject: "iteration" });
    expect(converted.body).not.toHaveProperty("taxonomyElementId");
  });

  it.each([
    { kind: "gate", taxonomyElementId: "dimension:idiomatic-use" },
    { kind: "gate", subject: "run" },
    { kind: "observation", taxonomyElementId: "dimension:unknown" },
    { kind: "observation", dependsOn: ["new_gate"] },
  ])("rejects invalid metadata or edges before inserting any row: %j", async fields => {
    const project = "invalid";
    await request(server()).post(`${base}/seed?projectId=${project}`).send({
      criteria: [{ id: "new_gate", prompt: "Gate" }, { id: "invalid", prompt: "Invalid?", ...fields }],
    }).expect(400);
    expect((await request(server()).get(`${base}?projectId=${project}`).expect(200)).body).toEqual([]);
  });
});

// ─── skills ──────────────────────────────────────────────────────────────────

describe("skills catalog — per-project isolation (migration 026)", () => {
  it("lets the same slug be created in two projects as two distinct docs (no cross-project 409)", async () => {
    const skillCollection = fakeCollection();
    const { app } = buildCtx(registerSkillsRoutes, { skillCollection });

    const body = { source: "acme/tools", skillName: "widget", name: "Widget", origin: "manual" };

    const a = await request(app).post("/api/v1/skills?projectId=proj-a").send(body);
    const b = await request(app).post("/api/v1/skills?projectId=proj-b").send(body);

    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    // Public id stays the human slug in both projects.
    expect(a.body.id).toBe("acme/tools/widget");
    expect(b.body.id).toBe("acme/tools/widget");
    // Responses mask the internal UUID back to the slug — never leak _id.
    expect(a.body._id).toBe("acme/tools/widget");
    expect(b.body._id).toBe("acme/tools/widget");

    const rows = skillCollection._docs();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((d: any) => d.projectId))).toEqual(new Set(["proj-a", "proj-b"]));
    expect(new Set(rows.map((d: any) => d.slug))).toEqual(new Set(["acme/tools/widget"]));
    // Internal _id is a fresh UUID per copy — never the shared slug.
    expect(new Set(rows.map((d: any) => d._id)).size).toBe(2);
    for (const d of rows) expect(d._id).not.toBe(d.slug);
  });

  it("upserts (not 409) on a repeat POST of the same slug within one project", async () => {
    const skillCollection = fakeCollection();
    const { app } = buildCtx(registerSkillsRoutes, { skillCollection });
    const body = { source: "acme/tools", skillName: "widget", name: "Widget", origin: "manual" };

    const first = await request(app).post("/api/v1/skills?projectId=proj-a").send(body);
    const second = await request(app)
      .post("/api/v1/skills?projectId=proj-a")
      .send({ ...body, name: "Widget v2" });

    expect(first.status).toBe(201);
    expect(second.status).toBe(200); // idempotent upsert within the project
    expect(skillCollection._docs()).toHaveLength(1); // no second row
    expect(skillCollection._docs()[0].name).toBe("Widget v2");
  });

  it("scopes every create-time lookup to the request's project", async () => {
    const skillCollection = fakeCollection();
    const { app } = buildCtx(registerSkillsRoutes, { skillCollection });
    await request(app)
      .post("/api/v1/skills?projectId=proj-a")
      .send({ source: "acme/tools", skillName: "widget", name: "Widget", origin: "manual" });

    for (const [filter] of skillCollection.findOne.mock.calls) {
      expect(filter).toHaveProperty("projectId", "proj-a");
    }
  });
});

// ─── extensions ──────────────────────────────────────────────────────────────

describe("extensions catalog — per-project isolation (migration 026)", () => {
  it("lets the same slug be created in two projects as two distinct docs (no cross-project 409)", async () => {
    const extensionCollection = fakeCollection();
    const { app } = buildCtx(registerExtensionsRoutes, { extensionCollection });

    const body = { _id: "acme.widget", publisher: "acme", name: "Widget", origin: "manual" };

    const a = await request(app).post("/api/v1/extensions?projectId=proj-a").send(body);
    const b = await request(app).post("/api/v1/extensions?projectId=proj-b").send(body);

    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(a.body.id).toBe("acme.widget");
    expect(b.body.id).toBe("acme.widget");
    // Responses mask the internal UUID back to the slug — never leak _id.
    expect(a.body._id).toBe("acme.widget");
    expect(b.body._id).toBe("acme.widget");

    const rows = extensionCollection._docs();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((d: any) => d.projectId))).toEqual(new Set(["proj-a", "proj-b"]));
    expect(new Set(rows.map((d: any) => d.slug))).toEqual(new Set(["acme.widget"]));
    expect(new Set(rows.map((d: any) => d._id)).size).toBe(2);
    for (const d of rows) expect(d._id).not.toBe(d.slug);
  });

  it("upserts (not 409) on a repeat POST of the same slug within one project", async () => {
    const extensionCollection = fakeCollection();
    const { app } = buildCtx(registerExtensionsRoutes, { extensionCollection });
    const body = { _id: "acme.widget", publisher: "acme", name: "Widget", origin: "manual" };

    const first = await request(app).post("/api/v1/extensions?projectId=proj-a").send(body);
    const second = await request(app)
      .post("/api/v1/extensions?projectId=proj-a")
      .send({ ...body, name: "Widget v2" });

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(extensionCollection._docs()).toHaveLength(1);
    expect(extensionCollection._docs()[0].name).toBe("Widget v2");
  });
});

// ─── prompt-features ─────────────────────────────────────────────────────────

describe("prompt-features catalog — per-project isolation (migration 026)", () => {
  it("lets the same id be created in two projects (no cross-project 409)", async () => {
    const promptFeatureCollection = fakeCollection();
    const { app } = buildCtx(registerPromptFeaturesRoutes, { promptFeatureCollection });

    const body = { id: "shared_feature", prompt: "does a thing" };

    const a = await request(app).post("/api/v1/prompt-features?projectId=proj-a").send(body);
    const b = await request(app).post("/api/v1/prompt-features?projectId=proj-b").send(body);

    expect(a.status).toBe(201);
    expect(b.status).toBe(201);

    const rows = promptFeatureCollection._docs();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((d: any) => d.projectId))).toEqual(new Set(["proj-a", "proj-b"]));
    expect(rows.every((d: any) => d.id === "shared_feature")).toBe(true);
  });

  it("still returns 409 for a duplicate id WITHIN the same project", async () => {
    const promptFeatureCollection = fakeCollection();
    const { app } = buildCtx(registerPromptFeaturesRoutes, { promptFeatureCollection });
    const body = { id: "dup_feature", prompt: "x" };

    const first = await request(app).post("/api/v1/prompt-features?projectId=proj-a").send(body);
    const dup = await request(app).post("/api/v1/prompt-features?projectId=proj-a").send(body);
    // A different project is unaffected by proj-a's existing id.
    const other = await request(app).post("/api/v1/prompt-features?projectId=proj-b").send(body);

    expect(first.status).toBe(201);
    expect(dup.status).toBe(409);
    expect(other.status).toBe(201);
    expect(promptFeatureCollection._docs()).toHaveLength(2);
  });
});

// ─── §16 — never a global, slug-only action on a project-scoped entity ────────
// Every by-id get/edit/soft-delete must be scoped by (slug, projectId). Missing
// projectId → 400 (no silent global resolve); a same-slug row in another project
// is never read or mutated by a scoped call.

describe("skills by-id resolution — project-scoped (§16)", () => {
  function seedTwoProjects() {
    const skillCollection = fakeCollection();
    skillCollection.insertOne({
      _id: "uuid-a", slug: "acme/tools/widget", projectId: "proj-a",
      source: "acme/tools", skillName: "widget", name: "A", origin: "manual",
    });
    skillCollection.insertOne({
      _id: "uuid-b", slug: "acme/tools/widget", projectId: "proj-b",
      source: "acme/tools", skillName: "widget", name: "B", origin: "manual",
    });
    const { app } = buildCtx(registerSkillsRoutes, {
      skillCollection,
      skillRevisionStore: { deleteBySkill: vi.fn() } as any,
    });
    return { app, skillCollection };
  }

  it("400s a by-id GET with no projectId (never a global slug-only read)", async () => {
    const { app } = seedTwoProjects();
    const res = await request(app).get("/api/v1/skills/acme/tools/widget");
    expect(res.status).toBe(400);
  });

  it("resolves the same slug to the requested project's row", async () => {
    const { app } = seedTwoProjects();
    const a = await request(app).get("/api/v1/skills/acme/tools/widget?projectId=proj-a");
    const b = await request(app).get("/api/v1/skills/acme/tools/widget?projectId=proj-b");
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.name).toBe("A");
    expect(b.body.name).toBe("B");
  });

  it("soft-deletes only the requested project's row, never the other project's", async () => {
    const { app, skillCollection } = seedTwoProjects();
    const del = await request(app).delete("/api/v1/skills/acme/tools/widget?projectId=proj-a");
    expect(del.status).toBe(204);
    const [rowA, rowB] = skillCollection._docs();
    expect(rowA.deletedAt).toBeInstanceOf(Date); // proj-a soft-deleted
    expect(rowB.deletedAt).toBeUndefined(); // proj-b untouched
  });

  it("400s a by-id DELETE with no projectId", async () => {
    const { app, skillCollection } = seedTwoProjects();
    const res = await request(app).delete("/api/v1/skills/acme/tools/widget");
    expect(res.status).toBe(400);
    for (const d of skillCollection._docs()) expect(d.deletedAt).toBeUndefined();
  });
});

describe("extensions by-id resolution — project-scoped (§16)", () => {
  function seedTwoProjects() {
    const extensionCollection = fakeCollection();
    extensionCollection.insertOne({
      _id: "uuid-a", slug: "acme.widget", projectId: "proj-a",
      publisher: "acme", name: "A", origin: "manual",
    });
    extensionCollection.insertOne({
      _id: "uuid-b", slug: "acme.widget", projectId: "proj-b",
      publisher: "acme", name: "B", origin: "manual",
    });
    const { app } = buildCtx(registerExtensionsRoutes, { extensionCollection });
    return { app, extensionCollection };
  }

  it("400s a by-id GET with no projectId", async () => {
    const { app } = seedTwoProjects();
    const res = await request(app).get("/api/v1/extensions/acme.widget");
    expect(res.status).toBe(400);
  });

  it("resolves the same slug to the requested project's row", async () => {
    const { app } = seedTwoProjects();
    const a = await request(app).get("/api/v1/extensions/acme.widget?projectId=proj-a");
    const b = await request(app).get("/api/v1/extensions/acme.widget?projectId=proj-b");
    expect(a.body.name).toBe("A");
    expect(b.body.name).toBe("B");
  });

  it("soft-deletes only the requested project's row", async () => {
    const { app, extensionCollection } = seedTwoProjects();
    const del = await request(app).delete("/api/v1/extensions/acme.widget?projectId=proj-a");
    expect(del.status).toBe(204);
    const [rowA, rowB] = extensionCollection._docs();
    expect(rowA.deletedAt).toBeInstanceOf(Date);
    expect(rowB.deletedAt).toBeUndefined();
  });
});

describe("prompt-features by-id resolution — project-scoped (§16)", () => {
  function seedTwoProjects() {
    const promptFeatureCollection = fakeCollection();
    promptFeatureCollection.insertOne({ id: "shared_feature", projectId: "proj-a", prompt: "A" });
    promptFeatureCollection.insertOne({ id: "shared_feature", projectId: "proj-b", prompt: "B" });
    const { app } = buildCtx(registerPromptFeaturesRoutes, { promptFeatureCollection });
    return { app, promptFeatureCollection };
  }

  it("400s by-id GET/PUT/DELETE with no projectId", async () => {
    const { app } = seedTwoProjects();
    expect((await request(app).get("/api/v1/prompt-features/shared_feature")).status).toBe(400);
    expect((await request(app).put("/api/v1/prompt-features/shared_feature").send({ prompt: "x" })).status).toBe(400);
    expect((await request(app).delete("/api/v1/prompt-features/shared_feature")).status).toBe(400);
  });

  it("updates only the requested project's row, never the other project's", async () => {
    const { app, promptFeatureCollection } = seedTwoProjects();
    const res = await request(app)
      .put("/api/v1/prompt-features/shared_feature?projectId=proj-a")
      .send({ prompt: "A2" });
    expect(res.status).toBe(200);
    const rows = promptFeatureCollection._docs();
    expect(rows.find((d: any) => d.projectId === "proj-a").prompt).toBe("A2");
    expect(rows.find((d: any) => d.projectId === "proj-b").prompt).toBe("B"); // untouched
  });

  it("soft-deletes only the requested project's row", async () => {
    const { app, promptFeatureCollection } = seedTwoProjects();
    const del = await request(app).delete("/api/v1/prompt-features/shared_feature?projectId=proj-a");
    expect(del.status).toBe(200);
    const rows = promptFeatureCollection._docs();
    expect(rows.find((d: any) => d.projectId === "proj-a").deletedAt).toBeInstanceOf(Date);
    expect(rows.find((d: any) => d.projectId === "proj-b").deletedAt).toBeUndefined();
  });
});
