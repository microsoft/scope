---
title: Local Kubernetes (Kind)
description: Deploy Scope with Helm on an isolated local Kind cluster without Azure infrastructure.
---

This opt-in Helm profile (the chart's `local.enabled` mode) runs Scope on
**local Kind**, not AKS. It uses MongoDB, Redis, Azurite Blob/Queue and
Lowkey Vault in the same namespace. No Azure subscription, login, Key
Vault, workload identity, CSI driver or ACR is required. The chart's
default Azure deployment is unchanged.

:::caution[Local development only]
The core-only profile is unauthenticated; `--full` uses the existing local
Entra emulator and fake development accounts. Neither profile is a
production security boundary or a sandbox for untrusted agents. Keep
access on loopback, not a public ingress. No provider credentials are
imported from your account or environment.
:::

## Prerequisites

- A checkout of Scope, with a Bash-compatible shell.
- Helm 3.14 or later, `kubectl` and Kind. Workers use native sidecars
  (enabled by default since Kubernetes 1.29, stable since 1.33).
- A running **local** Docker engine, or a local Podman machine with
  cgroup v2. Select the Podman provider explicitly; a Docker-compatible
  shim is not necessarily a real Docker engine.
- Enough memory and disk in the container VM for builds and Kind's
  second image store. Start with roughly 8 GiB RAM / 25 GiB free disk
  for the core, or 12 GiB RAM / 60 GiB free disk for `--full`.
  Check VM capacity, not just the host filesystem.
- For `--full`, `mkcert` and `openssl` for trusted local Entra HTTPS.
  The existing certificate helper may ask you to approve installing a
  development CA in your OS/browser trust store on its first run.
- Free loopback ports **5100** (Portal), **3100** (API) and **8443**
  (local sign-in) when creating a cluster. The helper publishes them from
  the Kind node and refuses to create a cluster while one is in use, for
  example by an earlier `kubectl port-forward`.

For example, on macOS, install the missing tools with
`brew install kind helm kubectl`. Start/configure your container runtime
yourself. The helper does not resize, restart, prune or delete anything
in the shared runtime.

## Create an isolated cluster

From the repository root:

```bash
CLUSTER="scope-local-$(date +%s)"
KUBECONFIG_FILE="$PWD/.kind/$CLUSTER.kubeconfig"
TAG="kind-$(date +%s)"

./scripts/kind-up.sh --full --name "$CLUSTER" \
  --kubeconfig "$KUBECONFIG_FILE" --image-tag "$TAG"
```

For **Podman**, use this command instead. Find the appropriate *local*
connection with `podman system connection list`; the name below is the
usual local machine connection, not a request to change your default:

```bash
CONTAINER_CONNECTION=podman-machine-default \
  ./scripts/kind-up.sh --provider podman --full --name "$CLUSTER" \
  --kubeconfig "$KUBECONFIG_FILE" --image-tag "$TAG"
```

By default the helper refuses an existing cluster name or kubeconfig
file. Existing-cluster deployments require `--reuse-cluster` as described
below; kubeconfigs are never overwritten. The helper leaves
the cluster intact on failure for diagnosis. It never runs
`kubectl config use-context`, changes the default engine connection, reads
an environment file, logs into Azure, fetches provider tokens or pushes
an image to a registry.

It builds the six core images and the API's migration **builder** image,
plus the full pipeline's additional images when requested, using the
Kind node's architecture and the public npm
registry **by default**. Pass `--npm-registry <https-url>` only when your
local network requires an approved mirror; the override applies to this
invocation's image builds, not the OSS defaults or global npm settings.
Images are tagged under `localhost/scope` and loaded directly
into Kind. `localhost/scope` is an image-name prefix, **not a registry
server you need to run**. Use `--skip-build --image-tag "$TAG"` only when
all native-architecture images for that profile have already been built.

Omit `--full` for the smaller core-only profile. The Helm release is
`scope` in `scope-local`. API, Portal, Judge,
token-manager, scheduler and report-generator retain their normal enabled
defaults; coding-agent workers remain opt-in. The migration Job and all
backends receive the **same** Mongo URI/database from the local Secret.
`--wait --wait-for-jobs` waits for API migration readiness and Job
completion, not just resource creation. When it finishes, the helper
prints the loopback URLs to [open Scope](#open-and-verify-scope).

## Deploy again to an existing cluster

Use the **same cluster name and kubeconfig** as your first deployment.
One command rebuilds and loads the images, then installs or upgrades the
local Helm release:

```bash
CONTAINER_CONNECTION=podman-machine-default \
  ./scripts/kind-up.sh --provider podman --reuse-cluster \
  --name "$CLUSTER" --kubeconfig "$KUBECONFIG_FILE"
```

For Docker, pass `--provider docker` and omit `CONTAINER_CONNECTION`.
The helper checks that the named Kind cluster exists and that the
kubeconfig's API endpoint and certificate authority match Kind's own
configuration. It then waits for the nodes to be Ready **before
building**. A similarly named context pointing elsewhere is rejected;
the helper never silently creates a missing cluster in reuse mode.
Reuse keeps the cluster's access mode: a cluster created before the
loopback port mappings keeps using port-forwards (see
[Open and verify Scope](#open-and-verify-scope)).

Each invocation builds a new timestamp-tagged revision by default.
Helm's `--reset-then-reuse-values` preserves earlier worker settings
while applying current chart defaults and the local profile. Keep the
printed image tag if you need to repeat the image-loading/deployment
phase without another build:

```bash
CONTAINER_CONNECTION=podman-machine-default \
  ./scripts/kind-up.sh --provider podman --reuse-cluster \
  --name "$CLUSTER" --kubeconfig "$KUBECONFIG_FILE" \
  --skip-build --image-tag "<previous-tag>"
```

Both creation and reuse leave the cluster and data available for
inspection on failure; they never prune the runtime, restart its VM, or
resize it. A failed Helm operation can leave partially applied resources.
The helper refuses to upgrade while an earlier migration Job is active,
so a retry cannot intentionally launch a second unlocked migration.

### Build connectivity

Fresh builds download public base images and npm dependencies; clearing
the image cache makes these downloads necessary again. If Corepack/npm
fails with `ECONNRESET` or a TLS connection error to
`registry.npmjs.org`, restore HTTPS access from both the host and the
container VM before retrying, or explicitly select an approved mirror:

```bash
./scripts/kind-up.sh --provider podman --reuse-cluster \
  --name "$CLUSTER" --kubeconfig "$KUBECONFIG_FILE" \
  --npm-registry https://packages.example.test/npm
```

Replace the example with your approved registry's metadata base URL,
not a package tarball URL. Registry overrides must use HTTPS and cannot
contain embedded credentials, query strings or fragments. The default
remains `https://registry.npmjs.org` for OSS contributors. Do not disable
TLS verification or copy account credentials into an image.
The helper stops at the failed build,
before loading images or installing Helm, rather than reporting a usable
deployment.

## Complete Linux platform

Add `--full` to either the creation or existing-cluster command to build
and deploy the coding and background pipeline as well:

```bash
CONTAINER_CONNECTION=podman-machine-default \
  ./scripts/kind-up.sh --provider podman --reuse-cluster --full \
  --name "$CLUSTER" --kubeconfig "$KUBECONFIG_FILE"
```

This adds local Entra sign-in, both Linux ACP coding workers, their
loopback MCP sidecars, the shared HAR-capture gateway, post-processing
with version registration, and model-scanner CronJobs. It registers the
agents through the normal API with the pinned versions from this
checkout, without reading account credentials. Gateway and worker images
are built locally; no ACR or Azure cloud resource is involved.
Subsequent helper runs preserve an already-enabled full pipeline.

In chart terms, `--full` passes `--set` flags for
`workers.coderAcpCopilot` and `workers.coderAcpClaudeCode`, `gateway`,
`workers.postProcessor`, `modelScanners.copilot` and
`modelScanners.anthropic`, plus `local.entra` and `portal.authEnabled`.
The chart keeps a single
[values.yaml](https://github.com/microsoft/scope/blob/main/deploy/helm/scope/values.yaml);
see the
[configuration reference](https://github.com/microsoft/scope/blob/main/deploy/helm/scope/CONFIGURATION.md#local-profile)
for each section.

The full profile uses the same local MongoDB, Redis, Azurite and Lowkey
Vault as the core. It requires more disk and memory than the core-only
profile. The gateway build limits Cargo parallelism to two jobs locally;
normal gateway build defaults are unchanged.

### Local Entra sign-in

The full profile reuses `entra-local` **0.1.1**, the seeded tenant/apps
and the
[certificate helper](https://github.com/microsoft/scope/blob/main/scripts/ensure-dev-certs.sh)
already used by Compose. It does not contact Entra cloud or require a
Microsoft account.

The helper stages a generated **leaf** TLS key/certificate in a local
Kubernetes Secret and the **public CA only** in a ConfigMap. The API
mounts only the public CA and verifies the emulator's HTTPS JWKS,
signature, issuer and audience through the unchanged auth provider.
The CA private key is never copied. Portal receives the matching public
MSAL settings at build time and uses a per-tab `sessionStorage` cache,
so reloads do not depend on encrypted-localStorage cookies in an embedded
browser. No synthetic-principal bypass or replacement token store is added.

The published emulator image is amd64-only. The local wrapper keeps its
exact, digest-pinned JavaScript/server/admin assets and uses native Node
for the Kind architecture. A build-time guard rejects native addons or
ELF dependencies instead of silently running incompatible code.

Open the Portal (see [Open and verify Scope](#open-and-verify-scope)),
click **Log in** and select the seeded **Alice Example** or
**Bob Example** account. These are fake local accounts: never enter a
real password or provider key into the emulator.

**Provider credentials remain yours to register.** The workers can wait
for tasks without keys, but they cannot execute AI tasks or discover
models without appropriate provider access. Model-scanner CronJobs start
**suspended**, rather than repeatedly failing or inventing a model
catalog. After adding your keys through the Portal's Secrets page, run:

```bash
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "kind-$CLUSTER" \
  -n scope-local create job --from=cronjob/scope-model-scanner-copilot \
  "scan-copilot-$(date +%s)"
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "kind-$CLUSTER" \
  -n scope-local create job --from=cronjob/scope-model-scanner-anthropic \
  "scan-anthropic-$(date +%s)"
```

Run only the scanner for the provider you configured. To schedule regular
scans, set that provider's `suspend` value; helper upgrades reuse it:

```bash
helm upgrade scope deploy/helm/scope \
  --kubeconfig "$KUBECONFIG_FILE" --kube-context "kind-$CLUSTER" \
  -n scope-local --reset-then-reuse-values \
  --set modelScanners.copilot.suspend=false \
  --wait --timeout 15m
```

Patching the CronJob directly with `kubectl` does not last: the next
upgrade restores the chart's value.

The full profile is a Linux development deployment, not an isolation
sandbox. Windows workers need Windows hosts, and the chart does not
provide Kubedock for Docker-inside-agent scenarios. No Azure
subscription, identity, login or cloud database/storage is needed;
the Azure-compatible SDKs talk to **local emulators**.

## Open and verify Scope

Clusters created by the helper publish the Portal, API and local sign-in
on **loopback-only** host ports, through fixed node ports
(`local.nodePorts`). Open them directly; no port-forward is needed, and
access survives pod replacement and container runtime restarts:

- Portal: <http://127.0.0.1:5100>
- API: <http://127.0.0.1:3100>
- Local sign-in (full profile): <https://localhost:8443>

Kind cannot add port mappings to an existing cluster. If the helper
printed port-forward commands instead, the cluster was created before
these mappings. Recreating it with the helper gives stable URLs but
deletes its local data: MongoDB, Azurite, Lowkey Vault and sign-in state
are not migrated. Otherwise keep its name and kubeconfig path and start
each port-forward in its own terminal. Do not switch your global
Kubernetes context.

```bash
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "kind-$CLUSTER" \
  -n scope-local port-forward --address 127.0.0.1 svc/scope-portal 5100:80
```

```bash
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "kind-$CLUSTER" \
  -n scope-local port-forward --address 127.0.0.1 svc/api 3100:80
```

For the full profile, keep the local sign-in emulator reachable too:

```bash
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "kind-$CLUSTER" \
  -n scope-local port-forward --address 127.0.0.1 svc/entra-local 8443:8443
```

Port-forwards attach to a pod; restart them if an upgrade replaces that
pod or the node's container runtime restarts.

The full helper configures Entra at `https://localhost:8443` and
registers both localhost/loopback Portal origins on port 5100; changing
those ports also requires matching IdP settings and a Portal rebuild.
The Portal's nginx proxies API calls through the fixed in-cluster
`api:80` Service, independent of `api.port`.

```bash
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "kind-$CLUSTER" \
  -n scope-local get pods,pvc,jobs

curl --fail http://127.0.0.1:3100/health
curl --fail http://127.0.0.1:3100/ready
curl --fail http://127.0.0.1:5100/health
curl --fail http://127.0.0.1:5100/api/v1/projects
```

Require the application/backing pods to be Ready, PVCs Bound and the
migration Job Complete. `/health` alone does not establish migration or
database readiness: `/ready` must also return success. If startup fails,
inspect pod events and migration logs with the same explicit kubeconfig,
context and namespace before retrying.

For CLI access, follow [Install the CLI](/getting-started/install-cli/)
and set `SCOPE_API_URL=http://127.0.0.1:3100`. From this checkout, run
`pnpm --filter shared build` once; `pnpm cli` then accepts
`--url http://127.0.0.1:3100`, and project-scoped commands also take
`--project <id>`. No new Portal-only API is introduced by this
deployment profile.

### What works without provider credentials

Core startup, the Portal, API and local backing services do not require
GitHub, Anthropic or Azure account credentials. AI features, evaluation,
report generation and coding-agent runs still require your own valid
provider credentials and model entitlements. Healthy pods are **not**
evidence of a successful real benchmark.

Register keys yourself in the Portal's **Secrets** page only when
needed. Token-manager stores them in local Lowkey Vault. Only this local
token-manager container receives Lowkey's mock identity endpoints and
`NODE_TLS_REJECT_UNAUTHORIZED=0` for the emulator certificate. The setting
is not shared with API, workers or Azure deployments.

### Smoke-test the pipeline without provider keys

With the full profile, one single-iteration request exercises the API,
scheduler, Azurite queue, a coding worker, the shared gateway and
post-processing without any provider key. Create a project in the
Portal if you have none (it asks on first use), find its ID, and submit
through the CLI:

```bash
pnpm cli project list --url http://127.0.0.1:3100
pnpm cli run submit --url http://127.0.0.1:3100 --project "<project-id>" \
  -w coder-acp-copilot --max-iterations 1 --no-stream \
  -m "Create hello.txt containing: local setup smoke test"
```

Without registered keys, the run is expected to finish as **done** with
outcome **failed** and the error `Key acquisition failed for capability
'copilot-cli' … No valid keys available`. Reaching that error shows the
request was scheduled, queued, picked up by the worker and recorded. Its
logs appear in the Portal's run **Logs** tab and through
`pnpm cli run logs -i <run-id> --from-start`. Use
`-w coder-acp-claude-code` to check the other worker; register a key to
turn the same request into a real run.

## Optional coding-agent workers

`--full` already builds, enables and registers both workers. Use the
manual steps below only to add workers to a core-only cluster without the
rest of the full pipeline.

Do **not** use the Azure worker-bootstrap script for Kind: it builds
through ACR. Build/load local images instead. These larger images need
substantially more disk. For Podman, keep the same local connection and
provider for every command below; for Docker, use `ENGINE=docker` and
`KIND_EXPERIMENTAL_PROVIDER=docker`.

```bash
ENGINE=podman
export CONTAINER_CONNECTION=podman-machine-default
export KIND_EXPERIMENTAL_PROVIDER=podman
ARCH="$(kubectl --kubeconfig "$KUBECONFIG_FILE" --context "kind-$CLUSTER" \
  get nodes -o 'jsonpath={.items[0].status.nodeInfo.architecture}')"

COPILOT_VERSION="$(sed -n 's/^COPILOT_CLI_VERSION=//p' \
  apps/workers/coder-acp-copilot/versions.env)"
"$ENGINE" build --platform "linux/$ARCH" \
  -f apps/workers/coder-acp-copilot/Dockerfile \
  --build-arg "COPILOT_CLI_VERSION=$COPILOT_VERSION" \
  -t "localhost/scope/scope-coder-acp-copilot:$TAG" .

CLAUDE_ACP="$(sed -n 's/^CLAUDE_CODE_ACP_VERSION=//p' \
  apps/workers/coder-acp-claude-code/versions.env)"
CLAUDE_SDK="$(sed -n 's/^CLAUDE_AGENT_SDK_VERSION=//p' \
  apps/workers/coder-acp-claude-code/versions.env)"
"$ENGINE" build --platform "linux/$ARCH" \
  -f apps/workers/coder-acp-claude-code/Dockerfile \
  --build-arg "CLAUDE_CODE_ACP_VERSION=$CLAUDE_ACP" \
  --build-arg "CLAUDE_AGENT_SDK_VERSION=$CLAUDE_SDK" \
  -t "localhost/scope/scope-coder-acp-claude-code:$TAG" .

kind load docker-image --name "$CLUSTER" \
  "localhost/scope/scope-coder-acp-copilot:$TAG" \
  "localhost/scope/scope-coder-acp-claude-code:$TAG"
```

With the API reachable at `http://127.0.0.1:3100`, register the agents
and development version manifests using the existing helper (`curl` and
Mike Farah `yq` are required):

```bash
./scripts/register-agent.sh http://127.0.0.1:3100 \
  apps/workers/coder-acp-copilot/agent.yaml --available true \
  apps/workers/coder-acp-copilot/agent-version.dev.yaml
./scripts/register-agent.sh http://127.0.0.1:3100 \
  apps/workers/coder-acp-claude-code/agent.yaml --available true \
  apps/workers/coder-acp-claude-code/agent-version.dev.yaml

helm upgrade scope deploy/helm/scope \
  --kubeconfig "$KUBECONFIG_FILE" --kube-context "kind-$CLUSTER" \
  -n scope-local --reset-then-reuse-values \
  --set workers.coderAcpCopilot.enabled=true \
  --set workers.coderAcpCopilot.image.registry=localhost/scope \
  --set-string "workers.coderAcpCopilot.image.tag=$TAG" \
  --set workers.coderAcpClaudeCode.enabled=true \
  --set workers.coderAcpClaudeCode.image.registry=localhost/scope \
  --set-string "workers.coderAcpClaudeCode.image.tag=$TAG" \
  --wait --wait-for-jobs --timeout 15m
```

To enable only one worker, build/load/register only that worker and omit
the other worker's `--set` flags. Reusing the release values preserves
the local profile, core image tags and any earlier worker settings.
Development version manifests are for smoke testing, not reproducible
benchmark version identities; use real version manifests and matching
`agentVersion` values for measured runs.

Workers retain their loopback MCP sidecar and separate ServiceAccount,
but their processor still shares a container with the untrusted agent.
Use `--full` for the shared HAR gateway and post-processing pipeline.
The chart still does not template Kubedock for Docker-inside-agent
scenarios. This local profile does not make untrusted tasks safe.

## Upgrades and persistence

Use the [existing-cluster command](#deploy-again-to-an-existing-cluster)
to rebuild/load the core images and upgrade in place. It keeps matching
application and migration `builder-<tag>` images on the same revision.
For manual, per-image updates, rebuild under **new tags**, load with
`kind load docker-image` using the same provider, then run `helm upgrade`
against the same explicit kubeconfig/context. Keep
`--reset-then-reuse-values` to preserve worker settings.

The migration Job is named by its spec hash. Unchanged retries reuse
the same Job; failed Jobs do not rerun automatically. Before changing
migration settings, ensure no migration Job is active. Inspect/delete
only the specific failed Job when intentionally retrying it.

MongoDB, Azurite and Lowkey Vault store data on PVCs using Kind's default
StorageClass. They survive pod restarts and Helm upgrades; Redis state
is ephemeral. Changing `local.database` rolls every backend to refresh
its environment and triggers a new migration Job. Uninstalling removes its
PVCs, and deleting the Kind cluster destroys its local volumes.

Do not convert an Azure release in place by toggling `local.enabled`.
Use an isolated local cluster/release, and never put actual provider
secrets in committed Helm values or the generated kubeconfig directory.

## Troubleshooting

- **`host port 5100 is already in use`** (or 3100, 8443) while creating
  a cluster: the helper stopped before creating anything. Stop whatever
  holds the port, often an old `kubectl port-forward`, and rerun.
- **`error: lost connection to pod`** from a port-forward on an older
  cluster: its pod was replaced, or the Kind node's container runtime
  restarted. The application keeps running; start the port-forward
  again, or recreate the cluster for stable URLs, which don't depend on
  port-forwards. To look for runtime restarts, run
  `podman exec "$CLUSTER-control-plane" journalctl -u containerd` (or
  `docker exec`). If containerd keeps crashing, try recreating the
  cluster with a newer Kind node image.
- **Restarts right after the first install**: report-generator,
  scheduler and token-manager can exit once while MongoDB is still
  starting. Kubernetes restarts them and they become Ready on their own.
- **Not enough disk in the container VM**: builds and Kind's second
  image store both use the VM's disk, so check the VM rather than the
  host, for example with
  `podman machine ssh podman-machine-default df -h /var`. The helper
  never prunes or resizes anything. You can remove the build cache with
  `podman image prune --build-cache`, remove every image no container
  uses with `podman image prune --all`, or grow the disk of a stopped
  machine with `podman machine set --disk-size <GiB>`. Each of these
  affects everything else that uses the same VM.

## Cleanup

If you use port-forwards (older clusters), stop only your own processes.
Once you no longer need **this cluster and its data**, explicitly delete
that named cluster with the same provider/connection:

```bash
KIND_EXPERIMENTAL_PROVIDER=podman \
  CONTAINER_CONNECTION=podman-machine-default \
  kind delete cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG_FILE"
```

For Docker, set the provider to `docker` and omit `CONTAINER_CONNECTION`.
Do not prune shared images, delete other clusters, or resize/restart a
shared VM as an automatic repair for capacity errors.
