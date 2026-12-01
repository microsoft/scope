// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import type { CriteriaDocument } from "@/types";

const updateCriterion = vi.fn(async () => ({}) as CriteriaDocument);
const getCriterion = vi.fn(async (): Promise<CriteriaDocument & { dependents: string[] }> => ({
  id: "tests_pass",
  createdAt: "2026-01-01",
  prompt: "Tests pass",
  dependsOn: ["has_90p_test_coverage"],
  gates: ["test"],
  dependents: [],
}));
const listCriteria = vi.fn(async () => [] as CriteriaDocument[]);
const generateCriteriaPrompt = vi.fn();

vi.mock("@/lib/api", () => ({
  api: {
    getCriterion: (...args: unknown[]) => getCriterion(...(args as [])),
    listCriteria: (...args: unknown[]) => listCriteria(...(args as [])),
    updateCriterion: (...args: unknown[]) => updateCriterion(...(args as [])),
    deleteCriterion: vi.fn(),
    generateCriteriaPrompt: (...args: unknown[]) => generateCriteriaPrompt(...args),
  },
}));

import { CriterionDetail } from "./CriterionDetail";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderDetail() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/criteria/tests_pass"]}>
        <Routes>
          <Route path="/criteria/:id" element={<CriterionDetail />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("CriterionDetail dependency removal", () => {
  // Regression: handleSave collapsed an empty dependsOn array to `undefined`,
  // and the backend treats `undefined` as "no change" — so removing the last
  // dependency silently did nothing and the dependency reappeared after save.
  it("sends an empty dependsOn array when the last dependency is removed", async () => {
    renderDetail();

    fireEvent.click(await screen.findByRole("button", { name: /edit/i }));

    // The dependency chip is rendered by CriteriaPicker with an X remove icon.
    const chip = await screen.findByText("has_90p_test_coverage");
    const removeIcon = chip.querySelector("svg");
    expect(removeIcon).toBeTruthy();
    fireEvent.click(removeIcon!);

    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => expect(updateCriterion).toHaveBeenCalled());
    const [, body] = updateCriterion.mock.calls[0] as unknown as [string, { dependsOn?: string[] }];
    expect(body.dependsOn).toEqual([]);
  });

  it("keeps remaining dependencies when only one of several is removed", async () => {
    getCriterion.mockResolvedValueOnce({
      id: "tests_pass",
      createdAt: "2026-01-01",
      prompt: "Tests pass",
      dependsOn: ["dep_a", "dep_b"],
      gates: ["test"],
      dependents: [],
    });

    renderDetail();

    fireEvent.click(await screen.findByRole("button", { name: /edit/i }));

    const chipA = await screen.findByText("dep_a");
    fireEvent.click(chipA.querySelector("svg")!);

    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => expect(updateCriterion).toHaveBeenCalled());
    const [, body] = updateCriterion.mock.calls[0] as unknown as [string, { dependsOn?: string[] }];
    expect(body.dependsOn).toEqual(["dep_b"]);
  });
});

describe("CriterionDetail observation edits", () => {
  it("only attaches other observations when the editor receives mixed suggestions", async () => {
    const observation = {
      id: "tests_pass", prompt: "Are tests present?", kind: "observation", subject: "run", createdAt: "",
    } as const;
    getCriterion.mockResolvedValueOnce({ ...observation, dependents: [] });
    listCriteria.mockResolvedValueOnce([
      observation, { id: "existing_gate", prompt: "Gate", createdAt: "" },
      { id: "parent_obs", kind: "observation", prompt: "Parent", createdAt: "" },
    ]);
    generateCriteriaPrompt.mockResolvedValueOnce({
      prompt: "New prompt", suggestedId: "", suggestedParents: ["existing_gate", "parent_obs"],
      suggestedChildren: ["existing_gate"],
    });

    renderDetail();
    fireEvent.click(await screen.findByRole("button", { name: /edit/i }));
    fireEvent.click(screen.getByRole("button", { name: "AI Suggest" }));
    fireEvent.change(screen.getByPlaceholderText(/Describe the behavior/), { target: { value: "Refine it" } });
    fireEvent.click(screen.getByRole("button", { name: "Generate" }));
    await screen.findByText("New prompt");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    // Unknown or gate-kind suggestions must never cause a child update.
    await waitFor(() => expect(updateCriterion.mock.calls).toEqual([
      ["tests_pass", expect.objectContaining({ dependsOn: ["parent_obs"], kind: "observation", subject: "run" })],
    ]));
    expect(generateCriteriaPrompt).toHaveBeenCalledWith("Refine it", "tests_pass", undefined, "observation");
  });

  it.each([
    ["Evaluation subject", /^Per iteration/, "observation", "iteration"],
    ["Criteria kind", /^Gate —/, "gate", "iteration"],
  ] as const)("saves the criterion semantics when changing %s", async (label, choice, kind, subject) => {
    getCriterion.mockResolvedValueOnce({
      id: "tests_pass", prompt: "Idiomatic?", kind: "observation", subject: "run",
      dependents: [], createdAt: "2026-01-01",
    });
    renderDetail();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /edit/i }));
    await user.click(screen.getByRole("combobox", { name: label }));
    await user.click(await screen.findByRole("option", { name: choice }));
    await user.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => expect(updateCriterion).toHaveBeenCalledWith(
      "tests_pass", expect.objectContaining({ kind, subject }),
    ));
  });
});
