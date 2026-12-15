// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import {
  ExperimentStore, type ExperimentDocument, type ExperimentExecutionHistoryDocument, type RequestDocument,
} from "shared";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { creationIntents, repairExperimentCreations } from "./experiment-creation.js";
import { ExperimentMembershipCoordinator } from "./experiment-membership.js";

const uri = process.env.EXPERIMENT_TEST_MONGO_URI;
describe.runIf(uri)("existing Experiment membership on MongoDB", () => {
  const client = new MongoClient(uri ?? "mongodb://127.0.0.1");
  const db = client.db(`experiment-membership-${randomUUID()}`);
  const requests = db.collection<RequestDocument>("requests");
  const experiments = db.collection<ExperimentDocument>("experiments");
  const executions = db.collection<ExperimentExecutionHistoryDocument>("experiment-executions");
  const chunks = db.collection("experiment-chunks");
  const intents = creationIntents(db);
  const store = new ExperimentStore({ experiments, executions, chunks });
  const membership = new ExperimentMembershipCoordinator({ requests, experiments, executions, chunks });
  const scope = { projectId: "p", experimentId: "e" };
  const create = (ids: string[]) => membership.createFromExisting({
    ...scope, experimentRevisionId: "rev", experimentExecutionId: "exec", metadata: { name: "Original" }, requestIds: ids, intents,
  });
  const repair = () => repairExperimentCreations({ creationIntents: intents, requests, experiments }, store, 2);
  const due = () => intents.updateOne(scope, { $set: { repairAfter: new Date(0) } });

  /** Seed real standalone requests; no Experiment metadata is inferred from their configuration. */
  async function seed(ids: string[]) {
    await requests.insertMany(ids.map((_id): RequestDocument => ({
      _id, projectId: scope.projectId, workerType: "worker", profileId: "fixture", profileVersionId: "fixture@1", priority: 2,
      createdAt: new Date(0), scenario: { task: "preserve this", criteria: [] },
      run: { _id: `run:${_id}`, attemptNumber: 1, status: "done", logsUrl: "" },
    })));
  }
  beforeAll(() => client.connect());
  afterEach(async () => { vi.restoreAllMocks(); await db.dropDatabase(); });
  afterAll(() => client.close());

  it("recovers a crash before reserving any claims", async () => {
    await seed(["a"]);
    vi.spyOn(intents, "findOneAndUpdate").mockRejectedValueOnce(new Error("stopped"));
    await expect(create(["a"])).rejects.toThrow("stopped");
    expect(await intents.findOne(scope)).toMatchObject({ phase: "claiming", version: 0 });
    await due();
    expect((await Promise.all([repair(), repair()])).sort()).toEqual([0, 1]);
    expect(await requests.countDocuments({ _id: "a", experimentId: { $exists: false } })).toBe(1);
    expect(await intents.countDocuments()).toBe(0);
  });

  it("fences an in-flight partial batch before releasing, including writes arriving after both repairers", async () => {
    await seed(["a", "b", "c"]);
    const write = requests.bulkWrite.bind(requests);
    vi.spyOn(requests, "bulkWrite").mockImplementationOnce(async (ops, options) => {
      await write(ops.slice(0, 1), options);
      // Another owner acquired b; c's already-issued write has not reached Mongo yet.
      await requests.updateOne({ _id: "b" }, { $set: { experimentId: "winner", experimentMembershipOperationId: "their-token" } });
      await due();
      expect((await Promise.all([repair(), repair()])).sort()).toEqual([0, 1]);
      return write(ops.slice(1), options);
    });
    await expect(create(["a", "b", "c"])).rejects.toMatchObject({ code: "request-membership-conflict" });
    expect(await requests.countDocuments({ experimentId: { $exists: false }, "scenario.task": "preserve this" })).toBe(2);
    expect(await requests.findOne({ _id: "b" })).toMatchObject({ experimentId: "winner", experimentMembershipOperationId: "their-token" });
    expect(await intents.countDocuments()).toBe(0);
    // Fencing only cancels the old operation; the same user requests remain eligible.
    const result = await membership.createFromExisting({
      projectId: "p", experimentId: "later", experimentRevisionId: "later-revision", experimentExecutionId: "later-exec",
      metadata: { name: "Later" }, intents, requestIds: ["a", "c"],
    });
    expect(result.experiment.revision.memberCount).toBe(2);
  });

  it.each(["pre-root", "root acknowledgement", "pre-finalize", "finalize CAS miss", "finalize acknowledgement", "child marks"] as const)(
    "publishes the pinned vector after losing %s", async window => {
      await seed(["a", "b"]);
      if (window === "pre-root") vi.spyOn(ExperimentStore.prototype, "createPending").mockRejectedValueOnce(new Error(window));
      if (window === "root acknowledgement") {
        const insert = experiments.updateOne.bind(experiments);
        vi.spyOn(experiments, "updateOne").mockImplementationOnce(async (...args) => { await insert(...args); throw new Error(window); });
      }
      if (window === "pre-finalize") vi.spyOn(ExperimentStore.prototype, "finalizeCreation").mockRejectedValueOnce(new Error(window));
      if (window === "finalize CAS miss") vi.spyOn(ExperimentStore.prototype, "finalizeCreation").mockResolvedValueOnce(null);
      if (window === "finalize acknowledgement") {
        const finalize = experiments.findOneAndUpdate.bind(experiments);
        vi.spyOn(experiments, "findOneAndUpdate").mockImplementationOnce(async (...args) => { await finalize(...args); throw new Error(window); });
      }
      if (window === "child marks") vi.spyOn(requests, "updateMany").mockRejectedValueOnce(new Error(window));
      await expect(create(["b", "a"])).rejects.toThrow();
      expect(await requests.countDocuments({ ...scope, experimentMembershipOperationId: "rev" })).toBe(2);
      // A retry or tombstone is not evidence that the pinned initial vector should be changed.
      await requests.updateOne({ _id: "b" }, { $set: { deletedAt: new Date(0), "run._id": "later" } });
      await due();
      expect((await Promise.all([repair(), repair()])).sort()).toEqual([0, 1]);
      const root = await store.get("p", "e");
      expect(root).toMatchObject({ metadata: { name: "Original" }, revision: { experimentRevisionId: "rev" },
        execution: { experimentExecutionId: "exec", requests: { entries: [{ requestId: "a", runId: "run:a" }, { requestId: "b", runId: "run:b" }] } } });
      expect(await requests.countDocuments({ ...scope, experimentFinalizedAt: root!.finalizedAt, experimentMembershipOperationId: { $exists: false } })).toBe(2);
      expect(await requests.findOne({ _id: "b" })).toMatchObject({ deletedAt: new Date(0), run: { _id: "later" } });
      expect(await intents.countDocuments()).toBe(0);
    },
  );

  it("resumes a partial chunk layout without enlarging the journal or duplicating user requests", async () => {
    const ids = Array.from({ length: 900 }, (_, i) => `${"x".repeat(145)}-${i}`);
    await seed(ids);
    const writeChunk = chunks.updateOne.bind(chunks);
    vi.spyOn(chunks, "updateOne").mockImplementationOnce(async (...args) => { await writeChunk(...args); throw new Error("partial chunks"); });
    await expect(create(ids)).rejects.toThrow("partial chunks");
    expect(await chunks.countDocuments()).toBe(1);
    expect(await experiments.countDocuments()).toBe(0);
    await due();
    expect(await repair()).toBe(1);
    expect((await store.get("p", "e"))?.execution.requests.storage).toBe("chunked");
    expect((await store.readExecutionRequests({ ...scope, experimentExecutionId: "exec" }))?.map(r => r.requestId)).toEqual(ids.sort());
    expect(await requests.countDocuments({ ...scope, experimentFinalizedAt: { $type: "date" } })).toBe(ids.length);
    expect(await intents.countDocuments()).toBe(0);
  });

  it("completes marks against the archived winner after a lost finalize acknowledgement and a membership edit", async () => {
    await seed(["a", "b", "c"]);
    const finalize = experiments.findOneAndUpdate.bind(experiments);
    vi.spyOn(experiments, "findOneAndUpdate").mockImplementationOnce(async (...args) => { await finalize(...args); throw new Error("lost ack"); });
    await expect(create(["a", "b"])).rejects.toThrow("lost ack");
    const next = await membership.replace({ ...scope, expectedExperimentRevisionId: "rev", requestIds: ["b", "c"] });
    await due();
    expect(await repair()).toBe(1);
    expect(await requests.findOne({ _id: "a" })).not.toHaveProperty("experimentId");
    expect(await requests.findOne({ _id: "b" })).toMatchObject({ ...scope, experimentMembershipRevisionId: "rev", experimentFinalizedAt: expect.any(Date) });
    expect(await requests.findOne({ _id: "c" })).toMatchObject({ ...scope, experimentMembershipRevisionId: next.experiment.revision.experimentRevisionId });
    expect(await intents.countDocuments()).toBe(0);
  });

  it("compensates a definitive root identity collision without touching its winner", async () => {
    await seed(["a", "winner"]);
    const winner = await membership.createFromExisting({ ...scope, experimentExecutionId: "winner-exec", experimentRevisionId: "winner-rev",
      metadata: { name: "Winner" }, intents, requestIds: ["winner"] });
    await expect(create(["a"])).rejects.toMatchObject({ code: "membership-publication-contention" });
    expect(await requests.findOne({ _id: "winner" })).toMatchObject({ ...scope, experimentFinalizedAt: winner.experiment.finalizedAt });
    expect(await requests.findOne({ _id: "a" })).not.toHaveProperty("experimentId");
    expect(await intents.countDocuments()).toBe(0);
  });

  it("recognizes the winner when repair marks and retires the intent before the writer receives its CAS miss", async () => {
    await seed(["a"]);
    vi.spyOn(ExperimentStore.prototype, "finalizeCreation").mockImplementationOnce(async () => {
      await due();
      expect((await Promise.all([repair(), repair()])).sort()).toEqual([0, 1]);
      return null;
    });
    const result = await create(["a"]);
    expect(await requests.findOne({ _id: "a" })).toMatchObject({ ...scope, experimentFinalizedAt: result.experiment.finalizedAt });
    expect(await intents.countDocuments()).toBe(0);
  });

  it("releases claims when the initial revision cannot be represented", async () => {
    // The request itself predates the stricter Experiment ID schema.
    const invalid = "x".repeat(220);
    await seed([invalid]);
    await expect(create([invalid])).rejects.toThrow();
    expect(await requests.findOne({ _id: invalid })).not.toHaveProperty("experimentId");
    expect(await experiments.countDocuments()).toBe(0);
    expect(await intents.countDocuments()).toBe(0);
  });

  it("releases the losing project's claims when the globally unique root ID is already taken", async () => {
    await seed(["winner", "a"]);
    await requests.updateOne({ _id: "winner" }, { $set: { projectId: "other-project" } });
    await membership.createFromExisting({
      projectId: "other-project", experimentId: "e", experimentExecutionId: "other-exec", experimentRevisionId: "other-rev",
      metadata: { name: "Winner" }, intents, requestIds: ["winner"],
    });
    await expect(create(["a"])).rejects.toMatchObject({ status: 409, code: "membership-publication-contention" });
    expect(await requests.findOne({ _id: "winner" })).toMatchObject({ experimentId: "e", experimentMembershipRevisionId: "other-rev" });
    expect(await requests.findOne({ _id: "a" })).not.toHaveProperty("experimentId");
    expect(await intents.countDocuments()).toBe(0);
  });

  it("reads only projected additions; preserves historical runs and removes old tombstones without validating them", async () => {
    const original = Array.from({ length: 101 }, (_, i) => `old-${i}`);
    await seed([...original, "new", "foreign", "deleted"]);
    await create(original);
    await requests.updateOne({ _id: "old-0" }, { $set: { deletedAt: new Date(0) } });
    await requests.updateOne({ _id: "old-1" }, { $set: { "run._id": "drift" } });
    await requests.updateOne({ _id: "foreign" }, { $set: { projectId: "other", experimentId: "private" } });
    await requests.updateOne({ _id: "deleted" }, { $set: { deletedAt: new Date(0) } });
    const find = vi.spyOn(requests, "find");
    const findOne = vi.spyOn(requests, "findOne");
    const result = await membership.add({ ...scope, expectedExperimentRevisionId: "rev", requestIds: ["new"] });
    expect(find).toHaveBeenCalledTimes(1);
    expect(findOne).not.toHaveBeenCalled();
    expect(find.mock.calls[0]).toEqual([
      { projectId: "p", _id: { $in: ["new"] }, deletedAt: { $exists: false } },
      { projection: { _id: 1, projectId: 1, "run._id": 1, deletedAt: 1, experimentId: 1, profileId: 1, profileVersionId: 1,
        experimentClaimFence: 1, experimentMembershipOperationId: 1 } },
    ]);

    const expectedExperimentRevisionId = result.experiment.revision.experimentRevisionId;
    await expect(membership.add({ ...scope, expectedExperimentRevisionId, requestIds: ["deleted", "foreign"] }))
      .rejects.toMatchObject({ code: "request-selection-conflict", conflicts: [{ requestId: "deleted" }, { requestId: "foreign" }] });
    find.mockClear();
    await membership.remove({ ...scope, expectedExperimentRevisionId, requestIds: ["old-0"] });
    expect(find).not.toHaveBeenCalled();
    // Both the archived vector and the next revision keep old-1's exact run; drift has its own rollover.
    for (const id of ["exec", result.experiment.execution.experimentExecutionId]) {
      expect(await store.readExecutionRequests({ ...scope, experimentExecutionId: id })).toContainEqual(
        expect.objectContaining({ requestId: "old-1", runId: "run:old-1" }),
      );
    }
    expect(await requests.findOne({ _id: "old-0" })).not.toHaveProperty("experimentId");
  });

  it("identifies each miss in a later conditional batch and rolls back only its provisional additions", async () => {
    const added = Array.from({ length: 103 }, (_, i) => `added-${String(i).padStart(3, "0")}`);
    await seed(["original", ...added]);
    await create(["original"]);
    const write = requests.bulkWrite.bind(requests);
    const batch = vi.spyOn(requests, "bulkWrite")
      .mockImplementationOnce(write)
      .mockImplementationOnce(async (...args) => {
        await requests.updateMany({ _id: { $in: added.slice(-2) } }, { $set: { experimentId: "other" } });
        return write(...args);
      });
    await expect(membership.add({ ...scope, expectedExperimentRevisionId: "rev", requestIds: added })).rejects.toMatchObject({
      code: "request-membership-conflict", conflicts: added.slice(-2).map(requestId => ({ requestId, experimentId: "other" })),
    });
    expect(batch.mock.calls.map(([ops]) => ops.length)).toEqual([100, 3]);
    expect(await requests.countDocuments(scope)).toBe(1);
    expect(await requests.countDocuments({ experimentId: "other" })).toBe(2);
    expect(await requests.countDocuments({ experimentId: { $exists: false } })).toBe(101);
    expect((await store.get("p", "e"))?.revision.experimentRevisionId).toBe("rev");
  });

  it("resumes a decided batch abort after failure to release its provisional attachments", async () => {
    await seed(["original", "first", "lost"]);
    await create(["original"]);
    const write = requests.bulkWrite.bind(requests);
    vi.spyOn(requests, "bulkWrite").mockImplementationOnce(async (...args) => {
      await requests.updateOne({ _id: "lost" }, { $set: { experimentId: "winner" } });
      return write(...args);
    });
    vi.spyOn(requests, "updateMany").mockRejectedValueOnce(new Error("stop after abort decision"));
    await expect(membership.add({ ...scope, expectedExperimentRevisionId: "rev", requestIds: ["first", "lost"] })).rejects.toThrow("stop after abort decision");
    expect((await store.get("p", "e"))?.execution.rollover?.membershipDecision).toBe("abort");
    await membership.repair("p", "e");
    expect(await requests.findOne({ _id: "first" })).not.toHaveProperty("experimentId");
    expect(await requests.findOne({ _id: "lost" })).toMatchObject({ experimentId: "winner" });
    expect((await store.get("p", "e"))?.execution.rollover).toBeUndefined();
  });

  it("replays interrupted post-publication batches without a late detach clearing a subsequent attachment", async () => {
    await seed(["a", "b", "c"]);
    await create(["a", "b"]);
    vi.spyOn(requests, "updateMany").mockRejectedValueOnce(new Error("stopped after publication"));
    await expect(membership.replace({ ...scope, expectedExperimentRevisionId: "rev", requestIds: ["b", "c"] })).rejects.toThrow("stopped after publication");
    const root = await store.get("p", "e");
    expect(root?.membershipCleanup).toMatchObject({ previousExecutionId: "exec" });

    // Suspend one detacher while a second repair finishes, then re-add the same request before resuming.
    const write = requests.updateMany.bind(requests);
    vi.spyOn(requests, "updateMany").mockImplementationOnce(async (...args) => {
      await membership.repair("p", "e");
      await membership.add({ ...scope, expectedExperimentRevisionId: root!.revision.experimentRevisionId, requestIds: ["a"] });
      return write(...args);
    });
    await membership.repair("p", "e");
    expect(await requests.findOne({ _id: "a" })).toMatchObject({ ...scope, experimentMembershipRevisionNumber: 3 });
    expect(await requests.countDocuments(scope)).toBe(3);
    expect((await store.get("p", "e"))?.membershipCleanup).toBeUndefined();
  });
});
