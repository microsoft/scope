# Database Migrations

MongoDB migration framework powered by [mongo-migrate-ts](https://github.com/mycodeself/mongo-migrate-ts) for evolving the database schema and backfilling data.

## Overview

Migrations live in `packages/db-migrations/`. Each migration is a TypeScript file that exports a named class implementing the `MigrationInterface` from `mongo-migrate-ts`. Migrations are:

- **Ordered** — discovered alphabetically by filename, applied in that order
- **Tracked** — a `_migrations` collection records which migrations have been applied (stores `className` and `timestamp`)
- **Reversible** — each migration implements both `up()` and `down()`
- **Idempotent** — designed to be safe to re-run (upserts, `$setOnInsert`, guards)

## Running Migrations

From the repository root (`scope-mt-app/`):

```bash
# Apply all pending migrations
pnpm migrate:up

# Revert the last applied migration
pnpm migrate:down

# Show migration status (applied vs pending)
pnpm migrate:status

# Scaffold a new migration file
pnpm migrate:new
```

### Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `MONGODB_URI` or `MONGO_CONNECTION_STRING` or `COSMOSDB_CONNECTION_STRING` | No | MongoDB connection string (default: `mongodb://localhost:27117`) |
| `MONGODB_DATABASE` or `MONGO_DATABASE` | No | Database name (default: `requests-db`) |

Defaults match the `docker-compose.yml` local dev environment, so no configuration is needed for local development.

## Writing a New Migration

1. Create a new file in `packages/db-migrations/src/migrations/` following the naming convention:

   ```
   NNN-description.ts
   ```

   Where `NNN` is a zero-padded sequence number (e.g., `002-add-indexes.ts`).

2. Export a **named** class implementing `MigrationInterface`:

   ```typescript
   import type { Db } from "mongodb";
   import type { MigrationInterface } from "mongo-migrate-ts";

   export class AddIndexes implements MigrationInterface {
     async up(db: Db): Promise<void> {
       // Apply changes
       await db.collection("requests").createIndex({ taskPromptId: 1 });
     }

     async down(db: Db): Promise<void> {
       // Revert changes (best effort)
       await db.collection("requests").dropIndex("taskPromptId_1");
     }
   }
   ```

   > **Important**: Use a **named export** (not `export default`). `mongo-migrate-ts` discovers migrations by iterating over all named exports from each file and uses the class name as the migration identifier in the `_migrations` collection.

3. Keep migrations **self-contained** — avoid importing from workspace packages (e.g., `shared`). `mongo-migrate-ts` dynamically imports migration files, which can break workspace package resolution. Inline any shared utilities directly in the migration file.

4. Test locally with `pnpm migrate:up` and `pnpm migrate:status`.

### Common patterns

- **RU-paced backfill** — use `batchUpdate(col, filter, update, label)` from `../batch-update.js` (collects `_id`s, then `updateMany({_id:{$in:batch}}, update)` in small batches with 429 retry). Static update only.
- **Per-document backfill referencing `_id`** — when the new value derives from each doc's own `_id` (e.g. `keyId = _id`), `batchUpdate` can't express it. Use a paced `bulkWrite` loop of `updateOne` ops instead (mirror `025-create-projects`), reusing `BATCH_SIZE`/`sleep`/`getRetryAfterMs` for pacing and 429 handling.
- **Idempotent index create** — wrap `createIndex` in try/catch and tolerate "already exists" codes (`85`/`86`/`68`); rethrow real failures so validation surfaces them.
- **Unique-index swap** — before creating a composite **unique** index on a non-empty collection, `$group`/`$match` to assert no duplicate keys exist first (a pre-existing collision fails index creation on Cosmos). Drop the old index tolerating "not found" (`26`/`27`). `down()` for index ops is log-only by convention.

## How It Works

**037/044 taxonomy indexes:** Fresh Cosmos collections are created with their
unique project/business-ID or root/revision index before secondary DDL. Native
Mongo installs the same unique key first. Migration 044 also checks databases
where 037 was already recorded. Both verify actual index keys, order, options,
and the single-field sort keys used by catalog lists. An existing collection
without the full unique key blocks readiness; the migration does not drop it,
rewrite historical data, or substitute a non-unique index. Repair the identity
constraint under operator control before retrying.

**035/041 template-version cutover:** drain old template/report writers before
migrating; start the new API and workers only after 041 succeeds. Fresh 035
provisions `report-template-versions-v2` with a verified unique root/ordinal
key before backfill. On an existing 035 installation, 041 copies the old
immutable rows with their original IDs. The old collection and its indexes
are left intact; a missing or incorrect index there does not determine the new
invariant. Ambiguous roots, conflicting versions, an inconsistent current
pointer or an incompatible target collection stop the migration for operator
repair. Rerunning resumes without changing an existing report pin. Eligible
pending/generating run reports without a pin receive their root's cutover
version. Rolling back requires coordinating writers, not dropping history.

The CLI entry point (`packages/db-migrations/src/migrate.ts`) configures `mongo-migrate-ts` with:

- Connection URI and database name from environment variables (with local dev defaults)
- Migration directory: `src/migrations/`
- Collection name: `_migrations`
- Glob pattern: `**/*.ts`

When you run a command:

1. `up` — applies all pending migrations in order, records each in the `_migrations` collection with `className` and `timestamp`
2. `down --last` — reverts the last applied migration, removes its record
3. `status` — prints a table showing applied (`up`) and pending migrations
4. `new` — scaffolds a new migration file in the migrations directory

The runner identifies an applied migration by **class name**, while the API
readiness check compares the stored **filename** against `REQUIRED_MIGRATIONS`.
Keep both identities for migrations required by a deployment; renumbering an
applied file breaks readiness without making the runner apply it again. A
database shared with a different feature build can contain extra migration
records. Readiness ignores these; do not roll them back or reuse their names.

## Existing Migrations

| Migration | Description |
|-----------|-------------|
| `001-backfill-task-prompts` | Creates `task-prompts` collection from existing `requests.scenario.task` values, links runs via `taskPromptId`, migrates prompt feature extraction data |
| `002-create-indexes` | Creates single-field indexes on all collections (see [db.md](db.md)) |
| `003-create-skill-indexes` | Adds indexes for `skills` and `skill-revisions` collections |
| `004-add-submission-id-index` | Sparse index on `requests.submissionId` for efficient filtering |
| `005-backfill-iteration-durations` | Estimates `startedAt`/`durationMs` on existing turns from timestamps |
| `006-split-status-outcome` | Splits run status into `status` (pending/processing/done) + `outcome` (succeeded/failed/exhausted) |
| `007-rename-exhausted-to-finished` | Renames outcome `exhausted` → `finished` |
| `008-backfill-ai-call-count` | Downloads HARs from blob storage to count AI completion calls per turn |
| `009-add-requests-filter-indexes` | Adds indexes on `taskPromptId`, `status`, `outcome`, `workerType`, `deletedAt` for server-side filtering/grouping |
| `025-create-projects` | Data Organization: Projects — seeds one initial project and backfills immutable `projectId` on all 16 scoped collections; backfills `task-prompts.keyId = _id`; swaps deterministic-key unique indexes to `{projectId,keyId}` / `{projectId,ref}` and adds `{projectId}` scoping indexes (see [db.md](db.md#project-scoping-migration-025)) |
| `026-isolate-catalogs-per-project` | Per-project catalog isolation for `skills`, `extensions`, `criteria`, `prompt-features` — backfills `slug = _id`, swaps global-unique `{id}`/slug indexes to `{projectId,slug}` / `{projectId,id}` (see [db.md](db.md#per-project-catalog-isolation-migration-026)) |
| `027-uuid-keys-mcp-profileversions` | Opaque UUID `_id` + reference key for `mcp-servers` (`slug`) and `profile-versions` (`ref`) with `{projectId,slug}` / `{projectId,ref}` indexes; drops dead `prompt-feature-extractions` (see [db.md](db.md#per-project-entity-keying-migration-027)) |
| `028-isolate-mcp-secrets-per-project` | Reconciles the token-manager `mcp-secrets` unique index — drops the legacy global-unique `{mcpId,name}` and (re)creates the per-project `{projectId,mcpId,name}` (see [token-manager.md](token-manager.md#mcp-secrets)) |
| `029-create-users-collection` | Creates the database-enforced unique identity index for authentication; uses Cosmos collection-creation extensions for continuous-backup accounts and preserves native MongoDB index creation (see below) |
| `030-create-resource-indexes` | Creates lookup, sort, soft-delete, and project-scoping indexes for resources and resource revisions |
| `031-add-reports-soft-delete-index` | Adds `{ deletedAt: 1 }` on `reports` so soft-deleted reports can be excluded efficiently |
| `031-migrate-services-to-handler-dag` | Replaces the legacy single `post-processor` service row with per-handler service registrations and dependencies |
| `032-add-handler-status-index` | Adds a handler-specific dispatch index for `pp-atif` polling |
| `033-backfill-handler-status` | Backfills `run.handlerStatus.pp-atif` from deprecated `run.postProcessorStatus` / `run.postProcessorVersion` fields |
| `034-create-experiment-storage-indexes` | Adds the project paging and immutable execution-history indexes for canonical Experiment storage; request payload chunks remain point-read by deterministic `_id` only |
| `037-create-taxonomy-indexes` | Creates the four taxonomy catalog collections with enforced identity keys and list/history sort indexes. |
| `038-establish-dag-report-cutover` | Records the first DAG report epoch (`services/dag-report-cutover.finishedAtFrom`) using `$setOnInsert`. No request or report is changed; rollback and reapplication retain this epoch so pending new runs are not lost. |
| `039-experiment-creation-repair` | Verifies creation and bounded-read indexes, and seeds the Experiment publication journal for old interrupted writes. |
| `042-normalize-restored-experiments` | Clears completed legacy Experiment restore bookkeeping before strict readers start; no execution or child writes. |
| `043-recover-manual-report-delivery` | Indexes manual outbox retry time, schedules legacy stranded pending manual reports, and releases drained writers' random-ID claims. |
| `044-verify-taxonomy-indexes` | Rechecks existing 037 installations. Its successful marker gates catalog initialization and prevents API seed writes before Cosmos unique keys exist. |

For the first DAG rollout, drain legacy report-producing workers, apply 038, then
enable DAG workers and the scheduler. Use synchronized clocks: eligibility compares
the terminal writer's `run.finishedAt` to the migration's UTC epoch. Runs completed
before it (or without a finish timestamp) do not generate automatic reports even
when handlers backfill them. Do not reset the cutoff during a restart or rollback.
Keep existing migration filenames, including the historic 031 numbering in the stack.

### Migration 039: Experiment publication recovery

039 verifies single-field indexes on `experiment-creation-intents.repairAfter`,
`requests.experimentId`, `experiment-executions.attemptNumber` (descending),
and `experiment-chunks.ownerId` / `entries.position`. It makes one streaming
pass over native unmarked requests and pending roots (including empty ones).
It does not synthesize request configuration, rewrite children, or publish a
root. Drain old API writers before migration so new writes cannot miss that pass.

The coordinator polls due intents, not the requests collection. It checks every
initial request index, pinned run ID, expected count and membership fingerprint.
An interrupted insertion with missing members stays unpublished; the intent's
`lastError` and exponential `repairAfter` (up to 24 h) identify it for inspection.
If an old native group lacks a root, its intent is parked with `lastError` and
**no `repairAfter`**. Only requeue it (set `repairAfter` to the current date)
after restoring the provable original root and member identities from a trusted
source. Legacy correlations without native creation fields are not repair jobs.
`down()` does not delete data or indexes.

### Migration 042: completed Experiment restores

Roll out the lifecycle producer and strict reader as a pair, not as separate
serving versions. Drain **all old lifecycle writers**, including in-flight
requests and background repair, before `pnpm migrate:up`. Start the new
coordinators and workers only after the migration succeeds; API readiness
requires `042-normalize-restored-experiments.ts`. Readiness gates traffic, not
background work. Old writers must not resume after the pass: the runner skips
an already recorded `NormalizeRestoredExperiments`.

042 streams roots with `lifecycle.phase: "restored"`. The conditional write
checks the observed project, root version and operation, the four BSON dates,
absence of a root tombstone, empty blockers, and completed request/report
counts consistent with the target count. It unsets only `lifecycle`.
An intervening delete wins; the migration cannot erase it. No execution,
freeze, revision, request, report, history or chunk is rewritten. For migrated
roots, the progress endpoint returns the active resource, not a synthetic
completed operation.

The job reports normalized versus observed counts. A remaining `restored`
row fails the job with its project and ID; compare that row's completion facts
with the old writer before retrying. Do not repair by clearing a tombstone,
unfreezing an execution, or manually marking 042 applied. A partial pass is
safe to rerun. `down()` does not invent the discarded operation; if rolling
back to an old writer, keep writes stopped or plan a fresh normalization before
readmitting strict readers.

### Migration 043: manual report delivery

Drain old API report publishers (including in-flight writes), schedulers and
report consumers before applying 043. Keep them stopped until the new writers
and fenced worker are available. The migration verifies a single-field
`reports.manualDeliveryAfter` index, then schedules existing nondeleted,
pending, unacknowledged run reports with an exact attempt and the UUIDv4
identity used by the old manual paths. It does not send messages. After the
drain it removes only manual UUIDv4 publication claims from the same request
attempt. A claim without a durable report is an abandoned insert, not evidence
from which to fabricate a report. Automatic UUIDv5 claims remain owned by
their scheduler replay plan. Failure leaves readiness closed; the paced pass
can be repeated. `down()` retains the index and pending delivery records.

### Migration 029: users identity uniqueness

`users.uniq_identity` must be a unique, non-sparse, unfiltered index on exactly
`(idp, idpTenant, idpSubject)` with simple collation. It guarantees one Scope user
per IdP identity. Unlike older catalog migrations, 029 **never falls back to a
non-unique identity index**. The index name is also used by the API's narrowly
scoped duplicate-key retry handling.

| Backend | New collection | Existing collection | Email index |
| --- | --- | --- | --- |
| CosmosDB for MongoDB | `CreateCollection` includes the required `_id` index and `uniq_identity` at creation | Inspect and reuse only a compatible identity index; add the email index if missing | Non-sparse and non-unique |
| Native MongoDB | Native `createIndex` creates the collection and unique identity index | Idempotent native index creation; duplicate data and conflicting indexes remain errors | Sparse and non-unique, as before |

Backend selection uses the Cosmos extension commands, not URI heuristics. Only
an explicit unknown-command error selects the native path. Cosmos authorization,
connectivity, and index failures do not silently switch backends. Actual index
metadata is checked before the migration reports success.

Cosmos accounts using [continuous backup require unique indexes at collection
creation](https://learn.microsoft.com/en-us/azure/cosmos-db/mongodb/indexing#unique-indexes).
Cosmos also [does not support sparse indexes](https://learn.microsoft.com/en-us/azure/cosmos-db/mongodb/feature-support-70#indexes-and-index-properties),
so 029 creates a normal, non-sparse advisory email index there instead. The email
index is non-unique on both backends. This does not change email storage or authentication policy.

**Recovery is non-destructive.** If an existing Cosmos `users` collection lacks
the expected constraint, 029 stops, even if the collection is empty. It never
drops, recreates, renames, copies, or edits user data. Do not bypass the failure
by marking the migration as applied. Inspect and back up the collection, then
approve a separate recovery that preserves Scope UUIDs, roles, and references;
rerun 029 only after the collection has a compatible identity index.

Throttling and recognized collection-creation races receive bounded retries
(three attempts), with collection/index discovery repeated before each attempt.
Transport failures propagate rather than blindly repeating DDL; a later rerun
can recognize a successfully created collection after a lost response. `down()`
remains log-only.

Unit tests cover the Cosmos command contract; native MongoDB integration tests
exercise actual uniqueness, concurrency, reruns, and non-destructive failures.
**Live CosmosDB verification of the non-sparse email-index behavior is still
required.** See the [shared infrastructure guide](../shared-dev-infra.md) for
selecting a real account; use isolated test data for acceptance checks.

## CI/CD

The `db-migrations` package is compiled as part of the CI `build` job (`pnpm -r build` → `tsc`). This catches TypeScript errors in migrations before deployment.

In Kubernetes, migrations are run automatically by a Job before the API pods start. Locally, Docker Compose runs migrations automatically as well. The API readiness probe checks the `_migrations` collection against the `REQUIRED_MIGRATIONS` list — pods report "not ready" until all required migrations have been applied.
