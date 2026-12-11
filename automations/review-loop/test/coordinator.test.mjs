import assert from "node:assert/strict"
import { mkdir, mkdtemp, rename, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { laneLimitViolation, reviewBudgetFor, ReviewLoopCoordinator } from "../lib/coordinator.mjs"
import { StateStore } from "../lib/state.mjs"

test("plan budgets enforce three retries per iteration plus a protected PR reserve", () => {
  assert.equal(reviewBudgetFor({ iteration_count: 3, review_budget_per_iteration: 2 }), 12)
  assert.equal(reviewBudgetFor({ iteration_count: 3, review_budget: 5 }), 12)
  assert.equal(reviewBudgetFor({ iteration_count: 3, review_budget: 20 }), 20)
  assert.equal(reviewBudgetFor({ iteration_count: 3, review_budget_per_iteration: 4 }), 15)
  const lane = { planning: "required", planVerdictId: "plan", phase: "building", reviewBudget: 12, reviewBudgetConsumed: 9, prReviewReserve: 3 }
  const retry = { reviewKind: "code", outcome: "changes_requested", round: 20 }
  assert.equal(laneLimitViolation(lane, retry), "review_budget")
  for (const consumed of [9, 10, 11]) {
    assert.equal(laneLimitViolation({ ...lane, phase: "post_pr_feedback", reviewBudgetConsumed: consumed }, retry), null)
  }
  assert.equal(laneLimitViolation({ ...lane, phase: "post_pr_feedback", reviewBudgetConsumed: 12 }, retry), "review_budget")
})

test("implementation response wakes only the registered Codex session once", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "done/response.md",
    `id: fix-r1-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\nhead_commit: abc123`,
  )
  const result = await fixture.coordinator.processAll()
  assert.equal(result[0].action, "sent:codex")
  assert.deepEqual(
    fixture.aoe.sent.map((entry) => entry.sessionId),
    ["codex-1"],
  )
  await fixture.coordinator.processAll()
  assert.equal(fixture.aoe.sent.length, 1)
  fixture.state.close()
})

test("captured handoff prompt and journal share a unique native dispatch ID", async () => {
  const fixture = await laneFixture({ investigationCapture: "capture" })
  await writeWorkflowHandoff(fixture.worktree, "done/response.md",
    `id: capture-response\ntype: implementation-response\nworkflow_id: capture\nround: 1\nhead_commit: abc123`)
  await fixture.coordinator.processAll()
  const [, id] = fixture.aoe.sent[0].message.match(/\[TARS dispatch ID: ([0-9a-f-]{36})\]/) ?? []
  assert.ok(id)
  const record = [...fixture.state.dispatchRecords(fixture.worktree).values()][0]
  assert.equal(record.dispatchId, id)
  assert.equal(record.destinationRole, "reviewer")
  fixture.state.close()
})

test("feedback prompts preserve GitHub replies until the reviewer approves code changes", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/review.md",
    `id: fix-review-1\ntype: code-review\ncreated_by: reviewer\nworkflow_id: fix\nround: 1\niteration: 1\noutcome: changes_requested\nresponds_to: fix-response-1`,
  )
  const result = await fixture.coordinator.processAll()
  assert.equal(result[0].action, "sent:opencode")
  assert.match(fixture.aoe.sent[0].message, /reviewer handoff/i)
  assert.match(fixture.aoe.sent[0].message, /Do not reply to original PR comments/i)
  assert.match(fixture.aoe.sent[0].message, /authorize the push after approval/i)
  fixture.state.close()
})

test("accepts a numeric issue number as the stable workflow ID", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/response.md",
    `id: 45-response-1\ntype: implementation-response\nworkflow_id: 45\nround: 1\nhead_commit: abc123`,
  )
  const result = await fixture.coordinator.processAll()
  assert.equal(result[0].action, "sent:codex")
  assert.deepEqual(
    fixture.aoe.sent.map((entry) => entry.sessionId),
    ["codex-1"],
  )
  fixture.state.close()
})

test("surfaces a malformed workflow handoff and resumes after it is corrected", async () => {
  const fixture = await laneFixture()
  const frontmatter = "id: missing-round\ntype: implementation-response\nworkflow_id: 64\nhead_commit: abc123"
  await writeWorkflowHandoff(fixture.worktree, "inbox/response.md", frontmatter)

  const invalid = await fixture.coordinator.processAll()
  assert.match(invalid[0].action, /invalid-handoff: missing positive integer round/)
  assert.equal(fixture.state.lane(fixture.worktree).state, "invalid_handoff")
  assert.equal(fixture.aoe.sent.length, 0)

  await writeWorkflowHandoff(fixture.worktree, "inbox/response.md", `${frontmatter}\nround: 1`)
  const recovered = await fixture.coordinator.processAll()
  assert.equal(recovered[0].action, "sent:codex")
  assert.equal(fixture.state.lane(fixture.worktree).state, "reviewing")
  fixture.state.close()
})

test("routes role-based author handoffs to a non-Codex reviewer and ignores the wrong role", async () => {
  const fixture = await laneFixture({ authorHarness: "claude", reviewerHarness: "cursor" })
  await writeWorkflowHandoff(fixture.worktree, "inbox/ignored.md", `id: wrong-role\ntype: implementation-response\ncreated_by: reviewer\nworkflow_id: 45\nround: 1\nhead_commit: abc123`)
  await writeWorkflowHandoff(fixture.worktree, "inbox/author.md", `id: author-response\ntype: implementation-response\ncreated_by: author\nworkflow_id: 45\nround: 1\nhead_commit: def456`)
  const result = await fixture.coordinator.processAll()
  assert.equal(result[0].action, "sent:cursor")
  assert.deepEqual(fixture.aoe.sent.map((entry) => entry.sessionId), ["codex-1"])
  fixture.state.close()
})

test("a non-OpenCode author starts approved plan work without an OpenCode compact command", async () => {
  const fixture = await laneFixture({ authorHarness: "claude", reviewerHarness: "codex" })
  await writeWorkflowHandoff(fixture.worktree, "inbox/plan-verdict.md", `id: plan-verdict\ntype: plan-review-verdict\ncreated_by: reviewer\nworkflow_id: 45\nround: 1\noutcome: approved\niteration_count: 1\nreview_budget: 1`)
  const result = await fixture.coordinator.processAll()
  assert.equal(result[0].action, "sent:author:build")
  assert.equal(fixture.aoe.sent[0].sessionId, "opencode-1")
  assert.doesNotMatch(fixture.aoe.sent[0].message, /^\/compact$/)
  assert.doesNotMatch(fixture.aoe.sent[0].message, /^\/tars-build/)
  fixture.state.close()
})

test("a pending human decision prevents an approved reviewer verdict from starting implementation", async (t) => {
  const fixture = await laneFixture({ authorHarness: "claude" })
  t.after(() => fixture.state.close())
  fixture.state.saveHumanPlanReview(fixture.worktree, { status: "pending", verdictId: "plan-verdict" })
  await writeWorkflowHandoff(fixture.worktree, "inbox/plan-verdict.md", `id: plan-verdict\ntype: plan-review-verdict\ncreated_by: reviewer\nworkflow_id: 45\nround: 1\noutcome: approved\niteration_count: 1\nreview_budget: 1`)
  assert.equal((await fixture.coordinator.processAll())[0].action, "awaiting-human-plan-review")
  assert.equal(fixture.aoe.sent.length, 0)
  const restarted = new ReviewLoopCoordinator({ aoe: fixture.aoe, state: fixture.state, validateCommit: async () => [] })
  assert.equal((await restarted.processAll())[0].action, "awaiting-human-plan-review")
})

test("live-test requirements survive rejected approval, archived handoffs, and a watcher restart", async (t) => {
  const { worktree, state, aoe, coordinator } = await laneFixture()
  t.after(() => state.close())
  state.saveLane({ ...state.lane(worktree), phase: "building", planning: "not_required", reviewBudget: 6 })
  const first = "a".repeat(40)
  const second = "b".repeat(40)
  const scenarios = ["workflow-sanity:linkedin", "workflow-sanity:notes", "workflow-sanity:calendar"]
  const submit = (round, sha, results) => writeWorkflowHandoff(worktree, `inbox/response-${round}.md`,
    `id: response-${round}\ntype: implementation-response\ncreated_by: author\nworkflow_id: 104\nround: ${round}\nhead_commit: ${sha}${results}`)
  const verdict = (id, round, outcome, fields = "", respondsTo = `response-${round}`) => writeWorkflowHandoff(worktree, `inbox/${id}.md`,
    `id: ${id}\ntype: code-review\ncreated_by: reviewer\nworkflow_id: 104\nround: ${round}\nresponds_to: ${respondsTo}\noutcome: ${outcome}${fields}`)
  const results = (rows) => `\nlive_test_results:\n${rows.map(row => `  - '${row}'`).join("\n")}`

  await submit(1, first, results([`${scenarios[0]} Blocked ${first}`, `${scenarios[1]} Failed ${first}`]))
  assert.equal((await coordinator.processAll())[0].action, "sent:codex")
  await verdict("rejected-1", 1, "approved", `\nlive_tests_required:\n${scenarios.map(id => `  - ${id}`).join("\n")}`)
  const [rejection] = await coordinator.processAll()
  assert.equal(rejection.action, "live-test-verdict-rejected")
  assert.equal(rejection.reason, `Missing author-reported live passes on ${first}: ${scenarios.join(", ")}.`)
  assert.equal(aoe.sent.at(-1).sessionId, "codex-1")
  assert.equal(state.lane(worktree).state, "reviewing")
  assert.equal(state.lane(worktree).reviewBudgetConsumed, 0)
  assert.deepEqual(await coordinator.processAll(), [])

  await verdict("request-tests", 1, "changes_requested")
  assert.equal((await coordinator.processAll())[0].action, "sent:opencode")
  assert.match(aoe.sent.at(-1).message, /workflow-sanity:calendar.*request human input and wait/s)
  assert.equal(state.lane(worktree).reviewBudgetConsumed, 1)
  await mkdir(join(worktree, ".agent-handoff", "archive"))
  await rename(join(worktree, ".agent-handoff/inbox/rejected-1.md"), join(worktree, ".agent-handoff/archive/rejected-1.md"))
  state.close()
  await state.open()
  const restarted = new ReviewLoopCoordinator({ aoe, state, validateCommit: async () => [] })

  await submit(2, second, results(scenarios.map(id => `${id} Passed ${first}`)))
  assert.equal((await restarted.processAll())[0].action, "sent:codex")
  await verdict("wrong-target", 2, "approved", "", "response-1")
  assert.match((await restarted.processAll())[0].reason, /must name the current reviewed implementation response/)
  await verdict("rejected-2", 2, "approved")
  assert.equal((await restarted.processAll())[0].reason, `Missing author-reported live passes on ${second}: ${scenarios.join(", ")}.`)
  await verdict("retry-tests", 2, "changes_requested")
  assert.equal((await restarted.processAll())[0].action, "sent:opencode")

  await submit(3, second, results(scenarios.map(id => `${id} Passed ${second}`)))
  assert.equal((await restarted.processAll())[0].action, "sent:codex")
  await verdict("verified", 3, "approved")
  assert.equal((await restarted.processAll())[0].action, "approved")
  assert.equal(state.lane(worktree).state, "approved")
  assert.match(aoe.sent.at(-1).message, /push the approved branch/i)
})

test("a watcher upgrade enforces requirements on an already-dispatched implementation response", async (t) => {
  const { worktree, state, coordinator } = await laneFixture()
  t.after(() => state.close())
  const sha = "c".repeat(40)
  state.saveLane({ ...state.lane(worktree), state: "reviewing", phase: "building", planning: "not_required" })
  await writeWorkflowHandoff(worktree, "done/response.md",
    `id: response\ntype: implementation-response\nworkflow_id: 104\nround: 1\nhead_commit: ${sha}`)
  state.markDispatched(worktree, `implementation:response:${sha}`)
  await writeWorkflowHandoff(worktree, "inbox/early-approval.md",
    "id: early-approval\ntype: code-review\nworkflow_id: 104\nround: 1\nresponds_to: response\noutcome: approved\nlive_tests_required:\n  - workflow-sanity:notes")
  assert.equal((await coordinator.processAll())[0].reason, `Missing author-reported live passes on ${sha}: workflow-sanity:notes.`)
  assert.equal(state.lane(worktree).state, "reviewing")

  await writeWorkflowHandoff(worktree, "inbox/retired-check.md",
    "id: retired-check\ntype: code-review\nworkflow_id: 104\nround: 1\nresponds_to: response\noutcome: approved\nlive_tests_retired:\n  - 'workflow-sanity:notes The submitted diff no longer changes the Notes workflow.'")
  assert.equal((await coordinator.processAll())[0].action, "approved")
  assert.deepEqual(state.liveTestReview(worktree).required, [])
})

test("Codex switches models only on plan approval and waits for confirmation", async (t) => {
  const { worktree, state, aoe, coordinator } = await laneFixture({ authorHarness: "codex" })
  t.after(() => state.close())
  state.saveLane({ ...state.lane(worktree), planModel: "gpt-6.2-sol", authorModel: "gpt-6-luna" })
  const switches = []
  const modes = []
  aoe.ensureCodexDefaultMode = async (id, thread) => modes.push([id, thread])
  aoe.switchModel = async (id, model) => {
    assert.equal(id, "opencode-1")
    switches.push(model)
  }
  await writeWorkflowHandoff(worktree, "inbox/revise.md", "id: revise\ntype: plan-review-verdict\ncreated_by: reviewer\nworkflow_id: 45\nround: 1\noutcome: changes_requested")
  await coordinator.processAll()
  assert.deepEqual(switches, [])
  assert.match(aoe.sent[0].message, /revise the plan/)
  await writeWorkflowHandoff(worktree, "inbox/approved.md", "id: approved\ntype: plan-review-verdict\ncreated_by: reviewer\nworkflow_id: 45\nround: 2\noutcome: approved\niteration_count: 1\nreview_budget: 1")
  assert.equal((await coordinator.processAll())[0].action, "sent:author:compact")
  assert.equal(state.lane(worktree).phase, "compacting")
  assert.equal(aoe.sent[1].message, "/compact")
  const pendingTransition = state.lane(worktree)
  aoe.codexCompactionStatus = "pending"
  await coordinator.processAll()
  assert.deepEqual(modes, [])
  assert.deepEqual(switches, [])
  assert.equal(aoe.sent.length, 2)

  aoe.codexCompactionStatus = "completed"
  await coordinator.processAll()
  assert.deepEqual(modes, [["opencode-1", "thread-1"]])
  assert.deepEqual(switches, ["gpt-6-luna"])
  assert.equal(state.lane(worktree).phase, "building")
  assert.equal(aoe.sent[2].sessionId, "opencode-1")
  assert.equal(aoe.sent[2].options.noRevive, true)
  assert.match(aoe.sent[2].message, /planning-only restrictions have ended/)
  assert.equal(state.dispatchRecords(worktree).get("plan-verdict:approved:approved").boundaryKind, "prompt")
  await coordinator.processLane(pendingTransition)
  assert.equal(aoe.sent.length, 3)

  await writeWorkflowHandoff(worktree, "inbox/implementation.md", "id: implementation\ntype: implementation-response\ncreated_by: author\nworkflow_id: 45\nround: 3\nhead_commit: def456")
  await coordinator.processAll()
  await writeWorkflowHandoff(worktree, "inbox/changes.md", "id: changes\ntype: code-review\ncreated_by: reviewer\nworkflow_id: 45\nround: 3\niteration: 1\nresponds_to: implementation\noutcome: changes_requested")
  await coordinator.processAll()
  assert.match(aoe.sent.at(-1).message, /address its requested changes/)
  assert.deepEqual(switches, ["gpt-6-luna"])
})

for (const failure of ["mode", "model"]) {
  test(`Codex withholds implementation when the ${failure} confirmation fails`, async (t) => {
    const { worktree, state, aoe, coordinator } = await laneFixture({ authorHarness: "codex" })
    t.after(() => state.close())
    state.saveLane({ ...state.lane(worktree), planModel: "gpt-6.2-sol", authorModel: "gpt-6-luna" })
    aoe.ensureCodexDefaultMode = async () => { if (failure === "mode") throw new Error("unconfirmed mode") }
    aoe.switchModel = async () => { throw new Error("unconfirmed model") }
    await writeWorkflowHandoff(worktree, "inbox/approved.md", "id: approved\ntype: plan-review-verdict\ncreated_by: reviewer\nworkflow_id: 45\nround: 1\noutcome: approved\niteration_count: 1\nreview_budget: 1")
    await coordinator.processAll()
    aoe.codexCompactionStatus = "completed"
    assert.match((await coordinator.processAll())[0].reason, new RegExp(`unconfirmed ${failure}`))
    assert.deepEqual(await coordinator.processAll(), [])
    assert.deepEqual(aoe.sent.map(({ message }) => message), ["/compact"])
    assert.equal(state.lane(worktree).phase, "compacting")
  })
}

test("a Codex lane with one model still compacts once and withholds a duplicate kickoff after uncertain delivery", async (t) => {
  const { worktree, state, aoe, coordinator } = await laneFixture({ authorHarness: "codex" })
  t.after(() => state.close())
  aoe.ensureCodexDefaultMode = async () => {}
  aoe.switchModel = async () => assert.fail("a one-model lane should keep the active model")
  const send = aoe.send.bind(aoe)
  aoe.send = async (id, message, options) => {
    await send(id, message, options)
    if (message !== "/compact") throw new Error("delivery acknowledgement lost")
  }
  await writeWorkflowHandoff(worktree, "inbox/approved.md", "id: approved\ntype: plan-review-verdict\ncreated_by: reviewer\nworkflow_id: 45\nround: 1\noutcome: approved\niteration_count: 1\nreview_budget: 1")
  await coordinator.processAll()
  aoe.codexCompactionStatus = "completed"
  assert.equal((await coordinator.processAll())[0].action, "implementation delivery uncertain")
  const restarted = new ReviewLoopCoordinator({ aoe, state, validateCommit: async () => [], compactionEvidence: coordinator.compactionEvidence })
  assert.deepEqual(await restarted.processAll(), [])
  assert.equal(aoe.sent.length, 2)
  assert.equal(state.lane(worktree).transitionCompaction.deliveryUncertain, true)
})

test("plan approval compacts then starts Build mode without approving the lane", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/plan.md",
    `id: 53-plan-review-1\ntype: plan-review\ncreated_by: opencode\nworkflow_id: 53\nround: 1\ntarget:\n  - plans/example.md`,
  )
  await fixture.coordinator.processAll()
  assert.deepEqual(fixture.aoe.sent.map((entry) => entry.sessionId), ["codex-1"])
  assert.match(fixture.aoe.sent[0].message, /plan-review-verdict/)

  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/plan-verdict.md",
    `id: 53-plan-review-1-verdict\ntype: plan-review-verdict\ncreated_by: codex\nworkflow_id: 53\nround: 1\noutcome: approved\niteration_count: 1\nreview_budget: 1\nresponds_to: 53-plan-review-1`,
  )
  await fixture.coordinator.processAll()
  assert.deepEqual(fixture.aoe.sent.map((entry) => entry.sessionId), ["codex-1"])
  assert.deepEqual(fixture.aoe.compacted, ["opencode-1"])
  assert.equal(fixture.state.lane(fixture.worktree).phase, "compacting")

  await fixture.coordinator.processAll()
  assert.deepEqual(fixture.aoe.compacted, ["opencode-1"])
  assert.deepEqual(fixture.aoe.switched, [])
  await fixture.coordinator.processAll()
  assert.deepEqual(fixture.aoe.switched, [])
  fixture.aoe.compactionStatus = "completed"
  await fixture.coordinator.processAll()
  assert.equal(fixture.state.lane(fixture.worktree).state, "implementing")
  assert.equal(fixture.state.lane(fixture.worktree).phase, "building")
  assert.deepEqual(fixture.aoe.switched, [{ sessionId: "opencode-1", agent: "build" }])
  assert.doesNotMatch(fixture.aoe.sent[1].message, /^\/tars-build /)
  assert.match(fixture.aoe.sent[1].message, /Continue the approved TARS plan/)
  assert.match(fixture.aoe.sent[1].message, /round 2/)
  assert.doesNotMatch(fixture.aoe.sent[1].message, /push the approved branch/i)
  fixture.state.close()
})

test("a planned lane reviews each approved iteration before opening a PR", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/plan-verdict.md",
    `id: 53-plan-review-1-verdict\ntype: plan-review-verdict\ncreated_by: codex\nworkflow_id: 53\nround: 1\noutcome: approved\niteration_count: 2\nreview_budget: 2\nresponds_to: 53-plan-review-1`,
  )
  await fixture.coordinator.processAll()
  await fixture.coordinator.processAll()
  fixture.aoe.compactionStatus = "completed"
  await fixture.coordinator.processAll()
  assert.match(fixture.aoe.sent.at(-1).message, /iteration 1 of 2/)
  await mkdir(join(fixture.worktree, ".agent-handoff", "archive"), { recursive: true })
  await rename(
    join(fixture.worktree, ".agent-handoff", "inbox", "plan-verdict.md"),
    join(fixture.worktree, ".agent-handoff", "archive", "plan-verdict.md"),
  )

  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/iteration-1-response.md",
    `id: 53-iteration-1-response\ntype: implementation-response\nworkflow_id: 53\nround: 2\niteration: 1\nhead_commit: abc123`,
  )
  await fixture.coordinator.processAll()
  assert.equal(fixture.aoe.sent.at(-1).sessionId, "codex-1")
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/iteration-1-review.md",
    `id: 53-iteration-1-review\ntype: code-review\nworkflow_id: 53\nround: 2\niteration: 1\noutcome: approved\nresponds_to: 53-iteration-1-response`,
  )
  await fixture.coordinator.processAll()
  assert.equal(fixture.state.lane(fixture.worktree).currentIteration, 2)
  assert.equal(fixture.state.lane(fixture.worktree).state, "implementing")
  assert.match(fixture.aoe.sent.at(-1).message, /iteration 2 of 2/)
  assert.match(fixture.aoe.sent.at(-1).message, /\.agent-handoff\/archive\/plan-verdict\.md/)

  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/iteration-2-response.md",
    `id: 53-iteration-2-response\ntype: implementation-response\nworkflow_id: 53\nround: 3\niteration: 2\nhead_commit: def456`,
  )
  await fixture.coordinator.processAll()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/iteration-2-review.md",
    `id: 53-iteration-2-review\ntype: code-review\nworkflow_id: 53\nround: 3\niteration: 2\noutcome: approved\nresponds_to: 53-iteration-2-response`,
  )
  await fixture.coordinator.processAll()
  assert.equal(fixture.state.lane(fixture.worktree).state, "approved")
  assert.doesNotMatch(fixture.aoe.sent.at(-1).message, /^\/tars-build /)
  assert.match(fixture.aoe.sent.at(-1).message, /create a pull request/i)
  assert.doesNotMatch(fixture.aoe.sent.at(-1).message, /record the approved review|read .*code-review/i)
  assert.match(fixture.aoe.sent.at(-1).message, /do not create another handoff.*inspect TARS internals/i)
  assert.equal(fixture.state.lane(fixture.worktree).reviewBudget, 9)
  assert.equal(fixture.state.lane(fixture.worktree).reviewBudgetConsumed, 0)
  fixture.state.close()
})

test("an unconfirmed compaction delivery does not get retried or advance after a watcher restart", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/plan-verdict.md",
    `id: plan-verdict\ntype: plan-review-verdict\ncreated_by: codex\nworkflow_id: 53\nround: 1\noutcome: approved\niteration_count: 1\nreview_budget: 1`,
  )
  fixture.aoe.compactOpenCode = async () => { throw new Error("delivery uncertain") }
  const failure = await fixture.coordinator.processAll()
  assert.equal(failure[0].action, "compaction failed")
  fixture.aoe.compactOpenCode = async () => { throw new Error("unexpected retry") }
  assert.deepEqual(await fixture.coordinator.processAll(), [])
  assert.equal(fixture.state.lane(fixture.worktree).phase, "compacting")
  assert.deepEqual(fixture.aoe.switched, [])
  assert.deepEqual(fixture.aoe.sent, [])
  fixture.state.close()
})

test("failed and timed-out compactions stay visible and never start implementation", async () => {
  for (const cause of ["failed", "timeout", "replacement"]) {
    const fixture = await laneFixture()
    await writeWorkflowHandoff(fixture.worktree, "inbox/plan-verdict.md", `id: plan-verdict\ntype: plan-review-verdict\ncreated_by: codex\nworkflow_id: 53\nround: 1\noutcome: approved\niteration_count: 1\nreview_budget: 1`)
    await fixture.coordinator.processAll()
    await fixture.coordinator.processAll()
    const lane = fixture.state.lane(fixture.worktree)
    if (cause === "failed") fixture.aoe.compactionStatus = "failed"
    if (cause === "timeout") fixture.state.saveLane({ ...lane, transitionCompaction: { ...lane.transitionCompaction, startedAt: Date.now() - 400_000 } })
    if (cause === "replacement") fixture.state.saveLane({ ...lane, authorSessionId: "replacement" })
    const result = await fixture.coordinator.processAll()
    assert.equal(result[0].action, "compaction failed")
    assert.equal(fixture.state.lane(fixture.worktree).transitionCompaction.status, "failed")
    assert.deepEqual(fixture.aoe.switched, [])
    assert.deepEqual(fixture.aoe.sent, [])
    fixture.state.close()
  }
})

test("derives the review budget from the approved verdict on the non-OpenCode approval path", async () => {
  const perIteration = await laneFixture({ authorHarness: "claude", reviewerHarness: "codex" })
  await writeWorkflowHandoff(
    perIteration.worktree,
    "inbox/plan-verdict.md",
    `id: plan-verdict\ntype: plan-review-verdict\ncreated_by: reviewer\nworkflow_id: 45\nround: 1\noutcome: approved\niteration_count: 3\nreview_budget_per_iteration: 2`,
  )
  await perIteration.coordinator.processAll()
  assert.equal(perIteration.state.lane(perIteration.worktree).reviewBudget, 12)
  perIteration.state.close()

  const explicit = await laneFixture({ authorHarness: "claude", reviewerHarness: "codex" })
  await writeWorkflowHandoff(
    explicit.worktree,
    "inbox/plan-verdict.md",
    `id: plan-verdict\ntype: plan-review-verdict\ncreated_by: reviewer\nworkflow_id: 45\nround: 1\noutcome: approved\niteration_count: 3\nreview_budget: 5`,
  )
  await explicit.coordinator.processAll()
  assert.equal(explicit.state.lane(explicit.worktree).reviewBudget, 12)
  explicit.state.close()
})

test("a code-review changes_requested consumes the budget and exhaustion blocks the lane", async () => {
  const fixture = await laneFixture({ authorHarness: "claude", reviewerHarness: "codex" })
  fixture.state.saveLane({
    ...fixture.state.lane(fixture.worktree),
    planning: "required",
    phase: "building",
    planVerdictId: "plan-verdict",
    iterationCount: 1,
    currentIteration: 1,
    reviewBudget: 1,
    reviewBudgetConsumed: 0,
  })
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/review-1.md",
    `id: fix-r2-review\ntype: code-review\nworkflow_id: fix\nround: 2\niteration: 1\noutcome: changes_requested`,
  )
  await fixture.coordinator.processAll()
  assert.equal(fixture.aoe.sent.at(-1).sessionId, "opencode-1")
  assert.equal(fixture.state.lane(fixture.worktree).reviewBudgetConsumed, 1)

  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/review-2.md",
    `id: fix-r3-review\ntype: code-review\nworkflow_id: fix\nround: 3\niteration: 1\noutcome: changes_requested`,
  )
  const blocked = await fixture.coordinator.processAll()
  assert.equal(blocked[0].action, "blocked")
  assert.equal(blocked[0].reason, "review_budget")
  assert.equal(fixture.state.lane(fixture.worktree).state, "blocked")
  assert.equal(fixture.aoe.sent.length, 1)
  fixture.state.close()
})

test("post-approval responses and approvals advance beyond the old round cap", async () => {
  const fixture = await laneFixture({ authorHarness: "claude", reviewerHarness: "codex", maxRounds: 1 })
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/plan-verdict.md",
    `id: plan-verdict\ntype: plan-review-verdict\ncreated_by: reviewer\nworkflow_id: 45\nround: 1\noutcome: approved\niteration_count: 1\nreview_budget: 2`,
  )
  await fixture.coordinator.processAll()
  assert.equal(fixture.state.lane(fixture.worktree).state, "implementing")
  assert.equal(fixture.state.lane(fixture.worktree).reviewBudget, 6)

  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/response.md",
    `id: 45-response-1\ntype: implementation-response\nworkflow_id: 45\nround: 2\niteration: 1\nhead_commit: abc123`,
  )
  const response = await fixture.coordinator.processAll()
  assert.equal(response[0].action, "sent:codex")
  assert.equal(fixture.aoe.sent.at(-1).sessionId, "codex-1")
  assert.equal(fixture.state.lane(fixture.worktree).state, "reviewing")
  assert.equal(fixture.state.lane(fixture.worktree).reviewBudgetConsumed, 0)

  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/review.md",
    `id: 45-review-1\ntype: code-review\nworkflow_id: 45\nround: 3\niteration: 1\noutcome: approved\nresponds_to: 45-response-1`,
  )
  const review = await fixture.coordinator.processAll()
  assert.equal(review[0].action, "approved")
  assert.equal(fixture.state.lane(fixture.worktree).state, "approved")
  assert.equal(fixture.state.lane(fixture.worktree).reviewBudgetConsumed, 0)
  fixture.state.close()
})

test("changes requested wakes OpenCode and approval tells OpenCode to push and open a PR", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/review.md",
    `id: fix-r1-review\ntype: code-review\nworkflow_id: fix\nround: 1\noutcome: changes_requested`,
  )
  await fixture.coordinator.processAll()
  assert.deepEqual(
    fixture.aoe.sent.map((entry) => entry.sessionId),
    ["opencode-1"],
  )
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/approval.md",
    `id: fix-r2-review\ntype: code-review\nworkflow_id: fix\nround: 2\noutcome: approved`,
  )
  await fixture.coordinator.processAll()
  assert.equal(fixture.state.lane(fixture.worktree).state, "approved")
  assert.deepEqual(
    fixture.aoe.sent.map((entry) => entry.sessionId),
    ["opencode-1", "opencode-1"],
  )
  assert.match(fixture.aoe.sent[1].message, /push the approved branch/i)
  assert.match(fixture.aoe.sent[1].message, /create a pull request/i)
  assert.doesNotMatch(fixture.aoe.sent[1].message, /record the approved review|read .*code-review/i)
  fixture.state.close()
})

test("planned-build changes requested re-enters OpenCode Build mode", async () => {
  const fixture = await laneFixture()
  fixture.state.saveLane({ ...fixture.state.lane(fixture.worktree), phase: "building" })
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/review.md",
    `id: planned-r1-review\ntype: code-review\nworkflow_id: planned\nround: 1\niteration: 1\noutcome: changes_requested`,
  )

  await fixture.coordinator.processAll()
  assert.equal(fixture.aoe.sent.at(-1).sessionId, "opencode-1")
  assert.doesNotMatch(fixture.aoe.sent.at(-1).message, /^\/tars-build /)
  fixture.state.close()
})

test("an explicitly reopened approved lane re-reviews PR feedback and updates its existing PR", async () => {
  const fixture = await laneFixture()
  fixture.state.saveLane({ ...fixture.state.lane(fixture.worktree), state: "approved", phase: "building" })
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/pr-feedback-response.md",
    `id: fix-pr-feedback-response-1\ntype: implementation-response\nworkflow_id: fix\nround: 1\niteration: 1\nreopen: true\nhead_commit: def456`,
  )
  await fixture.coordinator.processAll()
  assert.equal(fixture.aoe.sent.at(-1).sessionId, "codex-1")
  assert.equal(fixture.state.lane(fixture.worktree).state, "reviewing")
  assert.equal(fixture.state.lane(fixture.worktree).phase, "post_pr_feedback")

  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/pr-feedback-approval.md",
    `id: fix-pr-feedback-review-1\ntype: code-review\nworkflow_id: fix\nround: 1\niteration: 1\noutcome: approved\nresponds_to: fix-pr-feedback-response-1`,
  )
  await fixture.coordinator.processAll()
  assert.equal(fixture.state.lane(fixture.worktree).state, "approved")
  assert.doesNotMatch(fixture.aoe.sent.at(-1).message, /^\/tars-build /)
  assert.match(fixture.aoe.sent.at(-1).message, /existing pull request/i)
  assert.match(fixture.aoe.sent.at(-1).message, /reply in the original GitHub threads/i)
  assert.match(fixture.aoe.sent.at(-1).message, /verify each reply is visible/i)
  assert.doesNotMatch(fixture.aoe.sent.at(-1).message, /create a pull request/i)
  assert.match(fixture.aoe.sent.at(-1).message, /later asks you to address new feedback/i)
  assert.match(fixture.aoe.sent.at(-1).message, /address-pr-feedback.*reopen: true/i)
  assert.doesNotMatch(fixture.aoe.sent.at(-1).message, /record the approved review|read .*code-review/i)
  fixture.state.close()
})

test("an approved lane ignores dispatched pre-approval responses when validating a new reopen", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/completed-response.md",
    `id: completed-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\niteration: 1\nhead_commit: abc123`,
  )
  fixture.state.markDispatched(fixture.worktree, "implementation:completed-response:abc123")
  fixture.state.saveLane({ ...fixture.state.lane(fixture.worktree), state: "approved", phase: "building" })
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/pr-feedback-response.md",
    `id: pr-feedback-response\ntype: implementation-response\nworkflow_id: fix\nround: 2\niteration: 1\nreopen: true\nhead_commit: def456`,
  )

  const result = await fixture.coordinator.processAll()

  assert.equal(result[0].action, "sent:codex")
  assert.equal(fixture.state.lane(fixture.worktree).state, "reviewing")
  fixture.state.close()
})

test("an approved lane ignores an undispatched stale response after later progress is recorded", async () => {
  const fixture = await laneFixture()
  fixture.state.saveLane({
    ...fixture.state.lane(fixture.worktree),
    state: "approved",
    phase: "building",
    currentIteration: 2,
  })
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/stale-response.md",
    `id: stale-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\niteration: 1\nhead_commit: abc123`,
  )
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/later-review.md",
    `id: later-review\ntype: code-review\nworkflow_id: fix\nround: 2\niteration: 2\noutcome: approved`,
  )
  fixture.state.markDispatched(fixture.worktree, "review:later-review:approved")

  const result = await fixture.coordinator.processAll()

  assert.deepEqual(result, [])
  assert.equal(fixture.state.lane(fixture.worktree).state, "approved")
  assert.equal(fixture.aoe.sent.length, 0)
  fixture.state.close()
})

test("an approved lane still surfaces a stale response without later progress evidence", async () => {
  const fixture = await laneFixture()
  fixture.state.saveLane({
    ...fixture.state.lane(fixture.worktree),
    state: "approved",
    phase: "building",
    currentIteration: 2,
  })
  const frontmatter = `id: stale-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\niteration: 1\nhead_commit: abc123`
  await writeWorkflowHandoff(fixture.worktree, "inbox/stale-response.md", frontmatter)

  const invalid = await fixture.coordinator.processAll()

  assert.match(invalid[0].action, /invalid-handoff: approved lane requires reopen: true/)
  assert.equal(fixture.state.lane(fixture.worktree).state, "invalid_handoff")
  assert.equal(fixture.aoe.sent.length, 0)
  fixture.state.close()
})

test("an approved lane surfaces a missing reopen flag until the author corrects it", async () => {
  const fixture = await laneFixture()
  fixture.state.saveLane({ ...fixture.state.lane(fixture.worktree), state: "approved", phase: "building" })
  const frontmatter = `id: pr-feedback-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\niteration: 1\nhead_commit: def456`
  await writeWorkflowHandoff(fixture.worktree, "inbox/pr-feedback-response.md", frontmatter)

  const invalid = await fixture.coordinator.processAll()
  assert.match(invalid[0].action, /invalid-handoff: approved lane requires reopen: true/)
  assert.equal(fixture.state.lane(fixture.worktree).state, "invalid_handoff")
  assert.equal(fixture.state.lane(fixture.worktree).invalidResumeState, "approved")
  assert.equal(fixture.aoe.sent.length, 0)

  await fixture.coordinator.processAll()
  assert.equal(fixture.state.lane(fixture.worktree).state, "invalid_handoff")
  assert.equal(fixture.aoe.sent.length, 0)

  await writeWorkflowHandoff(fixture.worktree, "inbox/pr-feedback-response.md", `${frontmatter}\nreopen: true`)
  const recovered = await fixture.coordinator.processAll()
  assert.equal(recovered[0].action, "sent:codex")
  assert.equal(fixture.state.lane(fixture.worktree).state, "reviewing")
  fixture.state.close()
})

test("a lane blocks instead of dispatching beyond its round limit", async () => {
  const fixture = await laneFixture({ maxRounds: 1 })
  await writeWorkflowHandoff(
    fixture.worktree,
    "done/response.md",
    `id: fix-r2-response\ntype: implementation-response\nworkflow_id: fix\nround: 2\nhead_commit: abc123`,
  )
  const result = await fixture.coordinator.processAll()
  assert.equal(result[0].action, "blocked")
  assert.equal(fixture.aoe.sent.length, 0)
  fixture.state.close()
})

test("PR feedback waits for both roles' confirmed compactions before delivery", async () => {
  const fixture = await laneFixture()
  const lane = fixture.state.lane(fixture.worktree)
  fixture.state.saveLane({ ...lane, state: "approved", phase: "building" })
  fixture.coordinator.pollPrFeedback = true
  fixture.coordinator.readFeedback = async () => ({ url: "https://example.test/pr/1", reviews: [{ key: "review-1" }] })
  fixture.coordinator.snapshotFeedback = async () => "/tmp/feedback.json"
  assert.equal((await fixture.coordinator.processAll())[0].action, "queued:pr-feedback-compaction")
  assert.equal((await fixture.coordinator.processAll())[0].action, "sent:author:compact")
  assert.deepEqual(await fixture.coordinator.processAll(), [])
  fixture.aoe.compactionStatus = "completed"
  assert.equal((await fixture.coordinator.processAll())[0].action, "completed:author:compact")
  assert.equal((await fixture.coordinator.processAll())[0].action, "sent:reviewer:compact")
  assert.equal(fixture.aoe.sent[0].message, "/compact")
  assert.deepEqual(await fixture.coordinator.processAll(), [])
  fixture.aoe.codexCompactionStatus = "completed"
  assert.equal((await fixture.coordinator.processAll())[0].action, "sent:author:pr-feedback")
  assert.match(fixture.aoe.sent[1].message, /feedback.json/)
  assert.match(fixture.aoe.sent[1].message, /supplied comments and review bodies without fetching them again/)
  assert.match(fixture.aoe.sent[1].message, /Create or extend the thread checklist from this snapshot/)
  assert.match(fixture.aoe.sent[1].message, /recover handoff metadata from this lane/)
  assert.match(fixture.aoe.sent[1].message, /reopen: true and the checklist in its body/)
  assert.equal(fixture.state.hasDispatched(fixture.worktree, "review-1"), true)
  assert.equal(fixture.state.lane(fixture.worktree).state, "approved")
  fixture.state.close()
})

test("failed feedback compaction stays blocked across watcher restart", async () => {
  const fixture = await laneFixture()
  fixture.state.saveLane({ ...fixture.state.lane(fixture.worktree), state: "compacting", phase: "feedback_compacting", transitionCompaction: {
    kind: "pr-feedback", status: "ready", role: "author", path: "/tmp/feedback.json", keys: ["review-1"],
  } })
  await fixture.coordinator.processAll()
  fixture.aoe.compactionStatus = "failed"
  assert.equal((await fixture.coordinator.processAll())[0].action, "compaction failed")
  const restarted = new ReviewLoopCoordinator({ aoe: fixture.aoe, state: fixture.state, compactionEvidence: fixture.coordinator.compactionEvidence })
  assert.deepEqual(await restarted.processAll(), [])
  assert.equal(fixture.aoe.sent.length, 0)
  assert.equal(fixture.state.hasDispatched(fixture.worktree, "review-1"), false)
  fixture.state.close()
})

test("feedback compaction also supports a Codex author and OpenCode reviewer", async () => {
  const fixture = await laneFixture({ authorHarness: "codex", reviewerHarness: "opencode" })
  fixture.state.saveLane({ ...fixture.state.lane(fixture.worktree), state: "compacting", phase: "feedback_compacting",
    reviewerEvidence: { harness: "opencode", nativeSessionId: "ses_reviewer", aoeSessionId: "codex-1" },
    transitionCompaction: { kind: "pr-feedback", status: "ready", role: "author", path: "/tmp/feedback.json", keys: ["review-2"] },
  })
  assert.equal((await fixture.coordinator.processAll())[0].action, "sent:author:compact")
  fixture.aoe.codexCompactionStatus = "completed"
  assert.equal((await fixture.coordinator.processAll())[0].action, "completed:author:compact")
  assert.equal((await fixture.coordinator.processAll())[0].action, "sent:reviewer:compact")
  fixture.aoe.compactionStatus = "completed"
  assert.equal((await fixture.coordinator.processAll())[0].action, "sent:author:pr-feedback")
  assert.equal(fixture.state.hasDispatched(fixture.worktree, "review-2"), true)
  fixture.state.close()
})

test("unsupported harness roles are skipped without blocking feedback", async () => {
  const fixture = await laneFixture({ reviewerHarness: "claude" })
  fixture.state.saveLane({ ...fixture.state.lane(fixture.worktree), state: "compacting", phase: "feedback_compacting", transitionCompaction: {
    kind: "pr-feedback", status: "ready", role: "author", path: "/tmp/feedback.json", keys: ["review-3"],
  } })
  await fixture.coordinator.processAll()
  fixture.aoe.compactionStatus = "completed"
  await fixture.coordinator.processAll()
  assert.equal((await fixture.coordinator.processAll())[0].action, "skipped:reviewer:compact")
  assert.equal((await fixture.coordinator.processAll())[0].action, "sent:author:pr-feedback")
  fixture.state.close()
})

test("a restart at either compaction boundary resumes without another command", async () => {
  const f = await laneFixture()
  queueFeedback(f)
  await f.coordinator.processAll()
  const restart = () => new ReviewLoopCoordinator({ aoe: f.aoe, state: f.state, compactionEvidence: f.coordinator.compactionEvidence })
  let watcher = restart()
  assert.deepEqual(await watcher.processAll(), [])
  assert.equal(f.aoe.compacted.length, 1)
  f.aoe.compactionStatus = "completed"
  await watcher.processAll()
  await watcher.processAll()
  watcher = restart()
  assert.deepEqual(await watcher.processAll(), [])
  assert.equal(f.aoe.sent.filter(({ message }) => message === "/compact").length, 1)
  f.aoe.codexCompactionStatus = "completed"
  assert.equal((await watcher.processAll())[0].action, "sent:author:pr-feedback")
  assert.deepEqual(await restart().processAll(), [])
  assert.equal(f.aoe.sent.filter(({ message }) => message.includes("feedback.json")).length, 1)
  f.state.close()
})

test("an interrupted feedback delivery is held as uncertain across restarts", async () => {
  const f = await laneFixture()
  queueFeedback(f)
  const lane = f.state.lane(f.worktree)
  f.state.saveLane({ ...lane, transitionCompaction: { ...lane.transitionCompaction, status: "dispatching", role: "reviewer" } })
  assert.equal((await f.coordinator.processAll())[0].action, "feedback delivery uncertain")
  assert.equal(f.state.lane(f.worktree).transitionCompaction.deliveryUncertain, true)
  assert.deepEqual(await f.coordinator.processAll(), [])
  assert.equal(f.aoe.sent.length, 0)
  f.state.close()
})

test("uncertain compaction delivery is not sent again by a restarted watcher", async () => {
  const f = await laneFixture()
  queueFeedback(f)
  f.aoe.compactOpenCode = async () => { throw new Error("delivery failed") }
  assert.equal((await f.coordinator.processAll())[0].action, "compaction failed")
  f.aoe.compactOpenCode = async () => { throw new Error("unexpected retry") }
  assert.deepEqual(await f.coordinator.processAll(), [])
  assert.match(f.state.lane(f.worktree).transitionCompaction.reason, /delivery uncertain/)
  f.state.close()
})

test("a crash after recording a compaction request never resends it", async () => {
  const f = await laneFixture()
  queueFeedback(f)
  const lane = f.state.lane(f.worktree)
  f.state.saveLane({ ...lane, transitionCompaction: { ...lane.transitionCompaction, status: "requested", harness: "opencode", aoeSessionId: "opencode-1", nativeSessionId: "ses_native", baseline: [], startedAt: Date.now() } })
  assert.deepEqual(await f.coordinator.processAll(), [])
  assert.equal(f.aoe.compacted.length, 0)
  f.state.close()
})

for (const failure of ["send", "journal"]) {
  test(`uncertain feedback ${failure} is not retried after watcher restart`, async () => {
    const f = await laneFixture()
    queueFeedback(f)
    await f.coordinator.processAll()
    f.aoe.compactionStatus = "completed"
    await f.coordinator.processAll()
    await f.coordinator.processAll()
    f.aoe.codexCompactionStatus = "completed"
    if (failure === "send") {
      const send = f.aoe.send.bind(f.aoe)
      f.aoe.send = async (id, message) => { await send(id, message); if (message.includes("feedback.json")) throw new Error("outcome unknown") }
    } else f.state.markDispatchedBatch = () => { throw new Error("journal unavailable") }
    assert.equal((await f.coordinator.processAll())[0].action, "feedback delivery uncertain")
    assert.equal(f.state.lane(f.worktree).transitionCompaction.deliveryUncertain, true)
    const watcher = new ReviewLoopCoordinator({ aoe: f.aoe, state: f.state, compactionEvidence: f.coordinator.compactionEvidence })
    assert.deepEqual(await watcher.processAll(), [])
    assert.equal(f.aoe.sent.filter(({ message }) => message.includes("feedback.json")).length, 1)
    f.state.close()
  })
}

test("feedback compaction rejects failed, ambiguous, and timed-out native results", async () => {
  for (const outcome of ["failed", "ambiguous", "multiple", "timeout", "unavailable"]) {
    const f = await laneFixture()
    queueFeedback(f)
    await f.coordinator.processAll()
    if (outcome === "timeout") {
      const lane = f.state.lane(f.worktree)
      f.state.saveLane({ ...lane, transitionCompaction: { ...lane.transitionCompaction, startedAt: Date.now() - 301_000 } })
    } else if (outcome === "unavailable") {
      f.coordinator.compactionEvidence.readOpenCodeCompactions = () => { throw new Error("database unavailable") }
    } else if (outcome === "multiple") {
      f.coordinator.compactionEvidence.readOpenCodeCompactions = () => [{ id: "a", status: "completed" }, { id: "b", status: "completed" }]
    } else f.aoe.compactionStatus = outcome
    assert.equal((await f.coordinator.processAll())[0].action, "compaction failed", outcome)
    assert.equal(f.aoe.sent.length, 0, outcome)
    f.state.close()
  }
})

test("feedback compaction rejects a changed session, runtime, or native thread", async () => {
  for (const change of ["session", "runtime", "thread"]) {
    const f = await laneFixture({ authorHarness: change === "thread" ? "codex" : "opencode" })
    f.aoe.runningSessions = async () => [{ session: "opencode-1", state: "idle", pid: f.aoe.pid ?? 1 }, { session: "codex-1", state: "idle", pid: 2 }, { session: "replacement", state: "idle", pid: 3 }]
    queueFeedback(f)
    await f.coordinator.processAll()
    if (change === "session") f.state.saveLane({ ...f.state.lane(f.worktree), authorSessionId: "replacement" })
    if (change === "runtime") f.aoe.pid = 99
    if (change === "thread") { f.aoe.codexCompactionStatus = "completed"; f.aoe.codexThreadId = async () => "different-thread" }
    assert.equal((await f.coordinator.processAll())[0].action, "compaction failed", change)
    assert.equal(f.aoe.sent.filter(({ message }) => message.includes("feedback.json")).length, 0)
    f.state.close()
  }
})

test("author restart after compaction prevents feedback delivery", async () => {
  const f = await laneFixture()
  f.aoe.runningSessions = async () => [{ session: "opencode-1", state: "idle", pid: f.aoe.pid ?? 1 }, { session: "codex-1", state: "idle", pid: 2 }]
  queueFeedback(f)
  await f.coordinator.processAll()
  f.aoe.compactionStatus = "completed"
  await f.coordinator.processAll()
  await f.coordinator.processAll()
  f.aoe.codexCompactionStatus = "completed"
  f.aoe.pid = 3
  assert.equal((await f.coordinator.processAll())[0].action, "compaction failed")
  assert.equal(f.aoe.sent.filter(({ message }) => message.includes("feedback.json")).length, 0)
  f.state.close()
})

test("reviewer restart or replacement during compaction prevents feedback delivery", async () => {
  for (const change of ["session", "runtime"]) {
    const f = await laneFixture()
    f.aoe.runningSessions = async () => [{ session: "opencode-1", state: "idle", pid: 1 }, { session: "codex-1", state: "idle", pid: f.aoe.pid ?? 2 }, { session: "replacement", state: "idle", pid: 3 }]
    queueFeedback(f)
    await f.coordinator.processAll()
    f.aoe.compactionStatus = "completed"
    await f.coordinator.processAll()
    await f.coordinator.processAll()
    if (change === "session") f.state.saveLane({ ...f.state.lane(f.worktree), reviewerSessionId: "replacement" })
    else f.aoe.pid = 7
    f.aoe.codexCompactionStatus = "completed"
    assert.equal((await f.coordinator.processAll())[0].action, "compaction failed", change)
    assert.equal(f.aoe.sent.filter(({ message }) => message.includes("feedback.json")).length, 0)
    f.state.close()
  }
})

test("new feedback arriving during compaction is delivered in a later batch once", async () => {
  const f = await laneFixture()
  f.state.saveLane({ ...f.state.lane(f.worktree), state: "approved", phase: "building" })
  f.coordinator.pollPrFeedback = true
  let reviews = [{ key: "review-1" }, { key: "review-2" }]
  const snapshots = []
  f.coordinator.readFeedback = async () => ({ url: "https://example.test/pr", reviews: [...reviews] })
  f.coordinator.snapshotFeedback = async (feedback) => { snapshots.push(feedback.reviews.map(({ key }) => key)); return "/tmp/feedback.json" }
  await f.coordinator.processAll()
  reviews = [...reviews, { key: "review-3" }]
  await f.coordinator.processAll()
  f.aoe.compactionStatus = "completed"
  await f.coordinator.processAll()
  await f.coordinator.processAll()
  f.aoe.codexCompactionStatus = "completed"
  await f.coordinator.processAll()
  f.coordinator.nextPrFeedbackPoll.clear()
  assert.equal((await f.coordinator.processAll())[0].action, "queued:pr-feedback-compaction")
  assert.deepEqual(snapshots, [["review-1", "review-2"], ["review-3"]])
  f.state.close()
})

test("a manual reopen published during feedback polling prevents automatic dispatch", async () => {
  const f = await laneFixture()
  f.state.saveLane({ ...f.state.lane(f.worktree), state: "approved", phase: "building" })
  f.coordinator.pollPrFeedback = true
  f.coordinator.readFeedback = async () => {
    await writeWorkflowHandoff(f.worktree, "inbox/manual.md", "id: manual\ntype: implementation-response\nworkflow_id: fix\nround: 1\niteration: 1\nreopen: true\nhead_commit: abc123")
    return { url: "https://example.test/pr", reviews: [{ key: "review-1" }] }
  }
  assert.deepEqual(await f.coordinator.processAll(), [])
  assert.equal(f.state.lane(f.worktree).state, "approved")
  assert.equal(f.aoe.sent.length, 0)
  f.state.close()
})

test("merged PR requests issue closure once and retains the lane", async () => {
  const f = await laneFixture()
  f.state.saveLane({ ...f.state.lane(f.worktree), state: "approved" })
  f.coordinator.pollPrFeedback = true
  f.coordinator.readFeedback = async () => ({ url: "https://example.test/pr", state: "MERGED", reviews: [] })
  assert.equal((await f.coordinator.processAll())[0].action, "sent:author:close-issue")
  assert.match(f.aoe.sent.at(-1).message, /close-issue/)
  f.coordinator.nextPrFeedbackPoll.clear()
  assert.deepEqual(await f.coordinator.processAll(), [])
  assert.equal(f.state.lane(f.worktree).state, "approved")
  f.state.close()
})

test("conflicts wait for unresolved feedback and request review before push", async () => {
  const f = await laneFixture()
  f.state.saveLane({ ...f.state.lane(f.worktree), state: "approved" })
  f.coordinator.pollPrFeedback = true
  let reviews = [{ key: "review-1" }]
  f.state.markDispatched(f.worktree, "review-1", {})
  f.coordinator.readFeedback = async () => ({ url: "https://example.test/pr", state: "OPEN", mergeable: "CONFLICTING", headRefOid: "head", baseRefOid: "base", reviews })
  assert.deepEqual(await f.coordinator.processAll(), [])
  reviews = []
  f.coordinator.nextPrFeedbackPoll.clear()
  assert.equal((await f.coordinator.processAll())[0].action, "sent:author:resolve-conflicts")
  assert.match(f.aoe.sent.at(-1).message, /reviewer to approve.*before pushing/)
  f.coordinator.nextPrFeedbackPoll.clear()
  assert.deepEqual(await f.coordinator.processAll(), [])
  f.state.close()
})

for (const harness of ["codex", "opencode"]) {
  test(`both roles can compact distinct ${harness} sessions`, async () => {
    const f = await laneFixture({ authorHarness: harness, reviewerHarness: harness })
    const threadIds = { "opencode-1": "thread-author", "codex-1": "thread-reviewer" }
    f.aoe.codexThreadId = async (id) => threadIds[id]
    f.state.saveLane({ ...f.state.lane(f.worktree), reviewerEvidence: { harness: "opencode", nativeSessionId: "ses_review", aoeSessionId: "codex-1" } })
    const completed = new Set()
    f.coordinator.compactionEvidence.readCodexCompactions = ({ threadId }) => completed.has(threadId) ? [{ id: `compact-${threadId}`, status: "completed" }] : []
    f.coordinator.compactionEvidence.readOpenCodeCompactions = ({ sessionId }) => completed.has(sessionId) ? [{ id: `compact-${sessionId}`, status: "completed" }] : []
    queueFeedback(f)
    assert.equal((await f.coordinator.processAll())[0].action, "sent:author:compact")
    completed.add(harness === "codex" ? "thread-author" : "ses_native")
    assert.equal((await f.coordinator.processAll())[0].action, "completed:author:compact")
    assert.equal((await f.coordinator.processAll())[0].action, "sent:reviewer:compact")
    completed.add(harness === "codex" ? "thread-reviewer" : "ses_review")
    assert.equal((await f.coordinator.processAll())[0].action, "sent:author:pr-feedback")
    assert.equal(f.state.hasDispatched(f.worktree, "review-1"), true)
    f.state.close()
  })
}

function queueFeedback(f) {
  f.state.saveLane({ ...f.state.lane(f.worktree), state: "compacting", phase: "feedback_compacting", transitionCompaction: {
    kind: "pr-feedback", status: "ready", role: "author", path: "/tmp/feedback.json", keys: ["review-1"],
  } })
}

async function laneFixture({ maxRounds = 5, authorHarness = "opencode", reviewerHarness = "codex", investigationCapture = "off" } = {}) {
  const worktree = await mkdtemp(join(tmpdir(), "agent-review-loop-"))
  await Promise.all([
    mkdir(join(worktree, ".agent-handoff", "inbox"), { recursive: true }),
    mkdir(join(worktree, ".agent-handoff", "done"), { recursive: true }),
  ])
  const state = new StateStore(join(worktree, "state.sqlite"))
  await state.open()
  state.saveLane({
    worktreePath: worktree,
    opencodeSessionId: "opencode-1",
    codexSessionId: "codex-1",
    authorSessionId: "opencode-1",
    reviewerSessionId: "codex-1",
    authorHarness,
    reviewerHarness,
    authorTool: authorHarness,
    reviewerTool: reviewerHarness,
    state: "watching",
    investigationCapture,
    maxRounds,
    planning: "required",
    phase: "planning",
    authorEvidence: { harness: "opencode", nativeSessionId: "ses_native", aoeSessionId: "opencode-1" },
  })
  const aoe = new FakeAoe()
  const compactionEvidence = {
    readOpenCodeCompactions: () => aoe.compacted.length ? [{ id: "compact-1", status: aoe.compactionStatus }] : [],
    readCodexCompactions: () => aoe.codexCompactionStatus ? [{ id: "codex-compact-1", status: aoe.codexCompactionStatus }] : [],
  }
  return { worktree, state, aoe, coordinator: new ReviewLoopCoordinator({ aoe, state, validateCommit: async () => [], compactionEvidence }) }
}

async function writeWorkflowHandoff(worktree, relativePath, frontmatter) {
  await writeFile(join(worktree, ".agent-handoff", relativePath), `---\n${frontmatter}\n---\n`, "utf8")
}

class FakeAoe {
  constructor() {
    this.sent = []
    this.switched = []
    this.compacted = []
    this.compactionStatus = "pending"
  }

  async runningSessions() {
    return [
      { session: "opencode-1", state: "idle" },
      { session: "codex-1", state: "waiting" },
    ]
  }

  async send(sessionId, message, options) {
    this.sent.push({ sessionId, message, ...(options ? { options } : {}) })
  }

  async compactOpenCode(sessionId) {
    this.compacted.push(sessionId)
  }

  async codexThreadId() { return "thread-1" }


  async switchAgent(sessionId, agent) {
    this.switched.push({ sessionId, agent })
  }
}
