# Scope review checklist

Use this list for every Scope review. Each item comes from real defects found
in past Scope reviews. Verify the current rule in the cited repository document
before reporting a violation, because conventions evolve.

## Repository invariants (AGENTS.md)

| Invariant | What to check |
|---|---|
| **Project scoping** | No global, slug-only get/edit/soft-delete of a project-scoped entity. Every query filters by `_id` or `projectId`; `projectId` comes from a parent document or the run request, else from `?projectId=`, else **400**. New endpoint tests must pass `projectId`, or they test the 400 path by accident. See `docs/architecture/app-design.md`. |
| **Authentication** | Only `POST /api/v1/users/me` enrolls users. Other routes use `resolveExisting()`, never an upsert. Missing or disabled identities are denied, never treated as anonymous. New HTTP listeners (for example scheduler notify routes) need an explicit trust boundary. See `docs/architecture/auth-rbac.md`. |
| **API owns domain logic** | Validation, fan-out, defaults and resolution live in the API. Portal and CLI stay thin and must not materialize API-owned rules. |
| **CLI ↔ Portal parity** | Every new Portal capability has a CLI equivalent (and README/docs). |
| **Fan-out paths** | A new request field must survive every creation path: single submit, profile variations, comparative submit, resubmit/retry and seed endpoints. |
| **Migrations** | `up()` and `down()`, CosmosDB-compatible operators and indexes, unique `NNN-` prefixes against current `main` (stacks often collide), never rename an applied file, and register it in required migrations (keyed by filename). See `docs/architecture/db-migrations.md`. |
| **Docs** | `docs/architecture/*`, `ENV_VARIABLES.md`, website docs and the Starlight sidebar are updated with behavior, env or API changes. |
| **Storybook** | Changed Portal components have updated stories; new `ui/*` stories with `play` functions are registered in the Vitest stories harness. |
| **Static prompt evaluations** | Hardcoded prompt text or AI-facing tool descriptions changed → adapters, cases, checks and contracts updated. See `docs/architecture/prompt-evaluations.md`. |
| **Dependencies** | `pnpm notice` / `pnpm notice:check` run; `NOTICE` not hand-edited; `pnpm-lock.yaml` resolves to `registry.npmjs.org` with SHA-512 integrity. Flag unrelated lockfile rewrites to private feed tarball URLs or SHA-1 integrity. |
| **License headers** | New first-party source files carry the Microsoft MIT header (`pnpm headers:check`). |
| **CI coverage** | New paths (for example `deploy/helm/**` or new scripts) are in the `ci.yml` `on.push`/`on.pull_request` paths and the change filters; otherwise their tests never run. Actions stay pinned to full SHAs. |

## Recurring correctness patterns

- **Attempt scoping.** Writes triggered by asynchronous work (handler
  completion, judge results, observations, readouts) must filter by the run
  **attempt** (`runId`/attempt), not only by request ID. Otherwise a delayed
  result from attempt A overwrites attempt B after a retry.
- **Stale async writes.** Validators and background jobs that read a value,
  wait, and then write a result need a revision guard (compare-and-set on the
  revision they validated). Check manual, scheduled and background writers,
  including error paths, and caches that can serve pre-edit values.
- **Crash recovery and claims.** A "processing" claim or a persisted
  "triggered" marker written before the side effect must be recoverable if the
  process dies in between (lease expiry, reclaim or outbox).
- **Batch scans.** A limit applied before an eligibility check, with no
  cursor, starves later candidates.
- **Unbounded waits.** Pools and SDK calls need deadlines on every stage
  (session creation, send acknowledgement, process exit). Keep a killable
  handle until a child process actually exits.
- **Async HTTP listeners.** Anything that can throw before the `try` block
  (for example `new URL(req.url, base)` with a raw `//` target) becomes an
  unhandled rejection that can terminate the process.
- **Credential failure classification.** Treat `Unauthorized`, `Forbidden` and
  `invalid token` consistently wherever credentials are invalidated.
- **Single source of truth.** Versions, handler IDs and names declared in
  manifests (for example `handler.yaml`) must match the runtime constants.
- **Soft delete and restore.** Check overlap with existing cascades on `main`
  and the provenance needed to restore only what the operation deleted.
- **Upgrades preserve state.** Helm/bootstrap upgrades must keep previous
  overrides (`--reuse-values` semantics) and must not disable components the
  user skipped in this run.

## Containers, scripts and deployment

- Dockerfile `ARG` and per-`RUN` variables do not reach runtime. Removing an
  `ENV` can silently change agent runtime behavior (for example the npm
  registry on restricted networks).
- Default unit tests must not require Docker, Compose, Podman or the network;
  put those in integration checks.
- Documentation commands must target the active runtime (for example the
  running Podman machine, not the first one listed) and measure what they
  claim (free filesystem capacity vs. reclaimable objects).
- Readiness vs. liveness probes, rollout strategy and migration ordering in
  Helm charts; render with `helm template` only, never install.

## Security lens

- Authorization and IDOR on every new or changed route; project scoping.
- Injection: NoSQL operator objects in request bodies, path traversal (archive
  extraction and symlinks), command injection in scripts, SSRF in
  user-supplied URLs.
- Secrets: never logged, returned or projected in responses; Key Vault vs.
  MongoDB consistency.
- DoS: unbounded reads, arrays or memory; missing timeouts.
- Prompt-injection boundaries for user-controlled text reaching an AI.
- New network listeners: who can reach them in the checked-in deployment, and
  what privilege that adds compared with the base.
- Classify every candidate as **confirmed introduced**, **pre-existing
  hardening note** or **rejected**, with the reasoning.

## Tests

- Assertions strong enough to fail on the bug (for example a negated
  `arrayContaining([a, b])` passes when only one forbidden item is present; use
  separate `not.toContain` checks).
- Fixtures that simulate outcomes instead of exercising the real behavior.
- Tests that assert the defect (for example a compatibility test that locks in
  a changed metric meaning).

## Portal UX/UI

- Edit drafts: snapshot on Edit, keep dirty drafts on background refetch,
  discard on Cancel.
- Mutations show failures, keep the draft and reconcile server state.
- Responses that replace cached detail documents include every projected field.
- Distinguish "not set" from "unable to read" in degraded states.
- Copy is accurate (no contradictory defaults); help text is linked with
  `aria-describedby`; the CTA count matches the real backend effect.
- Follow the Portal UX v2 patterns in AGENTS.md (shared list primitives,
  in-place creation, sticky dialog actions).
