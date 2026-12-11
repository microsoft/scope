// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { Document } from "mongodb";
import { config, lifecycleFixture, pair, profile, useInlineFixturePages } from "./testing/test-experiment-lifecycle.js";

type Mode = "empty" | "attach" | "create";
type Action = "start" | "attach existing" | "create new" | "select taxonomy" | "select baseline";
interface Start { mode: Mode; pin: boolean; base: boolean; accepted: boolean }
// Explicit specification rows. Expected state and queue/model effects below are independent of production decisions.
const starts: Start[] = [
  { mode: "empty", pin: false, base: false, accepted: true }, { mode: "empty", pin: false, base: true, accepted: false },
  { mode: "empty", pin: true, base: false, accepted: true }, { mode: "empty", pin: true, base: true, accepted: false },
  { mode: "attach", pin: false, base: false, accepted: true }, { mode: "attach", pin: false, base: true, accepted: true },
  { mode: "attach", pin: true, base: false, accepted: true }, { mode: "attach", pin: true, base: true, accepted: true },
  { mode: "create", pin: false, base: false, accepted: true }, { mode: "create", pin: false, base: true, accepted: true },
  { mode: "create", pin: true, base: false, accepted: true }, { mode: "create", pin: true, base: true, accepted: true },
];
const actions: Action[] = ["start", "attach existing", "create new", "select taxonomy", "select baseline"];
const cases = starts.flatMap(start => (start.accepted ? actions : actions.slice(0, 1)).map(action => ({
  ...start, action, name: `${start.mode} | taxonomy=${start.pin ? "r1" : "none"} | baseline=${start.base ? "P@1" : "none"} | ${action}`,
})));
type Case = typeof cases[number];
const both = ["shared", "changing"];
const old = [pair("old-P"), pair("old-Q")];
const metadata = { name: "Fixture experiment" };
const createBody = (start: Start) => ({ mode: start.mode, metadata,
  ...(start.pin && { taxonomyRef: "ax-taxonomy@r1" }), ...(start.base && { baseline: "P@1" }),
  ...(start.mode === "attach" && { requestIds: old.map(p => p.requestId) }),
  ...(start.mode === "create" && { requests: [config("P"), { ...config("P"), profileVariations: ["Q"] }] }),
});

beforeEach(() => {
  useInlineFixturePages();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

async function exercise(c: Case) {
  const f = lifecycleFixture();
  let starting: ReturnType<typeof pair>[] = [];
  let result;
  const emptySnapshot = () => structuredClone([f.requests.rows, f.stores.experiments.rows, f.stores.executions.rows, f.intents.rows, f.stores.chunks.rows]);
  let prior = emptySnapshot(), priorWrites = f.writes(), nativeStart = 0;
  if (c.action === "start") {
    result = await f.api("post", "", createBody(c));
  } else {
    const first = await f.api("post", "", createBody(c));
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    starting = c.mode === "create" ? f.made.slice() : c.mode === "attach" ? old : [];
    // Transition fixtures have completed their own initial generation; no outcomes leak across tests.
    await f.runWork();
    prior = emptySnapshot(); priorWrites = f.writes(); nativeStart = f.made.length;
    const guard = { expectedExperimentRevisionId: f.root().revision.experimentRevisionId };
    const edit = (method: string, suffix: string, body: Document) => f.api(method, `/:id/${suffix}`, { ...guard, ...body }, f.root()._id);
    switch (c.action) {
      case "attach existing": result = await edit("post", "requests", { mode: "attach", requestIds: ["extra"] }); break;
      case "create new": result = await edit("post", "requests", { mode: "create", requests: [config("P")] }); break;
      case "select taxonomy": result = await edit("put", "taxonomy", { taxonomyRef: c.pin ? "ax-taxonomy@r2" : "ax-taxonomy@r1" }); break;
      case "select baseline": result = await edit("put", "baseline", { baseline: "Q@1" }); break;
    }
  }
  const rejected = !c.accepted || (c.mode === "empty" && c.action === "select baseline");
  const native = f.made.slice(nativeStart);
  const attached = c.action === "attach existing" ? [pair("extra")] : c.action === "start" && c.mode === "attach" ? old : [];
  const members = [...starting, ...native, ...attached];
  const pin = c.action === "select taxonomy" ? (c.pin ? 2 : 1) : c.pin ? 1 : 0;
  const base = c.action === "select baseline" ? "Q" : c.base || c.mode === "create" ? "P" : undefined;
  const summary = !rejected && pin > 0 && members.length > 0;
  return { f, result, rejected, prior, priorWrites, snapshot: emptySnapshot, native, attached, starting, members, pin, base,
    summary, comparison: summary && Boolean(base) };
}

describe("Experiment lifecycle contract (104 cases)", () => {
  it.each(cases)("$name — decision and state", async c => {
    const x = await exercise(c);
    if (x.rejected) {
      expect(x.result.status).toBe(400);
      if (c.action === "select baseline") expect(x.result.body.code).toBe("baseline-not-represented");
      else expect(x.result.body.details).toContainEqual(expect.objectContaining({ message: expect.stringContaining("baseline") }));
      expect(x.snapshot()).toEqual(x.prior);
      return;
    }
    expect(x.result.status, JSON.stringify(x.result.body)).toBe(c.action.startsWith("select") ? 200 : 201);
    const resource = x.result.body.experiment ?? x.result.body;
    const ordered = (rows: ReturnType<typeof pair>[]) => rows.slice().sort((a, b) => a.requestId.localeCompare(b.requestId));
    expect(ordered(resource.currentExecution.requests.map((m: ReturnType<typeof pair>) => pair(m.requestId, m.runId)))).toEqual(ordered(x.members));
    expect(resource.revision.memberCount).toBe(x.members.length);
    expect(resource.revision.revisionNumber).toBe(c.action === "start" ? 1 : 2);
    for (const snapshot of [resource.revision, resource.currentExecution]) {
      expect(snapshot.taxonomy?.taxonomyRevisionId).toBe(x.pin ? `p:pin${x.pin}` : undefined);
      expect(snapshot.baseline).toEqual(x.base ? profile(x.base) : undefined);
      expect(snapshot.taxonomy?.baseline).toBeUndefined();
    }
    expect(resource.currentExecution.taxonomyOutputs).toEqual({ summary: x.summary, comparison: x.comparison });
  });

  it.each(cases)("$name — observable effects", async c => {
    const x = await exercise(c);
    if (x.rejected) {
      expect(x.result.status).toBe(400);
      expect(x.f.writes()).toBe(x.priorWrites);
      expect(x.snapshot()).toEqual(x.prior);
      expect(await x.f.runWork()).toEqual({ coded: [], assessed: [], reused: [], summary: false, comparison: false });
      return;
    }
    expect(x.result.status, JSON.stringify(x.result.body)).toBeLessThan(300);
    const expectedNative = c.action === "start" && c.mode === "create" ? 3 : c.action === "create new" ? 1 : 0;
    expect(x.native).toHaveLength(expectedNative);
    const delta = [...x.attached, ...x.native].map(m => m.requestId).sort();
    if (!c.action.startsWith("select")) expect((x.result.body.requestIds ?? x.result.body.attachedRequestIds).sort()).toEqual(delta);
    const effects = await x.f.runWork();
    expect(effects.coded.sort()).toEqual(x.native.map(p => p.requestId).sort());

    // Selecting a changed pin runs only 'changing'; the real worker must read the 'shared'
    // envelope from the previous complete bundle. A baseline edit evaluates neither one.
    const evaluatedMembers = c.action === "select taxonomy" ? x.members : [...x.attached, ...x.native];
    const changed = c.action === "select taxonomy" && c.pin;
    const expectedEvaluations = x.pin ? evaluatedMembers.flatMap(p => (changed ? ["changing"] : both).map(id => `${p.requestId}:${id}`)) : [];
    const expectedReuse = changed ? x.members.map(p => `${p.requestId}:shared`) : [];
    expect(effects.assessed.sort()).toEqual(expectedEvaluations.sort());
    expect(effects.reused.sort()).toEqual(expectedReuse.sort());
    expect(effects.summary).toBe(x.summary);
    expect(effects.comparison).toBe(x.comparison);
  });
});
