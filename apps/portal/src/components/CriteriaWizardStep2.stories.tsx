// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Meta, StoryObj } from "@storybook/react-vite";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect } from "storybook/test";
import { useCriteriaWizard } from "@/hooks/useCriteriaWizard";
import { CriteriaWizardStep2 } from "./CriteriaWizardStep2";

function ObservationReview() {
  const wizard = useCriteriaWizard({ initialKind: "observation", onSuccess: () => {} });
  return <CriteriaWizardStep2 wizard={{ ...wizard, id: "verified_assumptions", behavior: "Verified assumptions" }} />;
}

const meta = {
  title: "Criteria/Creation wizard/Review",
  component: ObservationReview,
  tags: ["ai-generated", "needs-work"],
  decorators: [(Story) => {
    // A project containing only a legacy unrestricted gate has no observation edges.
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(["criteria"], [{ id: "has_tests", prompt: "Tests exist." }]);
    return <QueryClientProvider client={client}><Story /></QueryClientProvider>;
  }],
} satisfies Meta<typeof ObservationReview>;
export default meta;

export const NoObservationCandidates: StoryObj<typeof meta> = {
  play: async ({ canvas }) => {
    await expect(canvas.getByText("No observation criteria available as parents.")).toBeVisible();
    await expect(canvas.getByText("No observation criteria available as children.")).toBeVisible();
  },
};
