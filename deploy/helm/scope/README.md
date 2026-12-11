# Scope Helm chart

Deploys the Scope application onto the AKS cluster that
[`deploy/azure/`](../azure/README.md) provisions.

## Local Kind

For **local Kubernetes without Azure**, use the opt-in
[`values-kind.yaml`](./values-kind.yaml) profile and
[`scripts/kind-up.sh`](../../../scripts/kind-up.sh). The helper builds and
loads native-architecture images into an **explicitly named** Kind
cluster, uses an isolated kubeconfig, and installs the core services plus
MongoDB, Redis, Azurite and Lowkey Vault. It never imports `.env`, provider
credentials or Azure credentials, or changes engine defaults. By default
it creates a new cluster; reuse requires explicit opt-in.

```bash
# From the repository root, with a running local Docker engine.
CLUSTER="scope-local-$(date +%s)"
./scripts/kind-up.sh --name "$CLUSTER" \
  --kubeconfig "$PWD/.kind/$CLUSTER.kubeconfig"
```

For an existing cluster, rerun with its original name/kubeconfig and
`--reuse-cluster`. This rebuilds and loads the images and upgrades the
same release, preserving earlier worker settings:

```bash
CONTAINER_CONNECTION=podman-machine-default \
  ./scripts/kind-up.sh --provider podman --reuse-cluster \
  --name "$CLUSTER" --kubeconfig "$PWD/.kind/$CLUSTER.kubeconfig"
```

Reuse verifies the kubeconfig's API endpoint and CA against Kind before
building or deploying; matching a context name alone is not sufficient.
Kubeconfigs are never overwritten.

Add `--full` for the existing local Entra sign-in emulator, both Linux
coding workers, their agent registration, the
shared HAR gateway, post-processing and credential-gated model-scanner
CronJobs. Everything uses local backing services; no Azure account or
cloud resource is required. Register provider keys yourself through the
Portal before starting model discovery or real AI runs. The full profile
does not provide Windows workers or Kubedock task containers.
Full sign-in uses the existing mkcert certificate helper, strict local
JWKS verification and seeded fake accounts, never a cloud tenant.

For Podman, pass `--provider podman`; select a local machine connection
per-command with `CONTAINER_CONNECTION` if needed. Reserve sufficient VM
disk space for builds and duplicate image storage inside Kind. No
subscription, `az login`, ACR, CSI driver, or cloud secrets are needed.
Core startup needs no model credentials; actual AI tasks need your own.
Image builds use `https://registry.npmjs.org` by default. Local networks
requiring an approved HTTPS mirror can pass `--npm-registry <url>`;
this does not alter OSS defaults or global npm configuration.

See the [local Kind guide](../../../website/src/content/docs/getting-started/local-kind.md)
for prerequisites, loopback access, verification, worker images,
upgrades, persistence and safe cleanup. Core-only mode is unauthenticated;
full mode uses local Entra test accounts. Both use local emulator
credentials and must not be exposed or enabled on
an existing Azure release. All sections below describe the unchanged
**Azure** deployment.

## Azure deployment

| Phase | What it does | Tooling |
|---|---|---|
| 1. Infrastructure | AKS, Cosmos DB, Key Vault, Redis, Storage, ACR, networking | `deploy/azure/` (Bicep) |
| 2. Core app | api, portal, judge, token-manager, scheduler, report-generator | This chart |
| 3. Coding-agent workers | Worker images, agent registration | `scripts/bootstrap-workers.sh` |

This README covers phases 2 and 3.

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

## Chart regression checks

With Helm 3 and `jq` on `PATH`, run:

```bash
pnpm exec vitest run scripts/helm-scope.test.ts scripts/kind-up.test.ts scripts/generate-values-from-bicep.test.ts scripts/bootstrap-workers.test.ts
```

These render both Azure and local profiles, check emulator/Secret/migration
wiring and token-manager-only TLS settings, exercise the Kind helper with
mocked tools, and cover the existing Azure generator and worker-bootstrap
behavior. No cluster or Azure credentials are used. The rendering suite
is explicitly skipped when Helm is not installed.

## Learn more

- [Configuration reference](./CONFIGURATION.md) — values.yaml conventions,
  ports, image registry strategy, secrets options
- [Workers](./WORKERS.md) — bootstrapping the ACP coding-agent workers
- [Run a sample scenario](./SAMPLE-SCENARIO.md) — seed criteria and submit
  a run
- [`values.yaml`](./values.yaml) — every configurable value
- [Bicep infrastructure README](../azure/README.md)
