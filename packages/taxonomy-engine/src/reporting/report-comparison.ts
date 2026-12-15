// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { InteractiveReport, ReportProfile } from "../interactive-report.js";

/** Optional display labels; grouping always comes from recorded profile configuration. */
export interface ReportPresentation {
  schema_version?: "taxonome/report-presentation/v1";
  primary_outcome?: { kind: "taxonomy" | "imported-criterion" | "imported-gate"; metric_key: string; label: string };
}

type Comparison = InteractiveReport["comparisons"][number];
type Metric = Pick<Comparison, "kind" | "metric_key" | "label">;
type RunMetrics = InteractiveReport["run_metrics"];
type MetricSummary = RunMetrics["summaries"][number];
type InlineMetrics = {
  summaries: readonly MetricSummary[];
  samples: ReadonlyArray<Pick<RunMetrics["samples"][number],
    "id" | "metric_id" | "scenario_id" | "profile_id" | "value"> & {
      state: RunMetrics["samples"][number]["state"] | "not-reached";
    }>;
};

/** Tight nonnegative linear extent: 2% padding, with a usable constant-value window. */
export function distributionDomain(minimum: number, maximum: number): [number, number] {
  if (!Number.isFinite(minimum) || !Number.isFinite(maximum) || minimum < 0 || maximum < minimum) {
    throw new Error("Distribution extent must be finite, ordered and nonnegative");
  }
  const padding = maximum === 0 ? 1 : Math.max(Number.MIN_VALUE, (maximum - minimum || maximum) * 0.02);
  return [Math.max(0, minimum - padding), maximum + padding];
}

/** Fixed SVG geometry keeps every comparison cell on the same pixel scale. */
export interface InlineDistribution {
  summary: MetricSummary;
  mode: "unavailable" | "singleton" | "constant" | "sparse" | "box";
  positions?: { min: number; q1: number; median: number; q3: number; max: number; low: number; high: number };
  dots: Array<{ id: string; value: number; x: number; y: number; radius: number }>;
}

/**
 * Projects retained summaries onto one full-range 144x24 linear scale for the
 * visible profiles. Statistics and sample membership are never recomputed.
 */
export function inlineDistributions(
  metrics: InlineMetrics | undefined, scenarioId: string, metricId: string, profileIds: readonly string[],
) {
  const selected = new Set(profileIds);
  const summaries = metrics?.summaries.filter(item => item.scenario_id === scenarioId &&
    item.metric_id === metricId && selected.has(item.profile_id)) ?? [];
  const measured = summaries.filter(item => item.n > 0);
  for (const summary of measured) {
    if (!Number.isFinite(summary.min) || !Number.isFinite(summary.max)) throw new Error("Inline distribution requires retained finite limits");
  }
  const domain: [number, number] | undefined = measured.length
    ? [Math.min(...measured.map(item => item.min!)), Math.max(...measured.map(item => item.max!))] : undefined;
  const profiles = new Map<string, InlineDistribution>();
  const samples = new Map(metrics?.samples.map(sample => [sample.id, sample]));
  for (const summary of summaries) {
    if (!summary.n) {
      profiles.set(summary.profile_id, { summary, mode: "unavailable", dots: [] });
      continue;
    }
    const position = (value: number | undefined): number => {
      if (value === undefined || !Number.isFinite(value) || !domain || value < domain[0] || value > domain[1]) {
        throw new Error(`Missing or out-of-range retained distribution value for ${summary.profile_id}/${metricId}`);
      }
      return domain[0] === domain[1] ? 72 : 6 + (value - domain[0]) / (domain[1] - domain[0]) * 132;
    };
    const valid = summary.valid_sample_ids.map(id => {
      const sample = samples.get(id);
      if (!sample || sample.state !== "available" || sample.metric_id !== metricId ||
          sample.scenario_id !== scenarioId || sample.profile_id !== summary.profile_id || sample.value === undefined) {
        throw new Error(`Inline distribution sample '${id}' does not match its retained cohort`);
      }
      return { id, value: sample.value };
    });
    const validById = new Map(valid.map(item => [item.id, item]));
    if (valid.length !== summary.n || validById.size !== summary.n) {
      throw new Error(`Inline distribution sample count does not reconcile for ${summary.profile_id}/${metricId}`);
    }
    const mode = summary.n === 1 ? "singleton" : summary.min === summary.max ? "constant" : summary.n < 3 ? "sparse" : "box";
    const outliers = summary.outlier_sample_ids.map(id => {
      const sample = validById.get(id);
      if (!sample) throw new Error(`Inline distribution tail '${id}' is not a valid cohort sample`);
      return sample;
    });
    const points = mode === "box" ? outliers : mode === "constant" ? [] : valid;
    const counts = new Map<number, number>();
    const seen = new Map<number, number>();
    for (const point of points) counts.set(point.value, (counts.get(point.value) ?? 0) + 1);
    // Equal-valued tails stack vertically, without shifting their measured x coordinate.
    const dots = points.map(point => {
      const count = counts.get(point.value)!;
      const index = seen.get(point.value) ?? 0;
      seen.set(point.value, index + 1);
      return { ...point, x: position(point.value), y: count === 1 ? 12 : 4 + index / (count - 1) * 16,
        radius: count === 1 ? 2 : Math.min(2, 6 / count) };
    });
    profiles.set(summary.profile_id, { summary, mode, dots, positions: {
      min: position(summary.min), q1: position(summary.q1), median: position(summary.median),
      q3: position(summary.q3), max: position(summary.max),
      low: position(summary.whisker_low), high: position(summary.whisker_high),
    } });
  }
  return { domain, profiles };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Canonical JSON preserves nested binding values and array order, not object key order. */
function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const object = record(value);
  if (!object) throw new Error("Recorded product configuration must contain only JSON values");
  return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(",")}}`;
}
export { canonical as canonicalReportValue };

/** Only explicit component fields or documented pinned-reference grammars qualify. */
function componentVersion(kind: string, value: unknown): { reference: string; identity: unknown } | undefined {
  const object = record(value);
  const ref = typeof value === "string" ? value : object?.ref;
  let identity: string | undefined;
  if (typeof ref === "string") {
    // Resource bindings and structured ref objects use slug@rN; never parse prose labels.
    const revision = ref.match(/^([a-zA-Z0-9][a-zA-Z0-9-]*)@r([1-9]\d*)$/);
    if (object && revision && Number.isSafeInteger(Number(revision[2]))) identity = revision[1];
    if (kind === "skills") identity ??= ref.match(/^([a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+){2,})@[a-fA-F0-9]{40}$/)?.[1];
    if (kind === "extensions") identity ??= ref.match(/^([a-zA-Z0-9-]+\.[a-zA-Z0-9-]+)@(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/)?.[1];
    if (identity) {
      if (!object) return { reference: ref, identity };
      return { reference: ref, identity: Object.fromEntries(Object.entries({ ...object, ref: identity })
        .filter(([key]) => key !== "revisionId")) };
    }
  }
  if (!object) return undefined;
  const stableId = ["id", "slug", "toolId", "resourceId", "skillId", "mcpId", "extensionId"]
    .map(key => object[key]).find(value => typeof value === "string" && value.length > 0);
  const revisionFields = ["version", "revision", "revisionNumber", "commitHash"].filter(key => Object.hasOwn(object, key));
  const pinned = (value: unknown) => typeof value === "number" ? Number.isSafeInteger(value) && value > 0 :
    typeof value === "string" && (/^[a-fA-F0-9]{40}$/.test(value) || /^[1-9]\d*$/.test(value) ||
      /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(value));
  if (!stableId || !revisionFields.length || !revisionFields.every(key => pinned(object[key]))) return undefined;
  return { reference: `${stableId}@${revisionFields.map(key => object[key]).join("/")}`,
    identity: Object.fromEntries(Object.entries(object).filter(([key]) => !revisionFields.includes(key) && key !== "revisionId")) };
}

function configurationLabel(configuration: Record<string, unknown>) {
  return Object.entries(configuration).flatMap(([kind, values]) => {
    if (!Array.isArray(values)) throw new Error(`Invalid product configuration ${kind}`);
    return values.map((value: unknown) => {
      const object = record(value);
      const identity = typeof value === "string" ? value : object?.ref ?? object?.id ?? object?.name;
      return typeof identity === "string" ? `${kind}: ${identity}` : `${kind}: recorded configuration`;
    });
  }).join(" + ");
}

const surfaceFields = {
  tools: "tools", resources: "resources", skills: "skills", skillRevisions: "skills",
  mcpServers: "mcp_servers", mcp_servers: "mcp_servers", extensions: "extensions",
} as const;
const bookkeeping = new Set(["_id", "id", "ref", "profileId", "projectId", "name", "label", "description",
  "version", "latestVersion", "createdAt", "updatedAt", "deletedAt", "isBaseline", "configured_capabilities"]);

/** Uses actual flat/nested profile snapshots; never infers products from names or calls. */
export function profileGrouping(profile: ReportProfile) {
  const metadata = record(profile.metadata);
  const snapshot = record(metadata?.version) ?? metadata;
  const capabilities = record(snapshot?.configured_capabilities) ?? snapshot;
  const configuration: Record<string, unknown[]> = {};
  for (const [field, key] of Object.entries(surfaceFields)) {
    if (!capabilities || !Object.hasOwn(capabilities, field)) continue;
    const value = capabilities[field];
    if (value === undefined) continue;
    if (!Array.isArray(value)) throw new Error(`Profile '${profile.id}' ${field} must be a recorded array`);
    if (Object.hasOwn(configuration, key)) throw new Error(`Profile '${profile.id}' declares ${key} twice`);
    configuration[key] = value;
  }
  // Model, harness and instructions remain visible context, never surface keys.
  const context = Object.fromEntries(Object.entries(snapshot ?? {}).filter(([key]) =>
    !Object.hasOwn(surfaceFields, key) && !bookkeeping.has(key)));
  const knownVersion = typeof snapshot?.workerType === "string" && typeof snapshot.model === "string" &&
    typeof snapshot._id === "string" && typeof snapshot.ref === "string" && typeof snapshot.profileId === "string" &&
    typeof snapshot.projectId === "string" && typeof snapshot.createdAt === "string" &&
    typeof snapshot.version === "number" && Number.isInteger(snapshot.version) && snapshot.version > 0;
  if (!Object.keys(configuration).length && !knownVersion) {
    return { key: `unknown:${profile.id}`, label: "Product configuration unavailable",
      source: "Surface metadata unavailable; profiles are not merged", configuration: undefined, context };
  }
  const label = configurationLabel(configuration);
  // Empty/missing optional capability lists are equivalent on full Scope versions.
  const identity = knownVersion ? Object.fromEntries(Object.entries(configuration).filter(([, value]) =>
    !Array.isArray(value) || value.length > 0)) : configuration;
  return {
    key: `configuration:${canonical(identity)}`, label: label ||
      (knownVersion ? "No added product capabilities" : "No additions in recorded capability inventory"),
    source: knownVersion ? "Recorded profile-version product configuration" : "Recorded capability inventory; opaque labels are not interpreted",
    configuration, context,
  };
}

/** Authoritative profile-scoped context and exact source path, shared by every report view. */
export function profileExecutionContext(
  source: Pick<InteractiveReport, "profiles" | "comparison_contexts">, profileId: string,
) {
  const index = source.profiles.findIndex(profile => profile.id === profileId);
  const profile = source.profiles[index];
  if (!profile) throw new Error(`Missing execution-context profile ${profileId}`);
  const snapshot = record(record(profile.metadata)?.version);
  return source.comparison_contexts
    ? { value: source.comparison_contexts[profileId], source_path: `$.comparison_contexts[${JSON.stringify(profileId)}]`,
      scope: "profile" as const }
    : { value: profileGrouping(profile).context,
      source_path: `$.profiles[${index}].metadata${snapshot ? ".version" : ""}`, scope: "profile" as const };
}

/** Reads explicit component revisions from existing metadata without interpreting prose labels. */
export function componentVersions(profile: ReportProfile): string[] {
  return Object.entries(profileGrouping(profile).configuration ?? {}).flatMap(([kind, values]) =>
    values.flatMap(value => {
      const version = componentVersion(kind, value);
      return version ? [version.reference] : [];
    }));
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

/** The exact baseline stays separate OFF; ON its component-version cohort contains the pin. */
function surfaceIdentity(profile: ReportProfile, baselineId: string, aggregateVersions: boolean) {
  const grouping = profileGrouping(profile);
  const baseline = profile.id === baselineId;
  let shell = { key: grouping.key, label: grouping.label };
  let configuration = grouping.configuration;
  if (aggregateVersions && configuration && componentVersions(profile).length) {
    const versioned: Record<string, number[]> = {};
    configuration = Object.fromEntries(Object.entries(configuration).map(([kind, values]) => [kind,
      values.map((value, index) => {
        const version = componentVersion(kind, value);
        if (!version) return value;
        (versioned[kind] ??= []).push(index);
        return version.identity;
      })]));
    const metadata = record(profile.metadata);
    const projectId = record(metadata?.version)?.projectId ?? metadata?.projectId;
    shell = { key: `component-versions:${canonical({
      ...(typeof projectId === "string" ? { projectId } : {}), configuration, versioned,
    })}`, label: configurationLabel(configuration) };
  }
  return { key: baseline && !aggregateVersions ? `baseline:${profile.id}` : shell.key,
    label: aggregateVersions ? shell.label : baseline ? grouping.label : shell.label, baseline, grouping, configuration };
}

/**
 * Report-wide identity projection. Aggregation consumes these memberships while
 * original records and comparison contexts remain unchanged.
 */
export function reportProfilePresentation(
  report: Pick<InteractiveReport, "profiles" | "baseline_profile_id">, aggregateVersions = false,
) {
  const active = aggregateVersions && report.profiles.some(profile => componentVersions(profile).length > 0);
  const groups = new Map<string, { id: string; key: string; label: string; baseline: boolean; profileIds: string[];
    title: string; configuration: Record<string, unknown> | undefined }>();
  const identities = report.profiles.map(profile => ({ profile,
    ...surfaceIdentity(profile, report.baseline_profile_id, active),
    ...(active && !componentVersions(profile).length ? { key: `exact-profile:${profile.id}` } : {}),
  }));
  for (const identity of identities) {
    const group = groups.get(identity.key) ?? { id: "", key: identity.key, label: identity.label,
      baseline: false, profileIds: [], title: "", configuration: identity.configuration };
    group.baseline ||= identity.baseline;
    group.profileIds.push(identity.profile.id);
    groups.set(identity.key, group);
  }
  const ordered = [...groups.values()].sort((a, b) => Number(b.baseline) - Number(a.baseline));
  ordered.forEach((group, index) => {
    group.title = `G${index + 1} · ${group.baseline ? "Baseline · " : ""}${group.label}`;
    group.id = `version-group-${index + 1}`;
  });
  const labels = identities.map(({ profile }) => [profile.label, ...componentVersions(profile)].join(" · "));
  const profiles = new Map(identities.map(({ profile, key }, index) => {
    const group = groups.get(key)!;
    const label = labels.filter(value => value === labels[index]).length > 1 ? `${labels[index]} · ${profile.id}` : labels[index]!;
    return [profile.id, { id: profile.id, group, label: active ? label : profile.label,
      exactLabel: active ? `${label} · ${profile.id}` : profile.label }];
  }));
  const ranks = new Map(ordered.flatMap(group => group.profileIds).map((id, index) => [id, index]));
  const identity = (id: string) => {
    const value = profiles.get(id);
    if (!value) throw new Error(`Missing profile identity ${id}`);
    return value;
  };
  const arrange = <T>(rows: readonly T[], profileId: (row: T) => string): T[] => {
    if (!active) return [...rows];
    return [...rows].sort((a, b) => {
      identity(profileId(a));
      identity(profileId(b));
      return ranks.get(profileId(a))! - ranks.get(profileId(b))!;
    });
  };
  const facets = <T>(rows: readonly T[], profileId: (row: T) => string) => active
    ? ordered.flatMap(group => {
      const selected = arrange(rows.filter(row => identity(profileId(row)).group.key === group.key), profileId);
      return selected.length ? [{ group, rows: selected }] : [];
    }) : [{ group: undefined, rows: [...rows] }];
  return { active, groups: ordered, identity, arrange, facets };
}

/** Comparisons consume the same identity as charts, tables, selectors and evidence. */
export function comparisonGroups<C extends Pick<Comparison, "profile_id" | "verdict">>(
  report: Pick<InteractiveReport, "profiles" | "baseline_profile_id">, comparisons: readonly C[],
  aggregateVersions = false) {
  const groups = new Map<string, { key: string; label: string; baseline: boolean; variants: Array<{
    profile: ReportProfile; comparison: C; grouping: ReturnType<typeof profileGrouping>;
  }> }>();
  for (const comparison of comparisons) {
    const profile = report.profiles.find(item => item.id === comparison.profile_id);
    if (!profile) throw new Error(`Missing profile identity ${comparison.profile_id}`);
    const { key, label, baseline, grouping } = surfaceIdentity(profile, report.baseline_profile_id, aggregateVersions);
    const group = groups.get(key) ?? { key, label, baseline, variants: [] };
    group.baseline ||= baseline;
    group.variants.push({ profile, comparison, grouping });
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => Number(b.baseline) - Number(a.baseline));
}
