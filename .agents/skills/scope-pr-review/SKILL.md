---
name: scope-pr-review
description: Review Scope pull requests and PR stacks like a careful maintainer. Use when asked to review, audit, security-scan, re-review, or publish review comments on a microsoft/scope PR or stack, or to triage open contributor PRs. Covers read-only defaults, exact-SHA layer diffs, Scope-specific invariants, severity and confidence rules, local reports, and kind, evidence-based GitHub comments.
metadata:
  version: "1.0.0"
---

# Scope PR review

This skill captures how Scope maintainers review pull requests: read-only by
default, scoped to the exact layer being reviewed, grounded in reproducible
evidence, and published only with explicit permission.

Load these references as needed:

- [references/scope-checklist.md](references/scope-checklist.md): the Scope-specific
  review lenses and recurring defect patterns. **Always read it.**
- [references/report-template.md](references/report-template.md): the local report
  format, severity scale and recommended-action rules.
- [references/comment-style.md](references/comment-style.md): how to write and
  publish review bodies, inline comments and thread replies.

## 1. Hard rules (never break without explicit user permission)

1. **Read-only by default.** Do not edit, commit, push, rebase, label, comment,
   approve, request changes, reply to threads or resolve threads. The default
   output is a local report for the requester to read.
2. **Never fix someone else's PR.** Even when publishing is approved, publish
   comments only. Fixes belong to the author unless the requester owns the
   branch and explicitly asks for them.
3. **Publish only what was approved.** "Publish findings for #N" covers #N only.
   If asked for a *pending* review, create it without an `event` so the
   requester confirms it manually on GitHub.
4. **Never approve a draft PR.** The most favourable outcome for a draft is a
   `COMMENT` review.
5. **Never reply to or resolve review threads** unless the requester explicitly
   approves it for those threads.
6. **Do not upload code or secrets** to third-party services. Use `gh` and the
   GitHub advisory database for dependency checks.
7. **Do not touch the shared worktree's checkout.** Never `checkout`/`switch`
   in a worktree that other sessions use. Read code with `git show <sha>:<path>`.

## 2. Pin what you review

1. Resolve PR metadata: `gh pr view <N> --repo microsoft/scope --json
   number,title,author,isDraft,state,baseRefName,baseRefOid,headRefName,headRefOid,mergeable,reviewDecision,body,files`.
2. Fetch heads into review refs so later pushes cannot change what you read:
   `git fetch origin pull/<N>/head:refs/review/pr-<N>`.
3. Compute the **actual base**: the PR's base commit or merge-base, not `main`
   for stacked PRs. Review only `git --no-pager diff <base_sha> <head_sha>`.
4. Record base and head SHAs in the report. Before publishing anything,
   re-check `headRefOid`. If it moved, re-verify every finding at the new head
   and drop or update the ones that no longer apply.
5. Check the PR body for context such as "Original author: @…" (imported
   history), linked issues and "Relates to" references.

## 3. Stacks

- A `github.com/<org>/<repo>/stack/<id>` URL is **not** a PR number and returns
  404 through the PR APIs. Discover layers from the base/head chain and PR
  bodies, then **list the PRs for confirmation** before starting a large review.
- Review each layer against its own base (the previous layer's head), never the
  cumulative stack diff.
- For large stacks, write one shared brief (rules, lenses, output format and
  prior threads) and run one read-only reviewer per layer in parallel. The
  coordinator owns cross-cutting checks:
  - conflicts and semantic overlap with current `main`
    (`git merge-tree --write-tree --name-only <main> <stack_head>`);
  - migration numbering across the stack and `main`;
  - dependency and lockfile changes across all layers;
  - CI state per head.
- Keep a status table in the stack report and mark each PR **Reviewed** or
  **Published** as you go, so the work can resume after interruptions.

## 4. Review passes

Run all of these. For PRs that touch auth, credentials, network listeners,
file handling, deserialization or dependencies, run the security pass as a
separate, focused pass (or a separate security reviewer) so it is not diluted
by functional review.

1. **Functional regressions** against base behavior: callers, API contract,
   queue message compatibility, CLI and Portal behavior.
2. **Correctness:** logic errors, races, idempotency, retries, recovery after a
   crash, error handling, timeouts.
3. **Security:** see the checklist. Rate severity by *actual reachability* in
   the checked-in deployment, never by assumed internet exposure.
4. **Dependencies and CVEs:** for each added or upgraded package, check
   `gh api "/advisories?ecosystem=npm&affects=<pkg>@<version>"` (or `pip`).
   Report only advisories that affect the locked version.
5. **Scope invariants:** see the checklist.
6. **Tests:** is new behavior covered? Does any test encode a bug or assert
   too weakly?
7. **Docs and wording:** verify documented commands and claims against the
   implementation. Run them when safe.
8. **UX/UI** for Portal changes: draft lifecycle, error feedback, loading and
   degraded states, copy accuracy and accessibility. Always run the local
   preview and record a walkthrough (see below).

### UI and UX changes: local preview and video walkthrough

For any PR that changes UI or UX (Portal pages or components, the website,
CLI output or interactive flows), never review from the diff alone:

1. **Run a local preview of the exact head.** Use the detached temporary
   worktree from the evidence standards and start the smallest stack that
   exercises the change: `pnpm dev:portal` (with `pnpm dev:api` and
   `pnpm docker:up:infra` when it needs data), or the website dev server for
   docs changes. Verify the page responds before recording. Seed data
   deterministically and never point the preview at production.
2. **Record a short walkthrough focused on the change**, using the
   [`screen-capture` skill](https://github.com/manekinekko/agent-skills/blob/main/.agents/skills/screen-capture/SKILL.md):
   draft the beats first, record with the caption HUD, convert to MP4, and
   capture a screenshot of each key state. Keep it short (well under a
   minute). Show only the changed flow, including its empty, loading, error
   and edited states when they apply. Record the base as well when a
   before/after comparison helps.
3. **Keep the artifacts local.** Save the video and screenshots in the
   session's files directory, never in the repository. Scrub tokens, cookies
   and real run or customer data. Reference them in the local report, and
   attach them to GitHub only when publishing is approved.
4. **Clean up.** Stop the preview servers and remove the temporary worktree.

If the preview cannot be started (missing credentials, a container runtime
or a service), say so in the report's coverage gaps rather than skipping it
silently.

## 5. Evidence standards

- Report a finding only at **≥7/10 confidence**; otherwise label it as a
  question. Prefer fewer, high-signal findings over many speculative ones.
  Do not pad the report with nits.
- Each finding states: trigger → impact, `path:line` at the head SHA, minimal
  quoted evidence, a concrete recommendation and a confidence score.
- Reproduce P0/P1 claims when practical, outside the repository:
  - create a detached temporary worktree,
    `git worktree add --detach /tmp/scope-review-<N> <head_sha>`;
  - install with `pnpm install --frozen-lockfile --prefer-offline --ignore-scripts`;
  - run the narrowest `pnpm exec vitest run <files>` command, or a scratch
    test that executes the real handler;
  - reproduce network edge cases in a short-lived child process bound to
    loopback, never against live services;
  - always remove the worktree with `git worktree remove --force` afterward.
- **Separate introduced defects from pre-existing ones.** A pre-existing issue
  is a hardening note unless this PR makes it newly reachable or extends it to
  new data.
- When asked "LGTM?", build the affected packages and run the relevant tests
  first. Say LGTM only when there is no important finding.
- State coverage gaps plainly, for example "Vitest unavailable", "Compose not
  started" or "no live Key Vault". Never imply validation you did not run.

## 6. Re-reviews and prior threads

- List the existing review threads (resolved, unresolved and outdated) before
  reviewing, for example with `gh api graphql` on
  `pullRequest.reviewThreads`.
- For every prior thread, report **FIXED**, **STILL VALID** or **NOT
  APPLICABLE** with `path:line` evidence at the current head. An author's
  "fixed" reply is a claim to verify, not evidence.
- Outdated threads still need verification: the code may have moved, not
  changed.

## 7. Outputs

1. **Local report first** (see the template). Save it in the session's files
   directory, never in the repository.
2. On request, add a short summary of each PR's changes, a TODO list or a
   recommendation.
3. **Publishing**, only when approved: build the review JSON payload, save it
   locally as a pre-publication artifact, post it with
   `gh api repos/microsoft/scope/pulls/<N>/reviews --input <file>`, save the
   response, then mark the PR as published in the report.

## 8. Contributor triage

When asked which open PRs need attention:

- Identify external contributors by author association (`NONE`,
  `FIRST_TIMER`, `FIRST_TIME_CONTRIBUTOR`, `CONTRIBUTOR`).
- Flag PRs with no maintainer reply, CI workflows awaiting approval, CLA or
  license-header failures, merge conflicts, inactivity (≥14 and ≥30 days)
  and requested reviews with no response.
- Propose draft replies in a table next to each PR. Do not post them without
  approval.
- Rank by risk and urgency (security, data integrity, project scoping) and
  propose the top PRs for a full review.
