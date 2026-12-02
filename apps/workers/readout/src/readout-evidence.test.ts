// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it, vi } from "vitest";
import { json } from "node:stream/consumers";
import { BlobSizeLimitError, experimentReadoutSchema, type ConversationTurn, type RequestDocument } from "shared";
import { loadReadoutEvidence } from "./readout-evidence.js";
import { composeReadoutNarrative, renderExperimentReadoutMarkdown } from "./readout-builder.js";
import { ReadoutManifest } from "./readout-manifest.js";
import { READOUT_LIMITS as L } from "./readout-limits.js";
import { prepareReadoutPrompt, READOUT_SYSTEM_PROMPT } from "./prompt.js";

const execution = { experimentId: "experiment", experimentExecutionId: "execution" };
const minimal = { title: "Test", executiveSummary: "Sampled observations", profiles: [], runs: [], findings: [], actions: [] };

function request(_id: string, turns: ConversationTurn[]): RequestDocument {
  return {
    _id, projectId: "project", workerType: "copilot", scenario: { task: "題".repeat(512), criteria: ["gate"] },
    priority: 1, createdAt: new Date(0), profileId: "profile",
    run: { _id: `run:${_id}`, attemptNumber: 2, status: "done", outcome: "failed", turns },
  };
}

describe("bounded exact readout evidence", () => {
  it("pages projected exact runs, caps blob reads, and rolls up even members/turns the model never saw", async () => {
    // Include a tail page past both the prompt sample and Markdown run preview.
    const refs = Array.from({ length: 41 }, (_, index) => ({ requestId: `${index}`, runId: `run:${index}` }));
    const turns: ConversationTurn[] = Array.from({ length: 7 }, (_, iteration) => ({
      iteration, timestamp: new Date(0), snapshotUrl: "", passed: false,
      judgeFeedback: "\u0001".repeat(4096), atifUrl: `trajectory-${iteration}`,
      criteriaResults: [
        { criterionId: "gate", evaluated: true, passed: false, feedback: "Gate failed" },
        { criterionId: "descendant", evaluated: false, passed: false, feedback: "" },
      ],
    }));
    const requests = vi.fn(async (ids: string[], _projection: Record<string, 1>) =>
      ids.slice().reverse().map((id) => request(id, turns)));
    const trajectory = vi.fn(async (url: string, budget: number) => {
      if (url.endsWith("-1")) throw new BlobSizeLimitError(budget);
      return { steps: Array.from({ length: 40 }, () => ({ observation: { results: [{ content: "界".repeat(4096) }] } })) };
    });
    const vector = vi.fn(async function* (pageSize: number) {
      for (let i = 0; i < refs.length; i += pageSize) yield refs.slice(i, i + pageSize);
    });
    const history = vi.fn();
    const { evidence, artifact } = await ReadoutManifest.use(async (manifest) => {
      const evidence = await loadReadoutEvidence(execution, { vector, requests, history, criteria: async () => [], trajectory }, manifest);
      const narrative = composeReadoutNarrative(evidence, minimal);
      // The unmodified v1 reader consumes every member, not the Markdown preview.
      return { evidence, artifact: experimentReadoutSchema.parse(await json(manifest.structuredJson(narrative))) };
    });

    expect(vector).toHaveBeenCalledWith(L.pageMembers);
    expect(requests.mock.calls.every(([ids]) => ids.length <= L.pageMembers)).toBe(true);
    expect(requests.mock.lastCall?.[1]).not.toHaveProperty("run.turns.judgeFeedback");
    expect(history).not.toHaveBeenCalled();
    expect(trajectory.mock.calls).toHaveLength(L.sampledMembers * L.trajectoriesPerMember);
    expect(trajectory.mock.calls.every(([, budget]) => budget === L.blobBytes)).toBe(true);

    // Actual serialized UTF-8 bytes include escapes; model scope is strictly
    // smaller than the manifest, while every failed/skipped check is still counted.
    const packet = prepareReadoutPrompt(evidence);
    expect(Buffer.byteLength(READOUT_SYSTEM_PROMPT + packet.prompt)).toBeLessThanOrEqual(L.promptBytes);
    expect(packet.sampling.sampledRuns).toBeGreaterThan(0);
    expect(packet.sampling.sampledRuns).toBeLessThan(refs.length);
    expect(artifact.runs.map(({ runId }) => runId)).toEqual(refs.map((ref) => ref.runId));
    expect(artifact.runs.at(-1)).toMatchObject({ evidenceSampled: false, counts: { turns: 7, criteriaSkipped: 7 } });
    expect(artifact.summary).toMatchObject({
      totalRuns: 41, failedRuns: 41, counts: { turns: 287, criteriaFailed: 287, criteriaSkipped: 287, recordedTrajectories: 287 },
      sampling: { truncated: true, oversizedTrajectories: L.sampledMembers },
    });
    expect(artifact.profiles[0].requestIds).toHaveLength(refs.length);
    const markdown = renderExperimentReadoutMarkdown(artifact);
    expect(markdown).toContain("Showing 32 of 41 runs");
    expect(markdown).toContain("Details were sampled or truncated");
    expect(Buffer.byteLength(markdown)).toBeLessThanOrEqual(L.markdownBytes);
  });

  it("does not mistake a failed blob transfer for optional oversized evidence", async () => {
    const failed = new Error("storage unavailable");
    const turn: ConversationTurn = {
      iteration: 1, timestamp: new Date(0), snapshotUrl: "", passed: true, judgeFeedback: "", atifUrl: "missing",
    };
    await expect(ReadoutManifest.use((manifest) => loadReadoutEvidence(execution, {
      vector: async function* () { yield [{ requestId: "1", runId: "run:1" }]; },
      requests: async () => [request("1", [turn])], history: vi.fn(), criteria: async () => [],
      trajectory: async () => { throw failed; },
    }, manifest))).rejects.toBe(failed);
  });

  it("keeps exact request and profile strings when replaying the disk indexes", async () => {
    const ids = ["id\u0000a", "id\u0000b", "id\"\\β"];
    await ReadoutManifest.use(async (manifest) => {
      const evidence = await loadReadoutEvidence(execution, {
        vector: async function* () { yield ids.map((id) => ({ requestId: id, runId: `run:${id}` })); },
        requests: async (page) => page.map((id) => ({ ...request(id, []), profileId: id })),
        history: async () => [], criteria: async () => [], trajectory: vi.fn(),
      }, manifest);
      const artifact = experimentReadoutSchema.parse(await json(manifest.structuredJson(composeReadoutNarrative(evidence, minimal))));
      expect(artifact.profiles.map(({ profileId, requestIds }) => [profileId, ...requestIds])).toEqual(ids.map((id) => [id, id]));
      expect(artifact.runs.map(({ requestId, evidenceSampled }) => [requestId, evidenceSampled])).toEqual(ids.map((id) => [id, true]));
    });
  });
});
