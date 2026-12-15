// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse } from "msw";
import { expect, screen, userEvent } from "storybook/test";
import { AssessmentHistory } from "./AssessmentHistory";

const entries = [
  { assessmentId: "new", taxonomyRef: "tool-usage@r2", assessedAt: "2026-02-02T17:00:00Z", outcome: "failed", resultAvailable: false },
  { assessmentId: "old", taxonomyRef: "tool-usage@r1", assessedAt: "2026-02-01T17:00:00Z", outcome: "not-evaluable", reason: "no-atif", resultAvailable: false },
];
const path = "/api/v1/requests/example/runs/attempt/taxonomy-assessments";
const meta = {
  component: AssessmentHistory,
  title: "Components/AssessmentHistory",
  tags: ["ai-generated", "needs-work"],
  args: { requestId: "example", runId: "attempt", projectId: "demo", summary: { status: "failed", resultAvailable: false }, onSelect: () => {} },
  parameters: { msw: { handlers: [
    http.get(path, () => HttpResponse.json({ data: entries })),
    http.get(`${path}/:id`, ({ params }) => HttpResponse.json({ assessment: entries.find(entry => entry.assessmentId === params.id) })),
  ] } },
  render: function Example(args) {
    const [selected, setSelected] = useState<string>();
    return <AssessmentHistory {...args} selected={selected} onSelect={setSelected} />;
  },
} satisfies Meta<typeof AssessmentHistory>;
export default meta;
type Story = StoryObj<typeof meta>;

export const InspectEarlierAssessment: Story = {
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Assessment history" }));
    await userEvent.click(await screen.findByRole("button", { name: /tool-usage@r1/ }));
    await expect(await canvas.findByText("no-atif")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "View latest assessment" }));
    await expect(canvas.queryByText("no-atif")).not.toBeInTheDocument();
  },
};
