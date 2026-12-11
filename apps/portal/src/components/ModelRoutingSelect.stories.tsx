// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import type { CodingAgent, ModelRouting } from "@/types";
import { ModelRoutingSelect } from "./ModelRoutingSelect";

const copilotAgent: CodingAgent = {
  _id: "coder-acp-copilot",
  name: "GitHub Copilot",
  supportedModels: ["claude-sonnet-5", "gpt-5.3-codex"],
  defaultModel: "claude-sonnet-5",
  modelRoutingCatalog: {
    engine: "fusion",
    status: "available",
    discoveredAt: "2026-01-01T00:00:00.000Z",
    defaultTier: "standard",
    tiers: [
      { tier: "standard", enabled: true, pickerVisible: true },
      { tier: "high", enabled: true, pickerVisible: true },
      { tier: "max", enabled: true, pickerVisible: true },
    ],
  },
  versions: [
    {
      agentVersion: "1.0.124",
      workerVersion: "1.0.0",
      components: { COPILOT_CLI_VERSION: "1.0.124" },
      gitCommit: "0123456789abcdef",
      buildTime: "2026-01-01T00:00:00.000Z",
      imageTag: "copilot:1.0.124",
      queueName: "queue-coder-acp-copilot",
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  createdAt: "2026-01-01T00:00:00.000Z",
};

const meta = {
  title: "Components/ModelRoutingSelect",
  component: ModelRoutingSelect,
  tags: ["ai-generated", "needs-work"],
} satisfies Meta<typeof ModelRoutingSelect>;

export default meta;
type Story = StoryObj<typeof meta>;

function StatefulExample({
  initialRouting,
}: {
  initialRouting?: ModelRouting;
}) {
  const [model, setModel] = useState(initialRouting ? "" : "claude-sonnet-5");
  const [modelRouting, setModelRouting] = useState<ModelRouting | undefined>(
    initialRouting
  );
  return (
    <div className="max-w-md p-4">
      <ModelRoutingSelect
        agent={copilotAgent}
        selectedAgentVersion="1.0.124"
        models={copilotAgent.supportedModels}
        capabilitiesMap={new Map()}
        model={model}
        modelRouting={modelRouting}
        onModelChange={setModel}
        onModelRoutingChange={setModelRouting}
      />
    </div>
  );
}

export const FixedModel: Story = {
  args: {
    models: copilotAgent.supportedModels,
    capabilitiesMap: new Map(),
    model: "claude-sonnet-5",
    onModelChange: () => {},
    onModelRoutingChange: () => {},
  },
  render: () => <StatefulExample />,
};

export const AutomaticRouting: Story = {
  args: {
    models: copilotAgent.supportedModels,
    capabilitiesMap: new Map(),
    model: "",
    modelRouting: { engine: "fusion", tier: "high" },
    onModelChange: () => {},
    onModelRoutingChange: () => {},
  },
  render: () => (
    <StatefulExample initialRouting={{ engine: "fusion", tier: "high" }} />
  ),
};

export const SavedRoutingWhileAgentLoads: Story = {
  args: {
    models: [],
    capabilitiesMap: new Map(),
    model: "",
    modelRouting: { engine: "fusion", tier: "high" },
    onModelChange: () => {},
    onModelRoutingChange: () => {},
    agentSupportResolved: false,
  },
  render: () => (
    <div className="max-w-md p-4">
      <ModelRoutingSelect
        models={[]}
        capabilitiesMap={new Map()}
        model=""
        modelRouting={{ engine: "fusion", tier: "high" }}
        onModelChange={() => {}}
        onModelRoutingChange={() => {}}
        agentSupportResolved={false}
      />
    </div>
  ),
};

export const HistoricalUnavailableTier: Story = {
  args: {
    models: copilotAgent.supportedModels,
    capabilitiesMap: new Map(),
    model: "",
    modelRouting: { engine: "fusion", tier: "max" },
    onModelChange: () => {},
    onModelRoutingChange: () => {},
    disabled: true,
  },
  render: () => (
    <div className="max-w-md p-4">
      <ModelRoutingSelect
        agent={{
          ...copilotAgent,
          modelRoutingCatalog: {
            engine: "fusion",
            status: "available",
            discoveredAt: "2026-01-01T00:00:00.000Z",
            tiers: [
              { tier: "standard", enabled: true, pickerVisible: true },
              { tier: "high", enabled: true, pickerVisible: true },
            ],
          },
        }}
        selectedAgentVersion="1.0.124"
        models={copilotAgent.supportedModels}
        capabilitiesMap={new Map()}
        model=""
        modelRouting={{ engine: "fusion", tier: "max" }}
        onModelChange={() => {}}
        onModelRoutingChange={() => {}}
        disabled
      />
    </div>
  ),
};
