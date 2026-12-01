// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { apiClient } from "./api-client";

vi.mock("./api-client", () => ({ apiClient: vi.fn() }));
vi.mock("./project-scope", () => ({ getSelectedProjectId: () => "project-a" }));

describe("run correlation", () => {
  it("preserves legacy submission groups and applies both filters to member reads", async () => {
    vi.mocked(apiClient).mockImplementation(async () => Response.json({ data: [] }));
    await api.listRunGroups({ groupBy: "submissionId", experimentId: "experiment" });
    await api.listRuns({ submissionId: "__empty__", experimentId: "experiment" });

    // Expanding a missing-ID group must not drop the surrounding experiment scope.
    const queries = vi.mocked(apiClient).mock.calls.map(([url]) => Object.fromEntries(new URL(String(url), "http://localhost").searchParams));
    expect(queries).toEqual([
      { groupBy: "submissionId", experimentId: "experiment", projectId: "project-a" },
      { submissionId: "__empty__", experimentId: "experiment", projectId: "project-a" },
    ]);
  });
});
