// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Readable } from "node:stream";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import supertest from "supertest";
import { app, _injectTestDependencies } from "../../index.js";
import { useTestServer } from "../../test-server.js";
import { createAllMockDependencies, createMockCollection } from "../../test-helpers.js";
import type { TaxonomyAssessmentHistoryEntry } from "shared";

vi.mock("db-migrations/check-migrations", () => ({
  checkMigrations: vi
    .fn()
    .mockResolvedValue({ ready: true, applied: ["001"], pending: [] }),
}));
vi.mock("../../llm.js", () => ({
  isLlmAvailable: vi.fn().mockReturnValue(false),
}));
vi.mock("../../prompt-feature-llm.js", () => ({
  isLlmAvailable: vi.fn().mockReturnValue(false),
}));
vi.mock("../../task-prompt-llm.js", () => ({
  isTaskPromptLlmAvailable: vi.fn().mockReturnValue(false),
}));

const validResult = {
  run: {
    id: "run-1",
    scenario: { id: "scenario-1", label: "Scenario" },
    profile: { id: "profile-1", label: "Profile" },
  },
  results: [
    {
      schema_version: "scope/taxonomy-evaluation/v1",
      status: "succeeded",
      taxonomy: {
        id: "ax-taxonomy",
        version: "1.0.0",
        digest: "a".repeat(64),
      },
      element: { id: "element-1", label: "Element" },
      implementation: {
        type: "deterministic",
        handler: "element-1",
        attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }],
      },
      input: {
        normalization: "scope/taxonome-normalized-atif/v1",
        sha256: "b".repeat(64),
      },
      result: { state: "completed", observed: false, reason: "Synthetic fixture has no matching observation." },
    },
  ],
};

function artifactFor(value: unknown) {
  const body = Buffer.from(JSON.stringify(value));
  return {
    compressed: gzipSync(body),
    reference: {
      url: "https://storage.example/result.json.gz",
      schemaVersion: "2",
      contentSha256: createHash("sha256").update(body).digest("hex"),
      sizeBytes: body.byteLength,
    },
  };
}

describe("taxonomy evaluation JSON endpoint", () => {
  const testServer = useTestServer(app);
  let mocks: ReturnType<typeof createAllMockDependencies>;

  beforeAll(() => {
    mocks = createAllMockDependencies();
    _injectTestDependencies(mocks);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks = createAllMockDependencies();
    mocks.blobStorage.openBlobReadStream = vi.fn().mockRejectedValue(new Error("Unexpected assessment blob read"));
    _injectTestDependencies(mocks);
    (mocks.featureFlagCollection.findOne as ReturnType<typeof vi.fn>)
      .mockResolvedValue({ key: "taxonome", enabled: true });
  });

  function mockCurrentRun(reference?: ReturnType<typeof artifactFor>["reference"]) {
    (mocks.collection.findOne as ReturnType<typeof vi.fn>).mockResolvedValue({
      _id: "request-1",
      run: {
        _id: "run-1",
        status: "done",
        taxonomyEvaluation: reference,
      },
    });
  }

  function serve(bytes: Buffer) {
    mocks.blobStorage.openBlobReadStream = vi.fn(async () => ({ body: Readable.from([bytes]) }));
  }

  const attempt = "/api/v1/requests/request-1/runs/run-1";
  const oldBundle = artifactFor({ ...validResult, metadata: { taxonomyRevisionId: "rev-old" } });
  const currentBundle = artifactFor({ ...validResult, metadata: { taxonomyRevisionId: "rev-new" } });
  const older: TaxonomyAssessmentHistoryEntry = {
    assessmentId: "old", outcome: "completed", taxonomyRevisionId: "rev-old",
    result: { ...oldBundle.reference, url: "https://storage.example/old.json.gz", taxonomyRevisionId: "rev-old" },
  };
  const latest: TaxonomyAssessmentHistoryEntry = {
    assessmentId: "new", outcome: "completed", taxonomyRevisionId: "rev-new",
    result: { ...currentBundle.reference, taxonomyRevisionId: "rev-new" },
  };

  function mockHistory(entries: TaxonomyAssessmentHistoryEntry[]) {
    vi.mocked(mocks.collection.findOne).mockResolvedValue({
      _id: "request-1", projectId: "project", run: { _id: "run-1", taxonomyEvaluation: latest.result,
        taxonomyAssessmentHistory: entries },
    });
  }

  it("lists only metadata, without touching blobs, and keeps a cursor stable across a new publication", async () => {
    mockHistory([older, latest]);
    const list = `${attempt}/taxonomy-assessments`;
    const revisions = createMockCollection([{ _id: "rev-new", ref: "tool-usage@r2" }]);
    vi.mocked(mocks.db.collection).mockReturnValueOnce(revisions);
    const first = await supertest(testServer()).get(list).query({ projectId: "project", limit: 1 }).expect(200);
    expect(first.body).toEqual({ data: [{ assessmentId: "new", taxonomyRevisionId: "rev-new", outcome: "completed",
      taxonomyRef: "tool-usage@r2", resultAvailable: true }], nextCursor: "new" });
    expect(revisions.find).toHaveBeenCalledWith({ projectId: "project", _id: { $in: ["rev-new"] } },
      { projection: { _id: 1, ref: 1 } });

    // Another writer may publish between page fetches. The original boundary must not move.
    mockHistory([older, latest, { assessmentId: "failure", outcome: "failed", reason: "Worker failed" }]);
    const second = await supertest(testServer()).get(list)
      .query({ projectId: "project", limit: 1, after: first.body.nextCursor }).expect(200);
    expect(second.body.data.map((item: { assessmentId: string }) => item.assessmentId)).toEqual(["old"]);
    expect(second.body.nextCursor).toBeUndefined();
    await supertest(testServer()).get(list).query({ projectId: "project", after: "someone-elses-cursor" }).expect(400);
    expect(mocks.blobStorage.openBlobReadStream).not.toHaveBeenCalled();
  });

  it("projects only the latest reference for the default download and never falls back from an invalid selection", async () => {
    // The common case must not load a large history just to find its final entry.
    mockHistory([...Array.from({ length: 99 }, (_, i) => ({ ...older, assessmentId: `prior-${i}` })), latest]);
    const ref = `${attempt}/taxonomy-evaluation`;
    const active = await supertest(testServer()).get(ref).expect(200);
    expect(active.body.contentSha256).toBe(currentBundle.reference.contentSha256);
    const readOptions = vi.mocked(mocks.collection.findOne).mock.calls[0]?.[1];
    expect(readOptions?.projection).toEqual({ projectId: 1, "run._id": 1, "run.taxonomyEvaluation": 1 });
    await supertest(testServer()).get(ref).query({ assessmentId: "absent" }).expect(404);
    await supertest(testServer()).get(`${attempt}/taxonomy-assessments`).query({ projectId: "wrong" }).expect(404);
    await supertest(testServer()).get(`${attempt}/taxonomy-assessments`).expect(400);
    expect(mocks.blobStorage.openBlobReadStream).not.toHaveBeenCalled();
  });

  it("opens the selected earlier bundle and leaves terminal outcomes without a fabricated result", async () => {
    mockHistory([older, latest, { assessmentId: "not-evaluable", taxonomyRevisionId: "rev-3",
      outcome: "not-evaluable", reason: "no-atif" }]);
    serve(oldBundle.compressed);
    const detail = await supertest(testServer()).get(`${attempt}/taxonomy-assessments/old`).query({ projectId: "project" }).expect(200);
    expect(detail.body.result.metadata.taxonomyRevisionId).toBe("rev-old");
    expect(mocks.blobStorage.openBlobReadStream).toHaveBeenCalledTimes(1);
    expect(vi.mocked(mocks.blobStorage.openBlobReadStream).mock.calls[0][0]).toBe(older.result.url);

    const unavailable = await supertest(testServer()).get(`${attempt}/taxonomy-assessments/not-evaluable`)
      .query({ projectId: "project" }).expect(200);
    expect(unavailable.body).toEqual({ assessment: { assessmentId: "not-evaluable", taxonomyRevisionId: "rev-3",
      outcome: "not-evaluable", reason: "no-atif", resultAvailable: false } });
    await supertest(testServer()).get(`${attempt}/taxonomy-evaluation/content`).query({ assessmentId: "not-evaluable" }).expect(409);
    expect(mocks.blobStorage.openBlobReadStream).toHaveBeenCalledTimes(1);
  });

  it("uses the same historical selection for JSON and the byte-exact gzip download", async () => {
    mockHistory([older, latest]);
    serve(oldBundle.compressed);
    const url = `${attempt}/taxonomy-evaluation`;
    const json = await supertest(testServer()).get(`${url}/json`).query({ projectId: "project", assessmentId: "old" }).expect(200);
    expect(json.body.metadata.taxonomyRevisionId).toBe("rev-old");
    const port = (testServer().address() as { port: number }).port;
    const response = await fetch(`http://localhost:${port}${url}/content?projectId=project&assessmentId=old`);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(oldBundle.compressed);
    expect(vi.mocked(mocks.blobStorage.openBlobReadStream).mock.calls.map(([url]) => url)).toEqual([older.result.url, older.result.url]);
  });

  it("rejects a valid gzip bundle belonging to the wrong taxonomy revision even for a raw history download", async () => {
    // The run ID and the byte checksum both match. Only the pinned revision detects this wrong selection.
    const wrong = artifactFor({ ...validResult, metadata: { requestId: "request-1", runId: "run-1", taxonomyRevisionId: "other" } });
    mockHistory([{ ...older, result: { ...wrong.reference, taxonomyRevisionId: "rev-old" } }]);
    serve(wrong.compressed);
    await supertest(testServer()).get(`${attempt}/taxonomy-assessments/old`).query({ projectId: "project" }).expect(409);
    await supertest(testServer()).get(`${attempt}/taxonomy-evaluation/content`).query({ projectId: "project", assessmentId: "old" }).expect(409);
  });

  it("exposes a legacy archived bundle without writing history or inventing a revision or timestamp", async () => {
    vi.mocked(mocks.collection.findOne).mockResolvedValue({
      _id: "request-1", projectId: "project", run: { _id: "later-attempt" },
    });
    vi.mocked(mocks.runsCollection.findOne).mockResolvedValue({ _id: "run-1", taxonomyEvaluation: oldBundle.reference });
    const id = `legacy-${oldBundle.reference.contentSha256}`;
    const archived = await supertest(testServer()).get(`${attempt}/taxonomy-assessments`).query({ projectId: "project" }).expect(200);
    expect(archived.body.data).toEqual([{ assessmentId: id, legacy: true, outcome: "completed", resultAvailable: true }]);
    expect(mocks.runsCollection.findOne).toHaveBeenCalledWith(
      { _id: "run-1", requestId: "request-1", projectId: "project" }, expect.anything());
    const selected = await supertest(testServer()).get(`${attempt}/taxonomy-evaluation`)
      .query({ projectId: "project", assessmentId: id }).expect(200);
    expect(selected.body).toEqual(oldBundle.reference);
    expect(mocks.collection.updateOne).not.toHaveBeenCalled();
    expect(mocks.runsCollection.updateOne).not.toHaveBeenCalled();
    expect(mocks.blobStorage.openBlobReadStream).not.toHaveBeenCalled();
  });

  it("downloads the original gzip bytes, not a transparently decoded JSON file", async () => {
    const artifact = artifactFor(validResult);
    mockCurrentRun(artifact.reference);
    serve(artifact.compressed);

    const response = await fetch(`http://localhost:${(testServer().address() as { port: number }).port}` +
      "/api/v1/requests/request-1/runs/run-1/taxonomy-evaluation/content");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("content-type")).toMatch(/^application\/gzip\b/);
    expect(response.headers.get("content-disposition")).toContain("taxonomy-run-1.json.gz");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(artifact.compressed);
  });

  it("returns a validated exact-run result", async () => {
    const artifact = artifactFor(validResult);
    mockCurrentRun(artifact.reference);
    serve(artifact.compressed);

    const response = await supertest(testServer()).get(
      "/api/v1/requests/request-1/runs/run-1/taxonomy-evaluation/json",
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual(validResult);
  });

  it("fails closed when Taxonome is disabled", async () => {
    (mocks.featureFlagCollection.findOne as ReturnType<typeof vi.fn>)
      .mockResolvedValue(null);

    const response = await supertest(testServer()).get(
      "/api/v1/requests/request-1/runs/run-1/taxonomy-evaluation/json",
    );

    expect(response.status).toBe(404);
  });

  it("rejects a run outside the exact request", async () => {
    (mocks.collection.findOne as ReturnType<typeof vi.fn>).mockResolvedValue({
      _id: "request-1",
      run: { _id: "another-run", status: "done" },
    });
    (mocks.runsCollection.findOne as ReturnType<typeof vi.fn>)
      .mockResolvedValue(null);

    const response = await supertest(testServer()).get(
      "/api/v1/requests/request-1/runs/run-1/taxonomy-evaluation/json",
    );

    expect(response.status).toBe(404);
  });

  it("rejects missing and oversized result references before Blob reads", async () => {
    mockCurrentRun();
    const missing = await supertest(testServer()).get(
      "/api/v1/requests/request-1/runs/run-1/taxonomy-evaluation/json",
    );
    expect(missing.status).toBe(404);

    const artifact = artifactFor(validResult);
    mockCurrentRun({
      ...artifact.reference,
      sizeBytes: 10 * 1024 * 1024 + 1,
    });
    const oversized = await supertest(testServer()).get(
      "/api/v1/requests/request-1/runs/run-1/taxonomy-evaluation/json",
    );
    expect(oversized.status).toBe(413);
  });

  it("reports unavailable and invalid compressed artifacts distinctly", async () => {
    const artifact = artifactFor(validResult);
    mockCurrentRun(artifact.reference);
    mocks.blobStorage.openBlobReadStream = vi
      .fn()
      .mockRejectedValue(new Error("missing"));
    const unavailable = await supertest(testServer()).get(
      "/api/v1/requests/request-1/runs/run-1/taxonomy-evaluation/json",
    );
    expect(unavailable.status).toBe(502);

    serve(Buffer.from("not gzip"));
    const invalid = await supertest(testServer()).get(
      "/api/v1/requests/request-1/runs/run-1/taxonomy-evaluation/json",
    );
    expect(invalid.status).toBe(409);
  });

  it("rejects size and digest mismatches", async () => {
    const artifact = artifactFor(validResult);
    mockCurrentRun({ ...artifact.reference, sizeBytes: artifact.reference.sizeBytes + 1 });
    serve(artifact.compressed);
    const sizeMismatch = await supertest(testServer()).get(
      "/api/v1/requests/request-1/runs/run-1/taxonomy-evaluation/json",
    );
    expect(sizeMismatch.status).toBe(409);

    mockCurrentRun({ ...artifact.reference, contentSha256: "0".repeat(64) });
    const digestMismatch = await supertest(testServer()).get(
      "/api/v1/requests/request-1/runs/run-1/taxonomy-evaluation/json",
    );
    expect(digestMismatch.status).toBe(409);
  });

  it("rejects malformed JSON and schema-invalid documents", async () => {
    for (const value of ["not json", { run: {}, results: [] }]) {
      const body =
        typeof value === "string"
          ? Buffer.from(value)
          : Buffer.from(JSON.stringify(value));
      mockCurrentRun({
        url: "https://storage.example/result.json.gz",
        schemaVersion: "2",
        contentSha256: createHash("sha256").update(body).digest("hex"),
        sizeBytes: body.byteLength,
      });
      serve(gzipSync(body));

      const response = await supertest(testServer()).get(
        "/api/v1/requests/request-1/runs/run-1/taxonomy-evaluation/json",
      );
      expect(response.status).toBe(409);
    }
  });
});
