# Experiments Architecture

> **Status:** Immutable Experiment revisions with native and attached members,
> independent taxonomy and baseline selections, and exact execution readouts.

Experiments are project-scoped, named benchmark compositions. An Experiment
stores durable metadata, one immutable revision, and one current processing
execution. Previous executions are immutable history records.

The foundation provides the canonical storage model, project-scoped public API
contract, CLI commands, Portal creation/list/detail flows, and run correlation.
The built-in `pp-readout` Experiment handler adds generic Reports presentation.
Existing-run membership workflows publish new immutable revisions while
preserving Experiment history as the authority.

## Model

```mermaid
erDiagram
    EXPERIMENT ||--|| EXPERIMENT_REVISION : fixes
    EXPERIMENT ||--|| CURRENT_EXECUTION : owns
    EXPERIMENT ||--o{ EXECUTION_HISTORY : archives
    CURRENT_EXECUTION ||--|| FIXED_REQUEST_VECTOR : processes
    FIXED_REQUEST_VECTOR ||--o{ REQUEST_STATE : contains
    FIXED_REQUEST_VECTOR ||--o{ EXPERIMENT_CHUNK : may_use

    EXPERIMENT {
        string experimentId
        string projectId
        string storageProfileVersion
        number stateVersion
        datetime finalizedAt
    }

    EXPERIMENT_REVISION {
        string experimentRevisionId
        number revisionNumber
        number memberCount
        string membershipFingerprint
        string definitionFingerprint
    }

    CURRENT_EXECUTION {
        string experimentExecutionId
        number attemptNumber
        number version
        string vectorFingerprint
        datetime frozenAt
    }

    REQUEST_STATE {
        string requestId
        string runId
    }
```

### Revision versus execution

An **Experiment revision** describes the composition itself:

- `experimentRevisionId` and sequential `revisionNumber`;
- exact `memberCount`;
- `membershipFingerprint` for the member set;
- `definitionFingerprint` for the complete definition;
- the canonical, deduplicated, sorted `reportTemplateIds` selected from active
  manual Experiment templates;
- immutable creation time.
- an optional exact taxonomy pin:
  `{ taxonomyRevisionId, ref, contentSha256 }`.
- an optional `baseline: { profileId, profileVersionId }`, independent of the pin.

An **Experiment execution** is one processing attempt over that revision:

- `experimentExecutionId` and sequential `attemptNumber`;
- optimistic-concurrency `version`;
- the exact request/run vector and its `vectorFingerprint`;
- handler status, blockers, and processing timestamps;
- freeze, discard, and supersession state.
- the same optional taxonomy pin and baseline copied from its revision.

### Exact taxonomy selection and typed readout

Taxonomy-enabled Experiments select one immutable `taxonomyRef` (for example
`ax-taxonomy@r2`). The API looks up the published ref in the Experiment's
project; a database ID, bare name, or moving alias is not accepted. The API resolves
its exact element references and handler configurations, and requires a
registered history-capable opt-in `pp-taxonomy` producer (v3+) with its `pp-atif` prerequisite.
It stores the canonical ref and content SHA alongside the database ID. Membership,
report-template, and execution retries preserve that pin; no execution
duplicates the taxonomy's element vector.

A baseline selector is one exact member profile version ID: send
`"baseline": "base@1"` on create or on the revision-guarded baseline `PUT`.
The API looks for that ID verbatim among represented members, including queued
members. It reads the lineage from the member rather than parsing the ID or
resolving a catalog alias. Repeated matches for the same lineage are valid;
a missing or conflicting owner is rejected before publication. Opaque legacy
version IDs work the same way. For native creation the API resolves every configuration,
including its variations, before allocating or inserting requests. Omitting
`baseline` leaves it unset, even for a single profile. An explicit baseline may
be any represented version, regardless of its position in the composition;
an unrepresented version is rejected. Adding runs to an existing Experiment
never sets or changes its baseline. New members require a profile even when no
taxonomy is pinned. Existing-run creation never derives a baseline, and an empty Experiment
may select a taxonomy but cannot select a baseline.

The revision and execution each store the resolved `baseline` separately from
`taxonomy`. Legacy `taxonomy.baseline` snapshots remain readable; a successor
copies the value to the standalone field, without rewriting the archive.
Both selections participate in the revision definition fingerprint. Editing
one preserves the other and the exact request/run vector. A real edit archives
the current execution and publishes a successor under the revision and execution
CAS. An identical current selection is a no-op; an obsolete revision is `409`.
Neither edit submits coding. A baseline edit retains bound assessment outcomes
and in-flight work. A pin edit starts with unbound outcomes for the new taxonomy.

Each exact request/run pair is evaluated by `pp-taxonomy` from its ATIF
artifacts, without a Judge service or user-selected observation criteria. The complete SDK
result is stored as gzip-compressed JSON in Blob Storage and the run stores only:

```typescript
taxonomyEvaluation?: {
  taxonomyRevisionId?: string; // absent from pre-upgrade references
  url: string;
  schemaVersion: string;
  contentSha256: string;
  sizeBytes: number;
}
```

The typed Experiment readout is automatically scheduled once every exact
member's pinned evaluation or terminal outcome is ready. A durable dispatcher
poll recovers missed events and restarts; an absent-job CAS prevents duplicate
initial generations. Manual retry is recovery, not an initial generation
requirement. The readout traverses the immutable request/run vector and
keeps `completed`, `not-evaluable` (no ATIF), `runtime-failure`, and `missing`
states distinct. Successful
run bodies retain Taxonome's passed/negative and unknown/indeterminate
assessment semantics. Readout generation emits structured JSON and deterministic
Markdown through Taxonome's sole shared `generateTaxonomyReport()` pipeline,
reusing stored evaluations without any AI call. Downloads contain Taxonome's
`scope/taxonomy-readout/v1` report directly, not a Scope compatibility envelope.
Publication is
guarded by the exact execution ID and a readout claim token so a stale attempt
cannot replace a newer execution's result. The in-memory builder and explicit
[artifact limits](post-processing.md#typed-experiment-readout) apply only to
this typed readout; there is no bounded-memory large-population guarantee.
Generic readouts and template reports do not wait for
Taxonome unless their own registrations declare it.

The summary is eligible with a pin and a nonempty membership, regardless of
baseline. The worker also publishes a **separate complete artifact** when a
baseline is present,
`taxonome/interactive-report/v1`, through
`generateScopeInteractiveReport()`. It reuses the exact ATIF/result loader and
the shared interactive builder; it does not evaluate again or substitute the
aggregate summary for full evidence. One exact attempt is one merged member;
original evaluation envelopes, normalized evidence, reasons, associated
failures, imported attempt verdict histories and recorded provenance remain
available. Only recorded token totals and timestamp-derived elapsed time are
projected; absent coding time stays missing. Incomplete/unversioned or mixed
execution contexts are explicit and cannot support cross-profile deltas.

`execution.taxonomyReadout.interactive` independently records `done`,
`waiting` (`baseline-required`, without making a builder call),
`unavailable` (over the 10,000-member safety limit), or bounded `failed`.
Complete JSON is capped at 128 MiB. A complete-generation failure does not
discard valid summary JSON/Markdown; cancellation or lost ownership cannot
publish either result. The public status exposes its schema version,
generation, member count, whole-document SHA-256/size, and optional part count,
never blob paths or lease/claim credentials.

The authenticated, project-scoped download is
`GET /experiments/:id/taxonomy-readout/interactive/json`, with required
`projectId`, `executionId`, `taxonomyRevisionId`, and `generation` selectors.
Multipart downloads use the existing verified index/byte-fragment protocol
with optional `part`. OpenAPI distinguishes complete/index JSON from binary
fragments; the complete document's domain shape remains engine-owned.
A sibling `/interactive/html` route uses the same four selectors and produces
a self-contained attachment from the verified original JSON, never from the
summary Markdown. The shared offline exporter accepts up to 32 MiB of source
JSON and limits concurrent exports; larger publications remain downloadable as JSON.
A changed execution/pin/generation fails instead of
substituting current data. Portal joins bytes before UTF-8 decoding and checks
the full size/hash and complete schema before injecting the document into the
lazy-loaded, trusted `taxonome-report` Observable host. Artifact Markdown,
HTML, scripts and URLs never become executable input. Unmount/account change
cancels loading and disposes the isolated runtime, including delayed mounts;
finding navigation and light/dark changes update the mounted controller rather
than resetting report filters.

Status and summary JSON/Markdown accept an optional exact `executionId`.
An omitted selector keeps the current-execution contract; an explicit selector
can read an archive but never substitutes another execution's bytes.

CLI parity uses
`scope experiment taxonomy-readout <id> --format interactive-json -o report.json`;
it pins the same publication, authenticates every part and verifies the whole
document before replacing the output. Existing `--format json` and
`--format markdown` remain summary downloads. Standalone GitHub/SPFx report
baseline rules are unchanged.

The Portal image installs the transitive `portal...` workspace closure and builds
`shared` → `taxonomy-engine` → `taxonome-report` before Portal. Its trusted report
build inputs include `apps/portal/src/styles/scope-theme.css` and the repository
template `apps/taxonome/report/index.md`; `.dockerignore` explicitly retains that
template. Existing local `dist` or `node_modules` directories are not build inputs.

Retry creates a new execution attempt over the same stored request vector. It
does not create a new revision or retry member runs. A membership replacement
instead creates exactly one new revision and one new execution from the
complete next request/run vector.

Replacing `reportTemplateIds` is also revision-producing. Duplicate or
order-only changes are no-ops; a real set change creates revision N+1 and
attempt 1 even when the request/run vector is unchanged. The successor reuses
the immutable built-in readout and completed configurable reports only when
their exact frozen template-version identities are unchanged.

### Configurable report templates

The existing project-scoped report-template catalog serves both runs and
Experiments. A root template has stable `id`, `subject: run | experiment`,
name, description, enablement, and a pointer to immutable content versions.
Every content edit appends a version containing the canonical prompt, optional
system prompt, trigger, model, timeout, and SHA-256 content fingerprint.
Metadata-only edits do not append a content version.
An edit validates the effective subject and trigger together. Omit a field to
preserve it, or send `null` to clear the trigger, model, timeout or system
prompt. A supplied model must be currently available from GitHub Copilot.

Experiment templates have three distinct modes:

- no trigger: selectable and persisted in a revision's `reportTemplateIds`;
- `trigger: { type: "always" }`: automatic for every completed exact
  execution;
- `trigger: { type: "run-report-templates", reportTemplateIds: [...] }`:
  automatic after all required exact child run reports are ready.

Linked IDs are a canonical non-empty set of active, nondeleted, same-project
`subject: run` templates. Manual selection is atomic: any missing, inactive,
deleted, cross-project, wrong-subject, or automatic ID rejects the full
operation with the invalid IDs.

Template readiness counts **all** linked-report blockers, retaining the first
16 diagnostics (at most 8 KiB) in sorted linked-template and immutable member order. The
latest report is chosen for each exact request/run/template. An execution has
64 slots, including retained historical slots, automatic templates and manual
selections. If their union exceeds 64, detail and list show `blocked` and
`reportTemplateOverflow` (the total); existing slots continue, but no new
slot is admitted until the catalog fits. Unchanged summaries retain their
timestamp and execution version.

Template prompts use the bounded readout model packet, not the exhaustive
artifact. Total runs come from the full execution; sample size can be smaller.
The system and user prompt together (including configured instructions) must
fit 128 KiB. Prompt evidence is a sample, not the readiness scan. For linked reports the
worker passes at most 8 exact `(requestId, runId)` pairs, the total run count,
and the frozen template IDs to `readLinkedReportExcerpts`. The reader considers
the first 16 trigger IDs. For each sampled request it uses the migration-002
`requestId` index to inspect at most 33 metadata rows. A 33rd row means the
window is incomplete: the reader omits that request instead of guessing at its
matches. Only completed, same-project, exact-run matches are eligible.

Up to 16 report IDs, sorted by template/request/run/report ID, are fetched in
one primary-key query. Mongo returns at most 1,025 Unicode code points per body
(one lookahead); the prompt retains at most 1,024. The linked-report JSON,
including identities, coverage metadata and escaped markup, is limited to
16 KiB. Truncated excerpts carry `contentTruncated`. When incomplete,
`linkedRunReportCoverage` distinguishes unsampled runs, omitted template IDs,
overfull request windows, known omitted reports, and retained truncated bodies.
The number of reports in unread windows is unknown. A non-linked trigger does
no report reads. These limits do not change membership, readiness, or the
separate execution evidence contract.

Template dispatch uses a 120-second processing lease independent of queue
visibility. Renewal matches the current, unfrozen execution, template version,
report ID and live claim token; it does not advance the execution version.
After expiry the dispatcher rotates just that slot's token and queues the
same report, not a new report version. A pre-lease `processing` slot receives
the same grace period from its last update. A live duplicate defers.

The worker stages its result privately in `experiment-template-report-results`
under the dispatch token. Only a terminal CAS with a live lease commits the
result. The public `reports` write matches the authorized generation on that
exact report. If the worker stops between commit and copy, delivery replay
reads the terminal summary (current or archived) and finishes the copy without
calling the model. The projection is not a cross-document transaction: readers
can briefly see a terminal summary while the report still says `generating`.
Manual retry waits for publication and then appends a *new* report version.

### Exact request/run vector

Each `ExperimentRequestState` is a bounded, nonrecursive leaf containing the
exact `requestId`, exact `runId`, dependency projections, and blockers captured
for that member. Request IDs are unique within the vector. Each dependency and
blocker list is bounded to 32 entries, and each serialized request state is
limited to 4 KiB.

The exact `{requestId, runId}` identity vector is immutable after publication
and covered by `vectorFingerprint`. Dependency projections and blockers are
mutable bounded state covered by the `FixedPayload` descriptor's
`payloadFingerprint`. Reads reconstruct the original position order and reject
missing positions, duplicates, count mismatches, identity mismatches, or
fingerprint mismatches.

Experiment detail responses resolve that exact vector into ordered run
summaries. The API reads the vector once, fetches all request documents in one
project-scoped query, and fetches any exact non-current run attempts from run
history in one additional query. This preserves current and historical attempt
identity without per-row lookups. A soft-deleted request remains visible with
status `deleted`; a missing request or exact run remains visible with status
`missing` so the immutable member vector is never silently shortened.

The bounded summary includes only fields needed to render the shared run table:
task/criteria identity, worker/model/version and reasoning effort, profile and
priority, MCP/skills/extensions, plus exact-attempt status/outcome, OS,
attempt number, worker identity, heartbeat, and start time. Full turns,
artifacts, logs, reports, and mutable actions remain on the Run APIs and are
loaded only when a user opens the shared Run preview or full detail view.

## FixedPayload storage

`FixedPayload<T>` has two representations:

| Representation | Stored on the execution | Use |
| --- | --- | --- |
| `inline` | `entryCount`, `payloadFingerprint`, and `entries[]` | The complete Experiment document fits the operational target |
| `chunked` | `entryCount`, `payloadFingerprint`, assignment version, `bucketCount`, and deterministic `chunkIds[]` | The inline document exceeds the operational target |

The storage profile is versioned as `cosmos-mongo-2mb-v1`.

- **2 MiB hard ceiling:** no selected Experiment or chunk document may exceed
  `maxDocumentBytes`.
- **256 KiB operational target:** inline storage is used only when the complete
  Experiment document is at or below `targetDocumentBytes`.
- Chunk selection reserves 16 KiB for metadata and applies an 80% load factor
  to the remaining target.
- Empty vectors are always inline.
- The bucket search is bounded to 65,536 buckets and fails explicitly when no
  safe layout exists.

### Deterministic routing and chunk identity

Chunk routing is versioned as `sha256-mod-v1`. For a chosen bucket count, the
store hashes:

```text
"experiment-request-bucket:v1\0" + requestId
```

The full SHA-256 digest is interpreted as an unsigned big-endian integer, then
reduced modulo `bucketCount`. This makes assignment independent of input order
and stable across processes.

Chunk IDs are also deterministic. The store serializes this canonical tuple:

```text
["sha256-v1", projectId, experimentId, kind, ownerId, generation, chunkIndex]
```

It hashes the JSON bytes with SHA-256, encodes the digest as base64url, and
prefixes it with `ec_v1_`. `ownerId` is the execution ID and `generation` is
the attempt number. Upserts use `$setOnInsert`; a read-back comparison rejects
an existing deterministic ID whose identity or contents differ.

## Publication and concurrency

Experiment creation and execution rollover use a prepare-then-publish protocol.
Membership replacement uses the same representation-independent protocol:
preplan one complete `FixedPayload`, claim request ownership, archive the
current execution, and atomically install the next revision and execution.

```mermaid
sequenceDiagram
    participant Client
    participant API
    participant Journal as experiment-creation-intents
    participant Requests as requests
    participant Store as ExperimentStore
    participant Chunks as experiment-chunks
    participant Current as experiments
    participant History as experiment-executions

    Client->>API: create Experiment
    API->>Journal: save immutable publication plan
    API->>Requests: insert resolved, not yet dispatchable children
    API->>Store: createPending(metadata, revision, vector)
    Store->>Chunks: prepare deterministic chunks if needed
    Store->>Current: setOnInsert pending Experiment
    API->>Store: finalizeCreation(expected IDs and stateVersion)
    Store->>Chunks: verify complete FixedPayload
    Store->>Current: CAS set finalizedAt
    API->>Requests: mark exact initial members dispatchable
    API->>Journal: remove completed intent

    Client->>Store: rollover or retry(expected execution version)
    Store->>Chunks: prepare next execution payload
    Store->>Current: CAS freeze and publish exact rollover claim together
    Store->>History: archive old execution with setOnInsert
    Store->>Current: install next execution
```

### Compare-and-swap rules

- `stateVersion` protects whole-document publication transitions.
- `execution.version` protects handler claims/completions, freeze, discard, and
  rollover.
- Handler writes require the expected execution ID and version, the expected
  handler version/status, and an unfrozen execution with no rollover claim.
- Freeze competes through the same execution-version compare-and-swap. A
  writer/freezer race has one winner.
- A renewable Experiment handler (`pp-readout`) claims the queued generation
  with a two-minute database lease. Every 40 seconds it may extend **only its
  own unexpired** `leaseExpiresAt`; renewal does not advance `execution.version`.
  The coordinator recovers expired processing by CAS on the exact current
  execution/version, handler version, old `claimToken`, and unrenewed deadline.
  It writes `queued` with a fresh token before sending. If send fails, the
  existing dropped-notice path sends that same generation again. A pre-lease
  `pp-readout` processing row becomes reclaimable one lease interval after
  its stored `updatedAt`; unrelated non-leased handlers are not reclaimed.
  Deploy lease-aware readers/coordinator and stop old readout workers before
  enabling takeover: an old binary cannot honor the new write fences.
- The worker stages immutable blobs, including a replayable report record,
  before atomically committing `done`, the winning handler `reportId`, and
  the execution's report reference. Only that winner may be inserted into
  `reports`. If the worker dies after the CAS, redelivery can finish the
  idempotent insert from the exact current **or archived** execution.
  Uncommitted blobs are not visible reports. Storage uncertainty defers the
  queue delivery; the readout never uses legacy run failure fields on an Experiment.
- Retry and drift rollover compete on an unfrozen execution with no active
  request-state update. The winning write freezes it **and** records the exact
  successor ID, payload, and reason atomically. Repair only acts on that journal;
  it never clears or takes over an unrelated bare freeze.

### Finalization, archive, and repair

`createPending()` may prepare chunks before the root document exists.
`finalizeCreation()` verifies the complete payload and atomically sets
`finalizedAt`. Public `get` and `list` operations return only finalized
Experiments, so partially published state is never visible.

The API writes a compact creation intent **before** inserting children. It
records the metadata, revision, expected count and fingerprint, and initial
execution ID; it does not duplicate request configurations. A poll reads a
bounded batch of due intents, claims each using its previous `repairAfter`,
and verifies the indexed children in their original positions. It can publish
a missing root or finish marking children of an already-finalized root. Only
verified children are marked; a mark does not resurrect a deleted request.
The scheduler does not claim an unmarked native child. See
[migration 039](db-migrations.md#migration-039-experiment-publication-recovery)
for backoff and handling old or incomplete writes without inventing configuration.

Existing-run creation uses that same journal and index, but never inserts or
deletes a user's request. Before each batch of up to 100 claims, the writer
reserves its IDs and observed request fences by journal version. A due,
interrupted `claiming` intent can be cancelled: repair first consumes the
reserved predicates so that delayed writes cannot reattach a run, then releases
only that operation's provisional ownership. Once all claims are acknowledged,
`building` repair can reconstruct the exact initial vector from their positions
and run IDs and resume chunk/root creation. A verified root advances the journal
to `publishing`. A missed finalization acknowledgement is not proof of failure:
repair checks the exact published execution (including its archive after rollover)
and finishes marking its remaining claims before retiring the intent.

Before rollover, the current execution is frozen. Archival writes an immutable
history document keyed by `experimentExecutionId` with `$setOnInsert`, then
reads it back and requires exact equality. The history record includes the
revision and supersession metadata.

The rollover claim is the repair journal. `repairRollover()` verifies the next
payload, idempotently archives the old execution, and installs the claimed next
execution. A caller can resume this sequence after interruption without
inventing state. On a definitive lost rollover CAS, the store discards that
operation's prepared chunks only if the live source or its immutable archive
proves that it did not publish this successor. An ambiguous write error is
not proof; a replay using the winning operation ID must keep its chunks.
A legacy `frozenAt` without a journal has no provable owner or successor.
Inspect it rather than clearing it automatically: it could belong to a different
lifecycle operation.

Membership repair runs before generic rollover repair because denormalized
request ownership must be claimed before publication. Only additions are read
from requests, using a membership-only projection. Retained entries come from
the current execution, even if a member is now a tombstone; a newly selected
tombstone or foreign-project request is still rejected. Conditional claim
batches of up to 100 use the exact project, request, run and reservation.
A run retry between planning and claim
aborts the unpublished successor, discards its unpublished chunks, and replans
once from current run identities. Other ownership conflicts abort without
partial publication and report the exact request IDs and current owners.
Replaying a completed mutation returns its deterministic successor revision.

An abort/publish decision is recorded on the rollover before releasing claims
or archiving. On abort, advancing the request fence prevents an already-issued
batch from reclaiming a released member. On publication, a compact cleanup
receipt pins the prior execution until the denormalized delta is applied.
Removed requests have `experimentId` cleared; each attachment records its
revision number so a delayed detach cannot clear a later reattachment. Retained
requests keep their last attachment revision. The Experiment revision and
archived exact vectors remain authoritative; `request.experimentId` is only a
denormalized lookup field. An empty membership revision remains visible and
non-dispatchable, and a later add can resume it with another revision.

For **native additions**, the API first checks the expected revision and combined
expanded limit, then resolves the entire batch with the same composition resolver
as creation. Private `native-request` records in the existing chunk collection
hold the resolved documents under a unique successor owner. A membership CAS
reserves the complete exact vector and its native-addition fingerprint. Only
then may repair upsert those new IDs in `requests`, already owned by the
Experiment and ineligible for coding dispatch. An interrupted or concurrent
repair uses the same IDs and `$setOnInsert`, not a second composition.
Publication and guarded cleanup release the new requests for coding and retire
the private plans. An attach never inserts or requeues a coding request. Neither
operation changes taxonomy or baseline; removing the last representative of a
baseline clears it in the removal revision without selecting a replacement.

## Collection and index ownership

| Collection | Owner and contents | Indexes |
| --- | --- | --- |
| `experiments` | One finalized/current document per Experiment; `_id` equals `experimentId` | `{ projectId: 1, _id: 1 }` for project-scoped paging and lookup; `{ "lifecycle.phase": 1 }` for lifecycle repair |
| `experiment-executions` | Immutable archived execution history; `_id` equals `experimentExecutionId` | `{ projectId: 1 }`; `{ experimentId: 1, attemptNumber: -1 }` |
| `experiment-chunks` | Deterministic request-vector chunks | No secondary index in 034; full reads use deterministic `_id` |
| `requests` | Current request ownership and lifecycle provenance | `{ "deletionProvenance.operationId": 1 }` for exact cascade repair |
| `reports` | Current and historical report records with retained artifacts | `{ experimentId: 1 }`; `{ "deletionProvenance.operationId": 1 }` |

The `ExperimentStore` owns root and history writes. `FixedPayloadStore` owns
chunk preparation, read verification, and unpublished cleanup. Migration
`034-create-experiment-storage-indexes.ts` owns the secondary indexes and
intentionally leaves removal to a manual operation in `down()`.
Migration `036-add-experiment-lifecycle-indexes.ts` owns lifecycle repair and
provenance indexes using Cosmos-compatible single-field definitions.

History paging filters by project, Experiment and revision and sorts only on
descending `attemptNumber` inside each revision, newest revision first.
Retry/drift advances the attempt; a definition or membership change starts
attempt 1 of a new revision. The opaque cursor carries both revision and
exclusive attempt bound so earlier reports remain reachable after such edits.
Migration 039 also verifies an exact history sort index, the request
correlation and creation repair indexes, and chunk indexes for member paging.

Every lookup includes `projectId` in addition to the entity ID. An Experiment
ID is never resolved globally.

## Runtime ownership

**Deployment constraint:** [#1517](https://github.com/microsoft/scope/pull/1517)
and [#1641](https://github.com/microsoft/scope/pull/1641) are one rollout.
Do not deploy or roll back to the #1517-only build: it can delete queued or
running work, and restore can clear a publication freeze or create a new
execution. Drain old lifecycle writers and apply migration 042 before starting
strict readers or background repair. The reader rejects #1517's completed
`restored` records; only after 042 removes their verified completion metadata
are they active records in the default list.

The API owns `ExperimentCoordinator`, including authoritative run projection,
readiness, rollover, retry, publication repair, and Experiment-handler
dispatch policy. Its polling loop repairs missed notifications, vector drift,
dropped queue notices, and interrupted publication or rollover.

`ExperimentLifecycleCoordinator` owns recoverable delete and restore
operations. A stable operation ID and compare-and-swap `stateVersion` advance
the root through `deleting`, `deleted`, and `restoring`. Starting deletion
makes the Experiment non-dispatchable immediately, but only after terminal-work
preflight. A nonempty Experiment must have `done` or `failed` readiness; every
active exact member run must have coding status `done`, regardless of outcome.
Queued/processing run handlers, incomplete automatic report triggering, report
publication claims, pending/generating reports, waiting/queued/processing
Experiment reports, and execution publication/freeze intents reject deletion
with `409` and exact conflicting IDs. An empty Experiment with no work remains
deletable. The same run policy applies to single and bulk request deletion, with
the whole bulk selection checked before membership edits or tombstones. Preflight
returns the full observed `conflictCount` alongside at most 32 exact `conflicts`
(also included in CLI and Portal error text). A report linked to both the
Experiment and a member counts once. Preflight and repair verify the fixed
execution descriptor before streaming request/run pairs in pages of at most
500; they do not retain all dependency and blocker states in memory. Report
pages exclude report content. The immutable cascade target IDs still scale
with Experiment size.

Automatic report triggering records `run.reportsTriggerCompletedAt` only after
the DAG has drained and the API has published its reports (including zero
matches). The older `reportsTriggeredAt` acknowledgement also suffices. With
no outstanding trigger claim, an attempt without a finish timestamp, one
finished before migration 038's epoch, or a deployment without run handlers
has no automatic trigger to await. A paused run must first be cancelled: this
terminates the same attempt without resuming coding or scheduling post-processing.
`run.reportPublicationIds` identifies in-flight automatic report inserts. These
and its monotonic `run.reportPublicationVersion` fence are exact-attempt operation
bookkeeping, not processing statuses. The version prevents an insert/release
race from making an earlier empty-claim snapshot appear current. Report
publication and deletion compete on the request document; retry cannot swap a
deleted attempt or one with an active report-publication claim. Final child
tombstones compare the exact run ID and work-state snapshot, and the root claim
compares both document and execution versions. Repair revalidates after the
execution freeze. Cross-document writes are not a transaction: later contention
is explicit progress/blockers, never a claim of atomic bulk mutation.

For a member retry, single and bulk callers reserve the exact request attempt,
then increment its active parent's `stateVersion`. A delete that read the root
earlier loses its CAS. A delete that read the root later either sees the new
attempt or revokes the reservation before freezing the old one. A crashed
retry reservation is revocable, not a permanent lock. Report publication also
invalidates earlier root snapshots after establishing its request-side fence.

Exact immutable target
snapshots reuse `FixedPayloadStore`; requests and reports are soft-deleted only
when they were active and receive `{ experimentId, operationId }` provenance.
Each child retains `lastDeletionOperationId` as a cascade-specific idempotency
fence, so a delayed delete repair cannot re-tombstone a restored child. New
operations compare and replace that fence; it is not a displayed lifecycle or
processing state.
Independent deletions are never claimed. Restore processes matching children
first and verifies the unchanged exact request/run vector. If an old writer
admitted a retry, the original run must exist in the same project's history
under the exact request ID; a replacement run alone is not proof. Unproven
drift remains a blocker, never an automatic rollover. Successful restoration
atomically clears `deletedAt`, the lifecycle object, and the execution freeze
under project/operation/document/execution-version guards. It changes no coding
status, outcome, execution identity, report, artifact, or history and schedules
no new attempt. Already-active restore is an idempotent no-op unless a conflicting
publication intent exists. Missing/independently deleted members remain blockers
for normal processing rather than creating replacement executions.

To exit a partially applied `deleting` operation with recorded blockers, use
**Undo deletion** in Portal or `scope experiment restore <id>`. This switches
the same operation to `restoring`, reverses only its own tombstones, and
stamps its operation fence on still-active targets before reopening the root.
A delayed deleter cannot re-tombstone those targets. Independently deleted
children stay deleted. A normal multi-pass restore also rejects member retry
until the root is active, even if an individual child is already visible.

Restore returns `200` with the normal Experiment resource on completion or an
already-active no-op, and `202` with operation progress only while pending.
Large restores are accepted without synchronously cascading every child; repair
writes at most 500 requests and 500 reports per pass. The scoped lifecycle
progress endpoint also returns the normal resource when completion has removed
the operation, allowing concurrent pollers to converge without a transient
`restored` phase. Target payloads are never discarded while referenced by an
operation. The previous writer persisted a `restored` lifecycle after completion.
[Migration 042](db-migrations.md#migration-042-completed-experiment-restores)
removes that bookkeeping before strict readers and lifecycle repair start.
It does not replay the restore or change any still-active operation.

The dispatcher polls lifecycle operations alongside publication repair so
partial cascades, dropped notifications, and process restarts converge. Queue
claims and worker final writes require an active, nondeleted request or report,
which prevents stale in-flight work from publishing after deletion starts.

For each exact run, readiness projects the union of the run-handler IDs
declared by registered Experiment handlers. Each consumer waits only for
its own `dependsOn` list across all members: an ATIF-only consumer can
start while another consumer waits for a taxonomy producer. The coordinator
reads persisted handler states, not completion notices. Without a registered
consumer the execution waits; if a required producer or its ancestor is not
registered, only consumers of that dependency defer. A failed ancestor blocks
its downstream producer. A missing or independently deleted request blocks its existing
execution; only a different **present** run ID triggers rollover. A failed
reconciliation is logged with its project and Experiment IDs and does not
skip the rest of the poll batch.

The scheduler continues to own coding-agent and per-run handler dispatch. For
Experiment handlers it only applies exact claim and completion messages
through shared `ExperimentStore` compare-and-swap primitives. Storage layout,
routing, fingerprinting, and state transitions remain reusable typed modules
under `packages/shared/src/experiments`; they do not own workflow policy.

Composed Experiment creation resolves every request against the live agent
registry before publication and persists the exact active `agentVersion`.
Repeated count/profile targets share validation work but retain distinct
request and run IDs. The scheduler continues to reject versionless or
unavailable targets rather than guessing an execution version.

## Public API

All routes require `?projectId=`:

| Method | Route | Behavior |
| --- | --- | --- |
| `POST` | `/api/v1/experiments` | Create with explicit `mode: "create"`, `"attach"`, or `"empty"` |
| `GET` | `/api/v1/experiments` | Cursor-page finalized Experiments; `includeDeleted=true` includes lifecycle records |
| `GET` | `/api/v1/experiments/:id` | Read the public Experiment and current execution; `includeDeleted=true` reads a deleted record |
| `DELETE` | `/api/v1/experiments/:id` | Start or resume a recoverable cascading delete and return `202` |
| `POST` | `/api/v1/experiments/:id/restore` | `200` normal resource when complete/already active; `202` child-first progress while pending |
| `GET` | `/api/v1/experiments/:id/lifecycle` | Read/repair progress and blockers; return the normal resource after restoration completes |
| `GET` | `/api/v1/experiments/:id/executions` | List current and archived execution summaries |
| `GET` | `/api/v1/experiments/:id/executions/:experimentExecutionId` | Read one exact current or archived execution |
| `POST` | `/api/v1/experiments/:id/retry` | Start a new processing attempt for the current exact vector |
| `POST` | `/api/v1/experiments/:id/requests` | Add native configurations (`mode: "create"`, `requests`) or attach standalone requests (`mode: "attach"`, `requestIds`) in one revision; `201` returns the Experiment and `attachedRequestIds` |
| `GET` | `/api/v1/experiments/:id/represented-profile-revisions` | List distinct baseline candidates for the guarded current revision; name and UTC revision-date filters apply before offset/limit |
| `POST` | `/api/v1/experiments/represented-profile-revisions/preview` | Read-only baseline choices from explicit standalone request IDs before creating an Experiment |
| `PUT` | `/api/v1/experiments/:id/taxonomy` | Select or replace the exact project-scoped `taxonomyRef` |
| `PUT` | `/api/v1/experiments/:id/baseline` | Select or replace an exact represented `baseline` |
| `DELETE` | `/api/v1/experiments/:id/requests` | Remove members to standalone status in one complete-set revision |
| `PUT` | `/api/v1/experiments/:id/report-templates` | Replace the complete selectable manual-template set and publish a revision |
| `POST` | `/api/v1/experiments/:id/executions/:experimentExecutionId/reports/:templateId/retry` | Append a retry version using the execution's frozen template identity |

Creation metadata requires `name` and accepts an optional `description`.
Create mode accepts one or more **unexpanded configurations**. Each entry
requires a saved `profileId`; inline `workerType`/model settings do not
substitute for a recorded profile revision. There is no shared
`worker` query parameter. An entry with `count: 2` and two `profileVariations`
creates six members: two base, two first variation, two second variation.
Variation entries omit profile-controlled fields. The API expands all entries in
order and enforces the 250,000-member limit on their combined expanded vector.
Attach mode requires one or more standalone request IDs with a recorded
profile and exact version. All selected additions are validated before any
claim or publication. Pre-rule members may remain and historical vectors are
never rewritten to enforce admission. Empty mode requires
no configurations or request IDs. Unknown fields, obsolete mode names and a
database `taxonomyRevisionId` selector are rejected before publication.

Bulk request deletion (`DELETE /api/v1/requests/bulk`) accepts 1–100 unique
IDs. The Portal rejects a larger selection rather than splitting it into
several membership revisions. The CLI's `run delete --id` deletes one request.

The API uses the request submit resolver to pin an active `agentVersion`,
validate the registered target and model, and apply each profile's own tools,
skills, extensions and resource bindings. The task, gates, AGENTS.md and
resolved codebase revision are shared within one input entry.
No member, Experiment or publication intent is inserted until **all** entries
resolve. As with ordinary submissions, resolving input references may populate
reusable catalog records (for example a skill revision or a typed gate prompt).

Membership and selection mutations require `expectedExperimentRevisionId`. Every selected
request must exist in the same project with a current run. Duplicate IDs,
cross-project or missing requests, already-assigned requests, and
Experiment-to-Experiment reassignment fail the complete operation. Direct
member deletion first publishes one removal revision, clears `experimentId`,
and only then soft-deletes the request. A bulk delete can coordinate standalone
requests plus members from one Experiment; selections spanning several
Experiments fail with exact owner conflicts.

The public view exposes identity, project, metadata, revision, current
execution, readiness, blockers, handler progress, supersession, current report,
and linked request summaries when available. Creation additionally returns
`requestIds`. List responses and execution-list responses use
`{ data, nextCursor? }` with `requestCount` on each execution and no member
hydration. Experiment and exact-execution detail accept `requestOffset`
(zero-based, default 0) and `requestLimit` (0–100, default 25; 0 returns
metadata only). Each page preserves vector order and the full `requestCount`.
Member summaries include `profileId` and `profileVersionId` when configured.
Each execution exposes `taxonomyOutputs.summary` and `taxonomyOutputs.comparison`
to distinguish eligible output types from the separately published readout's
readiness. Member summaries include at most 256 Unicode code points of the task; open the
linked request for its complete prompt and run transcript.
Missing and deleted members keep their exact IDs and positions. If a newer
run has replaced the selected one, the API reads only history matching the
stored run and its parent request, never the newer run's status.

## CLI and Portal

The CLI provides:

```text
scope experiment create --name <name> [--taxonomy-ref <ref>]
scope run submit --experiment <experiment-id> --profile <profile> --message <task> [--expected-revision <id>]
scope experiment create --name <name> --request-id <request-id> [--request-id ...]
scope experiment add <experiment-id> [--expected-revision <id>] --request-id <request-id> [--request-id ...]
scope experiment move <experiment-id> [--expected-revision <id>] --request-id <request-id> [--request-id ...]
scope experiment remove <experiment-id> [--expected-revision <id>] --request-id <request-id> [--request-id ...]
scope experiment set-baseline <experiment-id> --baseline <version-id> [--expected-revision <id>]
scope experiment baseline-options <experiment-id> [--search <name>] [--created-from <YYYY-MM-DD>] [--created-to <YYYY-MM-DD>]
scope run list --experiment-eligible
scope experiment set-taxonomy <experiment-id> --taxonomy-ref <ref> [--expected-revision <id>]
scope experiment list
scope experiment get <experiment-id>
scope experiment executions <experiment-id> [experiment-execution-id]
scope experiment retry <experiment-id> --execution <current-execution-id>
scope experiment report-templates <experiment-id> --revision <revision-id> --template <template-id> [...]
scope experiment report-retry <experiment-id> --execution <execution-id> --template <template-id>
scope experiment delete <experiment-id> [--no-wait]
scope experiment restore <experiment-id> [--no-wait]
scope experiment status <experiment-id>
```

The CLI infers `empty` or `attach` and sends the mode explicitly. Neither
`experiment create` nor `experiment add` accepts run configuration. New member
configurations are submitted through `run submit --experiment` in a single
guarded native addition. If `--expected-revision` is omitted, the CLI reads
the current Experiment revision immediately before sending the write; it
never retries a conflict against a newer revision. Both create and member
submission support `--dry-run` to print the proposed request locally. Neither
command calls the Scope API in a dry run, so no revision lookup is needed.
`add`/`move` and `remove` accept repeatable request IDs and
print the resulting revision and execution identities. Every command requires
project scope.

Delete and restore commands poll the stable lifecycle operation by default.
`--no-wait` returns the accepted state immediately for automation that polls
separately. Restore returns immediately on a `200` resource and tolerates
completion between polls, without waiting for a persisted `restored` phase.
`scope experiment status` prints exact progress and blockers, or the normal
resource when active, while
`list --include-deleted` and `get --include-deleted` expose recoverable records.
Portal and human-readable CLI status derive a display-only override from
`deleting`, `deleted`, or `restoring`; absent lifecycle falls back to canonical
readiness. Portal status sorting, filtering, and counts use that same derivation.
Machine-readable CLI readiness remains canonical; no presentation value is
written into execution readiness or a run's status/outcome.

The Portal provides `/experiments`, `/experiments/new`, and
`/experiments/:id`. The shared creation form retains the established run
configuration and expansion count and adds Experiment metadata. No selected
scenario creates an empty Experiment; selecting a scenario reveals the run
composition controls and creates the expanded run count. Optional description
editing is collapsed by default and preserves its value when reopened. When
Taxonome is enabled, the optional **Taxonomy** picker pins one immutable revision
to the Experiment, not individual criteria to its member runs. The
project-scoped creation launcher keeps **New Run** as the primary action and
expands to expose **New Experiment** on pointer hover or keyboard focus; the
expanded sidebar and mobile sheet keep both destinations directly available.
The Portal navigates to Experiment Detail after creation. The Experiments list uses the shared
full-height, edge-to-edge `ListLayout`, `FilterRail`, `DataTable`, column
customization, and cursor-aware `Pagination` interaction model used by Runs
while retaining Experiment-specific status, revision, attempt, and run-count
columns.

Experiment Detail keeps the Experiment identity, concise status, and global
attempt selector in a compact header. The horizontal **Runs**, **Reports**, and
**Processing** tabs follow that header directly so their active content is
available without scrolling through overview cards. The selected attempt
scopes all three tabs:

- **Runs** renders the exact stored request/run vector in an inset,
  sortable, customizable, paginated shared `DataTable`. Rows link to the exact
  request/run pair.
- **Reports** groups append-only report documents by persisted `templateId` or
  reporter identity. It shows a type selector only when multiple report types
  exist and a version selector only when a type has history. The newest type
  and newest version are the defaults, and exactly one version is rendered.
  Markdown, structured JSON, the global report-detail link, loading/error
  retry, and status use the exact
  `experimentId + experimentExecutionId + reportId` identity. Completed,
  processing, failed, blocked, and no-artifact states share one stable panel
  shell: identity, selectors, badges, and actions keep their positions while
  only the content region changes. Artifact-only actions are disabled when no
  artifact exists, while addressable report versions retain their direct link.
- **Processing** owns handler progress, blockers, errors, execution metadata,
  and processing retry/recovery. Retry remains current-attempt-only.

Both structured download routes (global report ID and exact project/Experiment/
execution/report ID) return the same `application/json` attachment: one complete
v1 readout with exhaustive `runs` and `profiles` arrays. The API streams the
stored JSON, not a storage redirect, manifest, or page. Existing JSON readers
and Portal links work unchanged. `scope report get --structured` and
`scope experiment reports --structured` pretty-print small artifacts and stream
larger ones to stdout as published. When redirecting output to a file, check
the command's exit status: an interrupted download can leave a partial file.

Browser history preserves the selected attempt, tab, report type, and report
version through `executionId`, `tab`, `reportType`, and `reportId` query
parameters. Missing parameters retain backward-compatible defaults. Stale
values fall back safely to the current data and are removed from the URL.
Detail defaults to **Reports** when a report document exists, **Processing**
while an artifact-free attempt is active or blocked, and **Runs** otherwise.
Public UI terminology remains generic **Reports**; `pp-readout` is only the
internal handler identifier. The Processing tab separates selectable manual,
automatic-always, and automatic linked-run templates, shows matching-run
counts and independent blockers, and warns that selection changes publish a
revision. Configurable types coexist with `pp-readout` in the existing compact
type selector and append-only version selector.

The generic `pp-readout` model prompt uses a bounded projection of the exact
execution evidence. It preserves every request/run identity, profile, outcome,
gate result, and representative trajectory evidence while truncating large
task, result, feedback, criterion, and ATIF bodies. The complete persisted
evidence remains available to the deterministic readout composer for validation
and rendering; bounding applies only to the model synthesis request so large
successful workspaces cannot overflow the model context.

Run list and detail views link `experimentId` back to the Experiment. A
historical correlation that has no Experiment document is view-only and cannot
trigger retry.

The Runs list can bulk-create an Experiment from eligible standalone selections
or move them into an existing Experiment. The Experiment's **Attach existing runs**
dialog reuses the Runs table and filters; eligible profile-backed standalone
requests are filtered before pagination, and selection survives page changes.
The baseline picker lists distinct represented revisions with profile names
and revision dates, not all catalog profiles. Its search and date range apply
before pagination. Taxonomy search is independent of the selected pin; a user
must choose a result or enter and select a historical ref before saving.
The current attempt's Runs tab can
select and remove members back to standalone status in one revision-guarded
operation; historical attempts remain read-only. Conflicts keep the selection
visible, identify ineligible requests and owners, and avoid partial navigation.
Coordinated deletion warns about membership changes and shows the resulting
revision.

The Experiments list hides deleted records by default and provides a
**Show deleted** toggle. Experiment Detail displays lifecycle phase, operation
ID, request/report progress, and exact blockers. Deletion uses an explicit
confirmation dialog; a deleted Experiment exposes **Restore**. Membership,
retry, and report publication controls stay disabled while lifecycle work is
active.
After restoration the lifecycle panel disappears, status again shows canonical
readiness, and the normal Delete action becomes available.

## Permanent request creation and composition deprecation

`POST /api/v1/requests`, `scope run submit`, and the Portal's **New Run** flow
remain permanent for one request, including:

- one inline/manual configuration;
- one saved profile;
- ordinary model, tool, criterion, resource, and codebase configuration;
- `count: 1`;
- no profile variations.

Only these overlapping request-creation controls are deprecated:

- `count` greater than `1`; or
- a non-empty `profileVariations` array.

Clients identify this case as `legacy-request-composition`. Existing expansion,
response, status, and navigation behavior remain intact. The CLI writes the
warning only to stderr. Beside the relevant **New Run** composition controls,
the Portal gives neutral contextual guidance linking to **New Experiment**
without presenting the supported legacy path as an error or alert. New
multi-request compositions use Experiment creation.

## Local integration smoke

With an isolated local MongoDB listening on `$EXPERIMENT_TEST_MONGO_URI`, run:

```bash
pnpm exec vitest run --config vitest.integration.config.ts apps/api/src/experiment.integration.test.ts
```

The suite creates and drops its own random test database. It runs the real
create router, scheduler claim, coordinator, execution endpoint, and Portal
parser. Queue transport and worker completions are fixtures: no agent, model,
or Experiment readout worker is required. This checks MongoDB behavior, not
Cosmos DB query plans or RU costs.

## Deferred capabilities

GEPA restacking is excluded from the Experiment lifecycle implementation.

## Key files

| File | Purpose |
| --- | --- |
| `packages/shared/src/experiments/types.ts` | Canonical Experiment, revision, execution, and `FixedPayload` types |
| `packages/shared/src/experiments/schemas.ts` | Strict persisted-boundary validation |
| `packages/shared/src/experiments/layout.ts` | BSON limits and inline/chunked layout selection |
| `packages/shared/src/experiments/routing.ts` | SHA-256 bucket routing, chunk IDs, and fingerprints |
| `packages/shared/src/experiments/fixed-payload-store.ts` | Deterministic chunk publication and verified reads |
| `packages/shared/src/experiments/lifecycle-target-store.ts` | Exact chunk-backed lifecycle target snapshots |
| `packages/shared/src/experiments/experiment-store.ts` | Creation, CAS processing, freeze, archive, rollover, retry, and repair |
| `packages/db-migrations/src/migrations/034-create-experiment-storage-indexes.ts` | Collection index ownership |
| `packages/db-migrations/src/migrations/035-version-report-templates.ts` | Existing-template backfill, immutable template versions, and report lookup indexes |
| `packages/db-migrations/src/migrations/036-add-experiment-lifecycle-indexes.ts` | Lifecycle repair and deletion-provenance indexes |
| `apps/api/src/experiment-coordinator.ts` | API-owned workflow policy and repair |
| `apps/api/src/experiment-lifecycle.ts` | Recoverable delete/restore orchestration and reconciliation |
| `apps/api/src/experiment-membership.ts` | Complete-set membership validation, request ownership, publication, and repair |
| `apps/api/src/experiment-dispatcher.ts` | Durable polling and queue delivery |
| `apps/cli/src/commands/experiment.ts` | Project-scoped CLI surface |
| `apps/portal/src/lib/experiments.ts` | Public response parsing |
| `apps/portal/src/pages/ExperimentsList.tsx` | Experiment list |
| `apps/portal/src/pages/ExperimentDetail.tsx` | Current state, history, and retry |
