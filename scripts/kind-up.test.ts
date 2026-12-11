// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const directories: string[] = [];
const script = resolve("scripts/kind-up.sh");
const { parse: parseYaml }: { parse: (source: string) => unknown } =
  createRequire(resolve("packages/shared/package.json"))("yaml");

/** Runs the real helper with fake tools; no daemon, Kubernetes or cloud calls escape. */
function run(options: {
  args?: string[];
  clusterExists?: boolean;
  kubeconfigExists?: boolean;
  kubeconfigMatches?: boolean;
  failCreate?: boolean;
  imageArch?: string;
  activeMigration?: string;
  previouslyFull?: boolean;
  previouslyAuthenticated?: boolean;
  /** A host port the fake `lsof` reports as already listening. */
  busyPort?: string;
  /** How an existing Kind node publishes its node ports: loopback, all interfaces, or not at all. */
  hostPorts?: "loopback" | "public" | "none";
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "scope-kind-test-"));
  directories.push(directory);
  const bin = join(directory, "bin");
  mkdirSync(bin);
  const log = join(directory, "calls");
  const kubeconfig = join(directory, "kubeconfig");
  const certificates = join(directory, "certs");
  const authority = join(directory, "ca");
  mkdirSync(certificates);
  mkdirSync(authority);
  writeFileSync(join(certificates, "entra-local.pem"), "test-only certificate");
  writeFileSync(join(certificates, "entra-local-key.pem"), "test-only private key");
  writeFileSync(join(authority, "rootCA.pem"), "test-only public CA");
  if (options.kubeconfigExists) writeFileSync(kubeconfig, "keep-existing");
  for (const tool of ["kind", "kubectl", "helm", "docker", "podman", "az", "gh", "mkcert", "openssl", "lsof"]) {
    writeFileSync(join(bin, tool), `#!/usr/bin/env bash
set -eu
tool="$(basename "$0")"
printf '%s %s\\n' "$tool" "$*" >> "$TEST_LOG"
case "$tool $*" in
  "kind get clusters") [ "$TEST_CLUSTER_EXISTS" != true ] || echo scope-test ;;
  "kind get kubeconfig"*) printf 'kind-managed-config\\n' ;;
  "kind create cluster"*)
    cat > "$TEST_LOG.kind-config"
    [ "$TEST_FAIL_CREATE" != true ] || exit 42 ;;
  "lsof "*)
    case "$*" in *":$TEST_BUSY_PORT "*) echo "kubectl 1 user TCP 127.0.0.1:$TEST_BUSY_PORT (LISTEN)" ;; *) exit 1 ;; esac ;;
  "docker port "*|"podman port "*)
    case "$TEST_HOST_PORTS:$*" in
      none:*) echo "no public port published" >&2; exit 1 ;;
      loopback:*30100/tcp) echo 127.0.0.1:5100 ;;
      loopback:*30101/tcp) echo 127.0.0.1:3100 ;;
      loopback:*30443/tcp) echo 127.0.0.1:8443 ;;
      public:*30100/tcp) echo 0.0.0.0:5100 ;;
      public:*30101/tcp) echo 0.0.0.0:3100 ;;
      public:*30443/tcp) echo 0.0.0.0:8443 ;;
    esac ;;
  "kubectl --kubeconfig /dev/stdin "*)
    cat >/dev/null
    printf 'https://127.0.0.1:12345\\nkind-ca' ;;
  "kubectl "*" config view "*)
    if [ "$TEST_KUBECONFIG_MATCHES" = true ]; then
      printf 'https://127.0.0.1:12345\\nkind-ca'
    else
      printf 'https://other-cluster.invalid\\nother-ca'
    fi ;;
  "kubectl "*" get jobs "*) printf '%s' "$TEST_ACTIVE_MIGRATION" ;;
  "kubectl "*" get deployment scope-gateway "*) [ "$TEST_PREVIOUS_FULL" != true ] || printf deployment.apps/scope-gateway ;;
  "kubectl "*" get deployment scope-entra-local "*) [ "$TEST_PREVIOUS_AUTH" != true ] || printf deployment.apps/scope-entra-local ;;
  "kubectl "*jsonpath*) printf arm64 ;;
  "docker image inspect"*|"podman image inspect"*) printf '%s' "$TEST_IMAGE_ARCH" ;;
  "mkcert -CAROOT") printf '%s' "$TEST_CA_DIR" ;;
  "openssl "*-fingerprint*) printf 'sha256 Fingerprint=TEST-CERT\\n' ;;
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
      TEST_KUBECONFIG_MATCHES: String(options.kubeconfigMatches ?? true),
      TEST_ACTIVE_MIGRATION: options.activeMigration ?? "",
      TEST_PREVIOUS_FULL: String(options.previouslyFull ?? false),
      TEST_PREVIOUS_AUTH: String(options.previouslyAuthenticated ?? false),
      TEST_BUSY_PORT: options.busyPort ?? "none",
      TEST_HOST_PORTS: options.hostPorts ?? "none",
      DEV_CERT_DIR: certificates,
      TEST_CA_DIR: authority,
      // These must not influence the explicit per-command cluster context.
      KUBECONFIG: join(directory, "someone-elses-config"),
      KIND_EXPERIMENTAL_PROVIDER: "someone-elses-provider",
    },
  });
  const kindConfig = `${log}.kind-config`;
  return {
    ...result,
    calls: existsSync(log) ? readFileSync(log, "utf8") : "",
    kindConfig: existsSync(kindConfig) ? readFileSync(kindConfig, "utf8") : "",
    kubeconfig,
  };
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
    ["--npm-registry", "http://packages.example.test/npm"],
    ["--npm-registry", "https://user:password@packages.example.test/npm"],
    ["--npm-registry", "https://packages.example.test/npm?token=example"],
    ["--npm-registry", "https:///missing-host"],
    ["--name"],
  ])("rejects unsafe/malformed arguments %j before any runtime call", (...args) => {
    const result = run({ args });
    expect(result.status).toBe(1);
    expect(result.calls).toBe("");
  });

  it.each(["docker", "podman"])("builds and loads native-architecture local images with %s and pins all cluster operations", (provider) => {
    const result = run({ args: ["--provider", provider] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toContain(`kind create cluster --name scope-test --kubeconfig ${result.kubeconfig} --config=- --wait 120s`);
    const builds = result.calls.split("\n").filter((line) => line.startsWith(`${provider} build `));
    expect(builds).toHaveLength(7);
    expect(builds.every((line) => line.includes("--platform linux/arm64"))).toBe(true);
    expect(builds.every((line) => line.includes("--build-arg NPM_CONFIG_REGISTRY=https://registry.npmjs.org "))).toBe(true);
    expect(builds[0]).toContain("--target builder");
    expect(builds[0]).toContain("localhost/scope/scope-api:builder-kind-test");
    expect(builds.some((line) => line.includes("/apps/workers/report-generator/Dockerfile"))).toBe(true);
    expect(result.calls).toContain("kind load docker-image --name scope-test localhost/scope/scope-api:builder-kind-test");
    expect(result.calls.split("\n").filter(line => line.startsWith("kind load docker-image"))).toHaveLength(7);
    for (const line of result.calls.split("\n").filter((line) => line.startsWith("kubectl "))) {
      expect(line).toContain(`--kubeconfig ${result.kubeconfig} --context kind-scope-test`);
      expect(line).not.toContain("config use-context");
    }
    expect(result.calls).toContain(`--kubeconfig ${result.kubeconfig} --kube-context kind-scope-test`);
    expect(result.calls).toContain("--namespace scope-local --create-namespace");
    expect(result.calls).toContain("--reset-then-reuse-values");
    // The chart ships one values.yaml: the local profile is passed as --set flags.
    expect(result.calls).toContain("--set local.enabled=true --set local.nodePorts.enabled=true --set-string global.namespace=scope-local --set-string global.imageRegistry=localhost/scope");
    expect(result.calls).toContain("--set-string global.imageTag=kind-test --wait --wait-for-jobs");
    expect(result.calls).not.toMatch(/helm upgrade[^\n]* (-f|--values) /);
    expect(result.calls).not.toMatch(/gateway\.enabled|local\.entra\.enabled/);
    expect(result.calls).not.toMatch(/(^|\n)(az|gh) |push|delete|prune|system connection default/);
  });

  it("can load previously built images without invoking a build", () => {
    const result = run({ args: ["--skip-build"] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).not.toContain("docker build ");
    expect(result.calls).toContain("kind load docker-image");
  });

  it("uses an explicitly supplied HTTPS npm mirror for every build without changing the OSS default", () => {
    const result = run({ args: ["--npm-registry", "https://packages.example.test/npm/"] });
    expect(result.status, result.stderr).toBe(0);
    const builds = result.calls.split("\n").filter((line) => line.startsWith("docker build "));
    expect(builds).toHaveLength(7);
    expect(builds.every((line) => line.includes("--build-arg NPM_CONFIG_REGISTRY=https://packages.example.test/npm "))).toBe(true);
    expect(result.calls).not.toContain("npm config set");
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

  it("only reuses an existing cluster with explicit opt-in and its matching kubeconfig", () => {
    const result = run({
      args: ["--reuse-cluster"], clusterExists: true, kubeconfigExists: true,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toContain("kind get kubeconfig --name scope-test");
    expect(result.calls).toContain(`kubectl --kubeconfig ${result.kubeconfig} --context kind-scope-test config view --raw --minify`);
    expect(result.calls).toContain("wait --for=condition=Ready nodes --all --timeout=120s");
    expect(result.calls).not.toContain("kind create");
    expect(result.calls).toContain("kind load docker-image --name scope-test");
    expect(result.calls).toContain("helm upgrade --install scope");
    expect(result.calls).toContain("--reset-then-reuse-values");
    expect(readFileSync(result.kubeconfig, "utf8")).toBe("keep-existing");
    expect(result.calls).not.toMatch(/config use-context|push|delete|prune|system connection default/);
  });

  it("refuses reuse with a missing kubeconfig before any runtime call", () => {
    const result = run({ args: ["--reuse-cluster"], clusterExists: true });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("requires an existing readable");
    expect(result.calls).toBe("");
  });

  it("refuses reuse when the cluster does not exist rather than creating one", () => {
    const result = run({ args: ["--reuse-cluster"], kubeconfigExists: true });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("requires an existing Kind cluster");
    expect(result.calls).toBe("kind get clusters\n");
  });

  it("rejects a mismatched kubeconfig before building or changing the cluster", () => {
    const result = run({
      args: ["--reuse-cluster"], clusterExists: true, kubeconfigExists: true, kubeconfigMatches: false,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("kubeconfig does not match Kind cluster");
    expect(result.calls).not.toMatch(/kind create|kind load| build |helm upgrade|wait --for/);
    expect(readFileSync(result.kubeconfig, "utf8")).toBe("keep-existing");
  });

  it("does not start another migration while an earlier Job is active", () => {
    const result = run({
      args: ["--reuse-cluster", "--skip-build"], clusterExists: true, kubeconfigExists: true,
      activeMigration: "scope-db-migrate-previous",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("migration Job still active: scope-db-migrate-previous");
    expect(result.calls).not.toContain("helm upgrade");
    expect(result.calls).not.toContain("delete ");
  });

  it("builds and enables the full local Linux pipeline without Azure or account credentials", () => {
    const result = run({ args: ["--full", "--npm-registry", "https://packages.example.test/npm"] });
    expect(result.status, result.stderr).toBe(0);
    const builds = result.calls.split("\n").filter((line) => line.startsWith("docker build "));
    expect(builds).toHaveLength(14);
    expect(result.calls.split("\n").filter(line => line.startsWith("kind load docker-image"))).toHaveLength(14);
    expect(builds.filter(line => line.includes("NPM_CONFIG_REGISTRY=https://packages.example.test/npm "))).toHaveLength(12);
    expect(builds.find(line => line.includes("/apps/workers/coder-acp-copilot/Dockerfile"))).toContain("--build-arg COPILOT_CLI_VERSION=");
    expect(builds.find(line => line.includes("/apps/workers/coder-acp-claude-code/Dockerfile"))).toContain("--build-arg CLAUDE_AGENT_SDK_VERSION=");
    expect(builds.find(line => line.includes("/apps/gateway/Dockerfile"))).toContain("--build-arg CARGO_BUILD_JOBS=2");
    for (const flag of [
      "--set gateway.enabled=true", "--set workers.postProcessor.enabled=true",
      "--set modelScanners.copilot.enabled=true", "--set modelScanners.anthropic.enabled=true",
      "--set local.entra.enabled=true", "--set portal.authEnabled=true",
      "--set-string local.entra.image.registry=localhost/scope --set-string local.entra.image.repository=scope-entra-local --set-string local.entra.image.tag=kind-test",
      "--set-string local.entra.certRevision=TEST-CERT",
    ]) expect(result.calls).toContain(flag);
    expect(result.calls).not.toMatch(/helm upgrade[^\n]* (-f|--values) /);
    expect(builds.find(line => line.includes("/apps/portal/Dockerfile"))).toContain("--build-arg VITE_AUTH_CACHE_LOCATION=sessionStorage");
    // The emulator wrapper lives with the helper, outside the packaged chart.
    expect(builds.find(line => line.includes("/scripts/kind/Dockerfile.entra-local"))).toMatch(/\/scripts\/kind$/);
    expect(result.calls).toContain("create secret tls scope-entra-tls");
    expect(result.calls).toContain("create configmap scope-entra-ca");
    expect(result.calls).toContain("workers.coderAcpCopilot.agentVersion=copilot-");
    expect(result.calls).toContain("exec -i deploy/scope-coder-acp-copilot -- env SCOPE_LOCAL_IMAGE_TAG=kind-test node -");
    expect(result.calls).toContain("exec -i deploy/scope-coder-acp-claude-code -- env SCOPE_LOCAL_IMAGE_TAG=kind-test node -");
    expect(result.calls).not.toMatch(/(^|\n)(az|gh) |push|delete|prune|system connection default/);
    expect(result.stdout).toContain("suspended until you register your provider keys");
  });

  it("preserves a full local deployment on a later invocation without --full", () => {
    const result = run({
      args: ["--reuse-cluster", "--skip-build"], clusterExists: true, kubeconfigExists: true,
      previouslyFull: true,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Preserving the existing full local pipeline");
    expect(result.calls).toContain("--set gateway.enabled=true");
    expect(result.calls).toContain("localhost/scope/scope-gateway:kind-test");
    expect(result.calls).toContain("exec -i deploy/scope-coder-acp-copilot");
  });

  it("preserves local Entra sign-in on an authenticated core deployment", () => {
    const result = run({
      args: ["--reuse-cluster", "--skip-build"], clusterExists: true, kubeconfigExists: true,
      previouslyAuthenticated: true,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toContain("--set local.entra.enabled=true");
    expect(result.calls).not.toContain("gateway.enabled");
    expect(result.calls).toContain("localhost/scope/scope-entra-local:kind-test");
    expect(result.stdout).toContain("svc/entra-local 8443:8443");
  });

  it("publishes loopback-only node ports on a new cluster instead of requiring port-forwards", () => {
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(parseYaml(result.kindConfig)).toEqual({
      kind: "Cluster",
      apiVersion: "kind.x-k8s.io/v1alpha4",
      nodes: [{
        role: "control-plane",
        extraPortMappings: [[30100, 5100], [30101, 3100], [30443, 8443]].map(([containerPort, hostPort]) => (
          { containerPort, hostPort, listenAddress: "127.0.0.1", protocol: "TCP" }
        )),
      }],
    });
    expect(result.calls).toContain("--set local.nodePorts.portal=30100 --set local.nodePorts.api=30101 --set local.nodePorts.entra=30443");
    expect(result.stdout).toContain("stable loopback URLs");
    expect(result.stdout).not.toContain("port-forward --address");
  });

  it("refuses to create a cluster while one of its loopback host ports is in use", () => {
    const result = run({ busyPort: "8443" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("host port 8443 is already in use");
    expect(result.calls).not.toMatch(/kind create| build |helm /);
  });

  it.each([
    ["loopback", "true"],
    ["public", "false"],
    ["none", "false"],
  ] as const)("on reuse, enables node ports only for this helper's loopback mappings (%s)", (hostPorts, enabled) => {
    const result = run({
      args: ["--reuse-cluster", "--skip-build"], clusterExists: true, kubeconfigExists: true, hostPorts,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toContain("docker port scope-test-control-plane 30100/tcp");
    expect(result.calls).toContain(`--set local.nodePorts.enabled=${enabled}`);
    expect(result.calls.includes("local.nodePorts.portal=")).toBe(enabled === "true");
    expect(result.stdout.includes("port-forward --address 127.0.0.1 svc/scope-portal 5100:80")).toBe(enabled === "false");
  });
});
