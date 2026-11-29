import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { ReviewLoopCoordinator, startClaimRenewal } from "../lib/coordinator.mjs"
import { analyzeLane, formatAnalysis, resumeLane } from "../lib/recovery.mjs"
import { StateStore } from "../lib/state.mjs"

test("an approved lane with no reopen event needs no action", async () => {
  const fixture = await laneFixture({ state: "approved" })
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "no_action")
  await assert.rejects(
    resumeLane({ validateCommit: async () => [], aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, dispatch: true }),
    /Refusing --dispatch: verdict is no_action/,
  )
  fixture.state.close()
})

test("a completed reopened lane ignores journaled deliveries across plan and iteration workflow ids", async () => {
  const fixture = await laneFixture({ state: "approved", iterationCount: 3, currentIteration: 3 })
  await writeWorkflowHandoff(
    fixture.worktree,
    "done/plan-verdict.md",
    `id: fix-plan-verdict\ntype: plan-review-verdict\ncreated_by: reviewer\nworkflow_id: 10\nround: 1\noutcome: approved\niteration_count: 3\nresponds_to: fix-plan`,
  )
  await writeWorkflowHandoff(
    fixture.worktree,
    "done/implementation-2.md",
    `id: fix-r2-response\ntype: implementation-response\nworkflow_id: 10.0\nround: 2\niteration: 1\nhead_commit: abc123`,
  )
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/reopened-implementation.md",
    `id: fix-r8-response\ntype: implementation-response\nworkflow_id: 10.0\nround: 8\niteration: 3\nreopen: true\nhead_commit: def456`,
  )
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/reopened-review.md",
    `id: fix-r8-review\ntype: code-review\ncreated_by: reviewer\nworkflow_id: 10.0\nround: 8\niteration: 3\noutcome: approved\nresponds_to: fix-r8-response`,
  )
  fixture.state.markDispatched(fixture.worktree, "plan-verdict:fix-plan-verdict:approved")
  fixture.state.markDispatched(fixture.worktree, "implementation:fix-r8-response:def456")
  fixture.state.markDispatched(fixture.worktree, "review:fix-r8-review:approved")

  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "no_action")
  assert.match(analysis.reasons[0], /delivery complete/)
  fixture.state.close()
})

test("a blocked lane stays blocked and cannot be dispatched", async () => {
  const fixture = await laneFixture({ state: "blocked" })
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "blocked")
  await assert.rejects(
    resumeLane({ validateCommit: async () => [], aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, dispatch: true }),
    /Refusing --dispatch: verdict is blocked/,
  )
  fixture.state.close()
})

test("an undispatched event over max_rounds blocks the lane", async () => {
  const fixture = await laneFixture({ maxRounds: 1 })
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/response.md",
    `id: fix-r2-response\ntype: implementation-response\nworkflow_id: fix\nround: 2\nhead_commit: abc123`,
  )
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "blocked")
  assert.match(analysis.reasons[0], /max_rounds 1/)
  fixture.state.close()
})

test("blocked diagnosis identifies the reviewer handoff rather than blaming round limits", async () => {
  const fixture = await laneFixture({ state: "blocked", maxRounds: 5 })
  await writeWorkflowHandoff(fixture.worktree, "inbox/blocker.md", `id: bad-commit\ntype: code-review\nworkflow_id: fix\nround: 6\noutcome: blocked`)
  fixture.state.markDispatched(fixture.worktree, "review:bad-commit:blocked")
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "blocked")
  assert.match(analysis.reasons[0], /reviewer reported a blocker.*blocker.md/)
  fixture.state.close()
})

test("blocked diagnosis identifies a waiting retry after limits were raised without resume", async () => {
  const fixture = await laneFixture({ state: "blocked", maxRounds: 20, reviewBudget: 20, reviewBudgetConsumed: 6, currentIteration: 2, iterationCount: 3 })
  await writeWorkflowHandoff(fixture.worktree, "inbox/review.md", `id: waiting-review\ntype: code-review\nworkflow_id: fix\nround: 11\niteration: 2\noutcome: changes_requested`)
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "blocked")
  assert.match(analysis.reasons[0], /current limits allow review:waiting-review:changes_requested/)
  assert.match(analysis.reasons[0], /--max-rounds 20 --review-budget 20 --resume/)
  assert.equal(analysis.nextTarget, fixture.state.lane(fixture.worktree).authorSessionId)
  assert.equal(fixture.state.lane(fixture.worktree).state, "blocked")
  fixture.state.close()
})

test("a terminal blocker is not a stale prompt after a corrected request is dispatched", async () => {
  const fixture = await laneFixture({ state: "reviewing" })
  await writeWorkflowHandoff(fixture.worktree, "inbox/blocker.md", `id: bad-commit\ntype: code-review\nworkflow_id: fix\nround: 2\noutcome: blocked`)
  fixture.state.markDispatched(fixture.worktree, "review:bad-commit:blocked", { createdAt: "2000-01-01T00:00:00.000Z" })
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.notEqual(analysis.verdict, "stale_delivery")
  assert.equal(analysis.unconfirmed.length, 0)
  fixture.state.close()
})

test("resume clears a stale stop and delivers the pending review without raising limits", async () => {
  const fixture = await laneFixture({ state: "blocked", reviewBudget: 20, reviewBudgetConsumed: 6 })
  await writeWorkflowHandoff(fixture.worktree, "inbox/review.md", `id: retry\ntype: code-review\nworkflow_id: fix\nround: 11\niteration: 1\noutcome: changes_requested`)
  const result = await resumeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, dispatch: true, unblock: true })
  assert.ok(result.action)
  assert.equal(fixture.state.lane(fixture.worktree).state, "implementing")
  assert.equal(fixture.state.lane(fixture.worktree).reviewBudgetConsumed, 7)
  assert.equal(fixture.aoe.sent.length, 1)
  await resumeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, dispatch: true, unblock: true })
  assert.equal(fixture.aoe.sent.length, 1)
  fixture.state.close()
})

test("resume preserves an unresolved reviewer blocker even before it is journaled", async () => {
  const fixture = await laneFixture({ state: "blocked" })
  await writeWorkflowHandoff(fixture.worktree, "inbox/review.md", `id: blocker\ntype: code-review\nworkflow_id: fix\nround: 2\noutcome: blocked`)
  const result = await resumeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, dispatch: true, unblock: true })
  assert.equal(result.action, null)
  assert.equal(fixture.state.lane(fixture.worktree).state, "blocked")
  assert.equal(fixture.aoe.sent.length, 0)
  fixture.state.close()
})

test("an undispatched event over the review budget blocks the lane", async () => {
  const fixture = await laneFixture({
    planning: "required",
    planVerdictId: "53-plan-review-1-verdict",
    reviewBudget: 1,
    reviewBudgetConsumed: 1,
  })
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/review.md",
    `id: fix-r2-review\ntype: code-review\nworkflow_id: fix\nround: 2\niteration: 1\noutcome: changes_requested`,
  )
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "blocked")
  assert.match(analysis.reasons[0], /review budget 1 \(consumed 1; PR reserve 0\)/)
  fixture.state.close()
})

test("a dispatched last-budgeted retry with no advancement reports stale, not over-budget", async () => {
  const fixture = await laneFixture({
    planning: "required",
    planVerdictId: "53-plan-review-1-verdict",
    reviewBudget: 1,
    reviewBudgetConsumed: 1,
  })
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/review.md",
    `id: fix-r2-review\ntype: code-review\nworkflow_id: fix\nround: 2\niteration: 1\noutcome: changes_requested`,
  )
  fixture.state.markDispatched(fixture.worktree, "review:fix-r2-review:changes_requested")
  ageDispatch(fixture, "review:fix-r2-review:changes_requested")
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "stale_delivery")
  fixture.state.close()
})

test("formatAnalysis reports the review budget and its consumed count", async () => {
  const fixture = await laneFixture({
    planning: "required",
    planVerdictId: "53-plan-review-1-verdict",
    reviewBudget: 2,
    reviewBudgetConsumed: 1,
  })
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.match(formatAnalysis(analysis), /review budget 2 \(consumed 1\)/)
  fixture.state.close()
})

test("resume without flags is read-only", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/response.md",
    `id: fix-r1-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\nhead_commit: abc123`,
  )
  const before = fixture.state.lane(fixture.worktree)
  const result = await resumeLane({ validateCommit: async () => [], aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(result.analysis.verdict, "needs_dispatch")
  assert.equal(result.action, null)
  assert.equal(fixture.aoe.sent.length, 0)
  assert.equal(fixture.aoe.addedSessions.length, 0)
  assert.equal(fixture.state.dispatchedEvents(fixture.worktree).size, 0)
  assert.deepEqual(fixture.state.lane(fixture.worktree), before)
  fixture.state.close()
})

test("a single pending event with an idle target reports needs_dispatch and dispatches once", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "done/response.md",
    `id: fix-r1-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\nhead_commit: abc123`,
  )
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "needs_dispatch")
  assert.equal(analysis.nextTarget, "codex-1")
  assert.match(formatAnalysis(analysis), /Verdict: {2}needs_dispatch/)

  const result = await resumeLane({ validateCommit: async () => [],
    aoe: fixture.aoe,
    state: fixture.state,
    worktreePath: fixture.worktree,
    dispatch: true,
  })
  assert.equal(result.action.action, "sent:codex")
  assert.deepEqual(
    fixture.aoe.sent.map((entry) => entry.sessionId),
    ["codex-1"],
  )
  assert.equal(fixture.state.lane(fixture.worktree).state, "reviewing")

  await assert.rejects(
    resumeLane({ validateCommit: async () => [], aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, dispatch: true }),
    /Refusing --dispatch: verdict is in_flight/,
  )
  fixture.state.close()
})

test("multiple pending events are ambiguous and refuse to dispatch", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "done/response-1.md",
    `id: fix-r1-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\nhead_commit: abc123`,
  )
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/response-2.md",
    `id: fix-r2-response\ntype: implementation-response\nworkflow_id: fix\nround: 2\nhead_commit: def456`,
  )
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "ambiguous")
  assert.equal(analysis.pending.length, 2)
  await assert.rejects(
    resumeLane({ validateCommit: async () => [], aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, dispatch: true }),
    /Refusing --dispatch: verdict is ambiguous/,
  )
  fixture.state.close()
})

test("an old recorded delivery with no advancement and an idle session is stale and can be re-dispatched", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/response.md",
    `id: fix-r1-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\nhead_commit: abc123`,
  )
  fixture.state.markDispatched(fixture.worktree, "implementation:fix-r1-response:abc123")
  ageDispatch(fixture, "implementation:fix-r1-response:abc123")

  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "stale_delivery")

  const result = await resumeLane({ validateCommit: async () => [],
    aoe: fixture.aoe,
    state: fixture.state,
    worktreePath: fixture.worktree,
    dispatch: true,
  })
  assert.equal(result.action.action, "sent:codex")
  assert.deepEqual(
    fixture.aoe.sent.map((entry) => entry.sessionId),
    ["codex-1"],
  )
  assert.equal(fixture.state.dispatchedEvents(fixture.worktree).size, 1)
  fixture.state.close()
})

test("a recent or busy recorded delivery is in flight and refuses to re-dispatch", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/response.md",
    `id: fix-r1-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\nhead_commit: abc123`,
  )
  fixture.state.markDispatched(fixture.worktree, "implementation:fix-r1-response:abc123")

  const recent = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(recent.verdict, "in_flight")

  fixture.aoe.runtime[1].state = "running"
  const busy = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(busy.verdict, "in_flight")
  await assert.rejects(
    resumeLane({ validateCommit: async () => [], aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, dispatch: true }),
    /Refusing --dispatch: verdict is in_flight/,
  )
  fixture.state.close()
})

test("a missing registered session reports sessions_missing and --create-sessions re-registers it", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/response.md",
    `id: fix-r1-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\nhead_commit: abc123`,
  )
  fixture.aoe.sessions = fixture.aoe.sessions.filter((session) => session.id !== "codex-1")
  fixture.aoe.runtime = fixture.aoe.runtime.filter((entry) => entry.session !== "codex-1")

  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "sessions_missing")

  const result = await resumeLane({ validateCommit: async () => [],
    aoe: fixture.aoe,
    state: fixture.state,
    worktreePath: fixture.worktree,
    createSessions: true,
    dispatch: true,
  })
  assert.equal(fixture.aoe.addedSessions[0].tool, "codex")
  assert.equal(fixture.state.lane(fixture.worktree).reviewerSessionId, "codex-new-1")
  assert.equal(result.action.action, "sent:codex")
  assert.deepEqual(
    fixture.aoe.sent.map((entry) => entry.sessionId),
    ["codex-new-1"],
  )
  fixture.state.close()
})

test("replaces a missing capture OpenCode role with a new native ID and retains prior attribution", async () => {
  const fixture = await laneFixture()
  const prior = { status: "available", harness: "opencode", nativeSessionId: "ses_old", serverPort: 4001, serverPid: 801 }
  fixture.state.saveLane({ ...fixture.state.lane(fixture.worktree), investigationCapture: "capture", authorEvidence: prior })
  fixture.aoe.sessions = fixture.aoe.sessions.filter((session) => session.id !== "opencode-1")
  fixture.aoe.runtime = fixture.aoe.runtime.filter((entry) => entry.session !== "opencode-1")
  const runtime = {
    stopped: [],
    async availablePort() { return 4002 },
    async startServer() { return 802 },
    async createSession({ worktreePath }) { return { id: "ses_new", directory: worktreePath } },
    async stopServer(pid) { this.stopped.push(pid) },
  }
  await resumeLane({ validateCommit: async () => [], aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, createSessions: true, captureRuntime: runtime })
  const lane = fixture.state.lane(fixture.worktree)
  assert.equal(lane.authorEvidence.nativeSessionId, "ses_new")
  assert.equal(lane.authorEvidence.previous[0].nativeSessionId, "ses_old")
  assert.equal(fixture.aoe.addedSessions[0].options.command, "opencode attach http://127.0.0.1:4002 --session ses_new")
  assert.deepEqual(runtime.stopped, [801])
  fixture.state.close()
})

test("failed capture replacement removes its AoE session and new server while retaining old attribution", async () => {
  const fixture = await laneFixture()
  const prior = { status: "available", harness: "opencode", nativeSessionId: "ses_old", serverPort: 4001, serverPid: 801 }
  fixture.state.saveLane({ ...fixture.state.lane(fixture.worktree), investigationCapture: "capture", authorEvidence: prior })
  fixture.aoe.sessions = fixture.aoe.sessions.filter((session) => session.id !== "opencode-1")
  fixture.aoe.runtime = fixture.aoe.runtime.filter((entry) => entry.session !== "opencode-1")
  const removed = []
  fixture.aoe.removeSession = async (id, options) => { removed.push([id, options]); fixture.aoe.sessions = fixture.aoe.sessions.filter((session) => session.id !== id) }
  const originalAdd = fixture.aoe.addSession.bind(fixture.aoe)
  fixture.aoe.addSession = async (...args) => { await originalAdd(...args); throw new Error("replacement startup failed") }
  const runtime = {
    stopped: [],
    async availablePort() { return 4002 },
    async startServer() { return 802 },
    async createSession({ worktreePath }) { return { id: "ses_new", directory: worktreePath } },
    async stopServer(pid) { this.stopped.push(pid) },
  }
  await assert.rejects(
    resumeLane({ validateCommit: async () => [], aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, createSessions: true, captureRuntime: runtime }),
    /replacement startup failed/,
  )
  assert.deepEqual(removed, [["opencode-new-1", { purge: true, force: true }]])
  assert.deepEqual(runtime.stopped, [802])
  assert.equal(fixture.state.lane(fixture.worktree).authorEvidence.nativeSessionId, "ses_old")
  assert.equal(fixture.state.lane(fixture.worktree).authorSessionId, "opencode-1")
  fixture.state.close()
})

test("a session id reused by another worktree reports sessions_missing and is replaced only by --create-sessions", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/response.md",
    `id: fix-r1-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\nhead_commit: abc123`,
  )
  fixture.aoe.sessions.find((session) => session.id === "codex-1").path = "/other/worktree"

  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "sessions_missing")
  assert.match(analysis.reasons[0], /reused by another worktree or tool/)
  assert.equal(fixture.aoe.sent.length, 0)

  await assert.rejects(
    resumeLane({ validateCommit: async () => [], aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, dispatch: true }),
    /Refusing --dispatch: verdict is sessions_missing/,
  )
  assert.equal(fixture.aoe.sent.length, 0)

  const result = await resumeLane({ validateCommit: async () => [],
    aoe: fixture.aoe,
    state: fixture.state,
    worktreePath: fixture.worktree,
    createSessions: true,
    dispatch: true,
  })
  const codexSession = fixture.aoe.sessions.find((session) => session.id === "codex-new-1")
  assert.equal(codexSession.tool, "codex")
  assert.equal(codexSession.path, fixture.worktree)
  assert.equal(fixture.state.lane(fixture.worktree).reviewerSessionId, "codex-new-1")
  assert.deepEqual(
    fixture.aoe.sent.map((entry) => entry.sessionId),
    ["codex-new-1"],
  )
  assert.equal(result.action.action, "sent:codex")
  fixture.state.close()
})

test("a session id reused by the wrong tool reports sessions_missing and never dispatches to it", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/response.md",
    `id: fix-r1-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\nhead_commit: abc123`,
  )
  fixture.aoe.sessions.find((session) => session.id === "codex-1").tool = "opencode"

  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "sessions_missing")
  assert.match(analysis.reasons[0], /reused by another worktree or tool/)
  assert.equal(fixture.aoe.sent.length, 0)

  await assert.rejects(
    resumeLane({ validateCommit: async () => [], aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, dispatch: true }),
    /Refusing --dispatch: verdict is sessions_missing/,
  )
  assert.equal(fixture.aoe.sent.length, 0)

  const result = await resumeLane({ validateCommit: async () => [],
    aoe: fixture.aoe,
    state: fixture.state,
    worktreePath: fixture.worktree,
    createSessions: true,
    dispatch: true,
  })
  assert.equal(fixture.state.lane(fixture.worktree).reviewerSessionId, "codex-new-1")
  assert.deepEqual(
    fixture.aoe.sent.map((entry) => entry.sessionId),
    ["codex-new-1"],
  )
  assert.equal(result.action.action, "sent:codex")
  fixture.state.close()
})

test("--create-sessions refuses when the verdict is not sessions_missing", async () => {
  const fixture = await laneFixture()
  await assert.rejects(
    resumeLane({ validateCommit: async () => [], aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, createSessions: true }),
    /Refusing --create-sessions: verdict is no_action/,
  )
  fixture.state.close()
})

test("a dead session reports inactive_sessions and never dispatches", async () => {
  const fixture = await laneFixture()
  fixture.aoe.runtime[1].state = "dead"
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "inactive_sessions")
  await assert.rejects(
    resumeLane({ validateCommit: async () => [], aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, dispatch: true }),
    /Refusing --dispatch: verdict is inactive_sessions/,
  )
  fixture.state.close()
})

test("a fresh registered lane with no handoffs is healthy and awaiting the agent", async () => {
  const fixture = await laneFixture()
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "no_action")
  assert.match(formatAnalysis(analysis), /Worktree: /)
  fixture.state.close()
})

test("a compacting lane is in flight while the plan-to-build transition runs", async () => {
  const fixture = await laneFixture({ state: "implementing", phase: "compacting" })
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "in_flight")
  fixture.state.close()
})

test("a failed compaction can be explicitly retried under the lane claim", async () => {
  const fixture = await laneFixture({ state: "compacting", phase: "compacting", planning: "required", planVerdictId: "verdict" })
  const path = join(fixture.worktree, ".agent-handoff", "inbox", "verdict.md")
  await writeWorkflowHandoff(fixture.worktree, "inbox/verdict.md", `id: verdict\ntype: plan-review-verdict\ncreated_by: codex\nworkflow_id: 53\nround: 1\noutcome: approved\niteration_count: 1\nreview_budget: 3`)
  fixture.state.saveLane({ ...fixture.state.lane(fixture.worktree), authorEvidence: { harness: "opencode", nativeSessionId: "ses_native", aoeSessionId: "opencode-1" }, transitionHandoffPath: path, transitionWorkflowId: "53", transitionCompaction: { status: "failed", reason: "timed out" } })
  fixture.state.markDispatched(fixture.worktree, "plan-verdict:verdict:approved")
  fixture.aoe.compactOpenCode = async (sessionId) => fixture.aoe.sent.push({ sessionId })
  const result = await resumeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, retryCompaction: true, validateCommit: async () => [] })
  assert.equal(result.action.action, "sent:author:compact")
  assert.equal(fixture.state.lane(fixture.worktree).transitionCompaction.status, "requested")
  assert.equal(fixture.aoe.sent.length, 1)
  fixture.state.close()
})

for (const role of ["author", "reviewer"]) {
  test(`diagnoses and explicitly retries failed ${role} PR feedback compaction`, async () => {
    const fixture = await laneFixture({ state: "compacting", phase: "feedback_compacting" })
    const lane = fixture.state.lane(fixture.worktree)
    const evidence = { harness: "opencode", nativeSessionId: `ses_${role}`, aoeSessionId: role === "author" ? "opencode-1" : "codex-1" }
    fixture.state.saveLane({ ...lane, authorHarness: "opencode", reviewerHarness: "opencode", [`${role}Evidence`]: evidence,
      transitionCompaction: { kind: "pr-feedback", role, status: "failed", reason: "timed out", path: "/tmp/feedback", keys: ["review-1"], runtimePid: 999 },
    })
    assert.equal((await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })).verdict, "ambiguous")
    fixture.aoe.compactOpenCode = async (id) => fixture.aoe.sent.push({ id })
    const result = await resumeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, retryCompaction: true,
      compactionEvidence: { readOpenCodeCompactions: () => [] } })
    assert.equal(result.action.action, `sent:${role}:compact`)
    assert.equal(result.analysis.verdict, "in_flight")
    assert.equal(fixture.aoe.sent.length, 1)
    fixture.state.close()
  })
}

test("recovery refuses to retry an uncertain feedback delivery", async () => {
  for (const status of ["dispatching", "failed"]) {
    const fixture = await laneFixture({ state: "compacting", phase: "feedback_compacting" })
    fixture.state.saveLane({ ...fixture.state.lane(fixture.worktree), transitionCompaction: {
      kind: "pr-feedback", status, role: "reviewer", deliveryUncertain: status === "failed", reason: "delivery uncertain",
    } })
    assert.equal((await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })).verdict, "ambiguous")
    await assert.rejects(resumeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, retryCompaction: true }), /Cannot retry uncertain feedback delivery/)
    assert.equal(fixture.aoe.sent.length, 0)
    fixture.state.close()
  }
})

test("a lane claimed by another dispatcher refuses dispatch and the watcher skips it", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/response.md",
    `id: fix-r1-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\nhead_commit: abc123`,
  )
  assert.ok(fixture.state.claimLane(fixture.worktree))

  await assert.rejects(
    resumeLane({ validateCommit: async () => [], aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, dispatch: true }),
    /claimed by another dispatcher/,
  )
  assert.equal(fixture.aoe.sent.length, 0)

  const coordinator = new ReviewLoopCoordinator({ aoe: fixture.aoe, state: fixture.state, validateCommit: async () => [] })
  const results = await coordinator.processLane(fixture.state.lane(fixture.worktree))
  assert.equal(results.length, 0)
  assert.equal(fixture.aoe.sent.length, 0)
  fixture.state.close()
})

test("a dispatch claim is released so the lane can be claimed again", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/response.md",
    `id: fix-r1-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\nhead_commit: abc123`,
  )
  const result = await resumeLane({ validateCommit: async () => [],
    aoe: fixture.aoe,
    state: fixture.state,
    worktreePath: fixture.worktree,
    dispatch: true,
  })
  assert.equal(result.action.action, "sent:codex")
  const token = fixture.state.claimLane(fixture.worktree)
  assert.ok(token)
  fixture.state.releaseLane(fixture.worktree, token)
  fixture.state.close()
})

test("a stale claim takeover cannot be released by the original owner", async () => {
  const fixture = await laneFixture()
  const ownerA = fixture.state.claimLane(fixture.worktree)
  assert.ok(ownerA)

  fixture.state.database
    .prepare("UPDATE lane_claims SET claimed_at = ? WHERE worktree_path = ?")
    .run(new Date(Date.now() - 61 * 60 * 1000).toISOString(), fixture.worktree)
  const ownerB = fixture.state.claimLane(fixture.worktree)
  assert.ok(ownerB)
  assert.notEqual(ownerB, ownerA)

  assert.equal(fixture.state.releaseLane(fixture.worktree, ownerA), false)
  assert.equal(fixture.state.claimLane(fixture.worktree), null)

  assert.equal(fixture.state.releaseLane(fixture.worktree, ownerB), true)
  assert.ok(fixture.state.claimLane(fixture.worktree))
  fixture.state.close()
})

test("a second dispatcher cannot send while the first is still mid-send", async () => {
  const fixture = await laneFixture()
  await writeWorkflowHandoff(
    fixture.worktree,
    "inbox/response.md",
    `id: fix-r1-response\ntype: implementation-response\nworkflow_id: fix\nround: 1\nhead_commit: abc123`,
  )
  let releaseSend
  const sendGate = new Promise((resolve) => {
    releaseSend = resolve
  })
  fixture.aoe.send = async (sessionId, message) => {
    fixture.aoe.sent.push({ sessionId, message })
    await sendGate
  }
  const coordinator = new ReviewLoopCoordinator({ aoe: fixture.aoe, state: fixture.state, validateCommit: async () => [] })
  const aDispatch = coordinator.processLane(fixture.state.lane(fixture.worktree))
  await waitUntil(() => fixture.aoe.sent.length === 1)

  const bResult = await coordinator.processLane(fixture.state.lane(fixture.worktree))
  assert.equal(bResult.length, 0)
  await assert.rejects(
    resumeLane({ validateCommit: async () => [], aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree, dispatch: true }),
    /claimed by another dispatcher/,
  )
  assert.equal(fixture.aoe.sent.length, 1)

  releaseSend()
  const aResults = await aDispatch
  assert.equal(aResults.length, 1)
  assert.equal(fixture.aoe.sent.length, 1)
  assert.ok(fixture.state.claimLane(fixture.worktree))
  fixture.state.close()
})

test("renewal keeps an active dispatch claim unstealable past the expiry age", async () => {
  const fixture = await laneFixture()
  const ownerA = fixture.state.claimLane(fixture.worktree)
  assert.ok(ownerA)
  const renewal = startClaimRenewal(() => fixture.state.renewLaneClaim(fixture.worktree, ownerA), 5)
  try {
    fixture.state.database
      .prepare("UPDATE lane_claims SET claimed_at = ? WHERE worktree_path = ?")
      .run(new Date(Date.now() - 61 * 60 * 1000).toISOString(), fixture.worktree)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(fixture.state.claimLane(fixture.worktree), null)
  } finally {
    renewal.stop()
    fixture.state.releaseLane(fixture.worktree, ownerA)
  }
  assert.ok(fixture.state.claimLane(fixture.worktree))
  fixture.state.close()
})

test("lane state with no matching handoff evidence is reported as ambiguous", async () => {
  const fixture = await laneFixture({ state: "reviewing", phase: "post_pr_feedback" })
  const analysis = await analyzeLane({ aoe: fixture.aoe, state: fixture.state, worktreePath: fixture.worktree })
  assert.equal(analysis.verdict, "ambiguous")
  assert.match(analysis.reasons[0], /lane state reviewing but no handoff or session activity evidence/)
  fixture.state.close()
})

async function laneFixture({
  state = "watching",
  phase = "building",
  planning = "not_required",
  maxRounds = 5,
  iterationCount = 1,
  currentIteration = 1,
  reviewBudget = null,
  reviewBudgetConsumed = 0,
  planVerdictId = null,
} = {}) {
  const worktree = await mkdtemp(join(tmpdir(), "agent-review-loop-resume-"))
  await Promise.all([
    mkdir(join(worktree, ".agent-handoff", "inbox"), { recursive: true }),
    mkdir(join(worktree, ".agent-handoff", "done"), { recursive: true }),
  ])
  const store = new StateStore(join(worktree, "state.sqlite"))
  await store.open()
  store.saveLane({
    worktreePath: worktree,
    opencodeSessionId: "opencode-1",
    codexSessionId: "codex-1",
    state,
    maxRounds,
    planning,
    phase,
    iterationCount,
    currentIteration,
    reviewBudget,
    reviewBudgetConsumed,
    planVerdictId,
  })
  const aoe = new FakeAoe()
  aoe.sessions = [
    { id: "opencode-1", path: worktree, tool: "opencode" },
    { id: "codex-1", path: worktree, tool: "codex" },
  ]
  aoe.runtime = [
    { session: "opencode-1", substrate: "tmux", state: "idle" },
    { session: "codex-1", substrate: "tmux", state: "idle" },
  ]
  return { worktree, state: store, aoe }
}

function ageDispatch(fixture, eventKey) {
  fixture.state.database
    .prepare("UPDATE dispatched_events SET created_at = ? WHERE worktree_path = ? AND event_key = ?")
    .run(new Date(Date.now() - 11 * 60 * 1000).toISOString(), fixture.worktree, eventKey)
}

async function waitUntil(condition, timeoutMs = 1000) {
  const startedAt = Date.now()
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function writeWorkflowHandoff(worktree, relativePath, frontmatter) {
  await writeFile(join(worktree, ".agent-handoff", relativePath), `---\n${frontmatter}\n---\n`, "utf8")
}

class FakeAoe {
  constructor() {
    this.sent = []
    this.sessions = []
    this.runtime = []
    this.addedSessions = []
  }

  async listSessions() {
    return this.sessions
  }

  async runtimeSessions({ includeDead = false } = {}) {
    if (includeDead) return this.runtime
    return this.runtime.filter((entry) => entry.state !== "dead")
  }

  async runningSessions() {
    return this.runtime.map(({ session, state }) => ({ session, state }))
  }

  async send(sessionId, message) {
    this.sent.push({ sessionId, message })
  }

  async addSession(worktreePath, tool, title, options) {
    const id = `${tool}-new-${this.addedSessions.length + 1}`
    this.addedSessions.push({ id, path: worktreePath, tool, title, options })
    this.sessions.push({ id, path: worktreePath, tool })
    this.runtime.push({ session: id, substrate: "tmux", state: "waiting" })
    return { id, path: worktreePath, tool, title }
  }
}
