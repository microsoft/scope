// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { gzipSync } from "node:zlib";
import express from "express";
import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import type { DequeuedMessageItem } from "@azure/storage-queue";
import type { Document } from "mongodb";
import { describe, expect, it } from "vitest";
import {
  pendingTaxonomyReadout, TAXONOMY_LIMITS, TAXONOMY_PARTS, TaxonomyPartsSummarySchema,
  taxonomySha256, type ExperimentDocument, type TaxonomyReadoutJob,
} from "shared";
import { persistNativeVector } from "../../../../packages/shared/src/testing/native-experiment-vector.js";
import { RegisteredReadoutQueueProcessor } from "../../../workers/readout/src/registered-readout-queue-processor.js";
import type { RouteContext } from "../route-context.js";
import { useTestServer } from "../test-server.js";
import { registerTaxonomyReadoutRoutes } from "./taxonomy-readout.js";

const pin = { taxonomyRevisionId: "catalog-revision", ref: "catalog@r1", contentSha256: "a".repeat(64) };
const timestamp = new Date(0);
const failure = "ATIF capture failed";
// Deterministic incompressible evidence: both wire and expanded input exceed the former aggregate limit.
const task = Buffer.concat(Array.from({ length: 1200 }, (_, i) =>
  createHash("sha256").update(`fixture-${i}`).digest())).toString("base64");
const population = 250_000;
const pair = (i: number) => ({ requestId: `request-${i}`, runId: `run-${i}` });
const state = (i: number) => i % 256 === 0 || i === population - 1 ? "completed"
  : i % 10 === 3 ? "missing" : i % 7 === 0 ? "runtime-failure" : "not-evaluable";

function evidence(i: number) {
  const member = pair(i);
  return Buffer.from(JSON.stringify({
    run: { id: member.runId, scenario: { id: "s", label: "Scenario", task }, profile: { id: "p", label: "Profile" } },
    results: [], metadata: { ...member, taxonomyRevisionId: pin.taxonomyRevisionId, taxonomyRef: pin.ref },
  }));
}

function attempt(i: number) {
  const member = pair(i);
  const status = state(i);
  const run = { _id: member.runId, handlerStatus: { "pp-taxonomy": { status: "done", updatedAt: timestamp } } };
  if (status === "runtime-failure") return { ...run, handlerStatus: { "pp-atif": { status: "failed", error: failure } } };
  if (status === "completed") {
    const bytes = evidence(i);
    return { ...run, taxonomyEvaluation: {
      taxonomyRevisionId: pin.taxonomyRevisionId, schemaVersion: "scope/taxonomy-run-result/v1",
      url: `input-${i}.gz`, sizeBytes: bytes.length, contentSha256: taxonomySha256(bytes),
    } };
  }
  return { ...run, taxonomyNotEvaluable: { taxonomyRevisionId: pin.taxonomyRevisionId, reason: "no-atif" } };
}

/** Drive the registered production consumer without constructing network clients or polling a real queue. */
class FixtureDelivery extends RegisteredReadoutQueueProcessor {
  deliver(root: ExperimentDocument, job: TaxonomyReadoutJob) {
    return this.handleRequest(root, { messageId: "notice" } as DequeuedMessageItem,
      { popReceipt: "receipt", stop: () => "receipt" }, async () => {}, job);
  }
}

describe("typed Taxonome native population", () => {
  const app = express();
  const server = useTestServer(app);

  it("publishes and reads all 250,000 ordered pairs using bounded collection pages, upload blocks, and authenticated parts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "taxonomy-250k-"));
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(directory, "fixture.sqlite"));
    try {
      // Real ExperimentStore will verify and spool these persisted, interleaved chunks before yielding pages.
      const { root, bucketCount } = persistNativeVector(db);
      root.execution.taxonomy = root.revision.taxonomy = pin;
      const fetchChunk = db.prepare("SELECT json FROM documents WHERE id = ?");
      let chunkReads = 0, requestReads = 0, maxPage = 0, maxHistory = 0;
      const mongo = {
        collection(name: string) {
          if (name === "experiment-chunks") return { findOne: (q: Document) => {
            chunkReads++;
            return JSON.parse(fetchChunk.get(q._id)!.json as string) as Document;
          } };
          if (name === "requests") return { find: (q: Document, o: Document) => ({ toArray: async () => {
            const ids: string[] = q._id.$in;
            if (q.projectId !== "p" || ids.length !== o.limit) throw new Error("Unbounded/unscoped request query");
            requestReads += ids.length;
            maxPage = Math.max(maxPage, ids.length);
            return ids.flatMap(_id => {
              const i = Number(_id.slice(8));
              if (state(i) === "missing") return [];
              // Every seventeenth extant request has advanced; only history contains the selected result.
              return [{ _id, run: i % 17 === 0 ? { _id: "newer" } : attempt(i) }];
            }).reverse();
          } }) };
          if (name === "runs") return { find: (q: Document, o: Document) => ({ toArray: async () => {
            const refs: { requestId: string; _id: string }[] = q.$or;
            if (q.projectId !== "p" || refs.length !== o.limit) throw new Error("Unbounded/unscoped history query");
            maxHistory = Math.max(maxHistory, refs.length);
            return refs.map(({ requestId, _id }) => {
              const exact = attempt(Number(requestId.slice(8)));
              if (exact._id !== _id) throw new Error("Wrong history lookup");
              return { ...exact, requestId, projectId: "p" };
            }).reverse();
          } }) };
          if (name === "experiment-executions") return { findOne: async () => null };
          throw new Error(`Unexpected collection: ${name}`);
        },
      };

      // Only persistence and transport are fake. Observe the actual application's queued/claimed/done writes.
      const apply = (q: Document, update: Document) => {
        if (q._id !== "e" || q.projectId !== "p" || q["execution.experimentExecutionId"] !== "x" ||
            q["execution.taxonomy.taxonomyRevisionId"] !== pin.taxonomyRevisionId) throw new Error("Unfenced write");
        const previous = root.execution.taxonomyReadout;
        if (q["execution.taxonomyReadout.claimToken"] && q["execution.taxonomyReadout.claimToken"] !== previous?.claimToken) {
          throw new Error("Wrong generation");
        }
        if (q["execution.taxonomyReadout.ownerToken"] && q["execution.taxonomyReadout.ownerToken"] !== previous?.ownerToken) {
          throw new Error("Wrong lease");
        }
        if (update.$set?.["execution.taxonomyReadout"]) root.execution.taxonomyReadout = update.$set["execution.taxonomyReadout"];
        else if (previous) {
          if (update.$set?.["execution.taxonomyReadout.ownerToken"]) previous.ownerToken = update.$set["execution.taxonomyReadout.ownerToken"];
          previous.leaseExpiresAt = update.$set?.["execution.taxonomyReadout.leaseExpiresAt"] ??
            update.$max?.["execution.taxonomyReadout.leaseExpiresAt"] ?? previous.leaseExpiresAt;
        }
        root.execution.version += update.$inc?.["execution.version"] ?? 0;
        return { matchedCount: 1 };
      };
      const experiments = {
        findOne: async (q: Document, opts?: Document) => {
          if (q._id !== "e" || q.projectId !== "p") return null;
          return opts?.projection ? { _id: "e" } : root;
        },
        findOneAndUpdate: async (q: Document, update: Document) => { apply(q, update); return root; },
        updateOne: async (q: Document, update: Document) => apply(q, update),
      };

      let inputWire = 0, inputExpanded = 0, maxUploadBlock = 0, maxBlobReadBlock = 0;
      // Disk storage prevents the test doubles from hiding an unbounded in-memory readout.
      const storage = {
        async uploadJsonStream(path: string, stream: Readable) {
          const target = join(directory, path);
          await mkdir(dirname(target), { recursive: true });
          await pipeline(stream, new Transform({ transform(chunk: Buffer, _encoding, done) {
            maxUploadBlock = Math.max(maxUploadBlock, chunk.length); done(null, chunk);
          } }), createWriteStream(target));
          return path;
        },
        async uploadText(path: string, text: string) {
          const target = join(directory, path);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, text);
          return path;
        },
        async openBlobReadStream(path: string) {
          const input = /^input-(\d+)\.gz$/.exec(path);
          if (input) {
            const bytes = evidence(Number(input[1]));
            const compressed = gzipSync(bytes, { level: 1 });
            inputExpanded += bytes.length; inputWire += compressed.length;
            return { body: Readable.from([compressed]), contentLength: compressed.length };
          }
          const target = join(directory, path);
          const body = createReadStream(target, { highWaterMark: TAXONOMY_PARTS.blockBytes });
          // Measure without attaching a flowing-mode listener before the production reader consumes the stream.
          const measured = body.pipe(new Transform({ transform(chunk: Buffer, _encoding, done) {
            maxBlobReadBlock = Math.max(maxBlobReadBlock, chunk.length); done(null, chunk);
          } }));
          return { body: measured, contentLength: (await stat(target)).size };
        },
      };
      registerTaxonomyReadoutRoutes({
        app, registry: new OpenAPIRegistry(), featureFlagCollection: { findOne: async () => ({ enabled: true }) },
        experimentCollection: experiments, experimentChunksCollection: mongo.collection("experiment-chunks"),
        experimentExecutionsCollection: mongo.collection("experiment-executions"), blobStorage: storage,
      } as unknown as RouteContext);
      const address = server().address();
      if (!address || typeof address === "string") throw new Error("Missing test HTTP port");
      const route = `http://127.0.0.1:${address.port}/api/v1/experiments/e/taxonomy-readout`;
      const accepted = await fetch(`${route}/retry?projectId=p`, { method: "POST" });
      expect(accepted.status).toBe(202);
      expect(await accepted.json()).toMatchObject({ status: "processing", experimentExecutionId: "x" });
      expect(requestReads).toBe(0);
      const job = pendingTaxonomyReadout(root);
      if (!job) throw new Error("Accepted intent was not dispatchable");
      let acknowledgements = 0;
      const worker: FixtureDelivery = Object.assign(Object.create(FixtureDelivery.prototype), {
        db: mongo, collection: experiments, blobStorage: storage, safeDeleteMessage: async () => { acknowledgements++; },
      });
      await worker.deliver(root, job);
      const status = await fetch(`${route}?projectId=p`);
      expect(await status.json()).toMatchObject({ status: "done", experimentExecutionId: "x" });
      expect(acknowledgements).toBe(1);

      // Inspect every byte and tuple via production HTTP, not via a second test-side read of the staged blobs.
      const indexResponse = await fetch(`${route}/json?projectId=p`);
      expect(indexResponse.status).toBe(200);
      const index = TaxonomyPartsSummarySchema.parse(await indexResponse.json());
      expect(Number(indexResponse.headers.get("X-Taxonome-Parts"))).toBe(index.partCount);
      expect(index.memberCount).toBe(population);
      expect(index.totalBytes).toBeGreaterThan(TAXONOMY_PARTS.partBytes);
      expect(root.execution.taxonomyReadout).not.toHaveProperty("groups");
      const publicationBytes = Buffer.byteLength(JSON.stringify(root.execution.taxonomyReadout));
      expect(publicationBytes).toBeLessThan(2048);
      const hash = createHash("sha256");
      const decoder = new StringDecoder();
      const stateCounts = new Map<string, number>();
      let seen = 0, bytes = 0, maxPart = 0, maxHttpBlock = 0, carry = "", header = false, closed = false;
      let first: ReturnType<typeof pair> | undefined;
      let last: ReturnType<typeof pair> | undefined;
      function verifyLine(line: string) {
        if (!header) {
          const metadata = JSON.parse(line + "]}") as { experimentExecutionId: string; taxonomy: typeof pin };
          expect(metadata).toMatchObject({ experimentExecutionId: "x", taxonomy: pin });
          header = true;
          return;
        }
        if (line === "]}") { closed = true; return; }
        if (closed) throw new Error("Unexpected data after JSON trailer");
        const row = JSON.parse(line.replace(/,$/, "")) as {
          requestId: string; runId: string; state: string; reason?: string; error?: string;
          result?: { run: { id: string; scenario: { task: string } }; metadata: { requestId: string; taxonomyRevisionId: string } };
        };
        const expected = pair(seen);
        if (row.requestId !== expected.requestId || row.runId !== expected.runId || row.state !== state(seen) ||
            (row.state === "runtime-failure" && row.error !== failure) ||
            (row.state === "not-evaluable" && row.reason !== "no-atif") ||
            (row.state === "completed" && (row.result?.metadata.requestId !== expected.requestId ||
              row.result.run.id !== expected.runId || row.result.metadata.taxonomyRevisionId !== pin.taxonomyRevisionId ||
              row.result.run.scenario.task !== task))) throw new Error(`Incorrect member ${seen}`);
        if (seen === 0) first = { requestId: row.requestId, runId: row.runId };
        last = { requestId: row.requestId, runId: row.runId };
        stateCounts.set(row.state, (stateCounts.get(row.state) ?? 0) + 1);
        seen++;
      }
      for (let part = 0; part < index.partCount; part++) {
        const res = await fetch(`${route}/json?projectId=p&part=${part}&generation=${encodeURIComponent(index.generation)}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("application/octet-stream");
        let partBytes = 0;
        if (!res.body) throw new Error("Missing HTTP part");
        for await (const chunk of Readable.fromWeb(res.body)) {
          const block: Buffer = chunk;
          maxHttpBlock = Math.max(maxHttpBlock, block.length);
          partBytes += block.length;
          hash.update(block);
          const lines = (carry + decoder.write(block)).split("\n");
          carry = lines.pop()!;
          lines.forEach(verifyLine);
        }
        maxPart = Math.max(maxPart, partBytes);
        bytes += partBytes;
      }
      verifyLine(carry + decoder.end());
      expect({ seen, first, last, closed, bytes }).toEqual({
        seen: population, first: pair(0), last: pair(population - 1), closed: true, bytes: index.totalBytes,
      });
      expect(hash.digest("hex")).toBe(index.sha256);
      expect(requestReads).toBe(population * 2); // readiness pass and content pass
      expect(chunkReads).toBe(bucketCount * 2);
      expect(maxPage).toBe(TAXONOMY_LIMITS.page);
      expect(maxHistory).toBeGreaterThan(0);
      expect(maxHistory).toBeLessThanOrEqual(maxPage);
      expect(Math.min(inputWire, inputExpanded)).toBeGreaterThan(TAXONOMY_PARTS.partBytes);
      expect(maxUploadBlock).toBeLessThanOrEqual(TAXONOMY_PARTS.blockBytes);
      expect(maxBlobReadBlock).toBeLessThanOrEqual(TAXONOMY_PARTS.blockBytes);
      expect(maxHttpBlock).toBeLessThanOrEqual(maxPart);
      expect(maxPart).toBeLessThanOrEqual(TAXONOMY_PARTS.partBytes);
      const markdown = await fetch(`${route}/markdown?projectId=p`);
      expect(markdown.status).toBe(200);
      const preview = await markdown.text();
      expect(preview).toContain(`Exact runs (32 of ${population})`);
      for (const [result, count] of stateCounts) expect(preview).toContain(`- ${result}: ${count}\n`);
      console.info({ seen, first, last, bytes, inputWire, inputExpanded, requestReads, chunkReads, maxPage,
        maxHistory, maxUploadBlock, maxBlobReadBlock, maxHttpBlock, maxPart, publicationBytes,
        parts: index.partCount, stateCounts: Object.fromEntries(stateCounts) });
    } finally {
      db.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 120_000);
});
