// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteContext } from "../../route-context.js";
import { useTestServer } from "../../test-server.js";
import { registerRequestsRoutes } from "./index.js";

describe("retrying observation enrichment", () => {
  const app = express();
  app.use(express.json());
  const requestCollection = { updateOne: vi.fn(), findOne: vi.fn() };
  registerRequestsRoutes({ app, registry: new OpenAPIRegistry(), requestCollection } as unknown as RouteContext);
  const server = useTestServer(app);
  const retry = () => request(server()).post("/api/v1/requests/req/runs/attempt/observations/retry");
  beforeEach(() => vi.resetAllMocks());

  it("only releases the exact failed observation generation back to the scheduler", async () => {
    requestCollection.updateOne.mockResolvedValue({ matchedCount: 1 });
    await retry().send({ claimId: "failed-claim" }).expect(200, { retried: true });

    // Nothing may delete prior results, reset ATIF or start a new coding attempt.
    expect(requestCollection.updateOne).toHaveBeenCalledWith({
      _id: "req", deletedAt: { $exists: false }, "run._id": "attempt", "run.status": "done",
      "run.handlerStatus.pp-atif.status": "done",
      "run.handlerStatus.pp-observations.status": "failed",
      "run.handlerStatus.pp-observations.claimId": "failed-claim",
    }, { $unset: { "run.handlerStatus.pp-observations": "" } });
  });

  it("reports a conflict after a stale attempt, state, or claim loses the CAS", async () => {
    requestCollection.updateOne.mockResolvedValue({ matchedCount: 0 });
    requestCollection.findOne.mockResolvedValue({ _id: "req" });
    await retry().send({ claimId: "stale" }).expect(409);
    expect(requestCollection.updateOne).toHaveBeenCalledTimes(1);
  });

  it("does not revive a missing or deleted request", async () => {
    requestCollection.updateOne.mockResolvedValue({ matchedCount: 0 });
    requestCollection.findOne.mockResolvedValue(null);
    await retry().send({ claimId: "old" }).expect(404);
  });

  it("requires the failed claim instead of retrying whichever claim is current", async () => {
    await retry().send({}).expect(400);
    expect(requestCollection.updateOne).not.toHaveBeenCalled();
  });
});
