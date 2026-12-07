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
  },
}));
vi.mock("@/hooks/use-log-stream", () => ({
  useLogStream: () => ({ logs: [], isDone: true, isConnected: false }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("offers Cancel without resuming a paused attempt", () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["run", "request"], {
    id: "request", _id: "request", workerType: "copilot", createdAt: "2026-01-01",
    run: { _id: "attempt", attemptNumber: 1, status: "paused" },
  } satisfies Run);
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/runs/request/logs"]}>
    <Routes><Route path="/runs/:id/:tab" element={<RunDetail />} /></Routes>
  </MemoryRouter></QueryClientProvider>);
  expect(screen.getByRole("button", { name: "Cancel" })).toBeDefined();
  expect(screen.getByRole("button", { name: "Resume" })).toBeDefined();
});

it("stops polling the completed run and shows Failed when ATIF fails", async () => {
  vi.useFakeTimers();
  const record = (atif: "processing" | "failed"): Run => ({
    id: "request", _id: "request", workerType: "copilot", createdAt: "2026-01-01",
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
      <MemoryRouter initialEntries={["/runs/request/logs"]}>
        <Routes><Route path="/runs/:id/:tab" element={<RunDetail />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(screen.getByText("Enriching…")).toBeDefined();

  // The enrichment failure is terminal without changing the successful run outcome.
  await act(() => vi.advanceTimersByTimeAsync(5_001));
  expect(screen.getByText("Failed")).toBeDefined();
  expect(screen.getByText("Succeeded")).toBeDefined();
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(api.getRun).toHaveBeenCalledTimes(1);
});
