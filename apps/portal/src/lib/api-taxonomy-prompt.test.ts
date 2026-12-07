// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, expect, it, vi } from "vitest";
import { api } from "./api";
import { apiClient } from "./api-client";
import { setSelectedProjectIdHolder } from "./project-scope";

vi.mock("./api-client", () => ({ apiClient: vi.fn() }));
afterEach(() => setSelectedProjectIdHolder(undefined));

it("posts only the prompted edit and exact viewed pins in one scoped request", async () => {
  setSelectedProjectIdHolder("project-a");
  vi.mocked(apiClient).mockResolvedValue(Response.json({ ref: "catalog@r3" }));
  const edit = { prompt: "Updated", expectedTaxonomyRevisionId: "tax-r2", expectedElementRevisionId: "element-r7" };
  await expect(api.editTaxonomyElementPrompt("tax/a", "element/b", edit)).resolves.toMatchObject({ ref: "catalog@r3" });

  expect(apiClient).toHaveBeenCalledOnce();
  expect(apiClient).toHaveBeenCalledWith(
    "/api/v1/taxonomies/tax%2Fa/elements/element%2Fb/prompt?projectId=project-a",
    expect.objectContaining({ method: "POST", body: JSON.stringify(edit) }),
  );
});
