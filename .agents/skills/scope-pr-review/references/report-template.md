# Local review report template

Save reports in the session's files directory (for example
`files/pr-<N>-review.md` or `files/stack-<id>/REPORT.md`), never in the
repository. Nothing in a report is published without permission.

## Severity scale

| Level | Meaning |
|---|---|
| **P0** | Data loss, exploitable security issue or outage. |
| **P1** | Functional bug or regression likely in practice. |
| **P2** | Edge-case bug, partial failure mode or maintainability risk. |
| **P3** | Minor issue or nit. Include sparingly. |

Tag each finding **NEW** or **PRIOR-STILL-VALID**. Report only findings at
≥7/10 confidence; label anything weaker as a question.

## Recommended action

Pick one: **Approve** · **Approve with follow-ups** · **Request changes** ·
**Block**, with a one or two sentence rationale.

- Draft PRs: **Comment** only, never Approve.
- A review recommendation is not a merge action. Say so when publishing.

## Per-PR template

```markdown
### PR #<N> — <title>

Reviewed head `<head_sha>` against base `<base_sha>` (<base branch>).
Draft: <yes/no> · Mergeable: <state> · CI: <summary>

**What it does**
- <2–4 bullets>

**Strengths**
- <specific, brief>

**Findings**
1. **[P1] [NEW] <short title>** — `path/to/file.ts:123`
   - Trigger → impact: <when X happens, Y breaks>
   - Evidence: <minimal quoted code or reproduction result>
   - Recommendation: <concrete change and a regression test>
   - Confidence: 9/10

**Prior threads**
| Thread (path) | Status | Evidence |
|---|---|---|
| `path:line` <title> | FIXED / STILL VALID / NOT APPLICABLE | `path:line` at head |

**Security and CVEs**
<Confirmed issues, or "none confirmed", plus what was checked: routes,
boundaries, packages and advisory lookups.>

**Validation run**
- `<exact command>` — <result>

**UI walkthrough** (UI or UX changes only)
- Preview: <command used, head SHA>
- Video: `<session files path>.mp4` — <what it shows>
- Screenshots: <paths>

**Coverage gaps**
- <what could not be verified and why>

**Recommended action:** <action> — <rationale>
```

## Stack report additions

- A stack-level verdict and blocking cross-cutting items first (rebase
  conflicts, migration numbering, lockfile, dependency upgrades, semantic
  overlap with `main`).
- A status table: `# | PR | Layer | CI | Prior threads | Recommended action |
  Review status` where status moves from **Reviewed** to **Published (date,
  SHA)**.
- A dated log of restacks, force-pushes, merges and author "fixed" claims that
  still need verification.
