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
    },
  };
});

import { api } from "@/lib/api";
import experimentDetailMeta, {
  AttemptSelectionAndRunsTable,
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
        status: "done",
        outcome: "success",
      },
    ],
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
      memberCount: 1,
    },
    execution: currentExecution,
    readiness: "done",
    blocking: [],
    createdRequestIds: ["request-current"],
    createdAt: "2026-10-16T09:00:00.000Z",
  };

  vi.mocked(api.getExperiment).mockResolvedValue(experiment);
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
          ]
        : [historicalReport],
  );
});

afterEach(cleanup);

describe("ExperimentDetail stories", () => {
  it.each([
    { name: "attempt selection", renderStory: experimentDetailMeta.render, playStory: AttemptSelectionAndRunsTable.play },
    { name: "historical report navigation", renderStory: HistoricalReportNavigation.render, playStory: HistoricalReportNavigation.play },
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
});
