// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { RunsList } from "./RunsList";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function RoutedList() {
  const { search } = useLocation();
  return <><RunsList /><output aria-label="URL query">{search}</output></>;
}

it("keeps ordinary Runs filters in the URL and limits the profile requirement to Experiment actions", async () => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  // An inline, queued run remains visible and pausable, even though it cannot join an Experiment.
  const list = vi.spyOn(api, "listRuns").mockResolvedValue({ limit: 25, cursors: { next: null, prev: null }, data: [{
    _id: "inline", id: "inline", workerType: "copilot", scenario: { task: "Compare", criteria: [] },
    run: { _id: "attempt", attemptNumber: 1, status: "queued" }, createdAt: "2026-10-01T00:00:00Z",
  }] });
  vi.spyOn(api, "listAgents").mockResolvedValue([]);
  vi.spyOn(api, "listProfiles").mockResolvedValue([]);
  vi.spyOn(api, "listModels").mockResolvedValue([]);
  vi.spyOn(api, "listRunFacets").mockResolvedValue({ total: 1, facets: {
    workerType: [], status: [{ value: "queued", count: 1 }], outcome: [], profileId: [], model: [],
    routingEngine: [], routingTier: [], os: [], priority: [], agentVersion: [],
  } });
  // The host's system-version query only needs the capability flag.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["system-version"], { strictAgentCapabilities: false });
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/runs?search=Compare"]}>
    <RoutedList />
  </MemoryRouter></QueryClientProvider>);

  const user = userEvent.setup();
  await user.click(await screen.findByRole("checkbox", { name: /^queued \(1\)$/ }));
  await waitFor(() => expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ search: "Compare", status: ["queued"] })));
  expect(screen.getByLabelText("URL query").textContent).toContain("status=queued");
  expect(list.mock.lastCall?.[0]?.experimentEligible).toBeUndefined();

  const row = await screen.findByRole("row", { name: /Compare/ });
  await user.click(within(row).getByRole("checkbox", { name: "Select row" }));
  expect(screen.getByText("1 selected run lacks a recorded profile or exact profile revision.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Create experiment" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Move to experiment" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("button", { name: "Pause (1)" }).hasAttribute("disabled")).toBe(false);
});
