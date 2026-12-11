# Configuration reference

Details on values.yaml conventions, ports, and image registries. For the
install steps, see the [README](./README.md).

## Local profile

Layer `-f deploy/helm/scope/values-kind.yaml` to opt into `local.enabled`.
This replaces Azure secret syncing with an ordinary Kubernetes Secret,
removes workload identity/CSI mounts, and deploys namespace-local
MongoDB, Redis, Azurite Blob/Queue and Lowkey Vault. No `azure.*` value is
required in this mode. Azure defaults are unchanged when it is off.

- `local.database` selects the **same database for every backend and the
  migration Job** through the common Secret. Changing it rolls every
  backend (so their environment is refreshed) and creates a new migration
  Job, as does changing the migration image.
- `local.mongodb`, `local.redis`, `local.azurite` and `local.lowkeyVault`
  provide emulator images and resources; persistent services also have
  `storage` sizes. `local.storageClass` uses the cluster default when
  empty. MongoDB, Azurite and Lowkey use PVCs; Redis remains ephemeral.
- `secrets.k8sSecretName` names the generated local connection Secret.
  It contains no GitHub/Anthropic credentials. Register provider keys
  yourself through token-manager if needed.
- Only the **local token-manager container** receives Lowkey's mock
  identity endpoints and `NODE_TLS_REJECT_UNAUTHORIZED=0` for its
  self-signed certificate. No other service or Azure deployment receives
  that relaxation. Do not expose this local development environment.
- `local.full` adds the Linux coding workers, shared HAR gateway,
  post-processing/version registration and credential-gated model-scanner
  CronJobs. `scripts/kind-up.sh --full` also enables `local.entra.enabled`
  and builds the Portal against the existing local Entra emulator.
- `local.entra` configures only the local IdP, leaf TLS Secret and public
  CA ConfigMap. The API mounts no IdP private key and retains strict
  signature/issuer/audience verification. All public client settings are
  baked into the local Portal; Azure auth defaults are unchanged.

Use a new local cluster/release, not an in-place conversion of an Azure
release. See the [Kind guide](../../../website/src/content/docs/getting-started/local-kind.md)
for local image building/loading, explicit kubeconfig commands and cleanup.
The remaining configuration examples in this document target Azure.

## Bring your own secrets

Port-forward the Portal if it isn't already running (see README "Verify"):

```bash
# Use global.namespace from your values file (scope unless customized).
NAMESPACE=scope
# 80 is the default portal.port; see "Ports" below.
kubectl -n "$NAMESPACE" port-forward svc/scope-portal 5100:80
```

Then, at <http://localhost:5100>:

1. Go to the **Secrets** tab.
2. Click **Register key**.
3. Add your GitHub token and Anthropic API key.

> See [Workers](./WORKERS.md#registering-credentials-another-way) for other
> ways to register these credentials (a raw Key Vault secret, or the API
> directly).

### GitHub OAuth token for the Copilot worker

The `coder-acp-copilot` worker needs a scopeless GitHub OAuth token (not a
personal access token). Generate one with:

```bash
pnpm get-copilot-token
```

Follow the device-code prompt to approve access, then register the printed
token as the GitHub secret key in the Portal's **Secrets** tab above.

## Values conventions

See [`values.yaml`](./values.yaml) for the full set of configurable values.
Every service section supports:

- `enabled`
- `image.repository`, `image.tag`, `image.registry`
- `replicas`
- `resources`

`image.registry` overrides `global.imageRegistry` for a single image. The
workers use this (they pull from ACR, not GHCR), as does `jobs.dbMigrate`
(which needs a separate `:builder`-tagged image — see
`templates/jobs/db-migrate.yaml`).

`image.digest`, when set for a service image, takes precedence over its tag
and `global.imageTag`. The MCP sidecars use this to pin the verified
`0.4.7-stdio` multi-architecture image. To change their release, update the
digest too; changing only `image.tag` leaves the pinned image unchanged.

## Ports

The portal image's nginx
([`apps/portal/nginx.conf`](../../../apps/portal/nginx.conf)) listens on
port 80 and proxies API routes to `http://api:80`. The chart keeps both
fixed, so each port value only moves the other side of its Service:

- `api.port` is the port the API container listens on (its `PORT`). The
  `api` Service always listens on 80 and forwards to it. In-cluster clients
  (`SCOPE_MT_API_URL`, the judge), the API ingress, and
  `kubectl port-forward svc/api <local-port>:80` all go through the
  Service.
- `portal.port` is the portal Service's port, which its ingress and
  `kubectl port-forward svc/scope-portal <local-port>:<portal.port>` use.
  The container always listens on 80.

A browser request reaches the API through these ports:

```mermaid
flowchart LR
    Client[Browser, ingress, or port-forward] -->|portal.port| PortalService[Portal Service]
    PortalService -->|80| Nginx[Portal container: nginx]
    Nginx -->|http://api:80| ApiService[api Service]
    ApiService -->|api.port| Api[API container]
```

`helm install` and `helm upgrade` print the port-forward commands for your
values.

## Namespace and workload identity

All chart resources use `global.namespace`. It must match both Bicep
federated-identity subjects:

- `workloadIdentityServiceAccountNamespace` for the backend identity.
- `workerWorkloadIdentityServiceAccountNamespace` for the worker identity,
  when provisioned.

For example, to deploy into `scope-benchmarks`, provision **both** Bicep
namespace parameters as `scope-benchmarks` and keep the generated
`global.namespace: "scope-benchmarks"`. Use `--namespace scope-benchmarks`
with Helm and `scripts/bootstrap-workers.sh`, and `-n scope-benchmarks`
with `kubectl`. Always pass the same values file to worker bootstrap.
Changing only Helm's release namespace does not change `global.namespace`
or reconfigure Azure federation.

The generator requires the backend namespace output. Worker identity
outputs may all be absent for a backend-only deployment; if any are
present, the client ID, service-account name, and namespace must all be
present and their namespace must equal the backend's. Older deployments
missing namespace outputs must be re-deployed with the updated Bicep
outputs before generating values.

## Image registry strategy

By default, the six core services (api, portal, judge, token-manager,
scheduler, report-generator) pull from `global.imageRegistry`
(`ghcr.io/microsoft` by default — public images published by
[`.github/workflows/publish-images.yml`](../../../.github/workflows/publish-images.yml)).
No registry build step is required for these.

If you publish your own fork's images, override the registry:

```bash
NAMESPACE=scope # Must match global.namespace in my-values.yaml.
helm install scope deploy/helm/scope -n "$NAMESPACE" \
  -f my-values.yaml \
  --set global.imageRegistry=ghcr.io/<your-fork-owner>
```

The two ACP worker images are different — they're never published to GHCR.
`scripts/bootstrap-workers.sh` builds and pushes them to the ACR instance
`deploy/azure/` provisions. See [Workers](./WORKERS.md).

## Not covered

Bring your own ingress controller, TLS/cert-manager, and DNS — this chart
doesn't configure any of them.
