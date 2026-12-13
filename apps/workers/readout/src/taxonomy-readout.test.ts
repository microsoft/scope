// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Readable } from "node:stream";
import { readFileSync } from "node:fs";
import { buffer } from "node:stream/consumers";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import {
  TAXONOMY_LIMITS as L, taxonomySha256, type ExperimentCollections, type ExperimentRequestState,
  type TaxonomyReadoutJob, type RunState, type RunHistoryDocument, type ExactProfileVersion, type ExperimentBaseline,
} from "shared";
import { processTaxonomyReadout } from "./taxonomy-readout.js";
import { normalizeTaxonomyDocuments, createHandlerRegistry, createInputIdentity, parseScopeAtif,
  generateTaxonomyReport } from "taxonomy-engine";

const atifBytes = readFileSync(new URL("../../../../packages/taxonomy-engine/conformance/trajectory-taxonomy-format/valid/atif-v17.json", import.meta.url));
const atif = parseScopeAtif(JSON.parse(atifBytes.toString()) as unknown);
const element = { id: "behavior", label: "Behavior", implementation: { type: "prompt", prompt: "Unused" },
  output: { evidence_roles: { step: { type: "atif.step", description: "Grounded step" } } } };
const taxonomy = normalizeTaxonomyDocuments({
  schema_version: "scope/taxonomy/v1", id: "catalog", version: "1.0.0", surfaces: [{ id: "surface-mcp", label: "MCP" }],
  elements: [element],
}, [element], { handlers: createHandlerRegistry() });

type Pair = Pick<ExperimentRequestState, "requestId" | "runId" | "taxonomyOutcome">;
const job: TaxonomyReadoutJob = { type: "taxonomy-readout", projectId: "p", experimentId: "exp",
  experimentExecutionId: "exec", claimToken: "generation", vectorFingerprint: "vector", taxonomyRevisionId: "rev" };
const pin = { taxonomyRevisionId: "rev", ref: "catalog@r1", contentSha256: "a".repeat(64) };
const handlerStatus = { "pp-taxonomy": { status: "done", updatedAt: new Date(), version: 1 } } as const;

/** Drive the real streaming uploader, with deterministic per-page sources and an observable publication CAS. */
function setup(pairs: Pair[], count = pairs.length) {
  const blobs = new Map<string, Buffer>();
  const updateOne = vi.fn().mockResolvedValue({ matchedCount: 1 });
  const findOne = vi.fn().mockResolvedValue({ _id: "exp" });
  const findOneAndUpdate = vi.fn().mockResolvedValue({ execution: {
    taxonomy: pin, taxonomyReadout: { updatedAt: new Date() }, requests: { entryCount: count },
  } });
  const vector = vi.fn(async function* (_job: TaxonomyReadoutJob, size: number) {
    for (let i = 0; i < pairs.length; i += size) yield pairs.slice(i, i + size);
  });
  const requests = vi.fn(async (_project: string, ids: string[]): Promise<({ _id: string; run?: RunState } & Partial<ExperimentBaseline>)[]> =>
    ids.map(_id => ({ _id })));
  const history = vi.fn(async (_project: string, _refs: readonly Pair[]): Promise<RunHistoryDocument[]> => []);
  const storage = {
    openBlobReadStream: vi.fn(async (url: string) => ({ body: Readable.from([url.startsWith("atif/") ? atifBytes : blobs.get(url)!]) })),
    uploadJsonStream: vi.fn(async (url: string, body: Readable) => { blobs.set(url, await buffer(body)); return url; }),
    uploadText: vi.fn(async (url: string, body: string) => { blobs.set(url, Buffer.from(body)); return url; }),
  };
  const profileVersions = vi.fn(async (_project: string, _selections: readonly ExperimentBaseline[]): Promise<ExactProfileVersion[]> => []);
  const reader = { store: { iterateExecutionRequestPages: vector }, storage, requests, history, profileVersions, taxonomy: vi.fn(async () => taxonomy),
    atifHandler: vi.fn(async () => ({ version: 1, autoBackfill: true })),
    experiments: { updateOne, findOneAndUpdate, findOne } as unknown as ExperimentCollections["experiments"] };
  const terminal = () => updateOne.mock.calls.at(-1)?.[1].$set["execution.taxonomyReadout"];
  return { reader, storage, requests, history, vector, blobs, terminal, updateOne, findOneAndUpdate, findOne };
}

function artifact(pair: Pair, overrides = {}) {
  const result = {
    run: { id: pair.runId, scenario: { id: "scenario", label: "S" }, profile: { id: "profile", label: "P" } },
    results: [{ schema_version: "scope/taxonomy-evaluation/v1", taxonomy: { id: taxonomy.id, version: taxonomy.version, digest: taxonomy.digest },
      element: { id: "behavior", label: "Behavior" }, input: createInputIdentity(atif, pair),
      implementation: { type: "prompt", attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }] },
      status: "succeeded", result: { state: "completed", observed: false, reason: "No behavior observed in the retained trajectory." } }],
    metadata: { ...pair, experimentId: "exp", experimentExecutionId: "older-source-execution", taxonomyRevisionId: "rev",
      taxonomyRef: pin.ref, ...overrides },
  };
  const bytes = Buffer.from(JSON.stringify(result));
  const ref = { taxonomyRevisionId: "rev", schemaVersion: "scope/taxonomy-run-result/v1", sizeBytes: bytes.length,
    url: `blob/${pair.runId}`, contentSha256: taxonomySha256(bytes) };
  return { run: { _id: pair.runId, status: "done", attemptNumber: 1, handlerStatus, taxonomyEvaluation: ref,
    turns: [{ iteration: 1, judgeFeedback: "", snapshotUrl: "", passed: true, timestamp: new Date(), atifUrl: `atif/${pair.runId}` }] } satisfies RunState,
    ref, compressed: gzipSync(bytes), result };
}

describe("typed Taxonome worker", () => {
  it("publishes separately versioned complete evidence without altering summary artifacts", async () => {
    const pair = { requestId: "q", runId: "r" };
    const f = setup([pair]);
    const selected = artifact(pair);
    f.blobs.set(selected.ref.url, selected.compressed);
    const identity = { profileId: "root", profileVersionId: "profile" };
    f.requests.mockResolvedValue([{ _id: "q", ...identity, run: { ...selected.run,
      tokenUsage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 } } }]);
    f.reader.profileVersions.mockResolvedValue([{ ...identity, name: "Recorded A", nameSource: "revision",
      version: 3, createdAt: new Date(0) }]);
    f.findOneAndUpdate.mockResolvedValue({ execution: {
      taxonomy: { ...pin, baseline: { profileId: "profile", profileVersionId: "profile" } },
      taxonomyReadout: { updatedAt: new Date() }, requests: { entryCount: 1 },
    } });
    await processTaxonomyReadout(f.reader, job);
    const publication = f.terminal();
    expect(publication.status).toBe("done");
    expect(publication.interactive).toMatchObject({
      status: "done", schemaVersion: "taxonome/interactive-report/v1", memberCount: 1,
    });
    const bytes = f.blobs.get(publication.interactive.jsonUrl)!;
    expect(publication.interactive.contentIntegrity).toEqual({ sizeBytes: bytes.length, sha256: taxonomySha256(bytes) });
    const complete: { profiles: unknown[]; members: unknown[]; evaluations: unknown[]; envelopes: unknown[]; imported_results: { runs: unknown[] } } = JSON.parse(bytes.toString());
    expect(f.reader.profileVersions).toHaveBeenCalledWith("p", [identity]);
    expect(complete.profiles).toEqual([{ id: "profile", label: "Recorded A · revision 3",
      metadata: { name: "Recorded A", nameSource: "revision", profileId: "root", version: 3 } }]);
    expect(complete.members).toHaveLength(1);
    expect(complete.evaluations).toHaveLength(1);
    expect(complete.envelopes).toHaveLength(1);
    expect(complete.imported_results.runs[0]).toMatchObject({ id: "r", source_metrics: { tokens: 10 } });
    expect(JSON.parse(f.blobs.get(publication.jsonUrl)!.toString()).schema_version).toBe("scope/taxonomy-readout/v1");
    expect(publication.interactive.jsonUrl).not.toBe(publication.jsonUrl);
  });

  it.each(["live", "archived"])("publishes interrupted %s attempts without counting a verdict or a complete token sample", async source => {
    const pair = { requestId: "q", runId: "r" };
    const f = setup([pair]);
    const { run, ref, compressed } = artifact(pair);
    f.blobs.set(ref.url, compressed);
    const first = run.turns[0];
    const tokenUsage = { promptTokens: 7, completionTokens: 0, totalTokens: 7 };
    const attempt: RunState = { ...run, outcome: "failed", tokenUsage, turns: [
      { ...first, passed: false, tokenUsage, criteriaResults: [{ criterionId: "c", evaluated: true, passed: true, feedback: "Recorded" }] },
      { iteration: 2, timestamp: new Date(0), passed: false, judgeFeedback: "", snapshotUrl: "", judgmentUnavailable: true },
    ] };
    // Both storage paths must publish the same exact historical attempt, not its replacement.
    f.requests.mockResolvedValue([{ _id: "q", run: source === "live" ? attempt : { ...attempt, _id: "newer" } }]);
    if (source === "archived") f.history.mockResolvedValue([{ ...attempt, requestId: "q", projectId: "p" }]);
    f.findOneAndUpdate.mockResolvedValue({ execution: { taxonomy: { ...pin, baseline: { profileId: "profile", profileVersionId: "profile" } },
      taxonomyReadout: { updatedAt: new Date() }, requests: { entryCount: 1 } } });

    await processTaxonomyReadout(f.reader, job);
    const publication = f.terminal();
    expect(publication.interactive.status).toBe("done");
    const report: import("taxonomy-engine").InteractiveReport = JSON.parse(f.blobs.get(publication.interactive.jsonUrl)!.toString());
    expect(report.imported_results.runs[0].gates.select.status).toBe("unavailable");
    expect(report.comparisons.filter(item => item.kind !== "taxonomy").map(item => item.denominator)).toEqual([0, 0]);
    expect(report.run_metrics.samples.find(sample => sample.metric_id === "total_tokens"))
      .toMatchObject({ state: "partial", source_value: { observed_tokens: 7, recorded_turns: 1, expected_turns: 2 } });
  });

  it("counts failed member grouping/task metadata before retaining the member", async () => {
    const f = setup([{ requestId: "budget", runId: "r" }]);
    const byteLength = Buffer.byteLength;
    const spy = vi.spyOn(Buffer, "byteLength").mockImplementation((value, encoding) =>
      typeof value === "string" && value.includes('"requestId":"budget"')
        ? 128 * 1024 * 1024 + 1 : byteLength(value, encoding));
    try {
      await processTaxonomyReadout(f.reader, job);
      expect(f.terminal()).toMatchObject({ status: "failed", error: "Report exceeds the retained input byte limit" });
      expect(f.storage.uploadJsonStream).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it("waits for an authoritative auto-backfill upgrade before declaring an ATIF failure terminal", async () => {
    const f = setup([{ requestId: "q", runId: "r" }]);
    f.reader.atifHandler.mockResolvedValue({ version: 2, autoBackfill: true });
    f.requests.mockResolvedValue([{ _id: "q", run: { _id: "r", status: "done", attemptNumber: 1,
      handlerStatus: { "pp-atif": { status: "failed", version: 1 } } } }]);
    await processTaxonomyReadout(f.reader, job);
    expect(f.storage.uploadJsonStream).not.toHaveBeenCalled();
    expect(f.updateOne.mock.calls[0][1].$unset).toHaveProperty("execution.taxonomyReadout.ownerToken");
  });

  it.each(["retained", "output"] as const)("keeps summary publication when the interactive %s byte budget fails", async boundary => {
    const pair = { requestId: "q", runId: "r" };
    const f = setup([pair]);
    const selected = artifact(pair);
    f.blobs.set(selected.ref.url, selected.compressed);
    f.requests.mockResolvedValue([{ _id: "q", run: { ...selected.run, error: "Interactive-only metadata" } }]);
    f.findOneAndUpdate.mockResolvedValue({ execution: {
      taxonomy: { ...pin, baseline: { profileId: "profile", profileVersionId: "profile" } },
      taxonomyReadout: { updatedAt: new Date() }, requests: { entryCount: 1 },
    } });
    const byteLength = Buffer.byteLength;
    const spy = vi.spyOn(Buffer, "byteLength").mockImplementation((value, encoding) =>
      typeof value === "string" && (boundary === "retained"
        ? value.includes('"recordedSource":') && value.includes("Interactive-only metadata")
        : value.includes('"schema_version":"taxonome/interactive-report/v1"'))
        ? 128 * 1024 * 1024 + 1 : byteLength(value, encoding));
    try {
      await processTaxonomyReadout(f.reader, job);
      const publication = f.terminal();
      expect(publication.status).toBe("done");
      expect(publication.interactive).toMatchObject({ status: "failed", error: expect.stringContaining(
        boundary === "retained" ? "retained input byte limit" : "exceeds 128 MiB") });
      expect(f.blobs.has(publication.jsonUrl)).toBe(true);
      expect(f.blobs.has(publication.markdownUrl)).toBe(true);
      expect([...f.blobs.keys()].some(path => path.includes("/interactive/"))).toBe(false);
    } finally { spy.mockRestore(); }
  });

  it("publishes an ordinary v1 JSON file and Markdown preview for a two-member execution", async () => {
    const pairs = [{ requestId: "q0", runId: "r0" }, { requestId: "q1", runId: "r1" }];
    const f = setup(pairs);
    const completed = artifact(pairs[0]);
    f.blobs.set(completed.ref.url, completed.compressed);
    f.requests.mockResolvedValue([{ _id: "q0", run: completed.run }]);
    await processTaxonomyReadout(f.reader, job);
    const ref = f.terminal();
    expect(ref.status).toBe("done");
    expect(ref.interactive).toEqual({ status: "waiting", reason: "baseline-required" });
    expect([...f.blobs.keys()].some(path => path.includes("/interactive/"))).toBe(false);
    expect(ref).not.toHaveProperty("partCount");
    expect(JSON.parse(f.blobs.get(ref.jsonUrl)!.toString())).toMatchObject({
      schema_version: "scope/taxonomy-readout/v1", taxonomy_digest: taxonomy.digest,
      members: [{ run_id: "r0", request_id: "q0", state: "completed" }, { run_id: "r1", request_id: "q1", state: "missing" }],
    });

    expect(f.blobs.get(ref.markdownUrl)!.toString()).toContain("missing: 1");
    const delegated = await generateTaxonomyReport({ taxonomy, members: [
      { requestId: "q0", run: completed.result.run, state: "completed", result: completed.result, trajectories: ["atif/r0"] },
      { requestId: "q1", run: { id: "r1", scenario: { id: "q1", label: "Scope scenario" },
        profile: { id: "unprofiled", label: "Unprofiled" } }, state: "missing" },
    ], readResource: async () => atifBytes });
    expect(f.blobs.get(ref.jsonUrl)!.toString()).toBe(delegated.json);
    expect(f.blobs.get(ref.markdownUrl)!.toString()).toBe(delegated.markdown);
  });

  it("reads a bound historical assessment after a new active pin and preserves the original producer", async () => {
    const member = { requestId: "q", runId: "r" };
    const source = artifact(member, { experimentId: "original-producer" });
    const f = setup([{ ...member, taxonomyOutcome: { taxonomyRevisionId: "rev", assessmentId: `legacy-${source.ref.contentSha256}` } }]);
    f.blobs.set(source.ref.url, source.compressed);
    // Neither the new live attempt nor the later pin on the archived run was selected.
    f.requests.mockResolvedValue([{ _id: member.requestId, run: { ...source.run, _id: "new" } }]);
    f.history.mockResolvedValue([{ ...source.run, projectId: "p", requestId: member.requestId,
      taxonomyEvaluation: { ...source.ref, url: "unrelated", taxonomyRevisionId: "later" },
      taxonomyAssessmentHistory: [{ assessmentId: `legacy-${source.ref.contentSha256}`, taxonomyRevisionId: "rev", legacy: true,
        outcome: "completed", result: source.ref }] }]);
    await processTaxonomyReadout(f.reader, job);
    const ref = f.terminal();
    expect(ref.status).toBe("done");
    expect(JSON.parse(f.blobs.get(ref.jsonUrl)!.toString()).members).toMatchObject([{ run_id: "r", state: "completed" }]);
    expect(f.storage.openBlobReadStream.mock.calls.map(([url]) => url)).not.toContain("unrelated");
  });

  it("pages project-scoped exact lookup keys, never substitutes a newer attempt, and verifies both staged artifacts", async () => {
    const pairs = Array.from({ length: L.page + 1 }, (_, i) => ({ requestId: `q${i}`, runId: `r${i}` }));
    const f = setup(pairs);
    // The successful evidence is archived. Other rows include a stale pin, wrong metadata, no ATIF and a failed handler.
    const archived = artifact(pairs[0]!);
    const wrongIdentity = artifact(pairs[2]!, { requestId: "different" });
    f.blobs.set(archived.ref.url, archived.compressed);
    f.blobs.set(wrongIdentity.ref.url, wrongIdentity.compressed);
    f.requests.mockImplementation(async (_project, ids) => ids.map(_id => {
      const run = artifact(pairs.find(ref => ref.requestId === _id)!).run;
      if (_id === "q0" || _id === "q1") return { _id, run: { ...run, _id: "newer" } };
      if (_id === "q2") return { _id, run: wrongIdentity.run };
      if (_id === "q3") return { _id, run: { ...run, taxonomyNotEvaluable: { taxonomyRevisionId: "rev", reason: "no-atif" } } };
      if (_id === "q4") return { _id, run: { ...run, taxonomyTarget: { ...pin, experimentId: "exp", experimentExecutionId: "exec" },
        handlerStatus: { "pp-taxonomy": { ...handlerStatus["pp-taxonomy"], status: "failed", taxonomyExecutionId: "exec", error: "bad" } } } };
      return { _id };
    }));
    const stale = artifact(pairs[1]!);
    f.history.mockResolvedValue([{ ...archived.run, requestId: "q0", projectId: "p" }, {
      ...stale.run, requestId: "q1", projectId: "p", taxonomyEvaluation: { ...stale.ref, taxonomyRevisionId: "old" },
    }]);
    await processTaxonomyReadout(f.reader, job);

    expect(f.vector).toHaveBeenCalledWith(job, L.page, true);
    expect(f.requests.mock.calls.map(([project, ids]) => [project, ids.length])).toEqual([
      ["p", L.page], ["p", 1], ["p", L.page], ["p", 1],
    ]);
    expect(f.history.mock.calls[0][1][0]).toEqual(pairs[0]);
    expect(f.storage.openBlobReadStream.mock.calls.map(([url]) => url)).toEqual([archived.ref.url, wrongIdentity.ref.url, "atif/r0"]);
    const published = f.terminal();
    expect(published.status).toBe("done");
    for (const format of ["json", "markdown"] as const) {
      const bytes = f.blobs.get(published[`${format}Url`])!;
      expect(published[`${format}Integrity`]).toEqual({ sizeBytes: bytes.length, sha256: taxonomySha256(bytes) });
    }
    const parsed: { members: { request_id: string; run_id: string; state: string }[] } = JSON.parse(f.blobs.get(published.jsonUrl)!.toString());
    expect(parsed.members.map(({ request_id, run_id }) => ({ requestId: request_id, runId: run_id }))).toEqual(pairs);
    expect(parsed.members.slice(0, 6).map(row => row.state)).toEqual([
      "completed", "missing", "runtime-failure", "not-evaluable", "runtime-failure", "missing",
    ]);
  });

  it("waits durably for live pre-attach skip or stale-pin stamps without reading even the first ready member's blob", async () => {
    const pairs = [{ requestId: "q0", runId: "r0" }, { requestId: "q1", runId: "r1" }];
    const good = artifact(pairs[0]);
    for (const oldRef of [undefined, { ...artifact(pairs[1]).ref, taxonomyRevisionId: "old" }]) {
      const f = setup(pairs);
      f.requests.mockResolvedValue([{ _id: "q0", run: good.run }, {
        _id: "q1", run: { ...artifact(pairs[1]).run, taxonomyEvaluation: oldRef },
      }]);
      await processTaxonomyReadout(f.reader, job);
      expect(f.storage.openBlobReadStream).not.toHaveBeenCalled();
      expect(f.storage.uploadJsonStream).not.toHaveBeenCalled();
      expect(f.updateOne.mock.calls[0]).toEqual([expect.objectContaining({
        "execution.taxonomyReadout.ownerToken": expect.any(String), "execution.taxonomyReadout.claimToken": "generation",
      }), { $set: { "execution.taxonomyReadout.leaseExpiresAt": expect.any(Date) }, $unset: { "execution.taxonomyReadout.ownerToken": "" } }]);
    }
  });

  it("fails explicitly for an oversized evidence descriptor before opening a blob", async () => {
    const pair = { requestId: "q", runId: "r" };
    const f = setup([pair]);
    const result = artifact(pair);
    f.requests.mockResolvedValue([{ _id: "q", run: { ...result.run,
      taxonomyEvaluation: { ...result.ref, sizeBytes: L.resultBytes + 1 } } }]);
    await processTaxonomyReadout(f.reader, job);
    expect(f.terminal()).toMatchObject({ status: "failed", error: "Taxonomy evaluation exceeds the expanded byte limit" });
    expect(f.storage.openBlobReadStream).not.toHaveBeenCalled();
    expect(f.storage.uploadJsonStream).not.toHaveBeenCalled();
  });

  it("fails instead of rescheduling forever when an armed producer never completes", async () => {
    const pair = { requestId: "q", runId: "r" };
    const f = setup([pair]);
    f.findOneAndUpdate.mockResolvedValue({ execution: { taxonomy: pin, taxonomyReadout: { updatedAt: new Date(0) },
      requests: { entryCount: 1 } } });
    f.requests.mockResolvedValue([{ _id: "q", run: { ...artifact(pair).run, taxonomyEvaluation: undefined } }]);
    await processTaxonomyReadout(f.reader, job);
    expect(f.terminal()).toMatchObject({ status: "failed", error: "Timed out waiting for pinned Taxonome evaluations" });
    expect(f.storage.openBlobReadStream).not.toHaveBeenCalled();
  });

  it("requires the same unexpired lease and exact generation for every terminal write, including bounded failures", async () => {
    const f = setup([]);
    f.storage.uploadJsonStream.mockImplementation(async (_path, stream) => {
      stream.destroy();
      throw new Error("x".repeat(9000));
    });
    await processTaxonomyReadout(f.reader, job);
    expect(f.terminal()).toMatchObject({ status: "failed", error: "x".repeat(2048) });
    const [claim, setLease] = f.findOneAndUpdate.mock.calls[0];
    expect(claim).toMatchObject({ _id: "exp", projectId: "p", "execution.experimentExecutionId": "exec",
      "execution.vectorFingerprint": "vector", "execution.taxonomyReadout.claimToken": "generation",
      "execution.frozenAt": { $exists: false }, "execution.rollover": { $exists: false },
      $or: [{ "execution.taxonomyReadout.leaseExpiresAt": { $exists: false } },
        { "execution.taxonomyReadout.leaseExpiresAt": { $lte: expect.any(Date) } }] });
    expect(f.updateOne.mock.calls[0][0]).toMatchObject({
      "execution.experimentExecutionId": "exec", "execution.taxonomyReadout.claimToken": "generation",
      "execution.taxonomyReadout.ownerToken": setLease.$set["execution.taxonomyReadout.ownerToken"],
      "execution.taxonomyReadout.leaseExpiresAt": { $gt: expect.any(Date) },
    });
  });

  it("drops duplicate deliveries without taking work, and cannot publish after losing a claim mid-build", async () => {
    const f = setup([{ requestId: "r", runId: "a" }]);
    f.findOneAndUpdate.mockResolvedValueOnce(null);
    await processTaxonomyReadout(f.reader, job);
    expect(f.vector).not.toHaveBeenCalled();

    f.findOne.mockResolvedValue(null);
    await processTaxonomyReadout(f.reader, job);
    expect(f.requests).not.toHaveBeenCalled();
    expect(f.updateOne).not.toHaveBeenCalled();
  });

  it("fails closed on a malformed page, an incomplete vector, or a descriptor over budget", async () => {
    const pair = { requestId: "q", runId: "r" };
    for (const count of [2, L.members + 1, L.page + 1]) {
      const f = setup([pair], count);
      if (count === L.page + 1) f.vector.mockImplementation(async function* () { yield Array(count).fill(pair); });
      await processTaxonomyReadout(f.reader, job);
      expect(f.terminal().status).toBe("failed");
      expect(f.storage.uploadText).not.toHaveBeenCalled();
      if (count > L.members) expect(f.vector).not.toHaveBeenCalled();
    }
  });
});
