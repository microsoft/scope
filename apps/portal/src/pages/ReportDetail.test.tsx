// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { setSelectedProjectIdHolder } from "@/lib/project-scope";
import type { Report } from "@/types";
import { ReportDetail } from "./ReportDetail";

vi.mock("@/hooks/use-log-stream", () => ({
  useLogStream: () => ({ logs: [], isConnected: false, isDone: true, error: null }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setSelectedProjectIdHolder(undefined);
});

it.each([undefined, "another-project"])(
  "opens an exact Experiment report independently of selected project %s",
  async (selectedProject) => {
    // An existing-account deep link can have no project, or an unrelated project selected.
    setSelectedProjectIdHolder(selectedProject);
    const report: Report = {
      _id: "retained-report", id: "retained-report",
      experimentId: "experiment", experimentExecutionId: "execution",
      status: "completed", createdAt: "2026-12-08T21:52:47.499Z",
      content: "# Retained Taxonome report\n\nOriginal assessments and evidence.",
      structuredArtifact: {
        schemaId: "taxonome/interactive-report", schemaVersion: "1",
        contentType: "application/json", url: "http://storage/retained.json",
      },
    };
    vi.spyOn(api, "getReport").mockResolvedValue(report);
    vi.spyOn(api, "getReportInsights").mockResolvedValue([]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/reports/retained-report"]}>
          <Routes><Route path="/reports/:id" element={<ReportDetail />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // Rendering must not consult global scope to build this immutable report's download.
    expect(await screen.findByRole("heading", { name: "Retained Taxonome report" })).toBeDefined();
    expect(screen.getByText("Original assessments and evidence.")).toBeDefined();
    expect(screen.getByRole("link", { name: "Structured JSON" }).getAttribute("href"))
      .toBe("/api/v1/reports/retained-report/structured");
    expect(screen.getByRole("link", { name: "Download HTML" }).getAttribute("href"))
      .toBe("/api/v1/reports/retained-report/html");
    client.clear();
  },
);
