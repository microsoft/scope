// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it, vi } from "vitest";
import {
  composeReadoutNarrative,
  renderExperimentReadoutMarkdown,
  type ExperimentEvidence,
  type ReadoutSynthesis,
} from "./readout-builder.js";
import { synthesizeReadout } from "./readout-generator.js";
import { READOUT_LIMITS as L } from "./readout-limits.js";
import { READOUT_SYSTEM_PROMPT } from "./prompt.js";

function evidence(): ExperimentEvidence {
  const criterion = {
    id: "uses-current-api",
    prompt: "Uses the current API",
  };
  const request = {
    _id: "request-1",
    workerType: "copilot",
    profileId: "profile-1",
    profileVersionId: "profile-version-1",
    scenario: { task: "Update the API", criteria: [criterion.id] },
  };
  const run = {
    _id: "run-1",
    attemptNumber: 1,
    status: "done",
    outcome: "failed",
    turns: [{
      iteration: 1,
      judgeFeedback: "The deprecated API remained.",
      passed: false,
      criteriaResults: [{
        criterionId: criterion.id,
        passed: false,
        feedback: "The deprecated API remained.",
        evaluated: true,
      }],
    }],
  } satisfies ExperimentEvidence["runs"][number]["run"];
  return {
    experimentId: "experiment-1",
    experimentExecutionId: "execution-1",
    runs: [{ request, run, criteria: [criterion], trajectories: [] }],
    manifest: [{
      requestId: request._id, runId: run._id, task: request.scenario.task,
      workerType: request.workerType, profileId: request.profileId, profileVersionId: request.profileVersionId,
      status: run.status, outcome: run.outcome,
      counts: { turns: 1, passedTurns: 0, criteriaPassed: 0, criteriaFailed: 1, criteriaSkipped: 0, recordedTrajectories: 0 },
    }],
    truncated: false, oversizedTrajectories: 0,
  };
}

describe("experiment readout composition", () => {
  it("preserves failed outcomes, profiles and exact gate evidence without a trajectory", () => {
    const readout = composeReadoutNarrative(evidence(), {
      title: "Experiment readout",
      executiveSummary: "The run failed the API check.",
      profiles: [{
        profileId: "profile-1",
        requestIds: ["request-1"],
        summary: "One profiled run.",
      }],
      runs: [{
        requestId: "request-1",
        runId: "run-1",
        trajectoryHighlights: [],
      }],
      findings: [{
        id: "finding-1",
        title: "Regression",
        description: "The final state regressed.",
        severity: "high",
        evidence: [{
          requestId: "request-1",
          runId: "run-1",
          iteration: 1,
          criterionId: "uses-current-api",
          excerpt: "The deprecated API remained.",
        }],
      }],
      actions: [{
        id: "action-1",
        title: "Prevent regression",
        priority: "high",
        description: "Add a final-state check.",
        relatedFindingIds: ["finding-1"],
      }],
    }, new Date("2026-10-13T12:00:00.000Z"));

    expect(readout.findings[0].evidence[0]).toMatchObject({
      experimentExecutionId: "execution-1",
      requestId: "request-1",
      runId: "run-1",
    });
    expect(readout.profilePreview).toEqual([{
      profileId: "profile-1",
      requestIds: ["request-1"],
      summary: "One profiled run.",
      rollup: { totalRuns: 1, succeededRuns: 0, failedRuns: 1, finishedRuns: 0 },
    }]);
    expect(readout.summary.failedRuns).toBe(1);
    expect(renderExperimentReadoutMarkdown(readout)).toContain(
      "`request-1/run-1` iteration 1: The deprecated API remained.",
    );
  });

  describe("readout model-output boundary", () => {
      const valid: ReadoutSynthesis = {
        title: "Test", executiveSummary: "Observed evidence.", profiles: [], runs: [], findings: [], actions: [],
      };
      const finding = {
        id: "f", title: "Failure", description: "The gate failed.", severity: "low" as const,
        evidence: [{ requestId: "request-1", runId: "run-1", iteration: 1, excerpt: "deprecated API" }],
      };
      it.each(["I'll replace the deprecated call.", "The agent planned to replace the deprecated API call."])(
        "publishes the attributed excerpt on the first attempt: %s", async (excerpt) => {
          const vector = evidence();
          vector.runs[0].run.turns[0].codingAgentResponse = "I’ll replace the deprecated call.";
          const citation = { ...finding.evidence[0], criterionId: "uses-current-api", excerpt };
          const send = vi.fn().mockResolvedValue(JSON.stringify({ ...valid, findings: [{ ...finding, evidence: [citation] }] }));

          const readout = await synthesizeReadout(vector, send, vi.fn());
          expect(send).toHaveBeenCalledTimes(1);
          expect(readout.findings[0].evidence).toEqual([{ ...citation, experimentExecutionId: vector.experimentExecutionId }]);
        },
      );
      it.each([
        ["duplicate finding", { findings: [finding, finding] }],
        ["wrong profile", { profiles: [{ profileId: "other", requestIds: ["request-1"], summary: "Claim" }] }],
        ["unknown request in profile", { profiles: [{ profileId: "profile-1", requestIds: ["another"], summary: "Claim" }] }],
        ["unknown cited run", { findings: [{ ...finding, evidence: [{ ...finding.evidence[0], runId: "run-newer" }] }] }],
        ["empty excerpt", { findings: [{ ...finding, evidence: [{ ...finding.evidence[0], excerpt: " " }] }] }],
        ["oversized excerpt", { findings: [{ ...finding, evidence: [{ ...finding.evidence[0], excerpt: "x".repeat(1025) }] }] }],
        ["criterion from another iteration", {
          findings: [{ ...finding, evidence: [{ ...finding.evidence[0], criterionId: "second-turn-only" }] }],
        }],
        ["unobserved trajectory", { runs: [{ requestId: "request-1", runId: "run-1", trajectoryHighlights: ["Ran tests."] }] }],
        ["invalid finding link", { actions: [{ id: "a", title: "Fix", description: "Fix it.", priority: "low", relatedFindingIds: ["bad"] }] }],
        ["oversized schema field", { title: "x".repeat(513) }],
      ] as const)("repairs %s within the same three-attempt budget", async (_name, invalid) => {
        const vector = evidence();
        vector.runs[0].criteria.push({ id: "second-turn-only", prompt: "Another check" });
        const send = vi.fn<(prompt: string) => Promise<string>>()
          .mockResolvedValueOnce(JSON.stringify({ ...valid, ...invalid }))
          .mockResolvedValueOnce(JSON.stringify({ ...valid, findings: [finding] }));
        const artifact = await synthesizeReadout(vector, send, vi.fn());
        expect(artifact.findings[0].evidence[0]).toMatchObject(finding.evidence[0]);
        expect(send).toHaveBeenCalledTimes(2);
        const [initial, correction] = send.mock.calls.map(([prompt]) => prompt);
        expect(correction).toContain(initial);
        expect(Buffer.byteLength(READOUT_SYSTEM_PROMPT + correction)).toBeLessThanOrEqual(L.promptBytes);
      });

      it("counts pre-parse oversized bytes, empty responses, and malformed JSON against one budget", async () => {
        // Whitespace counts before trimming. Never replay the huge invalid output in a correction.
        const send = vi.fn<(prompt: string) => Promise<string>>()
          .mockResolvedValueOnce(" ".repeat(L.modelOutputBytes) + JSON.stringify(valid))
          .mockResolvedValueOnce("").mockResolvedValueOnce("not JSON");
        await expect(synthesizeReadout(evidence(), send, vi.fn())).rejects.toThrow("valid JSON");
        expect(send).toHaveBeenCalledTimes(3);
        expect(send.mock.calls[1][0]).toContain("output byte limit");
        expect(send.mock.calls[1][0].length).toBeLessThan(L.promptBytes);
      });

      it("propagates transport errors on either the initial call or a correction", async () => {
        for (const needsCorrection of [false, true]) {
          const failed = new Error("session timeout");
          const send = vi.fn<(prompt: string) => Promise<string>>();
          if (needsCorrection) send.mockResolvedValueOnce("");
          send.mockRejectedValue(failed);
          await expect(synthesizeReadout(evidence(), send, vi.fn())).rejects.toBe(failed);
          expect(send).toHaveBeenCalledTimes(needsCorrection ? 2 : 1);
        }
      });

  });

  it("rejects evidence outside the exact vector", () => {
    expect(() => composeReadoutNarrative(evidence(), {
      title: "Experiment readout",
      executiveSummary: "Invalid evidence.",
      profiles: [{ requestIds: ["request-1"], summary: "One run." }],
      runs: [{
        requestId: "request-1",
        runId: "run-1",
        trajectoryHighlights: [],
      }],
      findings: [{
        id: "finding-1",
        title: "Invalid",
        description: "References a newer run.",
        severity: "high",
        evidence: [{
          requestId: "request-1",
          runId: "run-newer",
          excerpt: "Not in the vector.",
        }],
      }],
      actions: [],
    })).toThrow("non-vector run");
  });

  it("rejects findings that cite a missing iteration", () => {
    expect(() => composeReadoutNarrative(evidence(), {
      title: "Experiment readout",
      executiveSummary: "Invalid iteration evidence.",
      profiles: [],
      runs: [],
      findings: [{
        id: "finding-1",
        title: "Invalid",
        description: "References a missing iteration.",
        severity: "high",
        evidence: [{
          requestId: "request-1",
          runId: "run-1",
          iteration: 2,
          excerpt: "Not in the vector.",
        }],
      }],
      actions: [],
    })).toThrow("unknown iteration");
  });

  it("rejects criteria belonging only to another vector member", () => {
    const vector = evidence();
    const member = vector.runs[0];
    vector.runs.push({
      ...member,
      request: { ...member.request, _id: "other-request", scenario: { task: "Another task", criteria: [] } },
      run: { ...member.run, _id: "other-run", turns: [] },
      criteria: [],
    });
    vector.manifest.push({ ...vector.manifest[0], requestId: "other-request", runId: "other-run" });

    expect(() => composeReadoutNarrative(vector, {
      title: "Mixed provenance",
      executiveSummary: "Mismatched criterion.",
      profiles: [], runs: [], actions: [],
      findings: [{
        id: "finding-1", title: "Gate", description: "Wrong member", severity: "low",
        evidence: [{
          requestId: "other-request", runId: "other-run", criterionId: "uses-current-api", excerpt: "Deprecated API",
        }],
      }],
    })).toThrow("unknown criterion");
  });

  it("canonically retains every exact-vector profile when synthesis omits it", () => {
    const readout = composeReadoutNarrative(evidence(), {
      title: "Experiment readout",
      executiveSummary: "Profile synthesis was omitted.",
      profiles: [],
      runs: [],
      findings: [],
      actions: [],
    });

    expect(readout.profilePreview).toEqual([{
      profileId: "profile-1",
      requestIds: ["request-1"],
      summary: "1 exact-vector run.",
      rollup: { totalRuns: 1, succeededRuns: 0, failedRuns: 1, finishedRuns: 0 },
    }]);
  });
});
