// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import type { Run, RunState } from "@/types";
import { RunDetail } from "./RunDetail";

vi.mock("@/lib/api", () => ({
  api: {
    getRun: vi.fn(),
    retryObservations: vi.fn(),
    listRunAttempts: vi.fn(),
    getRunReports: async () => [],
    listReportTemplates: async () => [],
    listAgents: async () => [],
    listCriteria: async () => [],
  },
}));
vi.mock("@/hooks/use-log-stream", () => ({
  useLogStream: () => ({ logs: [], isDone: true, isConnected: false }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

function renderRun(client: QueryClient, queryString = "") {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/runs/request/observations${queryString}`]}>
        <Routes><Route path="/runs/:id/:tab" element={<RunDetail />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it("stops polling and shows Failed when ATIF blocks observation evaluation", async () => {
  vi.useFakeTimers();
  const record = (atif: "processing" | "failed"): Run => ({
    id: "request", _id: "request", workerType: "copilot", createdAt: "2026-01-01",
    observations: ["observed"],
    run: {
      _id: "attempt", attemptNumber: 1, status: "done", outcome: "succeeded",
      handlerStatus: { "pp-atif": { status: atif } },
    },
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["run", "request"], record("processing"));
  vi.mocked(api.getRun).mockResolvedValue(record("failed"));

  renderRun(client);
  expect(screen.getByText("Enriching…")).toBeDefined();

  // The next poll delivers the dependency failure. No observations status follows.
  await act(() => vi.advanceTimersByTimeAsync(5_001));
  expect(screen.getByText("Failed")).toBeDefined();
  expect(screen.queryByRole("button", { name: "Retry observations" })).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(api.getRun).toHaveBeenCalledTimes(1);
});

it("shows run and iteration verdicts separately from gate results and retries only the failed claim", async () => {
  const record: Run = {
    id: "request", _id: "request", workerType: "copilot", createdAt: "2026-01-01",
    observations: ["tested", "checked_docs"],
    run: {
      _id: "attempt", attemptNumber: 1, status: "done", outcome: "succeeded",
      handlerStatus: {
        "pp-atif": { status: "done" },
        "pp-observations": { status: "failed", claimId: "failed-claim", error: "Evaluator unavailable" },
      },
      observationResults: [{ criterionId: "tested", passed: false, evaluated: true, feedback: "No tests seen" }],
      turns: [{
        iteration: 1, snapshotUrl: "", judgeFeedback: "", timestamp: "", passed: true,
        criteriaResults: [{ criterionId: "must_build", passed: true, evaluated: true, feedback: "Gate passed" }],
        observationResults: [{ criterionId: "checked_docs", passed: true, evaluated: true, feedback: "Read README" }],
      }],
    },
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["run", "request"], record);
  vi.mocked(api.getRun).mockResolvedValue(record);
  vi.mocked(api.retryObservations).mockResolvedValue({ retried: true });
  renderRun(client);

  // A negative observation is a recorded finding, not a failed gate.
  const tab = within(screen.getByRole("tabpanel", { name: "Observations (2)" }));
  expect(tab.getByText("Whole run")).toBeDefined();
  expect(tab.getByText("Iteration 1")).toBeDefined();
  expect(within(tab.getByText("No tests seen").closest("li")!).getByText("False")).toBeDefined();
  expect(within(tab.getByText("Read README").closest("li")!).getByText("True")).toBeDefined();
  expect(tab.queryByText("must_build")).toBeNull();

  expect(tab.getByText("Evaluator unavailable")).toBeDefined();
  fireEvent.click(tab.getByRole("button", { name: "Retry observations" }));
  await waitFor(() => expect(api.retryObservations).toHaveBeenCalledWith("request", "attempt", "failed-claim"));
});

it.each(["historical", "no claim", "ATIF failed"] as const)("does not offer retry: %s", async (reason) => {
  const failed: RunState = {
    _id: "attempt", attemptNumber: 1, status: "done",
    handlerStatus: {
      "pp-atif": { status: reason === "ATIF failed" ? "failed" : "done" },
      "pp-observations": { status: "failed", error: "Cannot evaluate", claimId: reason === "no claim" ? undefined : "failed-claim" },
    },
  };
  const current: RunState = reason === "historical" ? { ...failed, _id: "new-attempt", attemptNumber: 2 } : failed;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["run", "request"], {
    id: "request", _id: "request", workerType: "copilot", createdAt: "", observations: ["selected"], run: current,
  } satisfies Run);
  client.setQueryData(["run-attempts", "request"], [failed, current]);
  renderRun(client, reason === "historical" ? "?runId=attempt" : "");

  expect(await screen.findByText("Cannot evaluate")).toBeDefined();
  expect(screen.queryByRole("button", { name: "Retry observations" })).toBeNull();
});
