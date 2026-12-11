# System Overview

Scope is a platform for benchmarking AI coding agents. It orchestrates multiple coding agents (Claude Code, GitHub Copilot, VS Code Web), sends them tasks through configurable scenarios and personas, judges the quality of their output, and tracks everything with real-time logging.

The entire stack — application code, Azure infrastructure, and Kubernetes GitOps manifests — lives in a single monorepo.

## Architecture

```mermaid
flowchart TB
    subgraph App["scope-mt-app"]
        CLI["CLI"]
        Portal["Portal (React)"]
        API["API (Express)"]
        Judge["Judge"]
        GW["AI Gateway<br/><i>Rust TLS proxy</i>"]
        subgraph Workers["Coding Agent Workers"]
            Claude["coder-acp-claude-code"]
            Copilot["coder-acp-copilot"]
            VSCodeElectron["coder-vscode-electron"]
        end
    end

    subgraph Azure["Azure Managed Services"]
        Queues["Storage Queues"]
        CosmosDB["CosmosDB (MongoDB API)"]
        Redis["Azure Managed Redis"]
        KV["Key Vault"]
        Blob["Blob Storage"]
    end

    subgraph AKS["AKS Cluster (GitOps)"]
        Flux["FluxCD"]
        ESO["External Secrets Operator"]
        ASO["Azure Service Operator"]
        KEDA["KEDA (Autoscaler)"]
    end

    subgraph AI["AI Providers"]
        CopilotAPI["GitHub Copilot API"]
        AnthropicAPI["Anthropic API"]
    end

    CLI -->|submit tasks| API
    Portal -->|manage runs| API
    API -->|enqueue| Queues
    Queues -->|dequeue| Workers
    Workers -->|persist results| CosmosDB
    Workers -->|snapshots| Blob
    Workers -->|real-time logs| Redis
    Workers -->|invoke| Judge
    VSCodeElectron -->|"TLS intercept<br/>HAR capture"| GW
    GW --> AI
    Redis -->|SSE stream| API
    API -->|stream logs| CLI
    API -->|stream logs| Portal
    ESO -->|sync secrets| KV
    KEDA -->|scale workers| Queues
    Flux -->|deploy| App
```

## Repository Structure

| Folder | Purpose | Tech Stack |
|--------|---------|------------|
| `scope-mt-app/` | Application code: API, CLI, portal, judge, coding agent workers | TypeScript, pnpm workspaces, Docker |
| `scope-mt-infra/` | Azure infrastructure provisioned via `azd up` | Bicep, Azure Developer CLI |
| `docs/` | Central documentation hub (this folder) | Markdown |

## Application Packages

| Package | Description |
|---------|-------------|
| `api` | Express.js REST API — routes requests to workers, streams logs via SSE |
| `cli` | CLI tool for submitting tasks, streaming logs, and running benchmarks |
| `portal` | React web UI for managing runs, viewing insights, and configuring criteria |
| `judge` | Evaluates coding agent output against scenario criteria |
| `shared` | Shared types and utilities |
| `workers/coder-acp-claude-code` | Claude Code agent via Agent Client Protocol (ACP) |
| `workers/coder-acp-copilot` | GitHub Copilot agent via Agent Client Protocol (ACP) |
| `gateway` | AI Gateway — shared Rust TLS-intercepting proxy with plugin architecture (HAR capture, future: token refresh, rate limiting) |
| `evaluations/static-prompts` | Developer-run static prompt quality and user-controlled prompt red-team suites |

## Data Flow

### User authentication

Configured human callers send the **IdP access token unchanged** on each API call.
The API verifies its signature/claims before resolving an active Scope UUID and role
through Redis (hit: no Mongo) or an exact `(idp, tid, oid)` Mongo lookup (miss/outage).
Only `POST /api/v1/users/me` performs JIT/profile/`lastLoginAt`/bootstrap writes.
Every GET is read-only. Enrollment responses use no-store, and clients must not 
prefetch or poll the POST.

The Portal calls that POST first after an IdP callback; cached-account
reloads use plain `/users/me`. All application queries wait for the handshake, and
the API response—not MSAL claims—owns the Scope identity/role. Enrolled CLI bearers
remain compatible; new identities must explicitly enroll. Full RBAC/ownership,
interactive CLI login, and Scope internal-token plans are deferred; existing public
and anonymous rollout behavior is preserved.

The access cache has a fixed/non-sliding TTL (`AUTH_USER_CACHE_TTL_SECONDS`, default
300 seconds), is namespaced by the Mongo database and identity tuple, and never
stores tokens. DB-only role/disable changes can remain stale until expiry; Redis
failure falls back to Mongo. See [Authentication & RBAC](auth-rbac.md) for the method
walkthrough, failures, cache isolation, and implemented/deferred boundary.

### Benchmark execution

1. **Submit** — A user submits a task via CLI or Portal, selecting a worker, model, criteria, and optionally an agent version. The API validates the selection (model must be in `supportedModels`, version must be active, at least one criterion required), resolves the agent version's queue, creates a run record in CosmosDB, and enqueues a message.
2. **Execute** — KEDA scales the target worker pod from 0→N. The worker dequeues the message, spins up the coding agent, and executes the task. The worker stamps `workerVersion` (exact build identity) on the run.
3. **Stream** — Workers publish real-time log events to Redis Pub/Sub. The API relays these as SSE streams to the CLI/Portal.
4. **Judge** — After the agent completes, the worker invokes the Judge to evaluate output against criteria. Results (pass/fail per criterion, scores) are persisted to CosmosDB.
5. **Snapshot** — Each iteration's workspace is snapshotted to Blob Storage for later inspection.

> A run may execute as a sequence of **gates** (`Select → Build → Test → Run →
> Deploy`), each with its own prompt, criteria subset, and iteration budget,
> running stop-on-failure against the same workspace. Requests without an explicit
> gate configuration run as a single Select gate (identical to before). See the
> [gates design doc](../design/gates.md) and
> [app-design.md](app-design.md#gates--multi-phase-evaluation-pipeline).

## Prompt Evaluation

Scope's own prompt templates and its user-controlled AI instruction boundaries
are tested by separate developer-run tracks:

- **Static quality** executes production TypeScript prompt composition, then
  grades generated outputs with deterministic checks and the Python Azure AI
  Evaluation SDK.
- **Cloud red teaming** inserts generated attacks at reviewed user-controlled
  fields while preserving the production wrapper, roles, ordering, and tools.

Curated inputs, rubrics, profiles, and policy are committed. Generated model
responses, cloud downloads, manifests, summaries, and findings are written
under the ignored `evaluations/static-prompts/results/` tree. These suites are
explicit local workflows, not part of normal tests or CI. See
[Prompt Evaluations](prompt-evaluations.md) for the inventory, exact request
composition, commands, limitations, and maintenance rules.

## Benchmarking Configuration

| Config Folder | Description |
|---------------|-------------|
| `config/scenarios/` | Task definitions with acceptance criteria |
| `config/personas/` | Simulated user profiles (personality, experience level, verbosity) |
| `config/criteria/` | Reusable evaluation criteria with DAG dependencies |
| `config/traits.yaml` | Trait definitions for persona composition |

## Infrastructure Layers

### Local Kubernetes

The [Scope Helm chart](../../deploy/helm/scope/README.md#local-kind-no-azure)
also has an opt-in local mode (`local.enabled`, the chart's single mode
switch). It runs the existing core services with namespace-local MongoDB,
Redis, Azurite Blob/Queue and Lowkey Vault instead of Azure resources. A
chart-generated Secret supplies one database/connection configuration to
all backends and the migration Job; workload identity and CSI
resources/mounts are not rendered. Only the local token-manager receives
the emulator's mock identity and self-signed TLS settings. Azure remains
the chart default, and the chart keeps one `values.yaml` with no overlay
files.

[`scripts/kind-up.sh`](../../scripts/kind-up.sh) creates a new named
cluster using an explicit kubeconfig and Docker/Podman provider, or
reuses one only with `--reuse-cluster` after verifying its API endpoint
and CA. It builds images for the node architecture and loads them without
a registry push, then installs/upgrades Helm with `--set` flags and
migration readiness. New clusters publish the Portal, API and local
sign-in on loopback-only host ports through fixed node ports, so they
need no port-forward. Upgrades reuse earlier release values so opt-in
settings survive. `--full` enables both Linux coding workers, the shared
HAR `gateway`, `workers.postProcessor`, suspended `modelScanners` and the
existing local Entra emulator (`local.entra`). Local sign-in retains the
normal PKCE/IdP verification and enrollment contract; it requires no Azure
tenant or Microsoft account. Without `--full`, the local Portal and API
are unauthenticated. The helper does not provision Azure, copy account
credentials, change the global Kubernetes context, or modify existing
clusters. Local mode is for development, not an untrusted-agent sandbox.
See the [Kind user guide](../../website/src/content/docs/getting-started/local-kind.md).

### Azure

| Layer | Location | Managed By | What |
|-------|----------|------------|------|
| **Azure Resources** | `scope-mt-infra/infra/bicep/` | `azd up` | AKS, VNet, Key Vault, CosmosDB, Redis, Storage, Private Endpoints, Managed Identities |

All Azure services are deployed behind **Private Endpoints** within the AKS VNet.

For the detailed 5-layer architecture model, see [Architecture Layers](architecture-layers.md).
