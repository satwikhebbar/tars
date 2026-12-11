---
name: handoff-review
description: Publish or consume durable TARS review handoffs in .agent-handoff/. Use when acting as a lane author or reviewer, reviewing plans or commits, or responding to a TARS coordinator prompt.
---

# TARS Handoff Review

The current lane uses `.agent-handoff/` as a durable queue. Work only in the current lane worktree. TARS assigns your role in its prompt.

## Author

For the first author handoff, copy `workflow_id`, `round`, and any assigned
`iteration` from the opening prompt. Use the templates and
`tars handoff validate --path <handoff-file>` for handoff mechanics; if the
prompt lacks `workflow_id`, ask the coordinator for it. Keep metadata lookup in
the prompt and current lane; shared source and runtime folders are not lookup
paths. Read current-lane handoffs only when determining a later round, response
target, or assigned iteration.

- After committing verified code, write an implementation-response draft outside `.agent-handoff/` and omit `head_commit`. Run `tars handoff publish --file <draft-path>` from the lane worktree. The command inserts the full SHA from Git HEAD, validates, and atomically publishes to `.agent-handoff/inbox/<id>.md`; success prints the published path. Use a new id for a later response.
- After committing a plan, draft its plan-review handoff outside `.agent-handoff/` and run `tars handoff publish --file <draft-path>` from the lane worktree. The command binds the request to the committed plan and publishes it atomically.
- Set `created_by: author`; preserve `workflow_id`, increment `round`, and copy any assigned `iteration`. Before publishing, run `tars handoff validate --path <handoff-file>` and correct every reported error.
- When changes are requested, consume the reviewer handoff, make and verify the requested change, commit, then publish the next author response.
- During implementation, if a newly discovered change matches a supplied criterion and was not covered by the approved plan, run `tars lane request-human --kind implementation-review --worktree <path> --criterion <name> --reason <explanation>` and wait for the developer. Record their direction with `tars lane resolve-human --outcome intervened --worktree <path> --summary <direction>` before continuing.
- When blocked on other developer input, use `tars lane request-human --kind input --worktree <path> --reason <question and context>`, wait for the developer, and record their direction with the same `resolve-human` command. A queued command is not yet recorded: check `tars lane human-status --worktree <path>` and confirm the event was applied before continuing.
- For feedback on an already-approved pull request, include `reopen: true` in the implementation response. It reopens the lane and routes the response to the reviewer.

### Implementation response

Use the target repository's live-test selection guide to assess the cumulative
change when a guide is available (in Kipp, see `docs/live-test-selection.md`).
Run the selected and carried-forward scenarios on the commit you will submit.
Use the repository's scenario IDs. In `live_test_results`, list one result per
scenario as `<scenario-id> <Passed|Failed|Blocked> <full-commit-sha>`. Under
`## Verification`, record the affected behavior, scenario, exact command, tested
SHA, result, and evidence that the named scenario actually ran before marking it
`Passed`. Use `Not applicable` in prose when no live check applies. A round with
no new live-test requirements still needs passes for carried-forward scenarios.

When a required run needs developer action, use the human-input flow above.
Name the scenario, the blocker, and what the developer needs to provide or do.
Wait, record the intervention, confirm it was applied, and rerun before
submitting. Describe any blocker and available deterministic evidence in
`## Verification`. A human response or deterministic pass leaves the live
requirement open until the required scenario passes.

```markdown
---
id: issue-<number>-implementation-<round>
type: implementation-response
status: ready
created_by: author
workflow_id: <workflow-id>
round: <round>
# Include this field only for a plan-first lane:
iteration: <iteration>
# Include for feedback on an already-approved pull request:
reopen: true
# When live scenarios apply, list one result per scenario.
live_test_results:
  - '<scenario-id> Passed <full-commit-sha>'
# tars handoff publish inserts head_commit from Git HEAD.
cleanup: archive
---

## Summary

## Verification
```

### Plan review

Assess the criteria supplied by TARS in the plan's Human Review Impact section. Put matched criterion names in the `human_review_criteria` list. When TARS asks for the iteration schedule in the plan, copy the approved schedule and budget, commit and push, and set `schedule_for` to the specified verdict id in the new handoff. Include the recorded human feedback verbatim and explain the resulting changes in each handoff for that feedback round. Wait for the reviewer and, when requested, the human before implementation.

```markdown
---
id: issue-<number>-plan-review-<round>
type: plan-review
status: ready
created_by: author
workflow_id: <workflow-id>
round: <round>
target:
  - plans/<plan-file>.md
# If criteria match, include their names:
human_review_criteria:
  - database
# When requested by TARS, include schedule_for: <verdict-id>.
cleanup: archive
---

## Summary
```

## Reviewer

- For a plan request, write exactly one `plan-review-verdict`; for an implementation response, write exactly one `code-review`.
- Set `created_by: reviewer`, copy `workflow_id`, `round`, `iteration` when supplied, and set `responds_to` to the request id. Before publishing, run `tars handoff validate --path <handoff-file>` and correct every reported error.
- Use outcome `approved`, `changes_requested`, or `blocked`. An approved plan must include positive `iteration_count`, a numbered implementation-iterations schedule, and the review budget the implementation may consume: either `review_budget <total including PR reserve>` or `review_budget_per_iteration <allowance>`. Allow at least three `changes_requested` retries per iteration, plus three reserved for PR feedback. TARS enforces this minimum and protects the PR reserve until the lane enters PR feedback. The initial submission and approvals consume no retries.
- Review only the requested plan or immutable commit. Do not edit implementation files.
- For a plan, assess the supplied human-review criteria independently and include matched names in `human_review_criteria` on the verdict, including matches missed by the author. If the request has `schedule_for`, verify that the complete iteration schedule and budget are in the plan before approving.
- During implementation, if a newly discovered change matches a supplied criterion and was not covered by the approved plan, run `tars lane request-human --kind implementation-review --worktree <path> --criterion <name> --reason <explanation>` and wait for the developer. Record their direction with `tars lane resolve-human --outcome intervened --worktree <path> --summary <direction>` before continuing.

### Code review method

For an `implementation-response`, read and follow [CODE-REVIEW.md](references/CODE-REVIEW.md) before reviewing the commit.
