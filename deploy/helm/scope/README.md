# Scope Helm chart

Deploys the Scope application onto the AKS cluster that
[`deploy/azure/`](../azure/README.md) provisions.

| Phase | What it does | Tooling |
|---|---|---|
| 1. Infrastructure | AKS, Cosmos DB, Key Vault, Redis, Storage, ACR, networking | `deploy/azure/` (Bicep) |
| 2. Core app | api, portal, judge, token-manager, scheduler, report-generator | This chart |
| 3. Coding-agent workers | Worker images, agent registration | `scripts/bootstrap-workers.sh` |

This README covers phases 2 and 3. To run the same chart on a local Kind
cluster without any Azure resources, see [Local Kind (no Azure)](#local-kind-no-azure).

## Prerequisites

- Phase 1 infrastructure already deployed (AKS with Key Vault Secrets
  Provider CSI driver + workload identity, Key Vault, Storage, Cosmos DB,
  Redis, ACR).
- `helm` 3.14 or later (worker bootstrap uses
  `helm upgrade --reset-then-reuse-values`) and `kubectl`, configured
  against the target cluster.
- ACP workers require the Kubernetes `SidecarContainers` feature (enabled
  by default since 1.29, stable since 1.33).

## Phase 2: Deploy the core app

**1. Get a values file.** Deployed via `deploy/azure/`'s Bicep:

```bash
./scripts/generate-values-from-bicep.sh --resource-group <resource-group-name>
```

Otherwise, hand-author `my-values.yaml` — see [Configuration](./CONFIGURATION.md).

The generated `global.namespace` comes from
`workloadIdentityServiceAccountNamespace`. If worker identity outputs are
present, their namespace must match: this chart uses a single namespace.
Missing required namespace outputs or mismatched identities stop generation
before the values file is written. Re-deploy the Bicep template with
matching namespace parameters rather than guessing a namespace.

**2. Install the chart:**

Use the **same namespace** for `global.namespace`, the Helm release, and
all later `kubectl`/worker-bootstrap commands. `--create-namespace` creates
the Helm release namespace, not a different `global.namespace`.

```bash
# Replace scope with global.namespace from my-values.yaml if customized.
NAMESPACE=scope

helm upgrade --install scope deploy/helm/scope \
  --namespace "$NAMESPACE" --create-namespace \
  -f my-values.yaml \
  --wait --wait-for-jobs --timeout 5m
```

Rerun the same command to upgrade. The release includes a `db-migrate` Job,
replaced whenever its spec (for example its image) changes. New API pods
start alongside it, but `/ready` keeps them out of the Service until every
required migration is applied. During upgrades, the previous API pods keep
serving.

- `--wait` waits for the new API pods, so the command can't succeed before
  migrations are applied, and `--wait-for-jobs` also requires the Job
  itself to complete. Raise `--timeout` to cover long migrations.
- Migrations take no lock, so the Job is named after a hash of its spec.
  Retrying with unchanged values reuses and waits for the same Job. Before
  retrying with changed values, wait until no Job is active
  (`kubectl -n "$NAMESPACE" get jobs -l app.kubernetes.io/component=db-migrate`);
  Helm leaves the earlier attempt's Job behind for you to delete.
- The Job doesn't rerun while values are unchanged, even after it fails. To
  rerun it, delete it with `kubectl -n "$NAMESPACE" delete job <name>`, then
  rerun the command.
- Pin `global.imageTag` to a commit SHA so upgrades roll the app and its
  migrations together. With the mutable `latest` default, upgrades roll
  neither.
- After Phase 3 has enabled workers, add `--reset-then-reuse-values` when
  you rerun this command. Without it, the upgrade disables both workers
  and deletes their Deployments; see
  [Phase 3](#phase-3-bring-workers-online).

**3. Add any bring-your-own secrets** (GitHub token, Anthropic API key)
Bicep doesn't provision — see
[Bring your own secrets](./CONFIGURATION.md#bring-your-own-secrets).

## Phase 3: Bring workers online

ACP coding-agent workers are disabled by default:

```bash
./scripts/bootstrap-workers.sh --acr <acrName> \
  --namespace "$NAMESPACE" --values-file my-values.yaml
```

Builds + pushes both worker images, enables their Deployments, and
registers both agents with the API. Register the GitHub token/Anthropic
API key they need yourself via the Portal's **Secrets** tab (or
`POST /api/v1/keys`) — see [Workers](./WORKERS.md) for flags and details.

Bootstrap keeps the release's earlier settings, so you can enable one
worker at a time with `--skip-copilot` or `--skip-claude-code`. It stores
worker settings in the release, not in `my-values.yaml`: once workers are
enabled, add `--reset-then-reuse-values` to the Phase 2 command when you
upgrade the core app. Without it, that upgrade disables both workers and
deletes their Deployments. See
[How bootstrap merges values](./WORKERS.md#how-bootstrap-merges-values)
for precedence and caveats.

## Verify

```bash
kubectl get pods -n "$NAMESPACE"

# No ingress yet — reach services via port-forward. svc/api always listens
# on 80; svc/scope-portal listens on portal.port (default 80).
kubectl -n "$NAMESPACE" port-forward svc/api 18080:80 &
kubectl -n "$NAMESPACE" port-forward svc/scope-portal 5100:80 &

scope agent list --url http://localhost:18080   # or open http://localhost:5100
```

Then try an end-to-end run — see [Run a sample scenario](./SAMPLE-SCENARIO.md).

## Local Kind (no Azure)

The same chart runs on a local [Kind](https://kind.sigs.k8s.io/) cluster
without an Azure subscription, resources or credentials. Its local mode
(`local.enabled`; see [Local profile](./CONFIGURATION.md#local-profile))
replaces Key Vault, workload identity, Cosmos DB, Azure Redis and Storage
with namespace-local MongoDB, Redis, Azurite and Lowkey Vault.
[`scripts/kind-up.sh`](../../../scripts/kind-up.sh) builds native-architecture
images, loads them into an explicitly named cluster through an isolated
kubeconfig, and installs this chart with those values:

```bash
# From the repository root, with a running local Docker or Podman engine.
CLUSTER="scope-local-$(date +%s)"
./scripts/kind-up.sh --name "$CLUSTER" --kubeconfig "$PWD/.kind/$CLUSTER.kubeconfig"
```

- `--full` adds both Linux coding workers with their agent registration,
  the shared HAR gateway, post-processing, suspended model-scanner
  CronJobs and sign-in through the existing local Entra emulator (seeded
  test accounts, never a cloud tenant).
- New clusters publish the Portal (`http://127.0.0.1:5100`), API
  (`http://127.0.0.1:3100`) and local sign-in (`https://localhost:8443`) on
  loopback-only host ports through fixed node ports (`local.nodePorts`), so
  no `kubectl port-forward` is needed and access survives pod restarts.
- `--reuse-cluster` upgrades an existing cluster in place, after checking
  that its kubeconfig's API endpoint and CA match Kind's. Earlier profiles
  and settings are preserved. Clusters created without the loopback port
  mappings keep using port-forwards, since Kind can't add mappings later.
- `--provider podman` and `--npm-registry <https-url>` select a local
  engine and an approved npm mirror for image builds without changing
  global defaults.

Provider credentials are never imported: register your own through the
Portal before running real AI tasks. The emulators are unauthenticated
development services, so never enable local mode on a shared cluster or
switch an existing Azure release to it. See the
[local Kind guide](../../../website/src/content/docs/getting-started/local-kind.md)
for prerequisites, verification (including a smoke test without provider
keys), upgrades, persistence, troubleshooting and cleanup.

## Chart regression checks

With Helm 3 and `jq` on `PATH`, run:

```bash
pnpm exec vitest run scripts/helm-scope.test.ts scripts/kind-up.test.ts scripts/generate-values-from-bicep.test.ts scripts/bootstrap-workers.test.ts
```

These render both the Azure and local profiles — including the labels,
pull-policy and pull-secret conventions every component follows — check
emulator/Secret/migration wiring and token-manager-only TLS settings,
exercise the Kind helper with mocked tools, and cover the existing Azure
generator and worker-bootstrap behavior. No cluster or Azure credentials
are used. The rendering suite is explicitly skipped when Helm is not
installed.

## Learn more

- [Configuration reference](./CONFIGURATION.md) — values.yaml conventions,
  ports, image registry strategy, secrets options
- [Workers](./WORKERS.md) — bootstrapping the ACP coding-agent workers
- [Run a sample scenario](./SAMPLE-SCENARIO.md) — seed criteria and submit
  a run
- [`values.yaml`](./values.yaml) — every configurable value
- [Bicep infrastructure README](../azure/README.md)
