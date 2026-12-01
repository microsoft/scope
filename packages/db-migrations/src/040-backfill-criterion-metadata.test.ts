// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Db } from "mongodb";
import { describe, expect, it } from "vitest";
import { BackfillCriterionMetadata } from "./migrations/040-backfill-criterion-metadata.js";

describe("criterion metadata backfill", () => {
  it("preserves authored subjects across repeats, rollback and a concurrent edit", async () => {
    type Row = { _id: string; kind?: string; subject?: string };
    const rows: Row[] = [
      { _id: "legacy" }, { _id: "default-run", kind: "observation" },
      { _id: "authored", kind: "observation", subject: "iteration" },
      { _id: "edited", kind: "observation" },
    ];
    type Selector = { kind?: string | null; subject?: string | null; _id?: { $in: string[] } };
    const matches = (row: Row, filter: Selector) =>
      (filter.kind === undefined || (row.kind ?? null) === filter.kind)
      && (filter.subject === undefined || (row.subject ?? null) === filter.subject)
      && (!filter._id || filter._id.$in.includes(row._id));
    const collection = {
      find: (filter: Selector) => rows.filter(row => matches(row, filter)),
      updateMany: async (filter: Selector, update: { $set: Partial<Row> }) => {
        // Simulate authoring a subject after the migration read but before its write.
        if (filter._id?.$in.includes("edited")) rows[3].subject = "iteration";
        const batch = rows.filter(row => matches(row, filter));
        batch.forEach(row => Object.assign(row, update.$set));
        return { modifiedCount: batch.length };
      },
    };
    const db = { collection: () => collection } as unknown as Db;
    const migration = new BackfillCriterionMetadata();
    await migration.up(db);
    await migration.up(db);
    await migration.down(db);
    expect(rows.map(({ kind, subject }) => [kind, subject])).toEqual([
      ["gate", "iteration"], ["observation", "run"],
      ["observation", "iteration"], ["observation", "iteration"],
    ]);
  });
});
