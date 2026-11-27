import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { StateStore } from "../lib/state.mjs"

test("persists resolved harness snapshots and ignores unbound legacy rows", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tars-state-"))
  const state = new StateStore(join(directory, "state.sqlite"))
  await state.open()
  state.database.prepare("INSERT INTO lanes (worktree_path, opencode_session_id, codex_session_id, state, max_rounds, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("/legacy", "open", "codex", "watching", 5, new Date().toISOString())
  state.saveLane({
    worktreePath: "/current", authorSessionId: "claude-author", reviewerSessionId: "cursor-reviewer",
    authorHarness: "claude", reviewerHarness: "cursor", authorTool: "claude", reviewerTool: "cursor", state: "watching", maxRounds: 5,
  })
  assert.deepEqual(state.lanes().map((lane) => lane.worktreePath), ["/current"])
  assert.deepEqual(state.lane("/current"), {
    worktreePath: "/current", authorSessionId: "claude-author", reviewerSessionId: "cursor-reviewer",
    authorHarness: "claude", reviewerHarness: "cursor", authorTool: "claude", reviewerTool: "cursor",
    state: "watching", maxRounds: 5, planning: "not_required", phase: "building", planModel: null,
    planningSource: "legacy", planningReason: null,
    authorModel: null, reviewerModel: null,
    transitionHandoffPath: null, transitionWorkflowId: null, transitionRequestedAt: null, transitionCompaction: null,
    planVerdictPath: null, planVerdictId: null, iterationCount: 1, currentIteration: 1,
    reviewBudget: null, reviewBudgetConsumed: 0, prReviewReserve: 0,
    invalidResumeState: null, invalidResumePhase: null,
    investigationCapture: "off", authorEvidence: null, reviewerEvidence: null,
  })
  state.close()
})

test("round-trips active-lane capture references without raw evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tars-state-"))
  const state = new StateStore(join(directory, "state.sqlite"))
  await state.open()
  state.saveLane({
    worktreePath: "/capture", authorSessionId: "author", reviewerSessionId: "reviewer",
    state: "watching", maxRounds: 5, investigationCapture: "capture",
    authorEvidence: { status: "available", harness: "codex", traceRoot: "/tmp/native/author" },
    reviewerEvidence: { status: "available", harness: "opencode", nativeSessionId: "ses_123" },
  })
  assert.deepEqual(state.lane("/capture").authorEvidence, { status: "available", harness: "codex", traceRoot: "/tmp/native/author" })
  assert.deepEqual(state.lane("/capture").reviewerEvidence, { status: "available", harness: "opencode", nativeSessionId: "ses_123" })
  state.close()
})

test("round-trips the review budget and consumed counter separately from max_rounds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tars-state-"))
  const state = new StateStore(join(directory, "state.sqlite"))
  await state.open()
  const lane = {
    worktreePath: "/budgeted", authorSessionId: "claude-author", reviewerSessionId: "cursor-reviewer",
    authorHarness: "claude", reviewerHarness: "cursor", authorTool: "claude", reviewerTool: "cursor",
    state: "implementing", maxRounds: 5, planning: "required", phase: "building",
    iterationCount: 3, currentIteration: 2, reviewBudget: 12, reviewBudgetConsumed: 2, prReviewReserve: 3,
  }
  state.saveLane(lane)
  assert.equal(state.lane("/budgeted").reviewBudget, 12)
  assert.equal(state.lane("/budgeted").reviewBudgetConsumed, 2)
  assert.equal(state.lane("/budgeted").maxRounds, 5)
  assert.equal(state.lane("/budgeted").prReviewReserve, 3)
  state.saveLane({ ...lane, reviewBudgetConsumed: 3 })
  assert.equal(state.lane("/budgeted").reviewBudgetConsumed, 3)
  state.close()
})

test("journals a dispatch and its lane update atomically", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tars-state-"))
  const state = new StateStore(join(directory, "state.sqlite"))
  await state.open()
  const lane = {
    worktreePath: "/budgeted", authorSessionId: "claude-author", reviewerSessionId: "cursor-reviewer",
    authorHarness: "claude", reviewerHarness: "cursor", authorTool: "claude", reviewerTool: "cursor",
    state: "implementing", maxRounds: 5, planning: "required", phase: "building",
    iterationCount: 1, currentIteration: 1, reviewBudget: 2, reviewBudgetConsumed: 0,
  }
  state.saveLane(lane)
  state.dispatch(lane.worktreePath, "review:r2:changes_requested", { ...lane, reviewBudgetConsumed: 1 })
  assert.equal(state.hasDispatched(lane.worktreePath, "review:r2:changes_requested"), true)
  assert.equal(state.lane(lane.worktreePath).reviewBudgetConsumed, 1)
  state.close()
})

test("journals native dispatch IDs without changing the legacy timestamp lookup", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tars-state-"))
  const state = new StateStore(join(directory, "state.sqlite"))
  await state.open()
  state.markDispatched("/lane", "lane-start", { dispatchId: "abc", destinationRole: "author" })
  assert.ok(Date.parse(state.dispatchedEvents("/lane").get("lane-start")))
  assert.deepEqual(state.dispatchRecords("/lane").get("lane-start"), {
    createdAt: state.dispatchedEvents("/lane").get("lane-start"),
    dispatchId: "abc", boundaryKind: "prompt", destinationRole: "author",
  })
  state.close()
})

test("rolls back the dispatch marker when the lane update fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tars-state-"))
  const state = new StateStore(join(directory, "state.sqlite"))
  await state.open()
  const lane = {
    worktreePath: "/budgeted", authorSessionId: "claude-author", reviewerSessionId: "cursor-reviewer",
    authorHarness: "claude", reviewerHarness: "cursor", authorTool: "claude", reviewerTool: "cursor",
    state: "implementing", maxRounds: 5, planning: "required", phase: "building",
    iterationCount: 1, currentIteration: 1, reviewBudget: 2, reviewBudgetConsumed: 0,
  }
  state.saveLane(lane)
  const failing = Object.create(state)
  failing.saveLane = () => {
    throw new Error("simulated disk failure")
  }
  assert.throws(
    () => failing.dispatch(lane.worktreePath, "review:r2:changes_requested", { ...lane, reviewBudgetConsumed: 1 }),
    /simulated disk failure/,
  )
  assert.equal(state.hasDispatched(lane.worktreePath, "review:r2:changes_requested"), false)
  assert.equal(state.lane(lane.worktreePath).reviewBudgetConsumed, 0)
  state.close()
})

test("migrates a pre-existing lanes table to add the review budget columns", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tars-state-"))
  const path = join(directory, "state.sqlite")
  const legacy = new DatabaseSync(path)
  legacy.exec(`
    CREATE TABLE lanes (
      worktree_path TEXT PRIMARY KEY,
      opencode_session_id TEXT NOT NULL,
      codex_session_id TEXT NOT NULL,
      state TEXT NOT NULL,
      max_rounds INTEGER NOT NULL,
      planning TEXT NOT NULL DEFAULT 'not_required',
      phase TEXT NOT NULL DEFAULT 'building',
      plan_model TEXT,
      transition_handoff_path TEXT,
      transition_workflow_id TEXT,
      transition_requested_at TEXT,
      plan_verdict_path TEXT,
      plan_verdict_id TEXT,
      iteration_count INTEGER NOT NULL DEFAULT 1,
      current_iteration INTEGER NOT NULL DEFAULT 1,
      author_session_id TEXT,
      reviewer_session_id TEXT,
      author_harness TEXT,
      reviewer_harness TEXT,
      author_tool TEXT,
      reviewer_tool TEXT,
      invalid_resume_state TEXT,
      invalid_resume_phase TEXT,
      updated_at TEXT NOT NULL
    )
  `)
  legacy.prepare("INSERT INTO lanes (worktree_path, opencode_session_id, codex_session_id, author_session_id, reviewer_session_id, state, max_rounds, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run("/legacy-budgeted", "open", "codex", "author", "reviewer", "watching", 5, new Date().toISOString())
  legacy.close()

  const state = new StateStore(path)
  await state.open()
  const columns = state.database.prepare("PRAGMA table_info(lanes)").all().map((column) => column.name)
  assert.ok(columns.includes("review_budget"))
  assert.ok(columns.includes("review_budget_consumed"))
  assert.equal(state.lane("/legacy-budgeted").reviewBudget, null)
  assert.equal(state.lane("/legacy-budgeted").reviewBudgetConsumed, 0)
  state.close()
})

test("migrates legacy dispatch rows without changing recovery timestamps", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tars-state-"))
  const path = join(directory, "state.sqlite")
  const legacy = new DatabaseSync(path)
  legacy.exec(`CREATE TABLE dispatched_events (
    worktree_path TEXT NOT NULL, event_key TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (worktree_path, event_key))`)
  legacy.prepare("INSERT INTO dispatched_events VALUES (?, ?, ?)")
    .run("/lane", "review:key", "2026-10-01T00:00:00.000Z")
  legacy.close()
  const state = new StateStore(path)
  await state.open()
  assert.equal(state.dispatchedEvents("/lane").get("review:key"), "2026-10-01T00:00:00.000Z")
  assert.deepEqual(state.dispatchRecords("/lane").get("review:key"), {
    createdAt: "2026-10-01T00:00:00.000Z", dispatchId: null,
    boundaryKind: "prompt", destinationRole: null,
  })
  state.close()
})
