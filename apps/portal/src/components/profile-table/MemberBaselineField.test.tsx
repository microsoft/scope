// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
// @vitest-environment happy-dom

import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { composeStories } from "@storybook/react-vite";
import { setupServer } from "msw/node";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import type { ProfilePickerSource } from "@/lib/represented-profile-revisions";
import { MemberBaselineField } from "../ExperimentSelectionFields";
import * as stories from "./BaselineProfilePicker.stories";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it.each(["composition", "requests"] as const)("preserves an opaque %s selector before the Experiment exists", async kind => {
  const old = { profileId: "owner", profileVersionId: "none", version: 2, name: "Recorded", createdAt: "2026-03-01T00:00:00Z" };
  const source: Exclude<ProfilePickerSource, { kind: "experiment" }> = kind === "requests"
    ? { kind, requestIds: ["selected-run"] } : { kind, revisions: [old] };
  const preview = vi.spyOn(api, "listRepresentedProfileRevisions").mockResolvedValue({ data: [old], total: 1 });
  const change = vi.fn();
  function Form() {
    const [value, setValue] = useState<string>();
    return <MemberBaselineField source={source} value={value} onChange={next => { setValue(next); change(next); }} />;
  }
  const user = userEvent.setup();
  render(<QueryClientProvider client={new QueryClient()}><Form /></QueryClientProvider>);
  expect(preview).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Baseline profile version" }));
  await user.click(await screen.findByRole("radio", { name: "Recorded · revision 2" }));
  expect(change).toHaveBeenLastCalledWith("none");
  expect(screen.getByText("Baseline: Recorded · revision 2")).toBeTruthy();
  if (kind === "composition") expect(preview).not.toHaveBeenCalled();
  else expect(preview).toHaveBeenCalledWith(source, expect.objectContaining({ offset: 0 }));

  // A legacy ID of "none" is distinct from clearing the optional baseline.
  await user.click(screen.getByRole("button", { name: "Baseline profile version" }));
  await user.click(screen.getByRole("button", { name: "No baseline" }));
  expect(change).toHaveBeenLastCalledWith(undefined);
});

it("plays the historical-revision story with the real project-scoped API client", async () => {
  const server = setupServer(...stories.default.parameters.msw.handlers);
  server.listen({ onUnhandledRequest: "error" });
  try {
    const { HistoricalRevision } = composeStories(stories);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(<QueryClientProvider client={client}><HistoricalRevision /></QueryClientProvider>);
    await HistoricalRevision.play?.({ canvas: within(container), canvasElement: container });
  } finally {
    server.close();
  }
});
