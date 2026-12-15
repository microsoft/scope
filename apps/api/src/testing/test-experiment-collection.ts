// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { isDeepStrictEqual } from "node:util";
import type { Document } from "mongodb";
import { vi } from "vitest";

// Model only storage predicates and writes. The real journals, CAS decisions,
// request publication and scheduling remain production code in these tests.
function accepts(value: unknown, condition: Document): boolean {
  if (!condition || typeof condition !== "object") return value === condition;
  if ("$exists" in condition) return (value !== undefined) === condition.$exists;
  if ("$ne" in condition) return !isDeepStrictEqual(value, condition.$ne);
  if ("$in" in condition) return condition.$in.includes(value);
  if ("$nin" in condition) return !condition.$nin.includes(value);
  if ("$not" in condition) return !accepts(value, condition.$not);
  if ("$lt" in condition) return typeof value === "number" && value < condition.$lt;
  if ("$gte" in condition) return typeof value === "number" && value >= condition.$gte;
  if ("$gt" in condition) return (value instanceof Date || typeof value === "number") && value > condition.$gt;
  if ("$lte" in condition) return (value instanceof Date || typeof value === "number") && value <= condition.$lte;
  return isDeepStrictEqual(value, condition);
}

function matches(row: Document, filter: Document): boolean {
  return Object.entries(filter).every(([key, condition]) => key === "$or"
    ? (condition as Document[]).some(test => matches(row, test))
    : accepts(key.split(".").reduce((doc, field) => doc?.[field], row), condition));
}

function apply(row: Document, update: Document) {
  for (const [operator, values] of Object.entries(update)) {
    if (operator === "$setOnInsert") continue;
    for (const [path, value] of Object.entries(values as Document)) {
      const fields = path.split(".");
      const key = fields.pop()!;
      const owner = fields.reduce((doc, field) => doc[field] ??= {}, row);
      if (operator === "$unset") delete owner[key];
      else if (operator === "$inc") owner[key] = (owner[key] ?? 0) + Number(value);
      else if (operator === "$max") owner[key] = Math.max(owner[key] ?? 0, Number(value));
      else if (operator === "$set") owner[key] = structuredClone(value);
      else if (operator === "$push") {
        const values = value && typeof value === "object" && "$each" in value ? (value as Document).$each : [value];
        (owner[key] ??= []).push(...structuredClone(values));
      }
      else throw new Error(`Unsupported update ${operator}`);
    }
  }
}

export function collection(initial: Document[] = []) {
  const rows = structuredClone(initial);
  const all = (filter: Document) => rows.filter(row => matches(row, filter));
  const insert = (row: Document) => {
    if (rows.some(existing => existing._id === row._id)) throw new Error(`Duplicate fixture key: ${row._id}`);
    rows.push(structuredClone(row));
  };
  const updateOne = vi.fn(async (filter: Document, patch: Document) => {
    const row = all(filter)[0];
    if (row) apply(row, patch);
    else if (patch.$setOnInsert) insert(patch.$setOnInsert);
    return { matchedCount: Number(Boolean(row)), modifiedCount: Number(Boolean(row)) };
  });
  return {
    rows,
    find: (filter: Document) => ({
      sort() { return this; }, limit() { return this; }, async toArray() { return structuredClone(all(filter)); },
    }),
    aggregate: ([stage]: Document[]) => ({ toArray: async () => structuredClone(all(stage.$match)) }),
    findOne: async (filter: Document) => structuredClone(all(filter)[0] ?? null),
    findOneAndUpdate: vi.fn(async (filter: Document, patch: Document) => {
      const row = all(filter)[0]; if (!row) return null;
      apply(row, patch); return structuredClone(row);
    }),
    updateOne: (filter: Document, patch: Document) => updateOne(filter, patch),
    writes: updateOne,
    updateMany: vi.fn(async (filter: Document, patch: Document) => {
      const matched = all(filter); matched.forEach(row => apply(row, patch)); return { matchedCount: matched.length };
    }),
    bulkWrite: vi.fn(async (writes: { updateOne: { filter: Document; update: Document } }[]) => {
      let matchedCount = 0;
      for (const { updateOne: write } of writes) matchedCount += (await updateOne(write.filter, write.update)).matchedCount;
      return { matchedCount };
    }),
    insertOne: vi.fn(async (row: Document) => { insert(row); }),
    insertMany: vi.fn(async (docs: Document[]) => { docs.forEach(insert); }),
    deleteOne: vi.fn(async (filter: Document) => { const i = rows.findIndex(row => matches(row, filter)); if (i >= 0) rows.splice(i, 1); }),
    deleteMany: vi.fn(async (filter: Document) => { for (const row of all(filter)) rows.splice(rows.indexOf(row), 1); }),
  };
}
