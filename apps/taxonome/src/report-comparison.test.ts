// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { comparisonGroups, comparisonSelection, metricIdentity, profileGrouping, sourceSurfaces, variantEffects } from "./report-comparison.js";

describe("surface comparison presentation", () => {
  it("uses explicit identities and combinations, never profile names or legacy string heuristics", () => {
    const declared = { id: "p", label: "MCP skill CLI invented name", metadata: { extensions: ["context7 MCP", "anti-hallucination skill"] } };
    expect(profileGrouping(declared, {})).toMatchObject({ source: "Declared extension combination · untyped", surfaces: undefined });
    expect(profileGrouping({ ...declared, label: "Changed name" }, {})).toEqual(profileGrouping(declared, {}));
    const surfaces = [{ kind: "cli" as const, id: "tool", label: "Tool" }, { kind: "skill" as const, id: "s", label: "Skill" }];
    const config = { profile_surfaces: { p: surfaces } };
    expect(profileGrouping(declared, config).key).toBe(profileGrouping(declared, { profile_surfaces: { p: [...surfaces].reverse() } }).key);
    expect(() => sourceSurfaces([surfaces[0], surfaces[0]])).toThrow("Duplicate surface identity");
    expect(() => sourceSurfaces([{ label: "looks like a CLI" }])).toThrow("explicit");
    expect(() => profileGrouping({ id: "p", label: "P", metadata: { surface_configuration: {} } }, {})).toThrow("explicit surfaces");
    expect(profileGrouping({ id: "toString", label: "P" }, { profile_surfaces: {} }).source).toBe("Surface metadata unavailable");
  });

  it("applies memory-only assignments without changing the report and keeps the baseline separate", () => {
    const profiles = ["base", "a", "b"].map(id => ({ id, label: id, metadata: { extensions: [id] } }));
    const comparisons = profiles.map((profile, index) => ({ profile_id: profile.id, verdict: index === 2 ? "Drag" as const : "Lift" as const }));
    const report = { profiles, baseline_profile_id: "base" };
    const surfaces = [{ kind: "cli" as const, id: "same-tool", label: "Same tool" }];
    const overrides = new Map(profiles.map(profile => [profile.id, surfaces]));
    const before = JSON.stringify(report);
    const groups = comparisonGroups(report, {}, comparisons, overrides);
    expect(groups).toHaveLength(2);
    expect(groups[0].baseline).toBe(true);
    expect(groups[1].variants.map(item => item.profile.id)).toEqual(["a", "b"]);
    expect(variantEffects(groups[1].variants.map(item => item.comparison))).toEqual({ label: "Mixed effects", description: "1 Lift · 1 Drag" });
    expect(JSON.stringify(report)).toBe(before);
    expect(comparisonGroups(report, {}, comparisons)).toHaveLength(3);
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
