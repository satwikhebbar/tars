# TARS

TARS is the shared home for local multi-agent orchestration: reusable skills,
durable handoff protocols, and automation that coordinate CLI harnesses through
Agent of Empires (AoE).

Its current workflow creates one lane per git worktree. You select an author
and reviewer harness independently; TARS wakes the role-bound sessions until
the approved branch is ready for a pull request. The same harness can fill both
roles in separate sessions.

## Supported harnesses

TARS currently supports these AoE-backed harnesses in either role:

- OpenCode
- Codex
- Claude Code
- Cursor

`node setup.mjs` discovers which are installed locally, lets you select default
roles, and provisions TARS requirements for every supported installed harness.
It also installs the TARS-owned `tars` controller command in `~/.local/bin`.

## Prerequisites

Before continuing, make sure the following commands are available in the
environment where AoE launches agent sessions:

- A recent [Node.js runtime](https://nodejs.org/en/download) with `node:sqlite`
  support.
- [tmux](https://github.com/tmux/tmux/wiki/Installing) and
  [Agent of Empires (AoE)](https://github.com/agent-of-empires/agent-of-empires/blob/main/docs/installation.md)
  installed and usable as `aoe`. AoE's tmux-backed sessions must be able to
  launch the author and reviewer harnesses selected during setup.
- At least one supported harness installed and authenticated for each role you
  intend to use. Setup offers only harnesses reported as installed by
  `aoe agents`. If using Codex from the ChatGPT desktop app, expose its
  executable on `PATH` before launching AoE.
- [GitHub CLI (`gh`)](https://cli.github.com/manual/) authenticated for the
  target project; `lane start` reads the issue title and body.
- A target Git repository whose TARS-provisioned shared skills describe how to
  work its issues (for example, its issue-kickoff workflow).

## One-time setup

Clone TARS, then install the default TARS skills and portable controller command
for fresh agent sessions:

```bash
git clone https://github.com/satwikhebbar/tars.git
cd tars

npm ci --prefix automations/review-loop
node setup.mjs
```

Install [Lefthook](https://github.com/evilmartians/lefthook) and enable the
repository's Git hooks before making commits:

```bash
lefthook install
```

The pre-commit hook runs the full review-loop test suite. If it fails, the
commit is stopped.

To install skills selectively, use the skill installer directly:

```bash
# Install or update one Codex skill.
node skills/install.mjs codex handoff-review --force

# Install an additional OpenCode skill used by your project.
node skills/install.mjs opencode close-issue --force
```

`setup.mjs` discovers installed AoE harnesses, asks for default author and
reviewer roles on first run, and updates every supported installed harness's
TARS-managed requirements. Run this non-interactive command after adding a
supported harness to your device:

```bash
node setup.mjs provision
```

This refreshes only TARS-owned global files, including the `tars` command.
Ensure `~/.local/bin` is on `PATH` in the environment that launches AoE and its
agent sessions. Cursor's required rule is
worktree-local, so TARS provisions it when a Cursor lane is created. Selective
installers copy skills into the agent's global configuration, so use `--force`
when updating one that is already installed. Start new AoE sessions after an
update; an already-running agent may still have its earlier skill instructions
in context.

Lane creation can also copy project-local files from the source repository into
each new worktree. Add a `worktreeFiles` array to
`<repository>/.tars/config.json`; paths are relative to the `--repo` root and
the worktree respectively. A string uses the same relative path for both sides,
while an object can rename it:

```json
{
  "worktreeFiles": [
    ".env.local",
    { "source": "config/dev.local.json", "destination": "config/local.json" }
  ]
}
```

TARS merges this repository-local configuration with device defaults from
`~/.config/tars/config.json`, with repository values taking precedence. TARS
copies these entries after AoE creates the worktree and before the author
session receives its opening prompt. Source entries must exist; absolute paths
and paths that escape either root are rejected. Keep `.tars/` ignored when the
configuration names local secrets or machine-specific paths.

### Clove workspaces

On macOS, a repository can opt into [Clove](https://clove.fast/) for new
lanes by installing Clove, initializing the repository with `clove init`, and
setting its `.tars/config.json` to include:

```json
{
  "workspaceProvider": "clove",
  "worktreeFiles": []
}
```

Put shared setup and local-file copy rules in the repository's `.clove.toml`;
keep the actual local files and secrets out of Git. Clove owns image setup,
refresh and file copying. Files selected for copying can be stored in Clove's
local golden image as well as in lane workspaces, so protect and clean up those
local copies as you would the originals. Move any TARS `worktreeFiles` entries to Clove:
TARS rejects a Clove lane when the effective configuration still contains
such entries, including entries inherited from device defaults. An explicit
empty array overrides inherited entries. Use `clove config`, `clove setup`
and `clove refresh` to inspect and maintain the resolved setup.

`lane start`, `lane recover` and `lane close` retain their usual roles. TARS
records workspace ownership and uses Clove to remove it; other repositories
continue to use AoE-managed worktrees. If a mount is busy, `lane close` reports
pending cleanup and retains the lane. Stop the processes shown by `clove ps`
and retry `lane close` with the same issue or worktree path. `tars status` also
shows incomplete provisioning and cleanup. If Clove reports interrupted
operation leftovers or retains a branch with unpushed commits, inspect and
resolve those before retrying; TARS will not silently delete the retained work.
Clove's `--force` can force-unmount a busy filesystem; TARS checks for processes
before using it to discard dirty work. Repository-local databases, ports and
external services follow the repository's own configuration.

### OpenCode planning agent

For a plan-first lane with OpenCode as author, TARS launches its custom
`tars-plan` agent rather than OpenCode's built-in read-only `plan` agent. TARS
needs the author to revise and commit the durable plan and publish review
handoffs while keeping implementation work gated on plan approval. The custom
agent is therefore scoped to planning artifacts and handoffs, then TARS moves
the author to OpenCode Build mode after plan approval. TARS switches the live
primary session to OpenCode's native `build` agent and verifies the visible
agent before sending implementation work, so subsequent turns remain in Build
mode rather than returning to `tars-plan`.

This is currently the only harness-specific planning agent. Other supported
author harnesses use their normal author mode; TARS may add equivalent agents
as their planning behavior and permissions are validated. The supported opt-out
is `--planning never`, which runs TARS's direct Build → review workflow. There
is no opt-out that substitutes OpenCode's built-in read-only Plan agent while
retaining TARS plan-review handoffs.

## Start using TARS

Run one long-lived watcher from the TARS checkout. It serves every registered
lane, dispatching handoffs and monitoring eligible pull requests.

```bash
tars watch
```

In another terminal, create a lane for an issue. TARS asks the selected author
for a bounded branch/worktree suggestion when its harness supports preflight,
lets AoE create the worktree and role-bound sessions, then sends the author the
appropriate opening prompt. Defaults come from `setup.mjs`; pass `--author` and
`--reviewer` to override them for this lane:

```bash
tars lane start \
  --repo /absolute/path/to/main-checkout \
  --issue 44 \
  --author opencode --reviewer codex \
  --planning auto
```

[Human plan review](automations/review-loop/README.md#human-plan-review) gates plans that match configurable criteria and records feedback and approval against the reviewed version.

Use `--planning always` to require a plan-first lane, or `--planning never`
for direct implementation. A plan-first lane can use a configured planning
model:

```bash
tars lane start \
  --repo /absolute/path/to/main-checkout \
  --issue 44 \
  --planning always \
  --plan-model deepseek/deepseek-flash
```

Model identifiers use the selected harness's syntax: OpenCode expects
`provider/model` (such as `openai/gpt-6-luna` or `deepseek/deepseek-flash`);
Codex expects a bare model ID (such as `gpt-6-luna` or `gpt-6.1-sol`).
TARS accepts `--author-model` and `--reviewer-model` for per-lane overrides.
For a Codex author, `--plan-model gpt-6.2-sol --author-model gpt-6-luna`
uses Sol for planning and switches the same chat to Luna after plan approval.
Before classification or lane creation, it checks resolved OpenCode author,
reviewer and planning selections against `opencode models` in the repository.
This includes configured custom providers, model aliases, plugins and model
filters; nested IDs such as `openrouter/anthropic/claude-model` stay intact.
The command inherits the environment and relevant harness launch options.
TARS also checks explicit/configured Codex selections against its catalog when
signed in with ChatGPT and using the OpenAI provider. Interactive lanes check
the version reported by the running local Codex daemon when the launch uses
it. Classification uses the standalone CLI's catalog because it runs through
`codex exec`. API-key/custom-provider Codex models and other harnesses receive
syntax checks only.
Catalog failures stop startup. TARS does not automatically refresh catalogs;
run `opencode models --refresh` yourself if OpenCode's catalog is stale.
Catalog membership cannot guarantee remote permissions, quota or endpoint health.
Omitting a model lets the harness choose its default.

Codex owns its shared background app server. Use `codex app-server daemon
version` to compare the CLI and daemon versions, and `codex app-server daemon
update` to upgrade the daemon. For a daemon startup failure after removing its
original worktree, run `codex app-server daemon restart` from a stable directory.
Updates and restarts can interrupt other Codex sessions.

Classification runs through the author harness in a temporary directory.
Classifier model precedence is `--classifier-model`, then the configured
`harnesses.<author-harness>.defaults.classifier.model`, then the resolved author
model, then the harness default. OpenCode uses `--pure` without project configuration
or external plugins. If the inherited author model is unavailable in that
environment, startup stops with an error asking for `--classifier-model`;
TARS does not silently substitute another model.
Classifier selections are validated in their actual temporary execution context
before classification; configuration errors stop startup rather than falling
back. `--planning always|never` skips classification and its model check.

Lane start creates a new, unstarted author session, provisions the worktree,
and revalidates lane models there before either agent starts. A failed startup
cleans up the newly created lane before registration. Existing AoE sessions
must use `lane register` or `lane watch` rather than `lane start`.
To configure defaults, add role
defaults under the selected harness in the global or repository `.tars/config.json`:

```json
{
  "harnesses": {
    "codex": {
      "defaults": {
        "planning": { "model": "gpt-6.2-sol" },
        "author": { "model": "gpt-6-luna" },
        "reviewer": { "model": "gpt-5.6-terra" }
      }
    },
    "opencode": {
      "defaults": {
        "author": { "model": "<author-model>" },
        "classifier": { "model": "deepseek/deepseek-flash" },
        "planning": { "model": "deepseek/deepseek-flash" }
      }
    }
  }
}
```

Repository configuration overrides global configuration, and explicit CLI
model flags override both.

TARS prints the worktree path, author session ID, reviewer session ID, and
branch. Use AoE's normal tmux interface to observe either session; do not
create a second session for either role in the same lane.

## Review-loop lifecycle

```mermaid
flowchart TD
  subgraph plan_first["Plan-first lane"]
    plan["Author writes a plan"] --> plan_handoff["Plan-review handoff"]
    plan_handoff --> plan_review["Reviewer reviews the plan"]
    plan_review --> plan_approved["Approved verdict + iteration schedule"]
    plan_approved --> start_iteration["TARS starts iteration 1 in Build mode"]
    start_iteration --> build["Author commits an implementation response"]
    build --> code_review["Reviewer reviews the code"]
    code_review -->|"Changes requested"| revise["Author revises the same iteration"]
    revise --> build
    code_review -->|"Approved; more iterations remain"| next_iteration["TARS starts the next iteration"]
    next_iteration --> build
    code_review -->|"Final approval"| create_pr["Author pushes the branch and creates a PR"]
  end

  subgraph direct_build["Direct-build lane"]
    direct_commit["Author commits an implementation response"] --> direct_review["Reviewer reviews the code"]
    direct_review -->|"Changes requested"| direct_revise["Author revises and commits"]
    direct_revise --> direct_commit
    direct_review -->|"Approved"| direct_pr["Author pushes the branch and creates a PR"]
  end

  subgraph pr_feedback["Existing PR feedback"]
    feedback["Watcher detects eligible feedback, or operator asks author"] --> follow_up["Author commits a marked follow-up handoff"]
    follow_up --> reopen["TARS reopens the approved lane for reviewer review"]
    reopen --> feedback_review["Reviewer reviews the follow-up"]
    feedback_review -->|"Changes requested"| feedback_revise["Author repairs and commits"]
    feedback_revise --> follow_up
    feedback_review -->|"Approved"| feedback_push["Author pushes the follow-up to the existing PR"]
  end
```

The reviewer uses an approved plan verdict to recommend the smallest sensible
set of independently buildable and testable iterations. On approval the verdict
also selects the implementation's review budget — either `review_budget` (an
explicit total including the PR reserve) or `review_budget_per_iteration`
(an allowance multiplied by `iteration_count`, plus the PR reserve). TARS
enforces a minimum allowance of three retries per iteration and protects three
additional retries for PR feedback. A three-iteration plan therefore receives
at least 12 retries: nine for implementation and three reserved for the PR.
TARS persists it separately from the pre-approval `max_rounds` plan-review cap;
only reviewer `changes_requested` cycles consume it, and the lane blocks with
reason `review_budget` when it is exhausted. Raise it to recover:
`tars lane set-max-rounds --issue <number> --review-budget <n> --resume` (or
select the lane with `--worktree <path>` when the issue number is ambiguous).
TARS stores the current
iteration per worktree, so multiple plan-first and direct-build lanes can
advance concurrently without crossing handoffs.

The shared watcher checks approved lanes every 15 minutes for unresolved inline
threads in submitted reviews on open, non-draft PRs. It sends eligible feedback
to the author for a follow-up through the existing review loop. Both AoE
sessions must be running, and `gh` must be authenticated. Automatic feedback
handling supports Codex and OpenCode roles; you can also ask the author to use
`address-pr-feedback` directly. The watcher also detects merged PRs and asks the
author to close the issue, and sends confirmed merge conflicts through the
review loop after eligible review threads are resolved. See the [polling scope
and setup](automations/review-loop/README.md#pick-up-submitted-pr-reviews) for
eligibility and recovery details.

The watcher also queues retries for rate-limited CodeRabbit reviews on eligible
lane PRs. After CodeRabbit's reported wait, it posts `@coderabbitai review`,
with a default limit of one request per rolling hour across the shared TARS
state. See [CodeRabbit retries](automations/review-loop/README.md#retry-rate-limited-coderabbit-reviews)
for eligibility and configuration.

## Day-to-day lane commands

```bash
# Inspect all persisted lanes.
tars status

# Register an already-created AoE author/reviewer pair; the shared watcher serves it.
tars lane register --worktree /absolute/path/to/worktree

# Start a one-off watcher while registering an existing pair (advanced use).
tars start --worktree /absolute/path/to/worktree

# Retire a merged, approved lane. This also works if an invalid stale handoff
# temporarily masks an otherwise approved lane. AoE removes its own worktree
# and branch.
tars lane close --issue 44

# Abort only after both registered AoE panes have been stopped and are dead.
tars lane close --issue 44 --force

# Resume waiting work, including a stale block whose current limits allow progress.
tars lane resume --issue 44

# Inspect a stuck or interrupted lane without sending prompts.
tars lane diagnose --issue 44

# Ask the developer for input, then record their direction after they return.
tars lane request-human --issue 44 --kind input --reason 'Which scope should I use?'
tars lane resolve-human --issue 44 --outcome intervened --summary 'Keep the original scope'
```

These human-intervention commands queue lane-local events; the watcher records
them and sends the GitHub notification. See the review-loop reference for
status checks, plan approvals, and implementation-time review stops.

See the [review-loop reference](automations/review-loop/README.md) for all
flags, persisted state, and handoff metadata. The canonical skill packages are
under [`skills/`](skills/), and the tool-neutral handoff contract is under
[`protocols/`](protocols/). See [beta features](BETA.md) for capabilities still
in development.
