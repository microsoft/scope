---
title: Local Kubernetes (Kind)
description: Deploy Scope with Helm on an isolated local Kind cluster without Azure infrastructure.
---

This opt-in Helm profile runs Scope on **local Kind**, not AKS. It uses
MongoDB, Redis, Azurite Blob/Queue and Lowkey Vault in the same namespace.
No Azure subscription, login, Key Vault, workload identity, CSI driver or
ACR is required. The chart's default Azure deployment is unchanged.

:::caution[Local development only]
This profile is unauthenticated, uses public emulator credentials and is
not a security sandbox for untrusted agents. Keep access on loopback; do
not expose it through a public ingress. No provider credentials are
imported from your account or environment.
:::

## Prerequisites

- A checkout of Scope, with a Bash-compatible shell.
- Helm 3.14 or later, `kubectl` and Kind. Workers use native sidecars
  (enabled by default since Kubernetes 1.29, stable since 1.33).
- A running **local** Docker engine, or a local Podman machine with
  cgroup v2. Select the Podman provider explicitly; a Docker-compatible
  shim is not necessarily a real Docker engine.
- Enough memory and disk in the container VM for image builds and a
  second image store inside Kind. Allow roughly 8 GiB RAM and 20 GiB
  free disk as a starting point, with more for worker images. Check VM
  capacity, not just free space on the host filesystem.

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

./scripts/kind-up.sh --name "$CLUSTER" \
  --kubeconfig "$KUBECONFIG_FILE" --image-tag "$TAG"
```

For **Podman**, use this command instead. Find the appropriate *local*
connection with `podman system connection list`; the name below is the
usual local machine connection, not a request to change your default:

```bash
CONTAINER_CONNECTION=podman-machine-default \
  ./scripts/kind-up.sh --provider podman --name "$CLUSTER" \
  --kubeconfig "$KUBECONFIG_FILE" --image-tag "$TAG"
```

By default the helper refuses an existing cluster name or kubeconfig
file. Existing-cluster deployments require `--reuse-cluster` as described
below; kubeconfigs are never overwritten. The helper leaves
the cluster intact on failure for diagnosis. It never runs
`kubectl config use-context`, changes the default engine connection, reads
an environment file, logs into Azure, fetches provider tokens or pushes
an image to a registry.

It builds the six core images and the API's migration **builder** image
from this checkout, using the Kind node's architecture and the public npm
registry **by default**. Pass `--npm-registry <https-url>` only when your
local network requires an approved mirror; the override applies to this
invocation's image builds, not the OSS defaults or global npm settings.
Images are tagged under `localhost/scope` and loaded directly
into Kind. `localhost/scope` is an image-name prefix, **not a registry
server you need to run**. Use `--skip-build --image-tag "$TAG"` only when
those exact seven native-architecture images have already been built.

The Helm release is `scope` in `scope-local`. API, Portal, Judge,
token-manager, scheduler and report-generator retain their normal enabled
defaults; coding-agent workers remain opt-in. The migration Job and all
backends receive the **same** Mongo URI/database from the local Secret.
`--wait --wait-for-jobs` waits for API migration readiness and Job
completion, not just resource creation.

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

## Open and verify Scope

Keep the cluster name and kubeconfig path for later terminals. Do not
switch your global Kubernetes context. Start each port-forward in its
own terminal:

```bash
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "kind-$CLUSTER" \
  -n scope-local port-forward --address 127.0.0.1 svc/scope-portal 5100:80
```

```bash
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "kind-$CLUSTER" \
  -n scope-local port-forward --address 127.0.0.1 svc/api 3100:80
```

Open <http://127.0.0.1:5100>. Use another free **left-hand** port if
either port is already in use. The Portal's nginx proxies API calls
through the fixed in-cluster `api:80` Service, independent of `api.port`.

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
and set `SCOPE_API_URL=http://127.0.0.1:3100`. No new Portal-only API is
introduced by this deployment profile.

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

## Optional coding-agent workers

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

With the API port-forward running, register the agents and development
version manifests using the existing helper (`curl` and Mike Farah `yq`
are required):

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
The chart still does not template Kubedock or AI Gateway/DevProxy
sidecars, nor add a post-processor deployment. This local profile does
not solve those limitations or make untrusted tasks safe.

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

## Cleanup

Stop only your own port-forward processes. Once you no longer need
**this cluster and its data**, explicitly delete that named cluster with
the same provider/connection:

```bash
KIND_EXPERIMENTAL_PROVIDER=podman \
  CONTAINER_CONNECTION=podman-machine-default \
  kind delete cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG_FILE"
```

For Docker, set the provider to `docker` and omit `CONTAINER_CONNECTION`.
Do not prune shared images, delete other clusters, or resize/restart a
shared VM as an automatic repair for capacity errors.
