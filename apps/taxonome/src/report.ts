// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { build } from "esbuild";
import { z } from "zod";
import {
  AtifIngestionError, buildInteractiveReport, canonicalJsonSha256, evaluationSchema, importedRunSchema, ingestAtifJson, inputIdentitySchema, loadReadoutCollection,
  loadReadoutInputs, taxonomyRunResultSchema,
  type InteractiveReport, type NormalizedTaxonomy, type ReportMember, type ReportProfile,
} from "taxonomy-engine";
import type { Command } from "commander";
import { metricIdentity, profileGrouping, type ReportPresentation } from "./report-comparison.js";

const MAX_BYTES = 128 * 1024 * 1024;
const templates = fileURLToPath(new URL("../report/", import.meta.url));
const require = createRequire(import.meta.url);
const framework = join(dirname(require.resolve("@observablehq/framework/package.json")), "dist/bin/observable.js");
const id = z.string().min(1);
const directionSchema = z.enum(["higher", "lower", "undirected"]);
const metricKindSchema = z.enum(["taxonomy", "imported-criterion", "imported-gate"]);
const verdictSchema = z.enum(["Lift", "Drag", "No change", "Mixed", "Not comparable", "Difference"]);
const countSchema = z.number().int().nonnegative();
const presentationSchema: z.ZodType<ReportPresentation> = z.object({
  schema_version: z.literal("taxonome/report-presentation/v1").optional(),
  primary_outcome: z.object({ kind: metricKindSchema, metric_key: id, label: id }).strict().optional(),
}).strict();
const measureSchema = z.object({
  id, kind: metricKindSchema, scenario_id: id, profile_id: id,
  label: z.string(), metric_key: id, direction: directionSchema,
  numerator: countSchema, denominator: countSchema, population: countSchema,
  positive_refs: z.array(id), denominator_refs: z.array(id), population_refs: z.array(id),
  measurement_limitation: id.optional(),
});

// Validate the full presentation boundary, reusing canonical payload schemas.
// Unknown metadata/evidence nodes remain intact instead of being stripped.
const preparedSchema = z.object({
  title: z.string(), baseline_profile_id: id,
  headline_metric: z.object({ kind: metricKindSchema, metric_key: id, label: z.string() }).optional(),
  taxonomy: z.object({
    id, version: id, digest: id,
    elements: z.array(z.object({ id, label: z.string(), direction: directionSchema, category_id: z.string().optional() })),
  }),
  profiles: z.array(z.object({ id, label: z.string() })),
  scenarios: z.array(taxonomyRunResultSchema.shape.run.shape.scenario),
  members: z.array(z.object({
    id, run: taxonomyRunResultSchema.shape.run, source: z.string(),
    identity: inputIdentitySchema.optional(), input_state: z.enum(["available", "not-evaluable"]),
    failure_ids: z.array(id),
    coverage: z.array(z.object({
      element_id: id, evaluation_id: id.optional(),
      state: z.enum(["observed", "negative", "indeterminate", "inapplicable", "failed", "missing", "not-evaluable"]),
    })),
    evidence: z.object({ steps: z.array(z.unknown()) }).optional(),
  })).max(10_000),
  evaluations: z.array(z.object({
    id, envelope_id: id, member_id: id, evaluation: evaluationSchema,
    resolved_evidence: z.array(z.object({ path: id, role: id, occurrence: countSchema, node: z.unknown() })),
  })),
  envelopes: z.array(z.object({ id, run: taxonomyRunResultSchema.shape.run, evaluation_ids: z.array(id) })).max(10_000),
  failures: z.array(z.unknown()),
  failure_records: z.array(z.object({ id, member_id: id, failure: z.unknown() })),
  imported_results: z.object({ kind: z.enum(["legacy-criteria-gates", "scope-attempts"]), runs: z.array(importedRunSchema) }),
  run_metrics: z.object({
    definitions: z.array(z.object({ id, label: z.string(), unit: z.enum(["seconds", "tokens"]), source_path: id, description: z.string() })),
    samples: z.array(z.object({
      id, metric_id: id, run_id: id, scenario_id: id, profile_id: id, member_ids: z.array(id),
      state: z.enum(["available", "partial", "missing", "invalid"]), value: z.number().finite().nonnegative().optional(), source_path: id,
    })),
    summaries: z.array(z.object({
      id, metric_id: id, scenario_id: id, profile_id: id,
      n: countSchema, population: countSchema, missing: countSchema, invalid: countSchema,
      partial: countSchema.optional(),
      min: z.number().finite().optional(), max: z.number().finite().optional(),
      q1: z.number().finite().optional(), median: z.number().finite().optional(), q3: z.number().finite().optional(),
      whisker_low: z.number().finite().optional(), whisker_high: z.number().finite().optional(),
      sample_ids: z.array(id), valid_sample_ids: z.array(id), outlier_sample_ids: z.array(id),
      density_state: z.enum(["estimated", "unavailable", "constant", "too-few-samples"]),
      density: z.array(z.object({ value: z.number().finite(), density: z.number().finite().nonnegative() })).max(64),
    })),
    methodology: z.string(),
  }),
  aggregates: z.object({ groups: z.array(z.object({
    scenario: z.object({ id }), profile: z.object({ id, label: z.string() }),
    behaviors: z.array(z.object({
      element_id: id, label: z.string(),
      sources: z.array(z.object({
        source: z.object({ id, label: z.string().optional() }),
        occurrences: countSchema, distinct_runs: countSchema, evidence: z.array(z.unknown()),
      })),
    })),
  })) }),
  comparisons: z.array(measureSchema.extend({
    baseline: measureSchema.optional(), delta_pp: z.number().finite().nullable(), verdict: verdictSchema,
    not_comparable_reason: id.optional(),
  })),
  comparison_contexts: z.record(id, z.unknown()).optional(),
  summaries: z.array(z.object({
    scenario_id: id, profile_id: id, kind: metricKindSchema, verdict: verdictSchema,
    comparison_ids: z.array(id), comparable_dimensions: countSchema, incomparable_dimensions: countSchema,
  })),
  methodology: z.record(z.string(), z.string()),
});

const legacySchema = z.object({
  metadata: z.object({
    title: z.string(), instruction: z.string(),
    profiles: z.array(z.object({
      id: z.string(), harness: z.string(), model: z.string(),
      extensions: z.array(z.string()), isBaseline: z.boolean(),
    }).passthrough()),
    criteria: z.array(z.object({ name: z.string() }).passthrough()),
  }),
  runs: z.array(z.object({
    id: z.string(), profileId: z.string(), status: z.string(),
    results: z.object({
      tokens: z.unknown().optional(),
      durations: z.unknown().optional(),
      gates: z.record(z.string(), z.object({ status: z.string() }).passthrough()),
      criteriaResults: z.record(z.string(), z.object({
        result: z.string(), reason: z.string().optional(),
      }).passthrough()),
    }),
  })),
});

/** Reads bounded local inputs; resource boundaries fail before parsing/decompression. */
async function boundedRead(path: string) {
  if ((await stat(path)).size > MAX_BYTES) throw new Error(`Input '${path}' exceeds 128 MiB; split it explicitly`);
  return readFile(path);
}

/** Safe in-memory legacy ZIP adapter; all ATIF normalization remains engine-owned. */
export async function prepareLegacyZip(path: string, scenarioId: string) {
  const bytes = await boundedRead(path);
  let retained = 0;
  let entries = 0;
  const inventory: string[] = [];
  const seenPaths = new Set<string>();
  const files = unzipSync(bytes, {
    filter(entry) {
      if (++entries > 10_000) throw new Error("ZIP exceeds 10000 entries");
      if (entry.name.startsWith("__MACOSX/") || entry.name.split("/").some(part => part.startsWith("._"))) return false;
      if (entry.name.startsWith("/") || entry.name.includes("\\") ||
        entry.name.split("/").some(part => part === ".." || part === ".")) {
        throw new Error(`Unsafe ZIP path '${entry.name}'`);
      }
      if (!entry.name.endsWith(".json")) return false;
      if (seenPaths.has(entry.name)) throw new Error(`Duplicate ZIP JSON path '${entry.name}'`);
      seenPaths.add(entry.name);
      retained += entry.originalSize;
      if (retained > MAX_BYTES) throw new Error("ZIP JSON exceeds 128 MiB; split the archive explicitly");
      inventory.push(entry.name);
      return true;
    },
  });
  const readouts = Object.keys(files).filter(name => name.endsWith("/readout.json") || name === "readout.json");
  if (readouts.length !== 1) throw new Error("Legacy ZIP requires exactly one structured readout.json");
  const legacy = legacySchema.parse(JSON.parse(Buffer.from(files[readouts[0]]).toString("utf8")) as unknown);
  const profiles: ReportProfile[] = legacy.metadata.profiles.map(profile => ({
    id: profile.id, label: profile.extensions.join(" + ") || "No extensions", metadata: profile,
  }));
  const members: ReportMember[] = [];
  const seenRuns = new Set<string>();
  const results: unknown[] = [];
  for (const name of Object.keys(files).sort()) {
    if (name === readouts[0]) continue;
    if (!name.endsWith("/trajectory.json")) {
      const value: unknown = JSON.parse(Buffer.from(files[name]).toString("utf8"));
      // Additional JSON is never silently discarded as a purported evaluation file.
      const items = Array.isArray(value) ? value : [value];
      if (!items.every(item => taxonomyRunResultSchema.safeParse(item).success ||
        (typeof item === "object" && item !== null && "schema_version" in item &&
          item.schema_version === "scope/taxonome-run-error/v1"))) {
        throw new Error(`Unsupported ZIP JSON '${name}'; supply supported Taxonome results explicitly`);
      }
      results.push(...items);
      continue;
    }
    const root = name.slice(0, -"/trajectory.json".length);
    const runId = root.split("/").at(-1)!;
    const run = legacy.runs.find(item => item.id === runId);
    if (!run || seenRuns.has(runId)) throw new Error(`Trajectory '${name}' has missing or duplicate legacy run association`);
    seenRuns.add(runId);
    const profile = profiles.find(item => item.id === run.profileId);
    if (!profile) throw new Error(`Unknown profile '${run.profileId}'`);
    const source = `${resolve(path)}#${name}`;
    const origin = { selected_input: resolve(path), archive_root: root };
    const common = {
      id: `member-${members.length + 1}`,
      run: { id: run.id, scenario: { id: scenarioId, label: legacy.metadata.title, task: legacy.metadata.instruction },
        profile: { id: profile.id, label: profile.label } },
    };
    try {
      const loaded = ingestAtifJson(Buffer.from(files[name]).toString("utf8"), {
        label: source, file: resolve(path), archive_entry: name,
      });
      members.push({ ...common, input: {
        kind: "valid", source, origin, atif: loaded.atif, atif_provenance: loaded.provenance,
        context: { archiveRoot: root, requestId: run.id },
      } });
    } catch (error) {
      if (!(error instanceof AtifIngestionError)) throw error;
      members.push({ ...common, input: {
        kind: "invalid", source, origin, root, requestId: run.id,
        error: error.message, atif_diagnostic: error.diagnostic,
      } });
    }
  }
  if (seenRuns.size !== legacy.runs.length) throw new Error("ZIP does not contain a trajectory for every structured run");
  return {
    title: legacy.metadata.title, members, profiles, results,
    importedRuns: legacy.runs.map(run => ({
      id: run.id, profileId: run.profileId, scenarioId, status: run.status,
      gates: run.results.gates, criteria: run.results.criteriaResults,
      source_metrics: { tokens: run.results.tokens, durations: run.results.durations },
    })),
    importedCriterionNames: legacy.metadata.criteria.map(criterion => criterion.name),
    provenance: {
      source_zip: resolve(path), sha256: createHash("sha256").update(bytes).digest("hex"),
      json_inventory: inventory, persisted_taxonomy_envelopes: results.length,
      legacy_metadata: legacy.metadata,
      excluded: ["scorecard", "behaviorAnalysis", "actionList", "summary", "run behaviorObservations/rootCauses/actions"],
    },
  };
}

/** Replaces one owned output directory only after every staged write/build succeeds. */
export async function stagedDirectory(destination: string, write: (stage: string) => Promise<void>) {
  const target = resolve(destination);
  await mkdir(dirname(target), { recursive: true });
  const stage = await mkdtemp(join(dirname(target), ".taxonome-stage-"));
  const backup = `${stage}-previous`;
  let moved = false;
  try {
    await write(stage);
    try {
      await stat(target);
      // Avoid replacing arbitrary user directories.
      await stat(join(target, ".taxonome-report"));
      await rename(target, backup);
      moved = true;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      if (await stat(target).then(() => true, () => false)) {
        throw new Error(`Refusing to replace unmarked directory '${target}'`);
      }
    }
    try { await rename(stage, target); }
    catch (error) {
      if (moved) await rename(backup, target);
      throw error;
    }
    if (moved) await rm(backup, { recursive: true });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

/** Version gate and size boundary for presentation-only commands. */
export async function readPrepared(path: string): Promise<InteractiveReport> {
  const value: unknown = JSON.parse((await boundedRead(path)).toString("utf8"));
  if (!value || typeof value !== "object" || !("schema_version" in value) ||
    value.schema_version !== "taxonome/interactive-report/v1") {
    throw new Error("Expected taxonome/interactive-report/v1 prepared JSON; run report prepare");
  }
  preparedSchema.parse(value);
  return value as InteractiveReport;
}

/** Copies trusted executable templates; report text enters only the JSON attachment. */
async function presentationSource(root: string, data: string, live: boolean,
  presentation: ReportPresentation = { schema_version: "taxonome/report-presentation/v1" }) {
  await mkdir(root, { recursive: true });
  for (const name of ["index.md", "report-ui.js"]) {
    if (live) await symlink(join(templates, name), join(root, name));
    else await cp(join(templates, name), join(root, name));
  }
  if (live) await symlink(join(templates, "theme.css"), join(root, "theme.css"));
  else await build({
    entryPoints: [join(templates, "theme.css")], bundle: true, minify: true,
    outfile: join(root, "theme.css"),
  });
  await cp(data, join(root, "report.json"));
  await writeFile(join(root, "presentation.json"), JSON.stringify(presentation));
  await build({
    entryPoints: [fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./report-aggregation.ts" : "./report-aggregation.js", import.meta.url))],
    conditions: import.meta.url.endsWith(".ts") ? ["source"] : [],
    bundle: true, platform: "browser", format: "esm", outfile: join(root, "comparison.js"),
  });
  await build({
    entryPoints: [require.resolve("vega")], bundle: true, platform: "browser",
    format: "esm", minify: true, outfile: join(root, "vega.js"),
  });
}

/** Validates presentation-only identities before staging, without modifying prepared measurements. */
export async function readPresentation(path: string | undefined, report: InteractiveReport): Promise<ReportPresentation> {
  const presentation = path ? presentationSchema.parse(JSON.parse((await boundedRead(path)).toString("utf8")) as unknown)
    : { schema_version: "taxonome/report-presentation/v1" as const };
  const primary = presentation.primary_outcome;
  if (primary && !report.comparisons.some(item => metricIdentity(item) === metricIdentity(primary))) {
    throw new Error("Presentation primary_outcome does not match an exact report metric kind/key");
  }
  for (const profile of report.profiles) profileGrouping(profile);
  return presentation;
}

/** Runs Framework with logs on stderr, retaining machine-readable CLI stdout. */
async function observable(command: "build" | "preview", config: string, extra: string[] = []) {
  const child = spawn(process.execPath, ["--import", join(templates, "framework-registry.mjs"), framework, command, "--config", config, ...extra], {
    cwd: dirname(fileURLToPath(new URL("../package.json", import.meta.url))),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, OBSERVABLE_TELEMETRY_DISABLE: "1" },
  });
  child.stdout.on("data", chunk => process.stderr.write(chunk));
  child.stderr.on("data", chunk => process.stderr.write(chunk));
  const stop = () => child.kill("SIGTERM");
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await new Promise<void>((success, failure) => {
      child.once("error", failure);
      child.once("exit", (code, signal) => code === 0 ? success() : failure(new Error(`Observable ${command} failed (${signal ?? code})`)));
    });
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

/** Framework configuration is built exclusively from validated CLI options. */
async function configuration(path: string, root: string, output: string, base: string) {
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base)) throw new Error("--base must be / or slash-delimited URL-safe segments ending in /");
  await writeFile(path, `export default ${JSON.stringify({
    root, output, base, title: "Taxonome report", sidebar: false, pager: false, toc: false,
    search: false, footer: false, style: "theme.css", globalStylesheets: [],
    head: `<script>(()=>{const p=new URLSearchParams(location.search).get("clawpilotTheme");document.documentElement.dataset.theme=p||(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light")})();</script>`,
  })};\n`);
}

/** Registers isolated deterministic report preparation, build and watch-preview commands. */
export function registerReportCommands(cli: Command, loadTaxonomy: (options: { taxonomy: string; plugin: string[]; elementOverride: string[] }) => Promise<NormalizedTaxonomy>) {
  const report = cli.command("report").description("Deterministic JSON, Observable Markdown and interactive Vega site (no AI)");
  const collect = (value: string, values: string[]) => [...values, value];
  report.command("prepare")
    .requiredOption("--taxonomy <path>", "Pinned taxonomy manifest")
    .requiredOption("--baseline-profile <id>", "Exact baseline profile ID")
    .requiredOption("--output <directory>", "Prepared data/source directory")
    .option("--legacy-zip <path>", "Legacy readout ZIP with per-run structured criteria and trajectories")
    .option("--scenario-id <id>", "Explicit scenario identity for a legacy ZIP")
    .option("--inputs <path>", "Repeatable ATIF/archive path or quoted glob", collect, [])
    .option("--results <path>", "Repeatable stored Taxonome results selection", collect, [])
    .option("--plugin <specifier>", "Trusted taxonomy handler plugin", collect, [])
    .option("--directions <path>", "JSON element-ID map: higher, lower or undirected (default undirected)")
    .option("--headline-criterion <name>", "Exact imported criterion to show on first view")
    .action(async options => {
      const taxonomy = await loadTaxonomy({ ...options, elementOverride: [] });
      if (options.legacyZip && (!options.scenarioId || options.inputs.length)) throw new Error("Use --legacy-zip with --scenario-id and without --inputs");
      const extraResults = options.results.length ? await loadReadoutCollection(options.results) : [];
      const directions = options.directions
        ? z.record(z.string(), z.enum(["higher", "lower", "undirected"])).parse(JSON.parse((await boundedRead(options.directions)).toString("utf8")) as unknown)
        : undefined;
      let prepared;
      if (options.legacyZip) prepared = await prepareLegacyZip(options.legacyZip, options.scenarioId);
      else {
        const inputs = await loadReadoutInputs(options.inputs, taxonomy);
        const envelopes = extraResults.flatMap(value => {
          const parsed = taxonomyRunResultSchema.safeParse(value);
          return parsed.success ? [parsed.data] : [];
        });
        const members: ReportMember[] = inputs.map((input, index) => {
          const scope = input.kind === "invalid" ? undefined : input.atif.extra?.scope;
          const run = scope?.run;
          // Identical content can occur in distinct roots/runs: never pick the first.
          const matching = envelopes.filter(envelope => {
            if (input.kind === "invalid" || !envelope.results.some(result => result.input.sha256 === input.identity?.sha256)) return false;
            const metadata = z.object({ source: z.object({ input_origin: z.unknown().optional() }).optional() }).safeParse(envelope.metadata);
            const origin = metadata.success ? metadata.data.source?.input_origin : undefined;
            return origin === undefined || (input.origin !== undefined &&
              canonicalJsonSha256(origin) === canonicalJsonSha256(input.origin));
          });
          const matchedRuns = new Map(matching.map(envelope => [canonicalJsonSha256(envelope.run), envelope.run]));
          if (matchedRuns.size > 1) throw new Error(`Input '${input.source}' matches multiple run identities; retain exact input_origin metadata`);
          const metadata = matchedRuns.values().next().value ?? {
            id: run?.id ?? (input.kind === "invalid" ? input.runId : input.atif.trajectory_id ?? input.atif.session_id) ?? `input-${index + 1}`,
            scenario: { id: run?.scenario_id ?? "unknown-scenario", label: run?.scenario_label ?? "Unknown scenario" },
            profile: { id: run?.profile_id ?? "unknown-profile", label: run?.profile_label ?? "Unknown profile" },
          };
          return { id: `member-${index + 1}`, run: metadata, input };
        });
        const profiles = new Map<string, ReportProfile>();
        const inventories = new Map<string, string>();
        // Retain declared inventory, not observed tool calls. Conflicting snapshots
        // need distinct version identities rather than an arbitrary last writer.
        for (const member of members) {
          const definition = profiles.get(member.run.profile.id) ?? { ...member.run.profile };
          if (member.input.kind !== "invalid") {
            const capabilities = member.input.atif.extra?.scope?.configured_capabilities;
            const identity = canonicalJsonSha256(capabilities ?? null);
            const previous = inventories.get(definition.id);
            if (previous !== undefined && previous !== identity) {
              throw new Error(`Conflicting recorded product configuration for profile '${definition.id}'; retain distinct exact profile-version identities`);
            }
            inventories.set(definition.id, identity);
            if (capabilities !== undefined) definition.metadata = { configured_capabilities: structuredClone(capabilities) };
          }
          profiles.set(definition.id, definition);
        }
        prepared = {
          title: "Taxonome trajectory report", members, results: [],
          profiles: [...profiles.values()],
        };
      }
      const data = buildInteractiveReport({
        ...prepared, taxonomy, directions, results: [...prepared.results, ...extraResults],
        baselineProfileId: options.baselineProfile,
        headlineMetric: options.headlineCriterion ? { kind: "imported-criterion", metric_key: options.headlineCriterion } : undefined,
      });
      const json = JSON.stringify(data);
      if (Buffer.byteLength(json) > MAX_BYTES) throw new Error("Complete report exceeds 128 MiB; split selection explicitly (no truncation)");
      await stagedDirectory(options.output, async stage => {
        await writeFile(join(stage, ".taxonome-report"), "prepared/v1\n");
        await writeFile(join(stage, "report.json"), json);
        await presentationSource(join(stage, "source"), join(stage, "report.json"), false);
      });
      process.stdout.write(`${JSON.stringify({
        json: resolve(options.output, "report.json"), markdown: resolve(options.output, "source/index.md"),
        members: data.members.length, evaluations: data.evaluations.length,
        missing: data.members.reduce((count, member) => count + member.coverage.filter(item => item.state === "missing").length, 0),
        summaries: data.summaries,
      })}\n`);
    });
  for (const command of ["build", "preview"] as const) {
    report.command(command)
      .requiredOption("--data <path>", "Prepared report.json; never reevaluates or refreshes data")
      .requiredOption("--output <directory>", command === "build" ? "Portable static-site directory" : "Owned watch workspace directory")
      .option("--base <path>", "Deployment base path", "/")
      .option("--port <port>", "Loopback preview port", "3047")
      .option("--presentation <path>", "Optional primary-outcome display label; never changes report data or grouping")
      .action(async options => {
        const data = await readPrepared(options.data);
        const presentation = await readPresentation(options.presentation, data);
        if (command === "build") {
          await stagedDirectory(options.output, async stage => {
            await presentationSource(join(stage, "source"), resolve(options.data), false, presentation);
            await configuration(join(stage, "observablehq.config.js"), join(stage, "source"), join(stage, "site"), options.base);
            await observable("build", join(stage, "observablehq.config.js"));
            await cp(join(stage, "site"), stage, { recursive: true });
            await rm(join(stage, "site"), { recursive: true });
            await rm(join(stage, "observablehq.config.js"));
            await rm(join(stage, "source/.observablehq"), { recursive: true, force: true });
            await writeFile(join(stage, ".taxonome-report"), "static-site/v1\n");
          });
          process.stdout.write(`${JSON.stringify({ site: resolve(options.output), index: resolve(options.output, "index.html") })}\n`);
        } else {
          if (!/^\d+$/.test(options.port) || Number(options.port) < 1024 || Number(options.port) > 65535) throw new Error("--port must be 1024..65535");
          await stagedDirectory(options.output, async stage => {
            await presentationSource(join(stage, "source"), resolve(options.data), true, presentation);
            await configuration(join(stage, "observablehq.config.js"),
              resolve(options.output, "source"), resolve(options.output, "unused"), options.base);
            await writeFile(join(stage, ".taxonome-report"), "preview/v1\n");
          });
          const config = resolve(options.output, "observablehq.config.js");
          await observable("preview", config, ["--host", "127.0.0.1", "--port", options.port, "--no-open"]);
        }
      });
  }
}
