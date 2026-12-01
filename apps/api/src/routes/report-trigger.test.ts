// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouteContext } from "../route-context.js";
import { registerReportsRoutes } from "./reports.js";

type Row = Record<string, unknown>;
const attempt = { requestId: "request", runId: "attempt", projectId: "project" };

function field(row: Row, path: string): unknown {
  return path.split(".").reduce<unknown>((value, key) =>
    value && typeof value === "object" ? (value as Row)[key] : undefined, row);
}

/** Match only the equality, presence and lease-expiry predicates these routes exercise. */
function matches(row: Row, filter: Row): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === "$or") return (condition as Row[]).some(branch => matches(row, branch));
    const value = field(row, key);
    if (condition && typeof condition === "object") {
      if ("$exists" in condition) return (value !== undefined) === condition.$exists;
      if ("$lte" in condition && condition.$lte instanceof Date) return value instanceof Date && value <= condition.$lte;
    }
    return value === condition;
  });
}

/** Each CAS mutates synchronously; reads return detached snapshots, just like driver results. */
function collection(rows: Row[] = []) {
  return {
    rows,
    find: vi.fn((filter: Row) => ({ toArray: async () => structuredClone(rows.filter(row => matches(row, filter))) })),
    findOne: vi.fn(async (filter: Row) => structuredClone(rows.find(row => matches(row, filter)) ?? null)),
    insertOne: vi.fn(async (row: Row) => { rows.push(structuredClone(row)); }),
    findOneAndUpdate: vi.fn(async (identity: Row, update: { $setOnInsert: Row }, options: { upsert?: boolean }) => {
      let row = rows.find(candidate => matches(candidate, identity));
      if (!row && options.upsert) {
        row = { ...identity, ...update.$setOnInsert };
        if (rows.some(candidate => candidate._id === row?._id)) throw new Error("duplicate _id");
        rows.push(row);
      }
      return structuredClone(row ?? null);
    }),
    updateOne: vi.fn(async (filter: Row, update: { $set: Row; $unset?: Row }) => {
      const row = rows.find(candidate => matches(candidate, filter));
      if (!row) return { matchedCount: 0 };
      for (const [path, value] of Object.entries(update.$set ?? {})) {
        const parts = path.split(".");
        const key = parts.pop()!;
        const parent = parts.length ? field(row, parts.join(".")) as Row : row;
        parent[key] = structuredClone(value);
      }
      for (const key of Object.keys(update.$unset ?? {})) delete row[key];
      return { matchedCount: 1 };
    }),
  };
}

function fixture(templateIds: string[] = ["default"]) {
  const app = express();
  app.use(express.json());
  const run = { _id: attempt.runId, status: "done", reportTriggerTemplateIds: undefined as string[] | undefined,
    reportTriggerTemplatePins: undefined as { id: string; currentVersionId: string; currentVersion: number; contentFingerprint: string }[] | undefined };
  const parent = { _id: attempt.requestId, projectId: attempt.projectId, run, taskPromptId: "prompt", scenario: { criteria: [] } };
  const requestCollection = collection([parent]);
  const reportCollection = collection();
  const reportTemplateCollection = collection(templateIds.map(id => ({
    id, projectId: attempt.projectId, subject: "run", enabled: true,
    currentVersionId: `${id}:v1`, currentVersion: 1, contentFingerprint: `${id}-v1`,
  })));
  const taskPromptCollection = collection();
  const send = vi.fn(async (_base64: string) => {});
  registerReportsRoutes({
    app, registry: new OpenAPIRegistry(), requestCollection, reportCollection, reportTemplateCollection,
    taskPromptCollection, reportQueueClient: { sendMessage: send },
  } as unknown as RouteContext);
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err.message });
  });
  const post = (body: Row = attempt) => request(app).post("/api/v1/reports/trigger").send(body);
  return { post, send, parent, run, templates: reportTemplateCollection, prompts: taskPromptCollection, reports: reportCollection };
}

describe("POST /api/v1/reports/trigger", () => {
  afterEach(() => vi.useRealTimers());

  it("does not trigger scheduled or manual reports for a soft-deleted request", async () => {
    const f = fixture();
    Object.assign(f.parent, { deletedAt: new Date() });
    await f.post().expect(409);
    await f.post({ requestId: attempt.requestId }).expect(404);
    expect(f.reports.rows).toHaveLength(0);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("rejects partial, stale, non-terminal or wrong-project deliveries without falling back to manual creation", async () => {
    const f = fixture();
    await f.post({ requestId: attempt.requestId, projectId: attempt.projectId }).expect(400);
    await f.post({ requestId: attempt.requestId, runId: attempt.runId }).expect(400);
    await f.post({ ...attempt, projectId: "other" }).expect(404);
    await f.post({ ...attempt, runId: "old" }).expect(409);
    f.run.status = "processing";
    await f.post().expect(404);
    expect(f.templates.find).not.toHaveBeenCalled();
    expect(f.reports.rows).toHaveLength(0);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("keeps an empty project-scoped plan even after new templates match", async () => {
    const f = fixture([]);
    // Neither foreign/deleted templates nor a foreign task prompt's features may match.
    f.templates.rows.push(
      { id: "foreign", projectId: "other" },
      { id: "deleted", projectId: attempt.projectId, deletedAt: new Date() },
      { id: "features", projectId: attempt.projectId, trigger: { type: "promptFeature", featureIds: ["detected"] } },
    );
    f.prompts.rows.push({ _id: "prompt", projectId: "other", features: [{ featureId: "detected", detected: true }] });
    await f.post().expect(201, { triggered: 0, reports: [] });
    f.templates.rows.push({ id: "late", projectId: attempt.projectId });
    await f.post().expect(201, { triggered: 0, reports: [] });
    expect(f.templates.find).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("does not publish a speculative plan if the exact attempt changes during template evaluation", async () => {
    const f = fixture();
    f.templates.find.mockReturnValueOnce({ toArray: async () => {
      f.run._id = "replacement";
      return [{ id: "speculative" }];
    } });
    await f.post().expect(404);
    expect(f.run.reportTriggerTemplateIds).toBeUndefined();
    expect(f.reports.rows).toHaveLength(0);
  });

  it("uses the winning stored plan when concurrent evaluators see different templates", async () => {
    const f = fixture();
    f.templates.find.mockReturnValueOnce({ toArray: async () => {
      f.run.reportTriggerTemplateIds = ["winner"];
      f.run.reportTriggerTemplatePins = [{ id: "winner", currentVersionId: "winner:v1", currentVersion: 1, contentFingerprint: "winner-v1" }];
      return [{ id: "speculative" }];
    } });
    await f.post().expect(201);
    expect(f.reports.rows.map(row => row.templateId)).toEqual(["winner"]);
  });

  it("recovers a partial fan-out after a crash before send and replays completed HTTP deliveries", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fixture(["first", "second", "third"]);
    // Crash after the second durable lease is written but before its queue send.
    const update = f.reports.updateOne.getMockImplementation()!;
    let crash = true;
    f.reports.updateOne.mockImplementation(async (filter, patch) => {
      const result = await update(filter, patch);
      if (crash && filter.templateId === "second" && patch.$set.enqueueLease) {
        crash = false;
        throw new Error("process stopped");
      }
      return result;
    });
    await f.post().expect(500);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.reports.rows.map(row => row.templateId)).toEqual(["first", "second"]);

    // No acknowledgement until all three original matches are durable and dispatched.
    f.templates.rows.splice(0, 3, { id: "late", projectId: attempt.projectId });
    await f.post().expect(503);
    const { expiresAt } = f.reports.rows[1].enqueueLease as { expiresAt: Date };
    vi.setSystemTime(expiresAt);
    const complete = await f.post().expect(201);
    await f.post().expect(201, complete.body);
    expect(f.templates.find).toHaveBeenCalledTimes(1);
    expect(f.reports.rows.map(row => row.templateId)).toEqual(["first", "second", "third"]);
    expect(f.reports.rows.map(row => row.templateVersionId)).toEqual(["first:v1", "second:v1", "third:v1"]);
    expect(f.reports.rows.every(row => row.runId === attempt.runId && row.enqueuedAt instanceof Date)).toBe(true);
    // Physical messages still carry only reportId, as required by the existing consumer.
    expect(f.send.mock.calls.map(([message]) => JSON.parse(Buffer.from(message, "base64").toString())))
      .toEqual(f.reports.rows.map(row => ({ reportId: row._id })));
  });

  it.each(["pending", "generating", "completed"] as const)("reconciles an ambiguous queue send when the report is %s", async status => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fixture();
    // Broker accepted the message but the API did not receive confirmation.
    f.send.mockRejectedValueOnce(new Error("ack lost"));
    await f.post().expect(500);
    const [report] = f.reports.rows;
    report.status = status;
    const { expiresAt } = report.enqueueLease as { expiresAt: Date };
    vi.setSystemTime(expiresAt);
    await f.post().expect(201);
    expect(f.reports.rows).toHaveLength(1);
    if (status === "pending") {
      expect(f.send).toHaveBeenCalledTimes(2);
      expect(f.send.mock.calls[0][0]).toBe(f.send.mock.calls[1][0]);
    } else {
      // The worker has proven receipt. It is not safe to run it again.
      expect(f.send).toHaveBeenCalledTimes(1);
    }
  });

  it("does not let a late queue acknowledgement complete a replacement publisher's claim", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fixture();
    function blockSend() {
      let started!: () => void;
      let finish!: () => void;
      const sending = new Promise<void>(resolve => { started = resolve; });
      const ack = new Promise<void>(resolve => { finish = resolve; });
      f.send.mockImplementationOnce(async () => { started(); await ack; });
      return { sending, finish };
    }

    // Both calls reached the broker, but only after the first publisher's lease expired.
    const a = blockSend();
    const first = f.post().then(res => res.status);
    await a.sending;
    await f.post().expect(503);
    const { expiresAt } = f.reports.rows[0].enqueueLease as { expiresAt: Date };
    vi.setSystemTime(expiresAt);
    const b = blockSend();
    const second = f.post().then(res => res.status);
    await b.sending;

    a.finish();
    expect(await first).toBe(503);
    expect(f.reports.rows[0].enqueuedAt).toBeUndefined();
    b.finish();
    expect(await second).toBe(201);
    expect(f.reports.rows).toHaveLength(1);
    expect(f.send.mock.calls[0][0]).toBe(f.send.mock.calls[1][0]);
  });

  it("does not collapse a new attempt or a manual requestId-only re-trigger into the old report", async () => {
    const f = fixture();
    await f.post().expect(201);
    f.parent.run = { ...f.run, _id: "new", reportTriggerTemplateIds: undefined, reportTriggerTemplatePins: undefined };
    await f.post({ ...attempt, runId: "new" }).expect(201);
    await f.post({ requestId: attempt.requestId }).expect(201);
    await f.post({ requestId: attempt.requestId }).expect(201);
    expect(f.reports.rows.map(row => row.runId)).toEqual([attempt.runId, "new", "new", "new"]);
    expect(new Set(f.reports.rows.map(row => row._id)).size).toBe(4);
    expect(f.send).toHaveBeenCalledTimes(4);
  });
});
