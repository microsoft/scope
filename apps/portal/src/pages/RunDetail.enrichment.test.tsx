// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import type { Run } from "@/types";
import { RunDetail } from "./RunDetail";

vi.mock("@/lib/api", () => ({
  api: {
    getRun: vi.fn(),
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
  vi.useRealTimers();
});

it("stops polling the run and shows Failed when ATIF fails before taxonomy is dispatched", async () => {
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

  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/runs/request/taxonomy"]}>
        <Routes><Route path="/runs/:id/:tab" element={<RunDetail />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(screen.getByText("Enriching…")).toBeDefined();

  // The next poll delivers the dependency failure. No taxonomy status follows.
  await act(() => vi.advanceTimersByTimeAsync(5_001));
  expect(screen.getByText("Failed")).toBeDefined();
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(api.getRun).toHaveBeenCalledTimes(1);
});
