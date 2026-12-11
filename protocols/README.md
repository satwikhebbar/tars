# Protocols

Versioned, tool-neutral handoff formats and lifecycle rules belong here.
Protocols make durable artifacts authoritative and treat delivery mechanisms as
replaceable transports.

## Review loop

TARS treats `.agent-handoff/` as the durable event log:

1. Before implementation, OpenCode may write `plan-review` in the lane
   worktree with `id`, `workflow_id`, and integer `round`. Codex returns
   `plan-review-verdict` with the same correlation fields and `responds_to`.
   `changes_requested` wakes OpenCode to revise the plan; `approved` wakes it
   to implement. An approved verdict carries `iteration_count`, a numbered
   schedule of independently reviewable implementation iterations, and the
   implementation's review budget in one of two forms: `review_budget` (an
   explicit total of reviewer `changes_requested` cycles allowed) or
   `review_budget_per_iteration` (an allowance per iteration; the total is
   max(3, allowance) × `iteration_count` + 3 reserved PR retries). Explicit totals
   also have a minimum of `3 × iteration_count + 3`. The implementation
   allowance is shared across iterations; the three PR retries are protected
   until `post_pr_feedback`. A plan approval is not a terminal lane state. The handoff `round` is ordering/correlation metadata: once a plan is
   approved it never caps implementation work.
2. TARS starts one scheduled iteration at a time. OpenCode commits and writes
   `implementation-response` with `id`,
   `workflow_id` (a stable string or integer issue ID), integer `round`, and
   immutable `head_commit`; scheduled lanes also carry integer `iteration`.
3. The coordinator wakes the matching Codex session.
4. Codex writes `code-review` with the same `workflow_id`, `round`, and
   `iteration` when present, plus `outcome: approved`, `changes_requested`,
   or `blocked`.
5. Only `changes_requested` wakes OpenCode. Its next committed response uses
   the next round in the same iteration. An approved non-final iteration wakes
   OpenCode for the next iteration; only final approval and `blocked` are
   terminal.
6. An approved lane may be deliberately reopened for feedback on its existing
   pull request. OpenCode commits the feedback changes and writes a new
   `implementation-response` with `reopen: true`. The coordinator accepts only
   this explicit marker from an approved lane, wakes Codex, and returns to the
   normal code-review loop. A renewed approval updates the existing PR; it
   never creates a second one.
   For PR review feedback, the author first classifies each unresolved GitHub
   thread as a code change or response only. The author replies to response-only
   threads, then commits accepted code changes and submits them through the
   reviewer loop. Threads addressed by code changes are answered after reviewer
   approval and the approved commit is pushed; the author verifies those replies
   are visible. Reviewer verdicts do not replace replies to the original PR
   threads.

Queue state, AoE session IDs, and handoff contents stay outside TARS.

## Live-test approval

The target repository defines scenario IDs and selection rules. IDs are
case-sensitive and use letters, digits, `.`, `_`, `:`, `/`, and `-`, starting
with a letter or digit. The review protocol uses YAML block lists:

- An `implementation-response` can include `live_test_results` with one scalar
  per scenario, such as `'workflow:notes Passed <full-commit-sha>'`. Valid
  statuses are `Passed`, `Failed`, and `Blocked`. Keep the command, affected
  behavior, and evidence of execution in `## Verification`.
- A `code-review` adds scenario IDs via `live_tests_required`. It can remove an
  obsolete or superseded requirement via `live_tests_retired`, with each entry
  written as `'<scenario-id> <reason>'`. The verdict names the reviewed response
  in `responds_to`.

TARS saves the required IDs across rounds and iterations and matches a verdict
with the response it dispatched to the reviewer. It accepts approval only when
each required ID has an author-reported pass for that response's `head_commit`.
TARS returns a rejected verdict to the reviewer for correction without advancing
the lane or consuming a review retry. The author uses `tars lane request-human
--kind input` when developer action is needed to run a required scenario.
