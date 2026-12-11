// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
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
  }] });
  const attach = vi.spyOn(api, "updateExperimentRequests").mockResolvedValue({ experiment, attachedRequestIds: ["existing"], detachedRequestIds: [] });
  const submit = vi.spyOn(api, "submitRun");
  expect(screen.queryByRole("button", { name: "Select baseline" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Attach existing runs" }));
  await user.click(await screen.findByRole("checkbox", { name: /existing/ }));
  await user.click(screen.getByRole("button", { name: "Attach 1 run" }));
  await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(experiment));
  expect(attach).toHaveBeenCalledWith("POST", "e", { expectedExperimentRevisionId: "revision-1", requestIds: ["existing"] });
  expect(submit).not.toHaveBeenCalled();
});

it("offers the exact queued member version without waiting for assessment", async () => {
  const user = userEvent.setup();
  const { experiment, onSuccess } = fixture(1);
  vi.spyOn(api, "getExperimentExecution").mockResolvedValue({ ...experiment.execution,
    requests: [{ requestId: "q", runId: "r", status: "queued", profileId: "P", profileVersionId: "P@2" }] });
  const save = vi.spyOn(api, "setExperimentSelection").mockResolvedValue(experiment);
  await user.click(screen.getByRole("button", { name: "Select baseline" }));
  await user.click(await screen.findByLabelText("Baseline profile version"));
  await user.click(await screen.findByRole("option", { name: "P@2" }));
  await user.click(screen.getByRole("button", { name: "Save selection" }));
  await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(experiment));
  expect(save).toHaveBeenCalledWith("e", "revision-1", { baseline: { profileId: "P", profileVersionId: "P@2" } });
});
