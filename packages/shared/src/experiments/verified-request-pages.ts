// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduler } from "node:timers/promises";
import { assertExperimentRequestEntryBudget } from "./layout.js";
import { experimentRequestIdentity } from "./routing.js";
import type { ExperimentRequestState, FixedPayload } from "./types.js";

type RequestIdentity = Pick<ExperimentRequestState, "requestId" | "runId" | "taxonomyOutcome">;
type InsertState = (position: number, state: ExperimentRequestState) => void;
type VectorIndex = import("node:sqlite").DatabaseSync;

/** Uniqueness plus the exact count of in-range positions proves there are no holes. */
async function buildIndex(
  db: VectorIndex,
  entryCount: number,
  populate: (insert: InsertState) => Promise<void>,
): Promise<void> {
  // Private, disposable index: rollback/recovery is unnecessary. The primary key
  // serves both ordered scans without a sort; the unique index lives on disk too.
  db.exec(`
    PRAGMA cache_size = -2048;
    PRAGMA journal_mode = OFF;
    CREATE TABLE vector (
      position INTEGER PRIMARY KEY,
      request_key TEXT NOT NULL UNIQUE,
      member TEXT NOT NULL,
      state TEXT NOT NULL
    );
    BEGIN;
  `);
  const insert = db.prepare("INSERT INTO vector VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING");
  let count = 0;
  await populate((position, state) => {
    if (!Number.isSafeInteger(position) || position < 0 || position >= entryCount) {
      throw new Error("Experiment payload position out of range");
    }
    assertExperimentRequestEntryBudget(state);
    // JSON strings preserve even embedded NULs and unpaired UTF-16 surrogates.
    const result = insert.run(
      position,
      JSON.stringify(state.requestId),
      JSON.stringify(experimentRequestIdentity(state)),
      JSON.stringify(state),
    );
    if (result.changes !== 1) throw new Error("Duplicate experiment requestId or vector position");
    count++;
  });
  if (count !== entryCount) {
    throw new Error(`Experiment payload expected ${entryCount} entries but loaded ${count}`);
  }
  db.exec("COMMIT");
}

/** Hash the same JSON array bytes as the writer, including [] for an empty vector. */
async function verifyFingerprints(
  db: VectorIndex,
  payloadFingerprint: string,
  vectorFingerprint: string,
): Promise<void> {
  const payloadHash = createHash("sha256").update("[");
  const vectorHash = createHash("sha256").update("[");
  let verified = 0;
  const states = db.prepare("SELECT member, state FROM vector ORDER BY position");
  for (const row of states.iterate()) {
    if (verified > 0) {
      payloadHash.update(",");
      vectorHash.update(",");
    }
    payloadHash.update(row.state as string);
    vectorHash.update(row.member as string);
    if (++verified % 1024 === 0) await scheduler.yield();
  }
  if (payloadHash.update("]").digest("base64url") !== payloadFingerprint) {
    throw new Error("Experiment payload fingerprint mismatch");
  }
  if (vectorHash.update("]").digest("base64url") !== vectorFingerprint) {
    throw new Error("Experiment execution vector fingerprint mismatch");
  }
}

/** Snapshot all buckets on disk, verify in vector order, then replay only identities. */
export async function* verifiedRequestPages(
  payload: FixedPayload<ExperimentRequestState>,
  vectorFingerprint: string,
  pageSize: number,
  populate: (insert: InsertState) => Promise<void>,
  includeTaxonomyOutcome = false,
): AsyncGenerator<readonly RequestIdentity[]> {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
    throw new RangeError("Experiment vector pageSize must be a positive safe integer");
  }
  // A caller asking for the entire vector still receives bounded pages.
  const limit = Math.min(pageSize, 1024);
  const { DatabaseSync } = await import("node:sqlite");
  const directory = await mkdtemp(join(tmpdir(), "scope-experiment-vector-"));
  try {
    const db = new DatabaseSync(join(directory, "vector.sqlite"));
    try {
      await buildIndex(db, payload.entryCount, populate);
      await verifyFingerprints(db, payload.payloadFingerprint, vectorFingerprint);

      // Never re-read Mongo after verification: mutable projections may have advanced.
      let page: RequestIdentity[] = [];
      const members = db.prepare(includeTaxonomyOutcome
        ? "SELECT state AS value FROM vector ORDER BY position"
        : "SELECT member AS value FROM vector ORDER BY position");
      for (const row of members.iterate()) {
        const { requestId, runId, taxonomyOutcome }: RequestIdentity = JSON.parse(row.value as string);
        page.push({ requestId, runId, ...(taxonomyOutcome && { taxonomyOutcome }) });
        if (page.length === limit) {
          yield page;
          page = [];
        }
      }
      if (page.length) yield page;
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
