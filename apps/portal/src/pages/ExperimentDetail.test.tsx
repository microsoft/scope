// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
} from "react-router-dom";
import type {
  ExperimentExecutionView,
  ExperimentView,
} from "@/lib/experiments";
import type { Report } from "@/types";

const flagEnabled = vi.hoisted(() => vi.fn());
vi.mock("@/contexts/FeatureFlagContext", () => ({
  useFeatureFlags: () => ({ isFeatureEnabledFailClosed: flagEnabled }),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...original,
    api: {
      ...original.api,
      getReport: vi.fn(),
      getReportInsights: vi.fn(async () => []),
      getExperiment: vi.fn(),
      listExperimentExecutions: vi.fn(),
      getExperimentExecution: vi.fn(),
      getTaxonomyReadout: vi.fn(),
      listExperimentReports: vi.fn(),
      retryExperiment: vi.fn(),
      updateExperimentRequests: vi.fn(),
      deleteExperiment: vi.fn(),
      restoreExperiment: vi.fn(),
      getRun: vi.fn(),
      listRunAttempts: vi.fn(),
      getProfile: vi.fn(),
      listAgents: vi.fn(async () => []),
      experimentReportStructuredUrl: vi.fn(
        (_experimentId: string, executionId: string, reportId: string) =>
          `/api/v1/experiments/experiment-1/executions/${executionId}/reports/${reportId}/structured?projectId=project-1`,
      ),
    },
  };
});

import { ApiError, api } from "@/lib/api";
import { ExperimentDetail } from "./ExperimentDetail";
import { ReportDetail } from "./ReportDetail";

class ResizeObserverMock {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}

class IntersectionObserverMock {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}

const currentRequests = Array.from({ length: 11 }, (_, index) => ({
  requestId: `request-${String(index + 1).padStart(2, "0")}`,
  runId: `run-current-${String(index + 1).padStart(2, "0")}`,
  task: `Current task ${index + 1}`,
  status:
    index === 0
      ? "done"
      : index === 1
        ? "processing"
        : index === 2
          ? "queued"
          : index === 3
            ? "deleted"
            : index === 4
              ? "missing"
              : "pending",
  outcome: index === 0 ? "succeeded" : undefined,
  criteria: ["uses_python"],
  taskPromptId: "task-prompt-1",
  workerType: "coder-acp-copilot",
  model: "gpt-5.6-sol",
  reasoningEffort: "high",
  agentVersion: "copilot-dev",
  os: { platform: "linux", release: "6.8", arch: "arm64" },
  mcpServers: ["github"],
  skillRevisions: ["owner/skills/python@r1"],
  extensions: ["ms-python.python@1.0.0"],
  profileId: "profile-1",
  priority: 5,
  attemptNumber: 1,
  taxonomyHandler:
    index === 0
      ? { status: "done" as const, resultAvailable: true }
      : index === 1
        ? { status: "processing" as const, resultAvailable: false }
        : index === 2
          ? { status: "queued" as const, resultAvailable: false }
          : index === 3
            ? {
                status: "failed" as const,
                resultAvailable: false,
                error: "Taxonome execution failed",
              }
            : index === 4
              ? { status: "pending" as const, resultAvailable: false }
              : undefined,
}));

const currentExecution: ExperimentExecutionView = {
  experimentExecutionId: "execution-current",
  attemptNumber: 2,
  readiness: "done",
  requestCount: currentRequests.length,
  requests: currentRequests,
  handlerProgress: {},
  blocking: [],
  createdAt: "2026-10-16T10:00:00.000Z",
};

const historicalExecution: ExperimentExecutionView = {
  experimentExecutionId: "execution-history",
  attemptNumber: 1,
  readiness: "failed",
  requestCount: 1,
  requests: [
    {
      requestId: "request-history",
      runId: "run-history",
      task: "Historical task",
      status: "done",
      outcome: "failure",
      workerType: "coder-acp-claude-code",
      model: "claude-opus-4.6",
    },
  ],
  handlerProgress: {},
  blocking: [],
  createdAt: "2026-10-15T10:00:00.000Z",
  supersededReason: "retry",
};

const experiment: ExperimentView = {
  experimentId: "experiment-1",
  projectId: "project-1",
  metadata: { name: "Profile comparison" },
  revision: {
    experimentRevisionId: "revision-1",
    revisionNumber: 1,
    memberCount: 11,
  },
  execution: currentExecution,
  readiness: "done",
  blocking: [],
  createdRequestIds: currentRequests.map((request) => request.requestId),
  createdAt: "2026-10-16T09:00:00.000Z",
};

const historicalReport: Report = {
  _id: "report-1",
  id: "report-1",
  experimentId: "experiment-1",
  experimentExecutionId: "execution-history",
  status: "completed",
  content: "# Historical readout\n\nExact attempt evidence.",
  reporter: {
    id: "pp-readout",
    name: "Experiment Readout",
    gitHash: "abc",
    model: "gpt-5.4",
    agentId: "copilot-sdk",
    agentVersion: "1.0.0",
  },
  structuredArtifact: {
    schemaId: "scope.experiment-readout",
    schemaVersion: "1.0",
    contentType: "application/json",
    url: "reports/report-1/structured.json",
  },
  createdAt: "2026-10-16T10:30:00.000Z",
};

const currentReport: Report = {
  ...historicalReport,
  _id: "report-current",
  id: "report-current",
  experimentExecutionId: "execution-current",
  content: "# Current readout\n\nLatest exact-attempt evidence.",
  createdAt: "2026-10-16T11:30:00.000Z",
};

const previousCurrentReport: Report = {
  ...currentReport,
  _id: "report-previous",
  id: "report-previous",
  content: "# Previous readout\n\nEarlier retry output.",
  createdAt: "2026-10-16T11:00:00.000Z",
};

const qualityReport: Report = {
  ...currentReport,
  _id: "report-quality",
  id: "report-quality",
  templateId: "quality-summary",
  content: "# Quality summary\n\nAn additional report type.",
  reporter: {
    ...currentReport.reporter!,
    id: "quality-summary",
    name: "Quality Summary",
  },
  createdAt: "2026-10-16T11:15:00.000Z",
};

function LocationProbe() {
  const location = useLocation();
  return (
    <>
      <div data-testid="location">{location.pathname}{location.search}</div>
      <div data-testid="location-state">{JSON.stringify(location.state)}</div>
    </>
  );
}

function renderDetail(
  initialEntry = "/experiments/experiment-1",
  experimentValue = experiment,
) {
  const attempts = [experimentValue.execution, historicalExecution];
  // The root supplies metadata; only the selected execution query supplies rows.
  vi.mocked(api.getExperiment).mockResolvedValue({
    ...experimentValue,
    execution: { ...experimentValue.execution, requests: [] },
  });
  vi.mocked(api.listExperimentExecutions).mockResolvedValue({ items: attempts });
  vi.mocked(api.getExperimentExecution).mockImplementation(
    async (_experimentId, executionId, page) => {
      const attempt = attempts.find((entry) => entry.experimentExecutionId === executionId);
      if (!attempt) throw new ApiError("Experiment execution not found", 404);
      const offset = page?.requestOffset ?? 0;
      return { ...attempt, requests: attempt.requests.slice(offset, offset + (page?.requestLimit ?? 10)) };
    },
  );

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route
            path="/experiments/:id"
            element={
              <>
                <ExperimentDetail />
                <LocationProbe />
              </>
            }
          />
          <Route path="/runs/:id" element={<LocationProbe />} />
          <Route path="/reports/:id" element={<ReportDetail />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    value: ResizeObserverMock,
  });
  Object.defineProperty(globalThis, "IntersectionObserver", {
    configurable: true,
    value: IntersectionObserverMock,
  });
});

beforeEach(() => {
  flagEnabled.mockReturnValue(true);
  vi.mocked(api.listExperimentReports).mockReset();
  vi.mocked(api.listExperimentReports).mockResolvedValue([]);
  vi.mocked(api.deleteExperiment).mockReset();
  vi.mocked(api.restoreExperiment).mockReset();
  vi.mocked(api.getRun).mockImplementation(async (requestId) => {
    const request =
      currentRequests.find((candidate) => candidate.requestId === requestId) ??
      historicalExecution.requests[0];
    return {
      _id: request.requestId,
      id: request.requestId,
      scenario: {
        task: request.task ?? "",
        criteria: request.criteria ?? [],
      },
      workerType: request.workerType ?? "coder-acp-copilot",
      model: request.model,
      agentVersion: request.agentVersion,
      createdAt: "2026-10-16T10:00:00.000Z",
      run: {
        _id: request.runId,
        attemptNumber: request.attemptNumber ?? 1,
        status:
          request.status === "processing"
            ? "processing"
            : request.status === "queued"
              ? "queued"
              : "done",
        outcome: request.outcome === "failed" ? "failed" : "succeeded",
      },
    };
  });
  vi.mocked(api.listRunAttempts).mockResolvedValue([]);
  vi.mocked(api.getProfile).mockResolvedValue(undefined as never);
  vi.mocked(api.listAgents).mockResolvedValue([
    {
      _id: "coder-acp-copilot",
      name: "GitHub Copilot CLI",
      supportedModels: ["gpt-5.6-sol"],
      available: true,
      capabilities: {},
      versions: [],
      createdAt: "2026-10-16T08:00:00.000Z",
    },
  ]);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("ExperimentDetail", { timeout: 30_000 }, () => {
  it("starts an asynchronous deletion from the confirmation dialog", async () => {
    vi.mocked(api.deleteExperiment).mockResolvedValue({
      operationId: "operation-delete",
      phase: "deleting",
      stateVersion: 2,
      progress: {
        expectedRequests: 11,
        completedRequests: 0,
        expectedReports: 2,
        completedReports: 0,
      },
      blocking: [],
    });
    renderDetail();

    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(
      screen.getByRole("heading", { name: "Delete this Experiment?" }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: /Delete Experiment/ }),
    );

    await waitFor(() => {
      expect(api.deleteExperiment).toHaveBeenCalledWith("experiment-1");
    });
  });

  it("shows deleted lifecycle progress and restores the Experiment", async () => {
    const user = userEvent.setup();
    const deletedExperiment: ExperimentView = {
      ...experiment,
      deletedAt: "2026-10-16T12:00:00.000Z",
      lifecycle: {
        operationId: "operation-delete",
        phase: "deleted",
        stateVersion: 3,
        progress: {
          expectedRequests: 11,
          completedRequests: 11,
          expectedReports: 2,
          completedReports: 2,
        },
        blocking: [],
      },
    };
    vi.mocked(api.restoreExperiment).mockResolvedValue({
      ...deletedExperiment.lifecycle!,
      operationId: "operation-restore",
      phase: "restoring",
      stateVersion: 4,
    });
    renderDetail("/experiments/experiment-1?includeDeleted=true", deletedExperiment);

    expect(
      await screen.findByRole("heading", {
        name: "Lifecycle operation · deleted",
      }),
    ).toBeTruthy();
    expect(screen.getByText("Requests 11/11 · Reports 2/2")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Restore" }));

    await waitFor(() => {
      expect(api.restoreExperiment).toHaveBeenCalledWith("experiment-1");
    });
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it.each(["deleted", "deleting"] as const)("restores a %s root and clears the lifecycle after a 200 resource response", async (phase) => {
    const deleted: ExperimentView = {
      ...experiment, deletedAt: "2026-10-16T12:00:00Z",
      lifecycle: {
        operationId: "operation-delete", phase, stateVersion: 3,
        progress: { expectedRequests: 11, completedRequests: 11, expectedReports: 0, completedReports: 0 },
        blocking: phase === "deleting" ? [{ kind: "request", id: "request-1", reason: "target-conflict" }] : [],
      },
    };
    vi.mocked(api.restoreExperiment).mockImplementation(async () => {
      vi.mocked(api.getExperiment).mockResolvedValue(experiment);
      return experiment;
    });
    renderDetail("/experiments/experiment-1?includeDeleted=true", deleted);
    fireEvent.click(await screen.findByRole("button", { name: phase === "deleted" ? "Restore" : "Undo deletion" }));
    expect(await screen.findByRole("button", { name: "Delete" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /Lifecycle operation/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
    const header = screen.getByRole("heading", { name: "Profile comparison" }).closest("header");
    expect(header?.textContent).toContain("done");
    expect(header?.textContent).not.toContain("restored");
    expect(experiment.readiness).toBe("done");
    expect(experiment.execution.experimentExecutionId).toBe("execution-current");
  });

  it("defaults to the current attempt and paginates its shared runs table", async () => {
    renderDetail();

    expect(await screen.findByText("Runs in attempt 2")).toBeTruthy();
    expect(screen.getAllByText("Current task 1").length).toBeGreaterThan(0);
    expect(
      screen
        .getAllByText("Processing")
        .some((element) => element.className.includes("animate-shimmer")),
    ).toBe(true);
    expect(screen.getAllByText("Queued").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Deleted").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Missing").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Completed").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Pending").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Processing").length).toBeGreaterThan(0);
    expect(screen.queryAllByText("Historical task")).toHaveLength(0);
    expect(screen.getByText("1–10 of 11 runs")).toBeTruthy();
    const embeddedTable = document.querySelector(
      '[data-slot="embedded-table-block"]',
    );
    if (!embeddedTable) throw new Error("Embedded runs table block is missing");
    expect(embeddedTable.className).toContain("space-y-3");
    expect(embeddedTable.parentElement?.className).toContain("p-6");
    const header = document.querySelector(
      '[data-slot="experiment-detail-header"]',
    );
    const tabList = screen.getByRole("tablist", {
      name: "Experiment detail sections",
    });
    expect(header?.nextElementSibling).toBe(tabList.parentElement);
    expect(screen.queryByText("Execution attempt 2")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect((await screen.findAllByText("Current task 11")).length).toBeGreaterThan(0);
    expect(screen.queryAllByText("Current task 1")).toHaveLength(0);
    expect(api.getExperimentExecution).toHaveBeenCalledWith("experiment-1", "execution-current", {
      requestOffset: 10, requestLimit: 10, includeDeleted: false,
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Customize Columns" }),
    );
    expect(screen.getByRole("complementary", {
      name: "Customize columns",
    })).toBeTruthy();
  });

  it("deep-links one historical attempt and preserves exact run navigation", async () => {
    renderDetail(
      "/experiments/experiment-1?executionId=execution-history",
    );

    expect(await screen.findByText("Runs in attempt 1")).toBeTruthy();
    expect(screen.getByText("Historical attempt")).toBeTruthy();
    expect(api.getExperimentExecution).toHaveBeenCalledWith("experiment-1", "execution-history", {
      requestOffset: 0, requestLimit: 10, includeDeleted: false,
    });

    expect(screen.getAllByText("Historical task").length).toBeGreaterThan(0);
    expect(screen.queryAllByText("Current task 1")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Retry processing" })).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "View" })[0]);
    expect((await screen.findByTestId("location")).textContent).toBe(
      "/runs/request-history?runId=run-history&fromExperiment=experiment-1&executionId=execution-history",
    );
    expect(screen.getByTestId("location-state").textContent).toContain("Back to experiment");
  });

  it("opens the preview's exact attempt and originating execution, rather than the live retry", async () => {
    // The request advanced after the selected Experiment attempt was archived.
    const historical = { _id: "run-history", status: "paused" as const, attemptNumber: 1 };
    vi.mocked(api.getRun).mockResolvedValue({
      _id: "request-history", id: "request-history", workerType: "copilot", createdAt: experiment.createdAt!,
      run: { _id: "run-newer", status: "processing", attemptNumber: 2 },
    });
    vi.mocked(api.listRunAttempts).mockResolvedValue([historical]);
    renderDetail("/experiments/experiment-1?executionId=execution-history&tab=runs");
    fireEvent.click((await screen.findAllByText("Historical task"))[0]);

    const preview = within(await screen.findByRole("complementary", { name: "Detail panel" }));
    expect(await preview.findByText("Paused")).toBeTruthy();
    expect(preview.queryByText("Processing")).toBeNull();
    fireEvent.click(preview.getByRole("link", { name: "Open full view" }));
    expect((await screen.findByTestId("location")).textContent).toBe(
      "/runs/request-history?runId=run-history&fromExperiment=experiment-1&executionId=execution-history",
    );
    expect(screen.getByTestId("location-state").textContent).toContain("executionId=execution-history");
  });

  it.each(["unpinned", "historical", "off", "selected", "rolled"] as const)("gates the readout query and card for a %s execution", async state => {
    const taxonomy = { taxonomyRevisionId: "catalog-r2", ref: "catalog@r2", contentSha256: "a".repeat(64) };
    flagEnabled.mockReturnValue(state !== "off");
    vi.mocked(api.getTaxonomyReadout).mockResolvedValue({
      experimentExecutionId: state === "rolled" ? "execution-newer" : "execution-current",
      taxonomyRevisionId: "catalog-r2", status: state === "rolled" ? "done" : "processing",
    });
    // A revision pin alone must not enable an unpinned or historical execution.
    renderDetail(`/experiments/experiment-1?tab=reports${state === "historical" ? "&executionId=execution-history" : ""}`, {
      ...experiment, revision: { ...experiment.revision, taxonomy },
      execution: { ...currentExecution, taxonomy: state === "unpinned" ? undefined : taxonomy },
    });
    await screen.findByRole("tab", { name: "Reports" });
    if (state === "selected") {
      expect(await screen.findByText("Taxonome readout")).toBeTruthy();
      expect((await screen.findByRole("button", { name: /^Retry$/ })).hasAttribute("disabled")).toBe(true);
      expect(api.getTaxonomyReadout).toHaveBeenCalledWith("experiment-1", expect.any(AbortSignal), "execution-current");
    } else if (state === "rolled") {
      expect(await screen.findByText(/current Taxonome execution has changed/)).toBeTruthy();
      expect(screen.queryByRole("link", { name: "JSON" })).toBeNull();
      expect(screen.getByRole("button", { name: "Retry" }).hasAttribute("disabled")).toBe(true);
    } else {
      expect(screen.queryByText("Taxonome readout")).toBeNull();
      expect(api.getTaxonomyReadout).not.toHaveBeenCalled();
    }
  });

  it("omits the taxonomy column and its customization toggle when the preview flag is unavailable", async () => {
    flagEnabled.mockReturnValue(false);
    renderDetail();
    await screen.findByText("Runs in attempt 2");
    expect(screen.queryByRole("columnheader", { name: "Taxonomy" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Customize Columns" }));
    const customize = within(screen.getByRole("complementary", { name: "Customize columns" }));
    expect(customize.queryByText("Taxonomy")).toBeNull();
  });

  it.each([undefined, 3])("identifies the JSON download for a completed readout (parts=%s)", async partCount => {
    const taxonomy = { taxonomyRevisionId: "catalog-r2", ref: "catalog@r2", contentSha256: "a".repeat(64) };
    flagEnabled.mockReturnValue(true);
    vi.mocked(api.getTaxonomyReadout).mockResolvedValue({
      experimentExecutionId: "execution-current", taxonomyRevisionId: taxonomy.taxonomyRevisionId, status: "done", partCount,
    });
    renderDetail("/experiments/experiment-1?tab=reports", {
      ...experiment, execution: { ...currentExecution, taxonomy },
    });
    const link = await screen.findByRole("link", { name: partCount ? "JSON index (3 parts)" : "JSON" });
    expect(link.getAttribute("href")).toBe("/api/v1/experiments/experiment-1/taxonomy-readout/json?projectId=project-1&executionId=execution-current");
    expect(Boolean(screen.queryByText(/To save the complete JSON file/))).toBe(Boolean(partCount));
  });

  it("opens, switches, and closes the shared Run preview without navigating", async () => {
    renderDetail();

    const firstTask = (await screen.findAllByText("Current task 1"))[0];
    const firstRow = firstTask.closest("tr");
    if (!firstRow) throw new Error("Run row is missing");
    fireEvent.click(firstRow);
    expect(
      await screen.findByRole("complementary", { name: "Detail panel" }),
    ).toBeTruthy();
    expect(screen.getByTestId("location").textContent).toBe(
      "/experiments/experiment-1",
    );

    fireEvent.click(screen.getByRole("button", { name: "Close detail panel" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("complementary", { name: "Detail panel" }),
      ).toBeNull();
    });

    const secondTask = (await screen.findAllByText("Current task 2"))[0];
    const secondRow = secondTask.closest("tr");
    if (!secondRow) throw new Error("Second run row is missing");
    fireEvent.click(secondRow);
    expect(
      await screen.findByRole("complementary", { name: "Detail panel" }),
    ).toBeTruthy();
  });

  it("keeps processing retry disabled for a historical attempt", async () => {
    renderDetail(
      "/experiments/experiment-1?executionId=execution-history&tab=processing",
    );

    expect(
      (
        await screen.findByRole("button", { name: "Retry processing" })
      ).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("returns from a historical attempt to the current attempt", async () => {
    const user = userEvent.setup();
    renderDetail(
      "/experiments/experiment-1?executionId=execution-history",
    );

    await user.click(
      await screen.findByRole("combobox", { name: "Experiment attempt" }),
    );
    await user.click(
      screen.getByRole("option", { name: "Attempt 2 · current" }),
    );

    await waitFor(() => {
      expect(screen.getByText("Runs in attempt 2")).toBeTruthy();
    });
    expect(screen.getAllByText("Current task 1").length).toBeGreaterThan(0);
    expect(screen.queryAllByText("Historical task")).toHaveLength(0);
  });

  it("navigates from a report to its historical execution and exact report version", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
    vi.mocked(api.getReport).mockResolvedValue(historicalReport);
    vi.mocked(api.listExperimentReports).mockImplementation(
      async (_experimentId, executionId) =>
        executionId === historicalExecution.experimentExecutionId
          ? [
              historicalReport,
              { ...historicalReport, _id: "newer-version", content: "# Later version", createdAt: currentReport.createdAt },
            ]
          : [currentReport],
    );

    // Click the production report link rather than seeding a known-good destination.
    renderDetail("/reports/report-1");
    await user.click(await screen.findByRole("link", { name: /^Experiment:/ }));

    expect(await screen.findByText("Historical attempt")).toBeTruthy();
    expect(
      await screen.findByRole("heading", { name: "Historical readout" }),
    ).toBeTruthy();
    expect(screen.getByTestId("location").textContent).toBe(
      "/experiments/experiment-1?executionId=execution-history&tab=reports&reportId=report-1",
    );
    expect(api.listExperimentReports).toHaveBeenCalledWith(
      "experiment-1",
      "execution-history",
      { includeDeleted: false },
    );
    expect(
      screen.getByRole("link", { name: "Structured JSON" }).getAttribute("href"),
    ).toContain("/executions/execution-history/reports/report-1/structured");

    await user.click(
      screen.getByRole("combobox", { name: "Experiment attempt" }),
    );
    await user.click(
      screen.getByRole("option", { name: "Attempt 2 · current" }),
    );
    await waitFor(() => {
      expect(api.listExperimentReports).toHaveBeenCalledWith(
        "experiment-1",
        "execution-current",
        { includeDeleted: false },
      );
    });
  });

  it("retries report loading for the same exact attempt", async () => {
    vi.mocked(api.listExperimentReports)
      .mockRejectedValueOnce(new Error("Report service unavailable"))
      .mockResolvedValueOnce([]);

    renderDetail("/experiments/experiment-1?tab=reports");

    expect(await screen.findByText("Report service unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Retry$/ }));
    await waitFor(() => {
      expect(api.listExperimentReports).toHaveBeenCalledTimes(2);
    });
    expect(api.listExperimentReports).toHaveBeenLastCalledWith(
      "experiment-1",
      "execution-current",
      { includeDeleted: false },
    );
    expect(
      await screen.findByText("No report available"),
    ).toBeTruthy();
  });

  it("defaults to Reports for one report without showing unnecessary selectors", async () => {
    vi.mocked(api.listExperimentReports).mockResolvedValue([currentReport]);

    renderDetail();

    expect(
      await screen.findByRole("heading", { name: "Current readout" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("tab", { name: "Reports" }).getAttribute(
        "data-state",
      ),
    ).toBe("active");
    expect(screen.queryByRole("combobox", { name: "Report type" })).toBeNull();
    expect(
      screen.queryByRole("combobox", { name: "Report version" }),
    ).toBeNull();
  });

  it("defaults to the latest retry version and selects historical versions", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listExperimentReports).mockResolvedValue([
      previousCurrentReport,
      currentReport,
    ]);

    renderDetail();

    expect(
      await screen.findByRole("heading", { name: "Current readout" }),
    ).toBeTruthy();
    await user.click(
      screen.getByRole("combobox", { name: "Report version" }),
    );
    await user.click(
      screen.getByRole("option", { name: /Version 1 · Historical/ }),
    );

    expect(
      await screen.findByRole("heading", { name: "Previous readout" }),
    ).toBeTruthy();
    expect(screen.getByTestId("location").textContent).toContain(
      "reportType=reporter%3App-readout",
    );
    expect(screen.getByTestId("location").textContent).toContain(
      "reportId=report-previous",
    );
    expect(
      screen.getByRole("link", { name: "Direct link" }).getAttribute("href"),
    ).toContain("/reports/report-previous?");
  });

  it("selects one report type at a time and honors direct query selection", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listExperimentReports).mockResolvedValue([
      previousCurrentReport,
      currentReport,
      qualityReport,
    ]);

    renderDetail(
      "/experiments/experiment-1?tab=reports&reportType=reporter%3App-readout&reportId=report-previous",
    );

    expect(
      await screen.findByRole("heading", { name: "Previous readout" }),
    ).toBeTruthy();
    await user.click(screen.getByRole("combobox", { name: "Report type" }));
    await user.click(
      screen.getByRole("option", { name: /Quality Summary/ }),
    );

    expect(
      await screen.findByRole("heading", { name: "Quality summary" }),
    ).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Current readout" })).toBeNull();
    expect(screen.getByTestId("location").textContent).toContain(
      "reportType=template%3Aquality-summary",
    );
    expect(screen.getByTestId("location").textContent).toContain(
      "reportId=report-quality",
    );
  });

  it.each([
    "tab=missing&reportType=missing&reportId=missing",
    "executionId=&tab=&reportType=&reportId=",
  ])("falls back safely from stale or empty selection %s", async (params) => {
    vi.mocked(api.listExperimentReports).mockResolvedValue([
      currentReport,
      qualityReport,
    ]);

    renderDetail(`/experiments/experiment-1?${params}`);

    expect(
      await screen.findByRole("heading", { name: "Current readout" }),
    ).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByTestId("location").textContent).toBe(
        "/experiments/experiment-1",
      );
    });
  });

  it.each([
    "execution=execution-history&report=report-1",
    "execution=wrong&executionId=execution-history&report=wrong&reportId=report-1",
  ])("normalizes legacy selection %s without fetching the wrong report", async (params) => {
    vi.mocked(api.listExperimentReports).mockResolvedValue([historicalReport]);
    renderDetail(`/experiments/experiment-1?${params}`);

    expect(await screen.findByRole("heading", { name: "Historical readout" })).toBeTruthy();
    expect(screen.getByTestId("location").textContent).toBe(
      "/experiments/experiment-1?executionId=execution-history&reportId=report-1",
    );
    expect(api.listExperimentReports).not.toHaveBeenCalledWith("experiment-1", "execution-current");
  });

  it.each(["executionId", "execution"])("falls back from a stale %s while preserving a valid tab", async (key) => {
    renderDetail(
      `/experiments/experiment-1?${key}=execution-missing&tab=runs&report=report-missing`,
    );

    expect(await screen.findByText("Runs in attempt 2")).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByTestId("location").textContent).toBe(
        "/experiments/experiment-1?tab=runs",
      );
    });
  });

  it("defaults to Processing while blocked and keeps retry recovery scoped there", async () => {
    vi.mocked(api.retryExperiment).mockResolvedValue({
      experimentId: "experiment-1",
      experimentExecutionId: "execution-retry",
      attemptNumber: 3,
    });
    const processingExperiment: ExperimentView = {
      ...experiment,
      readiness: "blocked",
      execution: {
        ...currentExecution,
        readiness: "blocked",
        handlerProgress: {
          "pp-atif": { status: "done" },
          "pp-readout": {
            status: "failed",
            error: "A dependency must be retried.",
          },
        },
      },
    };

    renderDetail("/experiments/experiment-1", processingExperiment);

    expect(
      (
        await screen.findByRole("tab", { name: "Processing" })
      ).getAttribute("data-state"),
    ).toBe("active");
    expect(screen.getByText("pp-atif")).toBeTruthy();
    expect(screen.getByText("pp-readout")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry processing" }));
    await waitFor(() => {
      expect(api.retryExperiment).toHaveBeenCalledWith(
        "experiment-1",
        "execution-current",
      );
    });
  });

  it("preserves the selected tab across attempts and clears report history state", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listExperimentReports).mockImplementation(
      async (_experimentId, executionId) =>
        executionId === "execution-current"
          ? [previousCurrentReport, currentReport]
          : [historicalReport],
    );

    renderDetail(
      "/experiments/experiment-1?tab=reports&reportType=reporter%3App-readout&reportId=report-previous",
    );

    expect(
      await screen.findByRole("heading", { name: "Previous readout" }),
    ).toBeTruthy();
    await user.click(
      screen.getByRole("combobox", { name: "Experiment attempt" }),
    );
    await user.click(
      screen.getByRole("option", { name: "Attempt 1 · historical" }),
    );

    expect(
      await screen.findByRole("heading", { name: "Historical readout" }),
    ).toBeTruthy();
    const location = screen.getByTestId("location").textContent ?? "";
    expect(location).toContain("executionId=execution-history");
    expect(location).toContain("tab=reports");
    expect(location).not.toContain("report-previous");
  });

  it("removes selected current members in one revision-guarded request", async () => {
    const nextExperiment: ExperimentView = {
      ...experiment,
      revision: {
        experimentRevisionId: "revision-2",
        revisionNumber: 2,
        memberCount: 10,
      },
      execution: {
        ...currentExecution,
        experimentExecutionId: "execution-3",
        requestCount: 10,
        requests: currentRequests.filter(
          (request) => request.requestId !== "request-02",
        ),
      },
    };
    vi.mocked(api.updateExperimentRequests).mockResolvedValue({
      experiment: nextExperiment,
      attachedRequestIds: [],
      detachedRequestIds: ["request-02"],
    });

    renderDetail("/experiments/experiment-1?tab=runs");

    const rowCheckboxes = await screen.findAllByRole("checkbox", {
      name: "Select row",
    });
    // Membership publication creates a new current execution after the initial page loads.
    vi.mocked(api.getExperimentExecution).mockResolvedValue(nextExperiment.execution);
    fireEvent.click(rowCheckboxes[1]);
    fireEvent.click(screen.getByRole("button", { name: "Remove (1)" }));
    fireEvent.click(screen.getByRole("button", { name: /Remove runs/ }));

    await waitFor(() => {
      expect(api.updateExperimentRequests).toHaveBeenCalledTimes(1);
    });
    expect(api.updateExperimentRequests).toHaveBeenCalledWith(
      "DELETE",
      "experiment-1",
      {
        expectedExperimentRevisionId: "revision-1",
        requestIds: ["request-02"],
      },
    );
    expect(await screen.findByText(/Revision 2 · 10 current members/)).toBeTruthy();
    expect(screen.getByTestId("location").textContent).toContain("tab=runs");
  });
});
