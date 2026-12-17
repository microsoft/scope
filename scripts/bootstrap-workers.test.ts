// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/** Fake CLI directory, call log, and core values file for one test. */
interface Fixture {
  /** Directory prepended to PATH, holding the fake `az`, `helm`, `kubectl`, and `curl`. */
  bin: string;
  /** Log the fakes append to: the command name, then one tab-prefixed line per argument. */
  callLog: string;
  /** Install-time core values file; like generated ones, it has no `workers` keys. */
  coreValues: string;
}

const directories: string[] = [];
const script = resolve("scripts/bootstrap-workers.sh");
const SCRIPT_TEST_TIMEOUT_MS = 15_000;
// `helm upgrade --help` excerpts: Helm 3.14 added --reset-then-reuse-values.
const HELM_3_14_UPGRADE_HELP = "      --reset-then-reuse-values    when upgrading, reset the values to the ones built into the chart, apply the last release's values and merge in any overrides";
const HELM_3_13_UPGRADE_HELP = "      --reuse-values               when upgrading, reuse the last release's values and merge in any overrides";

// Records every invocation, and answers the two helm queries the script makes
// before upgrading: the `upgrade --help` feature probe and `version --short`.
const fakeCli = `#!/bin/sh
{
  printf '%s\\n' "\${0##*/}"
  for arg in "$@"; do printf '\\t%s\\n' "$arg"; done
} >> "$FAKE_CALL_LOG"
case "\${0##*/} $*" in
  "helm upgrade --help") printf '%s\\n' "$FAKE_HELM_UPGRADE_HELP" ;;
  "helm version --short") printf 'v3.13.3+gfake\\n' ;;
esac
`;

/** Creates a temporary directory holding the fake CLIs and a core values file. */
function fixture(): Fixture {
  const directory = mkdtempSync(join(tmpdir(), "scope-bootstrap-workers-"));
  directories.push(directory);
  const bin = join(directory, "bin");
  mkdirSync(bin);
  for (const command of ["az", "helm", "kubectl", "curl"]) {
    writeFileSync(join(bin, command), fakeCli, { mode: 0o755 });
  }
  const coreValues = join(directory, "core-values.yaml");
  writeFileSync(coreValues, "global:\n  namespace: scope\n");
  return { bin, callLog: join(directory, "calls"), coreValues };
}

/**
 * Runs bootstrap-workers.sh against the fake CLIs, without agent registration.
 * @param test Fixture providing the fakes and their call log, which is reset first.
 * @param args Script arguments after `--acr testacr --skip-agent-registration`.
 * @param upgradeHelp Output of the fake `helm upgrade --help`; defaults to Helm 3.14+.
 * @returns The process result plus each recorded call as `[command, ...args]`.
 */
function bootstrap(test: Fixture, args: string[], upgradeHelp = HELM_3_14_UPGRADE_HELP) {
  writeFileSync(test.callLog, "");
  const result = spawnSync("bash", [script, "--acr", "testacr", "--skip-agent-registration", ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${test.bin}:${process.env.PATH ?? ""}`,
      FAKE_CALL_LOG: test.callLog,
      FAKE_HELM_UPGRADE_HELP: upgradeHelp,
    },
  });
  // Rebuild calls from the log: an untabbed line starts a call, and each
  // tab-prefixed line after it is one argument.
  const calls: string[][] = [];
  for (const line of readFileSync(test.callLog, "utf8").split("\n").filter(Boolean)) {
    if (line.startsWith("\t")) calls[calls.length - 1].push(line.slice(1));
    else calls.push([line]);
  }
  return { ...result, calls };
}

/** Returns the release upgrades among `calls`, excluding the `helm upgrade --help` probe. */
function upgrades(calls: string[][]): string[][] {
  return calls.filter(([command, subcommand, next]) =>
    command === "helm" && subcommand === "upgrade" && next !== "--help");
}

/**
 * Builds the expected `--set` flags that enable one worker on a given image.
 * @param worker Values key under `workers`, e.g. `coderAcpCopilot`.
 * @param tag Image tag passed with `--image-tag`.
 */
function enableWorker(worker: string, tag: string): string[] {
  return [
    "--set", `workers.${worker}.enabled=true`,
    "--set", `workers.${worker}.image.registry=testacr.azurecr.io`,
    "--set", `workers.${worker}.image.tag=${tag}`,
  ];
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("bootstrap-workers.sh helm upgrade", () => {
  it("keeps the first worker when a second run bootstraps only the other one", () => {
    const test = fixture();
    const upgradeCommand = ["helm", "upgrade", "scope", "deploy/helm/scope", "-n", "scope", "--reset-then-reuse-values"];

    // First run enables only Copilot; its --set flags are stored as the
    // release's user-supplied values.
    const copilot = bootstrap(test, [
      "--skip-claude-code", "--skip-build", "--values-file", test.coreValues, "--image-tag", "copilot-1",
    ]);
    expect(copilot.status, copilot.stderr).toBe(0);
    expect(upgrades(copilot.calls)).toEqual([[
      ...upgradeCommand, "-f", test.coreValues, ...enableWorker("coderAcpCopilot", "copilot-1"), "--wait", "--timeout", "5m",
    ]]);

    // Second run enables only Claude with the same core values file, which
    // has no Copilot keys. --reset-then-reuse-values layers the release's
    // earlier values beneath it, so Copilot keeps enabled=true and its
    // copilot-1 image; a plain -f would reset them to the chart defaults.
    const claude = bootstrap(test, [
      "--skip-copilot", "--skip-build", "--values-file", test.coreValues, "--image-tag", "claude-1",
    ]);
    expect(claude.status, claude.stderr).toBe(0);
    expect(upgrades(claude.calls)).toEqual([[
      ...upgradeCommand, "-f", test.coreValues, ...enableWorker("coderAcpClaudeCode", "claude-1"), "--wait", "--timeout", "5m",
    ]]);
    expect(claude.calls.filter(([command]) => command === "kubectl")).toEqual([[
      "kubectl", "-n", "scope", "rollout", "status", "deployment/scope-coder-acp-claude-code", "--timeout=5m",
    ]]);
  }, SCRIPT_TEST_TIMEOUT_MS);

  it("reuses the release's values without a values file instead of freezing old chart defaults", () => {
    const result = bootstrap(fixture(), ["--skip-build", "--image-tag", "both-1"]);
    expect(result.status, result.stderr).toBe(0);
    expect(upgrades(result.calls)).toEqual([[
      "helm", "upgrade", "scope", "deploy/helm/scope", "-n", "scope", "--reset-then-reuse-values",
      ...enableWorker("coderAcpCopilot", "both-1"), ...enableWorker("coderAcpClaudeCode", "both-1"),
      "--wait", "--timeout", "5m",
    ]]);
  }, SCRIPT_TEST_TIMEOUT_MS);

  it("fails before building images or upgrading when Helm predates --reset-then-reuse-values", () => {
    const test = fixture();
    const result = bootstrap(test, ["--values-file", test.coreValues], HELM_3_13_UPGRADE_HELP);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "helm v3.13.3+gfake lacks 'helm upgrade --reset-then-reuse-values'; install Helm 3.14 or later",
    );
    // Only the feature probe and version lookup ran: no `az acr build`, no upgrade.
    expect(result.calls).toEqual([["helm", "upgrade", "--help"], ["helm", "version", "--short"]]);
  }, SCRIPT_TEST_TIMEOUT_MS);

  it("prints the whole header as help", () => {
    const result = spawnSync("bash", [script, "--help"], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Helm 3.14 or later");
    expect(result.stdout).toMatch(/--skip-agent-registration\n\s+Skip the scripts\/register-agent\.sh step\n$/);
  });
});
