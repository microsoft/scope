# Configuration reference

Details on values.yaml conventions, ports, and image registries. For the
install steps, see the [README](./README.md).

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

Third-party images — the MCP sidecars and the local-mode emulators — use
the same `image` object with their own `registry`, so `global.imageRegistry`
never redirects them. Every workload's containers use
`global.imagePullPolicy` and its pods `global.imagePullSecrets`.
`local.enabled` switches the whole chart between Azure and local mode; see
[Local profile](#local-profile).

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

The opt-in `gateway`, `workers.postProcessor` and `modelScanners` images
aren't published to GHCR either. `scripts/kind-up.sh --full` builds them
and loads them into Kind (see [Local profile](#local-profile)).

## Local profile

`local.enabled` turns the chart into a self-contained development profile
for disposable clusters such as Kind (see the README's
[Local Kind (no Azure)](./README.md#local-kind-no-azure)); Azure stays the
default. When it's on:

- The chart generates the `secrets.k8sSecretName` Secret itself instead of
  syncing it from Key Vault, with the same keys pointing at
  namespace-local MongoDB, Redis, Azurite Blob/Queue and Lowkey Vault
  (`templates/local/`). Workload-identity labels, ServiceAccount
  annotations, the SecretProviderClass and CSI mounts aren't rendered,
  ServiceAccounts don't mount API tokens, and no `azure.*` value is
  required. The Secret holds no GitHub or Anthropic credentials; register
  your own through token-manager.
- `local.database` selects the **same database for every backend and the
  migration Job** through that Secret. Changing it rolls the backends (so
  their environment is refreshed) and creates a new migration Job, as does
  changing the migration image.
- `local.mongodb`, `local.redis`, `local.azurite` and `local.lowkeyVault`
  take `image` objects and `resources` like any service, plus `storage`
  for the persistent ones. `local.storageClass` uses the cluster default
  when empty. MongoDB, Azurite and Lowkey use PVCs; Redis is ephemeral.
- `local.nodePorts.enabled` turns the Portal, API and local Entra Services
  into NodePort Services on fixed ports (`portal`, `api`, `entra`).
  `scripts/kind-up.sh` enables it only on clusters it created with
  loopback-only port mappings to `127.0.0.1:5100`, `3100` and `8443`. Leave
  it off elsewhere: node ports are reachable on every node address.
- Only the **local token-manager container** receives Lowkey's mock
  identity endpoints and `NODE_TLS_REJECT_UNAUTHORIZED=0` for its
  self-signed certificate. No other service, and no Azure deployment,
  receives that relaxation.
- `local.entra` runs the existing entra-local emulator for sign-in against
  a seeded test tenant. It needs its leaf TLS Secret (`tlsSecretName`) and
  public CA ConfigMap (`caConfigMapName`), plus `portal.authEnabled` and a
  Portal image built for that tenant. Only the emulator mounts the private
  key; the API trusts the public CA and keeps strict signature, issuer and
  audience verification. A Job registers `portalOrigins` as redirect URIs.

These opt-in sections complete the local Linux pipeline; all default to
disabled, and `scripts/kind-up.sh --full` enables them with both ACP
workers and `local.entra`:

| Values | Adds |
|---|---|
| `gateway` | Shared AI gateway that records HAR captures. Both ACP workers route model traffic through it. Requires `local.enabled`. |
| `workers.postProcessor` | Post-processing queue consumer; an init container registers its handler versions first. |
| `modelScanners.copilot`, `modelScanners.anthropic` | Model-discovery CronJobs, created with `suspend: true` until you register provider keys. |

The emulators are unauthenticated and use public development keys: never
expose a local release, and create a new one rather than switching an
existing Azure release to local mode.

## Not covered

Bring your own ingress controller, TLS/cert-manager, and DNS — this chart
doesn't configure any of them.
