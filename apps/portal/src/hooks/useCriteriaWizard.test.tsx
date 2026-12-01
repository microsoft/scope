// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, cleanup, act, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useCriteriaWizard } from "./useCriteriaWizard";
import { api } from "@/lib/api";
import { getSelectedProjectId, setSelectedProjectIdHolder } from "@/lib/project-scope";
import { toast } from "sonner";

vi.mock("@/lib/api", () => ({
  api: {
    listCriteria: vi.fn().mockResolvedValue([]),
    generateCriteriaPrompt: vi.fn().mockResolvedValue({
      prompt: "generated",
      suggestedId: "",
      suggestedParents: [],
      suggestedChildren: [],
    }),
    createCriterion: vi.fn(),
    getCriterion: vi.fn(),
    updateCriterion: vi.fn(),
  },
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

const listCriteria = vi.mocked(api.listCriteria);
const generateCriteriaPrompt = vi.mocked(api.generateCriteriaPrompt);
const createCriterion = vi.mocked(api.createCriterion);
const getCriterion = vi.mocked(api.getCriterion);
const updateCriterion = vi.mocked(api.updateCriterion);
const toastWarning = vi.mocked(toast.warning);

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  listCriteria.mockResolvedValue([]);
});

describe("useCriteriaWizard initial gates", () => {
  it("defaults gate compatibility to ['select'] when initialGates is omitted", () => {
    const { result } = renderHook(
      () => useCriteriaWizard({ onSuccess: () => {} }),
      { wrapper },
    );
    expect(result.current.gates).toEqual(["select"]);
  });

  it("honours initialGates when provided", () => {
    const { result } = renderHook(
      () => useCriteriaWizard({ initialGates: ["build"], onSuccess: () => {} }),
      { wrapper },
    );
    expect(result.current.gates).toEqual(["build"]);
  });

  it("surfaces lockedGates in wizard state", () => {
    const { result } = renderHook(
      () => useCriteriaWizard({ lockedGates: ["build"], onSuccess: () => {} }),
      { wrapper },
    );
    expect(result.current.lockedGates).toEqual(["build"]);
  });

  it("leaves lockedGates undefined when not provided", () => {
    const { result } = renderHook(
      () => useCriteriaWizard({ onSuccess: () => {} }),
      { wrapper },
    );
    expect(result.current.lockedGates).toBeUndefined();
  });
});

describe("useCriteriaWizard generation passes target gates", () => {
  afterEach(() => {
    generateCriteriaPrompt.mockResolvedValue({
      prompt: "generated",
      suggestedId: "",
      suggestedParents: [],
      suggestedChildren: [],
    });
  });

  it("sends the current gates on initial generation (handleContinue)", async () => {
    const { result } = renderHook(
      () => useCriteriaWizard({ initialGates: ["build"], onSuccess: () => {} }),
      { wrapper },
    );

    act(() => result.current.handleBehaviorChange("detect docker"));
    act(() => result.current.handleContinue());

    await waitFor(() =>
      expect(generateCriteriaPrompt).toHaveBeenCalledWith("detect docker", undefined, ["build"]),
    );
  });

  it("sends gates chosen in Step 1 (setGates before handleContinue)", async () => {
    const { result } = renderHook(
      () => useCriteriaWizard({ onSuccess: () => {} }),
      { wrapper },
    );

    act(() => result.current.handleBehaviorChange("detect docker"));
    act(() => result.current.setGates(["select", "build", "test"]));
    act(() => result.current.handleContinue());

    await waitFor(() =>
      expect(generateCriteriaPrompt).toHaveBeenCalledWith("detect docker", undefined, [
        "select",
        "build",
        "test",
      ]),
    );
  });

  it("sends the Step-2 gate choices on regenerate (handleRegenerate)", async () => {
    const { result } = renderHook(
      () => useCriteriaWizard({ onSuccess: () => {} }),
      { wrapper },
    );

    act(() => result.current.handleBehaviorChange("detect docker"));
    act(() => result.current.setGates(["select", "build", "test"]));
    act(() => result.current.handleRegenerate());

    await waitFor(() =>
      expect(generateCriteriaPrompt).toHaveBeenCalledWith("detect docker", undefined, [
        "select",
        "build",
        "test",
      ]),
    );
  });
});

describe("useCriteriaWizard preserves the id across generation", () => {
  afterEach(() => {
    generateCriteriaPrompt.mockResolvedValue({
      prompt: "generated",
      suggestedId: "",
      suggestedParents: [],
      suggestedChildren: [],
    });
  });

  it("does not overwrite the slugified id with the AI's suggestedId", async () => {
    generateCriteriaPrompt.mockResolvedValue({
      prompt: "generated",
      suggestedId: "ai_invented_id",
      suggestedParents: [],
      suggestedChildren: [],
    });

    const { result } = renderHook(() => useCriteriaWizard({ onSuccess: () => {} }), { wrapper });

    act(() => result.current.handleBehaviorChange("Project builds"));
    expect(result.current.id).toBe("project_builds");

    act(() => result.current.handleContinue());

    // Wait until the generated prompt lands (generation resolved).
    await waitFor(() => expect(result.current.aiGenerated).toBe(true));

    // The id must remain the slugified behavior name, not the AI's suggestion.
    expect(result.current.id).toBe("project_builds");
  });
});

describe("useCriteriaWizard gate-compatibility pruning", () => {
  it("checks suggested edges in each direction and prunes badges when gates change", async () => {
    listCriteria.mockResolvedValue([
      { id: "wide", prompt: "Parent", gates: ["select", "build", "test"], createdAt: "" },
      { id: "narrow", prompt: "Child", gates: ["select"], createdAt: "" },
    ]);
    generateCriteriaPrompt.mockResolvedValueOnce({
      prompt: "p", suggestedId: "new_gate",
      suggestedParents: ["narrow", "wide"], suggestedChildren: ["wide", "narrow"],
    });
    const { result } = renderHook(() => useCriteriaWizard({
      initialGates: ["select", "build"], initialDependsOn: ["unknown"], onSuccess: () => {},
    }), { wrapper });
    await waitFor(() => expect(result.current.dependsOn).toEqual([]));

    // The server returned both candidates in both directions. Only one fits each edge.
    act(() => result.current.handleBehaviorChange("Build succeeds"));
    act(() => result.current.handleContinue());
    await waitFor(() => expect(result.current.aiGenerated).toBe(true));
    expect(result.current.dependsOn).toEqual(["wide"]);
    expect(result.current.acceptedChildren).toEqual(["narrow"]);
    expect(result.current.suggestedParents).toEqual(["wide"]);
    expect(result.current.suggestedChildren).toEqual(["narrow"]);

    // Changing to a disjoint gate invalidates both selections and their AI badges.
    act(() => result.current.setGates(["run"]));
    expect(result.current.dependsOn).toEqual([]);
    expect(result.current.acceptedChildren).toEqual([]);
    expect(result.current.suggestedParents).toEqual([]);
    expect(result.current.suggestedChildren).toEqual([]);
  });

  it("does not apply an older generation after switching gates and regenerating", async () => {
    listCriteria.mockResolvedValue([
      { id: "select_only", prompt: "Select", gates: ["select"], createdAt: "" },
      { id: "build_only", prompt: "Build", gates: ["build"], createdAt: "" },
    ]);
    let finishGate!: (response: Awaited<ReturnType<typeof api.generateCriteriaPrompt>>) => void;
    generateCriteriaPrompt.mockReturnValueOnce(new Promise((resolve) => { finishGate = resolve; }));
    generateCriteriaPrompt.mockResolvedValueOnce({
      prompt: "Build prompt", suggestedId: "new_gate", suggestedParents: [], suggestedChildren: ["build_only"],
    });

    const { result } = renderHook(() => useCriteriaWizard({ onSuccess: () => {} }), { wrapper });
    await waitFor(() => expect(result.current.criteriaLoading).toBe(false));
    act(() => result.current.handleContinue());
    await waitFor(() => expect(generateCriteriaPrompt).toHaveBeenCalledTimes(1));
    act(() => result.current.setGates(["build"]));
    act(() => result.current.handleRegenerate());
    await waitFor(() => expect(result.current.acceptedChildren).toEqual(["build_only"]));

    // The superseded response must not erase the new prompt/child or attach its gate.
    await act(async () => finishGate({
      prompt: "Stale select prompt", suggestedId: "select_only", suggestedParents: ["select_only"], suggestedChildren: [],
    }));
    expect(result.current.prompt).toBe("Build prompt");
    expect(result.current.dependsOn).toEqual([]);
    expect(result.current.acceptedChildren).toEqual(["build_only"]);
  });

  it("ignores an in-flight response from a different project even if the same slug exists", async () => {
    const previousProject = getSelectedProjectId();
    try {
      setSelectedProjectIdHolder("source");
      listCriteria.mockResolvedValue([{ id: "shared", prompt: "Same slug", createdAt: "" }]);
      let finish!: (response: Awaited<ReturnType<typeof api.generateCriteriaPrompt>>) => void;
      generateCriteriaPrompt.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
      const { result } = renderHook(() => useCriteriaWizard({ onSuccess: () => {} }), { wrapper });
      await waitFor(() => expect(result.current.criteriaLoading).toBe(false));
      act(() => result.current.handleContinue());
      await waitFor(() => expect(generateCriteriaPrompt).toHaveBeenCalledTimes(1));

      // Slug equality cannot establish that the older project owns the current edge.
      setSelectedProjectIdHolder("destination");
      await act(async () => finish({
        prompt: "Source project", suggestedId: "x", suggestedParents: ["shared"], suggestedChildren: [],
      }));
      expect(result.current.aiGenerated).toBe(false);
      expect(result.current.dependsOn).toEqual([]);
    } finally {
      setSelectedProjectIdHolder(previousProject);
    }
  });

  it("prunes a pre-selected parent incompatible with the chosen gates", async () => {
    // Parent applies only to 'select'; the new criterion applies to 'build', so the
    // parent does not cover every gate of its dependent → must be dropped.
    listCriteria.mockResolvedValue([
      { id: "parent_select", prompt: "p", gates: ["select"], createdAt: "" },
    ]);
    const { result } = renderHook(
      () =>
        useCriteriaWizard({
          initialDependsOn: ["parent_select"],
          initialGates: ["build"],
          onSuccess: () => {},
        }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.dependsOn).toEqual([]));
  });

  it("keeps a pre-selected parent compatible with the chosen gates", async () => {
    // Parent covers both 'build' and 'test' → compatible with a 'build' dependent.
    listCriteria.mockResolvedValue([
      { id: "parent_wide", prompt: "p", gates: ["build", "test"], createdAt: "" },
      { id: "parent_universal", prompt: "p", createdAt: "" },
    ]);
    const { result } = renderHook(
      () =>
        useCriteriaWizard({
          initialDependsOn: ["parent_wide", "parent_universal"],
          initialGates: ["build"],
          onSuccess: () => {},
        }),
      { wrapper },
    );
    // Allow the criteria query to resolve, then assert both parents survive.
    await waitFor(() => expect(listCriteria).toHaveBeenCalled());
    await Promise.resolve();
    expect(result.current.dependsOn).toEqual(["parent_wide", "parent_universal"]);
  });

  it("prunes a selected child when gates narrow to be incompatible", async () => {
    // Child applies to 'select'. While the criterion covers 'select' the child is a
    // valid subset; narrowing the criterion to 'build' alone makes it incompatible.
    listCriteria.mockResolvedValue([
      { id: "child_select", prompt: "c", gates: ["select"], createdAt: "" },
    ]);
    const { result } = renderHook(
      () => useCriteriaWizard({ initialGates: ["select"], onSuccess: () => {} }),
      { wrapper },
    );
    await waitFor(() => expect(listCriteria).toHaveBeenCalled());
    act(() => result.current.setAcceptedChildren(["child_select"]));
    expect(result.current.acceptedChildren).toEqual(["child_select"]);

    act(() => result.current.setGates(["build"]));
    await waitFor(() => expect(result.current.acceptedChildren).toEqual([]));
  });
});

describe("useCriteriaWizard candidate availability flags", () => {
  it("reports no compatible parents or children for a tool gate against a select-only library", async () => {
    listCriteria.mockResolvedValue([
      { id: "a_select", prompt: "p", gates: ["select"], createdAt: "" },
    ]);
    const { result } = renderHook(
      () => useCriteriaWizard({ initialGates: ["build"], onSuccess: () => {} }),
      { wrapper },
    );
    await waitFor(() => expect(listCriteria).toHaveBeenCalled());
    await waitFor(() => {
      expect(result.current.compatibleParents?.size).toBe(0);
      expect(result.current.compatibleChildren?.size).toBe(0);
    });
  });

  it("reports compatible parents and children for a select criterion against a select library", async () => {
    listCriteria.mockResolvedValue([
      { id: "a_select", prompt: "p", gates: ["select"], createdAt: "" },
    ]);
    const { result } = renderHook(
      () => useCriteriaWizard({ initialGates: ["select"], onSuccess: () => {} }),
      { wrapper },
    );
    await waitFor(() => expect(listCriteria).toHaveBeenCalled());
    await waitFor(() => {
      expect(result.current.compatibleParents?.has("a_select")).toBe(true);
      expect(result.current.compatibleChildren?.has("a_select")).toBe(true);
    });
  });
});

describe("useCriteriaWizard surfaces child-link failures", () => {
  it("warns (but still succeeds) when an accepted child cannot be linked", async () => {
    listCriteria.mockResolvedValue([
      { id: "child_ok", prompt: "c", gates: ["select"], createdAt: "" },
    ]);
    createCriterion.mockResolvedValue({ id: "new_crit", prompt: "p", createdAt: "" });
    getCriterion.mockResolvedValue({
      id: "child_ok",
      prompt: "c",
      dependsOn: [],
      gates: ["select"],
      createdAt: "",
      dependents: [],
    });
    updateCriterion.mockRejectedValue(new Error("would create a cycle"));

    const onSuccess = vi.fn();
    const { result } = renderHook(
      () => useCriteriaWizard({ initialGates: ["select"], onSuccess }),
      { wrapper },
    );
    await waitFor(() => expect(listCriteria).toHaveBeenCalled());
    act(() => result.current.setAcceptedChildren(["child_ok"]));

    await act(async () => {
      await result.current.createMutation.mutateAsync({
        id: "new_crit",
        prompt: "p",
        gates: ["select"],
      });
    });

    await waitFor(() => expect(toastWarning).toHaveBeenCalledTimes(1));
    expect(toastWarning.mock.calls[0][0]).toContain("child_ok");
    expect(onSuccess).toHaveBeenCalledWith("new_crit");
  });

  it("does not warn when every accepted child links successfully", async () => {
    listCriteria.mockResolvedValue([
      { id: "child_ok", prompt: "c", gates: ["select"], createdAt: "" },
    ]);
    createCriterion.mockResolvedValue({ id: "new_crit", prompt: "p", createdAt: "" });
    getCriterion.mockResolvedValue({
      id: "child_ok",
      prompt: "c",
      dependsOn: [],
      gates: ["select"],
      createdAt: "",
      dependents: [],
    });
    updateCriterion.mockResolvedValue({ id: "child_ok", prompt: "c", createdAt: "" });

    const onSuccess = vi.fn();
    const { result } = renderHook(
      () => useCriteriaWizard({ initialGates: ["select"], onSuccess }),
      { wrapper },
    );
    await waitFor(() => expect(listCriteria).toHaveBeenCalled());
    act(() => result.current.setAcceptedChildren(["child_ok"]));

    await act(async () => {
      await result.current.createMutation.mutateAsync({
        id: "new_crit",
        prompt: "p",
        gates: ["select"],
      });
    });

    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith("new_crit"));
    expect(updateCriterion).toHaveBeenCalledWith("child_ok", { dependsOn: ["new_crit"] });
    expect(toastWarning).not.toHaveBeenCalled();
  });
});
