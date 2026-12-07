// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Collection, Db } from "mongodb";
import type { ExperimentDocument, ExperimentExecutionHistoryDocument, RequestDocument } from "shared";
import { afterEach, expect, it, vi } from "vitest";
import { ExperimentCoordinator } from "./experiment-coordinator.js";
import { ExperimentLifecycleCoordinator } from "./experiment-lifecycle.js";
import { ExperimentDispatcher, parseExperimentPollInterval } from "./experiment-dispatcher.js";

afterEach(() => vi.restoreAllMocks());

it("defaults only invalid configured timer delays with a warning", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(parseExperimentPollInterval(undefined)).toBe(30_000);
  expect(parseExperimentPollInterval("1200")).toBe(1200);
  expect(parseExperimentPollInterval("2147483647")).toBe(2_147_483_647);
  expect(warn).not.toHaveBeenCalled();

  const invalid = ["", "NaN", "1foo", "0", "-1", "5.5", "2147483648"];
  for (const raw of invalid) expect(parseExperimentPollInterval(raw)).toBe(30_000);
  expect(warn).toHaveBeenCalledTimes(invalid.length);
});

it("reconciles the next project even if an earlier experiment fails", async () => {
  const failure = new Error("unreadable vector");
  vi.spyOn(ExperimentCoordinator.prototype, "recoverInterruptedCreations").mockResolvedValue(0);
  vi.spyOn(ExperimentCoordinator.prototype, "recoverInterruptedMemberships").mockResolvedValue(0);
  vi.spyOn(ExperimentLifecycleCoordinator.prototype, "repairActive").mockResolvedValue(0);
  const reconcile = vi.spyOn(ExperimentCoordinator.prototype, "reconcile")
    .mockRejectedValueOnce(failure).mockResolvedValue(null);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const cursor = {
    sort: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), project: vi.fn().mockReturnThis(),
    toArray: async () => [{ _id: "a", projectId: "one" }, { _id: "b", projectId: "two" }],
  };
  const dispatcher = new ExperimentDispatcher(
    {} as Collection<RequestDocument>, { find: () => cursor } as unknown as Collection<ExperimentDocument>,
    {} as Collection<ExperimentExecutionHistoryDocument>, {} as Collection, { collection: vi.fn() } as unknown as Db, vi.fn(),
  );
  dispatcher.start();
  await dispatcher.stop();
  expect(log).toHaveBeenCalledWith(expect.stringContaining("one/a"), failure);
  expect(reconcile.mock.calls).toEqual([["one", "a"], ["two", "b"]]);
});

it("redelivers the same durable typed notice after a lost send or crashed lease without gating generic reconciliation", async () => {
  vi.spyOn(ExperimentCoordinator.prototype, "recoverInterruptedCreations").mockResolvedValue(0);
  vi.spyOn(ExperimentCoordinator.prototype, "recoverInterruptedMemberships").mockResolvedValue(0);
  vi.spyOn(ExperimentLifecycleCoordinator.prototype, "repairActive").mockResolvedValue(0);
  const generic = vi.spyOn(ExperimentCoordinator.prototype, "reconcile").mockResolvedValue(null);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const ref = { status: "processing", experimentExecutionId: "exec", taxonomyRevisionId: "rev", vectorFingerprint: "v",
    claimToken: "generation", leaseExpiresAt: undefined as Date | undefined };
  const cursor = { sort: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), project: vi.fn().mockReturnThis(),
    toArray: async () => [{ _id: "exp", projectId: "p", execution: { experimentExecutionId: "exec", taxonomyReadout: ref } }] };
  const service = { _id: "pp-readout", type: "experiment-handler", queue: "configured-readout" };
  const queue = { createIfNotExists: vi.fn(), sendMessage: vi.fn().mockRejectedValueOnce(new Error("lost send")).mockResolvedValue({}) };
  const createQueue = vi.fn().mockReturnValue(queue);
  const dispatcher = new ExperimentDispatcher({} as Collection<RequestDocument>,
    { find: () => cursor } as unknown as Collection<ExperimentDocument>, {} as Collection<ExperimentExecutionHistoryDocument>,
    {} as Collection, { collection: () => ({ findOne: async () => service }) } as unknown as Db, createQueue);
  const tick = () => (dispatcher as unknown as { poll(): Promise<void> }).poll();
  await tick();
  await tick();
  ref.leaseExpiresAt = new Date(Date.now() + 60_000);
  await tick();
  expect(queue.sendMessage).toHaveBeenCalledTimes(2);
  ref.leaseExpiresAt = new Date(0);
  await tick();
  ref.status = "done";
  await tick();
  expect(createQueue).toHaveBeenCalledWith("configured-readout");
  expect(generic).toHaveBeenCalledTimes(5);
  const messages = queue.sendMessage.mock.calls.map(([encoded]) => JSON.parse(Buffer.from(encoded, "base64").toString()) as unknown);
  expect(messages).toEqual(Array(3).fill({ type: "taxonomy-readout", projectId: "p", experimentId: "exp",
    experimentExecutionId: "exec", taxonomyRevisionId: "rev", vectorFingerprint: "v", claimToken: "generation" }));
});
