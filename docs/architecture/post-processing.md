# Post-Processing Pipeline

The post-processing pipeline generates immutable derived artifacts from exact
benchmark run attempts. It is an at-least-once handler DAG: coder workers notify
the scheduler when a run becomes terminal, the scheduler dispatches eligible
handlers, and the post-processor worker atomically claims one exact
`{requestId, runId, handlerId}` before execution.

## Handler DAG

```mermaid
flowchart LR
    Run[Exact completed run] --> Atif[pp-atif]
    Atif --> Taxonomy[pp-taxonomy]
    Atif --> Generic[Generic Experiment readout]
    Taxonomy --> Typed[Typed Taxonome readout]
```

`run.handlerStatus[handlerId]` is authoritative. The deprecated flat
`run.postProcessorStatus` and `run.postProcessorVersion` remain compatibility
mirrors for `pp-atif`.

### Claim and delivery semantics

Queue delivery is at least once. A worker claim:

1. matches the exact request and current run ID;
2. requires a completed run;
3. accepts absent or `queued` state;
4. defers a live duplicate, but allows takeover after the processing lease expires;
5. applies the handler version/backfill rule;
6. writes `status: processing` plus a fresh claim ID.

Handler publication and the terminal `done`/`failed` write both match that claim
token. Duplicate messages no-op, and work from a stale run attempt or stale
claim cannot publish into the current attempt.

## ATIF generation (`pp-atif`)

`pp-atif` converts each iteration's HAR recording with `atifact` and uploads the
canonical trajectory to:

```text
{requestId}/runs/{runId}/iteration-{N}/{claimId}/atif.trajectory.json
```

The exact turn stores its stable `atifUrl`. The handler supports both HTTP/SSE
and WebSocket HAR captures. Its focused unit tests mock conversion, while the
WebSocket fixture test exercises the real parser.

## Taxonome evaluation (`pp-taxonomy`)

`pp-taxonomy` runs after ATIF and evaluates the exact Experiment-pinned taxonomy
revision against the exact run's ATIF artifacts. The worker does not need a
Judge service or a criteria collection. Only pinned executions expect a
`pp-taxonomy` result for each member. The generic `pp-readout` depends on
`pp-atif`, not on Taxonome or a Judge observation handler. The typed readout
is generated separately from the exact runs' Taxonome artifacts.

The Compose registration job passes the packaged `handler.taxonome.yaml` and
`SCHEDULER_CONTROL_TOKEN` to the shared scheduler registrar. The handler and
its ATIF prerequisite run in the same post-processor image.

Membership publication (and its repair pass) arms the exact request/run with
the selected revision. Registration alone does not opt ordinary runs into
backfill. A matching artifact or recorded `no-atif` outcome can be reused;
a legacy `done` marker without that evidence cannot satisfy a new pin.
Roll out history-capable readers first, drain incompatible workers, and register
`pp-taxonomy` v3 before enabling new pins. Admission rejects v1 and v2, missing ATIF
registration, or a Taxonome registration that does not declare `pp-atif`.

### Resolution and integrity

The handler reads the exact run target derived from the published execution:

```typescript
{
  taxonomyRevisionId: string;
  ref: string;
  contentSha256: string;
  experimentId: string;
  experimentExecutionId: string;
}
```

It resolves the taxonomy revision by database ID, project, canonical ref, and
content SHA, then resolves every element by an explicit `{id}@rN` ref in the
same project. Stored path references are rejected because production revisions
must be fully resolved before execution.

### Programmatic execution

The worker uses `taxonomy-engine` directly:

- ATIF inputs are downloaded from the exact run and normalized/upcast;
- stored taxonomy and element documents are normalized with the catalog's
  reviewed deterministic handler registry;
- deterministic-only taxonomies do not initialize a model client;
- prompt execution is injected, with production lazily creating an isolated
  Copilot transport and tests supplying a fake executor;
- `TAXONOME_MODEL` independently selects the prompt-evaluation model and
  defaults to `claude-haiku-4.5`; coding-run model and reasoning effort are
  never forwarded, while `auto` remains an explicit provider-resolved option;
- explicit Taxonome model IDs are validated against the SDK model catalog
  before session creation, while reasoning effort is omitted for provider/model
  compatibility;
- no Taxonome CLI process is started and no CLI output is parsed.

### Artifact publication

The full SDK result is serialized once, SHA-256 hashed, gzip compressed, and
uploaded to a claim-specific path:

```text
{requestId}/runs/{runId}/taxonomy-evaluation/{claimId}/result.json.gz
```

The active pointer stays small and directly downloadable:

```typescript
taxonomyEvaluation?: {
  taxonomyRevisionId?: string; // absent from pre-upgrade references
  url: string;
  schemaVersion: string;
  contentSha256: string;
  sizeBytes: number;
}
```

The URL is a stable non-SAS blob URL. Publication compares the request, run,
owning Experiment, target, `pp-taxonomy` processing state, and claim ID in one
MongoDB update. A delivery from before a detach cannot write into another
Experiment even when both select the same taxonomy revision. If ATIF completed
without producing a trajectory, the worker stores
`taxonomyNotEvaluable: { taxonomyRevisionId, reason: "no-atif" }` instead of a
blob reference.
Each exact attempt also owns an append-only `taxonomyAssessmentHistory` array in
the same document. New attempts start empty. Before replacing a legacy pointer
the producer anchors it by checksum; plain reads never adopt or mutate it.
There is no history collection, index, separate index blob, or migration. To roll
back, stop new producers without deleting history or blobs.

The worker verifies the uploaded gzip with the same compressed/expanded limits
and checksum as downloads. A single target-, dependency- and claim-guarded update
appends the stable assessment ID, publishes the reference or explicit terminal
reason, completes the handler, and removes its private checkpoint. A duplicate
delivery cannot append twice. A BSON budget failure does not evict prior entries.

`metadata.assessment` indexes the complete bundle's envelopes by immutable element
revision, result ID, reuse key and original assessment ID. A reused envelope is
copied unchanged, with the original bundle checksum; there is no per-element blob.
Only successful envelopes (including negatives, indeterminate and inapplicable)
with the same normalized evidence and effective element/evaluator inputs are
reusable. Candidate bundles are read newest first on that exact attempt; an
unreadable candidate is an error, not permission to silently re-evaluate it.
Evaluations with more than eight missing elements checkpoint after each nonfinal
batch into one work bundle and replace a single run pointer. A takeover resumes
only the matching target, parent generation, input and evaluation plan. An
unknown evaluator identity (such as provider `auto`) is not checkpointed or
reused; its original envelope still appears in the completed bundle.

## Typed Experiment readout

The initial readout is scheduled automatically when every member of the
execution's immutable request/run vector has either its pinned evaluation or an
explicit terminal outcome. The API dispatcher's durable poll performs admission;
there is no completion-event subscription for this report path. A subsequent
sweep discovers newly ready executions, including after restarts.
The initial outbox write requires an absent
readout under the exact execution/version/pin/vector CAS, so concurrent scans
admit one generation. Failed generations are not automatically replaced;
manual retry remains recovery. Pending or retryable live producers wait, while
terminal failures, no-ATIF members and unavailable exact attempts stay visible.
Unbound live ATIF failures are checked against the registered producer version:
an older auto-backfill version or unstamped attempt remains pending, while a
current-version failure is terminal. Unknown registration does not establish
finality; archived attempts cannot rearm. This policy is shared by reconciliation,
initial admission and worker preflight. Existing saved assessment selections
are not redirected by later producer upgrades.

Reconciliation binds the execution member to one exact run-history assessment
ID or a terminal outcome using the existing execution-version CAS. Changing the
active result cannot redirect that selection. Readout checks the producing
execution, exact membership, selected taxonomy, input hash, source origins and
evidence; the producer and consumer need not be the same Experiment. Empty
executions start no readout. Without a baseline, eligible JSON and Markdown
summaries still publish; only comparison waits (`waiting/baseline-required`).

`POST …/taxonomy-readout/retry` returns HTTP 202 `processing` after recording
durable intent on the current pinned execution. Poll `GET …/taxonomy-readout`
for `done` or `failed`. The dispatcher sends a notice on the registered
readout queue; the worker claims a renewable two-minute lease and reads the
verified immutable vector in pages of 16. Lost notices and expired leases
can be recovered without another POST. For each member it verifies the exact
request/run, taxonomy pin, expanded size, SHA-256, and result schema before
including the artifact:

- `completed` — full Taxonome result, preserving passed/negative and
  unknown/indeterminate assessments;
- `runtime-failure` — handler or artifact integrity failure;
- `not-evaluable` — ATIF generation completed without a trajectory;
- `missing` — exact run or result is unavailable.

Readiness is checked without opening result blobs. A live member with a
pending producer or an old unpinned skip waits for re-evaluation; it is not
silently published as `missing`. Waiting jobs retry after 30 seconds and fail
after 24 hours if still waiting. An archived run that cannot be re-armed may
be `missing`. Generic readout and template jobs never wait for this check.

Taxonome's `generateTaxonomyReport()` owns loading, normalization, validation,
aggregation and rendering. Scope supplies the selected exact pairs, stored
evaluations, pinned taxonomy/element documents and exact-turn trajectory
references; it does not build a second report. The shared API uses the existing
in-memory `buildReadoutV2()` and `readoutMarkdownV2()` and never calls
`evaluate()` or opens a model transport.

The JSON is Taxonome's `scope/taxonomy-readout/v1`, with `taxonomy_digest`,
`members`, total outcome `coverage`, `failed_runs`, and scenario/profile
`groups`. It is not wrapped in the former Scope experiment envelope. Behavior
coverage includes non-success members in its denominators, without fabricated
assessments. Every occurrence retains evidence references, including findings
with no source attribution. Raw trajectories are not embedded. Scenario
grouping derives a content identity from the historical immutable task text
when available, even when a task document ID is present; profiles use their
exact version when available. Stored assessment identities remain unchanged.

The native 250,000-member structural limit remains, but this is **not** a
bounded-memory implementation or a promise to report that population.
Retained inputs are limited to 128 MiB, JSON to 64 MiB, and complete Markdown
to 256 KiB. Excesses fail explicitly; no findings or evidence are truncated.
Every retained member descriptor counts, including terminal task/group/error
metadata. Interactive preparation additionally bounds its retained source
snapshots, imported runs and comparison contexts. Interactive-only preparation
or output overflow publishes an explicit failed interactive status while keeping
the valid summary downloads; a shared member/evidence overflow fails generation.
Each stored evaluation additionally retains its compressed/expanded size
limits and at most 4,096 element results. Stored operational errors are capped
at 2,048 characters. Streaming/incremental/disk-backed report processing is
deferred.

Up to 32 MiB, `GET …/taxonomy-readout/json` remains an ordinary JSON file.
For larger output it returns a `scope/taxonomy-readout-parts/v1` index and
`X-Taxonome-Parts`. The index records `memberCount`, `partCount`, `generation`,
`totalBytes`, and the SHA-256 of the entire logical document. Append the
bytes from `GET …/json?projectId=…&part=N&generation=…` for N from zero
through `partCount - 1`; fragments are **not** standalone JSON and can split
a UTF-8 character. The CLI performs this reassembly and verification for
`--format json`. A superseded generation returns 409 instead of mixing parts.

The transport writes 64 KiB blocks into immutable parts of at most 32 MiB.
The execution holds only the verified root reference, generation and count,
not per-member or per-part arrays. A bounded two-level index authenticates
each fragment. Every download verifies its byte count and hash before
sending bytes; no request needs the entire multipart document in memory.
This bounded download transport does not make report generation streaming.
Generation and lease IDs, lifecycle state, pin, and vector guard publication.
Legacy summaries without integrity metadata must be regenerated to download.

## User-facing access

The API exposes exact-run evaluation metadata/content and Experiment readout
status, JSON, Markdown, and retry routes. These entry points are gated by the
DB-backed `taxonome` flag. Internal handlers and schedulers deliberately do not
read the flag; turning it off hides new user entry points without interrupting
accepted work.

Run list responses and exact Experiment execution members include only a
bounded `taxonomyHandler` summary. Persisted
`run.handlerStatus["pp-taxonomy"]` and the exact run's `taxonomyEvaluation`
reference remain authoritative. When an exact Experiment execution selects a
taxonomy but its exact request/run member has no handler entry yet, the API
derives a view-only `pending` summary. `/runs` resolves that expectation with
page-scoped bulk Experiment, history, and membership-chunk reads; it never
applies a current taxonomy selection to unrelated historical attempts or issues
per-row lookups. List pages never read or probe result blobs. The Portal renders:

- disabled or unresolved feature: no taxonomy column or tab;
- no selected/known exact expectation, artifact or recorded no-input outcome:
  no assessment (ignore old skip stamps);
- selected exact taxonomy with no handler entry: pending;
- `queued`: queued;
- `processing`: processing;
- `failed`: failed, with the persisted error available in the tooltip;
- `done` with a result reference: completed;
- a pin-matched `no-atif` outcome: not evaluable;
- `done` without a result reference: result unavailable.

Run Detail loads the typed result only when its Taxonomy tab is active and the
exact run has a result reference. The JSON view route,
`GET /api/v1/requests/:id/runs/:runId/taxonomy-evaluation/json`, enforces the
feature flag and exact request/run ownership, rejects results above
`TAXONOMY_RESULT_MAX_BYTES`, decompresses the gzip artifact with the same bound,
verifies the uncompressed size and SHA-256, parses JSON, and validates the full
Taxonome result schema before returning it. The existing compressed download
route returns `application/gzip` without `Content-Encoding`: clients receive a
gzip file, not already-decoded JSON mislabeled `.gz`.

Phase 1 intentionally exposes persisted coarse state only. Element totals,
per-element progress, inferred dependency-blocked states, and SDK progress
hooks are deferred.

## Handler registration

Handlers implement:

```typescript
interface PostProcessHandler {
  readonly type: string;
  readonly version: number;
  readonly autoBackfill: boolean;
  process(message: PostProcessorMessage, context: HandlerContext): Promise<void>;
}
```

The worker builds `handlerId` as `pp-${type}`. YAML handler registration remains
the scheduler's topology source, and the scheduler notification endpoints are
best-effort accelerators around the poll safety net.

## Validation

Focused validation covers:

- real HAR-to-ATIF WebSocket conversion;
- absent/queued/stale-version claim transitions;
- duplicate and stale message no-ops;
- taxonomy ref/path schema rejection and canonical content hashes;
- no model executor initialization when no taxonomy work is selected;
- API/OpenAPI Experiment taxonomy pinning;
- Portal fail-closed feature visibility and Storybook interactions;
- CLI command-tree snapshots.

### Generic Experiment readout: population and evidence bounds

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