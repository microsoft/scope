// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { FindCursor, MongoClient } from "mongodb";
import { expect, it, vi } from "vitest";
import { readExactProfileVersions } from "./exact-profile-versions.js";

it("preserves exact selectors and prefers the immutable name without borrowing a sibling revision", async () => {
  const client = new MongoClient("mongodb://127.0.0.1:27017");
  const createdAt = new Date(0);
  // Use real cursor construction; intercept reads before the driver connects.
  const reads = vi.spyOn(FindCursor.prototype, "toArray").mockImplementation(async function(this: FindCursor) {
    return this.namespace.collection === "profiles" ? [{ _id: "a", name: "Renamed" }, { _id: "b", name: "Other owner" }] : [
      { _id: "opaque", ref: "a@1", profileId: "a", profileName: "Original", version: 1, createdAt },
      { _id: "second", ref: "a@2", profileId: "a", version: 2, createdAt },
    ];
  });
  try {
    const records = await readExactProfileVersions(client.db("scope"), "project", [
      { profileId: "a", profileVersionId: "opaque" }, { profileId: "a", profileVersionId: "a@2" },
      { profileId: "b", profileVersionId: "opaque" }, { profileId: "a", profileVersionId: "a@99" },
    ]);
    expect(records).toEqual([
      { profileId: "a", profileVersionId: "opaque", name: "Original", nameSource: "revision", version: 1, createdAt },
      { profileId: "a", profileVersionId: "a@2", name: "Renamed", nameSource: "profile", version: 2, createdAt },
    ]);
  } finally {
    reads.mockRestore();
    await client.close();
  }
});
