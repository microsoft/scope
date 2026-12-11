// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
// @vitest-environment happy-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { ExactTaxonomyField } from "./ExactTaxonomyField";
import { taxonomyListFixtures } from "@/pages/TaxonomyList.stories";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("filters by name and ref without selecting; accepts a deliberate historical pin", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "listTaxonomies").mockResolvedValue(taxonomyListFixtures);
  const change = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <ExactTaxonomyField value="ax-taxonomy@r1" onChange={change} />
  </QueryClientProvider>);
  const search = screen.getByRole("combobox", { name: "Exact taxonomy revision" });
  await user.click(search);
  expect(await screen.findAllByRole("option")).toHaveLength(2);
  await user.type(search, "Team");
  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(screen.getByRole("option", { name: /Team taxonomy/ })).toBeTruthy();

  await user.clear(search);
  await user.type(search, "unmatched");
  expect(screen.getByText("No matching taxonomies")).toBeTruthy();
  await user.clear(search);
  expect(screen.getAllByRole("option")).toHaveLength(2);
  await user.type(search, "@r2");
  await user.click(screen.getByRole("option", { name: /team-taxonomy@r2/ }));
  expect(change.mock.calls).toEqual([["team-taxonomy@r2"]]);

  // The retired ref is not a catalog head. Keyboard selection submits its exact identifier.
  await user.click(search);
  await user.type(search, "team-taxonomy@r1");
  expect(change).toHaveBeenCalledTimes(1);
  await user.keyboard("{Enter}");
  expect(change).toHaveBeenLastCalledWith("team-taxonomy@r1");
  expect(screen.queryByRole("listbox")).toBeNull();
});
