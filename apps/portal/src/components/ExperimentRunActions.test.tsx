// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { api } from "@/lib/api";
import { parseExperiment } from "@/lib/experiments";
import { ExperimentRunActions } from "./ExperimentRunActions";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function fixture(memberCount: number) {
  const experiment = parseExperiment({ experimentId: "e", projectId: "p", metadata: { name: "Experiment" },
    revision: { experimentRevisionId: "revision-1", revisionNumber: 1, memberCount },
    execution: { experimentExecutionId: "exec", attemptNumber: 1, requestCount: memberCount, requests: [], createdAt: "now" }, createdAt: "now" });
  const onSuccess = vi.fn();
  render(<MemoryRouter><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ExperimentRunActions experiment={experiment} taxonomeEnabled onSuccess={onSuccess} />
  </QueryClientProvider></MemoryRouter>);
  return { experiment, onSuccess };
}

it("adds an existing exact request to an empty Experiment without a coding submission or baseline picker", async () => {
  const user = userEvent.setup();
  const { experiment, onSuccess } = fixture(0);
  vi.spyOn(api, "listRuns").mockResolvedValue({ limit: 50, cursors: { next: null, prev: null }, data: [{
    _id: "existing", id: "existing", workerType: "copilot", createdAt: "now", updatedAt: "now",
    profileId: "base", profileVersionId: "base@1", run: { _id: "original-attempt", attemptNumber: 1, status: "queued" },
  }] });
  const attach = vi.spyOn(api, "updateExperimentRequests").mockResolvedValue({ experiment, attachedRequestIds: ["existing"], detachedRequestIds: [] });
  const submit = vi.spyOn(api, "submitRun");
  expect(screen.queryByRole("button", { name: "Select baseline" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Attach existing runs" }));
  const row = await screen.findByRole("row", { name: /existing/ });
  await user.click(within(row).getByRole("checkbox", { name: "Select row" }));
  await user.click(screen.getByRole("button", { name: "Attach 1 run" }));
  await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(experiment));
  expect(attach).toHaveBeenCalledWith("POST", "e", { expectedExperimentRevisionId: "revision-1", requestIds: ["existing"] });
  expect(submit).not.toHaveBeenCalled();
});

it("filters past the first page, distinguishes historical revisions, and saves the original opaque ID", async () => {
  const user = userEvent.setup();
  const { experiment, onSuccess } = fixture(20);
  const old = { profileId: "P", profileVersionId: "opaque", name: "Recorded A", version: 1, createdAt: "2025-01-03T23:59:59Z" };
  const head = { ...old, profileVersionId: "P@2", version: 2, createdAt: "2026-03-10T00:00:00Z" };
  const first = Array.from({ length: 10 }, (_, i) => ({ ...old, name: `First ${i}`, profileVersionId: `v${i}` }));
  const candidates = vi.spyOn(api, "listRepresentedProfileRevisions").mockImplementation(async (_source, query) => {
    if (query.search === "Recorded" || query.offset === 10) return query.createdTo === "2025-01-03"
      ? { data: [old], total: 1 } : { data: [old, head], total: query.search ? 2 : 12 };
    return { data: first, total: 12 };
  });
  const save = vi.spyOn(api, "setExperimentSelection").mockResolvedValue(experiment);
  await user.click(screen.getByRole("button", { name: "Select baseline" }));
  await screen.findByRole("radio", { name: "First 0 · revision 1" });
  expect(screen.queryByRole("radio", { name: /Recorded/ })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Next page" }));
  await screen.findByRole("radio", { name: "Recorded A · revision 2" });
  await user.type(screen.getByRole("searchbox", { name: "Search profiles" }), "Recorded");
  await waitFor(() => expect(candidates).toHaveBeenLastCalledWith(
    { kind: "experiment", projectId: "p", id: "e", revision: "revision-1" }, expect.objectContaining({ search: "Recorded", offset: 0 })));
  fireEvent.change(screen.getByLabelText("Revision created to (UTC)"), { target: { value: "2025-01-03" } });
  await waitFor(() => expect(screen.queryByRole("radio", { name: "Recorded A · revision 2" })).toBeNull());

  // Filtering and browsing are read-only; only the explicit Save sends the captured revision guard.
  await user.click(screen.getByRole("radio", { name: "Recorded A · revision 1" }));
  expect(screen.getByText("Selected baseline: Recorded A · revision 1")).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Save selection" }));
  await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(experiment));
  expect(save).toHaveBeenCalledWith("e", "revision-1", { baseline: "opaque" });
});
