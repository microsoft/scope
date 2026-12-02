// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Collection, Document } from "mongodb";
import { expect, it, vi } from "vitest";
import { ExperimentStore } from "./experiment-store.js";
import { assignExperimentRequestBucket, computeExperimentChunkId } from "./routing.js";
import {
  EXPERIMENT_REQUEST_BUCKET_ASSIGNMENT_VERSION as assignmentVersion,
  EXPERIMENT_STORAGE_PROFILE_VERSION as storageProfileVersion,
  type ExperimentDocument,
  type ExperimentExecutionHistoryDocument,
  type ExperimentRequestState,
} from "./types.js";

type FixtureDatabase = import("node:sqlite").DatabaseSync;
const memberCount = 250_000;
const bucketCount = 12_500;
const input = { projectId: "p", experimentId: "e", experimentExecutionId: "x" };
const identity = { projectId: "p", experimentId: "e", ownerId: "x", generation: 1 };
const now = new Date("2026-01-01T00:00:00Z");

function stateAt(position: number): ExperimentRequestState {
  return { requestId: `request-${position}`, runId: `run-${position}`, dependencies: [], blockers: [] };
}

/** Persist Mongo-shaped documents locally. Neither the fixture nor the oracle holds 250k states. */
function persistNativeVector(db: FixtureDatabase): string {
  db.exec(`
    PRAGMA cache_size = -1024;
    PRAGMA journal_mode = OFF;
    CREATE TABLE positions(bucket INTEGER, position INTEGER, PRIMARY KEY(bucket, position)) WITHOUT ROWID;
    CREATE TABLE documents(id TEXT PRIMARY KEY, json TEXT);
    BEGIN;
  `);
  const assign = db.prepare("INSERT INTO positions VALUES (?, ?)");
  const payloadHash = createHash("sha256").update("[");
  const vectorHash = createHash("sha256").update("[");
  for (let position = 0; position < memberCount; position++) {
    const state = stateAt(position);
    const { requestId, runId } = state;
    assign.run(assignExperimentRequestBucket(requestId, bucketCount), position);
    const delimiter = position === 0 ? "" : ",";
    payloadHash.update(delimiter).update(JSON.stringify(state));
    vectorHash.update(delimiter).update(JSON.stringify({ requestId, runId }));
  }
  const payloadFingerprint = payloadHash.update("]").digest("base64url");
  const vectorFingerprint = vectorHash.update("]").digest("base64url");

  // Hash routing interleaves positions. Persist each actual bucket under its deterministic ID.
  const positions = db.prepare("SELECT position FROM positions WHERE bucket = ? ORDER BY position");
  const save = db.prepare("INSERT INTO documents VALUES (?, ?)");
  const chunkIds: string[] = [];
  for (let chunkIndex = 0; chunkIndex < bucketCount; chunkIndex++) {
    const _id = computeExperimentChunkId({ ...identity, kind: "requests", chunkIndex });
    const entries = Array.from(positions.iterate(chunkIndex), (row) => {
      const position = row.position as number;
      return { position, state: stateAt(position) };
    });
    save.run(_id, JSON.stringify({
      _id, ...identity, kind: "requests", chunkIndex, bucketCount, storageProfileVersion,
      assignmentVersion, payloadFingerprint, version: 1, entries, createdAt: now, updatedAt: now,
    }));
    chunkIds.push(_id);
  }
  const root: ExperimentDocument = {
    _id: input.experimentId, experimentId: input.experimentId, projectId: input.projectId,
    metadata: { name: "Native-size vector" }, stateVersion: 1, storageProfileVersion,
    revision: {
      experimentRevisionId: "r", revisionNumber: 1, memberCount, membershipFingerprint: "m",
      definitionFingerprint: "d", reportTemplateIds: [], createdAt: now,
    },
    execution: {
      experimentExecutionId: input.experimentExecutionId, attemptNumber: 1, version: 1,
      requests: {
        storage: "chunked", entryCount: memberCount, payloadFingerprint, payloadVersion: 1,
        assignmentVersion, bucketCount, chunkIds,
      },
      vectorFingerprint, handlerSummary: {}, reportTemplates: {}, blocking: [], createdAt: now, updatedAt: now,
    },
    createdAt: now, updatedAt: now, finalizedAt: now,
  };
  save.run(root._id, JSON.stringify(root));
  db.exec("COMMIT");
  return chunkIds.at(-1)!;
}

it("replays 250,000 persisted hash-bucket members exactly, rejecting a final-bucket hole before yielding", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const directory = await mkdtemp(join(process.cwd(), ".vector-scale-test-"));
  for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, directory);
  try {
    const db = new DatabaseSync(join(directory, "fixture.sqlite"));
    try {
      const lastChunk = persistNativeVector(db);
      const fetch = db.prepare("SELECT json FROM documents WHERE id = ?");
      const loadDocument = (id: string): Document => JSON.parse(fetch.get(id)!.json as string);
      let chunkReads = 0;
      const store = new ExperimentStore({
        experiments: {
          findOne: (filter: Document) => loadDocument(String(filter._id)),
        } as unknown as Collection<ExperimentDocument>,
        executions: {} as Collection<ExperimentExecutionHistoryDocument>,
        chunks: {
          findOne: (filter: Document) => {
            chunkReads++;
            return loadDocument(String(filter._id));
          },
        } as unknown as Collection,
      });

      // Even an oversized page request must not turn into a materialized 250k-member vector.
      let count = 0;
      let pages = 0;
      let maxPage = 0;
      let first: Pick<ExperimentRequestState, "requestId" | "runId"> | undefined;
      let last: typeof first;
      for await (const page of store.iterateExecutionRequestPages(input, memberCount)) {
        if (pages === 0) {
          expect(chunkReads).toBe(bucketCount);
          first = page[0];
        }
        pages++;
        maxPage = Math.max(maxPage, page.length);
        for (const { requestId, runId } of page) {
          if (requestId !== `request-${count}` || runId !== `run-${count}`) {
            throw new Error(`Incorrect request/run pair at position ${count}`);
          }
          count++;
        }
        last = page.at(-1);
      }
      expect({ count, pages, maxPage, chunkReads }).toEqual({
        count: memberCount, pages: 245, maxPage: 1024, chunkReads: bucketCount,
      });
      expect(first).toEqual({ requestId: "request-0", runId: "run-0" });
      expect(last).toEqual({ requestId: "request-249999", runId: "run-249999" });

      // A late hole in the persisted fixture must prevent even the very first single-member page.
      const chunk = loadDocument(lastChunk);
      const entries = chunk.entries as { position: number; state: ExperimentRequestState }[];
      expect(entries.pop()).toBeDefined();
      db.prepare("UPDATE documents SET json = ? WHERE id = ?").run(JSON.stringify(chunk), lastChunk);
      const corrupt = store.iterateExecutionRequestPages(input, 1)[Symbol.asyncIterator]();
      await expect(corrupt.next()).rejects.toThrow("loaded 249999");
      expect(await readdir(directory)).toEqual(["fixture.sqlite"]);
    } finally {
      db.close();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);
