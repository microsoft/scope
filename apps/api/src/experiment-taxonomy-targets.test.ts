// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { isDeepStrictEqual } from "node:util";
import type { Collection, Db, Document } from "mongodb";
import type { DequeuedMessageItem, QueueClient } from "@azure/storage-queue";
import { ExperimentStore, type RequestDocument } from "shared";
import { describe, expect, it, vi } from "vitest";
import { HandlerDispatcher } from "../../scheduler/src/handler-dispatcher.js";
import { PostProcessor } from "../../workers/post-processor/src/post-processor.js";
import { TaxonomeHandler } from "../../workers/post-processor/src/handlers/taxonome-handler.js";
import { creationIntents, repairExperimentCreations } from "./experiment-creation.js";
import { ExperimentMembershipCoordinator, type ExperimentMembershipCollections } from "./experiment-membership.js";

// Model only the Mongo predicates/writes exercised by these inline-vector cases.
// All journal transitions, membership CAS, root parsing, dispatch and replay use production code.
function accepts(value: unknown, condition: Document): boolean {
  if (!condition || typeof condition !== "object") return value === condition;
  if ("$exists" in condition) return (value !== undefined) === condition.$exists;
  if ("$ne" in condition) return !isDeepStrictEqual(value, condition.$ne);
  if ("$in" in condition) return condition.$in.includes(value);
  if ("$nin" in condition) return !condition.$nin.includes(value);
  if ("$not" in condition) return !accepts(value, condition.$not);
  if ("$lt" in condition) return typeof value === "number" && value < condition.$lt;
  if ("$gte" in condition) return typeof value === "number" && value >= condition.$gte;
  if ("$gt" in condition) return typeof value === "number" && value > condition.$gt;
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
      else throw new Error(`Unsupported update ${operator}`);
    }
  }
}

function collection(initial: Document[] = []) {
  const rows = structuredClone(initial);
  const all = (filter: Document) => rows.filter(row => matches(row, filter));
  const updateOne = async (filter: Document, patch: Document) => {
    const row = all(filter)[0];
    if (row) apply(row, patch);
    else if (patch.$setOnInsert) rows.push(structuredClone(patch.$setOnInsert));
    return { matchedCount: Number(Boolean(row)), modifiedCount: Number(Boolean(row)) };
  };
  return {
    rows,
    find: (filter: Document) => ({
      sort() { return this; }, limit() { return this; }, async toArray() { return structuredClone(all(filter)); },
    }),
    findOne: async (filter: Document) => structuredClone(all(filter)[0] ?? null),
    findOneAndUpdate: async (filter: Document, patch: Document) => {
      const row = all(filter)[0]; if (!row) return null;
      apply(row, patch); return structuredClone(row);
    },
    updateOne,
    updateMany: async (filter: Document, patch: Document) => {
      const matched = all(filter); matched.forEach(row => apply(row, patch)); return { matchedCount: matched.length };
    },
    bulkWrite: vi.fn(async (writes: { updateOne: { filter: Document; update: Document } }[]) => {
      let matchedCount = 0;
      for (const { updateOne: write } of writes) matchedCount += (await updateOne(write.filter, write.update)).matchedCount;
      return { matchedCount };
    }),
    insertOne: async (row: Document) => { rows.push(structuredClone(row)); },
    deleteOne: async (filter: Document) => { const index = rows.findIndex(row => matches(row, filter)); if (index >= 0) rows.splice(index, 1); },
  };
}

/** Substitute only storage, acknowledgements and notices; these deliveries run the real handler and claim/final writes. */
class OfflinePostProcessor extends PostProcessor {
  constructor(requests: Collection<RequestDocument>, db: Db) {
    super({ mongoUri: "mongodb://localhost", mongoDatabase: "test", mongoCollection: "requests",
      queueName: "post", storageAccountName: "devstoreaccount1", storageConnectionString: "UseDevelopmentStorage=true",
      redisHost: "localhost", redisPort: 6379, redisPassword: "", batchSize: 1, pollIntervalMs: 1000 });
    this.collection = requests;
    this.db = db;
    this.registerHandler(new TaxonomeHandler(() => { throw new Error("model must not run"); }));
  }
  protected override async safeDeleteMessage() {}
  async deliver(requestId: string, payload: Document) {
    const doc = await this.collection.findOne({ _id: requestId });
    await this.handleRequest(doc!, { messageId: "test" } as DequeuedMessageItem,
      { popReceipt: "test", stop: () => "test" }, async () => undefined, payload);
  }
}

describe("published exact Taxonome targets", () => {
  it("recovers a lost create/attach, re-arms old skip-done, reuses matching artifacts and fences unrelated attempts", async () => {
    const pin = { taxonomyRevisionId: "pin", ref: "catalog@r1", contentSha256: "a".repeat(64) };
    const scope = { projectId: "p", experimentId: "e" };
    const terminal = { status: "done", updatedAt: new Date(0), version: 1 };
    const artifact = { taxonomyRevisionId: "pin", url: "blob", schemaVersion: "1", contentSha256: "b".repeat(64), sizeBytes: 123 };
    const request = (_id: string, outcome?: Document) => ({ _id, projectId: "p", run: { _id: `run:${_id}`, status: "done",
      reportsTriggeredAt: new Date(1), handlerStatus: { "pp-taxonomy": terminal, "pp-atif": { ...terminal, claimId: "atif" } },
      ...outcome } });
    const unrelated = request("unrelated");
    const requests = collection([request("skip"), request("matching", { taxonomyEvaluation: artifact }),
      request("later", { taxonomyEvaluation: { ...artifact, taxonomyRevisionId: "other-pin" } }), unrelated]);
    const intents = collection();
    const db = { collection: () => intents } as unknown as Db;
    const stores = { requests, experiments: collection(), executions: collection(), chunks: collection() } as unknown as ExperimentMembershipCollections;
    const membership = new ExperimentMembershipCoordinator(stores);

    // Drop the exact-target write after root publication. A real journal recovery has
    // neither the original HTTP request nor its in-memory request/run vector.
    const bulk = requests.bulkWrite.getMockImplementation()!;
    let crash = true;
    requests.bulkWrite.mockImplementation(async writes => {
      if (crash && writes[0]?.updateOne.update.$set?.["run.taxonomyTarget"]) {
        crash = false; throw new Error("target write interrupted");
      }
      return bulk(writes);
    });
    await expect(membership.createFromExisting({
      ...scope, experimentRevisionId: "rev", experimentExecutionId: "exec", metadata: { name: "Existing" },
      requestIds: ["skip", "matching"], taxonomy: pin, intents: creationIntents(db),
    })).rejects.toThrow("target write interrupted");
    expect(intents.rows[0]?.phase).toBe("publishing");
    intents.rows[0]!.repairAfter = new Date(0);
    const store = new ExperimentStore(stores);
    expect(await repairExperimentCreations({ ...stores, creationIntents: creationIntents(db) }, store, 1)).toBe(1);
    expect(intents.rows).toHaveLength(0);
    const skipped = await requests.findOne({ _id: "skip" });
    expect(skipped?.run.taxonomyTarget).toEqual({ ...pin, experimentId: "e", experimentExecutionId: "exec" });
    expect(skipped?.run.handlerStatus).not.toHaveProperty("pp-taxonomy");
    expect((await requests.findOne({ _id: "matching" }))?.run).toMatchObject({
      taxonomyEvaluation: artifact, handlerStatus: { "pp-taxonomy": terminal },
    });

    // The later membership endpoint's normal delta publication uses the same repair.
    const added = await membership.add({ ...scope, expectedExperimentRevisionId: "rev", requestIds: ["later"] });
    const later = await requests.findOne({ _id: "later" });
    expect(later?.run.taxonomyTarget).toEqual({ ...pin, experimentId: "e",
      experimentExecutionId: added.experiment.execution.experimentExecutionId });
    expect(later?.run).not.toHaveProperty("taxonomyEvaluation");
    expect(later?.run.handlerStatus).not.toHaveProperty("pp-taxonomy");

    // Finished members have no new coder or ATIF completion to wake the scheduler.
    // The real safety-net poll must discover exactly the newly eligible documents.
    const services = collection([
      { _id: "pp-atif", type: "post-process-handler", version: 1, autoBackfill: true, dependsOn: [], queue: "post", selector: "atif" },
      { _id: "pp-taxonomy", type: "post-process-handler", version: 2, autoBackfill: false, dependsOn: ["pp-atif"], queue: "post", selector: "taxonomy" },
      { _id: "dag-report-cutover", finishedAtFrom: new Date(1) },
    ]);
    const send = vi.fn(async (_body: string) => undefined);
    const scheduler = new HandlerDispatcher(requests as unknown as Collection<RequestDocument>,
      { collection: () => services } as unknown as Db,
      () => ({ createIfNotExists: async () => undefined, sendMessage: send }) as unknown as QueueClient);
    await scheduler.onHandlerComplete("skip", "old-run", "pp-atif", "done", "atif");
    scheduler.start();
    await scheduler.stop();
    const payload = (index: number): Document => JSON.parse(Buffer.from(send.mock.calls[index]![0], "base64").toString());
    expect(send.mock.calls).toHaveLength(2);
    expect([payload(0), payload(1)]).toEqual([
      expect.objectContaining({ requestId: "skip", runId: "run:skip", taxonomyTarget: skipped!.run.taxonomyTarget }),
      expect.objectContaining({ requestId: "later", runId: "run:later", taxonomyTarget: later!.run.taxonomyTarget }),
    ]);
    expect(await requests.findOne({ _id: "unrelated" })).toEqual(unrelated);

    // Move A's member to B under the very same pin, between the real worker's
    // claim and publication. Neither stale publication nor a redelivery can touch B.
    const worker = new OfflinePostProcessor(stores.requests, db);
    const write = requests.updateOne;
    let moved = false;
    vi.spyOn(requests, "updateOne").mockImplementation(async (filter, patch) => {
      if (!moved && patch.$set?.["run.taxonomyNotEvaluable"]) {
        moved = true;
        await membership.remove({ ...scope, expectedExperimentRevisionId: added.experiment.revision.experimentRevisionId, requestIds: ["skip"] });
        expect((await requests.findOne({ _id: "skip" }))?.run).not.toHaveProperty("taxonomyTarget");
        await membership.createFromExisting({ projectId: "p", experimentId: "b", experimentRevisionId: "b-rev", experimentExecutionId: "b-exec",
          metadata: { name: "Second owner" }, requestIds: ["skip"], taxonomy: pin, intents: creationIntents(db) });
      }
      return write(filter, patch);
    });
    vi.stubEnv("SCHEDULER_URL", "");
    try {
      await worker.deliver("skip", payload(0));
      const afterMove = (await requests.findOne({ _id: "skip" }))!;
      expect(afterMove.experimentId).toBe("b");
      expect(afterMove.run).not.toHaveProperty("taxonomyNotEvaluable");
      expect(afterMove.run.handlerStatus).not.toHaveProperty("pp-taxonomy");

      scheduler.start();
      await scheduler.stop();
      const b = payload(2);
      expect(b.taxonomyTarget).toEqual({ ...pin, experimentId: "b", experimentExecutionId: "b-exec" });
      await worker.deliver("skip", payload(0));
      expect((await requests.findOne({ _id: "skip" }))?.run.handlerStatus["pp-taxonomy"]).toMatchObject({
        status: "queued", dispatchId: b.dispatchId,
      });
      await worker.deliver("skip", b);
      expect((await requests.findOne({ _id: "skip" }))?.run).toMatchObject({
        taxonomyNotEvaluable: { taxonomyRevisionId: "pin", reason: "no-atif" },
        handlerStatus: { "pp-taxonomy": { status: "done", version: 2, taxonomyExecutionId: "b-exec" } },
      });
    } finally { vi.unstubAllEnvs(); }
  });
});
