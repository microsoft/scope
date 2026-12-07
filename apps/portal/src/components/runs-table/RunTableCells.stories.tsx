// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";
import { RunTaxonomyCell } from "./RunTableCells";
import type { TaxonomyHandlerSummary } from "@/types";

const meta = {
  title: "Components/RunTableCells",
  component: RunTaxonomyCell,
  tags: ["ai-generated", "needs-work"],
  args: { item: { requestId: "request-1", runId: "run-1" } },
} satisfies Meta<typeof RunTaxonomyCell>;
export default meta;
type Story = StoryObj<typeof meta>;

const summaries: TaxonomyHandlerSummary[] = [
  { status: "pending", resultAvailable: false },
  { status: "queued", resultAvailable: false },
  { status: "processing", resultAvailable: false },
  { status: "failed", error: "Evaluation failed", resultAvailable: false },
  { status: "done", resultAvailable: true },
  { status: "done", resultAvailable: false },
  { status: "not-evaluable", resultAvailable: false },
];

export const TaxonomyAssessments: Story = {
  render: ({ item }) => (
    <div className="flex flex-wrap gap-2">
      <RunTaxonomyCell item={item} />
      {summaries.map(summary => (
        <RunTaxonomyCell key={`${summary.status}-${summary.resultAvailable}`} item={{ ...item, taxonomyHandler: summary }} />
      ))}
    </div>
  ),
  play: async ({ canvas }) => {
    await expect(canvas.getByLabelText("Taxonomy unavailable")).toHaveTextContent("—");
    for (const label of ["Pending", "Queued", "Processing", "Completed", "Failed", "Not evaluable", "Result unavailable"]) {
      await expect(canvas.getByText(label)).toBeVisible();
    }
  },
};
