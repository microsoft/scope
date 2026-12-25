// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import express from "express";
import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import request from "supertest";
import { describe, expect, it } from "vitest";
import type { Collection } from "mongodb";
import type { ReportTemplateDocument, RouteContext } from "../route-context.js";
import { registerReportTemplatesRoutes } from "./report-templates.js";

type UnknownRecord = Record<string, unknown>;

type Update<T> = {
  $set?: Partial<T> & UnknownRecord;
  $unset?: Record<string, unknown>;
};

function matches<T extends UnknownRecord>(doc: T, filter: UnknownRecord): boolean {
  for (const [key, condition] of Object.entries(filter)) {
    const value = doc[key];
    if (typeof condition === "object" && condition !== null && "$exists" in condition) {
      const exists = value !== undefined;
      if ((condition as { $exists: boolean }).$exists !== exists) return false;
      continue;
    }
    if (value !== condition) return false;
  }
  return true;
}

function fakeCollection<T extends UnknownRecord>(seed: T[] = []) {
  const docs = seed.map((doc) => ({ ...doc }));
  let nextId = 1;
  return {
    _docs: () => docs,
    async findOne(filter: UnknownRecord) {
      const found = docs.find((doc) => matches(doc, filter));
      return found ? { ...found } : null;
    },
    find(filter: UnknownRecord) {
      const result = docs.filter((doc) => matches(doc, filter)).map((doc) => ({ ...doc }));
      return {
        async toArray() {
          return result;
        },
      };
    },
    async insertOne(doc: T) {
      const stored = { _id: `rt-${nextId++}`, ...doc } as T;
      docs.push(stored);
      return { insertedId: stored._id };
    },
    async updateOne(filter: UnknownRecord, update: Update<T>) {
      const doc = docs.find((candidate) => matches(candidate, filter));
      if (!doc) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set) {
        for (const [key, val] of Object.entries(update.$set)) {
          // Mirror MongoDB driver's default ignoreUndefined: false behavior
          (doc as UnknownRecord)[key] = val === undefined ? null : val;
        }
      }
      if (update.$unset) {
        for (const key of Object.keys(update.$unset)) {
          delete (doc as UnknownRecord)[key];
        }
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
  };
}

function buildApp() {
  const app = express();
  app.use(express.json());
  const reportTemplateCollection = fakeCollection<UnknownRecord>();
  const modelCollection = fakeCollection<UnknownRecord>([
    { _id: "github-copilot:gpt-4.1", provider: "github-copilot" },
    { _id: "github-copilot:gpt-4o", provider: "github-copilot" },
  ]);
  const ctx = {
    app,
    registry: new OpenAPIRegistry(),
    reportTemplateCollection: reportTemplateCollection as unknown as Collection<ReportTemplateDocument>,
    modelCollection: modelCollection as unknown as RouteContext["modelCollection"],
  } as unknown as RouteContext;
  registerReportTemplatesRoutes(ctx);
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err.message });
  });
  return { app, reportTemplateCollection };
}

describe("report template routes", () => {
  it("clears omitted optional fields when reviving a soft-deleted report template", async () => {
    const { app, reportTemplateCollection } = buildApp();

    const createRes = await request(app)
      .post("/api/v1/report-templates?projectId=proj-a")
      .send({
        id: "summary-report",
        name: "Summary Report",
        description: "Old description",
        userPrompt: "Summarize the run",
        systemPrompt: { mode: "append", content: "Extra system instructions" },
        trigger: { type: "criteria", criteriaIds: ["crit-1"], match: "all" },
        model: "gpt-4.1",
        timeoutMs: 30000,
      });
    expect(createRes.status).toBe(201);

    const deleteRes = await request(app)
      .delete("/api/v1/report-templates/summary-report?projectId=proj-a");
    expect(deleteRes.status).toBe(204);

    const recreateRes = await request(app)
      .post("/api/v1/report-templates?projectId=proj-a")
      .send({
        id: "summary-report",
        name: "Fresh Summary Report",
        userPrompt: "New prompt only",
      });
    expect(recreateRes.status).toBe(201);
    expect(recreateRes.body).toMatchObject({
      id: "summary-report",
      name: "Fresh Summary Report",
      userPrompt: "New prompt only",
    });
    expect(recreateRes.body).not.toHaveProperty("deletedAt");
    expect(recreateRes.body).not.toHaveProperty("description");
    expect(recreateRes.body).not.toHaveProperty("systemPrompt");
    expect(recreateRes.body).not.toHaveProperty("trigger");
    expect(recreateRes.body).not.toHaveProperty("model");
    expect(recreateRes.body).not.toHaveProperty("timeoutMs");

    const stored = reportTemplateCollection._docs()[0];
    expect(stored).not.toHaveProperty("deletedAt");
    expect(stored).not.toHaveProperty("description");
    expect(stored).not.toHaveProperty("systemPrompt");
    expect(stored).not.toHaveProperty("trigger");
    expect(stored).not.toHaveProperty("model");
    expect(stored).not.toHaveProperty("timeoutMs");
  });

  it("unsets nullable optional fields when PUT receives null", async () => {
    const { app, reportTemplateCollection } = buildApp();

    const createRes = await request(app)
      .post("/api/v1/report-templates?projectId=proj-a")
      .send({
        id: "nullable-test",
        name: "Nullable Test",
        userPrompt: "Analyze results",
        systemPrompt: { mode: "override", content: "Custom system" },
        model: "gpt-4.1",
        timeoutMs: 15000,
      });
    expect(createRes.status).toBe(201);

    const updateRes = await request(app)
      .put("/api/v1/report-templates/nullable-test?projectId=proj-a")
      .send({
        systemPrompt: null,
        model: null,
        timeoutMs: null,
      });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body).not.toHaveProperty("systemPrompt");
    expect(updateRes.body).not.toHaveProperty("model");
    expect(updateRes.body).not.toHaveProperty("timeoutMs");

    const stored = reportTemplateCollection._docs()[0];
    expect("systemPrompt" in stored).toBe(false);
    expect("model" in stored).toBe(false);
    expect("timeoutMs" in stored).toBe(false);
  });
});
