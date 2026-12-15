// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { CodingAgent, ModelCapabilities, ModelRouting } from "@/types";
import { useEffect } from "react";
import { getActiveAgentVersions } from "@/types";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ModelSelectItems } from "@/components/ReasoningEffortSelect";

const MINIMUM_FUSION_CLI_VERSION = "1.0.124";

function compareNumericVersions(left: string, right: string): number {
  const leftParts = left.split(/[.-]/).map((part) => Number.parseInt(part, 10));
  const rightParts = right.split(/[.-]/).map((part) => Number.parseInt(part, 10));
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Whether the selected worker version is verified for Fusion routing. */
export function supportsFusionRouting(
  agent: CodingAgent | undefined,
  selectedAgentVersion?: string
): boolean {
  if (agent?._id !== "coder-acp-copilot") return false;
  const versions = selectedAgentVersion
    ? agent.versions?.filter(
        (version) => version.agentVersion === selectedAgentVersion
      ) ?? []
    : getActiveAgentVersions(agent);
  const cliVersion = versions[0]?.components.COPILOT_CLI_VERSION;
  return (
    typeof cliVersion === "string" &&
    compareNumericVersions(cliVersion, MINIMUM_FUSION_CLI_VERSION) >= 0
  );
}

interface ModelRoutingSelectProps {
  agent?: CodingAgent;
  selectedAgentVersion?: string;
  models: string[];
  capabilitiesMap: Map<string, ModelCapabilities>;
  model: string;
  modelRouting?: ModelRouting;
  onModelChange: (model: string) => void;
  onModelRoutingChange: (modelRouting: ModelRouting | undefined) => void;
  /** Whether agent/version support has finished loading and is authoritative. */
  agentSupportResolved?: boolean;
  disabled?: boolean;
  historicalModel?: boolean;
}

/** Shared fixed-model versus Fusion-routing selection used by run/profile forms. */
export function ModelRoutingSelect({
  agent,
  selectedAgentVersion,
  models,
  capabilitiesMap,
  model,
  modelRouting,
  onModelChange,
  onModelRoutingChange,
  agentSupportResolved = true,
  disabled = false,
  historicalModel = false,
}: ModelRoutingSelectProps) {
  const catalog = agent?.modelRoutingCatalog;
  const verifiedRoutingSupport = supportsFusionRouting(
    agent,
    selectedAgentVersion
  );
  const routingSupported =
    verifiedRoutingSupport ||
    (!!modelRouting && (disabled || !agentSupportResolved));
  const selectableTiers =
    catalog?.status === "available"
      ? catalog.tiers.filter((tier) => tier.enabled && tier.pickerVisible)
      : [];
  const routingSelectable = routingSupported && selectableTiers.length > 0;
  const historicalTier =
    agentSupportResolved &&
    modelRouting &&
    !selectableTiers.some((entry) => entry.tier === modelRouting.tier);
  const unresolvedTier =
    !agentSupportResolved &&
    modelRouting &&
    !selectableTiers.some((entry) => entry.tier === modelRouting.tier);
  const mode = modelRouting ? "routing" : "fixed";

  useEffect(() => {
    if (
      agentSupportResolved &&
      !disabled &&
      modelRouting &&
      !verifiedRoutingSupport
    ) {
      onModelRoutingChange(undefined);
      if (!model) onModelChange(agent?.defaultModel ?? models[0] ?? "");
    }
  }, [
    agent?.defaultModel,
    agentSupportResolved,
    disabled,
    model,
    modelRouting,
    models,
    onModelChange,
    onModelRoutingChange,
    verifiedRoutingSupport,
  ]);

  const selectRouting = () => {
    const tier =
      selectableTiers.find((entry) => entry.tier === catalog?.defaultTier) ??
      selectableTiers[0];
    if (!tier) return;
    onModelChange("");
    onModelRoutingChange({ engine: "fusion", tier: tier.tier });
  };

  return (
    <div className="space-y-4">
      {routingSupported && (
        <div className="space-y-2">
          <Label htmlFor="model-selection">Model selection *</Label>
          <Select
            value={mode}
            onValueChange={(value) => {
              if (value === "routing") {
                selectRouting();
              } else {
                onModelRoutingChange(undefined);
                if (!model) onModelChange(agent?.defaultModel ?? models[0] ?? "");
              }
            }}
            disabled={disabled}
          >
            <SelectTrigger id="model-selection">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="fixed">Fixed model</SelectItem>
              <SelectItem value="routing" disabled={!routingSelectable && !modelRouting}>
                Automatic routing
              </SelectItem>
            </SelectContent>
          </Select>
          {catalog?.status === "unavailable" && !modelRouting && (
            <p className="text-xs text-destructive">
              Automatic routing unavailable: {catalog.error ?? "no named Fusion tiers were discovered"}
            </p>
          )}
        </div>
      )}

      {mode === "fixed" ? (
        models.length > 0 || (disabled && !!model) ? (
          <div className="space-y-2">
            <Label htmlFor="model">Model *</Label>
            <Select value={model} onValueChange={onModelChange} disabled={disabled}>
              <SelectTrigger id="model">
                <SelectValue placeholder="Select model" />
              </SelectTrigger>
              <SelectContent>
                {historicalModel && (
                  <SelectItem value={model} disabled>
                    {model} (unavailable)
                  </SelectItem>
                )}
                <ModelSelectItems
                  models={models}
                  capabilitiesMap={capabilitiesMap}
                  defaultModel={agent?.defaultModel}
                />
              </SelectContent>
            </Select>
          </div>
        ) : null
      ) : (
        <div className="space-y-2">
          <Label htmlFor="routing-tier">Fusion tier *</Label>
          <Select
            value={modelRouting?.tier ?? ""}
            onValueChange={(tier) =>
              onModelRoutingChange({
                engine: "fusion",
                tier: tier as ModelRouting["tier"],
              })
            }
            disabled={disabled}
          >
            <SelectTrigger id="routing-tier">
              <SelectValue placeholder="Select a concrete Fusion tier" />
            </SelectTrigger>
            <SelectContent>
              {unresolvedTier && (
                <SelectItem value={modelRouting.tier} disabled>
                  {modelRouting.tier[0].toUpperCase() + modelRouting.tier.slice(1)}
                </SelectItem>
              )}
              {historicalTier && modelRouting && (
                <SelectItem value={modelRouting.tier} disabled>
                  {modelRouting.tier} (unavailable)
                </SelectItem>
              )}
              {selectableTiers.map((tier) => (
                <SelectItem key={tier.tier} value={tier.tier}>
                  {tier.tier[0].toUpperCase() + tier.tier.slice(1)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {!modelRouting?.tier && (
            <p className="text-xs text-destructive">Select a concrete Fusion tier.</p>
          )}
        </div>
      )}
    </div>
  );
}
