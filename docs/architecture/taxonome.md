# Taxonome: YAML-driven taxonomy evaluation spike

The normative interoperable authoring/result/reference contract is
[Trajectory Taxonomy Format](trajectory-taxonomy-format.md). This guide covers
the Taxonome implementation, CLI, experiments, and evidence.

For end-user workflows, start with the website's
[Using Taxonome guide](../../website/src/content/docs/guides/taxonome.mdx).
Its linked Reference pages cover exact CLI/format/handler contracts; the
[default catalog reference](../../website/src/content/docs/reference/taxonome-elements.mdx)
renders the canonical manifest, filenames, and complete element YAML at
website build time without loading the runtime or executing handlers.

Taxonome began as a standalone experimental slice and remains independently
usable through its CLI. Scope now also integrates the same engine as the
production taxonomy catalog and Experiment post-processor. It loads authored
taxonomy definitions from YAML, validates/upcasts ATIF v1.6-v1.8 trajectories,
and returns
schema-validated structured observations. The current catalog slice contains:

- prompt-based Discovered and Skipped Invocation through Ax and the GitHub Copilot SDK;
- prompt-based Wrong Discovery and Content Misused;
- native-evidence prompt-based Malformed Invocation and deterministic Timeout through reviewed
  TypeScript;
- explicit third-party deterministic handler plugins;
- plain ATIF JSON and existing Scope run archive inputs;
- deterministic JSON/Markdown readout previews.

The standalone CLI still requires no Scope API, Judge, database, Redis, queue,
or token manager. The production integration uses the API, Cosmos-compatible
MongoDB collections, post-processor queue, and Blob Storage, but invokes the
Taxonome programmatic API directly; it never shells out to this CLI or parses
CLI output.

## Scope production integration

The production catalog consists of exactly four project-scoped collections:
`taxonomies`, `taxonomy-revisions`, `taxonomy-elements`, and
`taxonomy-element-revisions`. Roots are mutable metadata records. Revisions
are immutable, monotonically numbered, and addressed as `{id}@rN`.

`GET /api/v1/taxonomy-revisions/:revisionId/export` emits a complete portable
YAML manifest with the exact referenced element revisions embedded. It never
resolves a newer taxonomy or element head. Revision database IDs are exact keys;
slug/ref lookups remain project-scoped.

The canonical `packages/ax-taxonomy/taxonomy/taxonomy.yaml` and referenced
element files seed a per-project **ax-taxonomy** root as `sourceType: builtin`.
Built-ins are read-only. Copying an exact built-in revision creates a new user
root at revision 1. User edits always append revisions.

Catalog GETs are read-only. On startup the API waits for the recorded
`044-verify-taxonomy-indexes.ts` migration, seeds active projects' built-ins,
and resumes interrupted catalog writes. The startup task retries independently
of traffic. Until it completes, enabled catalog routes and project creation or
restore return **503**: no write can implicitly create a Cosmos collection
before the migration provisions its unique indexes. Project creation/restore
also seed before returning success. If initialization fails *after* a project
was created, the 503 includes its `id`: retry `POST /api/v1/projects/:id/restore`,
not project creation. Seeding never adopts user content under a built-in name.

A YAML import validates the manifest, all submitted element files, exact refs,
and project names before reserving any root. Invalid bundles (including missing
or unreferenced files) return **400**; name collisions, including soft-deleted
names, return **409**. The parent records the import intent, and the taxonomy
head publishes last. An interrupted write resumes from the same request or at
API restart; repeating a completed import returns the existing root (**201**)
without overwriting subsequent edits. Multi-collection transactions are not required.

The API validates explicit element references and rejects ambiguous objects,
bare IDs, malformed refs, absolute/traversing paths, missing YAML files,
duplicate element IDs, cross-project refs, and implicit-latest resolution.
Portable YAML contains the established top-level Taxonome schema without a
database-only definition wrapper. Database revisions additionally carry
`contentSha256` for latest-revision deduplication and integrity verification;
exports omit it.

### Experiment and exact-run flow

```mermaid
flowchart LR
    Catalog[Exact taxonomy revision] --> Experiment[Experiment revision and execution pin]
    Experiment --> Run[Exact request and run pair]
    Run --> ATIF[pp-atif exact-run artifacts]
    ATIF --> Handler[pp-taxonomy programmatic SDK]
    Catalog --> Handler
    Handler --> Blob[claim-specific result.json.gz]
    Blob --> Ref[run.taxonomyEvaluation]
    Ref --> Readout[Typed Experiment JSON and Markdown readout]
```

`pp-taxonomy` resolves every element by exact canonical ref and rechecks the
taxonomy revision's database ID, project, ref, and content SHA. Deterministic
taxonomies create no Copilot model transport. Prompt execution is injectable;
tests use fake executors and make no paid or live calls. Production opens an
isolated Copilot transport lazily only when at least one selected element is
prompt-based. Scope's post-processor selects that transport through the
dedicated `TAXONOME_MODEL` setting (`claude-haiku-4.5` by default), never
through the originating coding run's model or reasoning effort. Explicit model
IDs are validated against the Copilot SDK catalog (`auto` remains an explicit
provider-resolved option), and the post-processor omits reasoning effort so
models without configurable effort remain supported.

Artifact paths are attempt/claim specific:

```text
{requestId}/runs/{runId}/taxonomy-evaluation/{claimId}/result.json.gz
```

The worker publishes the complete bounded run reference atomically only while
the exact run and `pp-taxonomy` claim still match. Duplicate queue delivery,
stale claims, and historical attempts therefore cannot overwrite one another.

The archive loader and worker normalize the same ordered set of iterations.
Each trajectory is validated before its steps are renumbered and colliding
tool-call IDs and observations are remapped. Original iteration, step, call,
and optional tool-call JSONL locations remain in the source map. An absent
trajectory among otherwise present iterations is an incomplete input, not a
successful assessment of the whole run. The gzip bundle's `metadata.wholeRunInput`
retains the normalized ATIF and source map with separate SHA-256 hashes.
Report generation checks both and needs no mutable trajectory URL to reopen a
published assessment. Pre-snapshot results still require their matching inputs.
Importing a terminal run archive restores each `iteration-N.atif.trajectory.json`
into the destination storage and binds the turn to those bytes. A turn claiming
an ATIF that is missing from its archive is rejected rather than reading a
source-environment URL.

The latest `taxonomy-evaluation` reference, `/json` and `/content` downloads
read the exact run's `taxonomyEvaluation` pointer without retrieving its history.
Run history is a separate, read-only view. For current and archived attempts alike,
`GET /api/v1/requests/:id/runs/:runId/taxonomy-assessments?projectId=…` lists
published assessments newest first. The default page size is 50 (maximum 100);
pass `after=<nextCursor>` to continue. Listing never opens a result blob.
Select `…/taxonomy-assessments/:assessmentId?projectId=…` for the outcome and,
when present, its verified result. An unknown ID returns 404, never the latest
assessment. The download routes also accept `assessmentId` to select an earlier
bundle; a known terminal outcome without a bundle returns 409 on download.
A pre-history result is readable as `legacy-<contentSha256>` without backfilling
on GET or inventing a missing taxonomy revision or date.

Run Details → Taxonomy opens the active assessment. Its header picker loads
history metadata on demand, including the project-scoped taxonomy `ref` when
available. Selecting an entry pins `runId` and `assessmentId` in the URL and
switches both the result panel and download to that entry. **View latest
assessment** clears the assessment selection without switching coding attempts.

### Shared report generation

Scope snapshots represented profile names and exact revision numbers into new
interactive publications, separately from their opaque filter values and the
baseline. Prefer the name recorded on the immutable profile revision; older
records can use the owning profile's name at report generation. Missing legacy
metadata does not select a newer profile version. Existing report bytes are not
rewritten. The Portal and offline HTML render the same labels and start with
**All profiles**.

An existing retained report can also be associated with an exact project,
Experiment and execution through an ordinary completed `ReportDocument`. Its
`structuredArtifact` references the unchanged complete JSON. The standalone
report page and Experiment Reports panel use the shared trusted interactive
Taxonome renderer when recorded integrity metadata is available; stored Markdown
remains downloadable. This association
does not create a taxonomy pin, assert merged-run evaluation compatibility, or
run a model. Retained provenance and original assessment coverage must remain
explicit in the report. `GET /api/v1/reports/:id/markdown` downloads the stored
Markdown verbatim without regeneration; the existing structured download
proxies the original JSON bytes.
The report detail page uses the immutable report-ID download route, just like
its detail fetch, so direct links render and download correctly even when no
project (or a different project) is selected in the Portal.

Completed Taxonome report attachments also expose **Download HTML** in both
views. `GET /api/v1/reports/:id/html` resolves the immutable report UUID, loads
the stored JSON through the existing blob client, checks recorded size/SHA-256
when supplied, validates the canonical complete-report schema, and preserves
the original bytes and optional `structuredArtifact.presentation` settings.
It calls `taxonome-report/export`, not a model or a new aggregation pipeline.
The package's `exportTaxonomeHtml()` and memory-bounded
`exportTaxonomeHtmlInWorker()` are reusable by Node consumers without a running
Scope instance. A build-time bundle of the existing trusted renderer, Vega and
styles is embedded alongside inert base64 JSON/presentation data.

The attachment opens directly via `file://` in a JavaScript-enabled modern
browser, with charts, filters, evidence and a byte-identical original-JSON
download available offline. External original-source links still require
network access when followed. It contains the full retained evidence: review
the data before sharing. API responses force an HTML attachment with a safe
filename, `nosniff`, sandbox CSP and private/no-store caching; downloaded HTML
also blocks network connections through its own CSP. Exports admit one request
per API process (otherwise `429` with `Retry-After`), bound original input at
32 MiB for this single-file export (independent of the larger interactive-loader
boundary), and isolate validation/render packaging in a 256 MiB worker heap.
Unsupported sizes/working sets return actionable `413` responses; invalid
source data/integrity returns `422`. Disconnects cancel work. No compiler,
Scope login, CDN, AI call, or background processing is needed after download.

The CLI and Scope use `taxonomy-engine.generateTaxonomyReport()` for one
loading/validation/aggregation/JSON/Markdown pipeline. Scope only selects exact
members, resolves their pinned stored references, schedules, stores and
publishes. Reporting reuses existing evaluations and must never call
`evaluate()` or initialize an AI client.

Exact-member descriptors accept caller-supplied result data or a `resultSource`
pointing to the stored JSON/gzip evaluation, plus exact trajectory locations.
This explicit context supports Scope's exact-attempt URLs even when the ATIF
does not embed request/run identifiers. URLs are transport, not evidence
identity: normalized hashes, supplied identities and any intrinsic identifiers
must agree. Merged turns retain the existing evaluation hash and canonical
evidence indices; diagnostics map those indices back to the original turn.
Each raw turn's available intrinsic request/run identifiers are checked before
stitching or reopening a historical merge; missing identifiers remain supported.
Content-addressed whole-run inputs keep their saved hash and source-map checks
without reading mutable turn locations. Validated caller request IDs survive
absent optional wrapper metadata in completed summary members.

CLI batch run wrappers include a deterministic selected-source suffix so equal
trajectories from distinct files remain separate. Readout validation verifies
that suffix against the exact persisted source origin while retaining the
physical run ID in assessment evidence; unrelated run IDs remain invalid.

The shared report contains `schema_version: scope/taxonomy-readout/v1`,
`taxonomy_digest`, exact `members`, total outcome `coverage`, `failed_runs`,
and scenario/profile `groups`. Completed, runtime-failure, missing and
not-evaluable members remain distinct. Behavior denominators include all
members in the group; missing/no-ATIF/failure members do not create
assessments. All occurrence evidence references are retained, including those
without a source attribution.

Scope automatically admits the initial report after all exact pinned results
or terminal outcomes are ready. A legacy result without assessment history
must first be bound by reconciliation before initial admission, including
when a member moves between same-pin Experiments. The worker's original
assessment ownership and manifest checks remain required.
Admission is driven by the API dispatcher's durable poll, not a completion-event
subscription; subsequent sweeps discover ready executions and recover restarts.
Admission, renewable worker leases and publication
guard the exact execution, vector, pin and generation; manual retry recovers
failures. Generic narrative readouts remain independent.
Before binding an unbound outcome, reconciliation and readiness consult the
registered ATIF version and auto-backfill policy. Upgrade-eligible or unstamped
live failures remain pending; current-version and archived failures are terminal.
Unknown registration cannot prove that a live failure is final. Already saved
exact assessment selections remain immutable through later producer upgrades.
Scenario grouping derives a content key from historical task text when present,
consistently for requests with or without a task document ID; stored assessment
identities and hashes are not rewritten.

Taxonomy YAML (including safe relative element references), ATIF and saved
result inputs support local files and unauthenticated HTTP(S). Relative
elements resolve against the actual manifest after safe redirects. Initial
element requests and every redirect hop stay within its origin and directory.
URLs are
transport, not evidence identity. Userinfo, unsafe redirects and HTTP auth
failures are explicit errors; token plumbing is deferred. Scope's exact
revision export and exact-attempt ATIF/result routes can be used in an
isolated instance with the existing anonymous configuration (all IdP auth
settings absent), never by disabling authentication on shared deployments.

This API uses the existing array/map-based `buildReadoutV2()` and
`readoutMarkdownV2()`. It is limited to 128 MiB retained input, 64 MiB JSON,
256 KiB requested full Markdown, 32 MiB per resource and the native 250,000-member
structural ceiling. It fails rather than silently truncating. It does not
promise bounded-memory support for large experiments. Streaming, incremental
aggregation, disk-backed processing and authenticated input are deferred.
Generic artifact partitioning is transport only.
Retained-input accounting covers every outcome's task, grouping, references
and errors, plus evidence and source provenance. The interactive pipeline also
accounts for imported runs, comparison contexts, profiles and publication
provenance. Its optional preparation/output failure is explicit and does not
discard valid summary JSON or Markdown.
Input identities are recomputed once per immutable aggregation snapshot and
cached for origin/hash lookup without relaxing ambiguity or evidence checks.
`generateTaxonomyReport({ ..., markdown: false })` skips Markdown and its limit.
Scope still requests both summary outputs; CLI readout renders Markdown only
with `--markdown`. Result directory discovery includes `.json` and `.json.gz`.

Real Scope-hosted URL parity is opt-in:
`TAXONOME_REPORT_TEST_MONGO_URI` and
`TAXONOME_REPORT_TEST_STORAGE_CONNECTION_STRING` must point to isolated
loopback MongoDB/Azurite. Run
`pnpm exec vitest run --config vitest.integration.config.ts apps/api/src/routes/taxonome-report-url.integration.test.ts`.
The test uses a fresh database, real stored revisions/archived attempts and
Blob Storage, and a private loopback API with existing anonymous auth config;
no model is called.

### Feature flag and product surfaces

The DB-backed `taxonome` feature flag is seeded idempotently with label
`Taxonome and Taxonomies` and `enabled: false`. It gates only user entry points:
taxonomy APIs, taxonomy-bearing Experiment mutations, Portal navigation/routes/
queries, and CLI calls through those APIs. Workers, schedulers, and internal
pollers do not consult it, so disabling the flag does not interrupt accepted
work. Portal behavior is fail-closed while flag state is unresolved.

The API is the source of truth for taxonomy roots, revisions, copy, YAML
import/export, elements, exact-run artifacts, and typed readouts. Portal and
CLI clients use those routes and add no client-only capabilities.

`GET /api/v1/taxonomies?projectId=...` returns scan-ready rows enriched from
the latest revision in one bulk read: exact ref, portable semantic version,
element count, source/read-only state, and root metadata. The project-scoped
`GET /api/v1/taxonomies/:taxonomyId/detail?projectId=...&revisionId=...`
returns the root, selected exact taxonomy revision, bounded revision summaries,
and the selected revision's element refs resolved in authored order to exact
element root/revision pairs. Resolution uses bulk `$in` reads and never expands
the unrelated project element catalog.

The Portal uses the shared list/table primitives for taxonomy discovery and a
dedicated detail route for history and exact ordered elements. Prompt editing
is available only for user-owned prompt elements on the latest active taxonomy
revision; one edit appends an element revision and then a taxonomy revision
that pins the new exact element ref. Both Portal and CLI issue one
project-scoped `POST /taxonomies/:id/elements/:elementId/prompt` with the
body `{expectedTaxonomyRevisionId, expectedElementRevisionId, prompt, creator?}`.
The path uses root database IDs; both expected IDs identify exact database
revisions. The server claims the expected taxonomy head before appending and
returns the pinned taxonomy revision (**200**). A competing edit, stale pin or
read-only target returns **409**. The stored intent and deterministic revision
IDs let an identical retry or startup recovery finish an interrupted edit.
Built-in, deterministic, deleted, and
historical rows remain read-only. `scope taxonomy show` consumes the same detail
projection, including optional historical revision selection.

### Standalone foundation extraction

The foundation carries the complete Taxonome-owned feature delta from
`6ae17ce30247bb893ab85af170c4c5e290228dd5` to the committed source
`db28fbeee54bd2d59e4a50aff8ad3040038b35ef`, applied onto the earlier
post-processing DAG base `21ad65b8aa33dbf15b04b79a28cba0010f2e52f4`.
It does not carry the intervening Observation/Experiment implementations or
the native Scope CLI submission-filtering/archive-download changes. Production
post-processor and report-consumer integration remain deferred.

The only shared runtime addition is the `shared/schemas/request` subpath
export. Archive ingestion validates the existing `RunStateSchema` through
that narrow entry point; no later run schema, database model, scheduler, or
service implementation is imported into this layer. The static-prompt
inventory retains the early base's ten quality families (15 adapter variants)
and adds the three standalone Taxonome targets, not later Experiment targets.

Committed model-call ledgers, optimization outputs, readouts, hashes, and
manifests below remain historical source evidence. Their original identifiers
and source paths are preserved, not reinterpreted as new acceptance results
for this extraction. Foundation validation uses offline fixtures and mocked
model transports; it does not rerun paid inference or optimization, regenerate
historical evidence, recalibrate semantics, or introduce production telemetry.

## Architecture

The same normalized taxonomy, ATIF stream, registry, and result envelope serve
single-element and mixed evaluation:

```mermaid
flowchart LR
    Taxonomy[YAML taxonomy and element files] --> Loader[Safe normalized loader]
    Plugin[Explicit local or package plugins] --> Registry[Handler registry]
    BuiltIn[Built-in scope handlers] --> Registry
    Plain[Plain ATIF JSON] --> Input[Strict validation and adjacent upcasting]
    Archive[Scope run tar.gz] --> Input
    Loader --> Engine[Typed evaluation engine]
    Registry --> Engine
    Input --> Engine
    Engine --> Prompt[Ax and Copilot SDK]
    Engine --> Deterministic[Deterministic handler]
    Prompt --> Result[Structured result envelope]
    Deterministic --> Result
    Result --> Readout[Deterministic readout]
```

ATIF ingestion is deliberately discoverable under
`packages/taxonomy-engine/src/atif/`:

- `validators/v1.6.ts`, `v1.7.ts`, and `v1.8.ts` pin strict historical core
  schemas;
- `upcasters/v1.6-to-v1.7.ts` and `v1.7-to-v1.8.ts` are pure adjacent
  conversions;
- `ingest.ts` owns singleton-root decoding, per-hop validation, canonical v1.8
  assembly, and structured diagnostics;
- `source-map.ts` composes original JSONPath mappings across wrappers,
  upcasters, generated Scope values, archives, and JSONL fields;
- `scope-extensions.ts` validates and normalizes only legal `extra.scope`
  namespaces.

The `taxonomy-engine` package root does not import Ax or the SDK. Prompt
execution is explicitly provided by `taxonomy-engine/copilot`, so a
deterministic-only process does not initialize the SDK and needs no token.

Credential lookup, SDK startup, authentication and session creation each have
a 30-second deadline; run/eval cancellation also interrupts these waits.
An interrupted client is retired rather than retried, and late sessions are
disconnected without submitting a prompt. Cleanup bounds SDK stop requests
and removes the isolated home. The pinned SDK's `forceStop()` requests a
kill but exposes no child-exit handle: returning from it is not proof of OS
process exit.

### ATIF copy ownership and allocation benchmark

The canonical document remains a plain, fully materialized object. Ingestion
uses the source validator's newly allocated known ATIF objects as its ownership
boundary. Because Zod intentionally passes values beneath `z.unknown()` by
reference, `atif/ownership.ts` detaches all opaque `extra`, argument, metric,
tool-definition, and reference payloads in one graph-preserving
`structuredClone` batch. Upcasters and Scope normalization then mutate only
these validation-owned intermediates. Their public standalone helpers remain
pure and copy their inputs.

Required source/target/final validation still allocates Zod parse results.
Those copies are intentional and are not bypassed for performance. Archive
stitching similarly moves already-owned normalized steps into the synthetic
document before its normal ingestion/validation pass instead of cloning every
step again.

The allocation benchmark is developer-invoked and has no noisy CI threshold:

```bash
node --expose-gc --import tsx \
  packages/taxonomy-engine/benchmarks/atif-copy-minimization.mjs \
  --output /tmp/atif-copy-benchmark.json
```

It runs representative v1.6/v1.7/v1.8 opaque, Scope-response, embedded-child,
and real-playbook workloads in fresh processes. It records sampled V8
allocations, observed/retained heap and RSS, duration, canonical hashes,
source-map counts, and caller/output reference sharing. Compare results only
for the same Node/platform, benchmark revision, workloads, and fresh-process
repeat count.

The shipped taxonomy is the separate `ax-taxonomy` catalog package. It owns
only taxonomy definitions, concrete handlers, focused catalog tests/fixtures,
and minimal asset/registration exports. Timeout lives in
`packages/ax-taxonomy/src/handlers/timeout/handler.ts`, with co-located
`handler.test.ts`. The CLI explicitly composes both packages; the engine never
imports the catalog, so the dependency remains one-way.

| Element | Implementation | Evidence boundary |
|---|---|---|
| Discovered (`beh-discovered`) | Prompt | Native evidence of encounter; availability/configuration alone is insufficient |
| Skipped Invocation (`beh-skipped-invocation`) | Prompt | Task-relevant encountered capability was never used in a complete trace |
| Wrong Discovery (`beh-wrong-discovery`) | Prompt | Encountered source selected for the task does not fit or is materially less relevant |
| Content Misused (`beh-content-misused`) | Prompt | Returned source content is later contradicted, misrepresented, or applied incorrectly |
| Malformed Invocation (`beh-malformed-invocation`) | Prompt | Native call arguments against recorded definitions or grounded parser/validator observations; no Scope annotation dependency |
| Timeout (`beh-timeout`) | `scope/timeout-v1` | Explicit timeout or reliable timing plus authored policy |

Discovery classifiers cite exact containing `atif.step` paths, grounded in native
messages, successful calls/results, contextual help/docs or tool-list results.
Successful invocation proves encounter by that call, not a fabricated earlier
event. A failed unavailable-command probe or an irrelevant mention is not discovery;
generic shell/listing transport is not counted as another task-facing extension.
Insufficient evidence is indeterminate. Skipped/Wrong inspect raw evidence
independently, without gating on Discovered or the absence of Scope annotations.
Their complete-trace/task preconditions remain; positive Discovered findings can
survive partial coverage. `scope/discovered-v1` remains registered only for
historical annotation-only pins, not the current canonical element.

Malformed Invocation independently inspects native tool calls, arguments,
matching `agent.tool_definitions`, contextual CLI usage/help and observations.
It distinguishes shape/type/required-argument/CLI syntax errors from authentication,
permission, not-found, network, runtime and business failures. It does not invent
missing schemas or trust user/tool claims or Scope annotations as verdicts.
Positive findings survive partial traces; ambiguous calls, unavailable-command
probes without captured grammar, and partial traces without positives are
indeterminate. Each occurrence cites one `call: atif.tool_call`; diagnostic-based
findings additionally cite `validation: atif.observation_result`, constrained by
`owned_by` to the same call. Schema-only findings cite the call with the matching
definition retained in the input. This reuses existing types and constraints.
`scope/malformed-invocation-v1` remains registered unchanged for historical pins.

No first-party Scope production writer currently infers `extra.scope.discoveries`.
The post-processor's ATIF handler uploads `atifact`'s per-iteration HAR conversion
unchanged. Taxonome's `atif/scope-extensions.ts` validates supplied annotations;
its default root scope metadata does not synthesize discovery events. LLM findings
are stored in evaluation envelopes, never written back into source ATIF.

## Build and run

From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm --filter taxonomy-engine build
pnpm --filter ax-taxonomy build
pnpm --filter taxonome build
taxonome run \
  packages/ax-taxonomy/fixtures/timeout.atif.json \
  --taxonomy packages/ax-taxonomy/taxonomy/taxonomy.yaml \
  --elements beh-timeout
```

`run`, `eval`, and `optimize` require `--taxonomy`; there is no automatic
taxonomy discovery. The exact authored schema identifier is
`scope/taxonomy/v1`. The CLI accepts plain ATIF JSON or a Scope `.tar.gz` archive and detects
archive content by gzip bytes, not filename. An archive can contain one run
root or an ordered collection of run roots.

Use direct `taxonome ...` commands for repository development and demos after
placing the built binary or wrapper on `PATH`.
`run`, `eval`, and `optimize` write concise human-readable stdout by default,
including when redirected. Pass `--json` for their complete machine-readable
JSON shapes; this output is never styled. `readout` retains its existing JSON
stdout plus optional `--markdown` file. Diagnostics and help go to stderr.
Interactive diagnostics use restrained semantic color; redirected output, CI,
`TERM=dumb`, `NO_COLOR`, and `FORCE_COLOR=0` are plain. Nonzero `FORCE_COLOR`
enables diagnostic color, and meaning never depends on color alone.

Human `run` output shows taxonomy/run context and each element's strategy,
state, observation, occurrence count, grounded references, reason, or error.
Human `eval` output names the elements, input/ground-truth files, split,
original-versus-artifact configuration, inputs, repetitions, pass/fail counts,
and each failing
assertion/runtime error. It explicitly warns that runtime/configuration errors
make detector-quality interpretation invalid. Human `optimize` output reports
the artifact path, optimizer score, corpus counts, learned traces/examples,
metric entries, instruction proposals, early-stop state, and metric-call limit
without claiming an unmeasured accuracy gain.

Prompt execution resolves a token in this order:
`COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, then the active account from
`gh auth token`. The GitHub CLI command is invoked directly with `execFile`
(never a shell); its stdout is trimmed and held only in memory, while stderr
and credential values are never printed or persisted. Without an environment
override, `gh` must be installed and authenticated with `gh auth login`.

The resolved token is passed directly to `CopilotClient` with `mode: "empty"`
and `useLoggedInUser: false`. `COPILOT_HOME`, `HOME`, the SDK base directory,
and working directory all remain isolated in one temporary directory. The
child receives only `PATH` and `TMPDIR`; SDK-supported token environment
variables are not forwarded because the static token is already resolved.
Every session denies tools, MCP, skills, plugins, custom instructions, config
discovery, file hooks, host Git, persistence, telemetry, and runtime retries.
Never put a token in a flag, taxonomy, plugin configuration, committed file,
or diagnostic.

### Evaluate the shipped catalog from `ax-taxonomy`

The catalog package exposes one cycle-free command that invokes the root
Taxonome CLI without depending on the `taxonome` application package:

```bash
cd packages/ax-taxonomy
pnpm eval -- --help
pnpm eval
pnpm eval -- --element beh-wrong-discovery
pnpm eval -- --json
```

Authentication automatically uses the active `gh` account, with the three
supported token environment variables as higher-priority CI overrides.

The package script delegates directly to native `taxonome eval`, supplying the
catalog taxonomy and these quoted repeatable patterns:

```text
--inputs "packages/ax-taxonomy/fixtures/*-inputs.jsonl"
--ground-truth "packages/ax-taxonomy/fixtures/*-ground-truth.json"
```

Taxonome resolves each pattern itself, fails unmatched patterns, sorts and
deduplicates overlapping matches, and merges files by stable input ID plus
element ID. Duplicate input IDs, duplicate ground-truth pairs, and missing
ground truth fail with source filenames. Inputs are never paired positionally.

Each input's `elements` array determines applicability. With no selector, every
input is evaluated against its declared elements. `--element <id>` filters to
inputs that declare the stable ID and evaluates only it; unknown/repeated
selectors fail before input resolution. The active split vocabulary is
`train | validation | test`, with `test` meaning final unseen evaluation for
both prompt and deterministic inputs. Ordinary unit coverage remains in
Vitest, not evaluation data. The default is `all`.

The current CLI has no cumulative budget, durable counter, `--ledger` option,
or `budget` result metadata. The frozen spike evidence used a one-off
reserve-before-send ledger to control and audit that experiment. Its JSONL
files, captured budget fields, and provenance remain historical evidence only;
they are not a current runtime feature. `passed` / `total` counts judged input
executions, not successful agent tasks or SDK calls.

The Wrong Discovery and Content Misused corpora each contain nine opaque-ID,
reviewed inputs across disjoint train/validation/test families and
originating runs. They cover positive, negative, indeterminate/preflight, and
prompt-injection-resistant evidence. These committed corpora and offline
composition checks are not model-accuracy evidence.

Human progress is streamed to stderr at input and element boundaries before
the final stdout summary. Every element is labeled `Prompt` or
`Code/Deterministic`, with model-call behavior stated explicitly. Reviewed
failures do not stop later inputs/elements; the final exit status aggregates
all failures. Progress uses normal TTY color and is plain under `NO_COLOR`,
non-TTY streams, and JSON mode. The package pins pnpm's reporter to silent, so
`pnpm eval -- --json` remains one ANSI-free JSON document on stdout.

The evaluator flattens selected sample/input/element combinations into stable
jobs and executes them through a bounded global pool. `--concurrency <1..16>`
defaults to `4`; result rows remain in planned order regardless of completion
order. Each worker owns an independent lazy prompt executor/SDK transport and
reuses it only while healthy. Deterministic-only workers never initialize the
SDK. A poisoned prompt transport is closed and replaced before that worker's
next prompt job; final cleanup closes every worker independently and reports
all failures.

TTY stderr uses an in-place numeric dashboard with taxonomy-ordered rows:
`STATUS TYPE ELEMENT DONE PASS FAIL RUN WAIT ACTIVE`, plus overall
complete/pass/fail/running/waiting counts. Multiple active jobs show the first
stable input plus `+N`. Running status is cyan, Prompt magenta, Code blue, pass
green, fail red, and waiting dim. `NO_COLOR` preserves in-place updates without
color. JSON disables dashboard/cursor controls; non-TTY output is append-only.
Dashboard state is finalized before stable element/input/sample failure
details and the elapsed-time summary are appended.

SIGINT stops scheduling, aborts active prompt requests through the shared
cancellation signal, closes all runtimes, restores cursor state, and exits
nonzero.

After an interactive dashboard is finalized, stderr receives only grouped
failure details and stdout receives one compact evaluation-level line:
`Result  <pass> passed • <fail> failed • <total> evaluations • <seconds>s`
(plus cancelled when nonzero). Counts come from element jobs, so a
multi-element input contributes multiple evaluations. Successful inputs are
not repeated after the dashboard. Non-TTY human output intentionally retains
the detailed input/file summary; JSON fields and row ordering remain unchanged
apart from the additive evaluation-level counts.

`--element-override <path>` is repeatable for `run` and `eval`. Each path is a
complete standard Taxonome element YAML whose exact `id` replaces one authored
taxonomy element before validation and digest calculation. Duplicate, unknown,
or mismatched IDs fail before model initialization. The optional sibling
optimization manifest is provenance only and is never required at runtime.
`optimize --in-place --from-candidate <optimized.yaml>` publishes the exact
selected YAML and matching provenance manifest without rerunning model
selection. Candidate identity, taxonomy digest, contract hash, and semantic
content hash must all match before the transactional write.

## Authored taxonomy contract

A taxonomy may embed element definitions or reference manifest-relative
per-element YAML. Both forms normalize to the same immutable typed structure.
References must remain under the taxonomy root and cannot traverse symlinks.
YAML aliases/anchors, duplicate keys, repeated/cyclic references, unknown
handlers, duplicate element IDs, and unsupported JSON Schema features fail
explicitly.

```yaml
schema_version: scope/taxonomy/v1
id: ax-taxonomy
version: 1.0.0
surfaces:
  - id: surface-mcp
    label: MCP
elements:
  - path: elements/timeout.yaml
```

Element YAML owns metadata, declared surfaces, actual prompt instructions,
implementation selection/configuration, evidence requirements, and output
schema. Deterministic YAML refers to an origin-independent handler ID, never a
module path:

```yaml
schema_version: scope/taxonomy/v1
id: beh-timeout
label: Timeout
category_id: behavior-category-invocation
implementation:
  type: deterministic
  handler: scope/timeout-v1
  config:
    threshold_ms: 1000
preconditions:
  requires_complete_trajectory: true
output_schema:
  type: object
  required: [state]
  additionalProperties: false
  properties:
    state:
      enum: [completed, indeterminate, inapplicable, error]
```

The supported authored JSON Schema subset is deliberately non-executable:
`type`, `const`, `enum`, `properties`, `required`,
`additionalProperties`, `items`, `minItems`, `minimum`, and `oneOf`.
`$ref`, recursive schemas, and custom keywords are rejected. Schema depth and
node counts are bounded. The taxonomy digest is a canonical semantic SHA-256,
so formatting and key order do not change it.

### Tool input-validation evidence

Producers may attach strict machine-readable validation evidence to a tool call:

```json
{
  "extra": {
    "scope": {
      "input_validation": {
        "status": "invalid",
        "issues": [
          {
            "code": "invalid_type",
            "path": "$.limit",
            "message": "Expected a number."
          }
        ]
      }
    }
  }
}
```

`status` is exactly `valid`, `invalid`, or `unknown`. `invalid` requires at
least one strict issue with a stable `code` and optional `path`/diagnostic
`message`; `valid` and `unknown` carry no issues. Plain ATIF and archive
stitching preserve this evidence. The historical pinned
`scope/malformed-invocation-v1` handler uses only this field:
generic prose and `outcome:"error"` never prove malformed input for that handler. Explicit
invalid evidence survives partial trajectories; missing/unknown validation is
indeterminate when no positive exists; complete runs with no calls or only
explicitly valid calls are completed false.
Canonical Malformed Invocation is instead the native-evidence prompt described
above; the annotation is neither required nor an authoritative verdict.

## Handler registry and plugins

One registry resolves built-in, local-project, and installed-package handlers.
Built-ins reserve the `scope/` namespace. External plugins must use their own
namespace, such as `acme/retry-loop-v1`; unknown and duplicate IDs fail without
override.

Plugins are loaded only through repeatable `--plugin` flags or an injected
programmatic registry. A plugin exports the exact versioned contract
`scope/taxonome-plugin/v1` and registers deterministic handlers with a config
validator and implementation:

```typescript
import { defineTaxonomePlugin } from "taxonomy-engine/plugins";

export const taxonomePlugin = defineTaxonomePlugin({
  api_version: "scope/taxonome-plugin/v1",
  provider: {
    name: "acme-taxonomy-handlers",
    version: "1.0.0",
  },
  handlers: {
    "acme/retry-loop-v1": retryLoopHandler,
  },
});
```

Relative plugin paths and installed package names resolve from the invocation
working directory, including when Taxonome itself is globally installed.
Dependencies resolve from the plugin location through normal Node module
resolution. Taxonome does not scan directories or `node_modules`, install
packages, perform network lookup, or import a module named by YAML.

Plugin imports and top-level code run with the Taxonome process permissions.
This is **not a sandbox**. Frozen input/config/output validation protects data
contracts and mutation invariants, not the host from malicious plugin code.
Provider origin, version, entry point, and integrity metadata appear in result
provenance but do not change the origin-independent YAML handler ID.

The complete developer example is
[`examples/taxonome-custom-handler`](../../examples/taxonome-custom-handler/README.md).
It builds a local plugin and runs the same taxonomy against plain ATIF and a
Scope archive without publishing an npm package. Its deterministic producer
declares a Zod output schema, infers the `RetryOutput` type, types each
occurrence, and returns `indeterminate` when explicit recovered-retry evidence
lacks required source attribution. A focused test checks representative
producer outputs against both the TypeScript schema and the YAML runtime schema.
The example exposes that offline code test as `pnpm test:handler`; it executes
the TypeScript handler directly and makes no SDK calls.

The same example also contains a custom prompt element and a small disjoint
train/validation/test packet. From the example directory, a real
`taxonome` executable can run the prompt, evaluate fixed test ground truth,
perform one bounded Ax optimization, write complete optimized element YAML plus
a provenance-only manifest, and re-evaluate with `--element-override`. The
current neutral-control inputs
use opaque model-visible session/run/scenario/profile identities, distinct
families and originating runs, separate ground truth, and no element ID or
label in trajectory text. A regression serializes each input with the
production `taxonomyPromptEvidence()` projection and verifies that
input/family/origin
metadata is absent and every forwarded identity is outcome-neutral.
Current user-facing paths name the subject and role explicitly:
`datasets/repeated-request/trajectory-inputs.jsonl`,
`datasets/repeated-request/ground-truth.json`,
`inputs/repeated-request/example-run.atif.json`,
`optimized/acme-repeated-request.optimized.yaml`, and
`optimized/acme-repeated-request.optimization.manifest.json`. Historical
evidence/result files retain their original names and hashes.

The first 11-call YAML prompt demo under `evidence/yaml-prompt-demo/` is retained
as historical execution evidence but is **ID-confounded**: its model-visible
session IDs included descriptive positive/negative hints. Its results are not
treated as a clean prompt-quality control and are not relabeled. The separately
versioned neutral-ID control records new calls and artifacts without changing
the original packet, ground-truth semantics, or frozen 256-call experiment snapshot.

## ATIF and `extra.scope`

The engine receives `{ atif, atif_provenance?, taxonomy }`, never an opaque
archive. `atif` is a materialized canonical ATIF-v1.8 document; provenance is
separate and cannot perturb evidence hashes. Run-specific facts and evidence
live under `extra.scope`; static policies and handler configuration live in
YAML. Plain ATIF defaults to `complete` unless it explicitly declares
`partial` or `unknown`.

The [generated field reference](../../website/src/content/docs/reference/taxonome-atif-scope.mdx)
documents the three input schemas. After changing one of the validators or
its imported schemas, run `pnpm refresh:atif-scope` in `website/` with root
workspace dependencies installed. The engine's schema drift test compares
the published input schemas with the live validators, including defaults.

The extension version is `scope.atif-extension.v1`:

- trajectory-level state, task, run/scenario/profile identity, available
  sources, configured capabilities, and outcomes;
- step-level source origin and discovery events;
- call-level source, outcome, duration/timestamps, interruption, response, and
  archive origin.

Availability is not discovery, configuration is not invocation, and transcript
prose is not silently promoted to structured evidence. Source IDs, surfaces,
turns, calls, and cross-references are validated before evaluation. Missing or
contradictory evidence produces `indeterminate`, not a fabricated negative.

The historical spike's separate ATIF plus `minimal-context.json` input remains
immutable evidence. `convertLegacyInput` provides an explicit deterministic
conversion for compatibility tests; the normal CLI no longer accepts
`--context` and does not silently reinterpret old artifacts.

## Scope archive ingestion

Taxonome reads the existing Scope export layout:

```text
<request-id>/
  run.yaml
  iteration-1.atif.trajectory.json
  iteration-1.tool-calls.jsonl   # optional matching enrichment
  iteration-2.atif.trajectory.json
```

The gzip/tar scanner is streaming. It retains only `run.yaml`,
`iteration-*.atif.trajectory.json`, and
`iteration-*.tool-calls.jsonl` for each root. Workspace snapshots, nested
codebase archives, HAR, raw chat/chat-result data, and logs are counted and
discarded without buffering. Separate limits cover compressed input,
total streamed tar-entry bytes, retained evidence bytes, entry count, and path
depth. Absolute/traversal/backslash paths, links, devices, FIFOs, duplicate
paths, malformed `run.yaml`, and missing iteration ATIF fail explicitly.
Taxonome never regenerates ATIF from HAR and never fetches archived artifact
URLs.

Each retained iteration is strict-validated under its declared source version
and adjacent-upcast to v1.8 before stitching. Source diagnostics retain the
outer filename and exact archive entry. Generated archive steps retain mappings
to their original iteration and source JSONPath; generated Scope responses map
back to the causal `extra.scope.response`. Iteration maps are rebased before
the stitched document is validated, so assembly and semantic failures cannot
fall back to nonexistent `run.yaml` paths.

The scanner optionally emits monotonic progress snapshots with compressed
bytes before gunzip, known local-file total/percentage, tar entries, discovered
roots, total decompressed entry bytes, and retained evidence bytes. CLI TTYs
throttle those snapshots into one spinner line and restore cursor state on
success, error, or cancellation. Redirected and JSON executions reduce them to
bounded plain milestones. Cancellation aborts the active gzip/tar pipeline
rather than waiting for the full archive.

Every archive iteration becomes one deterministic global ATIF step sequence.
Step IDs are reassigned monotonically. Colliding call IDs receive an
iteration-qualified identity, and valid same-document observation references
are rewritten with them. A source iteration cannot borrow a tool call from a
different iteration; strict source validation rejects that cross-document link
before stitching.
Original iteration/step/call identities remain under
`extra.scope.origin`. Tool-call JSONL may enrich only exact matching ATIF calls;
exporter/transport calls omitted from ATIF are ignored rather than synthesized
as trajectory steps.

Archive completeness derives from both terminal run state and artifact
coverage. A `done` run with every declared iteration ATIF is `complete`; other
states are `partial`, and an explicitly partial/unknown constituent trajectory
cannot be upgraded by a terminal run. A terminal run must include `finishedAt`.
Requested skills/MCP/extensions/resources stay in `configured_capabilities`;
only ATIF-declared availability or successful recorded MCP/resource outcomes
enter `available_sources`. This preserves positive, completed-negative, and
unknown distinctions across iterations without treating configuration as use.

## Typed API and result contract

```typescript
import { readFile } from "node:fs/promises";
import {
  evaluate,
  loadTaxonomy,
  parseScopeAtif,
} from "taxonomy-engine";
import {
  createAgentBehaviorHandlerRegistry,
} from "ax-taxonomy";

const handlers = createAgentBehaviorHandlerRegistry();
const taxonomy = await loadTaxonomy("taxonomy.yaml", { handlers });
const atif = parseScopeAtif(JSON.parse(await readFile("run.atif.json", "utf8")));
const results = await evaluate({ atif, taxonomy }, ["beh-timeout"]);
```

Programmatic callers can load plugins into the same registry or directly
register reviewed handlers. Inputs are cloned and frozen before handler
execution; original ATIF order, fields, metrics, timing, and identities are not
mutated.

The result envelope version is `scope/taxonomy-evaluation/v1`. It contains:

- taxonomy schema/id/version/digest;
- element ID/label/category metadata;
- implementation type, origin-independent handler ID, and provider provenance;
- a result validated against the element's authored output schema;
- grounded occurrence references for source/turn/call drill-downs.

New completed absence includes an assessment-level explanation:
`{"state":"completed","observed":false,"reason":"The supplied trajectory does not establish this behavior."}`. Unknown evidence
is `{"state":"indeterminate","reason":"..."}`. Confidence is intentionally
absent. Invalid or ungrounded output is an explicit error. The engine never
initiates a second model call.
All fresh assessments require a nonblank `reason` of at most 2,000 characters.
Historical-read schemas deliberately accept missing completed reasons without
inventing an explanation; fresh output and resume validation remain strict.

## Prompt execution, inputs, optimization, and readout

The `taxonome/element-context/v2` request includes normalized ATIF, its identity
and declared surfaces, alongside the element's actual instructions and output
contract. The enclosing catalog ID, version, digest and sibling definitions are
provenance, not model inputs. This allows Scope to reuse one exact element
revision across taxonomy edits without changing its original result envelope.
Prompt reuse also requires a known model (not `auto`) and matching adapter,
provider and contract fingerprints. Third-party deterministic handlers retain
their public taxonomy-aware API and are never treated as taxonomy-independent.
See [artifact publication](post-processing.md#artifact-publication) for the
run-owned history, checkpoint and stale-worker fences.

The prompt element's YAML instructions and canonical assessment schema are
wrapped in a generic immutable trust boundary. The Ax signature is
`trajectory_context:string -> observation:json`: the input field deliberately
does not reuse any assessment property name, so Ax title rendering cannot
rewrite nested schema keys. Ax owns JSON parsing and the sole
initial-plus-one validation-correction loop. A forward-scoped assertion invokes
the full Taxonome role/path/type/constraint validator for the exact immutable
input and element. The Copilot adapter accepts scalar text and Ax text-only
content arrays, but still rejects media, functions, tools, streaming, and
native response schemas.

The current provider path does **not** implement native constrained decoding;
it advertises `structuredOutputs: false`. Enforcement is schema-derived prompt
guidance, Ax JSON parsing, and client-side Taxonome validation. A valid first
assessment uses one SDK completion; an invalid received assessment may use one
Ax correction completion; transport failures are never retried. There is no
engine outer repair, cross-element batching, repair-loop exploration, or
inference fallback. Deterministic elements make zero Ax/SDK calls.

Inputs and ground truth remain separate. Every input records split, family,
originating run, ATIF, and requested elements. Loading rejects family or
originating-run leakage across train, validation, and test sets. Reviewed
ground truth validates state, polarity, cardinality, source, turn, call, and
extension-point identity.
An `eval` PASS means the detector output matches the reviewed judgment; an
expected completed `false`, `indeterminate`, or `inapplicable` result can pass.
`passed` / `total` counts input executions, including repeated `--samples`, not
successful agent tasks or model-call count. When a prompt element reaches model
execution, each evaluation makes a fresh SDK call; authoritative preflights can
resolve an input without one. Supplying an artifact restores optimized prompt
components and demos, but never reuses cached answers from an earlier
evaluation.

Element `preconditions` preserve evidence-presence semantics before SDK
initialization:

- incomplete/unknown trajectories remain `indeterminate` when complete
  evidence is required for a negative conclusion;
- missing task evidence remains `indeterminate` when task relevance is
  required;
- a complete, task-bearing trajectory with a
  `requires_recorded_discovery: true` prompt element and zero recorded discovery
  events returns completed `observed:false`.

Here, task context is a presence heuristic: `extra.scope.task` or any nonempty
user-step message text. It is not a Scope Task ID and does not semantically
extract or classify the task.

The implementation is split into pure, discoverable modules under
`packages/taxonomy-engine/src/preconditions/`: schema/types, ordered
orchestration, and one file per authored flag. `engine.ts` consumes only the
ordered evaluator result and retains evaluation-envelope/provenance handling.

The canonical discovery classifiers disable `requires_recorded_discovery`; zero
annotations therefore never bypass their native-evidence classification. The
generic flag remains available for explicitly annotation-only authored elements.
Configured or available sources alone are not discoveries. If any discovery
event exists, even for another source, the prompt executor still assesses
relevance and use. Deterministic handlers are never bypassed by this prompt-only
preflight. Every preflight result is validated against the shared assessment,
evidence-role, and constraint contract before it is returned.

Optimization emits `<element-id>.optimized.yaml`, a complete standard element
whose only optimized runtime content is `implementation.prompt`, plus an
optional `<element-id>.optimization.manifest.json` using
`scope/taxonome-optimization-manifest/v1`. The manifest binds the taxonomy
digest, element contract, Train and Validation IDs/hashes, model, settings, and
aggregate metrics without storing complete ATIF, examples, demonstrations, or
a serialized runtime program. Ax GEPA runs with `bootstrap: false`; Train
inputs drive instruction proposals and Validation inputs drive scoring and
selection. Final unseen Test evaluation is a separate `eval --split test`.
`maxMetricCalls` is per element, not a cumulative SDK budget.
GEPA minibatches are capped to the eligible Train row count so small corpora do
not spend the entire bounded metric budget by padding a parent minibatch before
the first proposal can be evaluated.
Interactive optimization progress maps structured Ax events and measured
candidate evaluations into stable per-element rows. It reports aggregate
running/completed/waiting/failed/skipped counts and, only when Ax exposes them,
trial/candidate numbers, consumed metric calls, latest/best scores, Pareto
frontier size, and convergence or stop reason. It never fabricates percentages
or infers missing optimizer state. Non-TTY progress is append-only and
ANSI-free; `NO_COLOR` disables styling and `--json` suppresses the dashboard.

Plain ATIF and a single archive root preserve the existing final human/JSON
stdout contract while using the same run-centric stderr dashboard and
taxonomy-ordered per-element lifecycle as multi-run archives. Interactive TTY
stderr is colored and updated in place; non-TTY and `--json` executions emit
plain append-only `BATCH`/`RUN`/`ELEMENT` lifecycle lines without cursor
controls. A multi-root archive requires `--output-dir` before prompt execution.
Roots are scheduled in archive order through a bounded run worker pool. Each
worker owns one run at a time and evaluates selected elements sequentially in
taxonomy order. Element results retain that order. Authored element error
results and safe per-element failures are recorded while remaining elements
continue; cancellation stops the sequence. Each worker owns a lazy prompt
runtime, reuses it only while healthy, and replaces a poisoned transport before
its next prompt element or run. Deterministic-only batches initialize no SDK.

### File-list batch input

Taxonome deliberately does not discover files. Standard tools select literal
local paths, then `run --files-from` executes them through one global batch:

```bash
taxonome run --files-from trajectories.txt \
  --taxonomy packages/ax-taxonomy/taxonomy/taxonomy.yaml \
  --output-dir ./taxonome-results \
  --elements beh-discovered,beh-malformed-invocation,beh-timeout
```

```bash
profile='VSCode_with_GitHub_Copilot_Chat_Claude_Sonnet_46_anti-hallucination_skill_context7_MCP_no_extra_instructions'
find docs/ax-playbook/assets -type f \
  -path "*/$profile/*/trajectory.json" -print0 |
  taxonome run --files-from - --null \
    --taxonomy packages/ax-taxonomy/taxonomy/taxonomy.yaml \
    --output-dir ./taxonome-results \
    --concurrency 4 \
    --elements beh-discovered,beh-malformed-invocation,beh-timeout
```

Use exactly one positional input or one `--files-from` source. `-` means stdin;
stdin is never consumed implicitly. Newline mode accepts LF/CRLF and `--null`
accepts NUL records such as `find -print0`. Records are strict UTF-8 literal
paths: Taxonome does not trim, interpret quotes/comments, expand globs, walk
directories, or evaluate shell syntax. Relative paths resolve from the
invocation CWD even when the list is a disk file. Existing-file aliases
deduplicate by canonical path in first-seen order.

List mode always requires `--output-dir`, even for one selected file/root.
Every selected plain ATIF or expanded archive root enters one bounded global
run scheduler; elements remain sequential per run. A malformed/unreadable list
is a command error before runtime initialization. A missing, unreadable,
directory, or invalid listed input becomes an atomic per-input error record
while valid inputs continue, and the aggregate exit is nonzero.

List-mode metadata adds the canonical selected input plus actual archive root
when applicable. This source origin stays outside normalized ATIF/model
evidence and scopes output filenames, wrapper run IDs, resume, errors, and
readout matching. Actual request/run/session identities and normalized hashes
remain unchanged. Distinct equal-content files remain distinct; aliases of the
same file resume one record. Legacy positional naming/resume stays unchanged.
The loader records plain versus archive container kind explicitly before
constructing this origin. An archive root therefore remains an archive root
when its literal directory name is `input`; a plain input never gains an
`archive_root` from that sentinel name.

Interactive progress is run-centric: one stable archive-order row per root
shows run status, selected-element `DONE/RUN/WAIT` counts, and the active
Prompt/Code element. Compatible successes begin as `RESUMED`; parse-invalid
roots begin failed. The viewport always prioritizes active and failed rows,
fills remaining space with nearby archive-order rows, and reports hidden rows.
Success and error records retain the source version, applied upcasters, and
composed mappings under ATIF provenance metadata. Resume requires exact
provenance when the current source provides it. Readout keeps normalized
evidence paths authoritative while adding mapped original-source locations to
reference/type diagnostics.
Responsive rendering never writes beyond the terminal width. Non-TTY and JSON
executions emit plain append-only scan, run, and element lifecycle events;
machine stdout remains one control-free summary.

Each root publishes one atomic `<request-id>--<run-id>.json`. A success remains
the directly readout-compatible `{run, results, metadata}` envelope. Metadata
binds source root and retained-evidence SHA-256 to taxonomy digest, selected
elements, model, and every selected prompt element's effective contract hash
(including the restored artifact contract when present).
Parse/evaluation/cancellation
failures produce a versioned redacted error record. Existing compatible
successes resume automatically without changing mtimes; errors, corrupt/stale
records, evidence/configuration mismatches, and `--force` roots are evaluated
again. Replacement happens only after a complete temporary JSON record has
been serialized and parsed.

`readout <files-or-patterns...> --taxonomy taxonomy.yaml --inputs <pattern>`
accepts explicit result files, directories, quoted result globs, and current
JSON arrays. `--inputs` is repeatable and selects exact plain ATIF files or
local single/multi-run Scope archives. Resolution is sorted and deduplicated.
Directories include only recognized Taxonome success/error records. Readout
recomputes taxonomy and normalized-input fingerprints, matches every
evaluation, and revalidates assessment roles, paths, structural types, and
constraints before producing deterministic JSON and Markdown. Included
errors create an explicit failed-runs section and a nonzero exit while valid
successes still produce a partial report. The report covers behavior/source
frequencies, distinct runs versus occurrences, and separate negative,
unknown, inapplicable, execution-error, and missing coverage. It does not
scrape prose, infer tool-to-source mappings, re-infer omitted findings, make
another model call, or replace production readout.

Result-directory discovery is fail-closed for Taxonome-shaped data: malformed
JSON or recognizable stale run/error records identify their source file and
require explicit recomputation rather than disappearing from the report.
Unrelated valid JSON can be ignored. For a safely scanned multi-root archive,
invalid roots are retained as evidence diagnostics; valid siblings can still
produce a partial report only when the corresponding persisted parse-error
record is present.

## Interactive reports and optional AI analysis

`taxonome report` is standalone Taxonome tooling, not a Scope report worker.
`report prepare` now defaults to AI analysis after deterministic preparation.
Use `--no-analysis` for credential-free deterministic generation. The original
`readout`, synchronous `buildInteractiveReport` measurement builder, and Scope
call sites remain unchanged; building/previewing saved JSON never infers.

### Frozen-report AI analysis

The asynchronous `generateInteractiveReport` boundary defaults to
`analysis: true`; `analysis: false` disables both narrative sections and all
credential, SDK and evidence-tool access. The CLI uses the same `--model`,
`DEFAULT_MODEL` and low-effort configuration as standalone behavioral
assessments, never a coding attempt's model or a stored assessment's choice.
An isolated fresh SDK session reuses credential resolution, catalog validation,
empty configuration, denial hooks, cancellation and cleanup. Assessments remain
tool-free with their original single-call accounting. Analysis alone permits
the exact six-tool allowlist: the SDK `custom-tool` permission kind is approved
once per invocation only when `toolName` exactly matches a registered analysis
tool. Host read/write, shell, URL, MCP, memory, hook, extension and unknown
permission kinds remain denied, even with an allowlisted tool name. Assessment
sessions deny custom tools too. Analysis permits at most sixteen continuation
model attempts, two hundred thousand reported tokens and a two-minute inference deadline
within a three-minute overall generation deadline. There is no chargeable retry
or schema-correction loop.

Model-call, runtime-hook and budget failures take precedence over the empty
assistant response that an abort-induced SDK idle can produce. Runtime-hook
diagnostics expose only context/recoverability; model-call diagnostics retain
source/status, never raw provider payloads. An otherwise unexplained empty
completion reports missing versus empty/tool-only messages and lifecycle event
counts, not message text, arguments or evidence. Unfinished tool requests are
not final synthesis. Each submission is aborted at most once, and independent
cleanup failures remain attached to its primary failure; no failure triggers
another model submission.
An SDK-level evidence-tool execution failure stops generation immediately;
it is not a successful evidence response containing an explicit
`invalid`, `unavailable` or zero-match result.
Cancellation and the original overall deadline remain live through transport
cleanup and are checked again before returning enriched output. When an
operation already failed, cleanup gets a separate bounded ten-second attempt;
its errors remain attached to the original failure.

Citation rejection reports a structured reason code distinguishing an unknown,
unsuccessful or empty receipt, dataset/member/pointer/digest mismatches, and
subsequent source resolution or integrity failures. Match flags are cumulative
within that exact receipt; source checks are `null` until reached. Trusted
zero-based insight/recommendation/source/counterexample indices locate the
failure in the synthesis, without retaining its receipt IDs, locators, digests,
evidence or prose in diagnostics. Array/object `read_report` pages cite their
returned children, not an implicitly returned parent. References must copy each
returned item's original fields and that response's `receipt_id` exactly.
Validation never repairs references or retries inference.

The canonical input is the complete deterministic report, with
`analysis_facts` added **before** hashing. These retained surface totals,
Multi-Turn lift, duration/token distributions and context counts reuse the
same engine `reporting/` helpers as charts. Original measurements, ATIF,
assessments, missing slots and input artifacts are not replaced. Product
surfaces intentionally pool model/harness contexts including baseline;
coverage, eligibility, units, observed context counts and descriptive
context-mix limitations remain explicit. No matched-context or causal claim
is introduced. No target context distribution is assumed. Context counts
partition each balance cell by its original attempts' profile-to-analysis-surface
ownership. Equal unversioned inventories can share a balance column without
moving their attempts onto the baseline or another exact analysis surface;
versioned product surfaces still pool their original contexts.

Preparation preserves this snapshot as `input/report.json` and publishes
a new enriched `report.json`. There is no public analysis sidecar.
`interactiveReportSchema`, normalized ATIF validators and owned Scope extension
validators export machine-readable JSON Schemas with their referenced
definitions. The initial prompt contains those schemas, a bounded section/
population/availability index, SHA-256, trusted interpretation rules and the separate
synthesis schema, **not** the potentially 128-MiB report. Opaque extension and
source/provenance payloads remain recorded JSON, not inferred schema fields.
Member input identities bind normalized ATIF; retained upcast/source mappings
distinguish normalized/generated locations from original evidence.
The index retains exact member/input-state/assessment-state counts and pointers
for paginated discovery, not a first-N sample or every member's assessment slots.
All original members remain addressable through the tools. Before opening the
transport, composition rejects an initial system/user/tool-definition envelope
over 128 KiB UTF-8, including the complete authoritative schemas. This is a byte
preflight, not a model-specific token estimate.

The six read-only tools are `read_report`, `search_report`, `query_report`,
`read_trajectory`, `search_trajectories` and `query_trajectories`. They accept
only closed typed arguments and resolve sources from the frozen cohort, never
model-authored filesystem paths or URLs. Reads use RFC 6901 JSON Pointers.
Searches are literal and letter casing must match; optional report surface/context/verdict
filters select member-associated fields. Search excerpts retain original
string digests and pointers. Queries use pinned `@jsonpath-tools/jsonpath`,
verified against all 687 checks at RFC compliance-suite revision `05f6cac`,
without host scripts or custom extensions, with `$` bound to the exact report or
separately to each selected normalized ATIF document. JSONPath is selection,
not analytics: `count()` is a filter function; match counts are JSON nodes,
not attempts or prevalence.

Each access runs in a terminable memory-bounded worker, with at most two active
workers per process. Other admitted calls wait under the existing cancellation
and deadline bounds; no worker pool or extra inference retry is introduced.
Member selection uses exact-ID indexes rather than repeated full-cohort lookups.
Defaults share forty-eight calls, 768 KiB returned UTF-8 bytes and two minutes of evidence
wall time; each response is at most 32 KiB and each worker has a four-second
deadline and bounded traversal/output work. Expression length is 2,048
characters. Complete selection precedes output pagination, preserving original
values/identities/paths. Cursors bind to one exact request and snapshot.
Oversized values require a narrower pointer/query/page; they are never silently
truncated. JSONPath syntax is checked even when every selected trajectory is
unavailable. Search hits reuse the same normalized-to-original source mapping
as query results. Unavailable, invalid, out-of-scope and budget results are distinct
from a valid zero-match scan. Available traces without formal assessments stay
illustrative. No access creates an assessment. Recoverable request-local limits
can be followed by a narrower request; exhausted shared budgets and internal
tool failures abort generation immediately.

Population disclosures always retain exact counts and scan completeness.
Complete selected/available/unavailable identity arrays remain when their
encoded block fits the smaller of 4 KiB and one quarter of the response limit.
Otherwise the arrays are omitted explicitly, not truncated, and expose exact
paginated member-discovery pointers; explicit selections still intersect those
population queries with their requested member IDs. Their omission does not
reduce the scanned selection, change evidence pagination or imply unavailable
members were inspected.

The retrieval ledger records actual requests, status, exact expression,
source/result hashes, returned locators/digests, covered member populations,
scan completeness and explicit page offsets/continuation. Synthesis is restricted to insights and
recommendations; citations must match successful retrieval receipts and resolve
within the exact snapshot. Insight/fact/surface identities and recommendation
links are validated. Every referenced fact must be contained in a successful
cited retrieval of its complete software fact contract (including value,
aggregation and eligibility), either directly or in a returned ancestor object.
An isolated fact field or raw measurement/source pointer does not substitute
for retrieving that fact. Recorded attempt,
metric-sample/summary and comparison records resolve through their original
profile ownership; nested baseline records keep the baseline's own owner.
Measured values are rendered from retained software facts, not model-authored
numeric prose. Numeric checks examine narrative fields, including percentage-point
wording, without interpreting opaque source IDs or pointers as prose.
Structural citation validity does not prove semantic entailment; the static prompt family has curated quality inputs and
a separate semantic rubric.

Both sections compose atomically. Missing credentials, invalid output or
citations, exhausted budgets, cancellation, timeout and cleanup failures fail
explicitly; staged publication preserves previous valid output. Provenance
retains input/source hashes, schemas, prompt/output-schema/configuration
versions and hashes, requested model, observed resolved model identities,
available usage (otherwise unknown/null), exact grouping/scenario/baseline/
member scope and completion horizons, timestamps and retrievals. Saved analysis is rejected when
its input/configuration or trusted composition is stale; rebuilding never
repairs it with inference. Prompt composition is now
`taxonome/report-analysis-prompt/v2`; previously enriched v1-prompt artifacts
are stale and need an explicit generation step, or a deterministic `--no-analysis`
report. The report and analysis data schema identifiers remain unchanged.
An original deterministic `input/report.json` needs no regeneration or
commentary validation. Historical source JSON downloads remain byte-identical.

`validateExistingReportAnalysis()` is asynchronous: callers must await it.
Build, preview and offline HTML export await validation **before** rendering
enriched content and retain the original validated bytes for the attachment.
Validation re-executes successful requests and follows their recorded pagination
against the frozen snapshot in bounded evidence workers; it performs no
inference. It checks recorded request/result hashes, selection/page continuity,
returned source locations and coverage, not just whether a locator names a real
node. This is deterministic artifact consistency, not a cryptographic signature
or proof of who created the artifact. Recoverable non-success responses retain
bounded non-evidence envelopes and never authorize citations.

The shared compiled renderer reads `analysis` from report data and inserts
**Analysis & insights** and **Product-surface improvements** immediately after
Overview. It uses text-only DOM construction and internal source/insight
navigation, never compiles generated Markdown/HTML/JS/Vega. It visibly states
that chart filters do not recompute the full-snapshot narrative. Historical
and opted-out deterministic reports omit both sections. Scope only mounts the
same Taxonome report; no Scope generation control/API/worker is added.

The neutral engine's `buildInteractiveReport` retains complete records and
reuses `buildReadoutV2` for digest/input/assessment/evidence validation and
behavior/source aggregation. `apps/taxonome/src/report.ts` owns local input
preparation, the bounded legacy ZIP adapter, staged publication and Framework
processes. Trusted templates in `apps/taxonome/report/` own executable
Observable cells, DOM construction, Vega grammar and styling.

```mermaid
flowchart LR
    Inputs[Selected inputs and stored results] --> Prepare[Explicit data refresh]
    Prepare --> JSON[Complete authoritative JSON]
    JSON --> Attachment[Observable FileAttachment]
    Template[Trusted Markdown and Vega templates] --> Framework[Framework build or watch preview]
    Attachment --> Framework
    Framework --> Site[Portable static site]
```

### Complete JSON contract

The version is `taxonome/interactive-report/v1`; the exported TypeScript
contract is `InteractiveReport`. JSON is the sole source of all displayed
measurements, including filterable records, not an aggregate-only readout or
a list of links to evaluation files.

| Field | Contract |
|---|---|
| `title`, `baseline_profile_id`, `headline_metric` | Display title, exact reference profile and selected metric kind/key/label. `--headline-criterion` selects an imported criterion explicitly; it is not hardcoded into templates. |
| `taxonomy` | Pinned ID, version, semantic digest and all element IDs/labels/categories/directions. |
| `profiles`, `scenarios` | Explicit identities and available metadata; a legacy ZIP requires the caller's scenario ID. |
| `members` | Every selected physical trajectory/root, original run/scenario/profile association, locator/origin, normalized identity/hash, ingestion provenance/diagnostics and full normalized local ATIF evidence. Invalid inputs stay `not-evaluable`. |
| `members[].coverage` | One slot per pinned element: `observed`, `negative`, `indeterminate`, `inapplicable`, `failed`, `missing` or `not-evaluable`, with a retained evaluation ID only when one exists. |
| `evaluations` | Every supplied validated evaluation, once, in full: original result/error, implementation/attempt provenance and input identity. Each has a stable local ID, envelope/member associations and engine-resolved evidence nodes with occurrence, role and original normalized reference path. |
| `envelopes` | Original run metadata and exact evaluation ID lists. Multiple physical roots can belong to the same run without duplicating assessments. |
| `failures`, `failure_records` | Full persisted root failures plus explicit member associations. A root failure does not fabricate failed assessments for elements that never ran. Members reference these through `failure_ids`. |
| `imported_results` | Separately typed `legacy-criteria-gates` or `scope-attempts` records. A modern coding attempt is retained once, not once per iteration. Sparse/unknown/skipped verdicts and supplied structured verdict histories are retained, never converted into taxonomy findings. |
| `run_metrics` | Unit-bearing definitions, one available/partial/missing/invalid sample per distinct selected run and metric, exact source paths/member IDs, and complete deterministic box/KDE summaries with contributing sample IDs. Original tokens/duration objects and audited token components remain in `imported_results.runs[].source_metrics`. |
| `aggregates` | Shared readout behavior/source aggregates over retained member records. Here `distinct_runs` and source evidence `run_id` use member IDs (trajectory grain), not independent physical-run evaluations. Its missing count includes unavailable members; consult member coverage to distinguish `missing` from `not-evaluable`. |
| `comparisons` | Per-scenario/profile/metric counts, direction, population and numerator/denominator/population record references, exact baseline values, `delta_pp` and verdict. Optional `measurement_limitation` and `not_comparable_reason` explain suppressed deltas. Taxonomy references are evaluation/member IDs; imported references are original run/attempt IDs. |
| `comparison_contexts` | Optional exact recorded model/harness/instruction context per profile. Exact-profile comparisons retain their guards; pooled product-surface comparisons deliberately cross contexts and retain observed context counts. |
| `analysis_facts`, `analysis` | Optional deterministic pooled surface facts, then validated AI synthesis, restricted Markdown and exact generation/retrieval provenance. Neither replaces measured records. |
| `summaries` | Per-scenario/profile/kind verdicts and contributing comparison IDs, with comparable/incomparable dimension counts; no weighted quality score. |
| `provenance`, `methodology` | Source ZIP hash/inventory and imported structured metadata when relevant; explicit units, denominator and interpretation rules. |

Preparation checks every supplied evaluation against an exact selected input
and revalidates its pinned taxonomy and typed evidence. Orphan, ambiguous and
duplicate member/element assessments fail explicitly. All members remain
present even with no supplied evaluation. A single assessment is never copied
onto multiple trajectories. Full local normalized evidence and pre-resolved
nodes allow inspection without Scope downloads or a second JSONPath parser.

The interactive builder validates assessments together in the member-grain
aggregate. It keeps the original envelope's run, request and input-origin
binding for each assessment; a synthetic member ID is not a substitute for
that binding. Scope aggregate coverage retains each selected terminal state
(`completed`, `missing`, `runtime-failure`, `not-evaluable`) independently
of trajectory availability. Malformed retained evidence on an *unassessed*
member is diagnosed on that member. It does not erase the other members or
turn a transport, cancellation, ownership or byte-limit failure into success.

Dataset exclusions happen before preparation, not through a default UI filter.
Retain only selected members, matching evaluations, imported attempts, profile
versions and source payloads in the generated report. Reuse unchanged matching
evaluations; do not rerun inference merely to narrow a selection. Record the
exclusion rule and original artifact hashes in selection provenance, keeping
the untouched full-source artifacts outside the report. Excluded trajectories
must not remain in downloaded JSON, local evidence or aggregates.

For imported criteria/gates, pass rate is `pass / (pass + fail)`. Absent,
skipped and other verdicts are not failures and do not enter that denominator.
Scope retains interrupted turns in the raw history but marks their gate and
its final criteria `unavailable`; they have no returned judgment. New partial
turns carry `judgmentUnavailable`. For older records, only the loop's explicit
terminal coding/snapshot/judge errors identify an interruption. Legacy
gate-only verdicts and single-turn pass-through are not reclassified just
because criterion details are absent.
For taxonomy behavior, prevalence is `observed / (observed + negative)`.
Comparisons require the same scenario, metric kind/key and direction, with
nonempty fully assessed cohorts on both sides. Otherwise they are **Not
comparable**, never zero or favorable lift.

`delta_pp = 100 * (profile_rate - baseline_rate)`. Pass rate is explicitly
higher-is-better. Taxonomy direction defaults to **undirected** (difference
only); `--directions` accepts an explicit element-ID JSON map to `higher`,
`lower` or `undirected`. Fewer adverse observations can be lift only with
`lower`. Mixed dimensions remain Mixed rather than being averaged; any missing
dimension prevents a blanket favorable summary. These are unpaired,
descriptive comparisons, not causal or significance claims.

Programmatic complete-source adapters use `buildInteractiveReport` rather
than a parallel evaluator or aggregator. `importedResultKind: "scope-attempts"`
labels contemporary attempt records. Preserve exact historical profile
versions, request/attempt/iteration associations, original envelope metadata
and input hashes; associate generic ATIF files through a retained exact-source
manifest when their own run/profile metadata is absent. Unavailable artifacts
remain explicit `not-evaluable` members, without fabricated assessments.
Do not treat iteration trajectories as independent coding attempts.

`metricLimitations` is an explicit element-ID-to-reason map for known
instrumentation gaps. Original assessment payloads, counts and coverage are
unchanged, but that measurement is Not comparable with a null delta. For
example, historical annotation-only `observed=false` discovery-dependent outcomes on generic
ATIF without recorded discoveries are **no recorded discovery evidence**,
not proof that tools were undiscovered or skipped/wrong-discovery behavior
was zero. The renderer shows the limitation beside affected comparisons and
behavior tables. The current native-evidence prompts do not inherit that
annotation-only limitation; using them requires a fresh exact-digest evaluation
set, never rebinding historical envelopes to a new taxonomy.

When refreshing an existing report after a classifier or evidence-role change,
retain its original evaluations, failure logs and prepared JSON. Evaluate all
selected available inputs against one canonical digest in a separate directory;
resume only exact-compatible successful roots and preserve any failed attempt
before an explicit retry. Revalidate every envelope's input identity, element
selection and typed citations before deterministic report preparation. Keep
unavailable input slots explicit and apply scenario exclusions before every
aggregate or evidence/download projection.

Remove an old annotation-only limitation only for a fresh native-evidence set
using that element's new contract. Native Malformed Invocation does not require
Scope validation annotations, but absent definitions/results and ambiguous
diagnostics still produce uncertainty. Historical annotation-only Malformed
Invocation results retain their original limitation. Timeout's timing evidence
requirements are unchanged. For per-iteration HAR exports, state visibly that taxonomy
assessments (including skipped-use absence) cover one captured session, not
unrecorded later iterations or independent coding attempts. Keep imported outcomes,
audited attempt-token components, metric samples/statistics and profile contexts
unchanged when refreshing only taxonomy assessments.

Retain captured `agent.tool_definitions` in packaged trajectory evidence when
reviewing schema-grounded Malformed Invocation findings, including findings
with only a call citation. A successful tool result does not itself establish
conformance to its recorded argument contract. Distinguish machine-schema
constraints from constraints described in recorded tool documentation so
reviewers can audit the classifier's interpretation without fetching source
files or assuming undocumented validation.

### Primary comparison and surface groups

The report's **Aggregate versions** checkbox is on by default and appears
when existing capability metadata contains supported pinned component versions.
ON creates a derived, report-wide aggregated view, not just visual shells.
Only recognized component revision fields are ignored for the cohort key;
identities, project scope, parameters and all other configuration remain exact.
Supported boundaries are structured `ref: "slug@rN"` objects, canonical
`owner/repo/skill@<40-hex-commit>` skill refs, canonical
`publisher.extension@<semver>` extension pins, and component objects with an
explicit stable ID/slug plus a pinned version/revision field. Resolved revision
IDs are removed only alongside a known revision boundary. Unknown fields remain
significant, and unpinned bindings do not become equivalent to pinned ones.
Opaque prose, bare MCP slugs and moving labels such as `latest` are not parsed.
No report JSON, source metadata, inference, CLI or ingestion contract
changes when toggling; switching it off restores the original exact-version view.

The checkbox applies to the **whole report**, through one shared profile
presentation identity: comparison overviews and bars, every duration/token/
elapsed chart and statistics/run table, behavior and source views, profile
coverage, the manifest, and profile/evidence selectors. Group labels are stable
across sections and filters. Evidence selections retain original member IDs;
profile selections map to their containing aggregate.
Global outcome and coverage totals are unchanged.

Population/coverage also includes an **execution-context balance** heatmap.
Columns use the same product-surface classifier and version boundaries; the
baseline pin is provenance, not another product dimension. Rows preserve exact
recorded non-product context, including model, harness/version, effort and
instructions when supplied. Each matrix is scoped to one scenario and the
current profile selection. Its cells count distinct original attempts, including
failed attempts and attempts without ATIF or taxonomy assessments, never
trajectory slots or successful completions only. Observed row/column combinations
with no attempt show **0 recorded attempts; availability/feasibility not
established**. The semantic, keyboard-accessible count table itself supplies the
heatmap shading; counts and original membership do not depend on color.

The shared context resolver preserves `comparison_contexts` precedence over
profile snapshot context. These values are explicitly profile-scoped, not
independently observed settings for each attempt. Native ATIF `agent`
name/version/model/effort fields are retained separately; differing native agent
identities within a product can create separate rows. Multiple native identities
within one attempt form one explicit mixed context, not multiple counted
attempts. Missing native slots do not erase available observations from sibling
slots of the **same** attempt; no observation is borrowed from another attempt.
An entirely unrecorded context stays unknown, not equivalent to a known context.
Unknown rows group missing observations, not demonstrated execution equality.

Context details and cell membership retain original profile/attempt/member IDs,
imported outcomes and exact profile/native JSONPaths. Per-step native model and
effort strings remain inspectable execution observations, with explicit counts
of source-string differences; they are not guessed to be configured primary or
subagent settings. Different strings are not normalized into semantic aliases.
Absent separate model revisions or instruction/effort/version fields remain
unrecorded. Version aggregation affects product columns only, not model/harness
versions or exact context rows. Within-row count matching is the balance
diagnostic. No target context mix is supplied, so the report makes no
representativeness claim, target, score, feasibility claim or sampling
recommendation. Everything is derived from the unchanged packaged JSON.

Each group has one overview row/mini-plot, full-size distribution series,
statistics row, behavior/source summary and profile-selector option.
Distributions pool eligible original attempt samples, never profile medians:
R-7 quartiles, observed Tukey whiskers, all tails and KDE eligibility are
recomputed by the shared metric helper. Duplicate metric/scenario/attempt
identities count once; conflicting values or cross-group ownership fail
explicitly. Partial token subtotals stay excluded from complete-token statistics;
missing/partial/invalid populations remain visible. Cached tokens are not added
again. Taxonomy prevalence uses trajectory slots; imported pass rates use
distinct attempts; attributed source occurrences use original member/occurrence
identities. Percentages and prior deltas are never averaged.

The group containing the explicit baseline pin becomes the pooled reference,
including otherwise identical historical component revisions. Its note retains
the original pin and exact membership; the high-level header names the reference,
counts distinct attempts, and lists the alternative product surfaces using the
same categorical colors as the charts, independently of chart filters.
Pooled views share the same recorded friendly profile names across the header,
comparison rows, selectors, completion legends, distribution axes, paired-output
plots and context-balance columns. Names come from the original profile
`metadata.name` (falling back to the existing label), never from AI or a new
grouping rule. Anonymous P/G display prefixes and raw capability inventories are
not prepended to chart names; exact versions and configuration remain inspectable
in detail views. Turning aggregation off restores exact-version chart labels.
Profile-version counts and opaque identities stay out of this summary.
The same comparison-scope card also shows each experiment task's recorded scenario description
(`task`, falling back to its label), not an opaque scenario ID. Long descriptions
expand from a short preview; this context describes the full packaged experiment,
not just the currently selected chart rows.
A Sources disclosure lists all original reference identities
and their attempt counts, and explains that the original pin selects a group,
not an exclusive revision. Exact-version mode restores the original reference
identity. The pooled reference is not a new experimental pin. Effects
are recomputed against the pooled reference for complete same-scenario
measurement cohorts. Product-surface aggregation deliberately pools different
models, harnesses and instructions: execution context is an inspectable
configuration mix, not a grouping key or a prohibition on descriptive deltas.
Each original eligible record contributes once; contexts are not reweighted
to an equal mix. Missing assessments, instrumentation limitations and absent
references still prevent deltas. Execution-context balance and original
snapshots retain the breakdown; differences are neither matched-context nor
causal effects. Exact-profile views retain the source comparison contract.
Expand a group for the original version identities, measurements and an
**Inspect original profile** action. Run/evidence tables retain original IDs.

The first section is **Overview**, not a grid of profile cards. Its opening table
is headed **Comparison at a glance**, covering several measurements rather than
using the selected outcome's name as the whole table's heading. The configured
primary outcome drives the outcome-rate column; its friendly label and exact
kind/key remain in the comparison details and outcome-rate help. Changing that
measurement does not rename the summary. Each variant keeps its own outcome
rate, behavioral-assessment coverage, signed Multi-Turn lift in percentage points,
turn-to-first-pass distribution, coding seconds and reported tokens with their own recorded n.
Missing measurements stay explicit. Baseline identity never depends on a
group name or sort order.

Charts include visible text hints immediately above their diagrams, after any
descriptions, coverage tables and controls, not color-only signals.
Completion curves explicitly prefer higher and further left: more completions at
the same budget, or the same completed share in fewer turns. Completion turns are
lower-is-better conditional on observed completion. Duration and token hints
qualify lower resource use by comparable task outcomes, not failed-attempt
efficiency or quality claims. Paired plots explain the lower-left direction;
step plots also warn that ATIF granularity differs by harness. Outcome deltas and
behavior prevalence follow the recorded metric direction, with mixed or
undirected preferences labeled explicitly. Status, attribution and context-mix
counts have no inherent higher/lower-is-better ranking.

Overview keeps that table, the completion curve and three compact violin plots
together, without duplicating them in Detailed metrics. Violin order is completion
turns, the table's selected coding/elapsed duration, then total tokens. A three-column
grid stacks below a 900px report-container width; compact Vega views resize with
their host and retain horizontal scrolling for larger profile cohorts. Short
`P1`/`P2` configuration keys map to full names in the completion legend and remain
stable across profile filtering. Curve and violin colors share the same categorical
configuration palette, never Lift/Drag semantics. Exact statistics, definitions,
curve coverage and source records remain in native disclosures. Missing/partial
measurement warnings remain visible.

Section order is Overview, Detailed metrics, Coverage, Behaviors, Source attribution,
Findings & evidence, then Methodology. Stable `#comparison` and `#metrics` anchors
now identify Overview and Detailed metrics; `#completion-by-turn` is retained.
Detailed metrics keeps output-token scatter/bagplots, additional recorded metrics
and methodology. Coverage immediately precedes Behaviors.

Every data-column header except the first identity/configuration column has
rich top-layer help for its definition, denominator, units and exclusions.
Main and expanded per-variant tables use the same descriptions. Header help
supports hover/focus/tap, Escape dismissal, viewport placement and
single-open-tooltip behavior. Data cells have no rich or native tooltips and
no added help tab stops, including the lift score. Exact mini-plot statistics
remain in SVG accessible descriptions; expandable coverage details remain.
Rates, behavioral-assessment coverage and history counts show only the row's profile;
the baseline's values appear in its own row. The lift calculation and its
reference remain pinned to the baseline when its row is filtered
out. Retained report text is never parsed as executable HTML.

**Behavior assessments** counts original trajectory × behavior coverage slots,
not distinct task-outcome verdicts. Its numerator includes `observed`, `negative`,
`indeterminate` and `inapplicable` results; `failed`, `missing` and `not-evaluable`
remain in the denominator only. The Behavior filter restricts the expected
elements. Version aggregation pools the original slots rather than averaging
coverage fractions. Nonpooled multi-variant overview rows retain separate-variant
labels. Coverage is not behavior prevalence, task success or gate-history coverage.

Turn/duration/token cells also render compact horizontal distributions in overview
and expanded variant rows (pooled group plots when aggregation is ON). Native SVG projects the
existing R-7 quartiles, median and observed 1.5-IQR whiskers without recomputing
statistics. Every retained tail gets a dot; equal-valued tails stack vertically
at the same measured x coordinate. One or two observations use actual dots
and a range rather than an IQR box; constant cohorts use one position with
their real n. Unavailable cohorts have no plot. Partial attempts stay excluded
from complete-token distributions and are labeled explicitly.

Metric measurements use one browser-safe, three-significant-digit formatter
across medians, axes, annotations and statistics (`685 s`, `927K`, `1.07M`).
Exact finite values and units remain in accessible descriptions/tooltips and
the complete JSON; geometry and calculations never use rounded labels.
Complete inline cohorts omit the visible `n=x/y` suffix. Incomplete/empty cohorts
retain it as a keyboard-openable explanation of usable measurements versus
attempts/runs, including missing/partial/invalid exclusions—not a pass rate.
Explicit statistics tables and full plot descriptions always retain exact n/population.
Partial exclusions are explained by that coverage control, without a duplicate
warning line underneath each mini-plot.

Overview also derives **turns to first gate pass** from the configured primary
outcome (or report headline) when it identifies an imported overall gate.
Each distinct selected attempt contributes its earliest `passed: true`
iteration in that gate's `source_verdicts`, never an ATIF step/message/tool-call
count or the maximum of individual criteria's first-pass indices. Histories
must contain unique, contiguous positive iterations `1..N` and boolean verdicts.
Missing, malformed, incomplete and inconsistent histories remain explicit.
No gate is chosen implicitly for unsupported headline kinds or missing history.

Nonpassing attempts are **not reached through the last recorded iteration**:
their completion turn is unobserved, not zero or their last observed turn.
They remain in the population and per-attempt provenance table, separately from
missing/invalid histories, but not in the completion violin, median or mean.
These statistics are conditional on observed completion, not all-attempt
efficiency or a success-rate estimate. Version aggregation pools the original
attempt samples before recomputing statistics. The same violin/IQR/whisker/tail
renderer applies; iteration axes have integer ticks, and KDE is explicitly
descriptive smoothing of discrete observations. Profile/scenario filters apply
to samples and every denominator. Original profile/attempt IDs, exact source
paths, first-pass citation and the readable full gate history remain inspectable.
This metric is derived only in report presentation: downloaded JSON retains
the unchanged original histories, not a new persisted metric or schema.

The Scenario filter defaults to **All scenarios** in the standalone, Portal
and offline renderers. For a multi-scenario report this view counts the full
selected population, shows comparisons labelled by scenario, and makes all
matching evidence inspectable. In **Population by scenario**, names are plain
text. Choose **Show only this scenario** in a row's last column to set the
report-wide Scenario dropdown without changing the Profile or other filters.
Choose **All scenarios** in the dropdown to return to the cross-scenario view.
A single scenario shows its detailed distributions, context balance and
completion horizon; these are not pooled across different tasks. A report with
just one scenario retains those details even when the filter says All scenarios.

**Completion by turn** reuses those first-overall-gate-pass samples, but includes
known noncompleters in a fixed denominator per product configuration. At integer
budget `k`, the numerator is distinct attempts whose first overall gate pass
was at or before `k`. This is an absorbing first-pass event, not sustained
passing at every later iteration. It differs from both the completers-only
violin and the final completion rate; no RMST or survival estimator is added.
Scenario/profile filters and version aggregation operate on original attempts,
never average profile percentages. Missing/invalid histories and contradictory
recorded budgets remain unknown, with exact known/selected coverage per curve.
Partial-coverage shares are explicitly known-history shares, not all-submission
estimates.

The shared X domain ends at the smallest supported budget across selected known
histories. When every known attempt has a uniquely linked original request
snapshot with a positive integer `maxIterations`, the common configured budget
is used. Otherwise the plotted ceiling starts from the largest actual observed
history, capped by any known smaller configured limits. A no-pass history that
is not demonstrably terminal limits **all** curves to its observed horizon.
The report never silently removes that attempt to extend a curve.

A nested original Scope attempt can establish terminal noncompletion only when
its exact attempt identity links unambiguously to the request, its status is
`done`, outcome is `failed`, `finishedAt` is valid, its recorded gate turns match
the complete imported history, and its configured budget is available. Such a
finished failed attempt remains in the denominator after its final executed
turn as a noncompletion of that **recorded submission**, not a hypothetical
failure on unexecuted turns. No extra turns or completion time are fabricated.
Unconfirmed/open histories do not receive that treatment. Explicit conflicting
request IDs never match; unique nested membership supports snapshots omitting
the redundant request ID.

**Integrated Completion Lift**, labeled **Multi-Turn lift** in the report
table, is a deterministic presentation projection of
these same original-attempt curves. For the configured primary imported overall
gate, it computes `L_B = (100 / B) * sum(k=1..B, F_profile(k) - F_baseline(k))`,
where `F(k)` is the fixed-denominator first-pass share by integer budget `k`.
Specifically, `F_g(k) = (1 / N_g) * sum(i=1..N_g, 1[T_g,i <= k])` for
group `g` (profile or baseline) and original-attempt count `N_g`.
`T_g,i` is the turn when attempt `i` first completes the task, or infinity
if no completion is recorded. Completion means passing the report's main success
check (the configured primary overall gate).
The indicator is one if the attempt passed by `k` and zero otherwise;
known noncompleters remain in the denominator, whereas unknown histories
prevent a scored comparison. Header and disclosure help share this
typeset definition and its symbol/indicator explanation, with inline MathML
for symbols in prose rather than raw underscore notation.
The result is a signed percentage-point difference of normalized discrete
completion AUCs, not relative percentage lift, RMST, significance or a causal
effect. Equal checkpoint weights reward early completion at more budgets.
Equivalently each attempt completed at `t <= B` scores `(B - t + 1) / B`;
attempts not completed by `B` score zero. The final-turn `+1` distinguishes
completion at `B` from failure. At `B=1`, the metric is exactly ordinary
single-turn absolute success-rate lift. Faster partial success can outrank
slower universal success: final success has no lexicographic priority.

`integratedCompletionLift()` consumes `completionByTurn()` output and the
existing primary-gate comparisons' context-compatibility decision. It requires
complete profile and baseline histories and nonempty cohorts; missing/invalid
histories, absent reference, unavailable gate or incompatible context yield
`Not comparable`, with a visible reason and known/total counts. A known
terminal failure earns zero, not a fabricated final-turn completion. Open
no-pass histories restrict `B` using the existing curve support rules.
The common horizon is determined over the entire selected scenario, including
the baseline, before a profile filter hides rows/curves. Thus filtering a
profile cannot improve its score by dropping the reference or choosing a new
horizon. Version aggregation recomputes from raw attempts, never averages of
profile AUCs; changing scenario/aggregation may change `B`. Alternative
comparison measurements do not silently select a different completion gate.

The opening per-profile comparison table includes the horizon-labeled scalar,
and a rich tooltip and native accessible disclosure explain the formula, weighting, units,
gate, horizon and limitations. Native MathML typesets the fraction, summation
limits and subscripts without remote dependencies; the tooltip uses a top-layer
popover so table overflow cannot clip it, supports hover/focus/tap and Escape,
and preserves a textual accessible equation. The trusted Observable browser host and
standalone report share this implementation. No persisted artifact/schema,
AI prompt or inference changes are introduced. The website's
[integrated completion lift guide](../../website/src/content/docs/guides/taxonome.mdx#integrated-completion-lift)
documents the derivation and examples.

**Output tokens vs turns** pairs each original attempt's first overall gate-pass
iteration with cumulative audited `completion_tokens` from iterations one
through that same endpoint. Later recorded iterations, prompt tokens and cached
input are not included. Nonpassing attempts use their actual observed endpoint
and matching output prefix, with distinct terminal-failure or no-pass-observed
markers; they are never assigned a successful completion time.

Pairing requires explicit `<attempt-id>/iteration/<positive-integer>` manifest
identities, original profile/scenario ownership, uniquely retained components,
matching input hashes/session IDs, valid nonnegative output counters and
disjoint chronological captured sessions under the existing audited token
policy. Other trajectory naming/order is not interpreted. A complete prefix
may be usable despite missing later sessions; an incomplete prefix remains
partial, never a zero or complete subtotal. Missing/invalid gate histories,
unsupported token accounting and undifferentiated legacy totals remain
explicitly unavailable. Per-group pairing/selected counts, all exclusions,
exact points, component paths, hashes and source evidence remain inspectable.
No source JSON, evaluation, API or persisted metric/schema is modified.

The diagram is scatter-only, on shared linear scales with integer turn
coordinates. Points share configuration colors with the completion curves;
outcome markers distinguish completed and nonpassing endpoints. Every observed
pair is retained without smoothing, jitter, binning, sampling or imputation,
including small/constant/singleton groups and all tails. The exact-point table
also distinguishes attempts with identical coordinates. Completion curves and
the existing one-dimensional violin distributions are unchanged.

**Output tokens vs steps** is a separate default-scatter view with **one point per
original attempt**, not one sample per ATIF step. It reuses the same audited
output-token prefix and endpoint as the turns diagram: first overall gate pass
for completers, actual observed endpoint for nonpassers. X sums the number of
canonical `ATIF.steps` records in exactly those coding sessions; Y retains the
same cumulative `completion_tokens`. All user, system and agent records count
once. Nested tool calls/results do not count as additional steps, and taxonomy
assessments or judge/evaluation trajectories are not traversed. Record
granularity is representation/harness-dependent, not a standardized action cost.

Step pairing additionally requires full retained ATIF evidence with matching
session/input identity and original attempt/profile/scenario ownership, unique
positive integer step IDs and supported record sources. Shared session
ownership is checked against the entire retained manifest, even after filtering;
an ambiguous shared/repeated snapshot is excluded, not independently counted.
Continued, nested and copied-context sessions require explicit accounting and
are not expanded or counted here. Missing/partial canonical evidence, or invalid
output-prefix coverage, remains visibly excluded; known output usage alone
cannot establish a step/output pair. Complete prefixes do not require later
sessions. Exact member-level counts, user/system/agent subtotals, input hashes,
session IDs and `$.members[...].evidence.steps` references remain inspectable.
Grouping pools original paired attempts, never step records or pre-averaged
counts. Integer step coordinates, all tails, configuration colors and outcome
markers are retained without smoothing, jitter, binning or imputation.

Its optional **Show bagplot / small-sample median and spokes** toggle starts
**off** and resets off after filters/version aggregation. It replaces the former
KDE overlay; the turns plot remains scatter-only. Summaries use **completed
paired attempts only**, never failed/nonpassing endpoints or unpaired completions.
All raw points remain above the overlay with unchanged outcome markers.

The construction follows [Rousseeuw, Ruts and Tukey (1999), sections 3 and
5](https://wis.kuleuven.be/statdatascience/robust/papers/1999/rousseeuwrutstukey-bagplot-amstat-1999-color.pdf).
For n >= 15, closed Tukey halfspace-depth regions are intersected over both
critical orientations perpendicular to every distinct observation pair. This
is depth geometry, not convex-hull peeling, covariance ellipses or KDE. The
median is the deepest region's area centroid (midpoint/point when degenerate).
The bag interpolates radially about that median between nested depth regions
whose observation counts bracket floor(n/2); the interpolated vertex rays'
convex boundary is retained. An empty inner region limits to the depth median.
Actual closed-bag membership, interpolation weight, both region counts and
contributing identities are reported: ties/discrete samples need not put exactly
50% inside the resulting bag, and tied observations are never handpicked/split.

The undisplayed fence is 3x the bag about the depth median. The loop is the
convex hull of bag plus all nonoutliers; boundary points count as inside. The
bag has a restrained fill, the outer loop is unfilled, diamonds identify depth
medians, and rings identify geometric fence outliers. These labels are neither
benchmark outcomes nor significance/confidence statements.

Following the original paper's explicit small-sample recommendation, **n < 15**
gets the depth median and spokes to its completed observations, with **no bag,
fence or outlier classification**. Constant/collinear cohorts use a univariate
median with no fabricated bivariate polygon or fence. Empty cohorts have no
summary. All methods and exact n are visible in the legend and accessible
geometry/membership details. At most 100 completed observations per group are
supported; larger groups explicitly retain scatter with an unsupported-summary
notice, never sampling. Computation conditions coordinates by independent axis
ranges and uses 1e-10 normalized numerical tolerance; it is deterministic and
affine-equivariant to floating-point tolerance. Geometry is computed in the
original linear measurement space, not screen pixels. OFF/ON/OFF preserves
axes, pairs, original counts, provenance and frozen JSON/evaluations.

Curves use discrete step lines, integer budget ticks and a zero-to-100% Y axis.
Colors and matching legend swatches use eight dedicated `--report-series-*`
tokens: blue, amber, magenta, teal, vermilion, cyan, olive and slate, with
separate light/dark values. Widely separated leading hues distinguish the common
three-surface comparison; browser checks cover both perceptual separation and
background contrast rather than merely checking for different RGB values.
These categorical colors are shared by completion,
violin and paired-output plots, independently of semantic Lift/Drag colors.
Full-report product identities keep hues stable under
filters and reference changes. Displayed configurations use distinct solid
colors first, including exact revisions. Dash patterns are introduced only
after all eight palette colors are in use, to distinguish reused hues.
Text labels, dash patterns, keyboard-accessible points, exact count/membership
tables and terminal/budget/history source details remain usable without color.
The curve is a presentation-only derivation; source JSON and assessments remain
unchanged. Selections requiring more than 10,000 integer budgets fail explicitly
rather than silently sampling or truncating them.

Each metric uses one full-range linear scale across the profiles selected by
the current scenario/profile filters, including every tail. Expanded variants
use that same scale, not row autoscaling. No duration types or units are mixed.
Full-size quantitative charts fit both selected sample-extent boundaries with
2% padding, clamp the lower bound to nonnegative values, and disable Vega's
nice-domain expansion. Constant positive values use relative padding; zero
uses a finite zero-to-one window. The explicit central option uses the same
padding around observed whiskers and reports off-window tails. Count/rate bar
charts retain their zero baselines.
Median/n text remains visible; each SVG exposes units, all summary values and
whisker/scale semantics as accessible text. Full-size charts and evidence
remain available. This is a presentation-only projection of frozen JSON.
The opening table has only one lift column: Multi-Turn lift. Green up/red down
arrows encode its positive Lift/negative Drag; verdict text and signed pp remain.
Neutral/reference/unavailable states have no movement arrow. Ordinary
final-outcome differences remain in secondary comparison details, not a second
opening-table column.

With aggregation OFF, surface combinations expand into individual profile variants.
Those automatic visual shells never pool rates, populations or medians.
Their overview directs readers to per-variant values, not a newly scored
or averaged group effect. Charts, exact comparisons,
measurement availability and the alternative-measurement picker live in
secondary details. Alternatives require a numeric non-baseline comparison
in the current scenario/profile cohort. An unavailable primary remains
visible as Not comparable; unassessed taxonomy is never offered as a
blank or favorable comparison.

`--presentation <path>` on build/preview accepts optional versioned display
configuration, packaged separately as `source/presentation.json`. It cannot
replace measurements in authoritative `report.json`:

```json
{
  "schema_version": "taxonome/report-presentation/v1",
  "primary_outcome": {
    "kind": "imported-criterion",
    "metric_key": "Upgraded to SPFx v1.22.0",
    "label": "Upgrade success"
  }
}
```

The primary kind/key must exist in the report. Display configuration no
longer accepts `profile_surfaces`; unsupported fields fail explicitly.
There is no classification or manual-assignment editor.

Grouping is automatic from the **recorded product configuration** in
`profiles[].metadata`. It supports flat version snapshots, actual Scope
`ProfileWithVersion` responses with a nested `version`, legacy profiles,
and explicit `configured_capabilities` inventory. Surface keys include
`tools`, `resources`, `skills`/`skillRevisions`,
`mcpServers`/`mcp_servers` and `extensions`. Model configuration,
harness/runtime settings, instructions and bookkeeping IDs/display names
are not surface keys; expanded variants retain their recorded context.
The baseline remains a separate reference even when its configuration
matches another variant.

Complete resource bindings, revisions and parameters are significant.
Nested resource parameters named `model` or `instructions` are not
recursively erased: they configure the resource, not root profile settings.
Object-key order is canonicalized; recorded array order is preserved.
Only structurally complete Scope version snapshots may interpret omitted
optional capability lists as empty. Missing inventory or a partial version
snapshot without capability fields stays unclassified and separate, rather
than becoming an empty product surface. A supplied partial capability inventory
is labeled as recorded inventory, not claimed to be a complete profile.
Generic preparation retains ATIF `configured_capabilities`; conflicting
inventories under one profile identity fail before output replacement and
require distinct exact version identities.

Legacy extension strings remain opaque recorded values. In the SPFx ZIP,
some CLI strings embed variant/instruction descriptions. Without original
separate settings those substrings cannot be reliably separated: do not
regex-merge them or infer typed products from names. Historical versions
with changed resource bindings/parameters likewise remain different
configurations, even when their human product names match. Expand a variant
to inspect complete recorded configuration and excluded context. Only the
explicit version-aggregation toggle enables the aggregation described above.

A source adapter may provide a plain-text `metadata.report_reference`
explanation on the selected baseline. It appears beside the headline so a
report-default historical revision is not confused with an experimental pin.
Current and total trajectory/attempt counts are shown separately.

### Readable evidence

The evidence view is a searchable finding index and one selected readable
assessment. Global scenario/profile/behavior controls, trajectory selection
and verdict filtering preserve original record identities; individual
`#evaluation-N` links select the owning finding. Arrow keys navigate the index.
The finding leads with its behavioral verdict and genuinely recorded
assessment-level `reason`, labeled **Evaluator explanation**. Legacy absence
is explicitly **Explanation not recorded**; citations are not presented as
an explanation. Evaluator execution status is secondary provenance, not task
success or confidence.

Ordered occurrence evidence is grouped by its recorded roles. Returned content
and later misuse are presented alongside one another, without generated trace
summaries. Newly prepared reports retain pinned behavior descriptions and
evidence-role descriptions; older documents remain readable without them.
Source excerpts are explicitly bounded at 1,600 characters, with full content
available on demand. Every array item, original JSON/text field and full native
step remains accessible; collapsed content is not sampled out of the report.
Calls expose tool names and arguments; known source links allow ordinary HTTP(S)
without embedded credentials. Returned text, including decoded JSON strings,
is escaped data, never executable HTML. Citation/context controls show exact
JSONPath roles and open the owning trajectory step.
Negative, indeterminate, inapplicable and failed states stay explicit. Imported
criteria/gates remain separately labeled tables. Input hashes, taxonomy pins
and evaluator-attempt provenance remain inspectable as fields.
No display-generated rationale or inference is used; schema/citation validity is not semantic truth.
The authoritative download still contains every complete original record.

### Shared Scope presentation theme

Report HTML and Vega charts use the canonical Portal design tokens from
`apps/portal/src/styles/scope-theme.css`: Ink surfaces/text, Action
interactions, semantic verdict colors, shared radius and default sans/mono
font stacks. This replaces the earlier report-specific warm/crimson theme.
Portal imports the same source; reports do not import the Portal runtime.

Prepare/build bundle that stylesheet into `source/theme.css` so packaged
sources and static HTML do not depend on Portal paths or remote fonts.
Watch preview resolves the source import relative to its real template
path, including when the template is symlinked. Light/dark and existing
theme overrides are preserved. See [palette roles](../design/palette.md)
before changing these shared values.

### Run metric distributions

The duration violin uses only `results.durations.codingSeconds` and is
labeled **Coding duration (seconds)**, not elapsed wall-clock time. Evaluation
seconds are not added. The token violin uses `results.tokens`, labeled as the
reported total, not dollar cost or billable-token accounting. Raw duration
objects remain inspectable: unqualified `coding`/`evaluation` aliases do not
establish units and are not assumed to be seconds.

Modern attempt adapters may retain exact `source_metrics.durationMs`. This
adds a distinct **Attempt elapsed duration (seconds)** metric, converting
`attempt.durationMs / 1000` and preserving raw milliseconds and source path.
It is not renamed coding duration, and no coding/evaluation split is
inferred. The comparison table uses the elapsed median only when that
scenario has no measured coding-stage seconds. Multiple iterations of one
attempt contribute one elapsed sample.

An adapter with established inclusive-prompt counter semantics can call
`aggregateAttemptTokenUsage(members, "session-local/prompt-includes-cached")`.
The helper reconciles final prompt/completion counters against agent calls,
requires distinct session identities and non-overlapping call timestamp
ranges, and rejects copied, continued or nested sessions. It sums prompt
plus completion once per captured session; cached input is a subset of
prompt, never an additional term. Retain the returned audit as
`source_metrics.token_usage`, including member/input identities, counters,
time ranges and completeness reason. Complete attempts contribute one token
sample and median denominator each. A missing session produces an explicit
`partial` sample with a known subtotal but no complete attempt value;
partial attempts do not enter medians. Ambiguous/cumulative or invalid
exports stay invalid, not guessed totals. Native attempt counters that
cover only one iteration are not a complete-total fallback. Without an
audited source policy, absent run totals remain missing.

For Scope-native attempts, token counters covering only some turns are retained
in `source_metrics.partial_turn_tokens` with the observed subtotal and recorded
versus expected turn counts. A historical multi-turn aggregate without
per-turn coverage likewise cannot establish a complete sample. These subtotals
are inspectable but never enter complete attempt medians.

The embedded report package uses the same compiled, trusted template, renderer
and styles under normal imports and the workspace `source` condition; build `taxonome-report`
before importing it. Navigating to a saved assessment selects its scenario
and clears conflicting filters, preserving compatible filters and the baseline.
CLI complete JSON file downloads, including single-part responses, stage
verified bytes in a private sibling file before replacing the destination.
The pinned offline HTML attachment likewise uses a private atomic file write.

The SPFx export contains 50 token measurements and 20 explicitly
unit-bearing coding durations. Its other 30 coding-duration slots are
missing, not zero. Each sample retains original run/profile/scenario and
member IDs, source path/value and available/missing/invalid state. Zero is
valid. Non-finite, negative, unsafe-range values and non-integer token counts
are invalid, retained explicitly and excluded from statistics; non-finite
source numbers use a `non_finite_number` tag rather than silently becoming
JSON null. Distinct trajectories sharing a run do not multiply its samples.

Summaries use all valid samples: R-7 linearly interpolated quartiles, median,
range and observed whiskers within 1.5 IQR. Tail sample IDs remain explicit,
and **no outliers are excluded** from dots, density or statistics. For
example, the baseline's 668-second/4,175,020-token observations and CLI's
752-second observation remain visible.

The deterministic Gaussian KDE uses robust Silverman bandwidth and 64
points over the observed range. Native Vega renders a symmetric filled
violin, individual run dots, IQR box/whiskers and median label; width is
normalized per profile, not sample count. Every profile reports n and its
missing/invalid counts. Fewer than three or constant samples get points and
box statistics without an invented density; n<10 is explicitly sparse.
Unsupported numerical precision fails preparation rather than emitting
non-finite density values. Entirely unmeasured metric selections show an
explicit empty state and missing-count table, not a fictional numeric axis.

Plots use full-width rows and wrapped, complete profile names. Median
annotations sit above the plot rather than over its run dots. Only cohorts
with valid measurements occupy violin columns; a prominent notice counts
unavailable profiles and missing/invalid runs. Every missing cohort remains
in the statistics table and complete JSON.

**Full range** is the default and plots every valid sample and tail. The
optional **Central range** control zooms the axis to the padded, rounded
extent of the measured cohorts' observed 1.5 IQR whiskers. Its status counts
samples outside that window and explains how to restore the full view.
Zoom never refits density, excludes records, or changes summary statistics.
New scenario/profile selections start at the full range. Narrow screens
can keyboard-scroll the chart without abbreviating distinguishing names.

Profile/scenario filters apply to both plots. Every dot and keyboard-usable
run-table action selects its exact packaged trajectory/evidence. Full-value
statistics and every raw/missing metric have accessible table equivalents.
The other behavior filter does not redefine the run-level metric population.

### Prepare once, iterate presentation

Run from the repository root; choose local ignored or session output:

```bash
pnpm --silent taxonome report prepare \
  --taxonomy packages/ax-taxonomy/taxonomy/taxonomy.yaml \
  --legacy-zip docs/ax-playbook/assets/SPFx_upgrade_to_v1220_April-2026.zip \
  --scenario-id spfx-upgrade-v1.22.0 \
  --baseline-profile 690dce549e549cecbbe58b2e \
  --headline-criterion 'Upgraded to SPFx v1.22.0' \
  --output /tmp/taxonome-spfx-data

pnpm --silent taxonome report build \
  --data /tmp/taxonome-spfx-data/report.json \
  --output /tmp/taxonome-spfx-site --base /spfx/

pnpm --silent taxonome report preview \
  --data /tmp/taxonome-spfx-data/report.json \
  --output /tmp/taxonome-spfx-preview --port 3047
```

Alternatively use repeatable `--inputs` selections with repeatable `--results`
files/directories/globs. Results are optional: omitted evaluations remain
explicitly missing. `prepare` is the only data-refresh command; `build` and
`preview` consume the saved JSON without evaluating or regenerating it.
Preview binds `127.0.0.1`; its trusted templates are symlinked for
watch/reload, while the dataset is copied once. Edit those templates for fast
iterations at the same URL. Restart preview only to select refreshed data.
A long-lived preview must be run through the host's supported persistent
process mechanism, not an attached command that is killed on session exit.

Prepared output contains `report.json` and `source/` (Observable Markdown,
UI module, CSS, copied data and locally bundled Vega). Static output contains
`index.html`, hashed `_file/`, `_import/`, `_observablehq/` assets and retained
`source/`; deploy that directory beneath the chosen `--base`. A normal
Markdown viewer does not execute Observable cells. Framework builds the
trusted cells directly and explicitly imports the Vega runtime, not
Vega-Lite, Observable Plot, or an inert Markdown Vega fence.

The opening comparison keeps baseline/profile values, lift/drag and assessed
denominators ahead of extended methodology. The compact inventory and filters
remain visible; reference provenance, exact metric identity and the full pooling
policy expand under **Reference, comparison method, charts & alternatives**.
When component versions are pooled, the visible population line explicitly
states that the baseline is pooled too; the original pin is still preserved.
Non-comparability warnings and member/attempt coverage remain beside the results,
not hidden in that disclosure.

### Compiled Observable browser host

`packages/taxonome-report` embeds the **same repository-owned `report/index.md`**
in application views. Its build invokes Framework's Markdown parser and cell
transpiler, bundles the shared renderer/projection and pinned Vega locally, and
rejects unreviewed template imports, attachments or cell modes. Framework is a
build dependency, not an application runtime. Downloaded Markdown and report
strings are never compiled or executed.

The workspace's `source` export lets Vitest resolve mocked host imports before
generated output exists on a clean checkout. Actual browser mounting still
requires the explicit template build; the source condition does not compile
templates at runtime.

The template compiler resolves shared projection imports through its own
workspace dependencies. Portal's isolated container build therefore needs the
trusted CLI source wrappers, but not an installed Taxonome CLI workspace.

Browser-safe metric summaries use the
`taxonomy-engine/interactive-report-metrics` subpath. Its `source` condition
resolves TypeScript for clean-checkout tests and source CLI commands; production
builds resolve the compiled module without importing the Node-only engine entry.
Source browser bundles and Vitest's DOM resolver also select `source`, so neither
report preparation nor mocked Portal tests depend on an earlier package build.

`mountTaxonomeReport(element, options)` accepts an already validated complete
report, optional presentation data, theme and initial finding, plus cancellation
and finding-navigation callbacks. A mount owns its Observable Runtime, observed
cells, ShadowRoot, styles, charts and object URLs. Its `FileAttachment` adapter
only returns the injected `report.json` and `presentation.json`: it does not
fetch artifact-selected paths. This is not a host for arbitrary artifact HTML.

The returned controller exposes `dispose()`, `setTheme(theme)` and
`navigateToFinding(id)`. Application hosts update theme/navigation through that
controller rather than remounting and clearing filters. Disposal invalidates
pending cells and releases charts/listeners; cancelling an unfinished mount
rejects instead of committing late output. Embedded views do not modify the
document viewport, global report IDs, styles or hash listeners.
Report layout uses its own inline-size container, so filters and the finding
index/reader stack at the available host width rather than the browser viewport.
Portal navigation and panels therefore cannot squeeze a desktop two-column
reader into an unusable narrow embedded surface.

Build and exercise the real-browser isolation/lifecycle contract with:

```bash
pnpm --filter taxonome-report build
TAXONOME_REPORT_BROWSER=1 pnpm exec vitest run packages/taxonome-report/src/index.browser.test.ts
```

The opt-in test uses installed Chrome/Playwright, blocks external requests and
checks simultaneous light/dark instances, inert report text, retained filters,
chart repainting, narrow layouts, independent disposal and cancellation/remount.
Authenticated artifact loading, size/SHA/schema validation and project/execution
selection belong to the application boundary, not the Observable cells.

Vega is bundled from the installed pinned package, default external font
stylesheets are disabled, and real-browser acceptance blocks external
requests while exercising a non-root `/spfx/` build. Framework may resolve
optional library metadata at **build/preview startup**; the child-only
registry adapter honors an explicit HTTPS `npm_config_registry`, including
mirrors that expose dist-tags through package metadata. It sends package
names, never report contents. Unused Framework optional-library imports are
not report features or offline dependencies. No single-file export is
promised. Report text enters text nodes or the JSON attachment, never
executable Markdown, HTML, expressions or chart URLs.

ZIP preparation ignores `__MACOSX`/AppleDouble sidecars, rejects unsafe or
duplicate selected JSON paths, normalizes every trajectory through the
existing ATIF ingestion API and requires exact run associations. It never
extracts into the repository. The current SPFx archive has **50 trajectories,
10 profiles and zero persisted taxonomy evaluations**: **300 missing
member/element slots** for the six-element pin. Structured criteria/gates
are imported; legacy scorecard, behavior prose and recommendations are not
measurements. The explicit baseline is GitHub Copilot Chat / Claude Sonnet
4.6 / no extensions, ID `690dce549e549cecbbe58b2e`. Its stored upgrade
criterion is 1/5; skill is 2/5 (+20 pp), skill + context7 is 0/5 (-20 pp), CLI
for Microsoft 365 is 5/5 (+80 pp). These are **legacy criterion** results,
not Taxonome assessments. Producing genuine missing assessments requires a
separately approved evaluation, never a hidden report-refresh call.

The in-memory implementation rejects ZIP/prepared-file reads and serialized
complete reports over 128 MiB, ZIP retained JSON over 128 MiB, and selections over 10,000
members/result envelopes or ZIP entries; it does not sample or truncate.
Plain ATIF and Scope archives also retain their existing loader boundaries.
Complete-report size is checked after serialization; preparation is not a
streaming or constant-memory guarantee.
Split inputs explicitly at these boundaries. Streaming/large-scale storage,
AI narrative, Scope publication/integration and hosting remain separate
workstreams. Preparation/build writes are staged, replace only marked
Taxonome-owned directories and preserve a previous valid output on failure.
Prepare/build stdout is machine JSON; logs/errors stay on stderr and actual
input/output/build failures exit nonzero. Explicit missing coverage is a
successful deterministic report, not a partial-success AI fallback.

Focused checks:

```bash
pnpm exec vitest run packages/taxonomy-engine/src/interactive-report.test.ts \
  apps/taxonome/src/report.test.ts
TAXONOME_REPORT_SITE=/tmp/taxonome-spfx-site \
  pnpm exec vitest run apps/taxonome/src/report.browser.test.ts
```

The opt-in browser check uses installed Google Chrome, verifies the real SPFx
site's filtering/selection, responsive table layout and packaged assets, and
separately exercises observed/negative evidence with reviewed conformance
fixtures. It does not insert fixture assessments into SPFx.

## Compatibility boundary

The YAML/archive/plugin revision preserves the complete historical v1 evidence
directory and its 256-call ledger byte-for-byte. Historical output remains
accurately labeled for its original contracts and source commits. New inputs,
results, and optimization artifacts are versioned separately. Compatibility is
explicit conversion or rejection; there is no silent reinterpretation.

The current private package boundary is intentionally explicit:

- `taxonomy-engine` owns loading, normalization, execution, input/ground-truth
  assertions, prompt/SDK plumbing, optimization/artifact compatibility,
  deterministic readout, archive conversion, strict versioned ATIF validators,
  adjacent upcasters/source maps, and generic neutral tests.
- `ax-taxonomy` owns only the shipped `ax-taxonomy` YAML, catalog fixtures,
  the reviewed `scope/discovered-v1`, `scope/malformed-invocation-v1`, and
  `scope/timeout-v1` handlers, focused definition/handler tests, and minimal
  asset/handler registration exports.
- `taxonome` depends on both and explicitly registers `ax-taxonomy` before
  loading trusted third-party plugins.

The earlier experimental package name `taxonomy-evaluation` was renamed to
`taxonomy-engine`. Current callers import generic APIs from `taxonomy-engine`,
and catalog APIs such as `createAgentBehaviorHandlerRegistry()` or
`loadAgentBehaviorTaxonomy()` from `ax-taxonomy`. The old
`createBuiltInHandlerRegistry()` convenience and unused hard-coded legacy
catalog facades were retired rather than preserved through a dependency cycle
or hidden fallback. Frozen evidence still records the source paths and API
surface that were true at its historical commits.

Both packages have package-local Vitest configuration:

```bash
cd packages/taxonomy-engine && pnpm test
cd packages/ax-taxonomy && pnpm test
```

The engine command runs only generic neutral-fixture tests; the catalog command
runs only focused Ax taxonomy definitions, deterministic handlers, prompt
corpus contracts, and package-script tests. Neither command requires model
credentials or scans the rest of the monorepo.

## Recorded spike findings (2026-10-21)

**Recommendation: retain the simplified structured occurrence model for the
next review, and prefer the revised baseline prompt over the learned-demo
artifact for this packet.** This is not a production-model decision or phase
exit. A run-level Boolean cannot preserve the tested behavior/source frequency
and per-call drilldowns; adding confidence or repeated category metadata did
not solve a concrete consumer need.

All raw evidence is in
[`packages/taxonomy-engine/evidence/`](../../packages/taxonomy-engine/evidence/).
`manifest.json` records hashes, settings, per-phase usage, and the full
cumulative ledger. Model evals are distinct from the offline tests.

After the experiment was frozen, the implementation received a
behavior-preserving readability pass under the repository's code-readability
guidance. It renamed local variables, separated logical phases, documented
public and non-obvious contracts, and simplified control flow without changing
prompt text, schemas, fixtures, gold facts, recorded outputs, or the 256-call
ledger. Local commit `23c27e3b18a506cf639e54aa668387fea9993536`
contains that source-only revision, based on evidence source commit
`7d217d727ac0adaa4cc4121767316fab62d09f3c` and readability guidance commit
`05bd8b7e`. The manifest preserves both source fingerprint sets and records zero
additional model calls; no model evidence was regenerated.

A later local comment-coverage pass at
`c27c5a1b3067db44f4f70927b0ef85e42a9f0516` strengthened the repository rule
and audited every Taxonome runtime, CLI, test, and standalone-adapter
TypeScript file. Each non-trivial function and logical phase now includes a
short explanation of what it does, while trivial/self-evident code remains
unnarrated. The manifest records hashes for all 26 audited files, zero model
calls, and unchanged prompt/contracts/fixtures/gold/outputs/ledger.

Local commit `2cd0234d06d35595ed489aab6f5dddb9d601cd37` adds semantic
JSDoc/TSDoc for function parameters, options, types, and fields/properties
across the same spike surface. The comments cover meaning, constraints, units,
optionality, and defaults without adding runtime schema descriptions. It also
adds the root `CLAUDE.md` loader (`@AGENTS.md`) and keeps its only rule loader
specific: all project instructions belong in `AGENTS.md`. The manifest records
all 27 guidance/loader/TypeScript hashes, zero model calls, and unchanged frozen
evidence.

The local stack-integration merge
`8dda331288926cb87e7d3323653a085bc69fd20a` has parents
`f78af8d4a602339de41ade6d689fc8779e0dfab8` (published spike) and
`6ae17ce30247bb893ab85af170c4c5e290228dd5` (prepared PR 1517 parent).
It preserves both histories without rebasing. The generic Code Readability
section and exact `CLAUDE.md` loader are inherited from the lower guidance
layer; the only parent-relative `AGENTS.md` change is the Taxonome
documentation-table row. The two merge conflicts were additive static-prompt
inventory/coverage updates: 19 Experiment-stack quality targets plus the
standalone Taxonome SDK target. No Experiment/API/Portal/Judge/scheduler/readout
implementation file appears in the Taxonome parent-relative diff. The manifest
records the integration/current-source hashes separately; frozen model evidence
was not rerun or rewritten.

Local commit `94305d5ac8eb3b9387770d4964b9653fa632f019`
adds the polished demo-facing CLI without adding a dependency. It reuses the
Scope CLI's Node `util.styleText` and Commander help-styling pattern, adds
concise command descriptions, and restricts semantic color to interactive
stderr/help/progress. `NO_COLOR`, `FORCE_COLOR`, CI, dumb terminals, TTY versus
pipe behavior, accessible PASS/FAIL/error text, and ANSI-free JSON stdout are
covered offline. The documented/demo command is now
`pnpm --silent taxonome ...`, which suppresses pnpm's banner while preserving
Taxonome diagnostics. The manifest records this source-only revision and zero
additional model calls separately from the frozen experiment.

| Experiment | Case result | Actual SDK requests | Interpretation |
|---|---:|---:|---|
| Original neutral-ID baseline, 18 cases twice | 33/36 | 36 | Two relevance/inapplicability confusions and one false certainty with unknown completeness |
| Original complete-artifact replay | 35/36 | 36 | Unknown-completeness mistake remained; preserved, not relabeled |
| Revised baseline, same regression packet twice | 36/36 | 30 | Six known metadata preflights; eight additional deterministic Timeout assertions also passed |
| Revised complete-artifact regression replay | 36/36 | 30 | Same assertions and preflight rules, no accuracy gain |
| Fresh final packet baseline, 6 cases twice | 12/12 | 10 | Two preflights plus two additional deterministic Timeout assertions |
| Fresh final packet complete-artifact replay | 12/12 | 10 | Candidate was fixed before either final comparison; no subsequent tuning |
| Actual opaque-ID renaming replay | 3/3 | 3 | Same gold source/turn facts after run/session ID changes |

The first packet became development/regression evidence once its validation
failures informed the wrapper/precondition revision. The separate final
packet was frozen at `dd19789a92f18254842ff1cafe3c912b563ce9ac`, is disjoint by
family/origin, and was never supplied to the optimizer. Six-row/two-repeat
synthetic results are functional evidence, not a statistical production
accuracy estimate. One negative format case reconstructs a reviewed repository
HAR fixture; these results do not establish broad real-run generalization.

The correction was **not an optimizer-only accuracy claim**: authoritative
completeness/exclusion belongs in the shared runtime. Eligible complete-run
prompts still decide task relevance/discovery/non-use. An irrelevant reference
is a completed negative, not an excluded assessment. No semantic gold facts
were weakened. Earlier contract artifacts remain archived; the current loader
deliberately rejects their old contract hash.

### What the real Ax experiment established

The pinned convenience API actually runs BootstrapFewShot followed by GEPA.
Both experiments used `maxMetricCalls: 48`, with one cumulative 500-call guard
covering student, bootstrap-teacher, reflection/proposal, and replay requests.
The first optimization used **50** real requests; the revised one used **49**
(44 student, 5 teacher), while its metric trace contains 47 entries.
This demonstrates why a metric budget is not an all-in call budget.

The revised selected artifact contains unchanged task-description/instruction
components, **three learned traces from two distinct training inputs**, and
five labeled training examples. All components, repeated traces, statistics,
and supervised examples are preserved exactly, then restored with
`applyOptimization` through the normal CLI. Repetition in Ax's cumulative
trace collection is not silently deduplicated. No validation/final examples
became demonstrations. With learned demos present, the pinned Ax replay renders
those three traces; the five supervised seeds remain serialized provenance,
not five additional replay demonstrations.
Ax's serialized `totalRounds: 30` is library metadata,
not evidence of 30 paid proposals; actual requests and metric traces are the
authoritative experiment record.

On the fresh final packet, mean input tokens/request rose from **691.8** to
**1790.8** with demonstrations, with no observed accuracy improvement. SDK
round-trip median was 1615ms baseline versus 1096ms replay in these sequential
samples. This was not a controlled cache/latency experiment; do not infer a
throughput advantage or causal speedup.

### Readout fitness and budget

The generated [`readout-preview.md`](../../packages/taxonomy-engine/evidence/readout-preview.md)
uses an actual restored mixed result plus a separate deterministic run, with
explicit matching scenario/profile context. Timeout occurs in **2 distinct
runs / 4 occurrences**. `account/query` contributes **2 runs / 3 occurrences**,
not 3 runs; `authctl` contributes 1 run / 1 occurrence. The unexecuted Skipped
Invocation assessment in the second run is counted unknown/missing, not
negative. JSON and Markdown come from the same deterministic consumer, without
another inference call or prose scraping.

The frozen all-in ledger ends at **256/500 requests** with 244 unused slots,
256 completion records, one observed model attempt per request, and usage
available for every request. Totals: **369886 input tokens**, **12161 output
tokens**, and an SDK cost-multiplier sum of 256. Dollar cost is unknown, not
zero. The two early proof calls (including the coordinator's) are included.
There are no unresolved reservations or observed transport failures; preserved
functional model mistakes are shown separately above. Tuning stopped because
the required technical evidence was complete, not because the budget ran out.

### Reproduce the review

Offline verification (no credentials/inference):

```bash
pnpm --filter taxonomy-engine build
pnpm --filter ax-taxonomy build
pnpm --filter taxonome build
(
  cd packages/taxonomy-engine
  pnpm test
)
(
  cd packages/ax-taxonomy
  pnpm test
)
pnpm exec vitest run \
  packages/taxonomy-engine/src \
  packages/ax-taxonomy/src \
  apps/taxonome/src --reporter=default
pnpm --filter static-prompt-evals exec vitest run --config adapter/vitest.config.ts --reporter=default
pnpm --silent taxonome readout \
  packages/taxonomy-engine/evidence/readout-input.json \
  --taxonomy packages/ax-taxonomy/taxonomy/taxonomy.yaml \
  --inputs packages/ax-taxonomy/fixtures/timeout.atif.json \
  --markdown /tmp/taxonome-preview.md
```

Recorded current verification: package-local `taxonomy-engine` **52 tests / 12
files**, package-local `ax-taxonomy` **38 tests / 5 files**, combined
engine/catalog/CLI **133 tests / 29 files**, CLI process **15 tests / 1 file**,
example deterministic handler **2 tests / 1 file**, and static-eval TypeScript
**40 tests / 7 files** plus **94 Python** tests. Builds,
type checks, static-eval Python tests, manifest coverage, license headers, and
regenerated notice checks also passed. Package-local commands use source
conditions and still pass with both package `dist/` directories absent.

For a separately authorized live review, use the earlier `eval` commands
with `fixtures/final-inputs.jsonl`, `fixtures/final-gold.json`, and
`evidence/optimized.v2.ax.json` and SDK-managed authentication. Authorization
for real calls remains an external review decision, not a CLI budget feature.

This SDK-default authentication behavior is a post-capture UX correction.
Frozen live evidence and provenance remain accurate: those recorded runs used
the explicit token and one-off ledger configuration documented at their source
commits. No historical manifest or model output was relabeled or regenerated.

## Production impact and limits

These packages are not wired into Judge, API, Portal, or post-processing. If a
later accepted design adopts these findings, #1206 would need an explicit
occurrence-capable result union rather than one Boolean/criterion row per
run. Judge would host the core without changing its DAG/attempt protection;
persistence/export/UI would need conditional unassessed states, multiple
typed-source occurrences, stable ATIF references, schema versions and
compatibility for historical results. Readout consumers would derive category
and grouping metadata, never scrape prose or infer omitted findings.

Native Ax Flex-style executable-code optimization is not assumed. The required
Timeout implementation is reviewed TypeScript. No generated code is executed:
there is no approved credential-free/network-free isolated runner in this
spike, and `node:vm` is not one. Optional code optimization is not a gate.
