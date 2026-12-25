# Agent review loop

`agent-review-loop` is a local coordinator for one author and one reviewer session per git worktree. AoE sends turns, and `.agent-handoff/` files are the durable workflow protocol. Roles are independent: any supported harness can be either the author or reviewer, including two separate sessions of the same harness.

## Supported harnesses

TARS currently supports these AoE-backed harnesses:

- OpenCode
- Codex
- Claude Code
- Cursor

Setup lists only the harnesses currently installed through AoE. You choose default author and reviewer harnesses during setup, then can override either role when launching a lane.

## Start a lane

Start both AoE sessions in the same worktree, then run `start` with their roles. This OpenCode-author/Codex-reviewer pairing is one example:

```bash
tars start --worktree /absolute/path/to/worktree \
  --author opencode --reviewer codex
```

Run `node setup.mjs` once to select installed default roles and provision every supported harness discovered through AoE. Run `node setup.mjs provision` after installing another supported harness later. Per-lane flags override those defaults. The command discovers one session of each selected harness whose path matches the canonical worktree path, persists their role bindings under `~/.local/state/agent-review-loop/state.sqlite`, and polls the active handoff directories every two seconds. Add `--create-sessions` when the pair does not yet exist. When both roles use the same harness, or discovery is ambiguous, pass both IDs explicitly:

```bash
tars start \
  --worktree /absolute/path/to/worktree \
  --author claude --reviewer claude \
  --author-session <aoe-session-id> --reviewer-session <aoe-session-id>
```

Use `--once` for a single scan and `--max-rounds 5` to cap a lane. View registered lanes with `tars status`.

## Pick up submitted PR reviews

Refresh an existing CLI installation with `node setup.mjs provision`, then
restart the shared watcher with `tars watch`. It checks approved
lanes every 15 minutes for an open, non-draft PR on the worktree branch. Keep
both AoE sessions running and authenticate `gh` for the repository.
Watcher logs include the local date, time, and UTC offset.

The watcher picks up unresolved inline threads opened in a submitted review
by a person or bot with push access. The first poll can pick up existing threads.

The same poll detects a merged PR and asks the author to use `close-issue`;
the lane remains available for the operator to shut down. For an open PR,
GitHub's definite conflicting status triggers conflict resolution only after
eligible review threads are resolved. The author commits the resolution and
reopens the TARS review loop before pushing. A changed PR head or base can
trigger a new conflict follow-up. An uncertain message delivery blocks the
lane for operator inspection rather than sending the request twice.
Draft or dismissed reviews, standalone replies, and reviews with only a
summary are outside this trigger. The manual `address-pr-feedback` workflow
remains available for those cases.

When the author is ready, TARS sends the PR URL, review summaries, and thread
data in a local JSON snapshot. The author uses the supplied batch without
fetching the comments again, creates or extends its thread checklist, and
recovers workflow metadata from the current lane's handoffs. Manual feedback
requests without supplied comments use the PR's unresolved threads instead.
The author includes the checklist in its follow-up handoff and obtains
reviewer approval before pushing any fixes. TARS records each delivered review
submission in SQLite, so a watcher restart does not repeat a successful
dispatch and a later review can start another round. An uncertain delivery is
held for inspection. Dispatch records track delivery to AoE. After delivery,
the lane remains `approved` until the author publishes an implementation
response with `reopen: true`. The delivery record does not confirm completion
of the fixes; an author that stops before publishing that response currently
has no pending reopen handoff for `lane resume` to recover.

## Retry rate-limited CodeRabbit reviews

`tars watch` also checks open, non-draft PRs on registered lane branches,
including approved lanes waiting for PR feedback. It skips blocked lanes and
lanes with invalid handoffs. A CodeRabbit rate-limit notice supplies the wait
time, and the CodeRabbit check must still report a limit on the current PR head.

After the reported wait, the watcher posts `@coderabbitai review` on the oldest
eligible PR. It requests one review at a time and logs the comment URL. SQLite
records requests before posting, so watcher restarts preserve the rolling
allowance and avoid requesting a review twice for the same blocked check. If
CodeRabbit reports another limit, the queue observes the new wait time.

The default allowance for TARS is one request per rolling hour. Set a higher
cap when starting the watcher if your CodeRabbit plan allows it:

```sh
TARS_CODERABBIT_REVIEWS_PER_HOUR=5 tars watch
```

This cap applies across all lanes using the shared TARS state database. Manual
and automatic reviews can use CodeRabbit's allowance in the meantime, so
CodeRabbit's latest limit notice can delay the queue.

## Create and manage lanes

When a lane creates a new AoE session, TARS waits for the agent's terminal UI
to be ready before sending its first prompt. This avoids losing that prompt
during session startup.

For a new GitHub issue, TARS asks the selected author for a branch-name suggestion in a bounded, read-only preflight. TARS validates a single machine-readable directive, falls back to a deterministic plan-first name if necessary, and then lets AoE create the worktree and launch the role-bound sessions:

```bash
tars lane start \
  --repo /absolute/path/to/main-checkout \
  --issue 44 \
  --author claude --reviewer codex --planning auto
```

The bounded preflight proposes the branch, AoE worktree name, and whether the issue needs a plan. `--planning auto` (the default) accepts that decision; use `always` or `never` to override it. An invalid or unsupported preflight falls back to the safer plan-first path, and lane start reports the fallback reason. The decision source and reason are also persisted and shown by `tars status`, so a planning lane can be diagnosed after startup.

For Codex or OpenCode authors, set `harnesses.<harness>.defaults.planning.model`
and `harnesses.<harness>.defaults.author.model` in TARS config, or override them
with `--plan-model` and `--author-model`.

```bash
tars lane start --repo /absolute/path/to/main-checkout --issue 44 \
  --author codex --planning always \
  --plan-model gpt-6.2-sol --author-model gpt-6-luna
```

The Codex author plans and revises on the planning model. After approval, TARS
compacts the same chat with `/compact` and waits for a completed native
compaction record. It verifies Default collaboration mode in `/status`, using
the default Shift+Tab shortcut if the chat is in native Plan mode. If the
planning and implementation models differ, TARS then confirms the switch with
`/model <model>`. The kickoff prompt ends the TARS planning restrictions and
authorizes work on the approved iteration. Follow-up handoffs use the active
model in that chat. TARS launches replacement author sessions with the
configured model for the lane's current phase. If only the planning model is
set, TARS resolves Codex's default implementation model in the worktree at startup.

The watcher continues processing other lanes while compaction runs. If the
transition fails, inspect the author session and run `tars lane diagnose`.
After confirming the implementation prompt was never delivered, use
`tars lane resume --worktree <path> --retry-compaction` to retry a failed
transition.

`--issue` requires an existing, open GitHub issue number. Although `gh issue view` also
accepts pull requests, TARS rejects PR URLs and mismatched issue numbers before
running the classifier or creating a lane. To continue an existing PR, use the
lane for its linked issue instead of passing the PR number to `lane start`.
TARS also rejects a second registered lane for the same repository and issue,
even with a different branch/worktree name. A stopped, blocked, or approved lane
keeps ownership until retired with `lane close`. Issue identity is persisted
for new lanes; older `issue-<number>-…` worktrees are matched using their Git
origin remote. Concurrent kickoffs for the same issue are serialized in the
shared TARS state database.

Preflight runs through the selected author harness in a temporary directory.
For every harness, the classifier uses `--classifier-model`, then
`harnesses.<author-harness>.defaults.classifier.model`, then the resolved author
model, then the harness default. OpenCode preflight uses `--pure` without project
configuration or external plugins. If the inherited author model cannot resolve
there, startup stops and asks for an available `--classifier-model` rather than
silently selecting a different model. Reviewer models do not participate in
classification. Explicit planning overrides skip
classification and its model validation.

Before preflight, TARS validates author/reviewer/planning overrides and configured
defaults. Use bare IDs with Codex (`--author-model gpt-6-luna`), and
`provider/model` with OpenCode (`--author-model openai/gpt-6-luna`). Explicit
and configured Codex models are checked against its model catalog for ChatGPT
sign-in with the OpenAI provider. OpenCode models are checked against the
effective `opencode models` catalog in the repository, including custom model
aliases, plugins and enabled/disabled provider/model filters. Nested model IDs
are supported. Classifier selections are separately checked in the same
temporary context and with the same configuration flags used for classification.
Catalog errors stop startup; no classifier fallback or lane creation occurs.
TARS never automatically refreshes the catalog; use `opencode models --refresh`
if needed. Catalog membership does not guarantee provider permissions, quota,
or endpoint health. API-key/custom-provider Codex models and other harnesses
receive syntax checks only; omitted selections use harness defaults.

After creating an unstarted author session and provisioning its new worktree,
TARS checks lane models again in that worktree before starting either agent
(including capture servers). Startup failures before registration clean up
the newly owned worktree and sessions. `lane start` refuses existing sessions;
use `lane register`/`lane watch` to adopt existing work instead.

For an OpenCode author with `planning: required`, TARS launches the `tars-plan` agent installed by `setup.mjs` in a TARS-managed OpenCode session and records its native ID. It can write only the durable `plans/` and `.agent-handoff/` artifacts. After plan approval, TARS invokes the default `Ctrl+X`, `C` compaction shortcut and waits for a completed native compaction record before switching to `build` and sending implementation work. The shortcut must retain its default binding. TARS reads OpenCode's local SQLite session database, so the watcher must use the same data directory as OpenCode. The watcher continues processing other lanes while it waits. A missing, failed, ambiguous, or timed-out result needs inspection; after inspecting the session, `tars lane resume --worktree <path> --retry-compaction` starts a fresh attempt.

For `planning: not_required`, TARS follows the original direct Build → code-review loop. The command prints the created worktree and both session IDs, then sends the appropriate opening issue prompt. It does not start another polling loop.

### Human plan review

New lanes assess database schema and data lifecycle changes, and changes to user-facing behavior or workflows, for human review. Add named criteria in the repository's `.tars/human-review.yaml`:

```yaml
criteria:
  payments-api: Any update to the interface of a payments API endpoint.
```

TARS snapshots these criteria when the lane starts. The author describes their impact in the plan and either author or reviewer can flag a criterion. The reviewer first approves the plan and proposes its iteration schedule; the author adds that schedule and budget to the plan, commits and pushes it, and the reviewer checks the complete plan again. TARS then comments on the lane's issue, mentioning the GitHub CLI's authenticated account and linking to the exact pushed commit. GitHub notification settings and self-mention behavior determine whether a notification is delivered.

Discuss feedback or explicit approval with the lane author. The author records approval with a relevant verbatim excerpt (up to 280 characters) and the message timestamp when available. TARS checks the plan commit and reviewer verdict before implementation. Feedback is recorded and included in the next handoff; the revised plan goes through reviewer approval and human review again. Each human feedback round gets a fresh plan-review retry allowance. The fallback command is:

```sh
tars lane approve-plan --issue <number> --plan-commit <sha> --verdict-id <id> --excerpt 'I approve this plan' --timestamp <ISO-time>
```

Omit `--timestamp` if unavailable; TARS records the time of entry instead. `tars lane plan-feedback` records feedback using the same lane, commit and verdict selectors. The commands queue a lane-local event; the watcher validates and records the decision and wakes the lane. Use `tars lane human-status --worktree <path>` to confirm the event was applied before revising the plan. The watcher checks for new events while the lane waits, with the 15-minute recovery check retained for missed wakeups. If notification delivery is uncertain, inspect the issue and lane state before taking action. The criteria are judgments made by the agents, not deterministic detection of all affected changes.

### Developer input and interventions

When the author needs direction, it can ask the developer to return to the lane:

```sh
tars lane request-human --issue 44 --kind input --reason 'Which scope should I use? Context: ...'
tars lane resolve-human --issue 44 --outcome intervened --summary 'Keep the original scope'
```

TARS generates request IDs. A resolution selects the sole open request automatically; specify `--request-id` if needed. An input request appears in `tars status` and `tars lane diagnose` and posts a GitHub issue comment mentioning the authenticated `gh` user. Include `--context-url <https-url>` to link a PR or other relevant context. It does not change the underlying lane state or suppress dispatch; the author must wait for the developer. The developer replies in the author session, and the author records the intervention before continuing.

For an implementation-time human-review criterion, use `--kind implementation-review --criterion <name>` instead. This stops dispatch and saves the prior lane state. `resolve-human --outcome intervened` restores that state after the developer intervenes. `halt-for-human` is a compatibility alias for this request.

Stops created by an older TARS version did not preserve the prior lane state. After inspecting such a lane and completing the intervention, recover it with `resolve-human --outcome intervened --request-id legacy --resume-state <state>`; supply the prior state explicitly rather than guessing. Supported states are `approved`, `implementing`, `reviewing`, and `watching`.

For a pending plan review, `resolve-human --outcome approved --excerpt 'I approve this plan'` or `--outcome feedback --feedback '...'` selects the current review and binds the event to its plan commit and verdict. `approve-plan` and `plan-feedback` remain aliases with their existing selectors. An approval requires the developer's explicit words; a feedback event must be processed before the author revises the plan. Reviewers review the revised plan before another human review.

All these commands write a lane-local event rather than the TARS database. With `--worktree`, they do not access that database; `--issue` reads it to find the lane. A `queued` response means the watcher has not necessarily recorded or sent it. Keep the watcher running and use `tars lane human-status --worktree <path>` to check whether the event was applied or rejected. The command reads a lane-local status snapshot without accessing the TARS database. If a notification's status is `uncertain`, inspect the GitHub issue first. Then use `tars lane recover-human-notification --issue 44 --request-id <id> --outcome sent` if the comment exists, or `--outcome retry` if it does not. The watcher does not automatically retry an uncertain delivery.

### Investigate a lane

For a newly launched lane with Codex/OpenCode in both roles, add
`--investigate capture` to `lane start`. Once both sessions are idle or waiting,
run:

```bash
tars lane investigate --issue 44 --output /absolute/path/to/navigation-report.md
```

The default built-in question diagnoses repository navigation efficiency across
both roles. TARS prepares a cached evidence snapshot and launches a read-only
Codex analyst, then validates and renders its report as Markdown. Codex must be
installed and authenticated even when OpenCode is the author. For a different
question, use `--ad-hoc "<question>"` and optional `--report-guidance`.

Existing snapshots are reused. To include newer lane activity, run
`tars lane evidence --issue 44 --force` before investigating again. Reports
are printed to the terminal; `--output` also saves a file and refuses to
overwrite an existing one. Closed lanes are not supported.

See [Investigate an active lane](../../README.md#investigate-an-active-lane)
for capture setup, question examples, evidence queries, citation lookup,
cache cleanup, and analyst permissions.

### Claude Code productivity note

TARS currently launches Claude Code with its normal `claude` command, so its
user-level permission mode applies to every new Claude lane. To reduce routine
permission prompts on a trusted local machine, set this in
`~/.claude/settings.json`:

```json
{
  "permissions": { "defaultMode": "auto" }
}
```

`auto` uses Claude Code's safety checks rather than unconditionally approving
all actions. TARS does not yet expose this as a lane-level option; see the
backlog for harness-controlled launch settings.

Run one watcher to serve every registered lane:

```bash
tars watch
```

Register an existing worktree/session pair without creating a competing watcher:

```bash
tars lane register --worktree /absolute/path/to/worktree
```

After the approved branch has been merged and its issue closed, retire the lane
through TARS rather than Git directly:

```bash
tars lane close --worktree /absolute/path/to/worktree
```

For lanes created with `lane start`, you can use the issue number instead:

```bash
tars lane close --issue 44
```

TARS resolves only one registered worktree matching its `issue-44-<slug>`
naming convention. If none or more than one match, it fails and requires the
explicit `--worktree` path instead.

This removes the reviewer AoE session first, then has AoE remove the author
session together with its managed worktree and local branch. It only accepts an
`approved` registered lane, refuses a worktree shared with unrelated AoE
sessions, and retains the lane record if AoE cannot complete cleanup.

For a repository configured with `"workspaceProvider": "clove"`, TARS
attaches the sessions to a Clove workspace and asks Clove to remove it. Clove
must be installed and initialized, and currently this integration uses Clove's
macOS `--path` interface. Shared setup and copying belong in `.clove.toml`;
the effective TARS `worktreeFiles` must be empty. A busy mount or incomplete
removal remains visible in `tars status`; stop the processes reported by
`clove ps` and retry the same `lane close`. If an interrupted creation reports
leftovers, inspect `clove list` and `clove gc --json`. TARS does not apply GC.
Clove can retain a branch with unpushed work; preserve or remove it deliberately
before retrying close. A missing mount does not prevent selecting the lane.

To abort a lane before approval, first stop both author and reviewer AoE
sessions. Once AoE reports both tmux panes as dead, use the explicit override:

```bash
tars lane close --issue 44 --force
```

`--force` does not terminate agents. It only permits a non-approved cleanup
after verifying that both registered session panes are already dead (and makes
the same verification for an approved lane when supplied).

### Recover an accidentally stopped lane session

If an AoE shortcut has stopped a role session or placed its worktree in AoE
trash, restore that role using the registered absolute worktree path:

```bash
tars lane recover \
  --worktree /absolute/path/to/worktree \
  --role author
```

Recovery restores only the named role, validates its registered harness and
worktree, restores its lane group, and starts it if it is not running. It also
repairs AoE's temporary relative `.git`-pointer issue when needed during a
trash restore. It does not replay a coordinator prompt or advance the lane;
explicitly tell the recovered harness what to do next after inspecting the
reported lane state. `--worktree` is required because issue numbers can collide
across repositories.

## Safe lane resume and recovery

An interrupted watcher, a restarted machine, or a session that dies after a
prompt is recorded can leave a lane with recorded-but-unprocessed deliveries or
stale state. `lane resume` resumes from durable handoffs, the dispatch journal,
and session liveness. It sends the single pending action or retries a stale
recorded delivery. If a saved block remains after limits were raised, it clears
that stop under the dispatcher claim when one pending event is within limits
and no unresolved reviewer blocker exists. Busy lanes are left running;
exhausted budgets and reviewer blockers are explained without bypassing them.

```bash
tars lane resume --worktree /absolute/path/to/worktree

# Inspect without sending prompts or changing the lane.
tars lane diagnose --worktree /absolute/path/to/worktree

# Re-create a missing registered session, then continue.
tars lane resume --worktree <path> --create-sessions
```

`--dispatch` remains accepted for compatibility; resume dispatches by default.

Verdicts:

| Verdict | Meaning | Recovery |
|---|---|---|
| `needs_dispatch` | One actionable pending handoff; target session is idle/waiting. | `lane resume` |
| `stale_delivery` | A recorded delivery has no advancement, its session is idle, and it is older than 10 minutes — the prompt likely never took effect. | `lane resume` (re-journals and re-dispatches once) |
| `in_flight` | Already progressing: target session is busy, or a recent delivery/compact transition is waiting. | none |
| `no_action` | Nothing pending — delivery complete, or the lane is awaiting the agent's next handoff. | none |
| `sessions_missing` | A registered session is absent from AoE, or its id no longer matches the lane's worktree and role. | `--create-sessions` |
| `inactive_sessions` | A session is dead or has no runtime record. | none (stop/remove via AoE, then `--create-sessions`) |
| `ambiguous` | Multiple pending events, multiple unconfirmed deliveries, or state contradicts the handoff evidence. All candidates are listed; nothing is guessed. | none |
| `blocked` | A saved stop, reviewer blocker, or exhausted limit prevents progress. | `lane resume` clears a stale stop when current limits permit; resolve reviewer blockers or raise exhausted limits first. |

Dispatch goes through the same `dispatchLane` path as the watcher, so at most
one prompt is sent per resume, the normal state transitions apply, and
already-dispatched events are never re-sent unless the delivery is
`stale_delivery` and the operator chose to retry it.

A per-lane claim (in the state SQLite store) guarantees one dispatcher per lane:
the watcher's `processLane` and `lane resume` both take the claim
before sending, and the stale-delivery path holds it across clearing the journal
marker through the re-dispatch. Claims are ownership-aware leases: while a
dispatch is active (including across an awaited prompt send) the holder renews
the claim, so it never ages into the takeover timeout; a claim genuinely
abandoned by a crashed process is stolen after one minute, and a stale takeover
cannot be undone by the previous owner's delayed release. As a fallback, still
stop the shared watcher before a manual `--dispatch`, especially for a
`stale_delivery`: a concurrently running watcher could otherwise observe the
cleared marker and dispatch the same event.

## Protocol additions

Only handoffs carrying all of `id`, `workflow_id`, and integer `round` are actionable. This leaves existing handoff history safe to retain.

Before implementation, OpenCode can request a plan review from the lane worktree:

```yaml
id: 53-plan-review-1
type: plan-review
created_by: opencode
workflow_id: 53
round: 1
target:
  - plans/the-plan.html
```

Codex replies in that same worktree with `type: plan-review-verdict`, the same
`workflow_id` and `round`, `responds_to` set to the request id, and an
`approved`, `changes_requested`, or `blocked` outcome. Plan approval wakes
OpenCode through a lane-local compact → Build transition; it is not a terminal
lane approval and never creates a pull request. Plan changes requested wake
OpenCode to revise and republish the plan at the next round. Each transition is
persisted per lane, so concurrent lanes progress independently.

An approved plan verdict also contains an ordered `Implementation Iterations`
schedule, an `iteration_count` frontmatter value, and the implementation's
review budget in one of two forms:

- `review_budget`: an explicit total, including the PR reserve. TARS enforces a
  minimum of `3 × iteration_count + 3`.
- `review_budget_per_iteration`: an allowance of at least three retries per
  iteration. TARS multiplies it by `iteration_count` and adds three PR retries.

These retries form a shared implementation allowance; they are not a hard cap
on each individual iteration. For three iterations, the minimum total is 12:
nine implementation retries and three protected PR retries. Initial submissions,
approvals, and iteration advances consume no retries.

TARS starts only iteration 1. Each iteration must commit, publish an `implementation-response` with its
`iteration`, and receive Codex approval before TARS starts the next one. A
requested change stays in the current iteration. Only approval of the final
iteration invokes the normal push-and-create-PR handoff. Direct Build lanes
remain a single iteration without extra plan-review steps.

After committing and verifying code, the author writes an
`implementation-response` draft outside `.agent-handoff/`, omitting the SHA:

```yaml
id: calendar-fix-r2-response
type: implementation-response
workflow_id: calendar-fix
round: 2
iteration: 1
```

Run `tars handoff publish --file <draft-path>` from the lane worktree (or pass
`--worktree <path>`). TARS obtains the full commit SHA directly from Git HEAD,
inserts `head_commit`, validates the metadata, and publishes the complete file
atomically as `.agent-handoff/inbox/<id>.md`. Existing files are never replaced;
use a new handoff id for the next response. The draft's other fields and body
are preserved. Any supplied `head_commit` is replaced by the Git value.

Both `tars handoff validate --path <file>` (run in the lane worktree) and the
coordinator check that implementation references are full SHAs naming available
commit objects. Invalid references enter `invalid_handoff` before review is
dispatched; correcting the handoff allows the coordinator to continue. Already
dispatched history is retained without revalidation or substitution with HEAD.

Codex writes a `code-review` handoff:

```yaml
id: calendar-fix-r2-review
type: code-review
workflow_id: calendar-fix
round: 2
iteration: 1
outcome: changes_requested # approved | changes_requested | blocked
```

An implementation response wakes only that lane's Codex session. `changes_requested` wakes only its OpenCode session. On `approved`, the coordinator wakes OpenCode once to record the completed handoff, push the approved branch, and create a pull request; it then marks the lane approved. A `blocked` verdict stops the lane, as does a round above the plan-review cap or an exhausted review budget. Events are journaled in SQLite after successful delivery, making scans idempotent across restarts.

## Review budgets and the plan-review retry cap

TARS enforces two independent limits, persisted separately per lane:

- `max_rounds` (default 5) is the **plan-review retry cap**. It bounds only the
  pre-approval planning phase of plan-first lanes and is the whole-lifecycle cap
  for direct-build lanes (which have no reviewer-selected budget).
- `review_budget` is the **implementation-phase review budget**, chosen by the
  reviewer at plan approval and persisted separately from `max_rounds`. TARS
  enforces at least three retries per iteration plus three PR retries. The PR
  reserve cannot be consumed until the lane enters `post_pr_feedback`. Legacy
  lane budgets remain unchanged until updated or a new plan is approved.

Once a plan is approved, `round` is ordering/correlation metadata only and never
caps implementation work. Each implementation-phase `code-review` with
`outcome: changes_requested` consumes exactly one unit of the budget at the
moment TARS dispatches it to the author; planned iterations, approvals, and
implementation responses never consume it. A `blocked` verdict stops the lane
without consuming the budget. When the budget is exhausted, a new
`changes_requested` blocks the lane with reason `review_budget` (surfaced by
`lane resume`). Direct-build lanes and the pre-approval planning phase stay
bounded by `max_rounds`.

To recover an exhausted budget, raise it and resume the lane; the consumed
counter is never reset:

```bash
tars lane set-max-rounds --issue 44 --review-budget 10 --resume
```

Use either `--worktree <path>` or `--issue <number>` to select the lane. An
issue number must identify exactly one registered lane; when it is ambiguous,
select the lane by worktree path. The same command still adjusts `max_rounds`
and requires at least one of `--max-rounds` / `--review-budget`.

## Re-reviewing feedback on an existing PR

When the watcher detects a new eligible GitHub review, it first compacts the
author and reviewer sessions in sequence, then sends the saved feedback to the
author. TARS waits for a new completed native compaction record for each role;
the watcher can process other lanes while waiting. Codex uses `/status` to
identify the terminal's current thread and `/compact` to request compaction;
TARS reads its thread history without resuming the thread or taking its writer.
OpenCode uses its recorded native session ID and the default `Ctrl+X`, `C`
shortcut. Both sessions must be idle or waiting. This automatic transition
currently supports Codex and OpenCode roles; other harnesses are skipped and
reported by the watcher.
Use `tars lane diagnose` to inspect a failed transition and, after inspecting
the affected session, `tars lane resume --worktree <path> --retry-compaction`
to retry. An uncertain feedback delivery needs manual reconciliation rather than
an automatic retry. Manual reopens that the author has already published are
handled as handoffs, since TARS cannot compact before work that already happened.

An approved lane stays idle unless OpenCode publishes a new committed
`implementation-response` with boolean `reopen: true`. This is the deliberate
re-entry point for GitHub, CodeRabbit, or user PR feedback. The shared watcher
wakes the lane's Codex session, and normal `changes_requested`/approval handling
continues. Once Codex approves, TARS tells OpenCode to push to the existing PR;
it does not create another PR.
