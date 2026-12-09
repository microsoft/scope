// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const directories: string[] = [];
const script = resolve("scripts/kind-up.sh");

/** Runs the real helper with fake tools; no daemon, Kubernetes or cloud calls escape. */
function run(options: { args?: string[]; clusterExists?: boolean; kubeconfigExists?: boolean; failCreate?: boolean; imageArch?: string } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "scope-kind-test-"));
  directories.push(directory);
  const bin = join(directory, "bin");
  mkdirSync(bin);
  const log = join(directory, "calls");
  const kubeconfig = join(directory, "kubeconfig");
  if (options.kubeconfigExists) writeFileSync(kubeconfig, "keep-existing");
  for (const tool of ["kind", "kubectl", "helm", "docker", "podman", "az", "gh"]) {
    writeFileSync(join(bin, tool), `#!/usr/bin/env bash
set -eu
tool="$(basename "$0")"
printf '%s %s\\n' "$tool" "$*" >> "$TEST_LOG"
case "$tool $*" in
  "kind get clusters") [ "$TEST_CLUSTER_EXISTS" != true ] || echo scope-test ;;
  "kind create cluster"*) [ "$TEST_FAIL_CREATE" != true ] || exit 42 ;;
  "kubectl "*jsonpath*) printf arm64 ;;
  "docker image inspect"*|"podman image inspect"*) printf '%s' "$TEST_IMAGE_ARCH" ;;
  "az "*|"gh "*) echo "Cloud/credential calls forbidden" >&2; exit 99 ;;
esac
`, { mode: 0o755 });
  }
  const result = spawnSync("bash", [
    script, "--name", "scope-test", "--kubeconfig", kubeconfig,
    "--image-tag", "kind-test", ...(options.args ?? []),
  ], {
    cwd: directory,
    encoding: "utf8",
    env: {
      ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, TEST_LOG: log,
      TEST_CLUSTER_EXISTS: String(options.clusterExists ?? false),
      TEST_FAIL_CREATE: String(options.failCreate ?? false),
      TEST_IMAGE_ARCH: options.imageArch ?? "arm64",
      // These must not influence the explicit per-command cluster context.
      KUBECONFIG: join(directory, "someone-elses-config"),
      KIND_EXPERIMENTAL_PROVIDER: "someone-elses-provider",
    },
  });
  return { ...result, calls: existsSync(log) ? readFileSync(log, "utf8") : "", kubeconfig };
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("kind-up.sh isolation", () => {
  it("refuses a name collision before creating or modifying a cluster", () => {
    const result = run({ clusterExists: true });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Kind cluster already exists");
    expect(result.calls).toBe("kind get clusters\n");
  });

  it("never overwrites an existing kubeconfig", () => {
    const result = run({ kubeconfigExists: true });
    expect(result.status).toBe(1);
    expect(result.calls).toBe("");
    expect(readFileSync(result.kubeconfig, "utf8")).toBe("keep-existing");
  });

  it.each([
    ["--name", "bad/name"],
    ["--provider", "remote-engine"],
    ["--kubeconfig", "relative-config"],
    ["--image-tag", "invalid/tag"],
    ["--name"],
  ])("rejects unsafe/malformed arguments %j before any runtime call", (...args) => {
    const result = run({ args });
    expect(result.status).toBe(1);
    expect(result.calls).toBe("");
  });

  it.each(["docker", "podman"])("builds and loads native-architecture local images with %s and pins all cluster operations", (provider) => {
    const result = run({ args: ["--provider", provider] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toContain(`kind create cluster --name scope-test --kubeconfig ${result.kubeconfig} --wait 120s`);
    const builds = result.calls.split("\n").filter((line) => line.startsWith(`${provider} build `));
    expect(builds).toHaveLength(7);
    expect(builds.every((line) => line.includes("--platform linux/arm64"))).toBe(true);
    expect(builds[0]).toContain("--target builder");
    expect(builds[0]).toContain("localhost/scope/scope-api:builder-kind-test");
    expect(builds.some((line) => line.includes("/apps/workers/report-generator/Dockerfile"))).toBe(true);
    expect(result.calls).toContain("kind load docker-image --name scope-test localhost/scope/scope-api:builder-kind-test");
    for (const line of result.calls.split("\n").filter((line) => line.startsWith("kubectl "))) {
      expect(line).toContain(`--kubeconfig ${result.kubeconfig} --context kind-scope-test`);
      expect(line).not.toContain("config use-context");
    }
    expect(result.calls).toContain(`--kubeconfig ${result.kubeconfig} --kube-context kind-scope-test`);
    expect(result.calls).toContain("--namespace scope-local --create-namespace");
    expect(result.calls).toContain("values-kind.yaml --set-string global.imageTag=kind-test --wait --wait-for-jobs");
    expect(result.calls).not.toMatch(/(^|\n)(az|gh) |push|delete|prune|system connection default/);
  });

  it("can load previously built images without invoking a build", () => {
    const result = run({ args: ["--skip-build"] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).not.toContain("docker build ");
    expect(result.calls).toContain("kind load docker-image");
  });

  it("rejects mismatched image architecture before loading/installing", () => {
    const result = run({ imageArch: "amd64", args: ["--skip-build"] });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Kind requires arm64");
    expect(result.calls).not.toContain("kind load");
    expect(result.calls).not.toContain("helm upgrade");
  });

  it("surfaces cluster creation failure without deleting resources or continuing", () => {
    const result = run({ failCreate: true });
    expect(result.status).toBe(42);
    expect(result.calls).not.toContain("helm ");
    expect(result.calls).not.toContain("build ");
    expect(result.calls).not.toContain("delete ");
  });
});
