// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

interface Probe {
  exec?: { command: string[] };
  httpGet?: { path: string; port: string | number };
  timeoutSeconds?: number;
  periodSeconds?: number;
  failureThreshold?: number;
}

interface Container {
  name: string;
  image: string;
  command?: string[];
  args?: string[];
  restartPolicy?: string;
  env?: { name: string; value: string }[];
  volumeMounts?: { name: string; mountPath: string }[];
  startupProbe?: Probe;
  readinessProbe?: Probe;
  livenessProbe?: Probe;
}

interface PodSpec {
  serviceAccountName: string;
  initContainers?: Container[];
  containers: Container[];
  volumes?: { name: string; emptyDir?: object; csi?: object }[];
}

interface Manifest {
  kind: string;
  metadata: { name: string; namespace: string; annotations?: Record<string, string> };
  spec?: {
    strategy?: { rollingUpdate?: { maxUnavailable?: number | string } };
    template?: { spec: PodSpec };
  };
}

const { parseAllDocuments }: {
  parseAllDocuments: (source: string) => { toJSON: () => Manifest }[];
} = createRequire(resolve("packages/shared/package.json"))("yaml");

const helmVersion = spawnSync("helm", ["version", "--short"], { encoding: "utf8" });
const helmMissing = Boolean(
  helmVersion.error && "code" in helmVersion.error && helmVersion.error.code === "ENOENT",
);
if (!helmMissing && helmVersion.status !== 0) {
  throw helmVersion.error ?? new Error(helmVersion.stderr);
}

/** Renders the chart as release "scope" with the shared test values plus `overrides`. */
function render(...overrides: string[]): Manifest[] {
  return renderRelease("scope", ...overrides);
}

/**
 * Renders the chart with `helm template` under a given release name.
 * @param release Helm release name; drives resource-name prefixes.
 * @param overrides Extra `helm template` arguments, e.g. `--set` pairs.
 */
function renderRelease(release: string, ...overrides: string[]): Manifest[] {
  const result = spawnSync("helm", [
    "template", release, "deploy/helm/scope", "--namespace", "scope-benchmarks",
    "--set", "global.namespace=scope-benchmarks",
    "--set", "global.imageTag=app-revision",
    "--set", "azure.workloadIdentityClientId=test-backend",
    "--set", "azure.workerWorkloadIdentityClientId=test-worker",
    "--set", "azure.keyVaultName=test-vault",
    "--set", "azure.keyVaultUri=https://test-vault.vault.azure.net/",
    "--set", "azure.redisHostName=redis.example.test",
    "--set", "azure.tenantId=test-tenant",
    "--set", "workers.coderAcpCopilot.enabled=true",
    "--set", "workers.coderAcpClaudeCode.enabled=true",
    ...overrides,
  ], { encoding: "utf8" });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return parseAllDocuments(result.stdout).map((document) => document.toJSON());
}

function pod(manifests: Manifest[], component: string): PodSpec {
  const spec = manifests.find((manifest) =>
    manifest.kind === "Deployment" && manifest.metadata.name === `scope-${component}`,
  )?.spec?.template?.spec;
  if (!spec) throw new Error(`Missing Deployment for ${component}`);
  return spec;
}

/** Returns the chart's only Job (db-migrate), failing if it renders zero or several. */
function migrationJob(manifests: Manifest[]): Manifest {
  const jobs = manifests.filter((manifest) => manifest.kind === "Job");
  expect(jobs).toHaveLength(1);
  return jobs[0];
}

describe.skipIf(helmMissing)("Scope Helm API migration readiness (requires helm on PATH)", () => {
  let manifests: Manifest[];
  beforeAll(() => { manifests = render(); });

  it("gates API traffic on required migrations, keeps old pods serving, and leaves liveness on /health", () => {
    const api = pod(manifests, "api").containers[0];
    expect(api.readinessProbe?.httpGet).toEqual({ path: "/ready", port: "http" });
    expect(api.readinessProbe?.timeoutSeconds).toBeGreaterThan(1);
    expect(api.livenessProbe?.httpGet).toEqual({ path: "/health", port: "http" });
    const deployment = manifests.find((manifest) =>
      manifest.kind === "Deployment" && manifest.metadata.name === "scope-api",
    );
    expect(deployment?.spec?.strategy?.rollingUpdate?.maxUnavailable).toBe(0);
  });

  it("migrates in a regular release Job applied with its identity and CSI prerequisites", () => {
    // Pre-* hooks run before the ServiceAccount/SecretProviderClass exist and
    // post-* hooks only after `helm --wait`; `--no-hooks` renders only regular
    // release resources, which must include the Job.
    expect(manifests.filter((manifest) =>
      Object.keys(manifest.metadata.annotations ?? {}).some((key) => key.startsWith("helm.sh/hook")),
    )).toEqual([]);
    const release = render("--no-hooks");
    const spec = migrationJob(release).spec?.template?.spec;
    expect(spec?.serviceAccountName).toBe("scope-workload-identity");
    expect(spec?.containers[0].image).toBe("ghcr.io/microsoft/scope-api:builder-app-revision");
    expect(spec?.volumes).toEqual([{
      name: "kv-secrets",
      csi: {
        driver: "secrets-store.csi.k8s.io",
        readOnly: true,
        volumeAttributes: { secretProviderClass: "scope-azure-kv" },
      },
    }]);
    expect(release.map(({ kind, metadata }) => `${kind}/${metadata.name}`)).toEqual(
      expect.arrayContaining(["ServiceAccount/scope-workload-identity", "SecretProviderClass/scope-azure-kv"]),
    );
  });

  it("renames the Job only when its spec changes, so unchanged retries reuse it", () => {
    const name = migrationJob(manifests).metadata.name;
    expect(name).toMatch(/^scope-db-migrate-[a-f0-9]{10}$/);
    // A stable name lets Helm keep (and wait on) a still-running Job instead of
    // starting a concurrent, unlocked migration run.
    const unrelated = render("--set", "api.replicas=3", "--set", "workers.coderAcpCopilot.enabled=false");
    expect(migrationJob(unrelated).metadata.name).toBe(name);
    // Job pod templates are immutable, so a new image must render a new Job.
    expect(migrationJob(render("--set", "global.imageTag=next-revision")).metadata.name).not.toBe(name);
  });

  // Job names must be DNS subdomains of at most 63 characters; truncation must
  // keep the hash and not end a label with "-" or ".".
  for (const [label, release] of [
    ["the longest release name", "r".repeat(53)],
    ["a release name truncated at a dot", `${"r".repeat(40)}.test`],
  ]) {
    it(`keeps the spec hash in a valid Job name for ${label}`, () => {
      const name = migrationJob(renderRelease(release)).metadata.name;
      expect(name.length).toBeLessThanOrEqual(63);
      expect(name).toMatch(/-db-migrate-[a-f0-9]{10}$/);
      for (const dnsLabel of name.split(".")) {
        expect(dnsLabel).toMatch(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
      }
    });
  }

  it("omits the Job when disabled without relaxing API readiness", () => {
    const disabled = render("--set", "jobs.dbMigrate.enabled=false");
    expect(disabled.some((manifest) => manifest.kind === "Job")).toBe(false);
    expect(pod(disabled, "api").containers[0].readinessProbe?.httpGet?.path).toBe("/ready");
  });
});

describe.skipIf(helmMissing)("Scope Helm worker sidecars (requires helm on PATH)", () => {
  let manifests: Manifest[];
  beforeAll(() => { manifests = render(); });

  it("keeps all resources in the custom namespace without changing application image tags", () => {
    expect(manifests.every((manifest) => manifest.metadata.namespace === "scope-benchmarks")).toBe(true);
    expect(pod(manifests, "api").containers[0].image).toBe("ghcr.io/microsoft/scope-api:app-revision");
  });

  for (const [component, key] of [
    ["coder-acp-copilot", "coderAcpCopilot"],
    ["coder-acp-claude-code", "coderAcpClaudeCode"],
  ]) {
    it(`${component} binds the digest-pinned stdio gateway only to pod loopback`, () => {
      const spec = pod(manifests, component);
      const gateway = spec.initContainers?.find((container) => container.name === "mcp-gateway");
      expect(gateway?.image).toMatch(/^ghcr\.io\/mcpjungle\/mcpjungle@sha256:[a-f0-9]{64}$/);
      expect(gateway?.command).toEqual(["/mcpjungle"]);
      expect(gateway?.args).toEqual(["start", "--host", "127.0.0.1", "--port", "8080"]);
      expect(spec.containers[0].env).toContainEqual({
        name: "MCP_GATEWAY_URL", value: "http://127.0.0.1:8080",
      });
      expect(spec.serviceAccountName).toBe("scope-worker-workload-identity");
      expect(spec.volumes).toEqual([{ name: "workspace", emptyDir: {} }]);
      for (const container of [gateway, spec.containers[0]]) {
        expect(container?.volumeMounts).toEqual([{ name: "workspace", mountPath: "/workspace" }]);
      }
    });

    it(`${component} gates native-sidecar startup on an in-container loopback health probe`, () => {
      const gateway = pod(manifests, component).initContainers?.[0];
      expect(gateway?.restartPolicy).toBe("Always");
      expect(gateway?.startupProbe).toBeDefined();
      expect(gateway?.readinessProbe).toBeDefined();
      for (const probe of [gateway?.startupProbe, gateway?.readinessProbe]) {
        expect(probe?.exec?.command).toEqual([
          "curl", "--fail", "--silent", "--show-error", "--max-time", "2",
          "http://127.0.0.1:8080/health",
        ]);
        expect(probe).not.toHaveProperty("httpGet");
        expect(probe).not.toHaveProperty("tcpSocket");
        expect(probe?.timeoutSeconds).toBeGreaterThan(2);
        expect(probe?.periodSeconds).toBeGreaterThan(0);
        expect(probe?.failureThreshold).toBeGreaterThan(1);
      }
    });

    it(`${component} still supports disabling the MCP sidecar`, () => {
      const spec = pod(render("--set", `workers.${key}.mcpGateway.enabled=false`), component);
      expect(spec.initContainers).toBeUndefined();
      expect(spec.containers[0].env?.some((entry) => entry.name === "MCP_GATEWAY_URL")).toBe(false);
    });
  }
});
