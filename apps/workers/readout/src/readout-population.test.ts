// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Writable } from "node:stream";
import { json } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { describe, expect, it } from "vitest";
import { experimentReadoutSchema, type ReadoutRun, type RequestDocument, type RunState } from "shared";
import { loadReadoutEvidence } from "./readout-evidence.js";
import { synthesizeReadout } from "./readout-generator.js";
import { READOUT_LIMITS as L } from "./readout-limits.js";
import { ReadoutManifest } from "./readout-manifest.js";
import { prepareReadoutPrompt, READOUT_SYSTEM_PROMPT } from "./prompt.js";

const execution = { experimentId: "experiment", experimentExecutionId: "execution" };
const synthesis = { title: "Test", executiveSummary: "Mixed exact outcomes", profiles: [], runs: [], findings: [], actions: [] };
const epoch = new Date(0);

function run(i: number): RunState {
  const passed = i % 2 === 0;
  return {
    _id: `run:${i}`, attemptNumber: 1, status: "done", outcome: passed ? "succeeded" : "failed",
    turns: [{ iteration: 1, timestamp: epoch, snapshotUrl: "", passed, judgeFeedback: "Checked",
      criteriaResults: [{ criterionId: "check", evaluated: true, passed, feedback: "" }] }],
  };
}

/** One very large profile and one profile per remaining member: neither grouping can grow on the heap. */
function request(requestId: string): RequestDocument {
  const i = Number(requestId.slice(4));
  return {
    _id: requestId, projectId: "p", workerType: "worker", priority: 1, createdAt: epoch,
    profileId: i % 2 ? `p:${i}` : undefined, scenario: { task: "Verify β", criteria: [] },
    run: i % 17 ? run(i) : { ...run(i), _id: "newer" },
  };
}

describe("readout population boundary", () => {
  it.each([4097, 250_000])("publishes all %i exact members without increasing evidence or page budgets", async (size) => {
    let largestPage = 0;
    let requestsRead = 0;
    let historyRead = 0;
    const ref = (i: number) => ({ requestId: `req:${i}`, runId: `run:${i}` });
    await ReadoutManifest.use(async (manifest) => {
      const evidence = await loadReadoutEvidence(execution, {
        async *vector(limit) {
          for (let offset = 0; offset < size; offset += limit) {
            yield Array.from({ length: Math.min(limit, size - offset) }, (_, n) => ref(offset + n));
          }
        },
        async requests(ids) {
          largestPage = Math.max(ids.length, largestPage);
          requestsRead += ids.length;
          return ids.map(request).reverse();
        },
        async history(refs) {
          largestPage = Math.max(refs.length, largestPage);
          historyRead += refs.length;
          return refs.map(({ requestId }) => ({ ...run(Number(requestId.slice(4))), requestId, projectId: "p" }));
        },
        criteria: async () => [],
        trajectory: async () => { throw new Error("Unrecorded trajectory"); },
      }, manifest);

      expect(requestsRead).toBe(size);
      expect(historyRead).toBe(Math.ceil(size / 17));
      expect(largestPage).toBe(L.pageMembers);
      expect(evidence.manifest).toHaveLength(L.previewMembers);
      expect(evidence.runs).toHaveLength(L.sampledMembers);
      const { modelEvidence, prompt } = prepareReadoutPrompt(evidence);
      expect(Buffer.byteLength(READOUT_SYSTEM_PROMPT + prompt)).toBeLessThanOrEqual(L.promptBytes);
      expect(JSON.parse(prompt.slice(prompt.indexOf("\n\n") + 2))).toEqual(JSON.parse(JSON.stringify(modelEvidence)));
      expect(modelEvidence.samples.map((sample) => [sample.request._id, sample.run._id])).toEqual(
        Array.from({ length: L.sampledMembers }, (_, i) => [`req:${i}`, `run:${i}`]),
      );
      expect(modelEvidence.sampling).toMatchObject({ sampledRuns: L.sampledMembers, truncated: true });
      expect(modelEvidence.totals).toMatchObject({
        totalRuns: size, succeededRuns: Math.ceil(size / 2), failedRuns: Math.floor(size / 2),
        counts: { turns: size, passedTurns: Math.ceil(size / 2), criteriaFailed: Math.floor(size / 2) },
      });
      expect(modelEvidence.profiles.find((p) => p.profileId === undefined)?.totalRuns).toBe(Math.ceil(size / 2));
      const narrative = await synthesizeReadout(evidence, async () => JSON.stringify(synthesis), () => {});

      let largestBlock = 0;
      let bytes = 0;
      const stream = manifest.structuredJson(narrative);
      stream.on("data", (chunk: Buffer) => {
        largestBlock = Math.max(largestBlock, chunk.length);
        bytes += chunk.length;
      });
      if (size === 4097) {
        // An existing object reader can still parse the ordinary v1 artifact without a new branch or shard lookup.
        const artifact = experimentReadoutSchema.parse(await json(stream));
        expect(artifact.runs).toHaveLength(size);
        expect(artifact.runs[0]).toMatchObject(ref(0));
        expect(artifact.runs.at(-1)).toMatchObject(ref(size - 1));
        expect(artifact.profiles.flatMap((p) => p.requestIds)).toHaveLength(size);
        expect(largestBlock).toBeLessThanOrEqual(L.streamBytes);
        console.info({ size, requestsRead, historyRead, largestPage, largestBlock, bytes, promptBytes: Buffer.byteLength(READOUT_SYSTEM_PROMPT + prompt) });
        return;
      }

      // Check every emitted tuple and profile member incrementally, without the test itself buffering the artifact.
      let visitingRuns = false;
      let runs = 0;
      let profileMembers = 0;
      let profile: string | undefined;
      let profilePosition = 0;
      let lastRun: ReadoutRun | undefined;
      function verifyLine(line: string) {
        if (line === '],"runs":[') { visitingRuns = true; return; }
        if (visitingRuns && line.startsWith("{")) {
          const entry: ReadoutRun = JSON.parse(line.replace(/,$/, ""));
          if (entry.requestId !== `req:${runs}` || entry.runId !== `run:${runs}` || entry.counts?.turns !== 1) {
            throw new Error(`Incorrect manifest entry at position ${runs}`);
          }
          if (runs === 0) expect(entry).toMatchObject(ref(0));
          lastRun = entry;
          runs++;
        } else if (!visitingRuns && line.endsWith('"requestIds":[')) {
          const definition: { profileId?: string; rollup: { totalRuns: number } } = JSON.parse(line + "]}");
          profile = definition.profileId;
          profilePosition = 0;
          const expected = profile ? 1 : Math.ceil(size / 2);
          if (definition.rollup.totalRuns !== expected) throw new Error("Wrong profile rollup");
        } else if (!visitingRuns && line.startsWith('"req:')) {
          const id: string = JSON.parse(line.replace(/,$/, ""));
          const expected = profile ? Number(profile.slice(2)) : profilePosition * 2;
          if (id !== `req:${expected}`) throw new Error(`Wrong request in profile: ${id}`);
          profilePosition++;
          profileMembers++;
        }
      }
      // Apply backpressure at each byte block. An unbounded event queue of
      // already-split lines would invalidate a constrained-heap consumer test.
      const decoder = new StringDecoder();
      let carry = "";
      await pipeline(stream, new Writable({
        write(chunk: Buffer, _encoding, done) {
          try {
            const lines = (carry + decoder.write(chunk)).split("\n");
            carry = lines.pop()!;
            for (const line of lines) verifyLine(line);
            done();
          } catch (error) {
            done(error instanceof Error ? error : new Error(String(error)));
          }
        },
      }));
      verifyLine(carry + decoder.end());
      expect(lastRun).toMatchObject(ref(size - 1));
      expect(runs).toBe(size);
      expect(profileMembers).toBe(size);
      expect(largestBlock).toBeLessThanOrEqual(L.streamBytes);
      expect(bytes).toBeGreaterThan(8 * 1024 * 1024);
      console.info({ size, requestsRead, historyRead, largestPage, largestBlock, bytes, promptBytes: Buffer.byteLength(READOUT_SYSTEM_PROMPT + prompt) });
    });
  }, 90_000);
});
