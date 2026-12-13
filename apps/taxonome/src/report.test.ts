// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, realpath, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync, strToU8 } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { createHandlerRegistry, createInputIdentity, ingestAtifJson, loadTaxonomy } from "taxonomy-engine";
import { generateInteractiveReport } from "taxonomy-engine/report-analysis";
import { analysisFixture, synthesisFixture } from "../../../packages/taxonomy-engine/src/report-analysis.test-fixtures.js";
import type { ToolResult } from "../../../packages/taxonomy-engine/src/report-analysis-tools.js";
import { prepareLegacyZip, readPrepared, readPresentation, stagedDirectory } from "./report.js";

const temporary: string[] = [];
const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));
const catalog = join(root, "packages/ax-taxonomy/taxonomy/taxonomy.yaml");
afterEach(async () => { await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function workspace() {
  const path = await realpath(await mkdtemp(join(tmpdir(), "taxonome-report-test-")));
  temporary.push(path);
  return path;
}

/** Deliberately hostile report text must remain data, never become executable Markdown. */
async function archive(path: string) {
  const trajectory = await readFile(join(root, "packages/taxonomy-engine/conformance/trajectory-taxonomy-format/valid/atif-v17.json"), "utf8");
  const legacy = {
    metadata: {
      title: 'Untrusted </script><script>window.injected=true</script> ${fetch("https://invalid")}',
      instruction: "Recorded task", profiles: [
        { id: "baseline", harness: "Fixture", model: "Recorded model", extensions: [], isBaseline: true },
        { id: "profile", harness: "Fixture", model: "Recorded model", extensions: ["Variant"], isBaseline: false },
      ], criteria: [{ name: "Criterion" }, { name: "Absent criterion" }],
    },
    runs: ["baseline", "profile"].map((profileId, index) => ({
      id: `run-${index}`, profileId, status: "Done",
      results: { tokens: index ? 200 : 100, durations: index ? { coding: 999 } : { codingSeconds: 0, evaluationSeconds: 7 },
        gates: { select: { status: index ? "pass" : "fail" } }, criteriaResults: { Criterion: { result: index ? "pass" : "fail" } } },
    })),
    summary: { narrative: "DO NOT IMPORT THIS CONCLUSION" },
  };
  await writeFile(path, zipSync({
    "export/readout.json": strToU8(JSON.stringify(legacy)),
    "export/baseline/run-0/trajectory.json": strToU8(trajectory.replace("conformance-v17", "first")),
    "export/profile/run-1/trajectory.json": strToU8(trajectory.replace("conformance-v17", "second")),
    "__MACOSX/._readout.json": strToU8("invalid sidecar"),
  }));
  return legacy;
}

describe("deterministic report CLI and output", () => {
  it("awaits saved-analysis consistency validation before accepting prepared JSON", async () => {
    const directory = await workspace();
    const path = join(directory, "report.json");
    const output = await generateInteractiveReport(await analysisFixture(), {
      model: "fixture-assessment-model",
      openTransport: async () => ({
        complete: async () => { throw new Error("No assessment permitted"); },
        close: async () => {},
        analyze: async (_system, _user, tools) => {
          const query = tools.find(tool => tool.name === "query_report");
          if (!query?.handler) throw new Error("Missing query_report handler");
          const result = JSON.parse(String(await query.handler({
            jsonpath: "$.analysis_facts.facts[0]",
          }, {} as never))) as ToolResult;
          const fact = result.items[0]!.value as { id: string; surface_id: string };
          return { content: JSON.stringify(synthesisFixture(result, fact.surface_id, fact.id)) };
        },
      }),
    });
    await writeFile(path, JSON.stringify(output.report));
    expect((await readPrepared(path)).analysis).toEqual(output.report.analysis);

    // A routine title edit invalidates old commentary; loading cannot infer a replacement.
    output.report.title += " revised";
    await writeFile(path, JSON.stringify(output.report));
    await expect(readPrepared(path)).rejects.toThrow(/stale|snapshot|input/i);
  });

  it("prepares JSON and trusted Markdown with credentials absent and no evaluator/network transport", async () => {
    const directory = await workspace();
    const input = join(directory, "input.zip");
    const legacy = await archive(input);
    // This preload forbids network and subprocess transports inside the CLI child.
    const guard = join(directory, "guard.mjs");
    await writeFile(guard, `import childProcess from "node:child_process";import {syncBuiltinESMExports} from "node:module";globalThis.fetch=()=>{throw new Error("NETWORK FORBIDDEN")};for(const name of ["spawn","exec","execFile"]){const original=childProcess[name];childProcess[name]=(...args)=>{if(String(args[0]).endsWith("/esbuild"))return original(...args);throw new Error("TRANSPORT FORBIDDEN: "+args[0])}}syncBuiltinESMExports();`);
    const output = join(directory, "prepared");
    const args = ["--conditions=source", "--import", "tsx", "--import", guard,
      join(root, "apps/taxonome/src/index.ts"), "report", "prepare", "--no-analysis", "--taxonomy", catalog,
      "--legacy-zip", input, "--scenario-id", "scenario", "--baseline-profile", "baseline", "--output", output];
    const environment = { ...process.env, COPILOT_GITHUB_TOKEN: "", GH_TOKEN: "", GITHUB_TOKEN: "" };
    const result = await exec(process.execPath, args, { cwd: root, env: environment });
    const status: { evaluations: number; members: number } = JSON.parse(result.stdout);
    expect(status).toMatchObject({ evaluations: 0, members: 2 });
    const report = await readPrepared(join(output, "report.json"));
    expect(report.analysis).toBeUndefined();
    const previous = await readFile(join(output, "report.json"), "utf8");
    expect(await readFile(join(output, "input/report.json"), "utf8")).toBe(previous);
    // Omitting the opt-out must fail explicitly without credentials and retain the prior output.
    const defaultOn = await exec(process.execPath, args.filter(argument => argument !== "--no-analysis"),
      { cwd: root, env: environment }).catch((error: { code: number; stdout: string; stderr: string }) => error);
    expect(defaultOn).toHaveProperty("code", 1);
    expect(defaultOn.stdout).toBe("");
    expect(defaultOn.stderr).toContain("GitHub authentication is unavailable");
    expect(await readFile(join(output, "report.json"), "utf8")).toBe(previous);
    expect(report.title).toBe(legacy.metadata.title);
    expect(report.members).toHaveLength(2);
    expect(report.comparisons.find(item => item.profile_id === "profile" && item.label === "select")).toMatchObject({ delta_pp: 100, numerator: 1, denominator: 1 });
    expect(report.imported_results.runs[1].source_metrics?.durations).toEqual({ coding: 999 });
    expect(report.run_metrics.samples.find(sample => sample.profile_id === "profile" && sample.metric_id === "coding_seconds"))
      .toMatchObject({ state: "missing", source_path: "results.durations.codingSeconds" });
    expect(report.run_metrics.summaries.find(summary => summary.profile_id === "baseline" && summary.metric_id === "total_tokens"))
      .toMatchObject({ n: 1, median: 100, density_state: "constant" });
    expect(JSON.stringify(report)).not.toContain("DO NOT IMPORT THIS CONCLUSION");
    const markdown = await readFile(join(output, "source/index.md"), "utf8");
    expect(markdown).toContain('FileAttachment("./report.json").json()');
    expect(markdown).toContain('import * as vega from "./vega.js"');
    expect(markdown).not.toContain(legacy.metadata.title);
    // Prepared CSS is portable: it embeds Scope tokens, not a Portal source import.
    const theme = await readFile(join(output, "source/theme.css"), "utf8");
    expect(theme).toContain("--font-sans:");
    expect(theme).toContain("--status-success:");
    expect(theme).not.toMatch(/@import|portal\/src|--cp-/);
    // Display configuration is separate from the unchanged, complete measured dataset.
    const config = join(directory, "presentation.json");
    const presentation = { primary_outcome: { kind: "imported-criterion", metric_key: "Criterion", label: "Success" } };
    await writeFile(config, JSON.stringify(presentation));
    expect(await readPresentation(config, report)).toEqual(presentation);
    expect(await readFile(join(output, "source/presentation.json"), "utf8")).not.toContain("fixture-tool");
    expect(await readFile(join(output, "source/comparison.js"), "utf8")).toContain("Recorded capability inventory");
    await writeFile(config, JSON.stringify({ ...presentation, profile_surfaces: { absent: [] } }));
    await expect(readPresentation(config, report)).rejects.toThrow("Unrecognized key");
    await writeFile(config, JSON.stringify({ primary_outcome: { ...presentation.primary_outcome, metric_key: "guessed" } }));
    await expect(readPresentation(config, report)).rejects.toThrow("exact report metric");
    await writeFile(config, JSON.stringify({ profile_surfaces: { profile: [{ label: "looks like a CLI" }] } }));
    await expect(readPresentation(config, report)).rejects.toThrow();
    // A forged version alone must not permit a build with broken nested records.
    const invalid = join(directory, "broken-record.json");
    await writeFile(invalid, JSON.stringify({ ...report, members: [{ ...report.members[0], coverage: [{}] }] }));
    await expect(readPrepared(invalid)).rejects.toThrow("element_id");
  }, 30_000);

  it("rejects malformed/unmatched ZIP records and unsafe paths without silently dropping inputs", async () => {
    const directory = await workspace();
    const input = join(directory, "input.zip");
    await archive(input);
    const prepared = await prepareLegacyZip(input, "scenario");
    expect(prepared.provenance.json_inventory).toHaveLength(3);
    expect(prepared.importedCriterionNames).toContain("Absent criterion");
    await writeFile(input, zipSync({ "../escape.json": strToU8("{}") }));
    await expect(prepareLegacyZip(input, "scenario")).rejects.toThrow("Unsafe ZIP path");
    await writeFile(input, strToU8("not a zip"));
    await expect(prepareLegacyZip(input, "scenario")).rejects.toThrow();
    await writeFile(input, zipSync({ "readout.json": strToU8("{}") }));
    await expect(prepareLegacyZip(input, "scenario")).rejects.toThrow();
    // A sparse oversized file checks the boundary before allocation or parsing.
    await truncate(input, 128 * 1024 * 1024 + 1);
    await expect(prepareLegacyZip(input, "scenario")).rejects.toThrow("exceeds 128 MiB");
    await expect(readPrepared(input)).rejects.toThrow("exceeds 128 MiB");
  });

  it("binds identical generic inputs by exact origin and rejects ambiguous run identities", async () => {
    const directory = await workspace();
    const fixtures = join(root, "packages/taxonomy-engine/conformance/trajectory-taxonomy-format/valid");
    const taxonomyPath = join(fixtures, "taxonomy.yaml");
    const taxonomy = await loadTaxonomy(taxonomyPath, { handlers: createHandlerRegistry() });
    const source = ingestAtifJson(await readFile(join(fixtures, "atif-v17.json"), "utf8")).atif;
    const scope = source.extra?.scope;
    if (!scope) throw new Error("Conformance fixture must retain Scope metadata");
    scope.configured_capabilities = { mcp_servers: ["explicit-server"], resources: ["tool@r1"] };
    const raw = JSON.stringify(source);
    const identity = createInputIdentity(ingestAtifJson(raw).atif);
    const inputs = [join(directory, "first.json"), join(directory, "second.json")];
    await Promise.all(inputs.map(path => writeFile(path, raw)));
    const results = inputs.map((path, index) => ({
      run: { id: `run-${index}`, scenario: { id: "scenario", label: "Scenario" }, profile: { id: "baseline", label: "Baseline" } },
      metadata: { source: { input_origin: { selected_input: path } } },
      results: [{
        schema_version: "scope/taxonomy-evaluation/v1",
        taxonomy: { id: taxonomy.id, version: taxonomy.version, digest: taxonomy.digest },
        element: { id: "malformed", label: taxonomy.elementById.get("malformed")!.label },
        input: identity, implementation: { type: "prompt", attempts: [{ attempt: 1, kind: "initial", outcome: "succeeded" }] },
        status: "succeeded", result: { state: "completed", observed: false },
      }],
    }));
    const stored = join(directory, "results.json");
    await writeFile(stored, JSON.stringify(results));
    const output = join(directory, "prepared");
    const args = ["--conditions=source", "--import", "tsx",
      join(root, "apps/taxonome/src/index.ts"), "report", "prepare", "--no-analysis", "--taxonomy", taxonomyPath,
      ...inputs.flatMap(path => ["--inputs", path]), "--results", stored, "--baseline-profile", "baseline", "--output", output];
    await exec(process.execPath, args, { cwd: root });
    const report = await readPrepared(join(output, "report.json"));
    expect(report.members.map(member => member.run.id)).toEqual(["run-0", "run-1"]);
    expect(report.evaluations.map(record => record.member_id)).toEqual(["member-1", "member-2"]);
    expect(report.profiles[0].metadata).toEqual({ configured_capabilities: scope.configured_capabilities });

    // Without origin provenance two independently named runs cannot be inferred.
    await writeFile(stored, JSON.stringify(results.map(({ metadata: _metadata, ...envelope }) => envelope)));
    const failed = await exec(process.execPath, args, { cwd: root })
      .catch((error: { code: number; stderr: string }) => error);
    expect(failed).toHaveProperty("code", 1);
    expect(failed.stderr).toContain("matches multiple run identities");
    expect((await readPrepared(join(output, "report.json"))).evaluations).toHaveLength(2);
    // A profile ID may not silently overwrite one capability snapshot with another.
    scope.configured_capabilities = { mcp_servers: ["changed-server"], resources: ["tool@r1"] };
    await writeFile(inputs[1], JSON.stringify(source));
    const inconsistent = await exec(process.execPath, args.filter(arg => arg !== "--results" && arg !== stored), { cwd: root })
      .catch((error: { code: number; stderr: string }) => error);
    expect(inconsistent).toHaveProperty("code", 1);
    expect(inconsistent.stderr).toContain("Conflicting recorded product configuration");
    expect((await readPrepared(join(output, "report.json"))).evaluations).toHaveLength(2);
  }, 20_000);

  it("preserves previous prepared/static output on input, writer and build failures", async () => {
    const directory = await workspace();
    const target = join(directory, "report");
    await stagedDirectory(target, async stage => {
      await writeFile(join(stage, ".taxonome-report"), "static-site/v1");
      await writeFile(join(stage, "index.html"), "VALID PREVIOUS REPORT");
    });
    await expect(stagedDirectory(target, async stage => {
      await writeFile(join(stage, "index.html"), "BROKEN");
      throw new Error("Observable build failed");
    })).rejects.toThrow("Observable build failed");
    expect(await readFile(join(target, "index.html"), "utf8")).toBe("VALID PREVIOUS REPORT");
    const input = join(directory, "invalid.json");
    await writeFile(input, "{}");
    const result = await exec(process.execPath, ["--conditions=source", "--import", "tsx",
      join(root, "apps/taxonome/src/index.ts"), "report", "build", "--data", input, "--output", target],
    { cwd: root }).catch((error: { code: number; stdout: string; stderr: string }) => error);
    expect(result).toHaveProperty("code", 1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Expected taxonome/interactive-report/v1");
    expect(await readFile(join(target, "index.html"), "utf8")).toBe("VALID PREVIOUS REPORT");
    // Arbitrary existing directories are never adopted as report outputs.
    const unrelated = join(directory, "unrelated");
    await mkdir(unrelated);
    await expect(stagedDirectory(unrelated, async () => {})).rejects.toThrow("Refusing to replace unmarked");

    // Fail an actual Framework child after staging, not merely the input gate.
    const zip = join(directory, "input.zip");
    await archive(zip);
    const prepared = join(directory, "prepared");
    await exec(process.execPath, ["--conditions=source", "--import", "tsx",
      join(root, "apps/taxonome/src/index.ts"), "report", "prepare", "--no-analysis", "--taxonomy", catalog,
      "--legacy-zip", zip, "--scenario-id", "s", "--baseline-profile", "baseline", "--output", prepared], { cwd: root });
    const guard = join(directory, "fail-framework.mjs");
    await writeFile(guard, 'if(process.argv[1]?.endsWith("/observable.js"))throw new Error("FORCED FRAMEWORK FAILURE");');
    const failed = await exec(process.execPath, ["--conditions=source", "--import", "tsx",
      join(root, "apps/taxonome/src/index.ts"), "report", "build",
      "--data", join(prepared, "report.json"), "--output", target],
    { cwd: root, env: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${guard}` } })
      .catch((error: { code: number; stdout: string; stderr: string }) => error);
    expect(failed).toHaveProperty("code", 1);
    expect(failed.stdout).toBe("");
    expect(failed.stderr).toContain("Observable build failed");
    expect(failed.stderr).toContain("FORCED FRAMEWORK FAILURE");
    expect(await readFile(join(target, "index.html"), "utf8")).toBe("VALID PREVIOUS REPORT");
  }, 20_000);
});
