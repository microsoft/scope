// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { RunAttemptCell, RunOutcomeCell, RunStatusCell, RunTaxonomyCell, type RunTableItem } from "./RunTableCells";
import { RunsTable } from "./RunsTable";

const rows: RunTableItem[] = [
  { requestId: "completed", runId: "run-1", attemptNumber: 2, status: "done", outcome: "succeeded", taxonomyHandler: { status: "processing", resultAvailable: false } },
  { requestId: "unassessed", runId: "run-2", attemptNumber: 1, status: "queued" },
  { requestId: "archived", runId: "run-3", attemptNumber: 1, status: "deleted", taxonomyHandler: { status: "done", resultAvailable: true } },
];

const meta = {
  title: "Components/RunsTable",
  component: RunsTable<RunTableItem>,
  tags: ["ai-generated", "needs-work"],
  args: {
    items: rows,
    getRowId: item => item.runId,
    columns: [
      { id: "request", header: "Request", cell: item => item.requestId },
      { id: "attempt", header: "Attempt", cell: item => <RunAttemptCell item={item} /> },
      { id: "status", header: "Status", cell: item => <RunStatusCell item={item} /> },
      { id: "outcome", header: "Outcome", cell: item => <RunOutcomeCell item={item} /> },
      { id: "taxonomy", header: "Taxonomy", cell: item => <RunTaxonomyCell item={item} /> },
    ],
    onRowClick: fn(),
  },
} satisfies Meta<typeof RunsTable<RunTableItem>>;
export default meta;
type Story = StoryObj<typeof meta>;

export const ExactAttemptRows: Story = {
  play: async ({ canvas }) => {
    // Taxonomy can still be processing after the coding attempt succeeded.
    const table = canvas.queryByRole("table");
    const findRow = (name: RegExp) => table
      ? within(table).getByRole("row", { name })
      : canvas.getByRole("button", { name });
    const row = findRow(/^completed\b/);
    await expect(within(row).getByText("Succeeded")).toBeVisible();
    await expect(within(row).getByText("Processing")).toHaveClass("animate-shimmer");
    const unset = findRow(/^unassessed\b/);
    await expect(within(unset).getByLabelText("Taxonomy unavailable")).toHaveTextContent("—");
    await userEvent.click(row);
    await expect(meta.args.onRowClick).toHaveBeenCalledWith(rows[0]);
  },
};
