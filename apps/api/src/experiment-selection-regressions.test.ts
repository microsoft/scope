// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExperimentCoordinator } from "./experiment-coordinator.js";
import { config, lifecycleFixture, profile, useInlineFixturePages } from "./testing/test-experiment-lifecycle.js";

const metadata = { name: "Selection regression" };
const pin = { taxonomyRef: "ax-taxonomy@r1" };
beforeEach(() => {
  useInlineFixturePages();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("Experiment admission and selection isolation", () => {
  it.each([
    ["missing mode", {}],
    ["old compose mode", { mode: "compose", requests: [config()] }],
    ["old existing mode", { mode: "existing", requestIds: ["old-P"] }],
    ["empty attach list", { mode: "attach", requestIds: [] }],
    ["mixed create", { mode: "create", requests: [config()], requestIds: ["old-P"] }],
    ["mixed attach", { mode: "attach", requests: [config()], requestIds: ["old-P"] }],
    ["misspelled selection", { mode: "empty", taxonmyRef: "ax-taxonomy@r1" }],
    ["legacy taxonomy selector", { mode: "empty", taxonomyRevisionId: "p:pin1" }],
    ["mixed taxonomy selectors", { mode: "empty", ...pin, taxonomyRevisionId: "p:pin1" }],
    ["bare slug", { mode: "empty", taxonomyRef: "ax-taxonomy" }],
    ["moving latest revision", { mode: "empty", taxonomyRef: "ax-taxonomy@latest" }],
    ["unknown exact ref", { mode: "empty", taxonomyRef: "missing@r1" }],
    ["wrong attached version", { mode: "attach", requestIds: ["old-P"], baseline: "P@2" }],
    ["wrong created version", { mode: "create", requests: [config("P")], baseline: "P@2" }],
    ["unrepresented floating profile ID", { mode: "attach", requestIds: ["old-P"], baseline: "P" }],
    ["client-supplied lineage/version pair", { mode: "attach", requestIds: ["old-P"], baseline: profile("P") }],
  ])("rejects %s before minting or writing members", async (_label, input) => {
    const f = lifecycleFixture();
    const before = structuredClone(f.requests.rows);
    expect((await f.api("post", "", { metadata, ...input })).status).toBe(400);
    expect(f.made).toEqual([]);
    expect(f.writes()).toBe(0);
    expect(f.requests.rows).toEqual(before);
  });

  it("keeps an explicit baseline outside a later addition, without designating any new member", async () => {
    const f = lifecycleFixture();
    const created = await f.api("post", "", { metadata, mode: "create",
      requests: [{ ...config("P"), profileVariations: ["Q"] }], baseline: "Q@1" });
    expect(created.status).toBe(201);
    const experiment = created.body.experiment;
    expect(experiment.revision.baseline).toEqual(profile("Q"));
    const addition = await f.api("post", "/:id/requests", { mode: "create",
      expectedExperimentRevisionId: experiment.revision.experimentRevisionId, requests: [config("P")] }, experiment.experimentId);
    expect(addition.status).toBe(201);
    expect(addition.body.experiment.revision).toMatchObject({ memberCount: 3, baseline: profile("Q") });
    expect(addition.body.experiment.currentExecution.baseline).toEqual(profile("Q"));
  });

  it("uses each project's published revision for the same exact taxonomy ref", async () => {
    const f = lifecycleFixture();
    for (const project of ["p", "other"]) {
      const { body, status } = await f.api("post", "", { mode: "empty", metadata, taxonomyRef: "ax-taxonomy@r2" }, "", project);
      expect(status).toBe(201);
      expect(body.experiment.revision.taxonomy).toMatchObject({ taxonomyRevisionId: `${project}:pin2`, ref: "ax-taxonomy@r2" });
    }
    expect(f.requests.rows.every(r => !r.experimentId)).toBe(true);
  });

  it("resolves opaque versions from members, ignoring unrelated requests with the same version ID", async () => {
    const f = lifecycleFixture();
    const version = "legacy-revision-42";
    const baseline = { profileId: "Q", profileVersionId: version };
    // Both selected members belong to Q. The unselected P member must not introduce ambiguity.
    for (const row of f.requests.rows) row.profileVersionId = version;
    const start = await f.api("post", "", { metadata, mode: "attach", requestIds: ["old-Q", "extra"], baseline: version });
    expect(start.status).toBe(201);
    expect(start.body.experiment.revision.baseline).toEqual(baseline);
    expect(start.body.experiment.currentExecution.baseline).toEqual(baseline);

    const writes = f.writes();
    const edit = await f.api("put", "/:id/baseline", { expectedExperimentRevisionId: f.root().revision.experimentRevisionId,
      baseline: version }, f.root().experimentId);
    expect(edit.status).toBe(200);
    expect(edit.body.revision.baseline).toEqual(baseline);
    expect(f.writes()).toBe(writes);
  });

  it("does not infer a missing lineage from the spelling of a version ID", async () => {
    const f = lifecycleFixture();
    delete f.requests.rows[0].profileId;
    expect(await f.api("post", "", { metadata, mode: "attach", requestIds: ["old-P"], baseline: "P@1" }))
      .toMatchObject({ status: 400, body: { code: "member-profile-required" } });
    expect(f.writes()).toBe(0);
  });

  it.each(["create", "attach"] as const)("rejects an entire mixed %s batch on initial or later admission", async mode => {
    const f = lifecycleFixture();
    delete f.requests.rows[1].profileVersionId;
    const population = mode === "create"
      ? { requests: [config("P"), config()] }
      : { requestIds: ["old-P", "old-Q"] };
    const before = structuredClone(f.requests.rows);
    const rejected = await f.api("post", "", { metadata, mode, ...population });
    expect(rejected.status).toBe(400);
    expect(JSON.stringify(rejected.body)).toMatch(/profile/i);
    expect(f.writes()).toBe(0);

    // Retrying the same mixed set against an existing empty root cannot claim the valid sibling.
    await f.api("post", "", { metadata, mode: "empty" });
    const writes = f.writes(), root = structuredClone(f.root());
    const addition = await f.api("post", "/:id/requests", { mode, ...population,
      expectedExperimentRevisionId: root.revision.experimentRevisionId }, root.experimentId);
    expect(addition.status).toBe(400);
    expect(f.writes()).toBe(writes);
    expect(f.requests.rows).toEqual(before);
    expect(f.root()).toEqual(root);
    expect(f.made).toEqual([]);
  });

  it("preserves previously admitted unprofiled members when a new eligible member is added", async () => {
    const f = lifecycleFixture();
    await f.api("post", "", { metadata, mode: "attach", requestIds: ["old-P"] });
    // Simulate a pre-rule membership; historical reports and attempts are not revalidated.
    delete f.requests.rows[0].profileId;
    const addition = await f.api("post", "/:id/requests", { mode: "attach", requestIds: ["old-Q"],
      expectedExperimentRevisionId: f.root().revision.experimentRevisionId }, f.root().experimentId);
    expect(addition.status).toBe(201);
    expect(addition.body.experiment.currentExecution.requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ requestId: "old-P", runId: "run:old-P" }),
      expect.objectContaining({ requestId: "old-Q", runId: "run:old-Q" }),
    ]));
    expect(f.made).toEqual([]);
  });

  it("rejects ambiguous versions before attach or edit, including a conflicting lineage on the next page", async () => {
    const f = lifecycleFixture();
    const version = "opaque@not-a-lineage@v1";
    const requestIds = Array.from({ length: 101 }, (_, index) => {
      const id = `member-${index.toString().padStart(3, "0")}`;
      f.requests.rows.push({ _id: id, projectId: "p", profileVersionId: version, profileId: index === 100 ? "Q" : "P",
        run: { _id: `attempt-${id}`, status: "done" } });
      return id;
    });
    const input = { metadata, mode: "attach", requestIds };
    expect(await f.api("post", "", { ...input, baseline: version }))
      .toMatchObject({ status: 400, body: { code: "baseline-ambiguous" } });
    expect(f.writes()).toBe(0);

    // The Experiment is valid without a baseline. Resolving one must scan past the first matching page.
    expect((await f.api("post", "", input)).status).toBe(201);
    const writes = f.writes();
    expect(await f.api("put", "/:id/baseline", { expectedExperimentRevisionId: f.root().revision.experimentRevisionId,
      baseline: version }, f.root().experimentId)).toMatchObject({ status: 400, body: { code: "baseline-ambiguous" } });
    expect(f.writes()).toBe(writes);
    expect(f.root().revision.baseline).toBeUndefined();
  });

  it("attaches queued, processing, completed and failed attempts without restarting any of them", async () => {
    const f = lifecycleFixture();
    const states = ["queued", "processing", "done", "done"];
    const ids = states.map((status, i) => {
      const id = `recorded-${i}`;
      f.requests.rows.push({ _id: id, projectId: "p", ...profile("P"), run: { _id: `attempt-${i}`, status,
        ...(i === 3 && { outcome: "failed" }) } });
      return id;
    });
    const { body, status } = await f.api("post", "", { mode: "attach", metadata, requestIds: ids, ...pin, baseline: "P@1" });
    expect(status, JSON.stringify(body)).toBe(201);
    expect(body.experiment.currentExecution.requests.map((m: { runId: string; status: string }) => [m.runId, m.status]))
      .toEqual(states.map((state, i) => [`attempt-${i}`, state]));
    expect(f.made).toEqual([]);
    expect(f.requests.rows.at(-1)?.run.outcome).toBe("failed");
  });

  it("makes current reselections no-ops, rejects stale and unrepresented edits, and retains the original execution's reports", async () => {
    const f = lifecycleFixture();
    const start = await f.api("post", "", { mode: "attach", metadata, requestIds: ["old-P", "old-Q"], ...pin, baseline: "P@1" });
    const id = start.body.experiment.experimentId;
    await f.runWork();
    const original = structuredClone(f.root().execution);
    const initialRevision = f.root().revision.experimentRevisionId;
    const edit = (name: string, value: object, guard = f.root().revision.experimentRevisionId) =>
      f.api("put", `/:id/${name}`, { expectedExperimentRevisionId: guard, ...value }, id);
    expect((await edit("baseline", { baseline: "Q@1" })).status).toBe(200);
    const archived = f.stores.executions.rows.find(row => row._id === original.experimentExecutionId)!;
    expect(archived.baseline).toEqual(profile("P"));
    expect(archived.taxonomyReadout).toEqual(original.taxonomyReadout);
    const counts = f.writes();
    for (const [name, value, guard, status] of [
      ["baseline", { baseline: "Q@1" }, undefined, 200],
      ["taxonomy", pin, undefined, 200],
      ["baseline", { baseline: "Q@1" }, initialRevision, 409],
      ["taxonomy", { taxonomyRef: "ax-taxonomy@r2" }, initialRevision, 409],
      ["baseline", { baseline: "Q@2" }, undefined, 400],
      ["taxonomy", { taxonomyRef: "unknown@r1" }, undefined, 400],
    ] as const) {
      expect((await edit(name, value, guard)).status).toBe(status);
    }
    expect(f.writes()).toBe(counts);
    const effects = await f.runWork();
    expect(effects).toMatchObject({ coded: [], assessed: [], summary: true, comparison: true });
  });

  it("reads legacy nested baselines and clears only the successor when the final exact member leaves", async () => {
    const f = lifecycleFixture();
    const start = await f.api("post", "", { mode: "attach", metadata, requestIds: ["old-P", "old-Q", "extra"], ...pin });
    const id = start.body.experiment.experimentId;
    // Seed a pre-upgrade snapshot with two Q@1 members. No writer should mutate that historic representation.
    for (const snapshot of [f.root().execution, f.root().revision]) snapshot.taxonomy!.baseline = profile("Q");
    const initialId = f.root().execution.experimentExecutionId;
    const remove = (q: string) => f.api("delete", "/:id/requests", { requestIds: [q], expectedExperimentRevisionId: f.root().revision.experimentRevisionId }, id);
    expect((await remove("old-Q")).body.experiment.revision.baseline).toEqual(profile("Q"));
    expect(f.root().revision.taxonomy?.baseline).toBeUndefined();
    expect((await remove("extra")).body.experiment.revision.baseline).toBeUndefined();
    expect(f.root().execution.baseline).toBeUndefined();
    const original = f.stores.executions.rows.find(row => row._id === initialId)!;
    expect(original.taxonomy.baseline).toEqual(profile("Q"));
    expect(original.baseline).toBeUndefined();
    expect(f.made).toEqual([]);
  });

  it("preserves an in-flight producer across baseline edits but fences its final write after a pin change", async () => {
    const f = lifecycleFixture();
    const start = await f.api("post", "", { mode: "attach", metadata, requestIds: ["old-P"], ...pin });
    const id = start.body.experiment.experimentId;
    const row = f.requests.rows.find(row => row._id === "old-P")!;
    const earlier = structuredClone(row.run.taxonomyTarget);
    const claim = { status: "processing", claimId: "worker", updatedAt: new Date(), taxonomyExecutionId: earlier.experimentExecutionId };
    row.run.handlerStatus["pp-taxonomy"] = claim;
    const reconcile = () => new ExperimentCoordinator(f.stores as never).reconcile("p", id);
    const edit = (name: string, value: object) => f.api("put", `/:id/${name}`, { expectedExperimentRevisionId: f.root().revision.experimentRevisionId, ...value }, id);
    await edit("baseline", { baseline: "P@1" });
    await reconcile();
    expect(row.run.taxonomyTarget).toEqual(earlier);
    expect(row.run.handlerStatus["pp-taxonomy"]).toEqual(claim);
    await edit("taxonomy", { taxonomyRef: "ax-taxonomy@r2" });
    await reconcile();
    expect(row.run.taxonomyTarget.taxonomyRevisionId).toBe("p:pin2");
    const stale = await f.requests.updateOne({ _id: "old-P", "run._id": row.run._id, "run.taxonomyTarget": earlier,
      "run.handlerStatus.pp-taxonomy.claimId": "worker" }, { $set: { "run.taxonomyEvaluation": "stale" } });
    expect(stale.matchedCount).toBe(0);
    expect(row.run.taxonomyEvaluation).toBeUndefined();
  });
});

it("switches between unrelated taxonomy roots while reusing only the compatible element", async () => {
  const f = lifecycleFixture();
  const first = await f.api("post", "", { metadata, mode: "attach", requestIds: ["old-P"], ...pin, baseline: "P@1" });
  expect((await f.runWork()).assessed.sort()).toEqual(["old-P:changing", "old-P:shared"]);
  const initial = structuredClone(f.root().execution.taxonomyReadout);
  const changed = await f.api("put", "/:id/taxonomy", { expectedExperimentRevisionId: f.root().revision.experimentRevisionId,
    taxonomyRef: "another-taxonomy@r1" }, first.body.experiment.experimentId);
  expect(changed.body.revision).toMatchObject({ baseline: profile("P"), taxonomy: { taxonomyRevisionId: "p:another-pin" } });
  expect(await f.runWork()).toEqual({ coded: [], assessed: ["old-P:changing"], reused: ["old-P:shared"], summary: true, comparison: true });
  expect(f.stores.executions.rows[0].taxonomyReadout).toEqual(initial);
});

it("checks capacity against retained plus expanded members before resolving or staging the addition", async () => {
  const f = lifecycleFixture();
  const first = await f.api("post", "", { metadata, mode: "empty" });
  // Metadata-only capacity admission must not hydrate the large vector just to reject this batch.
  f.root().revision.memberCount = 249_999;
  const before = f.writes();
  const result = await f.api("post", "/:id/requests", { mode: "create", expectedExperimentRevisionId: f.root().revision.experimentRevisionId,
    requests: [{ ...config("P"), count: 2 }] }, first.body.experiment.experimentId);
  expect(result).toMatchObject({ status: 400, body: { code: "experiment-member-limit" } });
  expect(f.writes()).toBe(before);
  expect(f.made).toEqual([]);
});

it("recognizes an interrupted native cleanup by its receipt even after the revision advanced", async () => {
  const f = lifecycleFixture();
  const first = await f.api("post", "", { metadata, mode: "empty" });
  const id = first.body.experiment.experimentId;
  const input = { mode: "create", expectedExperimentRevisionId: f.root().revision.experimentRevisionId, requests: [config("P")] };
  // The root commit is durable but the new request cannot dispatch until this idempotent mark succeeds.
  f.requests.updateMany.mockRejectedValueOnce(new Error("Lost cleanup acknowledgement"));
  await expect(f.api("post", "/:id/requests", input, id)).rejects.toThrow("cleanup acknowledgement");
  expect(f.root().revision.memberCount).toBe(1);
  expect(f.root().membershipCleanup).toBeDefined();
  const replay = await f.api("post", "/:id/requests", input, id);
  expect(replay.status).toBe(201);
  expect(replay.body.attachedRequestIds).toEqual(f.made.map(row => row.requestId));
  expect(f.root().membershipCleanup).toBeUndefined();
  expect(f.root().revision.revisionNumber).toBe(2);
  expect((await f.runWork()).coded).toHaveLength(1);
});

it("recovers partial native insertion exactly once, then attaches a recorded attempt in the same Experiment", async () => {
  const f = lifecycleFixture();
  const start = await f.api("post", "", { mode: "empty", metadata });
  const id = start.body.experiment.experimentId;
  const first = f.root().revision.experimentRevisionId;
  const native = { mode: "create", expectedExperimentRevisionId: first, requests: [{ ...config("P"), count: 2 }] };
  const add = (input: object) => f.api("post", "/:id/requests", input, id);
  const writes = f.writes();
  expect((await add({ ...native, expectedExperimentRevisionId: "stale" })).status).toBe(409);
  expect((await add({ ...native, requests: [config("P"), config("missing")] })).status).toBe(404);
  expect((await add({ ...native, requestIds: ["extra"] })).status).toBe(400);
  expect(f.writes()).toBe(writes);
  expect(f.made).toEqual([]);

  // Lose the first native bulk acknowledgement while only one verified row exists.
  const bulk = f.requests.bulkWrite.getMockImplementation()!;
  f.requests.bulkWrite.mockImplementationOnce(async operations => {
    await bulk(operations.slice(0, 1));
    throw new Error("Injected lost native insertion acknowledgement");
  });
  await expect(add(native)).rejects.toThrow("lost native insertion acknowledgement");
  const staged = f.requests.rows.filter(row => row.experimentId === id);
  expect(staged).toHaveLength(1);
  expect(staged[0]).toMatchObject({ experimentExpectedRequestCount: 2, experimentMembershipOperationId: expect.any(String) });
  expect(staged[0].experimentFinalizedAt).toBeUndefined();
  expect(f.root().revision.memberCount).toBe(0);

  const repaired = await add(native);
  expect(repaired.status).toBe(201);
  expect(repaired.body.attachedRequestIds.sort()).toEqual(f.made.map(row => row.requestId).sort());
  expect(f.made).toHaveLength(2);
  expect(f.root().revision).toMatchObject({ revisionNumber: 2, memberCount: 2 });
  expect(f.stores.chunks.rows).toEqual([]);
  expect((await add(native)).status).toBe(409);
  const attached = await add({ mode: "attach", requestIds: ["extra"], expectedExperimentRevisionId: f.root().revision.experimentRevisionId });
  expect(attached.body.experiment).toMatchObject({ experimentId: id, revision: { revisionNumber: 3, memberCount: 3 } });
  expect(f.root().revision.taxonomy).toBeUndefined();
  expect(f.root().revision.baseline).toBeUndefined();
  expect((await f.runWork()).coded.sort()).toEqual(f.made.map(m => m.requestId).sort());
});
