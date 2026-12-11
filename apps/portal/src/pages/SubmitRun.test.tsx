// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import type { ComponentProps, ReactNode } from "react";
import type { CreateCriterionDialog } from "@/components/CreateCriterionDialog";

vi.mock("@/lib/api", () => ({
  api: {
    listAgents: vi.fn(async () => []),
    listMcpServers: vi.fn(async () => []),
    listProfiles: vi.fn(async () => []),
    listProfileVersions: vi.fn(async () => []),
    listRuns: vi.fn(async () => ({ data: [] })),
    listModels: vi.fn(async () => []),
    listTaxonomies: vi.fn(async () => []),
    createExperiment: vi.fn(async () => ({ experimentId: "experiment-1" })),
  },
}));

vi.mock("@/hooks/useVisibleGates", () => ({
  useVisibleGates: () => [],
}));
vi.mock("@/contexts/FeatureFlagContext", () => ({
  useFeatureFlags: () => ({ isFeatureEnabledFailClosed: (key: string) => key === "taxonome" }),
}));
vi.mock("@/hooks/useStrictAgentCapabilities", () => ({
  useStrictAgentCapabilities: () => false,
}));
vi.mock("@/hooks/useAdvancedMode", () => ({
  useAdvancedMode: () => [false, vi.fn()],
}));
vi.mock("@/hooks/useCommandEnter", () => ({
  useCommandEnter: vi.fn(),
  createCommandEnterKeyDown: () => () => undefined,
  isMac: false,
}));
vi.mock("@/components/ReasoningEffortSelect", () => ({
  ModelSelectItems: () => null,
  ReasoningEffortSelect: () => null,
  useModelCapabilities: () => ({
    capabilitiesMap: new Map(),
    activeModelIds: ["gpt-6.1-sol"],
    capabilitiesLoaded: true,
  }),
  useReasoningEffort: () => ({
    supportedEfforts: [],
    workerEffortWarning: undefined,
  }),
}));
vi.mock("@/components/TaskPromptPicker", () => ({
  TaskPromptPicker: () => null,
}));
vi.mock("@/components/CriteriaPicker", () => ({
  CriteriaPicker: ({
    trailingAction,
    inputId,
    selected,
  }: {
    trailingAction?: ReactNode;
    inputId?: string;
    selected: string[];
  }) => (
    <div data-testid={inputId}>
      {selected.join(", ")}
      {trailingAction}
    </div>
  ),
}));
vi.mock("@/components/CreateCriterionDialog", () => ({
  CreateCriterionDialog: ({
    open,
    defaultGates,
    lockedGates,
  }: ComponentProps<typeof CreateCriterionDialog>) =>
    open ? (
      <div role="dialog">
        <span data-testid="default-gates">{defaultGates?.join(",")}</span>
        <span data-testid="locked-gates">{lockedGates?.join(",")}</span>
      </div>
    ) : null,
}));
vi.mock("@/components/SkillPicker", () => ({
  SkillPicker: () => null,
}));
vi.mock("@/components/CodebasePicker", () => ({
  CodebasePicker: () => null,
}));
vi.mock("@/components/ResourcePicker", () => ({
  ResourcePicker: () => null,
}));
vi.mock("@/components/ExtensionPicker", () => ({
  ExtensionPicker: () => null,
}));
vi.mock("@/components/ProfilePicker", () => ({
  ProfilePicker: ({ onSelect }: { onSelect: (id: string) => void }) =>
    <button type="button" onClick={() => onSelect("recorded")}>Choose Recorded profile</button>,
}));
vi.mock("@/components/ProfileCreateForm", () => ({
  ProfileCreateForm: () => null,
}));
vi.mock("@/components/AgentBadge", () => ({
  AgentBadge: () => null,
}));

import { SubmitRun } from "./SubmitRun";
import { api } from "@/lib/api";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderSubmitRun(mode?: "experiment") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <SubmitRun mode={mode} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("SubmitRun criteria selection", () => {
  it("keeps requirements creation generic with locked Select gates", async () => {
    renderSubmitRun();

    expect(screen.queryByTestId("observations")).toBeNull();
    expect(screen.queryByRole("button", { name: "New Observation" })).toBeNull();
    fireEvent.click(
      within(screen.getByTestId("criteria")).getByRole("button", {
        name: "New…",
      }),
    );
    expect(screen.getByTestId("default-gates").textContent).toBe("select");
    expect(screen.getByTestId("locked-gates").textContent).toBe("select");
  });
});

describe("SubmitRun legacy composition guidance", () => {
  it("keeps neutral guidance beside composition controls", async () => {
    renderSubmitRun();

    const link = await screen.findByRole("link", { name: "New Experiment" });
    const guidance = link.parentElement;
    expect(guidance?.textContent).toBe(
      "Creating multiple runs or profile variations? Use New Experiment.",
    );
    expect(guidance?.className).toContain("bg-muted/30");
    expect(guidance?.className).not.toContain("amber");
    expect(guidance?.getAttribute("role")).toBeNull();
    expect(link.getAttribute("href")).toBe("/experiments/new");
    expect(screen.queryByText(/legacy-request-composition/)).toBeNull();
    expect(screen.queryByText(/Deprecated composition/)).toBeNull();
    expect(
      guidance?.previousElementSibling?.querySelector("#occurrences"),
    ).toBeTruthy();
  });
});

describe("SubmitRun Experiment composition", () => {
  it("submits an exact taxonomy pin without offering or sending Judge observations", async () => {
    const user = userEvent.setup();
    const version = { _id: "opaque-original-version", profileId: "recorded", version: 1, workerType: "coder-acp-copilot",
      model: "gpt-6.1-sol", agentVersion: "copilot-dev", createdAt: "2026-10-29T00:00:00Z" };
    vi.mocked(api.listProfiles).mockResolvedValueOnce([{ _id: "recorded", name: "Recorded", latestVersion: 1,
      version, createdAt: version.createdAt }]);
    vi.mocked(api.listProfileVersions).mockResolvedValueOnce([version]);
    vi.mocked(api.listTaxonomies).mockResolvedValueOnce([{
      _id: "root-1",
      projectId: "project-1",
      id: "ax-taxonomy",
      name: "Ax taxonomy",
      sourceType: "builtin",
      revisionCounter: 2,
      latestRevisionId: "revision-2",
      latestRevision: 2,
      ref: "ax-taxonomy@r2",
      version: "1.0.0",
      elementCount: 1,
      createdAt: "2026-10-29T00:00:00Z",
      updatedAt: "2026-10-29T00:00:00Z",
    }]);
    vi.mocked(api.listAgents).mockResolvedValue([{
      _id: "coder-acp-copilot",
      name: "GitHub Copilot CLI",
      description: "Copilot worker",
      modelProvider: "github-copilot",
      supportedModels: ["gpt-6.1-sol"],
      defaultModel: "gpt-6.1-sol",
      available: true,
      capabilities: {},
      versions: [{
        agentVersion: "copilot-dev",
        workerVersion: "development",
        components: {},
        gitCommit: "development",
        buildTime: new Date().toISOString(),
        imageTag: "development",
        status: "active",
        queueName: "queue-coder-acp-copilot",
        createdAt: new Date().toISOString(),
      }],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }]);
    renderSubmitRun("experiment");

    fireEvent.change(screen.getByLabelText("Name *"), {
      target: { value: "Copilot comparison" },
    });
    fireEvent.change(screen.getByLabelText(/Task/), {
      target: { value: "Build a hello-world CLI" },
    });
    fireEvent.change(screen.getByLabelText("Max iterations"), {
      target: { value: "1" },
    });
    fireEvent.change(screen.getByLabelText("Occurrences"), {
      target: { value: "1" },
    });
    expect(screen.queryByTestId("observations")).toBeNull();
    expect(screen.queryByRole("button", { name: "New Observation" })).toBeNull();
    await user.click(screen.getByRole("combobox", { name: "Taxonomy" }));
    await user.click(await screen.findByRole("option", { name: /ax-taxonomy@r2/ }));

    const submit = await screen.findByRole("button", {
      name: /Create experiment with 1 run/,
    });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    await user.click(await screen.findByRole("button", { name: "Choose Recorded profile" }));
    // The configuration addresses profile@revision, but the explicit baseline retains the returned exact version ID.
    await user.click(screen.getByRole("button", { name: "Baseline profile version" }));
    await user.click(await screen.findByRole("radio", { name: "Recorded · revision 1" }));
    await waitFor(() =>
      expect((submit as HTMLButtonElement).disabled).toBe(false)
    );
    fireEvent.click(submit);

    await waitFor(() => {
      expect(api.createExperiment).toHaveBeenCalledWith({
        metadata: { name: "Copilot comparison" },
        reportTemplateIds: [],
        taxonomyRef: "ax-taxonomy@r2",
        baseline: "opaque-original-version",
        request: expect.objectContaining({
          scenario: {
            task: "Build a hello-world CLI",
            criteria: [],
          },
          profileId: "recorded@1",
          worker: "coder-acp-copilot",
          model: "gpt-6.1-sol",
          agentVersion: "copilot-dev",
          maxIterations: 1,
        }),
      });
      expect(vi.mocked(api.createExperiment).mock.calls[0]?.[0].request).not.toHaveProperty("observations");
    });
  });

  it("keeps the optional description collapsed and retains its value across toggles", async () => {
    renderSubmitRun("experiment");

    const toggle = await screen.findByRole("button", {
      name: "Description (optional)",
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByLabelText("Description")).toBeNull();

    fireEvent.click(toggle);
    fireEvent.change(screen.getByLabelText("Description"), {
      target: { value: "Compare authentication approaches" },
    });
    fireEvent.click(toggle);

    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByLabelText("Description")).toBeNull();

    fireEvent.click(toggle);

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(
      (screen.getByLabelText("Description") as HTMLTextAreaElement).value,
    ).toBe("Compare authentication approaches");
  });

  it("infers an empty Experiment until a scenario is entered", async () => {
    renderSubmitRun("experiment");

    expect(
      await screen.findByRole("button", { name: /Create empty experiment/ }),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Tags")).toBeNull();
    expect(screen.queryByText("Gate pipeline")).toBeNull();
    expect(
      screen.queryByRole("switch", { name: "Toggle advanced options" }),
    ).toBeNull();
    expect(screen.getAllByText(/No scenario selected/).length).toBeGreaterThan(
      0,
    );

    fireEvent.change(screen.getByLabelText(/Task/), {
      target: { value: "Implement the benchmark task" },
    });

    expect(screen.getByText("Gate pipeline")).toBeTruthy();
    expect(screen.queryByTestId("observations")).toBeNull();
    expect(
      screen.getByRole("switch", { name: "Toggle advanced options" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: /Create experiment with 5 runs/,
      }),
    ).toBeTruthy();
  });

  it("submits an explicit empty payload when no scenario is selected", async () => {
    renderSubmitRun("experiment");

    fireEvent.change(screen.getByLabelText("Name *"), {
      target: { value: "Reserved benchmark" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Create empty experiment/ }),
    );

    await waitFor(() => {
      expect(api.createExperiment).toHaveBeenCalledWith({
        metadata: { name: "Reserved benchmark" },
        reportTemplateIds: [],
        empty: true,
      });
    });
  });
});
