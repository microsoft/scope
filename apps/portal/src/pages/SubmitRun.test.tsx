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
    listReportTemplates: vi.fn(async () => []),
    createExperimentMembers: vi.fn(),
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
vi.mock("@/components/ReasoningEffortSelect", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/components/ReasoningEffortSelect")
  >();

  return {
    ...actual,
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
  };
});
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
vi.mock("@/components/ProfileCreateForm", () => ({
  ProfileCreateForm: () => null,
}));
vi.mock("@/components/AgentBadge", () => ({
  AgentBadge: () => null,
}));

import { SubmitRun } from "./SubmitRun";
import { api } from "@/lib/api";
import { parseExperiment } from "@/lib/experiments";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderSubmitRun(mode?: "experiment", targetExperiment?: ComponentProps<typeof SubmitRun>["targetExperiment"]) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <SubmitRun mode={mode} targetExperiment={targetExperiment} />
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

/** Give each profile its own immutable ID; revision 1 of Contrast is not the catalog head. */
function setupExperimentProfiles() {
  const version = { _id: "opaque-original-version", profileId: "recorded", version: 1, workerType: "coder-acp-copilot",
    model: "gpt-6.1-sol", agentVersion: "copilot-dev", createdAt: "2026-10-29T00:00:00Z" };
  const older = { ...version, _id: "opaque-earlier-contrast", profileId: "contrast", model: "other-model" };
  const head = { ...older, _id: "opaque-head-contrast", version: 2 };
  vi.mocked(api.listProfiles).mockResolvedValueOnce([
    { _id: "recorded", name: "Recorded", latestVersion: 1, version, createdAt: version.createdAt },
    { _id: "contrast", name: "Contrast", latestVersion: 2, version: head, createdAt: head.createdAt },
  ]);
  vi.mocked(api.listProfileVersions).mockImplementation(async id => id === "recorded" ? [version] : [head, older]);
  vi.mocked(api.listAgents).mockResolvedValueOnce([{
    _id: "coder-acp-copilot", name: "GitHub Copilot CLI", supportedModels: ["gpt-6.1-sol"], available: true,
    versions: [{ agentVersion: "copilot-dev", workerVersion: "dev", components: {}, gitCommit: "dev",
      buildTime: version.createdAt, imageTag: "dev", status: "active", queueName: "queue-copilot", createdAt: version.createdAt }],
    createdAt: version.createdAt,
  }]);
}

async function addRevision(user: ReturnType<typeof userEvent.setup>, name: string, version: number) {
  const search = screen.getByRole("textbox", { name: "Profiles" });
  await user.type(search, name);
  await user.click(await screen.findByText(name, { selector: "li p" }));
  await user.click(await screen.findByRole("button", { name: `Add ${name} · revision ${version}` }));
}

/** Leave all worker-owned configuration to the exact revisions. */
function fillScenario() {
  fireEvent.change(screen.getByLabelText(/Task/), { target: { value: "Compare" } });
  fireEvent.change(screen.getByLabelText("Max iterations"), { target: { value: "1" } });
  fireEvent.change(screen.getByLabelText("Occurrences"), { target: { value: "1" } });
}

describe("SubmitRun Experiment composition", () => {
  it("pins a taxonomy and explicitly designates the sole revision without sending Judge observations", async () => {
    const user = userEvent.setup();
    setupExperimentProfiles();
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

    await addRevision(user, "Recorded", 1);
    const submit = screen.getByRole("button", {
      name: /Create experiment with 1 run/,
    });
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
        requests: [{
          scenario: {
            task: "Build a hello-world CLI",
            criteria: [],
          },
          profileId: "recorded@1",
          maxIterations: 1,
        }],
      });
    });
  });

  it.each(["unset", "second selected", "designated revision removed"])("creates with the baseline %s", async choice => {
    const user = userEvent.setup();
    setupExperimentProfiles();
    renderSubmitRun("experiment");
    fireEvent.change(screen.getByLabelText("Name *"), { target: { value: "Comparison" } });
    fillScenario();
    await addRevision(user, "Recorded", 1);
    const chooser = screen.getByRole("button", { name: "Baseline profile version" });
    expect(chooser.textContent).toContain("No baseline");
    if (choice !== "unset") {
      // Choose the earlier exact revision of the second profile, not its head or the first selected profile.
      await addRevision(user, "Contrast", 1);
      await user.click(chooser);
      await user.click(await screen.findByRole("radio", { name: "Contrast · revision 1" }));
      if (choice === "designated revision removed") {
        await user.click(screen.getByRole("button", { name: "Remove Contrast · revision 1" }));
      }
    }

    const withPeer = choice === "second selected";
    await user.click(screen.getByRole("button", { name: withPeer ? /Create experiment with 2 runs/ : /Create experiment with 1 run/ }));

    const common = { scenario: { task: "Compare", criteria: [] }, maxIterations: 1 };
    await waitFor(() => expect(api.createExperiment).toHaveBeenCalledWith({
      metadata: { name: "Comparison" }, reportTemplateIds: [],
      requests: [{ ...common, profileId: "recorded@1" }, ...(withPeer ? [{ ...common, profileId: "contrast@1" }] : [])],
      ...(withPeer && { baseline: "opaque-earlier-contrast" }),
    }));
  });

  it.each([false, true])("adds one or several peers under the captured revision guard (multiple: %s)", async multiple => {
    const user = userEvent.setup();
    setupExperimentProfiles();
    const onCreated = vi.fn();
    // A prior baseline may be absent or outside this selection; display the API result without changing it.
    const updated = parseExperiment({ experimentId: "e", projectId: "p", metadata: { name: "Compare" },
      revision: { experimentRevisionId: "next", revisionNumber: 2, memberCount: multiple ? 3 : 1,
        ...(multiple && { baseline: { profileId: "outside", profileVersionId: "outside-exact" } }) },
      execution: { experimentExecutionId: "exec", attemptNumber: 1, requests: [], createdAt: "now" }, createdAt: "now" });
    vi.mocked(api.createExperimentMembers).mockResolvedValueOnce(updated);
    renderSubmitRun(undefined, { id: "e", revision: "opened-revision", onClose: vi.fn(), onCreated });
    fillScenario();

    expect(screen.getByText("Which profiles should run this scenario?")).toBeTruthy();
    expect(screen.getByText("Select at least one profile to add runs to this Experiment")).toBeTruthy();
    const blocked = screen.getByRole("button", { name: /Create 0 runs/ }) as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    fireEvent.submit(blocked.form!);
    expect(api.createExperimentMembers).not.toHaveBeenCalled();

    await addRevision(user, "Recorded", 1);
    if (multiple) await addRevision(user, "Contrast", 1);
    expect(document.body.textContent).not.toMatch(/\b(base|baseline|alternative|variations?)\b/i);
    await user.click(screen.getByRole("button", { name: multiple ? /Create 2 runs/ : /Create 1 run/ }));

    const common = { scenario: { task: "Compare", criteria: [] }, maxIterations: 1 };
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(updated));
    expect(api.createExperimentMembers).toHaveBeenCalledOnce();
    expect(api.createExperimentMembers).toHaveBeenCalledWith("e", "opened-revision", [
      { ...common, profileId: "recorded@1" }, ...(multiple ? [{ ...common, profileId: "contrast@1" }] : []),
    ]);
    expect(api.createExperiment).not.toHaveBeenCalled();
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
        name: /Create experiment with 0 runs/,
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
