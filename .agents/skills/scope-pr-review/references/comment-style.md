# Review comment style and publishing

Publish only after the requester approves. These rules apply to every comment
posted on their behalf.

## Tone

- **Objective and polite.** Describe the code's behavior, never the author.
- **Kind and grateful to contributors**, especially external ones: thank them
  for the contribution and for addressing earlier feedback.
- Help the author fix the issue: give the reproduction, the reason and a
  suggested approach. Phrase the ask as a question ("Could we …?") or a clear
  request.

## Review body

A short summary that covers:

1. Thanks, and what the PR achieves (one or two sentences).
2. The reviewed head SHA and scope (areas or files examined).
3. The outcome: the number and theme of the findings, or "no blocking defect".
4. Validation actually run, as exact commands with results. For example:
   `pnpm exec vitest run <files>` — 29 tests passed.
5. Limits: what was mocked or not run (live services, UI, Compose).
6. "This is review feedback, not a merge action." when no approval is given.

## Inline comments

- Anchor on a line that is in the diff (`side: "RIGHT"` for added or changed
  lines). Verify the line is inside a diff hunk first.
- Start with a bold title, optionally with a priority:
  `**[P1] Scope handler-completion writes to the notified run attempt**`.
- Then: the trigger and impact, concrete evidence (a reproduction, values,
  links to docs or related issues), and the suggested fix plus the regression
  test to add.
- One issue per comment. Do not repeat the same finding on several lines;
  reference the other locations in the same comment instead.

## Event

| Situation | Event |
|---|---|
| Requester asks for a pending review to confirm manually | omit `event` |
| Draft PR, or findings without a blocking issue | `COMMENT` |
| Blocking findings and the requester wants changes requested | `REQUEST_CHANGES` |
| No important finding and the requester asked for LGTM | `COMMENT` with "LGTM" plus what was validated, or `APPROVE` only if explicitly requested and the PR is not a draft |

## Publishing procedure

1. Re-check the live `headRefOid`. If it changed, re-verify each finding first.
2. Write the payload to the session files directory, for example
   `pr<N>-review-submission.json`:

   ```json
   {
     "commit_id": "<head_sha>",
     "event": "COMMENT",
     "body": "<review body>",
     "comments": [
       { "path": "<file>", "line": 42, "side": "RIGHT", "body": "<comment>" }
     ]
   }
   ```

3. Post it: `gh api repos/microsoft/scope/pulls/<N>/reviews --input <file>`.
4. Save the response and record the review ID, date and SHA in the report.

## Thread replies

Only when explicitly approved. Link the fix (PR or commit) and leave the thread
unresolved until the fix merges unless told otherwise.
