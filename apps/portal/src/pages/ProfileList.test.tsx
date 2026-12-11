// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { ProfileList } from "./ProfileList";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("filters catalog rows by the profile's own creation day and retains catalog-only controls", async () => {
  const user = userEvent.setup();
  const date = "2024-01-03T23:59:59Z";
  const newer = "2026-03-10T00:00:00Z";
  const version = { _id: "p@2", profileId: "p", version: 2, workerType: "worker", model: "model", createdAt: newer };
  vi.spyOn(api, "listAgents").mockResolvedValue([]);
  vi.spyOn(api, "listProfiles").mockResolvedValue([
    { _id: "p", name: "Original", latestVersion: 2, createdAt: date, version },
    { _id: "new", name: "New profile", latestVersion: 1, createdAt: newer, version: { ...version, _id: "new@1", profileId: "new", version: 1 } },
  ]);
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><ProfileList /></MemoryRouter></QueryClientProvider>);
  const table = within(screen.getByRole("table"));
  await table.findByRole("row", { name: /New profile/ });

  // The head revision was created in 2026, but the root itself belongs to the 2024 date range.
  fireEvent.change(screen.getByLabelText("Profile created to (UTC)"), { target: { value: "2024-01-03" } });
  expect(table.queryByRole("row", { name: /New profile/ })).toBeNull();
  expect(table.getByRole("row", { name: /Original/ }).textContent).toContain("v2");
  await user.click(screen.getByRole("button", { name: "Clear Filters" }));
  await table.findByRole("row", { name: /New profile/ });
  expect(screen.getByRole("button", { name: "New Profile" })).toBeTruthy();
  const rail = within(screen.getByRole("complementary", { name: "Filters" }));
  expect(rail.getByRole("button", { name: "Worker" })).toBeTruthy();
});
