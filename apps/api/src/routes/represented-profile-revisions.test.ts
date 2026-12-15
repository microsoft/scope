// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import request from "supertest";
import type { ExperimentStore } from "shared";
import { expect, it, vi } from "vitest";
import { registerRepresentedProfileRoutes } from "./represented-profile-revisions.js";
import type { RouteContext } from "../route-context.js";

const endpoint = "/api/v1/experiments/e/represented-profile-revisions";
const guard = { projectId: "p", expectedExperimentRevisionId: "rev" };
const old = { profileId: "owner", profileVersionId: "opaque-historical" };
const head = { profileId: "owner", profileVersionId: "owner@2" };
const legacy = { profileId: "retired", profileVersionId: "opaque-no-metadata" };
const lateConflict = { profileId: "h", profileVersionId: "ambiguous" };

function harness(storage: "inline" | "chunked") {
  // The missing owner and conflicting owner both occur after the first request-read batch.
  const members: { profileId?: string; profileVersionId: string }[] = [
    lateConflict, { profileId: "h", profileVersionId: "ownerless" }, legacy,
    ...Array.from({ length: 510 }, () => head), old,
    { profileId: "other", profileVersionId: lateConflict.profileVersionId }, { profileVersionId: "ownerless" },
  ];
  const vector = members.map((_, i) => ({ requestId: String(i), runId: `r${i}` }));
  const root = { revision: { experimentRevisionId: "rev", baseline: head }, execution: {
    experimentExecutionId: "execution", requests: { storage, entryCount: members.length, ...(storage === "inline" && { entries: vector }) },
  } };
  const metadata = [
    { _id: old.profileVersionId, ref: "owner@1", profileId: "owner", profileName: "Recorded A", version: 1, createdAt: new Date("2025-01-03T23:59:59Z") },
    { _id: "internal-head", ref: head.profileVersionId, profileId: "owner", version: 2, createdAt: new Date("2026-03-10T00:00:00Z") },
    { _id: "unrelated", ref: "unrelated@1", profileId: "unrelated", profileName: "Recorded elsewhere", version: 1, createdAt: new Date("2025-01-03") },
  ];
  const findMembers = vi.fn((filter: { projectId: string; _id: { $in: string[] }; experimentId?: object }) => ({
    toArray: async () => filter.projectId !== "p" ? [] : filter._id.$in.flatMap(id => members[Number(id)] ? [members[Number(id)]] : []),
  }));
  const collection = vi.fn((name: string) => ({
    find: (filter: { projectId: string }) => ({
      toArray: async () => filter.projectId === "p" ? (name === "profiles" ? [{ _id: "owner", name: "Renamed" }] : metadata) : [],
    }),
  }));
  const findOne = vi.fn(async (filter: { projectId: string; _id: string }) => filter.projectId === "p" && filter._id === "e" ? root : null);
  const iterate = vi.fn(async function* () { yield vector.slice(0, 512); yield vector.slice(512); });
  const app = express();
  app.use(express.json());
  registerRepresentedProfileRoutes({ app, registry: new OpenAPIRegistry(), db: { collection },
    requestCollection: { find: findMembers }, experimentCollection: { findOne } } as unknown as RouteContext,
  () => ({ iterateExecutionRequestPages: iterate }) as unknown as ExperimentStore, { deletedAt: { $exists: false } });
  return { app, findMembers, findOne, iterate };
}

it.each(["inline", "chunked"] as const)("filters and pages only safe represented identities from a full %s vector", async storage => {
  const { app, iterate } = harness(storage);
  const result = await request(app).get(endpoint).query({ ...guard, limit: 1 }).expect(200);
  expect(result.body).toMatchObject({ total: 3, data: [legacy], baseline: { ...head, name: "Renamed", nameSource: "profile", version: 2 } });
  expect(result.body.data[0]).toEqual(legacy); // No invented revision number, timestamp or identity label.
  if (storage === "chunked") expect(iterate).toHaveBeenCalledWith({ projectId: "p", experimentId: "e", experimentExecutionId: "execution" }, 512);

  // The exact historic revision still has its original name and day; the selected head is not substituted.
  const filtered = await request(app).get(endpoint).query({ ...guard, limit: 1, search: "rEcOrDeD",
    createdFrom: "2025-01-03", createdTo: "2025-01-03" }).expect(200);
  expect(filtered.body.data).toEqual([{ ...old, name: "Recorded A", nameSource: "revision", version: 1, createdAt: "2025-01-03T23:59:59.000Z" }]);
  expect(filtered.body.total).toBe(1);
  expect(filtered.body.baseline.profileVersionId).toBe(head.profileVersionId);

  // Both conflicts have valid representatives in the first batch. Neither survives the final guard.
  const second = await request(app).get(endpoint).query({ ...guard, offset: 1, limit: 2 }).expect(200);
  expect(second.body.data.map((row: typeof old) => row.profileVersionId)).toEqual([old.profileVersionId, head.profileVersionId]);
});

it("rejects absent scope, cross-project and stale revision reads without hydrating members", async () => {
  const { app, findMembers, findOne } = harness("inline");
  await request(app).get(endpoint).query({ expectedExperimentRevisionId: "rev" }).expect(400);
  expect(findOne).not.toHaveBeenCalled();
  await request(app).get(endpoint).query({ ...guard, projectId: "other" }).expect(404);
  await request(app).get(endpoint).query({ ...guard, expectedExperimentRevisionId: "stale" }).expect(409);
  await request(app).get(endpoint).query({ ...guard, createdFrom: "yesterday" }).expect(400);
  expect(findMembers).not.toHaveBeenCalled();
});

it("previews only the explicitly selected standalone requests and rejects an incomplete selection", async () => {
  const { app, findMembers, findOne } = harness("inline");
  const preview = "/api/v1/experiments/represented-profile-revisions/preview?projectId=p";
  const response = await request(app).post(preview).send({ requestIds: ["513"] }).expect(200);
  expect(response.body.data).toMatchObject([{ ...old, name: "Recorded A", version: 1 }]);
  expect(findMembers).toHaveBeenCalledWith({ projectId: "p", _id: { $in: ["513"] }, deletedAt: { $exists: false },
    experimentId: { $exists: false }, "run._id": { $gt: "" } }, expect.anything());
  await request(app).post(preview).send({ requestIds: ["513", "unavailable"] }).expect(400);
  expect(findOne).not.toHaveBeenCalled();
});
