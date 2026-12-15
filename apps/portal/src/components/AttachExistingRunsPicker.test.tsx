// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { composeStories } from "@storybook/react-vite";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { setupServer } from "msw/node";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import type { Run } from "@/types";
import { AttachExistingRunsPicker } from "./AttachExistingRunsPicker";
import * as stories from "./AttachExistingRunsPicker.stories";

// Resolve browser-relative URLs when exercising the real API facade against the story's in-memory HTTP handlers.
vi.mock("@/lib/api-client", () => ({
  apiClient: (path: string, init?: RequestInit) => fetch(new URL(path, "http://localhost"), init),
}));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function fixture() {
  const onAttach = vi.fn(async (_ids: string[]) => {});
  const onCancel = vi.fn();
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <AttachExistingRunsPicker projectId="p" onAttach={onAttach} onCancel={onCancel} />
  </QueryClientProvider>);
  return { onAttach, onCancel };
}

function candidate(id: string): Run {
  return { _id: id, id, workerType: "copilot", scenario: { task: `Task ${id}`, criteria: [] },
    run: { _id: `attempt-${id}`, attemptNumber: 1, status: "queued" }, profileId: "base", profileVersionId: "base@1",
    createdAt: "2026-10-01T00:00:00Z" };
}

it("preserves exact request selection across cursor pages, server search and status filters", async () => {
  // This server fixture only reveals the later search match if the dialog sends the search and resets its cursor.
  const list = vi.spyOn(api, "listRuns").mockImplementation(async opts => {
    const id = opts?.search === "needle" && opts.after === undefined ? "needle" : opts?.after ? "later" : "first";
    return { data: [candidate(id)], limit: 25, cursors: {
      prev: id === "later" ? "before-later" : null, next: id === "first" ? "after-first" : null,
    } };
  });
  const user = userEvent.setup();
  const { onAttach } = fixture();
  const row = (id: string) => screen.findByRole("row", { name: new RegExp(`Task ${id}`) });
  await user.click(within(await row("first")).getByRole("checkbox"));
  await user.click(screen.getByRole("button", { name: "Next page" }));
  await user.click(within(await row("later")).getByRole("checkbox"));
  expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ experimentEligible: true, after: "after-first" }));

  // Returning to page one restores its checkbox. A new search keeps both selections but never the old cursor.
  await user.click(screen.getByRole("button", { name: "Previous page" }));
  expect(within(await row("first")).getByRole("checkbox").getAttribute("aria-checked")).toBe("true");
  await user.click(screen.getByRole("checkbox", { name: "queued" }));
  await user.type(screen.getByPlaceholderText("Search runs…"), "needle");
  await user.click(within(await row("needle")).getByRole("checkbox"));
  expect(list).toHaveBeenLastCalledWith(expect.objectContaining({
    experimentEligible: true, search: "needle", status: ["queued"], after: undefined,
  }));
  expect(onAttach).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Attach 3 runs" }));
  expect(onAttach).toHaveBeenCalledExactlyOnceWith(["first", "later", "needle"]);
});

it("cancels a selection without changing membership", async () => {
  vi.spyOn(api, "listRuns").mockResolvedValue({ data: [candidate("cancel")], limit: 25, cursors: { prev: null, next: null } });
  const { onAttach, onCancel } = fixture();
  const user = userEvent.setup();
  await user.click(within(await screen.findByRole("row", { name: /Task cancel/ })).getByRole("checkbox"));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onCancel).toHaveBeenCalledOnce();
  expect(onAttach).not.toHaveBeenCalled();
});

it("plays the searchable table story using the scoped candidate API query", async () => {
  const server = setupServer(...stories.default.parameters.msw.handlers);
  server.listen({ onUnhandledRequest: "error" });
  try {
    const { SearchAcrossPages } = composeStories(stories);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(<QueryClientProvider client={client}><SearchAcrossPages /></QueryClientProvider>);
    await SearchAcrossPages.play?.({ canvas: within(container), canvasElement: container });
  } finally {
    server.close();
  }
});
