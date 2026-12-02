// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// @vitest-environment happy-dom
import { cleanup, render, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, it, vi } from "vitest";
import type { Report } from "@/types";
import type {
  ExperimentExecutionView,
  ExperimentView,
} from "@/lib/experiments";

vi.mock("@/lib/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...original,
    api: {
      ...original.api,
      getReport: vi.fn(),
      getExperiment: vi.fn(),
      listExperimentExecutions: vi.fn(),
      getExperimentExecution: vi.fn(),
      listExperimentReports: vi.fn(),
      experimentReportStructuredUrl: vi.fn(() => "/structured.json"),
      retryExperiment: vi.fn(),
      retryExperimentReport: vi.fn(),
      listReportTemplates: vi.fn(),
      listReportTemplateVersions: vi.fn(),
      updateExperimentReportTemplates: vi.fn(),
      restoreExperiment: vi.fn(),
      getRun: vi.fn(),
      listRunAttempts: vi.fn(),
      getProfile: vi.fn(),
    },
  };
});

import { api } from "@/lib/api";
import experimentDetailMeta, {
  ActiveAfterRestore,
  AttemptSelectionAndRunsTable,
  DeletedLifecycleAndRestore,
  ReportTemplateConfiguration,
  HistoricalReportNavigation,
} from "./ExperimentDetail.stories";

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

beforeAll(() => {
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    value: ResizeObserverMock,
  });

  Object.defineProperty(globalThis, "IntersectionObserver", {
    configurable: true,
    value: IntersectionObserverMock,
  });

  const currentExecution: ExperimentExecutionView = {
    experimentExecutionId: "execution-current",
    attemptNumber: 2,
    readiness: "done",
    requestCount: 1,
    requests: [
      {
        requestId: "request-current",
        runId: "run-current",
        task: "Implement the current benchmark task",
        status: "processing",
      },
      {
        requestId: "request-queued",
        runId: "run-queued",
        task: "Implement the queued benchmark task",
        status: "queued",
      },
      {
        requestId: "request-deleted",
        runId: "run-deleted",
        task: "Deleted exact member",
        status: "deleted",
      },
      {
        requestId: "request-missing",
        runId: "run-missing",
        task: "Missing exact member",
        status: "missing",
      },
    ],
    handlerProgress: { "pp-readout": { status: "done" } },
    reportTemplates: {
      "quality-summary": {
        status: "done",
      },
      "risk-summary": {
        status: "waiting",
        matchingRunCount: 1,
      },
    },
    blocking: [],
    createdAt: "2026-10-16T10:00:00.000Z",
  };
  const historicalExecution: ExperimentExecutionView = {
    experimentExecutionId: "execution-history",
    attemptNumber: 1,
    readiness: "failed",
    requestCount: 4,
    requests: [
      {
        requestId: "request-history",
        runId: "run-history",
        task: "Inspect the historical benchmark task",
        status: "done",
        outcome: "failure",
      },
    ],
    handlerProgress: {},
    blocking: [],
    createdAt: "2026-10-15T10:00:00.000Z",
  };
  const experiment: ExperimentView = {
    experimentId: "experiment-demo",
    projectId: "demo-project",
    metadata: { name: "Profile comparison" },
    revision: {
      experimentRevisionId: "revision-demo",
      revisionNumber: 1,
      memberCount: 4,
      reportTemplateIds: ["quality-summary"],
    },
    execution: currentExecution,
    readiness: "done",
    blocking: [],
    createdRequestIds: ["request-current"],
    createdAt: "2026-10-16T09:00:00.000Z",
  };

  vi.mocked(api.getExperiment).mockResolvedValue(experiment);
  vi.mocked(api.getRun).mockResolvedValue({
    _id: "request-current",
    id: "request-current",
    scenario: {
      task: "Implement the current benchmark task",
      criteria: [],
    },
    workerType: "coder-acp-copilot",
    createdAt: "2026-10-16T09:00:00.000Z",
    run: {
      _id: "run-current",
      attemptNumber: 2,
      status: "processing",
    },
  });
  vi.mocked(api.listRunAttempts).mockResolvedValue([]);
  const historicalReport: Report = {
    _id: "report-history", id: "report-history", experimentId: "experiment-demo",
    experimentExecutionId: "execution-history", status: "completed",
    content: "# Historical readout", createdAt: "2026-10-15T10:00:00.000Z",
  };
  vi.mocked(api.getReport).mockResolvedValue(historicalReport);
  vi.mocked(api.listExperimentExecutions).mockResolvedValue({
    items: [currentExecution, historicalExecution],
  });
  vi.mocked(api.getExperimentExecution).mockImplementation(
    async (_id, executionId) => executionId === currentExecution.experimentExecutionId ? currentExecution : historicalExecution,
  );
  vi.mocked(api.listExperimentReports).mockImplementation(
    async (_experimentId, executionId) =>
      executionId === "execution-current"
        ? [
            {
              _id: "report-current",
              id: "report-current",
              experimentId: "experiment-demo",
              experimentExecutionId: "execution-current",
              status: "completed",
              content: "# Current readout\n\nThe latest exact-vector analysis.",
              reporter: {
                id: "pp-readout",
                name: "Experiment Readout",
                gitHash: "abc",
                model: "gpt-5.4",
                agentId: "copilot-sdk",
                agentVersion: "1.0.0",
              },
              createdAt: "2026-10-16T10:30:00.000Z",
            },
            {
              _id: "report-quality",
              id: "report-quality",
              experimentId: "experiment-demo",
              experimentExecutionId: "execution-current",
              templateId: "quality-summary",
              status: "completed",
              content: "# Quality summary\n\nAn additional attached report.",
              reporter: {
                id: "quality-summary",
                name: "Quality Summary",
                gitHash: "def",
                model: "gpt-5.4",
                agentId: "copilot-sdk",
                agentVersion: "1.0.0",
              },
              createdAt: "2026-10-16T10:20:00.000Z",
            },
          ]
        : [historicalReport],
  );
  vi.mocked(api.listReportTemplates).mockResolvedValue([
    {
      _id: "quality-summary",
      id: "quality-summary",
      projectId: "demo-project",
      subject: "experiment",
      name: "Quality summary",
      userPrompt: "Summarize quality.",
      enabled: true,
      currentVersionId: "quality-summary:v2",
      currentVersion: 2,
      contentFingerprint: "quality-v2",
      createdAt: "2026-10-16T08:00:00.000Z",
    },
    {
      _id: "risk-summary",
      id: "risk-summary",
      projectId: "demo-project",
      subject: "experiment",
      name: "Risk summary",
      userPrompt: "Summarize risks.",
      trigger: {
        type: "run-report-templates",
        reportTemplateIds: ["security"],
      },
      enabled: true,
      currentVersionId: "risk-summary:v1",
      currentVersion: 1,
      contentFingerprint: "risk-v1",
      createdAt: "2026-10-16T08:00:00.000Z",
    },
  ]);
});

afterEach(cleanup);

describe("ExperimentDetail stories", () => {
  it.each([
    { name: "attempt selection", renderStory: experimentDetailMeta.render, playStory: AttemptSelectionAndRunsTable.play },
    { name: "historical report navigation", renderStory: HistoricalReportNavigation.render, playStory: HistoricalReportNavigation.play },
    { name: "report template configuration", renderStory: experimentDetailMeta.render, playStory: ReportTemplateConfiguration.play },
    { name: "active after restore", renderStory: experimentDetailMeta.render, playStory: ActiveAfterRestore.play },
  ])("exercises $name", async ({ renderStory: StoryRender, playStory }) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter><StoryRender /></MemoryRouter>
      </QueryClientProvider>,
    );
    const play = playStory as unknown as (context: {
      canvas: ReturnType<typeof within>;
      canvasElement: HTMLElement;
    }) => Promise<void>;
    await play({
      canvas: within(container),
      canvasElement: container,
    });
  });

  it("runs the deleted lifecycle restore interaction", async () => {
    vi.mocked(api.getExperiment).mockResolvedValue({
      experimentId: "experiment-demo",
      projectId: "demo-project",
      metadata: { name: "Profile comparison" },
      revision: {
        experimentRevisionId: "revision-demo",
        revisionNumber: 1,
        memberCount: 1,
      },
      execution: {
        experimentExecutionId: "execution-current",
        attemptNumber: 2,
        requestCount: 1,
        requests: [],
        handlerProgress: {},
        blocking: [],
        createdAt: "2026-10-16T10:00:00.000Z",
      },
      readiness: "done",
      blocking: [],
      createdRequestIds: ["request-current"],
      createdAt: "2026-10-16T09:00:00.000Z",
      deletedAt: "2026-10-16T12:00:00.000Z",
      lifecycle: {
        operationId: "operation-delete",
        phase: "deleted",
        stateVersion: 3,
        progress: {
          expectedRequests: 1,
          completedRequests: 1,
          expectedReports: 3,
          completedReports: 3,
        },
        blocking: [],
      },
    });
    vi.mocked(api.restoreExperiment).mockResolvedValue({
      operationId: "operation-restore",
      phase: "restoring",
      stateVersion: 4,
      progress: {
        expectedRequests: 1,
        completedRequests: 1,
        expectedReports: 3,
        completedReports: 3,
      },
      blocking: [],
    });
    const StoryRender = experimentDetailMeta.render;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={queryClient}><MemoryRouter><StoryRender /></MemoryRouter></QueryClientProvider>,
    );
    const play = DeletedLifecycleAndRestore.play as unknown as
      | ((context: {
          canvas: ReturnType<typeof within>;
          canvasElement: HTMLElement;
        }) => Promise<void>)
      | undefined;
    await play?.({
      canvas: within(container),
      canvasElement: container,
    });
  });
});
