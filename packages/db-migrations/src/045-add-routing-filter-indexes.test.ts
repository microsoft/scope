// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Db } from "mongodb";
import { describe, expect, it, vi } from "vitest";
import { AddRoutingFilterIndexes } from "./migrations/045-add-routing-filter-indexes.js";

function makeMockDb(indexNames = [
  "modelRouting.engine_1",
  "modelRouting.tier_1",
]) {
  const requests = {
    createIndex: vi.fn().mockResolvedValue(undefined),
    listIndexes: vi.fn().mockReturnValue({
      toArray: vi
        .fn()
        .mockResolvedValue(indexNames.map((name) => ({ name }))),
    }),
  };
  return {
    collection: vi.fn().mockReturnValue(requests),
    requests,
  } as unknown as Db & { requests: typeof requests };
}

describe("migration 045: AddRoutingFilterIndexes", () => {
  it("creates and verifies both routing indexes", async () => {
    const db = makeMockDb();

    await new AddRoutingFilterIndexes().up(db);

    expect(db.collection).toHaveBeenCalledWith("requests");
    expect(db.requests.createIndex).toHaveBeenNthCalledWith(
      1,
      { "modelRouting.engine": 1 },
      { name: "modelRouting.engine_1" }
    );
    expect(db.requests.createIndex).toHaveBeenNthCalledWith(
      2,
      { "modelRouting.tier": 1 },
      { name: "modelRouting.tier_1" }
    );
  });

  it("fails when Cosmos does not retain an acknowledged index", async () => {
    const db = makeMockDb(["modelRouting.engine_1"]);

    await expect(new AddRoutingFilterIndexes().up(db)).rejects.toThrow(
      "modelRouting.tier_1"
    );
  });
});
