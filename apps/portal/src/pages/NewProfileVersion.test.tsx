// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingAgent, ProfileWithVersion } from "@/types";
import { api } from "@/lib/api";
import { NewProfileVersion } from "./NewProfileVersion";

vi.mock("@/lib/api", () => ({
  api: {
    createProfileVersion: vi.fn(),
    getProfile: vi.fn(),
    listAgents: vi.fn(),
    listMcpServers: vi.fn(async () => []),
  },
}));

vi.mock("@/hooks/useStrictAgentCapabilities", () => ({
  useStrictAgentCapabilities: () => false,
}));

vi.mock("@/components/ReasoningEffortSelect", () => ({
  ModelSelectItems: () => null,
  ReasoningEffortSelect: () => null,
  useModelCapabilities: () => ({
    capabilitiesMap: new Map(),
    activeModelIds: [],
    capabilitiesLoaded: false,
  }),
  useReasoningEffort: () => ({
    supportedEfforts: [],
    workerEffortWarning: undefined,
  }),
}));

vi.mock("@/components/SkillPicker", () => ({ SkillPicker: () => null }));
vi.mock("@/components/ExtensionPicker", () => ({ ExtensionPicker: () => null }));
vi.mock("@/components/ResourcePicker", () => ({ ResourcePicker: () => null }));

const createdAt = "2026-01-01T00:00:00.000Z";
const profile: ProfileWithVersion = {
  _id: "fusion-profile",
  name: "Fusion Profile",
  latestVersion: 1,
  createdAt,
  version: {
    _id: "fusion-profile-v1",
    profileId: "fusion-profile",
    version: 1,
    workerType: "coder-acp-copilot",
    modelRouting: { engine: "fusion", tier: "high" },
    agentVersion: "copilot-1.0.124",
    createdAt,
  },
};

const agent: CodingAgent = {
  _id: "coder-acp-copilot",
  name: "GitHub Copilot",
  available: true,
  supportedModels: ["gpt-5.3-codex"],
  modelRoutingCatalog: {
    engine: "fusion",
    status: "available",
    discoveredAt: createdAt,
    tiers: [{ tier: "high", enabled: true, pickerVisible: true }],
  },
  versions: [{
    agentVersion: "copilot-1.0.124",
    workerVersion: "1.0.0",
    queueName: "queue-coder-acp-copilot",
    status: "active",
    createdAt,
    gitCommit: "0123456789abcdef",
    buildTime: createdAt,
    imageTag: "copilot:1.0.124",
    components: { COPILOT_CLI_VERSION: "1.0.124" },
  }],
  createdAt,
};

/** Create a controllable promise for query-resolution ordering tests. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/profiles/fusion-profile/versions/new"]}>
        <Routes>
          <Route
            path="/profiles/:profileId/versions/new"
            element={<NewProfileVersion />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("NewProfileVersion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getProfile).mockResolvedValue(profile);
  });

  it("preserves saved Fusion routing when the profile loads before agents", async () => {
    const agents = deferred<CodingAgent[]>();
    vi.mocked(api.listAgents).mockReturnValue(agents.promise);

    renderPage();

    // The profile response arrives first; unresolved support must not clear its
    // immutable routing selection while the agent catalog is still pending.
    expect(await screen.findByText("Fusion tier *")).toBeTruthy();
    expect(screen.getByLabelText("Fusion tier *").textContent).toContain("High");

    agents.resolve([agent]);
    await screen.findByText("GitHub Copilot");

    // Resolving the supported agent later keeps the same routing intent.
    expect(screen.getByLabelText("Fusion tier *").textContent).toContain("High");
  });
});
