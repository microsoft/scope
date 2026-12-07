// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagProvider } from "@/contexts/FeatureFlagContext";
import { api } from "@/lib/api";
import type { FeatureFlag } from "@/types";
import { FeatureRoute } from "./FeatureRoute";

vi.mock("@/lib/api", () => ({ api: { listFeatureFlags: vi.fn() } }));
vi.mock("@/lib/auth/msalInstance", () => ({ isAuthEnabled: false }));

function openDeepLink() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <FeatureFlagProvider>
        <MemoryRouter initialEntries={["/taxonomies/catalog?revision=r2"]}>
          <Routes>
            <Route path="/taxonomies/:id" element={<FeatureRoute featureKey="taxonome" failClosed>Exact revision</FeatureRoute>} />
            <Route path="/statistics" element="Statistics" />
          </Routes>
        </MemoryRouter>
      </FeatureFlagProvider>
    </QueryClientProvider>,
  );
}

afterEach(cleanup);

describe("fail-closed deep link", () => {
  it("waits at the requested route until the first flag response", async () => {
    let resolve!: (flags: FeatureFlag[]) => void;
    vi.mocked(api.listFeatureFlags).mockReturnValueOnce(new Promise(done => { resolve = done; }));
    openDeepLink();
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.queryByText("Exact revision")).toBeNull();
    expect(screen.queryByText("Statistics")).toBeNull();

    resolve([{ key: "taxonome", label: "Taxonome", enabled: true, updatedAt: "" }]);
    expect(await screen.findByText("Exact revision")).toBeTruthy();
  });

  it.each(["missing", "disabled", "error"])("redirects after a resolved %s flag", async state => {
    if (state === "error") vi.mocked(api.listFeatureFlags).mockRejectedValueOnce(new Error("offline"));
    else vi.mocked(api.listFeatureFlags).mockResolvedValueOnce(state === "missing" ? [] : [
      { key: "taxonome", label: "Taxonome", enabled: false, updatedAt: "" },
    ]);
    openDeepLink();
    expect(await screen.findByText("Statistics")).toBeTruthy();
    expect(screen.queryByText("Exact revision")).toBeNull();
  });
});
