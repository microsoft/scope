// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "node:crypto";
import type { QueueClient } from "@azure/storage-queue";
import { MongoClient } from "mongodb";
import {
  ExperimentStore, type CodingAgentDocument, type ExperimentDocument,
  type ExperimentExecutionHistoryDocument, type RequestDocument,
} from "shared";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RequestScheduler } from "../../scheduler/src/request-scheduler.js";
import { ExperimentCreationRepair } from "../../../packages/db-migrations/src/migrations/039-experiment-creation-repair.js";
import { creationIntents, publishExperimentCreation, repairExperimentCreations } from "./experiment-creation.js";

const uri = process.env.EXPERIMENT_TEST_MONGO_URI;
describe.runIf(uri)("interrupted Experiment publication on MongoDB", () => {
  const client = new MongoClient(uri ?? "mongodb://127.0.0.1");
  const db = client.db(`experiment-creation-test-${randomUUID()}`);
  const intents = creationIntents(db);
  const requests = db.collection<RequestDocument>("requests");
  const experiments = db.collection<ExperimentDocument>("experiments");
  const executions = db.collection<ExperimentExecutionHistoryDocument>("experiment-executions");
  const chunks = db.collection("experiment-chunks");
  const store = new ExperimentStore({ experiments, executions, chunks });
  const projectId = "test-project";
  const now = new Date();
  const scope = (experimentId: string) => ({ projectId, experimentId });
  const repair = (limit = 10) => repairExperimentCreations({ requests, experiments, creationIntents: intents }, store, limit);
  const due = (experimentId: string) => intents.updateOne(scope(experimentId), { $set: { repairAfter: new Date(0) } });

  /** Use distinct original identities and configurations to expose reconstruction from the wrong facts. */
  const fixture = (experimentId: string) => {
    const requestDocs: RequestDocument[] = [0, 1].map((index) => ({
      _id: `${experimentId}:${index}`, ...scope(experimentId), experimentRequestIndex: index,
      experimentExpectedRequestCount: 2, experimentInitialRunId: `initial:${index}`,
      workerType: "worker", agentVersion: "1", priority: 1, createdAt: now,
      scenario: { task: `task-${index}`, criteria: [] }, taskPromptId: `prompt-${index}`,
      run: { _id: `initial:${index}`, attemptNumber: 1, status: "pending", logsUrl: "" },
    }));
    return {
      ...scope(experimentId), experimentRevisionId: `revision:${experimentId}`, experimentExecutionId: `execution:${experimentId}`,
      metadata: { name: "Original metadata", description: "Not recoverable from a child" },
      definitionFingerprint: "only-known-to-the-submitter", intents, store, requests, requestDocs, now,
    };
  };

  beforeAll(() => client.connect());
  afterEach(async () => { vi.restoreAllMocks(); await db.dropDatabase(); });
  afterAll(() => client.close());

  it.each(["before root", "before finalize", "before child marks"] as const)(
    "two repairers publish the original revision after interruption %s", async (window) => {
      const input = fixture("interrupted");
      if (window === "before root") vi.spyOn(store, "createPending").mockRejectedValueOnce(new Error(window));
      if (window === "before finalize") vi.spyOn(store, "finalizeCreation").mockRejectedValueOnce(new Error(window));
      if (window === "before child marks") vi.spyOn(requests, "updateMany").mockRejectedValueOnce(new Error(window));
      await expect(publishExperimentCreation(input)).rejects.toThrow(window);
      expect(await requests.countDocuments(scope(input.experimentId))).toBe(2);
      const rootBeforeRepair = await experiments.findOne({ _id: input.experimentId, projectId });
      expect(Boolean(rootBeforeRepair)).toBe(window !== "before root");
      expect(Boolean(rootBeforeRepair?.finalizedAt)).toBe(window === "before child marks");

      // Neither a changed live run nor a soft deletion invalidates the immutable initial membership.
      // Cross-project correlation collisions must never be treated as extra children or stamped.
      await requests.updateOne({ _id: input.requestDocs[0]!._id }, {
        $set: { deletedAt: now, "run._id": "subsequent-run" },
      });
      await requests.insertOne({ ...input.requestDocs[0]!, _id: "foreign", projectId: "other-project" });
      await due(input.experimentId);
      expect((await Promise.all([repair(), repair()])).sort()).toEqual([0, 1]);
      const root = await store.get(projectId, input.experimentId);
      expect(root).toMatchObject({
        metadata: input.metadata, revision: {
          experimentRevisionId: input.experimentRevisionId, definitionFingerprint: input.definitionFingerprint, memberCount: 2,
        },
        execution: { experimentExecutionId: input.experimentExecutionId, requests: { entries: [
          { requestId: "interrupted:0", runId: "initial:0" }, { requestId: "interrupted:1", runId: "initial:1" },
        ] } },
      });
      expect(await requests.countDocuments({ ...scope(input.experimentId), experimentFinalizedAt: root!.finalizedAt })).toBe(2);
      expect(await requests.findOne({ _id: "interrupted:0" })).toMatchObject({ deletedAt: now, run: { _id: "subsequent-run" } });
      expect(await requests.findOne({ _id: "foreign" })).not.toHaveProperty("experimentFinalizedAt");
      expect(await intents.countDocuments({})).toBe(0);
      expect(await repair()).toBe(0);
    },
  );

  it("does not claim unpublished members with a valid worker and queue target", async () => {
    const input = fixture("scheduled");
    const agents = db.collection<CodingAgentDocument>("coding-agents");
    await agents.insertOne({
      _id: "worker", name: "worker", available: true, supportedModels: [], createdAt: now,
      versions: [{ agentVersion: "1", queueName: "queue", status: "active", workerVersion: "1",
        components: {}, gitCommit: "fixture", buildTime: now.toISOString(), imageTag: "fixture", createdAt: now }],
    });
    const sent = vi.fn();
    const dispatch = async () => {
      const scheduler = new RequestScheduler(requests, agents, () => ({
        createIfNotExists: async () => {}, getProperties: async () => ({}), sendMessage: sent,
      } as unknown as QueueClient));
      scheduler.start();
      await scheduler.stop();
    };

    // Fail immediately after root finalization: even a routable member cannot be claimed yet.
    vi.spyOn(requests, "updateMany").mockRejectedValueOnce(new Error("writer stopped"));
    await expect(publishExperimentCreation(input)).rejects.toThrow("writer stopped");
    await dispatch();
    expect(sent).not.toHaveBeenCalled();
    await due(input.experimentId);
    await repair();
    await dispatch();
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it("defers incomplete inserts and refuses a forged replacement; other intents still advance", async () => {
    const incomplete = fixture("incomplete");
    const healthy = fixture("healthy");
    // Simulate an interrupted insertMany that committed just the first document.
    vi.spyOn(requests, "insertMany").mockImplementationOnce(async (docs) => {
      await requests.insertOne(docs[0]!);
      throw new Error("partial batch");
    });
    await expect(publishExperimentCreation(incomplete)).rejects.toThrow("partial batch");
    vi.spyOn(store, "createPending").mockRejectedValueOnce(new Error("pre-root"));
    await expect(publishExperimentCreation(healthy)).rejects.toThrow("pre-root");
    await due("incomplete");
    await intents.updateOne(scope("healthy"), { $set: { repairAfter: new Date(1) } });
    expect(await repair(1)).toBe(0);
    expect(await intents.findOne(scope("incomplete"))).toMatchObject({ lastError: expect.stringContaining("1 of 2") });
    expect(await repair(1)).toBe(1);
    expect(await store.get(projectId, "healthy")).not.toBeNull();

    // Matching the expected count and positions is insufficient without the pinned identity hash.
    await requests.insertOne({ ...incomplete.requestDocs[1]!, experimentInitialRunId: "wrong" });
    await due("incomplete");
    expect(await repair()).toBe(0);
    expect(await experiments.findOne({ _id: "incomplete" })).toBeNull();
    expect(await requests.countDocuments({ ...scope("incomplete"), experimentFinalizedAt: { $exists: true } })).toBe(0);
    expect(await intents.findOne(scope("incomplete"))).toMatchObject({ lastError: expect.stringContaining("differs") });
  });

  it("backfills only native legacy candidates and parks unprovable rootless members", async () => {
    const rooted = fixture("rooted");
    const orphan = fixture("orphan");
    await publishExperimentCreation(rooted);
    // The first child's mark survived; detection may not rely on probing index zero.
    await requests.updateOne({ _id: rooted.requestDocs[1]!._id }, { $unset: { experimentFinalizedAt: "" } });
    await requests.insertMany(orphan.requestDocs);
    const { experimentExpectedRequestCount: _, ...historical } = fixture("imported").requestDocs[0]!;
    await requests.insertOne(historical);

    const migration = new ExperimentCreationRepair();
    await migration.up(db);
    await migration.up(db);
    expect(await intents.countDocuments({})).toBe(2);
    expect(await repair()).toBe(1);
    expect(await intents.findOne(scope("orphan"))).toMatchObject({ lastError: expect.stringContaining("without provable") });
    expect(await intents.countDocuments({ repairAfter: { $exists: true } })).toBe(0);
    expect(await requests.countDocuments({ ...scope("rooted"), experimentFinalizedAt: { $type: "date" } })).toBe(2);
    expect(await experiments.countDocuments({})).toBe(1);
  });
});
