// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, expect, it, vi } from "vitest";
import { ExperimentStore, selectExecutionAssessment, type ExperimentCollections, type ExperimentDocument,
  type ExperimentRequestState, type TaxonomyAttempt, type RequestDocument, type TaxonomyAtifHandler,
  type RunHistoryDocument } from "shared";
import type { Collection } from "mongodb";
import { scheduleInitialTaxonomyReadout } from "./taxonomy-readout-scheduler.js";

afterEach(() => vi.restoreAllMocks());

/** Real readiness scanning plus an atomic mock outbox, without blobs or queue delivery. */
function setup() {
  const pin = { taxonomyRevisionId: "rev", ref: "catalog@r1", contentSha256: "a".repeat(64) };
  const experiment = { _id: "exp", projectId: "p", execution: { experimentExecutionId: "exec", version: 1,
    vectorFingerprint: "vector", taxonomy: pin, requests: { entryCount: 2 } } };
  const reference = { taxonomyRevisionId: "rev", contentSha256: "b".repeat(64), sizeBytes: 12,
    schemaVersion: "scope/taxonome-run/v2", url: "https://storage.example/legacy/result.json.gz" };
  const members: Pick<ExperimentRequestState, "requestId" | "runId" | "taxonomyOutcome">[] = [
    { requestId: "q1", runId: "r1", taxonomyOutcome: { taxonomyRevisionId: "rev",
      assessmentId: `legacy-${reference.contentSha256}` } },
    { requestId: "q2", runId: "r2" },
  ];
  vi.spyOn(ExperimentStore.prototype, "get").mockResolvedValue(experiment as ExperimentDocument);
  vi.spyOn(ExperimentStore.prototype, "iterateExecutionRequestPages").mockImplementation(async function* () {
    yield members;
  });
  const target = { ...pin, experimentId: "exp", experimentExecutionId: "exec" };
  const done: NonNullable<TaxonomyAttempt["handlerStatus"]>[string] = {
    status: "done", taxonomyExecutionId: "exec", updatedAt: new Date(), version: 2,
  };
  const rows = [
    { _id: "q1", run: { _id: "r1", status: "done" as const, taxonomyTarget: target,
      taxonomyEvaluation: reference, handlerStatus: { "pp-taxonomy": done } } },
    { _id: "q2", run: { _id: "r2", status: "done" as const, taxonomyTarget: target,
      taxonomyNotEvaluable: { taxonomyRevisionId: "rev", reason: "no-atif" as const },
      handlerStatus: { "pp-taxonomy": { ...done, status: "queued" as const } } } },
  ];
  const find = vi.fn(() => ({ toArray: async () => rows }));
  let claimed = false;
  const updateOne = vi.fn(async (_filter: unknown, _update: unknown) => {
    const matchedCount = claimed ? 0 : 1;
    claimed = true;
    return { matchedCount };
  });
  const collections = { experiments: { updateOne }, executions: {}, chunks: {} } as unknown as ExperimentCollections;
  const history = { find: vi.fn(() => ({ toArray: async () => [] })) };
  const schedule = (atifHandler?: TaxonomyAtifHandler) => scheduleInitialTaxonomyReadout(collections,
    { find } as unknown as Collection<RequestDocument>, history as unknown as Collection<RunHistoryDocument>, "p", "exp", atifHandler);
  return { rows, members, pin, done, updateOne, find, schedule };
}

it("waits for reconciliation to bind a legacy result before admitting a moved member", async () => {
  const f = setup();
  f.members[0].taxonomyOutcome = undefined;
  f.rows[0].run.taxonomyTarget.experimentId = "previous-experiment";
  f.rows[1].run.handlerStatus["pp-taxonomy"] = f.done;
  // The legacy result is valid, but the dispatcher can poll before its selection is saved.
  expect(await f.schedule()).toBeUndefined();
  expect(f.updateOne).not.toHaveBeenCalled();

  f.members[0].taxonomyOutcome = selectExecutionAssessment(f.rows[0].run, f.pin, "exp", "exec");
  expect(f.members[0].taxonomyOutcome).toMatchObject({
    assessmentId: `legacy-${f.rows[0].run.taxonomyEvaluation!.contentSha256}`,
  });
  expect(await f.schedule()).toMatchObject({ type: "taxonomy-readout" });
});

it("waits for the exact last member then admits only one initial generation under concurrent completion/recovery", async () => {
  const f = setup();
  expect(await f.schedule()).toBeUndefined();
  expect(f.updateOne).not.toHaveBeenCalled();
  f.rows[1].run.handlerStatus["pp-taxonomy"] = f.done;
  const jobs = await Promise.all([f.schedule(), f.schedule()]);
  expect(jobs.filter(Boolean)).toHaveLength(1);
  expect(jobs.find(Boolean)).toMatchObject({ experimentExecutionId: "exec", taxonomyRevisionId: "rev", vectorFingerprint: "vector" });
  expect(f.updateOne.mock.calls[0][0]).toMatchObject({
    projectId: "p", "execution.taxonomyReadout": { $exists: false },
    "execution.experimentExecutionId": "exec", "execution.version": 1, "execution.vectorFingerprint": "vector",
    "execution.frozenAt": { $exists: false }, "execution.rollover": { $exists: false },
  });
});

it("does not admit a generation while an older failed ATIF producer is eligible for registered backfill", async () => {
  const f = setup();
  Object.assign(f.rows[1].run.handlerStatus, { "pp-atif": { status: "failed", version: 1, updatedAt: new Date() } });
  expect(await f.schedule({ version: 2, autoBackfill: true })).toBeUndefined();
  expect(f.updateOne).not.toHaveBeenCalled();
  expect(await f.schedule({ version: 1, autoBackfill: true })).toMatchObject({ type: "taxonomy-readout" });
});

it("recovers an initial missed event and reports a terminal producer failure instead of waiting forever", async () => {
  const f = setup();
  f.rows[1].run.handlerStatus["pp-taxonomy"] = { ...f.done, status: "failed", error: "terminal failure" };
  expect(await f.schedule()).toMatchObject({ type: "taxonomy-readout" });
  expect(f.find).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p", _id: { $in: ["q1", "q2"] } }), expect.anything());
});

it("does not substitute an artifact for a different taxonomy pin or a live retryable producer", async () => {
  const f = setup();
  f.members[0].taxonomyOutcome = undefined;
  f.rows[1].run.handlerStatus["pp-taxonomy"] = f.done;
  f.rows[0].run.taxonomyEvaluation!.taxonomyRevisionId = "newer-pin";
  f.rows[0].run.handlerStatus["pp-taxonomy"].status = "processing";
  expect(await f.schedule()).toBeUndefined();
  expect(f.updateOne).not.toHaveBeenCalled();
});
