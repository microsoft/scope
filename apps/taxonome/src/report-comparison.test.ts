// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { comparisonGroups, comparisonSelection, metricIdentity, profileGrouping, variantEffects } from "./report-comparison.js";

describe("surface comparison presentation", () => {
  it("groups only recorded product capabilities and preserves opaque legacy descriptions", () => {
    const declared = { id: "p", label: "MCP skill CLI invented name", metadata: { extensions: ["context7 MCP", "anti-hallucination skill"] } };
    expect(profileGrouping(declared).source).toContain("opaque labels");
    expect(profileGrouping({ ...declared, label: "Changed name" })).toEqual(profileGrouping(declared));
    const cli = (extension: string) => profileGrouping({ id: "p", label: "P", metadata: { extensions: [extension] } });
    expect(cli("CLI (JSON report)").key).not.toBe(cli("CLI (JSONL report)").key);
    expect(profileGrouping({ id: "a", label: "Same" }).key).not.toBe(profileGrouping({ id: "b", label: "Same" }).key);
    expect(() => profileGrouping({ id: "p", label: "P", metadata: { resources: "not-an-array" } })).toThrow("recorded array");
  });

  it("excludes model, harness, instructions and bookkeeping while retaining independent variants and baseline", () => {
    const profiles = ["base", "a", "b"].map((id, index) => ({ id, label: id, metadata: {
      _id: id, profileId: id, ref: `${id}@1`, workerType: `harness-${index}`, model: `model-${index}`,
      reasoningEffort: index ? "high" : "low", agentVersion: String(index), instructions: `instructions ${index}`,
      createdAt: String(index), resources: [{ ref: "tool@r1", params: { model: "resource-parameter", name: "tool-option" } }],
    } }));
    const comparisons = profiles.map((profile, index) => ({ profile_id: profile.id, verdict: index === 2 ? "Drag" as const : "Lift" as const }));
    const report = { profiles, baseline_profile_id: "base" };
    const before = JSON.stringify(report);
    const groups = comparisonGroups(report, comparisons);
    expect(groups).toHaveLength(2);
    expect(groups[0].baseline).toBe(true);
    expect(groups[1].variants.map(item => item.profile.id)).toEqual(["a", "b"]);
    expect(variantEffects(groups[1].variants.map(item => item.comparison))).toEqual({ label: "Mixed effects", description: "1 Lift · 1 Drag" });
    expect(JSON.stringify(report)).toBe(before);
    expect(groups[1].variants[0].grouping.context).toMatchObject({ model: "model-1", instructions: "instructions 1", workerType: "harness-1" });
    expect(groups[1].variants[0].comparison).toBe(comparisons[1]);
  });

  it("supports real Scope nested/flat versions and compares complete resource bindings without recursive exclusions", () => {
    const version = { _id: "p@1", ref: "p@1", profileId: "p", projectId: "project", createdAt: "2026-01-01", version: 1,
      workerType: "copilot", model: "m" };
    const configuration = { ...version, mcpServers: ["github"],
      resources: [{ ref: "simulator@r1", params: { model: "resource-model", instructions: "tool-parameter" } }] };
    const group = (metadata: unknown) => profileGrouping({ id: "p", label: "P", metadata });
    expect(group(configuration).key).toBe(group({ _id: "root", version: { ...configuration, model: "other", instructions: "ignored" } }).key);
    expect(group(configuration).key).toBe(group({ ...configuration, resources: [{ params: { instructions: "tool-parameter", model: "resource-model" }, ref: "simulator@r1" }] }).key);
    expect(group(configuration).key).not.toBe(group({ ...configuration, resources: [{ ref: "simulator@r1", params: { model: "different" } }] }).key);
    expect(group(configuration).key).not.toBe(group({ ...configuration, mcpServers: ["other"] }).key);
    expect(group(version).key).toBe(group({ ...version, workerType: "other", model: "other", extensions: [] }).key);
    expect(group({ ref: "p@1", workerType: "copilot", model: "m" }).source).toContain("metadata unavailable");
    expect(group({ extensions: [] }).label).toBe("No additions in recorded capability inventory");
    expect(group({ configured_capabilities: { mcp_servers: ["github"] } }).configuration).toEqual({ mcp_servers: ["github"] });
  });

  it("keeps unavailable primary coverage explicit and offers only comparable non-baseline alternatives", () => {
    const metrics = [
      { kind: "imported-criterion", metric_key: "primary", label: "Exact primary", delta_pp: 20 },
      { kind: "imported-gate", metric_key: "select", label: "select", delta_pp: 10 },
      { kind: "taxonomy", metric_key: "missing", label: "Unassessed", delta_pp: null },
    ] as const;
    const comparisons = metrics.flatMap(metric => ["base", "variant"].map(profile_id => ({
      ...metric, scenario_id: "s", profile_id, delta_pp: profile_id === "base" ? 0 : metric.delta_pp,
    })));
    const report = { comparisons, baseline_profile_id: "base", headline_metric: metrics[0] };
    const view = comparisonSelection(report, { primary_outcome: { ...metrics[0], label: "Success" } }, "s");
    expect(view.selected?.label).toBe("Success");
    expect(view.alternatives.map(metricIdentity)).toEqual([metricIdentity(metrics[1])]);
    expect(view.unavailable.map(metricIdentity)).toEqual([metricIdentity(metrics[2])]);
    const absent = comparisonSelection(report, {}, "s", "not-in-cohort", metricIdentity(metrics[1]));
    expect(absent.selected?.metric_key).toBe("primary");
    expect(absent.alternatives).toEqual([]);
    expect(absent.comparisons).toEqual([]);
    expect(comparisonSelection(report, {}, "other").primary?.metric_key).toBe("primary");
    expect(variantEffects([{ verdict: "Lift" }, { verdict: "Not comparable" }]).label).toContain("incomplete");
  });
});
