// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { HandlerServiceDocument } from "shared";
import { HandlerDispatcher } from "./handler-dispatcher.js";

const HANDLERS: HandlerServiceDocument[] = [
  {
    _id: "pp-atif",
    type: "post-process-handler",
    version: 1,
    queue: "post-processor-queue",
    selector: "atif",
    autoBackfill: true,
    dependsOn: [],
  },
  {
    _id: "pp-example",
    type: "post-process-handler",
    version: 1,
    queue: "pp-example-queue",
    selector: "example",
    autoBackfill: false,
    dependsOn: ["pp-atif"],
  },
];

function createMockCollection() {
  return {
    findOne: vi.fn(),
    findOneAndUpdate: vi.fn(),
    updateOne: vi.fn().mockResolvedValue({ matchedCount: 1 }),
    find: vi.fn(),
  } as any;
}

function createMockDb(handlers: HandlerServiceDocument[]) {
  return {
    collection: vi.fn().mockReturnValue({
      find: vi.fn().mockReturnValue({ toArray: vi.fn().mockResolvedValue(handlers) }),
      findOne: vi.fn().mockResolvedValue({ finishedAtFrom: new Date(1) }),
      updateOne: vi.fn().mockResolvedValue(undefined),
    }),
  } as any;
}

function makeDispatcher(
  collection: any,
  handlers: HandlerServiceDocument[] = HANDLERS,
  apiUrl = "http://api.test",
) {
  const db = createMockDb(handlers);
  const createQueueClient = vi.fn();
  return new HandlerDispatcher(collection, db, createQueueClient, 60_000, 30, apiUrl);
}

function makeDispatcherWithQueue(
  collection: any,
  handlers: HandlerServiceDocument[] = HANDLERS,
  apiUrl = "http://api.test",
) {
  const db = createMockDb(handlers);
  const queueClient = {
    createIfNotExists: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn().mockResolvedValue(undefined),
  };
  const createQueueClient = vi.fn().mockReturnValue(queueClient);
  const dispatcher = new HandlerDispatcher(collection, db, createQueueClient, 60_000, 30, apiUrl);
  return { dispatcher, queueClient, createQueueClient };
}

describe("HandlerDispatcher — drain detection", () => {
  let collection: ReturnType<typeof createMockCollection>;

  beforeEach(() => {
    collection = createMockCollection();
  });

  function isDrained(
    handlers: HandlerServiceDocument[],
    handlerStatus: Record<string, { status: string; version?: number }> | undefined,
  ): boolean {
    const d = makeDispatcher(collection, handlers) as any;
    const graph = d.buildGraph(handlers);
    return d.isDagDrained(handlers, graph, handlerStatus);
  }

  it("is drained when all handlers are done", () => {
    expect(
      isDrained(HANDLERS, { "pp-atif": { status: "done", version: 1 }, "pp-example": { status: "done" } }),
    ).toBe(true);
  });

  it("is NOT drained when the leaf is still pending", () => {
    expect(isDrained(HANDLERS, { "pp-atif": { status: "done", version: 1 } })).toBe(false);
  });

  it("does not hold generic reports for unselected or processing Taxonome work", () => {
    const handlers = [HANDLERS[0], { ...HANDLERS[1], _id: "pp-taxonomy" }];
    const atif = { status: "done", version: 1 };
    expect(isDrained(handlers, { "pp-atif": atif })).toBe(true);
    expect(isDrained(handlers, { "pp-atif": atif, "pp-taxonomy": { status: "processing" } })).toBe(true);
  });

  it("does not drain during a metadata upgrade until the requested version finishes", () => {
    expect(isDrained([{ ...HANDLERS[0], version: 2 }], { "pp-atif": { status: "done", version: 1 } })).toBe(false);
  });

  it("is NOT drained when a handler is processing", () => {
    expect(
      isDrained(HANDLERS, {
        "pp-atif": { status: "done", version: 1 },
        "pp-example": { status: "processing" },
      }),
    ).toBe(false);
  });

  it("is drained when a failed dependency blocks its descendant", () => {
    // pp-atif failed → pp-example can never run (blocked) → terminal.
    expect(isDrained(HANDLERS, { "pp-atif": { status: "failed", version: 1 } })).toBe(true);
  });

  it("is drained when the leaf itself failed", () => {
    expect(
      isDrained(HANDLERS, {
        "pp-atif": { status: "done", version: 1 },
        "pp-example": { status: "failed" },
      }),
    ).toBe(true);
  });

  it("holds reports until a topology is registered", () => {
    expect(isDrained([], undefined)).toBe(false);
  });
});

describe("HandlerDispatcher — maybeTriggerReports", () => {
  let collection: ReturnType<typeof createMockCollection>;
  const fetchMock = vi.fn();

  beforeEach(() => {
    collection = createMockCollection();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not enqueue handler or report work when a paused run was cancelled", async () => {
    const { dispatcher, queueClient } = makeDispatcherWithQueue(collection);
    const run = { _id: "paused", status: "done", errorCode: "cancelled-while-paused", finishedAt: new Date() };
    collection.findOne.mockImplementation(async (filter: Record<string, unknown>) =>
      filter["run.errorCode"] ? null : { _id: "request", projectId: "project", run });
    await dispatcher.onRunTerminal("request", "paused");
    expect(collection.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ "run.errorCode": { $ne: "cancelled-while-paused" } }), expect.anything());
    expect(queueClient.sendMessage).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("POSTs to /api/v1/reports/trigger once the DAG drains", async () => {
    collection.findOne.mockResolvedValue({
      _id: "req-1",
      projectId: "proj",
      run: {
        _id: "run-1",
        finishedAt: new Date(),
        status: "done",
        handlerStatus: { "pp-atif": { status: "done", version: 1 }, "pp-example": { status: "done" } },
      },
    });
    collection.findOneAndUpdate.mockResolvedValue({ _id: "req-1" }); // claim succeeds
    fetchMock.mockResolvedValue({ ok: true, status: 201, text: async () => "" });

    const d = makeDispatcher(collection) as any;
    await d.maybeTriggerReports("req-1", "run-1");

    expect(collection.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: "req-1",
        "run._id": "run-1",
        "run.status": "done",
        "run.reportsTriggeredAt": { $exists: false },
      }),
      { $set: { "run.reportTriggerClaim": { claimId: expect.any(String), leaseExpiresAt: expect.any(Date) } } },
      expect.objectContaining({ returnDocument: "after" }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://api.test/api/v1/reports/trigger");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ projectId: "proj", requestId: "req-1", runId: "run-1" });
    const claim = collection.findOneAndUpdate.mock.calls[0][1].$set["run.reportTriggerClaim"];
    expect(collection.updateOne).toHaveBeenCalledWith(
      expect.objectContaining({ "run._id": "run-1", "run.reportTriggerClaim.claimId": claim.claimId }),
      { $set: { "run.reportsTriggeredAt": expect.any(Date), "run.reportsTriggerCompletedAt": expect.any(Date) }, $unset: { "run.reportTriggerClaim": "" } },
    );
  });

  it("does not trigger when the DAG has not drained", async () => {
    collection.findOne.mockResolvedValue({
      _id: "req-1",
      projectId: "proj",
      run: { _id: "run-1", status: "done", finishedAt: new Date(), handlerStatus: { "pp-atif": { status: "done", version: 1 } } },
    });

    const d = makeDispatcher(collection) as any;
    await d.maybeTriggerReports("req-1", "run-1");

    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not trigger when reports were already triggered", async () => {
    collection.findOne.mockResolvedValue({
      _id: "req-1",
      run: { _id: "run-1", status: "done", reportsTriggeredAt: new Date(), handlerStatus: {} },
    });

    const d = makeDispatcher(collection) as any;
    await d.maybeTriggerReports("req-1", "run-1");

    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not trigger when the current attempt differs from the notified runId", async () => {
    // A stale notify for run-1 arrives, but the request has since been retried
    // into run-2 — the guard must not fire for the wrong attempt.
    collection.findOne.mockResolvedValue({
      _id: "req-1",
      run: {
        _id: "run-2",
        status: "done",
        handlerStatus: { "pp-atif": { status: "done", version: 1 }, "pp-example": { status: "done" } },
      },
    });

    const d = makeDispatcher(collection) as any;
    await d.maybeTriggerReports("req-1", "run-1");

    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not POST twice when the guard claim is lost to a concurrent path", async () => {
    collection.findOne.mockResolvedValue({
      _id: "req-1",
      projectId: "proj",
      run: {
        finishedAt: new Date(),
        _id: "run-1",
        status: "done",
        handlerStatus: { "pp-atif": { status: "done", version: 1 }, "pp-example": { status: "done" } },
      },
    });
    collection.findOneAndUpdate.mockResolvedValue(null); // another path claimed it first

    const d = makeDispatcher(collection) as any;
    await d.maybeTriggerReports("req-1", "run-1");

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([500, 202])("leaves a recoverable intent without a completion marker on HTTP %i", async status => {
    collection.findOne.mockResolvedValue({
      _id: "req-1",
      projectId: "proj",
      run: {
        finishedAt: new Date(),
        _id: "run-1",
        status: "done",
        handlerStatus: { "pp-atif": { status: "done", version: 1 }, "pp-example": { status: "done" } },
      },
    });
    collection.findOneAndUpdate.mockResolvedValue({ _id: "req-1" });
    fetchMock.mockResolvedValue({ ok: status < 300, status, text: async () => "not confirmed" });

    const d = makeDispatcher(collection) as any;
    d.reportRetryOptions = { maxRetries: 1, baseDelayMs: 1, isRetryable: () => true };
    await d.maybeTriggerReports("req-1", "run-1");

    expect(fetchMock).toHaveBeenCalled();
    expect(collection.updateOne).not.toHaveBeenCalled();
  });

  it("ignores runs that are not done", async () => {
    collection.findOne.mockResolvedValue({ _id: "req-1", run: { _id: "run-1", status: "processing" } });

    const d = makeDispatcher(collection) as any;
    await d.maybeTriggerReports("req-1", "run-1");

    expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("HandlerDispatcher — onHandlerComplete", () => {
  let collection: ReturnType<typeof createMockCollection>;

  beforeEach(() => {
    collection = createMockCollection();
  });

  it("visits a ready run behind a full page of undrained runs, then wraps", async () => {
    const collection = createMockCollection();
    const dispatcher = makeDispatcher(collection) as any;
    const evaluate = vi.spyOn(dispatcher, "maybeTriggerReports").mockResolvedValue(undefined);
    const page = (ids: string[]) => ids.map(_id => ({ _id, run: { _id } }));
    const full = Array.from({ length: 30 }, (_, i) => String(i + 10));
    collection.findOne.mockResolvedValue({ _id: "40" });
    collection.find.mockReturnValueOnce({ toArray: async () => page(full) })
      .mockReturnValueOnce({ toArray: async () => page(["40"]) })
      .mockReturnValueOnce({ toArray: async () => page(["05"]) });
    await dispatcher.pollTriggerReports();
    await dispatcher.pollTriggerReports();
    await dispatcher.pollTriggerReports();
    expect(collection.find.mock.calls.map(([filter]: [{ _id: object }]) => filter._id)).toEqual([
      { $lte: "40" }, { $gt: "39", $lte: "40" }, { $lte: "40" },
    ]);
    expect(evaluate).toHaveBeenCalledWith("40", "40");
    expect(evaluate).toHaveBeenCalledWith("05", "05");
  });

  it("reads the worker's terminal claim without changing state", async () => {
    collection.findOne.mockResolvedValue({ _id: "req-1" });
    const d = makeDispatcher(collection) as any;
    const maybeTriggerReportsSpy = vi
      .spyOn(d, "maybeTriggerReports")
      .mockResolvedValue(undefined);

    await d.onHandlerComplete("req-1", "run-1", "pp-atif", "failed", "owner");
    expect(collection.findOne).toHaveBeenCalledWith({
      _id: "req-1", "run._id": "run-1", "run.status": "done",
      "run.handlerStatus.pp-atif.status": "failed", "run.handlerStatus.pp-atif.claimId": "owner",
    }, { projection: { _id: 1 } });
    expect(collection.updateOne).not.toHaveBeenCalled();
    expect(maybeTriggerReportsSpy).toHaveBeenCalledWith("req-1", "run-1");
  });

  it("ignores a completion when the matching persisted claim is absent", async () => {
    collection.findOne.mockResolvedValue(null);
    const d = makeDispatcher(collection) as any;
    const maybeTriggerReportsSpy = vi
      .spyOn(d, "maybeTriggerReports")
      .mockResolvedValue(undefined);
    const loadHandlersSpy = vi.spyOn(d, "loadHandlers");

    await d.onHandlerComplete("req-1", "run-1", "pp-atif", "done", "stale");

    expect(maybeTriggerReportsSpy).not.toHaveBeenCalled();
    expect(loadHandlersSpy).not.toHaveBeenCalled();
  });
});

describe("HandlerDispatcher — handler topology caching", () => {
  function makeWithSpies(ttlMs = 60_000, handlers: HandlerServiceDocument[] = HANDLERS) {
    const collection = createMockCollection();
    const toArray = vi.fn().mockResolvedValue(handlers);
    const find = vi.fn().mockReturnValue({ toArray });
    const servicesUpdateOne = vi.fn().mockResolvedValue(undefined);
    const db = {
      collection: vi.fn().mockReturnValue({ find, updateOne: servicesUpdateOne }),
    } as any;
    const dispatcher = new HandlerDispatcher(
      collection,
      db,
      vi.fn(),
      60_000,
      30,
      "http://api.test",
      ttlMs,
    ) as any;
    return { dispatcher, find, toArray, servicesUpdateOne };
  }

  it("reuses cached topology within the TTL window", async () => {
    const { dispatcher, toArray } = makeWithSpies(60_000);

    await dispatcher.loadHandlers();
    await dispatcher.loadHandlers();

    expect(toArray).toHaveBeenCalledTimes(1);
  });

  it("continues root dispatch when a handler queue cannot be opened", async () => {
    const collection = createMockCollection();
    collection.findOne.mockResolvedValue({ _id: "req-1", run: { _id: "run-1", status: "done" } });
    const roots = HANDLERS.map(handler => ({ ...handler, dependsOn: [] }));
    const { dispatcher, createQueueClient, queueClient } = makeDispatcherWithQueue(collection, roots);
    createQueueClient.mockImplementationOnce(() => { throw new Error("queue unavailable"); });
    await dispatcher.onRunTerminal("req-1", "run-1");
    expect(queueClient.sendMessage).toHaveBeenCalledOnce();
    expect(collection.updateOne.mock.calls[0][1].$set).toHaveProperty("run.handlerStatus.pp-example.status", "queued");
  });

  it("re-reads topology once the TTL has elapsed", async () => {
    const { dispatcher, toArray } = makeWithSpies(0); // TTL 0 → every read is stale

    await dispatcher.loadHandlers();
    await dispatcher.loadHandlers();

    expect(toArray).toHaveBeenCalledTimes(2);
  });

  it("invalidates the cache when a handler is registered", async () => {
    const { dispatcher, toArray } = makeWithSpies(60_000);

    await dispatcher.loadHandlers(); // read #1 — populates cache
    await dispatcher.registerHandler({
      _id: "pp-new",
      type: "post-process-handler",
      version: 1,
      queue: "pp-new-queue",
      selector: "new",
      autoBackfill: false,
      dependsOn: [],
    }); // read #2 (forceFresh validation) + invalidate
    await dispatcher.loadHandlers(); // read #3 — cache was invalidated

    expect(toArray).toHaveBeenCalledTimes(3);
  });
});

describe("HandlerDispatcher — buildDispatchFilter", () => {
  let collection: ReturnType<typeof createMockCollection>;

  beforeEach(() => {
    collection = createMockCollection();
  });

  it("allows done runs to be considered for autoBackfill version bumps", () => {
    const d = makeDispatcher(collection) as any;
    const autoBackfillHandler = HANDLERS[0];

    const filter = d.buildDispatchFilter(autoBackfillHandler, HANDLERS, d.buildGraph(HANDLERS));

    expect(filter.$or).toContainEqual({
      "run.handlerStatus.pp-atif.status": { $nin: ["processing", "queued"] },
      "run.handlerStatus.pp-atif.version": { $not: { $gte: 1 } },
    });
  });

  it("keeps done runs excluded for non-backfill handlers", () => {
    const d = makeDispatcher(collection) as any;
    const noBackfillHandler = HANDLERS[1];

    const filter = d.buildDispatchFilter(noBackfillHandler, HANDLERS, d.buildGraph(HANDLERS));

    expect(filter.$or).toContainEqual({
      "run.handlerStatus.pp-example.status": { $nin: ["processing", "queued", "done"] },
      "run.handlerStatus.pp-example.version": { $exists: false },
    });
  });

  describe("HandlerDispatcher — dispatchIfEligible", () => {
    let collection: ReturnType<typeof createMockCollection>;

    beforeEach(() => {
      collection = createMockCollection();
    });

    it("allows autoBackfill re-dispatch for outdated done versions", async () => {
      collection.findOne.mockResolvedValue({
        _id: "req-1",
        run: {
          _id: "run-1",
          status: "done",
          handlerStatus: {
            "pp-atif": { status: "done", version: 0 },
          },
        },
      });
      collection.updateOne.mockResolvedValue({ matchedCount: 1 });

      const { dispatcher, queueClient } = makeDispatcherWithQueue(collection);
      await (dispatcher as any).dispatchIfEligible(
        "req-1",
        "run-1",
        HANDLERS[0],
        (dispatcher as any).buildGraph(HANDLERS),
        HANDLERS,
      );

      expect(queueClient.sendMessage).toHaveBeenCalledTimes(1);
      expect(collection.updateOne).toHaveBeenCalledWith(
        expect.objectContaining({
          _id: "req-1",
          "run._id": "run-1",
          "run.status": "done",
          "run.handlerStatus.pp-atif.status": "done",
          "run.handlerStatus.pp-atif.claimId": { $exists: false },
        }),
        {
          $set: {
            "run.handlerStatus.pp-atif.status": "queued",
            "run.handlerStatus.pp-atif.targetVersion": 1,
            "run.handlerStatus.pp-atif.updatedAt": expect.any(Date),
          },
        },
      );
    });

    it("enqueues before marking the handler queued", async () => {
      collection.findOne.mockResolvedValue({
        _id: "req-1",
        run: { _id: "run-1", status: "done", handlerStatus: {} },
      });
      collection.updateOne.mockResolvedValue({ matchedCount: 1 });

      const { dispatcher, queueClient } = makeDispatcherWithQueue(collection);
      await (dispatcher as any).dispatchIfEligible(
        "req-1",
        "run-1",
        HANDLERS[0],
        (dispatcher as any).buildGraph(HANDLERS),
        HANDLERS,
      );

      expect(queueClient.sendMessage.mock.invocationCallOrder[0]).toBeLessThan(
        collection.updateOne.mock.invocationCallOrder[0],
      );
    });
  });
});
