// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Meta, StoryObj } from "@storybook/react-vite";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect } from "storybook/test";
import { useCriteriaWizard } from "@/hooks/useCriteriaWizard";
import { CriteriaWizardStep2 } from "./CriteriaWizardStep2";

function BuildCriterionReview() {
  const wizard = useCriteriaWizard({ initialGates: ["build"], onSuccess: () => {} });
  return <CriteriaWizardStep2 wizard={{ ...wizard, id: "builds_cleanly", behavior: "Build succeeds" }} />;
}

const meta = {
  title: "Criteria/Creation wizard/Review",
  component: BuildCriterionReview,
  tags: ["ai-generated", "needs-work"],
  decorators: [(Story) => {
    // The test-only catalog offers neither a parent nor a child for a build criterion.
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(["criteria"], [{ id: "tests_pass", prompt: "Tests pass.", gates: ["test"] }]);
    return <QueryClientProvider client={client}><Story /></QueryClientProvider>;
  }],
} satisfies Meta<typeof BuildCriterionReview>;
export default meta;

export const NoCompatibleCandidates: StoryObj<typeof meta> = {
  play: async ({ canvas }) => {
    await expect(canvas.getByText("No gate-compatible criteria available as parents.")).toBeVisible();
    await expect(canvas.getByText("No gate-compatible criteria available as children.")).toBeVisible();
  },
};
