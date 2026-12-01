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
  { projectId, id: "works" }, // A gate created before `kind` existed.
  { projectId, id: "records", kind: "observation" },
  { projectId, id: "retired", kind: "observation", deletedAt: new Date(0) },
  { projectId: "project-b", id: "foreign", kind: "observation" },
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
      findOne: async ({ profileId }: { profileId: string }) =>
        ({ _id: `${profileId}@1`, workerType: worker, model: "test-model" }),
    },
    agentCollection: {
      findOne: async () => ({
        _id: worker, available: true, supportedModels: ["test-model"],
        versions: [{ agentVersion: "1", status: "active", queueName: "queue-test", createdAt: new Date(0) }],
      }),
    },
    taskPromptStore: { findOrCreate: async () => ({ _id: "task" }) },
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

  it("keeps the shared observation on every profile and count, including bulk copies", async () => {
    const submit = await request(server()).post("/api/v1/requests").query({ projectId })
      .send({ scenario, ...comparative, count: 2, observations: ["records", "records"] });
    expect(submit.status).toBe(201);
    expect(docs.map((doc) => [doc.profileId, doc.observations])).toEqual([
      ["base", ["records"]], ["base", ["records"]],
      ["variation", ["records"]], ["variation", ["records"]],
    ]);

    // Detaching the profile must not discard the original observation selection.
    const resubmit = await request(server()).post("/api/v1/requests/bulk-resubmit")
      .send({ ids: [docs[0]._id, docs[2]._id], count: 2, overrides: { profileId: null } });
    expect(resubmit.status).toBe(201);
    expect(docs.slice(4).map((doc) => doc.observations)).toEqual(Array(4).fill(["records"]));
  });

  it.each(["foreign", "retired", "missing", "works"])(
    "rejects invalid observation '%s' before expanding any profile",
    async (invalidId) => {
      const res = await request(server()).post("/api/v1/requests").query({ projectId })
        .send({ scenario, ...comparative, observations: ["records", invalidId] });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain(invalidId);
      expect(profileCollection.findOne).not.toHaveBeenCalled();
      expect(requestCollection.insertMany).not.toHaveBeenCalled();
    },
  );

  it("rechecks observations against each original's project before inserting any bulk copy", async () => {
    const original = {
      _id: "original-b", projectId: "project-b", scenario, workerType: worker, priority: 0,
      observations: ["foreign"], createdAt: new Date(0),
    };
    // The same slug exists only in project B; the second original cannot use it.
    docs.push(original, { ...original, _id: "original-a", projectId });
    const res = await request(server()).post("/api/v1/requests/bulk-resubmit")
      .send({ ids: ["original-b", "original-a"] });

    expect(res.status).toBe(400);
    expect(res.body.originalRequestId).toBe("original-a");
    expect(requestCollection.insertMany).not.toHaveBeenCalled();
  });
});
