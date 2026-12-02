// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { type RequestDocument } from "shared";
import { loadReadoutEvidence } from "./readout-evidence.js";
import { ReadoutManifest } from "./readout-manifest.js";
import { READOUT_LIMITS } from "./readout-limits.js";
import { prepareReadoutPrompt, READOUT_SYSTEM_PROMPT } from "./prompt.js";

describe("Experiment readout prompt composition", () => {
  it("keeps exact configuration refs for sampled runs without expanding the prompt to the population", async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `request-${i}`);
    const execution = { experimentId: "experiment", experimentExecutionId: "execution" };
    const packet = await ReadoutManifest.use(async manifest => prepareReadoutPrompt(await loadReadoutEvidence(execution, {
      vector: async function* (size) {
        for (let i = 0; i < ids.length; i += size) yield ids.slice(i, i + size).map(id => ({ requestId: id, runId: `run:${id}` }));
      },
      requests: async (page, projection) => page.map((id): RequestDocument => {
        if (id === ids[0]) expect(projection).toHaveProperty("skillRevisions", 1);
        return { _id: id, projectId: "project", workerType: "copilot", createdAt: new Date(0), priority: 0,
          scenario: { task: "task".repeat(10_000), criteria: [] }, profileId: "p", reasoningEffort: "high",
          agentVersion: "copilot-version", skillRevisions: ["skill@revision"], extensions: ["ext@version"], mcpServers: ["tools"],
          run: { _id: `run:${id}`, attemptNumber: 1, status: "done", outcome: "succeeded", turns: [] } };
      }),
      history: async () => [], criteria: async () => [], trajectory: async () => null,
    }, manifest)));
    expect(packet.modelEvidence).toMatchObject({ totals: { totalRuns: 9, succeededRuns: 9 },
      sampling: { sampledRuns: 8, truncated: true } });
    expect(packet.modelEvidence.samples.map(s => [s.request._id, s.run._id])).toEqual(ids.slice(0, 8).map(id => [id, `run:${id}`]));
    expect(packet.modelEvidence.samples[0].request).toMatchObject({ reasoningEffort: "high",
      agentVersion: "copilot-version", skillRevisions: ["skill@revision"], extensions: ["ext@version"], mcpServers: ["tools"] });
    expect(Buffer.byteLength(READOUT_SYSTEM_PROMPT + packet.prompt)).toBeLessThanOrEqual(READOUT_LIMITS.promptBytes);
  });

  it("does not synthesize a readout for an empty exact vector", () => {
    expect(() => prepareReadoutPrompt({ experimentId: "e", experimentExecutionId: "x", manifest: [],
      runs: [], truncated: false, oversizedTrajectories: 0 })).toThrow("Missing readout members");
  });
});
