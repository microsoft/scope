// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestDocument, RouteContext } from "../../route-context.js";
import { useTestServer } from "../../test-server.js";
import { registerRequestsRoutes } from "./index.js";

const projectId = "project-a";
const worker = "coder-acp-copilot";
const comparative = { profileId: "base", profileVariations: ["variation"] };
const scenario = { task: "Build a calculator", criteria: ["works"] };
const criteria = [
  { projectId, id: "works" },
  { projectId, id: "compiles", gates: ["build"] },
  { projectId, id: "retired", deletedAt: new Date(0) },
  { projectId: "project-b", id: "foreign" },
];

/** Exercise the registered route with local stores; include scope and deletion
 * semantics so accepting a wrong-project or deleted id is observable. */
function submitHarness() {
  const app = express();
  app.use(express.json());
  const docs: RequestDocument[] = [];
  const criteriaCollection = {
    find: vi.fn((query: { id: { $in: string[] }; projectId?: string; deletedAt?: { $exists: boolean } }) => ({
      toArray: async () => criteria.filter((doc) =>
        query.id.$in.includes(doc.id) &&
        (!query.projectId || doc.projectId === query.projectId) &&
        (!query.deletedAt || !doc.deletedAt)),
    })),
  };
  const requestCollection = {
    insertMany: vi.fn(async (batch: RequestDocument[]) => { docs.push(...batch); }),
    insertOne: vi.fn(async (doc: RequestDocument) => { docs.push(doc); }),
    find: ({ _id }: { _id: { $in: string[] } }) => ({
      toArray: async () => docs.filter((doc) => _id.$in.includes(doc._id)),
    }),
  };
  const profileCollection = {
    findOne: vi.fn(async ({ _id }: { _id: string }) => ({ _id, latestVersion: 1 })),
  };
  registerRequestsRoutes({
    app,
    registry: new OpenAPIRegistry(),
    criteriaCollection,
    requestCollection,
    profileCollection,
    profileVersionCollection: {
      findOne: async ({ projectId, profileId, version }: { projectId: string; profileId: string; version: number }) => {
        const ref = `${profileId}@${version}`;
        return { _id: ref, ref, projectId, profileId, version, workerType: worker, model: "test-model" };
      },
    },
    modelCollection: { findOne: async () => null },
    agentCollection: {
      findOne: async () => ({
        _id: worker, available: true, supportedModels: ["test-model"],
        versions: [{ agentVersion: "1", status: "active", queueName: "queue-test", createdAt: new Date(0) }],
      }),
    },
    taskPromptStore: { findOrCreate: async () => ({ _id: "task" }) },
    taskPromptCollection: {
      findOne: async (query: { _id: string; projectId: string }) =>
        query.projectId === projectId && query._id === "build-prompt" ? { type: "build" } : null,
    },
    blobStorage: { getLogsBlobUrl: () => "https://example.test/log" },
  } as unknown as RouteContext);
  return { app, docs, requestCollection, profileCollection };
}

describe("criteria on submitted requests", () => {
  const { app, docs, requestCollection, profileCollection } = submitHarness();
  const server = useTestServer(app);

  beforeEach(() => {
    docs.length = 0;
    vi.clearAllMocks();
  });

  it("shares the same explicit gates across profile fan-out and bulk copies", async () => {
    // Both profiles use explicit gates instead of the legacy scenario's implicit Select.
    const gates = [
      { gate: "build", promptId: "build-prompt", criteria: ["compiles"] },
      { gate: "select", criteria: ["works"] },
    ];
    const expectedGates = [{ ...gates[1], promptId: "task" }, gates[0]];
    const submit = await request(server()).post("/api/v1/requests").query({ projectId })
      .send({ scenario: { ...scenario, criteria: ["compiles"] }, ...comparative, count: 2, gates });
    expect(submit.status, submit.text).toBe(201);
    expect(docs.map((doc) => doc.profileId)).toEqual(["base", "base", "variation", "variation"]);
    for (const doc of docs) expect(doc.gates).toEqual(expectedGates);

    // Detaching the profile on resubmit must not discard its evaluation gates.
    const resubmit = await request(server()).post("/api/v1/requests/bulk-resubmit")
      .send({ ids: [docs[0]._id, docs[2]._id], count: 2, overrides: { profileId: null } });
    expect(resubmit.status, resubmit.text).toBe(201);
    expect(docs).toHaveLength(8);
    for (const copy of docs.slice(4)) expect(copy.gates).toEqual(expectedGates);
  });

  it("rechecks implicit gates in each original's project before inserting any bulk copy", async () => {
    const original = {
      _id: "original-b", projectId: "project-b", scenario: { ...scenario, criteria: ["foreign"] },
      workerType: worker, priority: 0, createdAt: new Date(0),
    };
    // The same slug exists only in project B; the second original cannot use it.
    docs.push(original, { ...original, _id: "original-a", projectId });
    const res = await request(server()).post("/api/v1/requests/bulk-resubmit")
      .send({ ids: ["original-b", "original-a"] });

    expect(res.status).toBe(400);
    expect(res.body.originalRequestId).toBe("original-a");
    expect(res.body.error).toContain("unknown criterion 'foreign'");
    expect(requestCollection.insertMany).not.toHaveBeenCalled();
  });

  it.each([
    ["ordinary", {}, { worker }],
    ["counted", { count: 2, gates: [] }, { worker }],
    ["comparative", comparative, {}],
  ] as const)("checks implicit Select compatibility before %s submission", async (_label, options, query) => {
    const res = await request(server()).post("/api/v1/requests").query({ projectId, ...query })
      .send({ scenario: { ...scenario, criteria: ["compiles"] }, ...options });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("not compatible with the 'select' gate");
    expect(profileCollection.findOne).not.toHaveBeenCalled();
    expect(docs).toHaveLength(0);
  });

  it.each(["retired", "foreign"])("rejects unavailable implicit gate criterion '%s'", async (id) => {
    const res = await request(server()).post("/api/v1/requests").query({ projectId, worker })
      .send({ scenario: { ...scenario, criteria: [id] } });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain(`unknown criterion '${id}'`);
    expect(docs).toHaveLength(0);
  });

  it("keeps implicit one-shot and legacy gate requests in their original representation", async () => {
    for (const selected of [[], ["works"]]) {
      const res = await request(server()).post("/api/v1/requests").query({ projectId, worker })
        .send({ scenario: { ...scenario, criteria: selected }, maxIterations: 1 });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ id: docs.at(-1)?._id, runId: docs.at(-1)?.run?._id });
    }

    expect(docs.map((doc) => doc.scenario.criteria)).toEqual([[], ["works"]]);
    for (const doc of docs) expect(doc).not.toHaveProperty("gates");
  });
});
