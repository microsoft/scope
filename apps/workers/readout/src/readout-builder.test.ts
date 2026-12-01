// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import {
  composeExperimentReadout,
  renderExperimentReadoutMarkdown,
  type ExperimentEvidence,
} from "./readout-builder.js";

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
  };
}

describe("experiment readout composition", () => {
  it("preserves failed outcomes, profiles and exact gate evidence without a trajectory", () => {
    const readout = composeExperimentReadout(evidence(), {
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
    expect(readout.profiles).toEqual([{
      profileId: "profile-1",
      requestIds: ["request-1"],
      summary: "One profiled run.",
    }]);
    expect(readout.summary.failedRuns).toBe(1);
    expect(renderExperimentReadoutMarkdown(readout)).toContain(
      "`request-1/run-1` iteration 1: The deprecated API remained.",
    );
  });

  it("rejects evidence outside the exact vector", () => {
    expect(() => composeExperimentReadout(evidence(), {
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
    expect(() => composeExperimentReadout(evidence(), {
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
    })).toThrow("unknown iteration 2");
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

    expect(() => composeExperimentReadout(vector, {
      title: "Mixed provenance",
      executiveSummary: "Mismatched criterion.",
      profiles: [], runs: [], actions: [],
      findings: [{
        id: "finding-1", title: "Gate", description: "Wrong member", severity: "low",
        evidence: [{
          requestId: "other-request", runId: "other-run", criterionId: "uses-current-api", excerpt: "Deprecated API",
        }],
      }],
    })).toThrow("unknown criterion uses-current-api");
  });

  it("canonically retains every exact-vector profile when synthesis omits it", () => {
    const readout = composeExperimentReadout(evidence(), {
      title: "Experiment readout",
      executiveSummary: "Profile synthesis was omitted.",
      profiles: [],
      runs: [],
      findings: [],
      actions: [],
    });

    expect(readout.profiles).toEqual([{
      profileId: "profile-1",
      requestIds: ["request-1"],
      summary: "1 exact-vector run.",
    }]);
  });
});
