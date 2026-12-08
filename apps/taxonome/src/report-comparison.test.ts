// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { comparisonGroups, comparisonSelection, distributionDomain, inlineDistributions, metricIdentity, profileGrouping, reportProfilePresentation, componentVersions, variantEffects } from "./report-comparison.js";
import { buildRunMetricData } from "../../../packages/taxonomy-engine/src/interactive-report-metrics.js";
import type { ReportMember } from "taxonomy-engine";

/** Real summary computation supplies the geometry fixture; rendering must not recalculate it. */
function distributionFixture() {
  const cohorts = { tail: [0, 1, 2, 3, 100], sparse: [2, 100], constant: [2, 2, 2], singleton: [2], missing: [null],
    repeatedTails: [0, 0, 0, 0, 0, 0, 0, 100, 100] };
  const members: ReportMember[] = Object.entries(cohorts).flatMap(([profile, values]) => values.map((_, index) => ({
    id: `${profile}-${index}`, run: { id: `${profile}-${index}`,
      profile: { id: profile, label: profile }, scenario: { id: "s", label: "S" } },
    input: { kind: "invalid", root: "fixture", source: "fixture", error: "Only imported metrics are needed" },
  })));
  return buildRunMetricData(members, Object.entries(cohorts).flatMap(([profile, values]) => values.map((tokens, index) => ({
    id: `${profile}-${index}`, profileId: profile, scenarioId: "s", status: "done", gates: {}, criteria: {},
    source_metrics: { tokens },
  }))));
}

describe("inline distribution projection", () => {
  it("fits full-size axes to both extent boundaries without sacrificing positive tiny or constant values", () => {
    expect(distributionDomain(100, 200)).toEqual([98, 202]);
    expect(distributionDomain(10, 10)).toEqual([9.8, 10.2]);
    expect(distributionDomain(0, 0)).toEqual([0, 1]);
    expect(distributionDomain(0, 100)).toEqual([0, 102]);
    expect(distributionDomain(1e-20, 1e-20)[0]).toBeGreaterThan(0);
    const [low, high] = distributionDomain(725491, 6759449);
    expect(low).toBeGreaterThan(0);
    expect(low).toBeLessThan(725491);
    expect(high).toBeGreaterThan(6759449);
    expect(high).toBeLessThan(7000000);
    expect(() => distributionDomain(2, 1)).toThrow("ordered");
  });
  it("uses retained quartiles/whiskers and one full tail-inclusive scale across all rows", () => {
    const metrics = distributionFixture();
    const before = JSON.stringify(metrics);
    const projected = inlineDistributions(metrics, "s", "total_tokens", ["tail", "sparse", "constant", "singleton", "missing"]);
    expect(projected.domain).toEqual([0, 100]);
    const tail = projected.profiles.get("tail")!;
    expect(tail.mode).toBe("box");
    expect(tail.positions).toMatchObject({ min: 6, max: 138, low: 6 });
    expect(tail.positions?.median).toBeCloseTo(8.64);
    expect(tail.positions?.high).toBeCloseTo(9.96);
    expect(tail.dots).toEqual([{ id: expect.any(String), value: 100, x: 138, y: 12, radius: 2 }]);
    expect(projected.profiles.get("sparse")?.dots.map(dot => dot.x)).toEqual([8.64, 138]);
    expect(projected.profiles.get("singleton")?.positions?.median).toBeCloseTo(tail.positions!.median);
    expect(projected.profiles.get("constant")).toMatchObject({ mode: "constant", dots: [], summary: { n: 3 } });
    expect(projected.profiles.get("missing")).toMatchObject({ mode: "unavailable", dots: [], summary: { n: 0, population: 1 } });
    expect(JSON.stringify(metrics)).toBe(before);
    const repeated = inlineDistributions(metrics, "s", "total_tokens", ["repeatedTails"]).profiles.get("repeatedTails")!;
    expect(repeated.dots.map(dot => [dot.value, dot.x, dot.y])).toEqual([[100, 138, 4], [100, 138, 20]]);
  });

  it("updates the domain on profile/scenario filters without row autoscaling or fabricated empty marks", () => {
    const metrics = distributionFixture();
    const selected = inlineDistributions(metrics, "s", "total_tokens", ["constant", "singleton"]);
    expect(selected.domain).toEqual([2, 2]);
    expect(selected.profiles.get("constant")?.positions?.median).toBe(72);
    expect(selected.profiles.get("singleton")?.dots[0].x).toBe(72);
    expect(inlineDistributions(metrics, "other", "total_tokens", ["tail"]).profiles.size).toBe(0);
    expect(inlineDistributions(metrics, "s", "total_tokens", ["missing"]).domain).toBeUndefined();
    const broken = structuredClone(metrics);
    broken.summaries.find(item => item.profile_id === "tail" && item.metric_id === "total_tokens")!.valid_sample_ids.pop();
    expect(() => inlineDistributions(broken, "s", "total_tokens", ["tail"])).toThrow("sample count");
  });
});

describe("surface comparison presentation", () => {
  it("groups recorded component revisions, preserving every exact variant and baseline pin", () => {
    const profiles = ["base", "a", "b"].map((id, index) => ({ id, label: id, metadata: {
      resources: [{ ref: `github-simulator@r${index + 1}`, params: { START_MCP: "false", REPO: "demo/example" } },
        { ref: "github-cli@r1", params: { GH_VERSION: "2.100.0" } }],
    } }));
    const comparisons = profiles.map((profile, index) => ({
      profile_id: profile.id, verdict: index ? "Not comparable" : "No change", denominator: index + 1,
    }));
    const report = { profiles, baseline_profile_id: "base" };
    const before = JSON.stringify({ report, comparisons });
    const separated = comparisonGroups(report, comparisons);
    expect(separated).toHaveLength(3);
    const grouped = comparisonGroups(report, comparisons, true);
    expect(grouped).toHaveLength(1);
    expect(grouped[0].baseline).toBe(true);
    expect(grouped[0].label).toBe("resources: github-simulator + resources: github-cli");
    expect(grouped[0].variants.map(item => componentVersions(item.profile))).toEqual([
      ["github-simulator@r1", "github-cli@r1"], ["github-simulator@r2", "github-cli@r1"], ["github-simulator@r3", "github-cli@r1"],
    ]);
    expect(grouped[0].variants[1].comparison).toBe(comparisons[1]);
    expect(grouped[0].variants[2].comparison).toBe(comparisons[2]);
    expect(grouped[0].variants[2].grouping.configuration).toEqual(profiles[2].metadata);
    expect(comparisonGroups(report, comparisons, false)).toEqual(separated);
    expect(JSON.stringify({ report, comparisons })).toBe(before);
  });

  it("does not coalesce different parameters, component identities, capabilities or opaque names", () => {
    const original = { id: "original", label: "github-simulator@r1", metadata: {
      resources: [{ ref: "github-simulator@r1", params: { START_MCP: "false" } }, { ref: "github-cli@r1" }],
    } };
    const alternatives = [
      { resources: [{ ref: "github-simulator@r2", params: { START_MCP: "true" } }, { ref: "github-cli@r1" }] },
      { ...original.metadata, mcpServers: ["github"] },
      { ...original.metadata, tools: ["other"] },
      { ...original.metadata, skills: ["other"] },
      { ...original.metadata, extensions: ["github-simulator@r2"] },
      { ...original.metadata, projectId: "different-resource-scope" },
      { resources: [{ ref: "other-simulator@r2", params: { START_MCP: "false" } }, { ref: "github-cli@r1" }] },
      { resources: [{ ref: "github-simulator@r2", id: "different-resource", params: { START_MCP: "false" } }, { ref: "github-cli@r1" }] },
      { resources: [{ ref: "github-simulator@r2-preview", params: { START_MCP: "false" } }, { ref: "github-cli@r1" }] },
    ];
    for (const metadata of alternatives) {
      const report = { profiles: [original, { id: "other", label: "Other", metadata }], baseline_profile_id: "absent" };
      expect(comparisonGroups(report, report.profiles.map(profile => ({ profile_id: profile.id, verdict: "Not comparable" })), true)).toHaveLength(2);
    }
    for (const ref of ["github-simulator", "github-simulator@r01", "github-simulator@r0",
      "github-simulator@r9007199254740992", "github-simulator@r1@r2", "github-simulator@r1-preview"]) {
      expect(componentVersions({ id: "p", label: "github-simulator@r1", metadata: { resources: [{ ref }] } })).toEqual([]);
    }
    expect(componentVersions({ id: "p", label: "github-simulator@r1", metadata: { extensions: ["github-simulator@r1"] } })).toEqual([]);
  });

  it("supports explicit component version boundaries across surfaces, never prose or unpinned bindings", () => {
    const metadata = (revision: number) => ({
      tools: [{ id: "gh", version: `${revision}.0.0`, params: { mode: "json" } }],
      resources: [{ ref: `database@r${revision}`, revisionId: `revision-${revision}`, params: { DB: "fixture" } }],
      skillRevisions: [`owner/repo/review@${String(revision).repeat(40)}`],
      mcpServers: [{ slug: "github", version: `${revision}.0.0`, command: "gateway", args: ["--safe"] }],
      extensions: [`publisher.extension@${revision}.0.0`],
    });
    const report = { profiles: [1, 2].map(revision => ({ id: String(revision), label: "Opaque v999", metadata: metadata(revision) })),
      baseline_profile_id: "1" };
    const before = JSON.stringify(report);
    expect(reportProfilePresentation(report, true).groups).toHaveLength(1);
    expect(componentVersions(report.profiles[0]!)).toHaveLength(5);
    for (const changed of [
      { ...metadata(2), tools: [{ id: "other", version: "2.0.0", params: { mode: "json" } }] },
      { ...metadata(2), mcpServers: [{ slug: "github", version: "2.0.0", command: "gateway", args: ["--different"] }] },
      { ...metadata(2), extensions: ["publisher.other@2.0.0"] },
      { ...metadata(2), extensions: ["publisher.extension"] },
      { ...metadata(2), tools: [{ id: "gh", version: "2.0.0", params: { mode: "text" } }] },
      { ...metadata(2), projectId: "other-project" },
    ]) {
      expect(reportProfilePresentation({ ...report, profiles: [report.profiles[0]!, { ...report.profiles[1]!, metadata: changed }] }, true).groups)
        .toHaveLength(2);
    }
    for (const extensions of [["CLI v2 (JSON report)"], ["publisher.extension@latest"], ["publisher.extension@1-preview"]]) {
      expect(componentVersions({ id: "p", label: "Tool v2", metadata: { extensions } })).toEqual([]);
    }
    expect(componentVersions({ id: "p", label: "Tool v2", metadata: { tools: [{ name: "Human label", version: "2.0.0" }] } })).toEqual([]);
    expect(JSON.stringify(report)).toBe(before);
  });

  it("projects one stable group identity across arbitrary profile records without pooling or changing selection", () => {
    // Interleaving other surfaces makes the report-wide arrangement observable.
    const profiles = ["a", "base", "other", "b"].map((id, index) => ({ id, label: "Same label", metadata: {
      resources: [{ ref: `github-simulator@r${id === "b" ? 1 : index + 1}`, params: { START_MCP: id === "other" } }],
    } }));
    const report = { profiles, baseline_profile_id: "base" };
    const records = ["b", "other", "a", "base", "b"].map((profile_id, index) => ({
      profile_id, sample_id: `sample-${index}`, value: index, denominator: index + 1,
    }));
    const before = JSON.stringify({ report, records });
    const separated = reportProfilePresentation(report);
    expect(separated.active).toBe(false);
    expect(separated.arrange(records, row => row.profile_id)).toEqual(records);
    const grouped = reportProfilePresentation(report, true);
    expect(grouped.groups).toHaveLength(2);
    expect(grouped.groups[0].profileIds).toEqual(["a", "base", "b"]);
    expect(grouped.identity("a").group).toBe(grouped.identity("b").group);
    expect(grouped.identity("a").label).toContain("a");
    expect(grouped.identity("b").label).toContain("b");
    const ordered = grouped.arrange(records, row => row.profile_id);
    expect(ordered.map(row => row.sample_id)).toEqual(["sample-2", "sample-3", "sample-0", "sample-4", "sample-1"]);
    expect(ordered[2]).toBe(records[0]);
    expect(grouped.facets(records, row => row.profile_id).map(facet => facet.rows.length)).toEqual([4, 1]);
    const filtered = grouped.facets(records.filter(row => row.profile_id === "b"), row => row.profile_id);
    expect(filtered[0]!.group).toBe(grouped.identity("a").group);
    expect(filtered[0]!.rows).toEqual([records[0], records[4]]);
    expect(() => grouped.identity("absent")).toThrow("Missing profile identity");
    expect(reportProfilePresentation(report, false).arrange(records, row => row.profile_id)).toEqual(records);
    expect(JSON.stringify({ report, records })).toBe(before);
  });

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
