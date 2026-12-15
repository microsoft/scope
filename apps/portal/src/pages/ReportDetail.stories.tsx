// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Meta, StoryObj } from "@storybook/react-vite";
import { HttpResponse, http } from "msw";
import { Navigate, Route, Routes } from "react-router-dom";
import { expect } from "storybook/test";
import { getSelectedProjectId, PROJECT_STORAGE_KEY, setSelectedProjectIdHolder } from "@/lib/project-scope";
import { ReportDetail } from "./ReportDetail";

const meta = {
  title: "Pages/ReportDetail",
  component: ReportDetail,
  tags: ["ai-generated", "needs-work"],
  parameters: {
    layout: "fullscreen",
    msw: {
      handlers: [
        http.get("/api/v1/reports/retained-report", () => HttpResponse.json({
          _id: "retained-report", id: "retained-report", projectId: "source-project",
          experimentId: "experiment", experimentExecutionId: "execution",
          status: "completed", createdAt: "2026-12-08T21:52:47.499Z",
          content: "# Retained Taxonome report\n\nOriginal assessments and evidence.",
          structuredArtifact: {
            schemaId: "taxonome/interactive-report", schemaVersion: "1",
            contentType: "application/json", url: "http://storage/retained.json",
          },
        })),
        http.get("/api/v1/reports/retained-report/insights", () => HttpResponse.json([])),
        http.get("/api/v1/reports/retained-report/logs", () => new HttpResponse(
          "data: {\"type\":\"done\"}\n\n", { headers: { "Content-Type": "text/event-stream" } },
        )),
      ],
    },
  },
  render: () => (
    <Routes>
      <Route path="/" element={<Navigate to="/reports/retained-report" replace />} />
      <Route path="/reports/:id" element={<ReportDetail />} />
    </Routes>
  ),
} satisfies Meta<typeof ReportDetail>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NoSelectedProject: Story = {
  beforeEach: () => {
    const previous = getSelectedProjectId();
    const stored = localStorage.getItem(PROJECT_STORAGE_KEY);
    localStorage.removeItem(PROJECT_STORAGE_KEY);
    setSelectedProjectIdHolder(undefined);
    return () => {
      if (stored === null) localStorage.removeItem(PROJECT_STORAGE_KEY);
      else localStorage.setItem(PROJECT_STORAGE_KEY, stored);
      setSelectedProjectIdHolder(previous);
    };
  },
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole("heading", { name: "Retained Taxonome report" })).toBeVisible();
    await expect(canvas.getByRole("link", { name: "Structured JSON" })).toHaveAttribute(
      "href", "/api/v1/reports/retained-report/structured",
    );
    await expect(canvas.getByRole("link", { name: "Download HTML" })).toHaveAttribute(
      "href", "/api/v1/reports/retained-report/html",
    );
  },
};

export const OtherProjectSelected: Story = {
  ...NoSelectedProject,
  beforeEach: () => {
    const previous = getSelectedProjectId();
    const stored = localStorage.getItem(PROJECT_STORAGE_KEY);
    localStorage.setItem(PROJECT_STORAGE_KEY, "another-project");
    setSelectedProjectIdHolder("another-project");
    return () => {
      if (stored === null) localStorage.removeItem(PROJECT_STORAGE_KEY);
      else localStorage.setItem(PROJECT_STORAGE_KEY, stored);
      setSelectedProjectIdHolder(previous);
    };
  },
};
