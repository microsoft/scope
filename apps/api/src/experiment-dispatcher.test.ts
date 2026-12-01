// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Collection, Db } from "mongodb";
import type { ExperimentDocument, ExperimentExecutionHistoryDocument, RequestDocument } from "shared";
import { afterEach, expect, it, vi } from "vitest";
import { ExperimentCoordinator } from "./experiment-coordinator.js";
import { ExperimentDispatcher } from "./experiment-dispatcher.js";

afterEach(() => vi.restoreAllMocks());

it("reconciles the next project even if an earlier experiment fails", async () => {
  const failure = new Error("unreadable vector");
  vi.spyOn(ExperimentCoordinator.prototype, "recoverInterruptedCreations").mockResolvedValue(0);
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
