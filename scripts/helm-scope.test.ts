// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
  imagePullPolicy?: string;
  command?: string[];
  args?: string[];
  restartPolicy?: string;
  ports?: { name: string; containerPort: number }[];
  env?: { name: string; value: string }[];
  envFrom?: { secretRef?: { name: string }; configMapRef?: { name: string } }[];
  volumeMounts?: { name: string; mountPath: string }[];
  startupProbe?: Probe;
  readinessProbe?: Probe;
  livenessProbe?: Probe;
}

interface PodSpec {
  serviceAccountName: string;
  automountServiceAccountToken?: boolean;
  imagePullSecrets?: { name: string }[];
  initContainers?: Container[];
  containers: Container[];
  volumes?: { name: string; emptyDir?: object; csi?: object; configMap?: { name: string }; persistentVolumeClaim?: { claimName: string } }[];
}

/** A pod template: Deployment/Job `spec.template`, or a CronJob's `jobTemplate.spec.template`. */
interface PodTemplate {
  metadata?: { annotations?: Record<string, string>; labels?: Record<string, string> };
  spec: PodSpec;
}

/** An Ingress path's backend: a Service and one of its ports. */
interface IngressBackend {
  service: { name: string; port: { number: number } };
}

interface Manifest {
  kind: string;
  metadata: { name: string; namespace: string; annotations?: Record<string, string>; labels?: Record<string, string> };
  automountServiceAccountToken?: boolean;
  /** ConfigMap entries. */
  data?: Record<string, string>;
  stringData?: Record<string, string>;
  spec?: {
    suspend?: boolean;
    strategy?: { rollingUpdate?: { maxUnavailable?: number | string } };
    template?: PodTemplate;
    /** CronJob schedule template. */
    jobTemplate?: { spec: { template: PodTemplate } };
    /** Service ports; `targetPort` names a container port. */
    ports?: { name: string; port: number; targetPort: string | number; nodePort?: number }[];
    /** Service type; omitted means ClusterIP. */
    type?: string;
    /** Ingress rules. */
    rules?: { http: { paths: { backend: IngressBackend }[] } }[];
  };
}

/** Ports apps/portal/nginx.conf bakes into the portal image, which the chart must honor. */
interface NginxContract {
  /** Port nginx listens on inside the portal container. */
  listenPort: number;
  /** Service name every API `proxy_pass` targets. */
  apiHost: string;
  /** Service port every API `proxy_pass` targets. */
  apiPort: number;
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

/** Azure test values: the deploy/azure outputs every Azure-mode render requires. */
const AZURE_VALUES = [
  "--namespace", "scope-benchmarks",
  "--set", "global.namespace=scope-benchmarks",
  "--set", "global.imageTag=app-revision",
  "--set", "azure.workloadIdentityClientId=test-backend",
  "--set", "azure.workerWorkloadIdentityClientId=test-worker",
  "--set", "azure.keyVaultName=test-vault",
  "--set", "azure.keyVaultUri=https://test-vault.vault.azure.net/",
  "--set", "azure.redisHostName=redis.example.test",
  "--set", "azure.tenantId=test-tenant",
];

/** The local profile scripts/kind-up.sh passes with `--set` (the chart ships no overlay files). */
const LOCAL_PROFILE = [
  "--namespace", "scope-local",
  "--set", "local.enabled=true",
  "--set-string", "global.namespace=scope-local",
  "--set-string", "global.imageRegistry=localhost/scope",
  "--set-string", "global.imageTag=kind-dev",
];

/** The local Entra sign-in values scripts/kind-up.sh adds (with its native emulator image). */
const LOCAL_AUTH = [
  "--set", "local.entra.enabled=true", "--set", "portal.authEnabled=true",
  "--set-string", "local.entra.image.registry=localhost/scope",
  "--set-string", "local.entra.image.repository=scope-entra-local",
  "--set-string", "local.entra.image.tag=local",
  "--set-string", "local.entra.certRevision=local-cert",
];

/** The complete Linux pipeline `scripts/kind-up.sh --full` adds on top of LOCAL_PROFILE. */
const LOCAL_FULL = [
  "--set", "workers.coderAcpCopilot.enabled=true", "--set", "workers.coderAcpClaudeCode.enabled=true",
  "--set", "gateway.enabled=true", "--set", "workers.postProcessor.enabled=true",
  "--set", "modelScanners.copilot.enabled=true", "--set", "modelScanners.anthropic.enabled=true",
  ...LOCAL_AUTH,
];

/**
 * Renders the chart with `helm template` under a given release name.
 * @param release Helm release name; drives resource-name prefixes.
 * @param overrides Extra `helm template` arguments, e.g. `--set` pairs.
 */
function renderRelease(release: string, ...overrides: string[]): Manifest[] {
  return template([
    "template", release, "deploy/helm/scope", ...AZURE_VALUES,
    "--set", "workers.coderAcpCopilot.enabled=true",
    "--set", "workers.coderAcpClaudeCode.enabled=true",
    ...overrides,
  ]);
}

/** Renders without any Azure values, proving the local profile is self-contained. */
function renderLocal(release = "scope", ...overrides: string[]): Manifest[] {
  return template(["template", release, "deploy/helm/scope", ...LOCAL_PROFILE, ...overrides]);
}

/** Executes Helm and decodes each rendered Kubernetes resource. */
function template(args: string[]): Manifest[] {
  const result = spawnSync("helm", args, { encoding: "utf8" });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return parseAllDocuments(result.stdout).map((document) => document.toJSON());
}

/** Every pod template a workload renders, keyed by `Kind/name`: Deployments, Jobs and CronJobs. */
function podTemplates(manifests: Manifest[]): [string, PodTemplate][] {
  return manifests.flatMap((manifest): [string, PodTemplate][] => {
    const podTemplate = manifest.spec?.jobTemplate?.spec.template ?? manifest.spec?.template;
    return podTemplate ? [[`${manifest.kind}/${manifest.metadata.name}`, podTemplate]] : [];
  });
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

/**
 * Returns a rendered resource, failing if it is missing.
 * @param kind Kubernetes kind, e.g. `Service`.
 * @param name Exact `metadata.name`, including any release prefix.
 */
function resource(manifests: Manifest[], kind: string, name: string): Manifest {
  const manifest = manifests.find((candidate) => candidate.kind === kind && candidate.metadata.name === name);
  if (!manifest) throw new Error(`Missing ${kind}/${name}`);
  return manifest;
}

/** Returns the Service backend of a single-path Ingress. */
function ingressBackend(manifests: Manifest[], name: string): IngressBackend["service"] | undefined {
  return resource(manifests, "Ingress", name).spec?.rules?.[0]?.http.paths[0]?.backend.service;
}

/** Reads the listen port and API upstream from the portal's nginx.conf, failing unless each is unique. */
function nginxContract(): NginxContract {
  const config = readFileSync("apps/portal/nginx.conf", "utf8");

  // A single listen port, which the chart can't change.
  const listenPorts = [...new Set([...config.matchAll(/^\s*listen\s+(\S+?)\s*;/gm)].map((match) => match[1]))];
  expect(listenPorts).toEqual([expect.stringMatching(/^\d+$/)]);

  // Every API route proxies to the same fixed host:port.
  const upstreams = [...new Set([...config.matchAll(/^\s*proxy_pass\s+(\S+?)\s*;/gm)].map((match) => match[1]))];
  expect(upstreams).toEqual([expect.stringMatching(/^http:\/\/[a-z0-9-]+:\d+$/)]);
  const [apiHost, apiPort] = upstreams[0].slice("http://".length).split(":");

  return { listenPort: Number(listenPorts[0]), apiHost, apiPort: Number(apiPort) };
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

// The portal image's nginx.conf fixes both its own listen port and the API
// upstream, so each port value may only move the other side of its Service.
describe.skipIf(helmMissing)("Scope Helm port overrides (requires helm on PATH)", () => {
  let nginx: NginxContract;
  beforeAll(() => { nginx = nginxContract(); });

  it("serves portal.port from the Service and ingress while the container keeps nginx's listen port", () => {
    const manifests = render(
      "--set", "portal.port=8081",
      "--set", "portal.ingress.enabled=true", "--set", "portal.ingress.host=portal.example.test",
    );

    // The container and its probes stay where nginx listens.
    const portal = pod(manifests, "portal").containers[0];
    expect(portal.ports).toEqual([{ name: "http", containerPort: nginx.listenPort }]);
    expect(portal.readinessProbe?.httpGet?.port).toBe("http");
    expect(portal.livenessProbe?.httpGet?.port).toBe("http");

    // Clients reach it on portal.port.
    expect(resource(manifests, "Service", "scope-portal").spec?.ports).toEqual([
      { name: "http", port: 8081, targetPort: "http" },
    ]);
    expect(ingressBackend(manifests, "scope-portal")).toEqual({ name: "scope-portal", port: { number: 8081 } });
  });

  it("runs the API on api.port behind the Service address the portal's nginx proxies to", () => {
    const manifests = render(
      "--set", "api.port=8080",
      "--set", "api.ingress.enabled=true", "--set", "api.ingress.host=api.example.test",
    );

    // The API listens on PORT, so its container follows api.port.
    const api = pod(manifests, "api").containers[0];
    expect(api.ports).toEqual([{ name: "http", containerPort: 8080 }]);
    expect(api.env).toContainEqual({ name: "PORT", value: "8080" });

    // The Service keeps nginx's upstream address, and the ingress and every
    // in-cluster client reach the API through it.
    expect(resource(manifests, "Service", nginx.apiHost).spec?.ports).toEqual([
      { name: "http", port: nginx.apiPort, targetPort: "http" },
    ]);
    expect(ingressBackend(manifests, "scope-api")).toEqual({ name: nginx.apiHost, port: { number: nginx.apiPort } });
    const apiUrl = `http://${nginx.apiHost}:${nginx.apiPort}`;
    expect(resource(manifests, "ConfigMap", "scope-common-env").data?.SCOPE_MT_API_URL).toBe(apiUrl);
    expect(pod(manifests, "judge").containers[0].env).toContainEqual({ name: "CRITERIA_API_URL", value: apiUrl });
  });
});

describe.skipIf(helmMissing)("Scope Helm local Kind profile (requires helm on PATH)", () => {
  it("starts all default core services and four pinned emulators without Azure configuration", () => {
    const manifests = renderLocal();
    expect(manifests.filter(({ kind }) => kind === "Deployment").map(({ metadata }) => metadata.name).sort()).toEqual([
      "scope-api", "scope-azurite", "scope-judge", "scope-lowkey-vault", "scope-mongodb",
      "scope-portal", "scope-redis", "scope-report-generator", "scope-scheduler", "scope-token-manager",
    ]);
    expect(manifests.every(({ metadata }) => metadata.namespace === "scope-local")).toBe(true);
    expect(manifests.some(({ kind }) => kind === "SecretProviderClass")).toBe(false);
    expect(JSON.stringify(manifests)).not.toMatch(/azure\.workload\.identity|secrets-store\.csi|vault\.azure\.net|azurecr\.io/);
    expect(pod(manifests, "api").containers[0].readinessProbe?.httpGet?.path).toBe("/ready");
    expect(migrationJob(manifests).spec?.template?.spec?.containers[0].image).toBe("localhost/scope/scope-api:builder-kind-dev");
    // Third-party images keep their own registries and quoted tags (an unquoted 7.0 would render "mongo:7").
    expect(Object.fromEntries(["mongodb", "redis", "azurite", "lowkey-vault"].map((component) =>
      [component, pod(manifests, component).containers[0].image]))).toEqual({
      mongodb: "docker.io/library/mongo:7.0",
      redis: "docker.io/library/redis:7.4.2-alpine",
      azurite: "mcr.microsoft.com/azure-storage/azurite:3.29.0",
      "lowkey-vault": "docker.io/nagyesta/lowkey-vault:7.2.0-ubi10-minimal",
    });
  });

  it("follows the chart's per-component conventions in Azure and local mode", () => {
    const pullSettings = ["--set", "global.imagePullPolicy=Always", "--set", "global.imagePullSecrets[0].name=regcred"];
    for (const manifests of [
      render(...pullSettings, "--set", "workers.postProcessor.enabled=true",
        "--set", "modelScanners.copilot.enabled=true", "--set", "modelScanners.anthropic.enabled=true"),
      renderLocal("scope", ...LOCAL_FULL, ...pullSettings),
    ]) {
      // Only shared resources (ConfigMap, Secret, ServiceAccounts, SecretProviderClass) span components.
      for (const { kind, metadata } of manifests.filter(({ kind }) =>
        ["Deployment", "Service", "Job", "CronJob", "PersistentVolumeClaim", "Ingress"].includes(kind))) {
        expect(metadata.labels?.["app.kubernetes.io/component"], `${kind}/${metadata.name}`).toBeTruthy();
      }
      for (const [workload, { spec }] of podTemplates(manifests)) {
        expect(spec.imagePullSecrets, workload).toEqual([{ name: "regcred" }]);
        for (const container of [...spec.initContainers ?? [], ...spec.containers]) {
          expect(container.imagePullPolicy, `${workload}/${container.name}`).toBe("Always");
        }
      }
    }
  });

  it("shares one local DB/credential Secret across migrations and every backend, including opt-in workers", () => {
    const manifests = renderLocal("scope",
      "--set", "workers.coderAcpCopilot.enabled=true", "--set", "workers.coderAcpClaudeCode.enabled=true",
      "--set", "local.database=isolated-db", "--set", "secrets.k8sSecretName=local-connections",
    );
    const secret = resource(manifests, "Secret", "local-connections").stringData;
    expect(secret).toMatchObject({
      MONGO_CONNECTION_STRING: "mongodb://scope-mongodb:27017",
      MONGO_DATABASE: "isolated-db", REDIS_PASSWORD: "",
    });
    expect(secret?.STORAGE_CONNECTION_STRING).toContain("QueueEndpoint=http://scope-azurite:10001/devstoreaccount1;");
    expect(secret?.STORAGE_CONNECTION_STRING).toContain("BlobEndpoint=http://scope-azurite:10000/devstoreaccount1;");
    expect(secret).not.toHaveProperty("GITHUB_TOKEN");
    expect(secret).not.toHaveProperty("ANTHROPIC_API_KEY");

    for (const component of ["api", "judge", "scheduler", "token-manager", "report-generator", "coder-acp-copilot", "coder-acp-claude-code"]) {
      const spec = pod(manifests, component);
      expect(spec.containers[0].envFrom).toContainEqual({ secretRef: { name: "local-connections" } });
      expect(spec.containers[0].envFrom).toContainEqual({ configMapRef: { name: "scope-common-env" } });
      expect(spec.volumes?.some((volume) => volume.csi)).not.toBe(true);
      expect(spec.serviceAccountName).toBe(component.startsWith("coder-") ? "scope-local-worker" : "scope-local");
    }
    expect(migrationJob(manifests).spec?.template?.spec?.containers[0].envFrom).toEqual([
      { secretRef: { name: "local-connections" } },
    ]);
    for (const account of manifests.filter(({ kind }) => kind === "ServiceAccount")) {
      expect(account.automountServiceAccountToken).toBe(false);
      expect(account.metadata.annotations).toBeUndefined();
    }
    expect(resource(manifests, "ConfigMap", "scope-common-env").data).toMatchObject({
      REDIS_HOST: "scope-redis", REDIS_PORT: "6379", REDIS_TLS: "false",
      AZURE_STORAGE_ACCOUNT_NAME: "devstoreaccount1",
      TOKEN_MANAGER_URL: "http://scope-token-manager:80",
      JUDGE_SERVICE_URL: "http://scope-judge:80", SCOPE_MT_API_URL: "http://api:80",
    });
  });

  it("confines mock identity and TLS relaxation to token-manager and matches Lowkey's seeded vault", () => {
    const manifests = renderLocal();
    const common = resource(manifests, "ConfigMap", "scope-common-env").data;
    expect(common).not.toHaveProperty("AZURE_KEYVAULT_URI");
    expect(common).not.toHaveProperty("NODE_TLS_REJECT_UNAUTHORIZED");
    expect(common).not.toHaveProperty("IDENTITY_ENDPOINT");
    const tokenEnv = pod(manifests, "token-manager").containers[0].env;
    expect(tokenEnv).toEqual(expect.arrayContaining([
      { name: "AZURE_KEYVAULT_URI", value: "https://scope-lowkey-vault:8443" },
      { name: "NODE_TLS_REJECT_UNAUTHORIZED", value: "0" },
      { name: "IDENTITY_ENDPOINT", value: "http://scope-lowkey-vault:8080/metadata/identity/oauth2/token" },
      { name: "IDENTITY_HEADER", value: "header" },
      { name: "AZURE_POD_IDENTITY_AUTHORITY_HOST", value: "http://scope-lowkey-vault:8080" },
    ]));
    const seedJson = pod(manifests, "lowkey-vault").containers[0].args?.[0].match(/\{"vaults":.*\}/)?.[0];
    if (!seedJson) throw new Error("Missing Lowkey vault seed");
    const seed: { vaults: { attributes: { baseUri: string } }[] } = JSON.parse(seedJson);
    expect(tokenEnv).toContainEqual({ name: "AZURE_KEYVAULT_URI", value: seed.vaults[0].attributes.baseUri });
    for (const manifest of manifests.filter(({ kind }) => kind === "Deployment")) {
      if (manifest.metadata.name !== "scope-token-manager") {
        expect(manifest.spec?.template?.spec.containers[0].env?.some(({ name }) => name === "NODE_TLS_REJECT_UNAUTHORIZED")).not.toBe(true);
      }
    }
  });

  it("persists Mongo, Azurite and Lowkey state and keeps release-prefixed endpoints consistent", () => {
    const manifests = renderLocal("another");
    const claims = manifests.filter(({ kind }) => kind === "PersistentVolumeClaim").map(({ metadata }) => metadata.name).sort();
    expect(claims).toEqual(["another-azurite", "another-lowkey-vault", "another-mongodb"]);
    for (const component of ["mongodb", "azurite", "lowkey-vault"]) {
      const backing = resource(manifests, "Deployment", `another-${component}`).spec?.template?.spec;
      expect(backing?.volumes).toEqual([{ name: "data", persistentVolumeClaim: { claimName: `another-${component}` } }]);
      expect(resource(manifests, "Service", `another-${component}`)).toBeDefined();
    }
    expect(resource(manifests, "Secret", "scope-secrets").stringData?.MONGO_CONNECTION_STRING).toBe("mongodb://another-mongodb:27017");
    expect(resource(manifests, "ConfigMap", "another-common-env").data?.REDIS_HOST).toBe("another-redis");
    expect(resource(manifests, "Deployment", "another-lowkey-vault").spec?.template?.spec.containers[0].args?.[0]).toContain('"baseUri":"https://another-lowkey-vault:8443"');
  });

  it("rolls every backend and reruns migrations when the local database changes", () => {
    const workerFlags = ["--set", "workers.coderAcpCopilot.enabled=true", "--set", "workers.coderAcpClaudeCode.enabled=true"];
    const original = renderLocal("scope", ...workerFlags);
    const changed = renderLocal("scope", ...workerFlags, "--set", "local.database=another-db");
    expect(migrationJob(changed).metadata.name).not.toBe(migrationJob(original).metadata.name);
    for (const component of ["api", "judge", "scheduler", "token-manager", "report-generator", "coder-acp-copilot", "coder-acp-claude-code"]) {
      expect(resource(changed, "Deployment", `scope-${component}`).spec?.template?.metadata?.annotations).not.toEqual(
        resource(original, "Deployment", `scope-${component}`).spec?.template?.metadata?.annotations,
      );
    }
    expect(migrationJob(renderLocal("scope", ...workerFlags, "--set", "api.replicas=2")).metadata.name).toBe(migrationJob(original).metadata.name);
  });

  it("leaves Azure identities, secret syncing and connection defaults intact when local mode is off", () => {
    const manifests = render();
    expect(manifests.filter(({ kind }) => kind === "Secret")).toEqual([]);
    expect(manifests.filter(({ kind }) => kind === "PersistentVolumeClaim")).toEqual([]);
    expect(resource(manifests, "SecretProviderClass", "scope-azure-kv")).toBeDefined();
    expect(resource(manifests, "ServiceAccount", "scope-workload-identity").metadata.annotations).toEqual({
      "azure.workload.identity/client-id": "test-backend",
    });
    expect(resource(manifests, "ConfigMap", "scope-common-env").data).toMatchObject({
      AZURE_KEYVAULT_URI: "https://test-vault.vault.azure.net/",
      REDIS_HOST: "redis.example.test", REDIS_PORT: "10000", REDIS_TLS: "true",
    });
    expect(pod(manifests, "token-manager").containers[0].env?.some(({ name }) => name === "NODE_TLS_REJECT_UNAUTHORIZED")).toBe(false);
  });

  it("adds the full Linux pipeline using only local infrastructure", () => {
    const manifests = renderLocal("scope", ...LOCAL_FULL);
    for (const component of ["coder-acp-copilot", "coder-acp-claude-code", "gateway", "post-processor"]) {
      expect(pod(manifests, component).serviceAccountName).toMatch(/^scope-local/);
    }
    for (const component of ["coder-acp-copilot", "coder-acp-claude-code"]) {
      expect(pod(manifests, component).containers[0].env).toEqual(expect.arrayContaining([
        { name: "PROXY_BACKEND", value: "gateway" },
        { name: "DEV_PROXY_API_URL", value: "http://scope-gateway:18000" },
      ]));
    }
    const gateway = pod(manifests, "gateway");
    expect(gateway.initContainers?.[0].name).toBe("create-har-container");
    expect(gateway.containers[0].env).toEqual(expect.arrayContaining([
      { name: "AZURE_STORAGE_USE_EMULATOR", value: "true" },
      { name: "BLOB_STORAGE_URL", value: "http://scope-azurite:10000/devstoreaccount1" },
    ]));
    const post = pod(manifests, "post-processor");
    expect(post.initContainers?.[0].command).toEqual(["node", "dist/register-version.js"]);
    expect(post.initContainers?.[0].envFrom).toEqual([{ secretRef: { name: "scope-secrets" } }]);
    for (const provider of ["copilot", "anthropic"]) {
      expect(resource(manifests, "CronJob", `scope-model-scanner-${provider}`).spec?.suspend).toBe(true);
    }
    expect(JSON.stringify(manifests)).not.toMatch(/azure\.workload\.identity|secrets-store\.csi|vault\.azure\.net|azurecr\.io/);
  });

  it("refuses to enable the gateway outside local mode instead of rendering emulator storage", () => {
    const result = spawnSync("helm", ["template", "scope", "deploy/helm/scope", ...AZURE_VALUES, "--set", "gateway.enabled=true"], { encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("gateway.enabled currently requires local.enabled=true");
  });

  it("gives opt-in post-processing and model scanners the same Azure-mode conventions as report-generator", () => {
    const manifests = render("--set", "workers.postProcessor.enabled=true", "--set", "modelScanners.copilot.enabled=true");
    const post = resource(manifests, "Deployment", "scope-post-processor").spec?.template;
    expect(post?.metadata?.labels).toMatchObject({ "azure.workload.identity/use": "true" });
    expect(post?.spec.serviceAccountName).toBe("scope-workload-identity");
    expect(post?.spec.volumes?.map(({ name, csi }) => [name, Boolean(csi)])).toEqual([["kv-secrets", true]]);
    const scanner = resource(manifests, "CronJob", "scope-model-scanner-copilot").spec;
    expect(scanner?.suspend).toBe(true);
    // The scanner only calls the in-cluster API and token-manager: no Azure or Kubernetes identity.
    expect(scanner?.jobTemplate?.spec.template.spec.automountServiceAccountToken).toBe(false);
    expect(scanner?.jobTemplate?.spec.template.metadata?.labels).not.toHaveProperty("azure.workload.identity/use");
  });

  it("uses the existing local Entra emulator with strict TLS and separates its private key from the API", () => {
    const manifests = renderLocal("scope", ...LOCAL_AUTH);
    const api = pod(manifests, "api");
    expect(api.containers[0].env).toEqual(expect.arrayContaining([
      { name: "AUTH_PROVIDER", value: "entra" },
      { name: "AUTH_AUTHORITY", value: "https://localhost:8443/11111111-1111-1111-1111-111111111111" },
      { name: "AUTH_ISSUER_TEMPLATE", value: "https://localhost:8443/{tenantid}/v2.0" },
      { name: "AUTH_JWKS_URI", value: "https://entra-local:8443/11111111-1111-1111-1111-111111111111/discovery/v2.0/keys" },
      { name: "NODE_EXTRA_CA_CERTS", value: "/ca/rootCA.pem" },
    ]));
    expect(api.containers[0].env?.some(({ name }) => name === "NODE_TLS_REJECT_UNAUTHORIZED")).toBe(false);
    expect(api.volumes).toEqual([{ name: "entra-ca", configMap: { name: "scope-entra-ca" } }]);
    const emulator = pod(manifests, "entra-local");
    expect(emulator.containers[0].image).toBe("localhost/scope/scope-entra-local:local");
    expect(emulator.automountServiceAccountToken).toBe(false);
    // Only the emulator mounts the leaf certificate's private key.
    expect(podTemplates(manifests).filter(([, { spec }]) => JSON.stringify(spec.volumes ?? []).includes("scope-entra-tls"))
      .map(([workload]) => workload)).toEqual(["Deployment/scope-entra-local"]);
    expect(pod(manifests, "portal").containers[0].env).toContainEqual({ name: "SCOPE_AUTH_ENABLED", value: "true" });
    expect(resource(manifests, "Service", "entra-local").spec?.ports?.[0].port).toBe(8443);
    expect(JSON.stringify(manifests)).not.toMatch(/login\.microsoftonline\.com|azure\.workload\.identity|secrets-store\.csi/);
  });

  it("renames the local Entra init Job only when its spec changes, like the migration Job", () => {
    const entraJob = (manifests: Manifest[]) => {
      const jobs = manifests.filter(({ kind, metadata }) => kind === "Job" && metadata.name.includes("-entra-local-init-"));
      expect(jobs).toHaveLength(1);
      return jobs[0].metadata.name;
    };
    const name = entraJob(renderLocal("scope", ...LOCAL_AUTH));
    expect(name).toMatch(/^scope-entra-local-init-[a-f0-9]{10}$/);
    expect(entraJob(renderLocal("scope", ...LOCAL_AUTH, "--set", "api.replicas=2"))).toBe(name);
    // Job pod templates are immutable, so a new emulator image must render a new Job.
    expect(entraJob(renderLocal("scope", ...LOCAL_AUTH, "--set-string", "local.entra.image.tag=next"))).not.toBe(name);
    const longest = entraJob(renderLocal("r".repeat(53), ...LOCAL_AUTH));
    expect(longest.length).toBeLessThanOrEqual(63);
    expect(longest).toMatch(/^r+-entra-local-init-[a-f0-9]{10}$/);
  });

  it("serves the Portal, API and local Entra on fixed node ports only when enabled in local mode", () => {
    const access = (manifests: Manifest[]) => Object.fromEntries(["scope-portal", "api", "entra-local"].map((name) => {
      const spec = resource(manifests, "Service", name).spec;
      return [name, spec?.type === "NodePort" ? spec.ports?.[0].nodePort : spec?.type ?? "ClusterIP"];
    }));
    expect(access(renderLocal("scope", ...LOCAL_AUTH))).toEqual({ "scope-portal": "ClusterIP", api: "ClusterIP", "entra-local": "ClusterIP" });
    expect(access(renderLocal("scope", ...LOCAL_AUTH, "--set", "local.nodePorts.enabled=true"))).toEqual({
      "scope-portal": 30100, api: 30101, "entra-local": 30443,
    });
    // Azure mode never publishes node ports, even if the local setting is present.
    const azure = render("--set", "local.nodePorts.enabled=true");
    expect([resource(azure, "Service", "scope-portal").spec?.type, resource(azure, "Service", "api").spec?.type]).toEqual([undefined, undefined]);
  });
});
