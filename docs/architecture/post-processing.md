# Post-Processing Pipeline

The post-processing pipeline generates derived artifacts from completed benchmark runs. It is designed as an extensible handler-based system — currently it produces ATIF (AI Tool Interaction Format) trajectory files, but the architecture supports adding future post-processing steps without modifying the core framework.

## Architecture Overview

```mermaid
flowchart LR
    CW[Coder worker] -->|run-terminal wake-up| SC[Scheduler]
    SC -->|queue message| PP[Post-process handler]
    PP -->|persist terminal claim, then notify| SC
    SC -->|eligible attempt, drained DAG| API[Report trigger API]
```

`HandlerDispatcher` is the only post-process scheduler. It evaluates persisted
state on notifications and in a bounded polling safety net. The legacy flat
post-processor fields remain for compatibility, not as dispatch authority.
`GET /health` is public. `POST /handlers/register` and both `/notify/*`
routes require `Authorization: Bearer <SCHEDULER_CONTROL_TOKEN>` and cap
the body at 64 KB. Provision the credential only for the scheduler and its
trusted clients; missing credentials do not open the control plane.

## ATIF Generation

[ATIF](https://github.com/AISafety-ATIF/specification) (AI Tool Interaction Format) is an open specification for recording AI agent tool interactions. The post-processor converts HAR (HTTP Archive) recordings captured during benchmark runs into ATIF trajectory files using the [`atifact`](https://github.com/waldekmastykarz/atifact) package (pinned to `^0.10.1`, which extracts trajectories from both HTTP/SSE exchanges and WebSocket exchanges in a HAR).

### Flow

1. Queue message arrives: `{ type: "atif", requestId, runId }`
2. Worker fetches the request document from MongoDB
3. For each iteration turn with a `harUrl`:

    - Downloads the HAR blob from Azure Blob Storage
    - Calls `atifact`'s `parseHar()` to convert HAR → ATIF v1.7 trajectory
    - Uploads a claim-specific `atif.trajectory.json` (a late owner cannot overwrite its successor's blob)
    - Updates `run.turns.$.atifUrl` only under the current handler ownership filter

4. On success, stamps `run.handlerStatus["pp-atif"] = { status: "done", version: N }` (while legacy `run.postProcessorVersion` / `run.postProcessorStatus` may still be mirrored during the transition)
5. Triggers any downstream handlers once the scheduler sees the dependency graph is satisfied. (Reports are **not** a DAG handler — see [Report Triggering](#report-triggering-on-dag-drain).)

### Blob Storage Layout

```javascript
{requestId}/
  runs/{runId}/
    iteration-1/{claimId}/
      atif.trajectory.json
    iteration-2/{claimId}/
      atif.trajectory.json
```

### API Endpoints

| Endpoint | Description |
| --- | --- |
| `GET /api/v1/requests/:id/atif?iteration=N` | Download ATIF for the latest run |
| `GET /api/v1/requests/:id/runs/:runId/atif?iteration=N` | Download ATIF for a specific run |

The `iteration` query parameter is mandatory for the ATIF endpoints. ATIF files are also included in archive exports as `iteration-{N}.atif.trajectory.json`.

## Handler Interface

The post-processor uses a registry pattern for extensibility:

```typescript
interface PostProcessHandler {
  readonly type: string;
  readonly version: number;
  readonly autoBackfill: boolean;
  process(message: PostProcessorMessage, ctx: HandlerContext): Promise<void>;
}

interface PostProcessorMessage {
  type: string;        // Handler type to invoke ("atif" | future types)
  requestId: string;
  runId: string;
  handlerVersion?: number; // Absent on legacy deliveries
  iteration?: number;  // If omitted, process all iterations
}

interface HandlerContext {
  blobStorage: BlobStorage;
  collection: Collection<RequestDocument>;
  claimId: string;
  ownerFilter: Filter<RequestDocument>;
  log: (level: string, msg: string) => Promise<void>;
}
```

Handlers are registered at startup in `index.ts`:

```typescript
const processor = new PostProcessor(config);
processor.registerHandler(new AtifHandler());
processor.start();
```

## Idempotency and Dispatch Semantics

Post-processing delivery is treated as **at-least-once**. Queue messages may be duplicated or redelivered, and the scheduler may enqueue a handler message before the corresponding `queued` marker is durably written back to MongoDB.

To keep this safe, idempotency is enforced at the **post-processor worker entrypoint**, not inside each individual handler:

1. The scheduler decides whether work is needed from `run.handlerStatus[handlerId]` + handler metadata (`version`, `autoBackfill`).
2. The worker re-checks that same eligibility when a message is dequeued, scoped to the specific `runId`.
3. Each acquisition writes a new UUID `claimId` and a two-minute `leaseExpiresAt` on `run.handlerStatus[handlerId]`. The worker renews every 40 seconds under `ownerFilter`: request `_id`, exact `run._id`, `processing`, and the same claim ID. A live duplicate defers its delivery. An expired or pre-lease claim is recoverable by queue redelivery or scheduler redispatch. Stop old workers that do not honor these fences before cutover.
4. **Artifact publishers:** put blobs in the claim namespace and include `ctx.ownerFilter` in the database write that publishes each result pointer. An ownership check *before* uploading to a shared blob key is not a fence. Old claim blobs may remain unreferenced; readers use the persisted pointer.
5. Only a matched worker terminal write may notify. `POST /notify/handler-complete` carries `{requestId, runId, handlerId, status, claimId}`. The scheduler reads the exact persisted generation; it never sets terminal status from the payload. Matching duplicates re-evaluate eligibility, while stale callbacks have no effect.
6. Downstream messages also carry `dispatchId` and `dependencyClaims` (immediate parent ID to terminal claim ID, or `null` for a migrated row). Include `dependencyClaimFilter(dependencyClaims)` when acquiring, renewing, and publishing. If a parent changes before pickup, discard the stale message and remove **only** the matching `queued`/`dispatchId` entry. If it changes during execution, the old owner cannot publish or renew; a fresh delivery can take over after expiry.

### Adding a New Handler

1. Create a new file in `apps/workers/post-processor/src/handlers/`
2. Implement the `PostProcessHandler` interface
3. Register it in `index.ts` via `processor.registerHandler(new MyHandler())`
4. Update the dispatcher (if needed) to send messages with the new `type`

## Testing

The `AtifHandler` has two complementary test suites:

- `atif-handler.test.ts` — unit tests for the handler's orchestration logic (iteration selection, blob download/upload, `atifUrl` update, and the skip/error branches). It mocks `atifact`'s `parseHar`, so it does not exercise the real HAR conversion.
- `atif-handler.websocket.test.ts` — runs the **real** `parseHar` against a committed fixture (`__fixtures__/websocket-capture.har.json`) to pin the WebSocket-in-HAR trajectory extraction added in atifact 0.10.0. The fixture mirrors the `_webSocketMessages` envelope the AI gateway produces, so a future `atifact` upgrade that regresses WebSocket parsing fails this test.

## Version Management

The post-processor uses a version-based re-processing scheme:

- Each handler is registered independently in the `services` collection using a `post-process-handler` document keyed by handler ID (for example `pp-atif`)
- Each registration stores the handler `version`, queue name, selector, `autoBackfill` behavior, and `dependsOn` DAG edges
- The scheduler compares each request's per-handler status/version state (for example `run.handlerStatus["pp-atif"]`) against the registered handler entry for that selector
- Requests with missing or outdated handler state are re-dispatched for that specific handler once its dependencies are satisfied

This allows deploying handler improvements and having them automatically applied to historical data.

## Handler Registration

Each post-process handler declares its DAG metadata in a `handler.yaml` file colocated with the worker (e.g. `apps/workers/post-processor/handler.yaml`). This mirrors the coding-agent `agent.yaml` registration pattern.

```yaml
# apps/workers/post-processor/handler.yaml
_id: pp-atif
type: post-process-handler
version: 1
queue: post-processor-queue
selector: atif
autoBackfill: true
dependsOn: []
```

On deploy, a generic registration script — `packages/shared/src/scripts/register-handler.ts` — reads the `handler.yaml` pointed to by `HANDLER_YAML_PATH`, waits for the scheduler's `/health`, and POSTs the parsed document to `${SCHEDULER_URL}/handlers/register` (with retry). The scheduler validates the document, runs a cycle check against the existing topology, and upserts it into the `services` collection via `HandlerDispatcher.registerHandler`. **Workers never write to the `services` collection directly** — the scheduler is the sole owner.

Because handler topology changes only on registration, the scheduler caches it
for five minutes by default (`SCHEDULER_HANDLER_CACHE_TTL_MS`). Registration
checks the graph against a fresh read and invalidates the cache after upsert.

> The topology cache assumes a single scheduler replica. Registration invalidation is process-local. Before scaling out, add cross-replica invalidation or account for stale topology until the TTL expires.

```mermaid
flowchart LR
    YAML[handler.yaml] --> SCRIPT[register-handler.ts]
    SCRIPT -->|"POST /handlers/register"| SCH[Scheduler]
    SCH -->|"validate + cycle check + upsert"| SVC[(services collection)]
```

**Where it runs:**

- **Docker Compose:** one `register-handler-<worker>` init service per handler (e.g. `pp-atif`) runs the packaged `register-handler.js`, gated on the scheduler being up. The worker waits for its registration service to complete.
- **Kubernetes:** deployment manifests are external to this checkout. Set `SCHEDULER_URL` on the registration Job and notifying workers to the **actual deployed Service URL**; no Kubernetes DNS name is assumed. Provision the same bearer from a Secret on trusted workloads and restrict network access. The Job runs `node packages/shared/dist/scripts/register-handler.js`.

## Experiment handlers

Experiment handlers use the same `services` registration endpoint but declare
`type: experiment-handler` and `dependencyMode: all-runs`. Their dependencies
name run-level DAG handlers. The coordinator projects those dependencies for
the current Experiment's exact request/run vector and dispatches only its
embedded current execution.

The built-in `pp-readout` waits for `pp-atif` on **every exact run**. Run the
`post-processor` and `readout` Compose profiles together. An ATIF handler
failure blocks dispatch; a failed coding outcome is still reportable.
A completed ATIF handler may have no trajectory for a turn without a HAR.
Readout uses the available gate and outcome evidence for that turn, without
inventing trajectory steps.

The queue message identifies the Experiment and execution, execution version,
handler version, and claim token. Readout supports the full native Experiment
population (up to 250,000 members). `ExperimentStore.iterateExecutionRequestPages`
checks the payload and ordered identity fingerprints, then supplies vector
positions in order. Project-scoped request and archive lookups use at most
eight pairs per page. Each position must resolve its exact run; a newer
embedded attempt is not a substitute.

The structured artifact lists **every member** in vector order. Code, not
the model, computes profile membership, outcome totals, turn pass counts,
criterion pass/fail/skip counts, and recorded trajectory counts. For prose,
the model sees those totals plus bounded details from the first eight
members: at most four turns, twelve criterion definitions, and two ATIFs per
member. ATIF reads are sequential; each blob is limited to 256 KiB both on
the wire and after gzip inflation. An oversized trajectory is counted as
omitted, not parsed. Other blob errors fail the read. Bounded previews retain
native ATIF observations and tool results, not entire transcripts.

The serialized tool-free request (system and user text) fits 64 KiB, including
space for correction feedback. Samples may be reduced further to fit. The
artifact records which runs the model saw, sampled turn/trajectory counts,
oversized omissions and whether detail was truncated. Markdown shows the
same coverage and at most 32 manifest rows; use structured JSON for the full
list. Each finding cites an exact sampled request/run pair. Its excerpt may
quote or paraphrase the evidence; publication checks the IDs, any iteration
and criterion, and the nonempty 1,024-character excerpt limit, not a text match.
Model output is capped at 64 KiB before parsing. Only invalid model
output (including invented references) is corrected, at most twice, with a
fresh evidence-only request; transport failures are not model repairs.
Markdown is capped at 256 KiB. The exhaustive structured JSON does **not**
share the model or Markdown budget. Attempt-local SQLite scratch indexes
hold ordered members and profile membership on disk, including the case where
all members share one profile or every member has its own. The worker emits
the ordinary `scope.experiment-readout@1.0` document in 64 KiB blocks, with
two 1 MiB Azure upload buffers. `runs[]` remains exhaustive and in vector
order; each `profiles[].requestIds` contains all of that profile's members
in vector order. No new artifact type, URL, shard lookup, or reader migration
is required. Temporary disk must accommodate the fixed-vector verification
index and manifest; temporary resources close on completion or error.

Template consumers should serialize **`prepareReadoutPrompt(evidence).modelEvidence`**
(`ReadoutModelEvidence` in `apps/workers/readout/src/prompt.ts`). This plain
JSON DTO contains the experiment and execution IDs, exact population totals,
full rollups for the represented profiles, coverage, and explicitly labeled
`samples` with their exact request/run IDs. It does not contain a cursor,
all-member manifest, or artifact writer. Narrative run/profile previews are
not the downloadable readout.

`GET /api/v1/experiments/:id/executions/:experimentExecutionId/reports` returns
the exact execution's reports newest first. The global report endpoint resolves
the same append-only document, and the nested `/structured` route proxies its
schema-validated JSON artifact. The worker derives Markdown from that JSON and
atomically publishes the execution report pointer with final handler completion.
Internal handler, queue, and schema identifiers retain `readout` because they
identify this synthesis implementation rather than a public report type.

After exact current `pp-readout` completion, the Experiment coordinator
evaluates configurable `subject: experiment` report templates. Manual
revision-selected templates and automatic `always` templates can queue
independently. Linked-run templates read assigned run-template IDs from each
exact run attempt, never from report existence, then wait for every matching
`{ requestId, runId, runTemplateId }` report. Unused links are
`not-applicable`; failed dependencies block only that template.

Each generated report freezes `templateVersionId`, version number, and content
fingerprint. Initial generation has one deterministic logical report identity
per exact execution/template/version. Retries append report versions in the
same execution and never upgrade template content. Exact-execution claims and
final compare-and-swap publication prevent stale workers from moving current
pointers; queued-summary polling repairs dropped notifications.

Experiment-handler logs are persisted under the exact execution and streamed
through
`GET /api/v1/experiments/:id/executions/:experimentExecutionId/logs`. Queue
processors use `experimentExecutionId` as the log attempt key, so superseded
executions remain independently replayable and cannot inherit logs from a newer
current attempt. See [Experiments](experiments.md) for the execution and
rollover contracts.

The post-processor image includes all `handler*.yaml` manifests from its package.
Each registration job sets `HANDLER_YAML_PATH` to the manifest it registers.
To **change a registration**, edit that manifest (bump `version`, adjust `dependsOn`, etc.) — no code or migration changes are needed for registration.

## Report Triggering on DAG Drain

Reports are intentionally **not** modeled as a DAG handler. The report-generator
worker is keyed by `reportId` and requires a `templateId`, whereas the DAG
dispatches a generic `{ type, requestId, runId }` message — so a report node
could never process a DAG message. Reports are also fundamentally different from
post-process handlers: they are parameterized (per `templateId`), N-per-run (one
per matching template), and trigger-gated (each template has its own
`ReportTrigger`).

Instead, the scheduler watches for a run's handler DAG to **drain** and then
calls the existing `POST /api/v1/reports/trigger` endpoint, which evaluates every
active template's trigger and creates the properly-templated `ReportDocument`(s).

```mermaid
flowchart LR
    RT["run done"] --> DAG["scheduler dispatches DAG<br/>(pp-atif → …)"]
    DAG -->|"all handlers terminal"| DR{DAG drained?}
    DR -->|yes| TRIG["POST /api/v1/reports/trigger<br/>{ projectId, requestId, runId }"]
    TRIG --> API["API evaluates each template trigger<br/>→ ReportDocument + report-queue {reportId}"]
    API --> RG["report-generator (unchanged)"]
```

**Drain definition.** A handler is _terminal_ when its status is `done` or
`failed`, **or** when its status is absent but a transitive dependency `failed`
(so it can never run — effectively blocked). The DAG is drained when every
registered handler is terminal. An **empty registry waits**; it never publishes
reports or marks a pending attempt complete.

**Trigger regardless of handler success.** A flaky handler must not block report
generation (reports analyze the run/ATIF), so the scheduler triggers reports
whenever the DAG drains — not only when every handler succeeded.

**Durable, attempt-scoped delivery.** Migration 038 records the first eligible
`run.finishedAt` (see [cutover](db-migrations.md#existing-migrations)). It does
not backfill reports or mark history complete. The scheduler claims the observed
terminal handler snapshot with `run.reportTriggerClaim = {claimId, leaseExpiresAt}`.
Only a successful API acknowledgement and the same project, request, run and
claim can set `run.reportsTriggeredAt`. A crash or lost response leaves the
intent for the next owner after expiry. Each report scan advances by `_id` and
wraps at a fixed upper bound; undrained runs cannot monopolize every batch.

The API persists the first matching template IDs, **including an empty list**,
on the exact project/request/run. Each match upserts one stable `reportId` for
`[projectId, requestId, runId, templateId]`; its report row owns queue-delivery
intent. A partial batch resumes the same plan. `enqueuedAt` is set only after
the send is acknowledged, under its own `enqueueLease.claimId`. An ambiguous
send can redeliver `{reportId}` after lease expiry, but cannot create another
logical report. The report worker claims `pending` (or an expired `generating`
row) before running the model. Its renewable `generationLease.claimId` fences
reporter, content and error writes. Live duplicates defer; terminal duplicates
ack without model work. Temporary snapshots are claim-specific, and automatic
reports read evidence from their pinned run. A crash can repeat model work, not
replace a successor's published content. This lease does not provide a
transaction across separate insight records. Manual `{requestId}` triggers
intentionally create fresh reports.

Single, bulk and template-triggered manual publications insert the random-ID
report as a durable outbox row **before** authorizing its exact attempt.
`manualApprovalPending` prevents a worker claim until admission; an invalidated
attempt or deleting Experiment rejects admission without sending a message.
The request publication version and the Experiment root version fence deletion
snapshots; a failed insert creates no request-side lock. Even if the insert
acknowledgement is lost, the API dispatcher polls `manualDeliveryAfter` and
resumes the same persisted ID. It uses the same enqueue lease as automatic
delivery. Worker progress is proof of delivery; no second send is needed for
a generating or terminal report. This does not deduplicate separate intentional
manual POSTs. See [migration 043](db-migrations.md#migration-043-manual-report-delivery).

Drain old, unfenced consumers and deploy the exact-attempt trigger API before
starting this scheduler; an older API does not implement this idempotency contract.

**Where it fires.** `maybeTriggerReports(requestId, runId)` runs at the end of
`onRunTerminal` (handles already-drained runs), both branches of
`onHandlerComplete` (success **and** the failure early-return, since a failure can
drain the DAG by blocking descendants), and a `pollTriggerReports()` scan in the
scheduler's 30s poll loop (durable backstop for dropped notifications).

The scheduler reaches the API via `API_URL` (`http://api:80` in Compose).

## Status Lifecycle

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> processing
    processing --> done
    processing --> failed
```

| Status | Meaning |
| --- | --- |
| *(absent)* | Run hasn't been dispatched for post-processing yet |
| `queued` | Message sent to queue, awaiting pickup (best-effort marker; the worker entrypoint is authoritative) |
| `processing` | Worker is actively processing |
| `done` | Post-processing completed successfully |
| `failed` | Handler failed for the stamped version. It is terminal for this generation; an auto-backfill version upgrade can retry it. |

## Configuration

| Environment Variable | Default | Description |
| --- | --- | --- |
| `AZURE_STORAGE_QUEUE_POSTPROCESSOR` | `post-processor-queue` | Queue name for ATIF post-processor messages |
| `SCHEDULER_PP_POLL_INTERVAL_MS` | `30000` | Scheduler backfill polling interval |
| `BATCH_SIZE` | `1` | Messages to process per poll (worker-side) |
| `POLL_INTERVAL_MS` | `5000` | Worker queue polling interval |
| `SCOPE_MT_API_URL` / `API_BASE_URL` | `http://localhost:3001` | API URL used by report Copilot tools |
| `SESSION_TIMEOUT_MS` | `300000` | Timeout for report Copilot SDK sessions |
| `SCHEDULER_URL` | _(unset)_ | Scheduler base URL — used by handlers to notify completion and by the register-handler script to reach `/handlers/register` |
| `SCHEDULER_CONTROL_TOKEN` | _(none)_ | Shared bearer for trusted scheduler clients; required for mutations, not for health |
| `API_URL` | `http://api:80` | API base URL the **scheduler** uses to call `POST /api/v1/reports/trigger` when a run's handler DAG drains |
| `HANDLER_YAML_PATH` | _(unset)_ | Path to a handler's `handler.yaml`, read by the generic `register-handler` script |

## Infrastructure

- **Queues:** Azure Storage Queues (`post-processor-queue` for ATIF, `report-queue` for reports)
- **Blob Storage:** `snapshots` container (shared with HAR, tool-calls, and other artifacts)
- **Database:** MongoDB `requests` collection (`run.handlerStatus` map keyed by handler ID, with deprecated `run.postProcessorStatus` / `run.postProcessorVersion` compatibility fields during migration)
- **KEDA:** ScaledObject scales the worker to zero when queue is empty
- **Handler registration:** declarative `handler.yaml` per worker → generic `register-handler` script → scheduler `POST /handlers/register` (sole writer to the `services` collection). A Kubernetes Job runs the script on each deploy; Docker Compose uses per-handler init services. See [Handler Registration](#handler-registration).