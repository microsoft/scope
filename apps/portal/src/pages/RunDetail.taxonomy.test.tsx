// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { runNavigationState } from "@/lib/run-navigation";

const mocks = vi.hoisted(() => ({
  getRun: vi.fn(),
  listRunAttempts: vi.fn(),
  getTaxonomyEvaluationJson: vi.fn(),
  listTaxonomyAssessments: vi.fn(),
  getTaxonomyAssessment: vi.fn(),
  getRunReports: vi.fn(),
  listReportTemplates: vi.fn(),
  flagEnabled: vi.fn(),
}));

vi.mock("@/contexts/FeatureFlagContext", () => ({
  useFeatureFlags: () => ({ isFeatureEnabledFailClosed: mocks.flagEnabled }),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...original,
    api: {
      ...original.api,
      listAgents: vi.fn(async () => []),
      getRun: mocks.getRun,
      listRunAttempts: mocks.listRunAttempts,
      getTaxonomyEvaluationJson: mocks.getTaxonomyEvaluationJson,
      listTaxonomyAssessments: mocks.listTaxonomyAssessments,
      getTaxonomyAssessment: mocks.getTaxonomyAssessment,
      getRunReports: mocks.getRunReports,
      listReportTemplates: mocks.listReportTemplates,
    },
  };
});
vi.mock("@/hooks/use-log-stream", () => ({
  useLogStream: () => ({
    logs: [],
    isConnected: false,
    isDone: true,
    error: null,
  }),
}));

import { RunDetail } from "./RunDetail";

const taxonomyResult = {
  run: {
    id: "run-1",
    scenario: { id: "scenario-1", label: "Scenario" },
    profile: { id: "profile-1", label: "Profile" },
  },
  results: [
    {
      status: "succeeded",
      taxonomy: {
        id: "ax-taxonomy",
        version: "1.0.0",
        digest: "a".repeat(64),
      },
      element: { id: "element-1", label: "Observed behavior" },
      implementation: {
        type: "deterministic",
        handler: "element-1",
        attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }],
      },
      input: { sha256: "b".repeat(64) },
      result: { state: "completed", observed: false },
    },
  ],
};

function runDocument(resultAvailable = true) {
  return {
    _id: "request-1",
    projectId: "owner-project",
    scenario: { task: "Test task", criteria: [] },
    workerType: "coder-acp-copilot",
    model: "model",
    createdAt: "2026-10-29T12:00:00.000Z",
    taxonomyHandler: { status: "done", resultAvailable },
    run: {
      _id: "run-1",
      status: "done",
      handlerStatus: {
        "pp-taxonomy": {
          status: "done",
          version: "1",
          updatedAt: "2026-10-29T12:01:00.000Z",
          claimToken: "claim-1",
        },
      },
      ...(resultAvailable
        ? {
            taxonomyEvaluation: {
              url: "https://storage.example/result.json.gz",
              schemaVersion: "2",
              contentSha256: "c".repeat(64),
              sizeBytes: 123,
            },
          }
        : {}),
    },
  };
}

function renderDetail(options?: { path?: string; search?: string; state?: unknown }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter
        initialEntries={[
          {
            pathname: options?.path ?? "/runs/request-1/taxonomy",
            search: options?.search,
            state: options?.state,
          },
        ]}
      >
        <Routes>
          <Route path="/runs/:id/:tab?" element={<RunDetail />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("RunDetail Taxonomy tab", () => {
  beforeEach(() => {
    mocks.flagEnabled.mockReturnValue(true);
    mocks.getRun.mockResolvedValue(runDocument());
    mocks.listRunAttempts.mockResolvedValue([]);
    mocks.getTaxonomyEvaluationJson.mockResolvedValue(taxonomyResult);
    mocks.getRunReports.mockResolvedValue([]);
    mocks.listReportTemplates.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("loads and renders the validated typed result for the exact run", async () => {
    const user = userEvent.setup();
    renderDetail({
      path: "/runs/request-1",
      state: runNavigationState(
        "/experiments/experiment-1?tab=runs&executionId=execution-1",
        "Back to experiment",
      ),
    });
    await user.click(await screen.findByRole("tab", { name: "Taxonomy" }));

    expect(await screen.findByText("Taxonome result")).toBeTruthy();
    expect(screen.getByText("Observed behavior")).toBeTruthy();
    expect(screen.getByText("Completed")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Observations" })).toBeNull();
    expect(mocks.getTaxonomyEvaluationJson).toHaveBeenCalledWith(
      "request-1",
      "run-1",
    );
    expect(screen.getByRole("link", { name: "Download JSON" })).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Back to experiment" }).getAttribute(
        "href",
      ),
    ).toBe(
      "/experiments/experiment-1?tab=runs&executionId=execution-1",
    );
  });

  it("shows result unavailable without fetching a blob when no reference exists", async () => {
    mocks.getRun.mockResolvedValue(runDocument(false));
    renderDetail();

    expect(await screen.findByText("Result unavailable")).toBeTruthy();
    expect(mocks.getTaxonomyEvaluationJson).not.toHaveBeenCalled();
  });

  it("opens exact-attempt history on demand and displays a terminal entry without downloading a result", async () => {
    const user = userEvent.setup();
    const entry = { assessmentId: "old", taxonomyRevisionId: "opaque", taxonomyRef: "catalog@r1", outcome: "not-evaluable",
      resultAvailable: false, reason: "no-atif" };
    mocks.listTaxonomyAssessments.mockResolvedValue({ data: [entry] });
    mocks.getTaxonomyAssessment.mockResolvedValue({ assessment: entry });
    renderDetail();
    await screen.findByText("Observed behavior");
    expect(mocks.listTaxonomyAssessments).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Assessment history" }));
    await user.click(await screen.findByRole("button", { name: /catalog@r1/ }));
    expect(await screen.findByText("no-atif")).toBeTruthy();
    expect(mocks.getTaxonomyAssessment).toHaveBeenCalledWith("request-1", "run-1", "owner-project", "old");
    expect(screen.queryByText("Download selected result (.json.gz)")).toBeNull();
    expect(screen.queryByRole("link", { name: "Download JSON" })).toBeNull();
    expect(screen.queryByText("Observed behavior")).toBeNull();

    await user.click(screen.getByRole("button", { name: "View latest assessment" }));
    expect(await screen.findByText("Observed behavior")).toBeTruthy();
    expect(screen.queryByText("no-atif")).toBeNull();
  });

  it("hides generic handler bookkeeping on an unassessed attempt", async () => {
    const request = runDocument(false);
    mocks.getRun.mockResolvedValue({ ...request, taxonomyHandler: undefined });
    renderDetail();
    await screen.findByRole("tab", { name: "Logs" });
    expect(screen.queryByRole("tab", { name: "Taxonomy" })).toBeNull();
    expect(screen.queryByText("Result unavailable")).toBeNull();
    expect(mocks.getTaxonomyEvaluationJson).not.toHaveBeenCalled();
  });

  it("downloads selected history using the owning project on a direct link", async () => {
    const user = userEvent.setup();
    const entry = { assessmentId: "older-success", taxonomyRevisionId: "opaque", taxonomyRef: "catalog@r1", outcome: "completed", resultAvailable: true };
    mocks.listTaxonomyAssessments.mockResolvedValue({ data: [entry] });
    mocks.getTaxonomyAssessment.mockResolvedValue({ assessment: entry, result: taxonomyResult });
    renderDetail();
    await user.click(await screen.findByRole("button", { name: "Assessment history" }));
    await user.click(await screen.findByRole("button", { name: /catalog@r1/ }));
    expect((await screen.findByRole("link", { name: /Download selected result/ })).getAttribute("href"))
      .toContain("projectId=owner-project&assessmentId=older-success");
    expect(screen.getAllByText("Observed behavior")).toHaveLength(1);
  });

  it("opens only the bookmarked result and drops its selection when changing coding attempts", async () => {
    const user = userEvent.setup();
    const request = runDocument();
    const archived = { ...request.run, _id: "previous", attemptNumber: 1, taxonomyHandler: request.taxonomyHandler };
    const current = { ...request.run, attemptNumber: 2 };
    mocks.getRun.mockResolvedValue({ ...request, run: current });
    mocks.listRunAttempts.mockResolvedValue([archived, current]);
    mocks.getTaxonomyAssessment.mockResolvedValue({ assessment: { assessmentId: "saved", taxonomyRef: "catalog@r1",
      outcome: "failed", reason: "Saved failure", resultAvailable: false } });
    renderDetail({ search: "?runId=previous&assessmentId=saved" });
    expect(await screen.findByText("Saved failure")).toBeTruthy();
    expect(mocks.getTaxonomyEvaluationJson).not.toHaveBeenCalled();
    expect(mocks.listTaxonomyAssessments).not.toHaveBeenCalled();

    // Returning to the current coding attempt must not request the archived attempt's saved ID.
    await user.click(screen.getByRole("button", { name: "View latest attempt" }));
    expect(await screen.findByText("Observed behavior")).toBeTruthy();
    expect(mocks.getTaxonomyAssessment.mock.calls.every((args: unknown[]) => args[1] === "previous")).toBe(true);
    expect(screen.queryByText("Saved failure")).toBeNull();
  });

  it("does not fetch an existing result from a bookmarked tab while the flag is off or unknown", async () => {
    mocks.flagEnabled.mockReturnValue(false);
    renderDetail();
    await screen.findByRole("tab", { name: "Logs" });
    expect(screen.queryByRole("tab", { name: "Taxonomy" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Download JSON" })).toBeNull();
    expect(mocks.getTaxonomyEvaluationJson).not.toHaveBeenCalled();
  });

  it("never fetches or displays current taxonomy data for a missing historical attempt", async () => {
    renderDetail({ search: "?runId=other-attempt" });
    expect(await screen.findByText("Run not found")).toBeTruthy();
    expect(mocks.listRunAttempts).toHaveBeenCalledWith("request-1");
    expect(mocks.getTaxonomyEvaluationJson).not.toHaveBeenCalled();
  });

  it("uses the historical summary and withholds an artifact that does not satisfy its pin", async () => {
    const request = runDocument();
    mocks.listRunAttempts.mockResolvedValue([{
      ...request.run,
      _id: "previous",
      taxonomyHandler: { status: "pending", resultAvailable: false },
    }]);
    renderDetail({ search: "?runId=previous" });
    expect(await screen.findByText("Pending")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Download JSON" })).toBeNull();
    expect(mocks.getTaxonomyEvaluationJson).not.toHaveBeenCalled();
  });
});
