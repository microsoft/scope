// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse, delay } from "msw";
import { expect, waitFor } from "storybook/test";
import { TaxonomyInteractiveReport } from "./TaxonomyInteractiveReport";
import { resetApiClient, setApiTokenProvider } from "@/lib/api-client";
import type { InteractiveReference } from "@/lib/taxonomy-interactive";
import fixture from "@/lib/__fixtures__/taxonomy-interactive.json?raw";

const endpoint = "/api/v1/experiments/story/taxonomy-readout/interactive/json";
const meta = {
  title: "Reports/TaxonomyInteractiveReport",
  component: TaxonomyInteractiveReport,
  tags: ["ai-generated", "needs-work"],
  args: { projectId: "story-project", experimentId: "story", executionId: "story-execution", taxonomyRevisionId: "story-pin",
    reference: { status: "done", schemaVersion: "taxonome/interactive-report/v1", generation: "story-generation",
      memberCount: 1, contentIntegrity: { sizeBytes: 1, sha256: "a".repeat(64) } } },
} satisfies Meta<typeof TaxonomyInteractiveReport>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Complete authoritative engine output; only the network/auth boundary is mocked. */
export const CompleteObservableReport: Story = {
  beforeEach: () => { setApiTokenProvider(() => "storybook-test-token"); return () => resetApiClient(); },
  loaders: [async () => {
    const bytes = new TextEncoder().encode(fixture);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const reference: Extract<InteractiveReference, { status: "done" }> = {
      status: "done", schemaVersion: "taxonome/interactive-report/v1", generation: "story-generation", memberCount: 1,
      contentIntegrity: { sizeBytes: bytes.length, sha256: [...hash].map(byte => byte.toString(16).padStart(2, "0")).join("") },
    };
    return { reference };
  }],
  render: (args, { loaded }) => <TaxonomyInteractiveReport {...args}
    reference={loaded.reference as Extract<InteractiveReference, { status: "done" }>} />,
  parameters: { msw: { handlers: [http.get(endpoint, ({ request }) =>
    request.headers.get("authorization") === "Bearer storybook-test-token"
      ? new HttpResponse(fixture, { headers: { "Content-Type": "application/json" } })
      : HttpResponse.json({ error: "Missing fixture bearer" }, { status: 403 }))] } },
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(canvasElement.querySelector("section > div")?.shadowRoot?.textContent)
      .toContain("Complete interactive fixture"), { timeout: 15_000 });
  },
};

export const Loading: Story = {
  parameters: { msw: { handlers: [http.get(endpoint, async () => { await delay("infinite"); return HttpResponse.json({}); })] } },
  play: async ({ canvas }) => { await expect(await canvas.findByRole("status")).toBeVisible(); },
};

export const AuthenticatedDownloadFailure: Story = {
  parameters: { msw: { handlers: [http.get(endpoint, () => HttpResponse.json({ error: "Access denied" }, { status: 403 }))] } },
  play: async ({ canvas }) => {
    await expect(await canvas.findByRole("alert")).toHaveTextContent("JSON and Markdown downloads remain available");
  },
};
