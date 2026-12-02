// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import request from "supertest";
import { MongoClient, type Db } from "mongodb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VersionReportTemplates } from "../../../packages/db-migrations/src/migrations/035-version-report-templates.js";
import { ScopeReportTemplateVersions } from "../../../packages/db-migrations/src/migrations/041-scope-report-template-versions.js";
import { SCOPED_VERSIONS } from "../../../packages/db-migrations/src/report-template-identity.js";
import { ReportTemplateStore, type ReportTemplateDocument, type ReportTemplateVersionDocument } from "shared";
import { registerReportTemplatesRoutes } from "./routes/report-templates.js";
import type { RouteContext } from "./route-context.js";

const uri = process.env.EXPERIMENT_TEST_MONGO_URI;
describe.runIf(uri)("scoped template history (disposable native MongoDB)", () => {
  let client: MongoClient;
  let db: Db;
  beforeEach(async () => {
    client = await MongoClient.connect(uri!);
    db = client.db(`test_041_${randomUUID().replaceAll("-", "")}`);
  });
  afterEach(async () => {
    try { await db?.dropDatabase(); } finally { await client?.close(); }
  });

  it("enforces unique root ordinals and retains pins across re-create and contention", async () => {
    await new VersionReportTemplates().up(db);
    await new ScopeReportTemplateVersions().up(db);
    const store = new ReportTemplateStore({ templates: db.collection("report-templates"), versions: db.collection(SCOPED_VERSIONS) });
    const input = { projectId: "p", id: "summary", subject: "run" as const, name: "Summary", userPrompt: "first" };
    const first = await store.create(input);
    await store.create({ ...input, projectId: "q" });
    await store.softDelete("p", "summary");
    const restored = await store.create({ ...input, userPrompt: "restored" });
    expect(restored).toMatchObject({ _id: first._id, currentVersion: 2 });
    expect(await store.getVersion({ projectId: "p", templateId: "summary", versionId: first.currentVersionId }))
      .toMatchObject({ userPrompt: "first" });

    // Both clients validated the same immutable head. Exactly one can advance it.
    const race = await Promise.allSettled(["left", "right"].map(userPrompt =>
      store.update("p", "summary", { userPrompt }, restored.currentVersionId)));
    expect(race.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(await store.listVersions("p", "summary")).toHaveLength(3);
    const versions = db.collection(SCOPED_VERSIONS);
    await expect(versions.insertOne({ templateRootId: first._id, version: 1 }))
      .rejects.toMatchObject({ code: 11000 });
  });

  it.each(["absent", "unique", "nonunique"])("copies an applied 035 with %s legacy index and pins eligible jobs only once", async shape => {
    const root = { projectId: "p", id: "summary", subject: "run", currentVersion: 1,
      currentVersionId: "old-version", contentFingerprint: "old-hash" };
    const roots = db.collection("report-templates");
    await roots.insertOne(root);
    const legacy = db.collection<{ _id: string; version: number }>("report-template-versions");
    if (shape !== "absent") await legacy.createIndex({ templateId: 1, version: -1 }, { unique: shape === "unique" });
    const v1 = { _id: "old-version", projectId: "p", templateId: "summary", version: 1, contentFingerprint: "old-hash" };
    await legacy.insertOne(v1);
    const reports = db.collection("reports");
    await reports.insertMany(["pending", "generating", "completed"].map(status => ({
      status, projectId: "p", templateId: "summary", requestId: "r",
    })));
    await reports.insertOne({ projectId: "p", templateId: "summary", requestId: "r", status: "pending", templateVersionId: "pinned" });
    const migration = new ScopeReportTemplateVersions();
    await migration.up(db);
    // Upgrade replay after a template edit must not rebind the queued reports.
    await legacy.insertOne({ ...v1, _id: "next", version: 2 });
    await roots.updateOne({ id: "summary" }, { $set: { currentVersionId: "next", currentVersion: 2 } });
    await migration.up(db);
    expect(await reports.countDocuments({ templateVersionId: "old-version" })).toBe(2);
    expect(await reports.countDocuments({ templateVersionId: "pinned" })).toBe(1);
    expect(await reports.countDocuments({ templateVersionId: { $exists: false } })).toBe(1);
  });

  it("refuses a silently missing or downgraded target uniqueness policy", async () => {
    await db.collection(SCOPED_VERSIONS).createIndex({ templateRootId: 1, version: -1 });
    await expect(new ScopeReportTemplateVersions().up(db)).rejects.toThrow("lacks the full unique");
  });

  it("distinguishes an omitted trigger/model from explicit clearing and rejects invalid changes atomically", async () => {
    await new VersionReportTemplates().up(db);
    const templates = db.collection<ReportTemplateDocument>("report-templates");
    const versions = db.collection<ReportTemplateVersionDocument>(SCOPED_VERSIONS);
    const models = db.collection<{ _id: string; provider: string; disappearedAt?: Date }>("models");
    await models.insertOne({ _id: "github-copilot:fixture", provider: "github-copilot" });
    const app = express();
    app.use(express.json());
    registerReportTemplatesRoutes({ app, registry: new OpenAPIRegistry(), reportTemplateCollection: templates,
      reportTemplateVersionCollection: versions, modelCollection: models } as RouteContext);
    const path = "/api/v1/report-templates";
    const input = { id: "summary", name: "Summary", subject: "experiment", userPrompt: "Summarize",
      model: "fixture", trigger: { type: "always" } };
    const create = () => request(app).post(path).query({ projectId: "p" }).send(input);
    const put = (patch: object) => request(app).put(`${path}/summary`).query({ projectId: "p" }).send(patch);
    expect((await Promise.all([create(), create()])).map(r => r.status).sort()).toEqual([201, 409]);
    await models.updateOne({ _id: "github-copilot:fixture" }, { $set: { disappearedAt: new Date() } });
    // Historical model is allowed to remain, but can't be newly selected.
    expect((await put({ name: "Rename" }).expect(200)).body).toMatchObject({ model: "fixture", trigger: input.trigger, currentVersion: 1 });
    await put({ model: "fixture" }).expect(400);
    await put({ trigger: { type: "criteria", criteriaIds: ["c"] } }).expect(400);
    expect(await versions.countDocuments()).toBe(1);
    const cleared = await put({ model: null, trigger: null }).expect(200);
    expect(cleared.body.currentVersion).toBe(2);
    expect(cleared.body).not.toHaveProperty("model");
    expect(cleared.body).not.toHaveProperty("trigger");
  });
});
