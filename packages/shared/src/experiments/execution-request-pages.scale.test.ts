// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Collection, Document } from "mongodb";
import { expect, it, vi } from "vitest";
import { ExperimentStore } from "./experiment-store.js";
import { persistNativeVector } from "../testing/native-experiment-vector.js";
import type { ExperimentDocument, ExperimentExecutionHistoryDocument, ExperimentRequestState } from "./types.js";
const input = { projectId: "p", experimentId: "e", experimentExecutionId: "x" };

it("replays 250,000 persisted hash-bucket members exactly, rejecting a final-bucket hole before yielding", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const directory = await mkdtemp(join(process.cwd(), ".vector-scale-test-"));
  for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, directory);
  try {
    const db = new DatabaseSync(join(directory, "fixture.sqlite"));
    try {
      const { lastChunk, memberCount, bucketCount } = persistNativeVector(db);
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
