# Workers

For **local Kind**, don't run the Azure bootstrap command below:
`scripts/kind-up.sh --full` builds and loads both worker images, enables
them with their pinned agent versions and registers those versions. It
also enables the shared HAR-capture `gateway` and `workers.postProcessor`
(see [Local profile](./CONFIGURATION.md#local-profile)) and preserves the
release's earlier values; see the
[Kind guide](../../../website/src/content/docs/getting-started/local-kind.md#optional-coding-agent-workers).
The processor/executor and missing-sidecar limitations below still apply;
local mode isn't a security sandbox.

The ACP coding-agent workers (`coder-acp-copilot`, `coder-acp-claude-code`)
are disabled by default in this chart. Each gets an MCPJungle MCP-gateway
sidecar (`workers.<name>.mcpGateway`, enabled by default — see "MCP-gateway
sidecar" below); the AI Gateway/DevProxy sidecar and Kubedock are not
templated yet (see
[`docs/architecture/kubedock.md`](../../docs/architecture/kubedock.md) for
the intended production pattern). Bring them online with one command:

```bash
# Use global.namespace from the original install's values file.
NAMESPACE=scope
./scripts/bootstrap-workers.sh --acr <acrName> \
  --namespace "$NAMESPACE" --values-file my-values.yaml
```

This:

1. Builds and pushes both worker images with `az acr build`.
2. Runs `helm upgrade` to point each worker's image fields at the image it
   just built, and flips `workers.<name>.enabled: true`, keeping the
   release's other settings (see
   [How bootstrap merges values](#how-bootstrap-merges-values)).
3. Waits for both Deployments to roll out.
4. Registers both agent types with the API (`scripts/register-agent.sh`).

The script does **not** register worker credentials. Add the GitHub PAT
and/or Anthropic API key each worker needs through the Portal's **Secrets**
tab (**Register key**) after the workers are up — see "Registering
credentials" below.

Run `./scripts/bootstrap-workers.sh --help` for all flags, including
`--skip-build`, `--skip-copilot`, `--skip-claude-code`,
`--skip-agent-registration`, and custom
`--namespace`/`--release`/`--chart`/`--image-tag`.

`--namespace` must match both the Helm release namespace and
`global.namespace` in your values file. For a custom namespace, provision
both backend and worker Bicep namespace parameters to that same value
before generating values; the chart cannot deploy the identities into
different namespaces.

## How bootstrap merges values

The script runs `helm upgrade --reset-then-reuse-values`, so it needs Helm
3.14 or later; on older Helm it fails before building any image. Each layer
below overrides the ones before it:

1. The chart's current `values.yaml` defaults, including keys added since
   your first install (for example `workers.<name>.agentVersion`).
2. The release's earlier user-supplied values (shown by
   `helm get values scope -n "$NAMESPACE"`): your install-time values file,
   earlier `--set` flags, and worker settings from previous bootstrap runs.
3. `--values-file`, if passed.
4. This run's `enabled`, `image.registry`, and `image.tag` for each worker
   it doesn't skip.

So you can bring workers online one at a time: after bootstrapping
Copilot, `--skip-copilot` bootstraps Claude Code and leaves Copilot enabled
on its earlier image.

- `--values-file` is optional; pass it to apply edits made to your values
  file since the last upgrade. Its keys override earlier settings, so leave
  `workers.coderAcpCopilot`/`workers.coderAcpClaudeCode` out of it unless
  you mean to override them on every bootstrap.
- Removing a key from your values file doesn't unset it in the release;
  set the value you want explicitly instead.
- Helm reuses values from the last *successful* revision. If a bootstrap
  fails, rerun it until it succeeds before bootstrapping the other worker.
- Core-app upgrades must reuse these settings too; see the
  [README](./README.md#phase-3-bring-workers-online).

## Registering credentials

Workers need a GitHub PAT (`coder-acp-copilot`) and/or an Anthropic API key
(`coder-acp-claude-code`) to drive their respective CLIs/SDKs. Register
these yourself, through either:

- The Portal's **Secrets** tab (**Register key**), or a direct
  `POST /api/v1/keys` call against the API, writes straight to Key Vault
  through token-manager's workload identity. No chart changes needed.
- Populating `secrets.keyVaultSecretNames.githubToken`/`.anthropicApiKey` in
  Key Vault yourself also works, as a static fallback — the worker only
  falls back to it when Token Manager has no credential registered.

## How the chart templates workers

Each worker's Deployment is templated by this chart
(`templates/workers/coder-acp-copilot/`,
`templates/workers/coder-acp-claude-code/`), reusing the common env
ConfigMap/Secret the rest of the app uses, but under their own
narrower-identity ServiceAccount (see "Worker identity isolation" below —
no Key Vault CSI mount). The script just flips
`workers.<name>.enabled: true` and sets
`workers.<name>.image.registry`/`.tag` with `helm upgrade --set`.

These are minimal background Storage Queue consumers, plus an MCPJungle
MCP-gateway sidecar:

- No AI Gateway/DevProxy sidecar (HAR capture).
- No Kubedock (in-task `docker build`/`docker run` support — see
  [`docs/architecture/kubedock.md`](../../docs/architecture/kubedock.md)
  for the intended production pattern).

Scenarios needing those two features aren't supported by this chart yet.
The one exception is local mode, where the opt-in shared `gateway`
Deployment captures HAR files for both workers instead of per-worker
sidecars (see [Local profile](./CONFIGURATION.md#local-profile)).

## MCP-gateway sidecar

Each worker Pod runs an [MCPJungle](https://github.com/mcpjungle/mcpjungle)
sidecar (`workers.<name>.mcpGateway`, enabled by default) that aggregates
MCP servers for the worker, mirroring docker-compose's
`mcp-gateway-copilot`/`mcp-gateway-claude-code` services:

- Uses the **0.4.7 stdio image pinned by multi-architecture digest** in
  `values.yaml`, retaining Node.js/`npx`, `uvx`, and remote HTTP/SSE MCP
  support. That release's
  [`start --host` flag](https://github.com/mcpjungle/MCPJungle/blob/974e2fabe4694d3b613d281e6e4e8d2fa3f6da74/cmd/start.go)
  binds the listener to `127.0.0.1:8080`. Development-mode registration is
  unauthenticated, so it must not listen on the Pod IP; omitting a Service
  does not prevent other pods from reaching a Pod IP.
- Templated as a **native sidecar** (`initContainers` entry with
  `restartPolicy: Always`; stable since Kubernetes 1.33, enabled by default
  since 1.29). Its **startup probe** gates the initial start of the worker
  queue consumer until `/health` succeeds, retrying every two seconds for
  up to approximately two minutes before restarting the sidecar.
  A readiness probe alone only controls Pod readiness, not worker startup.
  See the [Kubernetes lifecycle contract](https://kubernetes.io/docs/concepts/workloads/pods/sidecar-containers/#sidecar-containers-and-pod-lifecycle).
- Both probes execute the image's `curl` inside the container against
  `http://127.0.0.1:8080/health`, with a two-second request timeout.
  Kubelet HTTP probes use the Pod IP and cannot reach this loopback-only
  listener.
- Shares an `emptyDir` volume mounted at `/workspace` with the worker
  container (compose's `copilot_workspace`/`claude_workspace` volumes).
- The worker reaches it at `http://127.0.0.1:8080` (same Pod — no
  `Service` object needed).

Set `workers.<name>.mcpGateway.enabled: false` only if your scenarios never
configure MCP servers. If overriding the image, update its `digest` as
well as its `tag` (`digest` takes precedence), and verify that the image
supports the binding flags, `curl` probes, and your MCP transports.

Loopback binding excludes other pods, not containers or benchmark code
inside this worker Pod. It does not resolve the trusted-processor versus
untrusted-executor limitation described below.

## Worker identity isolation

Both ACP workers run benchmark-controlled agent code, so they get a
separate, narrower `ServiceAccount`/identity than the rest of the app:
`azure.workerWorkloadIdentityClientId`/`azure.workerServiceAccountName`
(Storage Blob/Queue only — no Key Vault access), instead of the shared
identity's Key Vault Secrets Officer role. Their pods also don't mount the
`kv-secrets` CSI volume. They still read `GITHUB_TOKEN`/`ANTHROPIC_API_KEY`
fallback values and `MONGO_CONNECTION_STRING`/`REDIS_PASSWORD` (needed to
claim/lock queue work) via `envFrom.secretRef` on the common K8s Secret —
that secret is synced by the `api` pod's own CSI mount, so the workers don't
need their own mount to receive it.

`scripts/generate-values-from-bicep.sh` picks up the worker identity's
outputs automatically if your Bicep deployment provisioned one; otherwise
worker identity defaults remain unchanged and a client ID is only required
once you set `workers.<name>.enabled: true`. A provisioned worker identity
must expose its client ID, service-account name, and namespace together.
Its namespace must equal the backend identity's namespace, which the
generator writes as `global.namespace`; missing or incompatible namespace
outputs are errors, not a fallback to `scope`.

**Known limitation**: full isolation needs worker code changes this chart
can't make alone. `coder-acp-copilot`/`coder-acp-claude-code` are a single
process today — the same container that claims Storage Queue work via Mongo
and Redis also spawns the benchmark agent subprocess, so the pod can't be
handed queue credentials without also handing them to the agent's
environment/filesystem. True separation (a trusted queue-processor process
with no agent execution, and an executor with zero backend credentials —
`automountServiceAccountToken: false`, no Mongo/Redis/API-key env) is
tracked as follow-up work, not part of this chart.

## Agent versions

`workers.coderAcpCopilot.agentVersion`/`.coderAcpClaudeCode.agentVersion`
must match the `agentVersion` in whatever version manifest you register.
The script's defaults point at the `-dev` manifests under each worker's
directory — intended for chart smoke-testing only. For anything beyond
that, pass a real version manifest (and matching
`imageTag`/`queueName`/`gitCommit`/`buildTime`), and keep `values.yaml`'s
`agentVersion` fields in sync.

Agent registration doesn't run automatically on `helm install`/`upgrade` —
rerun `scripts/bootstrap-workers.sh` (or `scripts/register-agent.sh`
directly) whenever you roll a new worker image or version.
