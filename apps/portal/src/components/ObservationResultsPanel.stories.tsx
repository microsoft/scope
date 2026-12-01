// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent } from "storybook/test";
import { ObservationResultsPanel } from "./ObservationResultsPanel";

const meta = {
  title: "Runs/Observations",
  component: ObservationResultsPanel,
  tags: ["ai-generated", "needs-work"],
  args: {
    selected: ["reviewed_tests", "updated_docs"],
    attempt: {
      _id: "attempt", attemptNumber: 1, status: "done", outcome: "succeeded",
      handlerStatus: { "pp-observations": { status: "done" } },
      observationResults: [{
        criterionId: "reviewed_tests", evaluated: true, passed: false,
        feedback: "No test review was recorded in the trajectory.",
      }],
      turns: [{
        iteration: 2, timestamp: "2026-01-01", judgeFeedback: "", snapshotUrl: "", passed: true,
        observationResults: [{
          criterionId: "updated_docs", evaluated: true, passed: true,
          feedback: "This iteration updated the README.",
        }],
      }],
    },
  },
} satisfies Meta<typeof ObservationResultsPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const RecordedEvidence: Story = {
  play: async ({ canvas }) => {
    await expect(canvas.getByText("Whole run")).toBeVisible();
    await expect(canvas.getByText("False")).toBeVisible();
    await expect(canvas.getByText("Iteration 2")).toBeVisible();
    await expect(canvas.getByText("True")).toBeVisible();
  },
};

export const RetryFailedEvaluation: Story = {
  args: {
    attempt: {
      _id: "attempt", attemptNumber: 1, status: "done", outcome: "succeeded",
      handlerStatus: {
        "pp-atif": { status: "done" },
        "pp-observations": { status: "failed", error: "Evidence could not be loaded.", claimId: "failed-evaluation" },
      },
    },
    onRetry: fn(),
  },
  play: async ({ canvas, args }) => {
    await userEvent.click(canvas.getByRole("button", { name: "Retry observations" }));
    await expect(args.onRetry).toHaveBeenCalledWith("failed-evaluation");
  },
};
