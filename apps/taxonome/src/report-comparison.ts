// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { InteractiveReport, ReportProfile } from "taxonomy-engine";

/** Explicit product identity, independent of profile or extension display names. */
export interface ReportSurface {
  kind: "mcp-server" | "skill" | "cli" | "other";
  id: string;
  label: string;
}

/** Optional author-provided display configuration; interactive overrides never enter it. */
export interface ReportPresentation {
  schema_version?: "taxonome/report-presentation/v1";
  primary_outcome?: { kind: "taxonomy" | "imported-criterion" | "imported-gate"; metric_key: string; label: string };
  profile_surfaces?: Record<string, ReportSurface[]>;
}

type Comparison = InteractiveReport["comparisons"][number];
type Metric = Pick<Comparison, "kind" | "metric_key" | "label">;

/** Validates explicitly typed source metadata instead of guessing from its labels. */
export function sourceSurfaces(value: unknown): ReportSurface[] {
  if (!Array.isArray(value)) throw new Error("Surface configuration must supply a surfaces array");
  const seen = new Set<string>();
  return value.map((surface: unknown) => {
    if (!surface || typeof surface !== "object" || !("kind" in surface) ||
      (surface.kind !== "mcp-server" && surface.kind !== "skill" && surface.kind !== "cli" && surface.kind !== "other") ||
      !("id" in surface) || typeof surface.id !== "string" || !surface.id.trim() ||
      !("label" in surface) || typeof surface.label !== "string" || !surface.label.trim()) {
      throw new Error("Each surface requires an explicit kind, nonempty identity and label");
    }
    const key = JSON.stringify([surface.kind, surface.id]);
    if (seen.has(key)) throw new Error(`Duplicate surface identity ${key}`);
    seen.add(key);
    return { kind: surface.kind, id: surface.id, label: surface.label };
  });
}

/** Resolves only declared identities; legacy extension strings stay explicitly untyped. */
export function profileGrouping(profile: ReportProfile, presentation: ReportPresentation,
  overrides: ReadonlyMap<string, readonly ReportSurface[]> = new Map()) {
  const metadata = profile.metadata && typeof profile.metadata === "object" ? profile.metadata : undefined;
  const configured = presentation.profile_surfaces && Object.hasOwn(presentation.profile_surfaces, profile.id)
    ? presentation.profile_surfaces[profile.id] : undefined;
  const source = metadata && "surface_configuration" in metadata ? metadata.surface_configuration : undefined;
  if (source !== undefined && (!source || typeof source !== "object" || !("surfaces" in source))) {
    throw new Error(`Profile '${profile.id}' surface_configuration must contain explicit surfaces`);
  }
  const supplied = overrides.get(profile.id) ?? configured ??
    (source && typeof source === "object" && "surfaces" in source ? sourceSurfaces(source.surfaces) : undefined);
  if (supplied !== undefined) {
    const surfaces = sourceSurfaces(supplied).sort((a, b) => JSON.stringify([a.kind, a.id]).localeCompare(JSON.stringify([b.kind, b.id])));
    return {
      key: `typed:${JSON.stringify(surfaces.map(surface => [surface.kind, surface.id]))}`,
      label: surfaces.map(surface => `${surface.kind}: ${surface.label} (${surface.id})`).join(" + ") || "No added surfaces",
      source: overrides.has(profile.id) ? "Manual assignment · this page only" : "Explicit surface configuration",
      surfaces,
    };
  }
  const extensions = metadata && "extensions" in metadata ? metadata.extensions : undefined;
  if (Array.isArray(extensions) && extensions.every((item: unknown) => typeof item === "string")) {
    const declared: string[] = [...extensions].sort();
    return {
      key: `declared:${JSON.stringify(declared)}`, label: declared.join(" + ") || "No declared extensions",
      source: "Declared extension combination · untyped", surfaces: undefined,
    };
  }
  return { key: `unknown:${profile.id}`, label: "Unclassified surface configuration", source: "Surface metadata unavailable", surfaces: undefined };
}

/** Retains the configured primary even when unavailable; alternatives need a real variant comparison. */
export function comparisonSelection<C extends Pick<Comparison, "kind" | "metric_key" | "label" | "scenario_id" | "profile_id" | "delta_pp">>(
  report: { comparisons: readonly C[]; baseline_profile_id: string; headline_metric?: Metric }, presentation: ReportPresentation, scenarioId: string,
  profileId = "", selectedKey?: string) {
  const scoped = report.comparisons.filter(item => item.scenario_id === scenarioId);
  const metrics = [...new Map(scoped.map(item => [metricIdentity(item), item])).values()];
  const configured = presentation.primary_outcome ?? report.headline_metric;
  const primary = configured ?? metrics[0];
  const primaryMetric: Metric | undefined = primary && { kind: primary.kind, metric_key: primary.metric_key,
    label: presentation.primary_outcome?.label ?? primary.label };
  const comparable = metrics.filter(metric => scoped.some(item => metricIdentity(item) === metricIdentity(metric) &&
    item.profile_id !== report.baseline_profile_id && (!profileId || item.profile_id === profileId) && item.delta_pp !== null));
  const alternatives = comparable.filter(item => !primaryMetric || metricIdentity(item) !== metricIdentity(primaryMetric));
  const selected = alternatives.find(item => metricIdentity(item) === selectedKey) ?? primaryMetric;
  return {
    primary: primaryMetric, selected, alternatives,
    unavailable: metrics.filter(item => !comparable.some(other => metricIdentity(other) === metricIdentity(item))),
    comparisons: selected ? scoped.filter(item => metricIdentity(item) === metricIdentity(selected) && (!profileId || item.profile_id === profileId)) : [],
  };
}

/** Stable identity does not depend on a friendly display label. */
export function metricIdentity(metric: Pick<Metric, "kind" | "metric_key">) {
  return JSON.stringify([metric.kind, metric.metric_key]);
}

/** Describes variant verdict counts, never pooled rates, medians or quality scores. */
export function variantEffects(variants: readonly { verdict: string }[]) {
  const counts = new Map<string, number>();
  for (const variant of variants) counts.set(variant.verdict, (counts.get(variant.verdict) ?? 0) + 1);
  const description = [...counts].map(([verdict, count]) => `${count} ${verdict}`).join(" · ");
  const label = counts.has("Lift") && counts.has("Drag") ? "Mixed effects"
    : counts.has("Not comparable") ? "Not comparable / incomplete"
      : counts.size === 1 ? `Consistent ${variants[0]?.verdict ?? "Not comparable"}` : "Different variant effects";
  return { label, description };
}

/** Baseline identity remains separate even if its surfaces match another profile. */
export function comparisonGroups<C extends Pick<Comparison, "profile_id" | "verdict">>(
  report: Pick<InteractiveReport, "profiles" | "baseline_profile_id">, presentation: ReportPresentation, comparisons: readonly C[],
  overrides: ReadonlyMap<string, readonly ReportSurface[]> = new Map()) {
  const groups = new Map<string, { key: string; label: string; baseline: boolean; variants: Array<{
    profile: ReportProfile; comparison: C; grouping: ReturnType<typeof profileGrouping>;
  }> }>();
  for (const comparison of comparisons) {
    const profile = report.profiles.find(item => item.id === comparison.profile_id);
    if (!profile) throw new Error(`Missing profile identity ${comparison.profile_id}`);
    const grouping = profileGrouping(profile, presentation, overrides);
    const baseline = profile.id === report.baseline_profile_id;
    const key = baseline ? `baseline:${profile.id}` : grouping.key;
    const group = groups.get(key) ?? { key, label: grouping.label, baseline, variants: [] };
    group.variants.push({ profile, comparison, grouping });
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => Number(b.baseline) - Number(a.baseline));
}
