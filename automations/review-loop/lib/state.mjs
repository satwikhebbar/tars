import { randomUUID } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"

const CLAIM_TIMEOUT_MS = 60_000

/** Persistent lane registry and idempotency journal. */
export class StateStore {
  constructor(path) {
    this.path = path
    this.database = null
  }

  async open() {
    await mkdir(dirname(this.path), { recursive: true })
    this.database = new DatabaseSync(this.path)
    this.database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS lanes (
        worktree_path TEXT PRIMARY KEY,
        opencode_session_id TEXT NOT NULL,
        codex_session_id TEXT NOT NULL,
        state TEXT NOT NULL,
        max_rounds INTEGER NOT NULL,
        planning TEXT NOT NULL DEFAULT 'not_required',
        planning_source TEXT NOT NULL DEFAULT 'legacy',
        planning_reason TEXT,
        phase TEXT NOT NULL DEFAULT 'building',
        plan_model TEXT,
        author_model TEXT,
        reviewer_model TEXT,
        transition_handoff_path TEXT,
        transition_workflow_id TEXT,
        transition_requested_at TEXT,
        transition_compaction_json TEXT,
        plan_verdict_path TEXT,
        plan_verdict_id TEXT,
        iteration_count INTEGER NOT NULL DEFAULT 1,
        current_iteration INTEGER NOT NULL DEFAULT 1,
        review_budget INTEGER,
        review_budget_consumed INTEGER NOT NULL DEFAULT 0,
        pr_review_reserve INTEGER NOT NULL DEFAULT 0,
        author_session_id TEXT,
        reviewer_session_id TEXT,
        author_harness TEXT,
        reviewer_harness TEXT,
        author_tool TEXT,
        reviewer_tool TEXT,
        invalid_resume_state TEXT,
        invalid_resume_phase TEXT,
        investigation_capture TEXT NOT NULL DEFAULT 'off',
        author_evidence_json TEXT,
        reviewer_evidence_json TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS clove_workspaces (
        worktree_path TEXT PRIMARY KEY,
        metadata_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dispatched_events (
        worktree_path TEXT NOT NULL,
        event_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        dispatch_id TEXT,
        boundary_kind TEXT NOT NULL DEFAULT 'prompt',
        destination_role TEXT,
        PRIMARY KEY (worktree_path, event_key)
      );
      CREATE TABLE IF NOT EXISTS lane_claims (
        worktree_path TEXT PRIMARY KEY,
        claimed_at TEXT NOT NULL,
        token TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS lane_issues (
        worktree_path TEXT PRIMARY KEY,
        issue_url TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS human_plan_reviews (
        worktree_path TEXT PRIMARY KEY,
        review_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS human_review_settings (
        worktree_path TEXT PRIMARY KEY,
        settings_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS live_test_reviews (
        worktree_path TEXT PRIMARY KEY,
        review_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS human_intervention_requests (
        worktree_path TEXT NOT NULL,
        request_id TEXT NOT NULL,
        request_json TEXT NOT NULL,
        PRIMARY KEY (worktree_path, request_id)
      );
      CREATE TABLE IF NOT EXISTS human_intervention_events (
        worktree_path TEXT NOT NULL,
        event_id TEXT NOT NULL,
        result TEXT NOT NULL,
        PRIMARY KEY (worktree_path, event_id)
      );
      CREATE TABLE IF NOT EXISTS coderabbit_review_requests (
        pr_url TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        check_id TEXT NOT NULL,
        requested_at INTEGER NOT NULL,
        comment_url TEXT,
        rate_limited INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (pr_url, head_sha, check_id)
      );
    `)
    for (const column of ["dispatch_id TEXT", "boundary_kind TEXT NOT NULL DEFAULT 'prompt'", "destination_role TEXT"]) {
      try { this.database.exec(`ALTER TABLE dispatched_events ADD COLUMN ${column}`) }
      catch (error) { if (!String(error.message).includes("duplicate column name")) throw error }
    }
    for (const column of [
      "planning TEXT NOT NULL DEFAULT 'not_required'",
      "planning_source TEXT NOT NULL DEFAULT 'legacy'",
      "planning_reason TEXT",
      "phase TEXT NOT NULL DEFAULT 'building'",
      "plan_model TEXT",
      "author_model TEXT",
      "reviewer_model TEXT",
      "transition_handoff_path TEXT",
      "transition_workflow_id TEXT",
      "transition_requested_at TEXT",
      "transition_compaction_json TEXT",
      "plan_verdict_path TEXT",
      "plan_verdict_id TEXT",
      "iteration_count INTEGER NOT NULL DEFAULT 1",
      "current_iteration INTEGER NOT NULL DEFAULT 1",
      "review_budget INTEGER",
      "review_budget_consumed INTEGER NOT NULL DEFAULT 0",
      "pr_review_reserve INTEGER NOT NULL DEFAULT 0",
      "author_session_id TEXT",
      "reviewer_session_id TEXT",
      "author_harness TEXT",
      "reviewer_harness TEXT",
      "author_tool TEXT",
      "reviewer_tool TEXT",
      "invalid_resume_state TEXT",
      "invalid_resume_phase TEXT",
      "investigation_capture TEXT NOT NULL DEFAULT 'off'",
      "author_evidence_json TEXT",
      "reviewer_evidence_json TEXT",
    ]) {
      try {
        this.database.exec(`ALTER TABLE lanes ADD COLUMN ${column}`)
      } catch (error) {
        if (!String(error.message).includes("duplicate column name")) throw error
      }
    }
    try {
      this.database.exec(`ALTER TABLE lane_claims ADD COLUMN token TEXT NOT NULL DEFAULT ''`)
    } catch (error) {
      if (!String(error.message).includes("duplicate column name")) throw error
    }
  }

  close() {
    this.database?.close()
    this.database = null
  }

  saveLane(lane) {
    const authorSessionId = lane.authorSessionId ?? lane.opencodeSessionId
    const reviewerSessionId = lane.reviewerSessionId ?? lane.codexSessionId
    const authorHarness = lane.authorHarness ?? "opencode"
    const reviewerHarness = lane.reviewerHarness ?? "codex"
    const authorTool = lane.authorTool ?? "opencode"
    const reviewerTool = lane.reviewerTool ?? "codex"
    this.database
      .prepare(`INSERT INTO lanes (worktree_path, opencode_session_id, codex_session_id, author_session_id, reviewer_session_id, author_harness, reviewer_harness, author_tool, reviewer_tool, state, max_rounds, planning, planning_source, planning_reason, phase, plan_model, author_model, reviewer_model, transition_handoff_path, transition_workflow_id, transition_requested_at, transition_compaction_json, plan_verdict_path, plan_verdict_id, iteration_count, current_iteration, review_budget, review_budget_consumed, pr_review_reserve, invalid_resume_state, invalid_resume_phase, investigation_capture, author_evidence_json, reviewer_evidence_json, updated_at)
        VALUES (${Array(35).fill("?").join(", ")})
        ON CONFLICT(worktree_path) DO UPDATE SET
          opencode_session_id = excluded.opencode_session_id,
          codex_session_id = excluded.codex_session_id,
          author_session_id = excluded.author_session_id,
          reviewer_session_id = excluded.reviewer_session_id,
          author_harness = excluded.author_harness,
          reviewer_harness = excluded.reviewer_harness,
          author_tool = excluded.author_tool,
          reviewer_tool = excluded.reviewer_tool,
          state = excluded.state,
          max_rounds = excluded.max_rounds,
          planning = excluded.planning,
          planning_source = excluded.planning_source,
          planning_reason = excluded.planning_reason,
          phase = excluded.phase,
          plan_model = excluded.plan_model,
          author_model = excluded.author_model,
          reviewer_model = excluded.reviewer_model,
          transition_handoff_path = excluded.transition_handoff_path,
          transition_workflow_id = excluded.transition_workflow_id,
          transition_requested_at = excluded.transition_requested_at,
          transition_compaction_json = excluded.transition_compaction_json,
          plan_verdict_path = excluded.plan_verdict_path,
          plan_verdict_id = excluded.plan_verdict_id,
          iteration_count = excluded.iteration_count,
          current_iteration = excluded.current_iteration,
          review_budget = excluded.review_budget,
          review_budget_consumed = excluded.review_budget_consumed,
          pr_review_reserve = excluded.pr_review_reserve,
          invalid_resume_state = excluded.invalid_resume_state,
          invalid_resume_phase = excluded.invalid_resume_phase,
          investigation_capture = excluded.investigation_capture,
          author_evidence_json = excluded.author_evidence_json,
          reviewer_evidence_json = excluded.reviewer_evidence_json,
          updated_at = excluded.updated_at`)
      .run(
        lane.worktreePath,
        authorSessionId,
        reviewerSessionId,
        authorSessionId,
        reviewerSessionId,
        authorHarness,
        reviewerHarness,
        authorTool,
        reviewerTool,
        lane.state,
        lane.maxRounds,
        lane.planning ?? "not_required",
        lane.planningSource ?? "legacy",
        lane.planningReason ?? null,
        lane.phase ?? "building",
        lane.planModel ?? null,
        lane.authorModel ?? null,
        lane.reviewerModel ?? null,
        lane.transitionHandoffPath ?? null,
        lane.transitionWorkflowId ?? null,
        lane.transitionRequestedAt ?? null,
        lane.transitionCompaction ? JSON.stringify(lane.transitionCompaction) : null,
        lane.planVerdictPath ?? null,
        lane.planVerdictId ?? null,
        lane.iterationCount ?? 1,
        lane.currentIteration ?? 1,
        lane.reviewBudget ?? null,
        lane.reviewBudgetConsumed ?? 0,
        lane.prReviewReserve ?? 0,
        lane.invalidResumeState ?? null,
        lane.invalidResumePhase ?? null,
        lane.investigationCapture ?? "off",
        lane.authorEvidence ? JSON.stringify(lane.authorEvidence) : null,
        lane.reviewerEvidence ? JSON.stringify(lane.reviewerEvidence) : null,
        new Date().toISOString(),
      )
  }

  lane(worktreePath) {
    const row = this.database.prepare("SELECT * FROM lanes WHERE worktree_path = ?").get(worktreePath)
    return row ? toLane(row) : null
  }

  lanes() {
    return this.database.prepare("SELECT * FROM lanes ORDER BY worktree_path").all().map(toLane).filter((lane) => {
      const owner = this.cloveWorkspace(lane.worktreePath)
      return lane.authorSessionId && lane.reviewerSessionId && lane.state !== "provisioning" && (!owner || owner.phase === "ready")
    })
  }

  allLanes() {
    return this.database.prepare("SELECT * FROM lanes ORDER BY worktree_path").all().map(toLane)
  }

  cloveWorkspace(worktreePath) {
    const row = this.database.prepare("SELECT metadata_json FROM clove_workspaces WHERE worktree_path = ?").get(worktreePath)
    return row ? JSON.parse(row.metadata_json) : null
  }

  saveCloveWorkspace(worktreePath, metadata) {
    this.database.prepare("INSERT INTO clove_workspaces (worktree_path, metadata_json) VALUES (?, ?) ON CONFLICT(worktree_path) DO UPDATE SET metadata_json = excluded.metadata_json").run(worktreePath, JSON.stringify(metadata))
  }

  beginCloveLane(lane, metadata, issueUrl) {
    this.database.exec("BEGIN IMMEDIATE")
    try {
      if (this.lane(lane.worktreePath) || this.cloveWorkspace(lane.worktreePath)) throw new Error(`A lane already owns ${lane.worktreePath}.`)
      this.saveCloveWorkspace(lane.worktreePath, metadata)
      this.saveLane(lane)
      if (issueUrl) this.bindLaneIssue(lane.worktreePath, issueUrl)
      this.database.exec("COMMIT")
    } catch (error) {
      this.database.exec("ROLLBACK")
      throw error
    }
  }

  deleteLane(worktreePath) {
    this.database.prepare("DELETE FROM live_test_reviews WHERE worktree_path = ?").run(worktreePath)
    this.database.prepare("DELETE FROM human_intervention_events WHERE worktree_path = ?").run(worktreePath)
    this.database.prepare("DELETE FROM human_intervention_requests WHERE worktree_path = ?").run(worktreePath)
    this.database.prepare("DELETE FROM lane_issues WHERE worktree_path = ?").run(worktreePath)
    this.database.prepare("DELETE FROM human_plan_reviews WHERE worktree_path = ?").run(worktreePath)
    this.database.prepare("DELETE FROM human_review_settings WHERE worktree_path = ?").run(worktreePath)
    this.database.prepare("DELETE FROM lanes WHERE worktree_path = ?").run(worktreePath)
    this.database.prepare("DELETE FROM clove_workspaces WHERE worktree_path = ?").run(worktreePath)
  }

  liveTestReview(worktreePath) {
    const row = this.database.prepare("SELECT review_json FROM live_test_reviews WHERE worktree_path = ?").get(worktreePath)
    return row ? JSON.parse(row.review_json) : null
  }

  saveLiveTestReview(worktreePath, review) {
    this.database.prepare("INSERT INTO live_test_reviews (worktree_path, review_json) VALUES (?, ?) ON CONFLICT(worktree_path) DO UPDATE SET review_json = excluded.review_json").run(worktreePath, JSON.stringify(review))
  }

  interventionRequests(worktreePath) {
    return this.database.prepare("SELECT request_json FROM human_intervention_requests WHERE worktree_path = ? ORDER BY rowid").all(worktreePath).map(row => JSON.parse(row.request_json))
  }

  saveInterventionRequest(worktreePath, request) {
    this.database.prepare("INSERT INTO human_intervention_requests (worktree_path, request_id, request_json) VALUES (?, ?, ?) ON CONFLICT(worktree_path, request_id) DO UPDATE SET request_json = excluded.request_json").run(worktreePath, request.id, JSON.stringify(request))
  }

  interventionEventResult(worktreePath, eventId) {
    return this.database.prepare("SELECT result FROM human_intervention_events WHERE worktree_path = ? AND event_id = ?").get(worktreePath, eventId)?.result
  }

  interventionEventResults(worktreePath) {
    return this.database.prepare("SELECT event_id, result FROM human_intervention_events WHERE worktree_path = ? ORDER BY rowid").all(worktreePath).map(row => ({ id: row.event_id, result: row.result }))
  }

  saveInterventionEventResult(worktreePath, eventId, result) {
    this.database.prepare("INSERT INTO human_intervention_events (worktree_path, event_id, result) VALUES (?, ?, ?)").run(worktreePath, eventId, result)
  }

  humanReviewSettings(worktreePath) {
    const row = this.database.prepare("SELECT settings_json FROM human_review_settings WHERE worktree_path = ?").get(worktreePath)
    return row ? JSON.parse(row.settings_json) : null
  }

  saveHumanReviewSettings(worktreePath, settings) {
    if (!this.lane(worktreePath)) throw new Error(`No registered lane for ${worktreePath}.`)
    this.database.prepare("INSERT INTO human_review_settings (worktree_path, settings_json) VALUES (?, ?) ON CONFLICT(worktree_path) DO UPDATE SET settings_json = excluded.settings_json").run(worktreePath, JSON.stringify(settings))
  }

  haltForHuman(worktreePath, lane, settings) {
    this.database.exec("BEGIN IMMEDIATE")
    try {
      this.saveHumanReviewSettings(worktreePath, settings)
      this.saveLane({ ...lane, state: "human_review_intervention" })
      this.database.exec("COMMIT")
    } catch (error) {
      this.database.exec("ROLLBACK")
      throw error
    }
  }

  humanPlanReview(worktreePath) {
    const row = this.database.prepare("SELECT review_json FROM human_plan_reviews WHERE worktree_path = ?").get(worktreePath)
    return row ? JSON.parse(row.review_json) : null
  }

  saveHumanPlanReview(worktreePath, review) {
    if (!this.lane(worktreePath)) throw new Error(`No registered lane for ${worktreePath}.`)
    this.database.prepare("INSERT INTO human_plan_reviews (worktree_path, review_json) VALUES (?, ?) ON CONFLICT(worktree_path) DO UPDATE SET review_json = excluded.review_json")
      .run(worktreePath, JSON.stringify(review))
  }

  replaceHumanPlanReview(worktreePath, expected, review) {
    return this.database.prepare("UPDATE human_plan_reviews SET review_json = ? WHERE worktree_path = ? AND review_json = ?")
      .run(JSON.stringify(review), worktreePath, JSON.stringify(expected)).changes === 1
  }

  approveHumanPlanReview(worktreePath, expected, review) {
    this.database.exec("BEGIN IMMEDIATE")
    try {
      if (!this.replaceHumanPlanReview(worktreePath, expected, review)) throw new Error("Human review changed while recording approval; retry with the current plan")
      this.wakeHumanReviewLane(worktreePath)
      this.database.exec("COMMIT")
    } catch (error) {
      this.database.exec("ROLLBACK")
      throw error
    }
  }

  wakeHumanReviewLane(worktreePath) {
    const lane = this.lane(worktreePath)
    if (lane?.state === "awaiting_human_review") this.saveLane({ ...lane, state: "planning" })
  }

  recordHumanPlanFeedback(worktreePath, expected, review, settings) {
    this.database.exec("BEGIN IMMEDIATE")
    try {
      if (!this.replaceHumanPlanReview(worktreePath, expected, review)) throw new Error("Human review changed while recording feedback")
      this.saveHumanReviewSettings(worktreePath, settings)
      this.markDispatched(worktreePath, `plan-verdict:${review.verdictId}:approved`, { boundaryKind: "human-feedback" })
      this.wakeHumanReviewLane(worktreePath)
      this.database.exec("COMMIT")
    } catch (error) {
      this.database.exec("ROLLBACK")
      throw error
    }
  }

  bindLaneIssue(worktreePath, issueUrl) {
    this.database.prepare("INSERT INTO lane_issues (worktree_path, issue_url) VALUES (?, ?) ON CONFLICT(worktree_path) DO UPDATE SET issue_url = excluded.issue_url").run(worktreePath, issueUrl)
  }

  lanesForIssue(issueUrl) {
    return this.database.prepare("SELECT lanes.* FROM lanes JOIN lane_issues USING (worktree_path) WHERE issue_url = ?").all(issueUrl).map(toLane)
  }

  laneIssue(worktreePath) {
    return this.database.prepare("SELECT issue_url FROM lane_issues WHERE worktree_path = ?").get(worktreePath)?.issue_url
  }

  codeRabbitRequestsSince(since) {
    return this.database.prepare(`
      SELECT pr_url AS prUrl, head_sha AS headSha, check_id AS checkId, requested_at AS requestedAt
      FROM coderabbit_review_requests WHERE requested_at > ? AND rate_limited = 0
      ORDER BY requested_at DESC
    `).all(since)
  }

  reserveCodeRabbitRequest(candidate, now) {
    return this.database.prepare(`
      INSERT OR IGNORE INTO coderabbit_review_requests (pr_url, head_sha, check_id, requested_at)
      VALUES (?, ?, ?, ?)
    `).run(candidate.prUrl, candidate.headSha, candidate.checkId, now).changes > 0
  }

  recordCodeRabbitComment({ prUrl, headSha, checkId }, commentUrl) {
    this.database.prepare(`
      UPDATE coderabbit_review_requests SET comment_url = ?
      WHERE pr_url = ? AND head_sha = ? AND check_id = ?
    `).run(commentUrl, prUrl, headSha, checkId)
  }

  rejectCodeRabbitRequest({ prUrl, headSha, checkId }) {
    this.database.prepare(`
      UPDATE coderabbit_review_requests SET rate_limited = 1
      WHERE pr_url = ? AND head_sha = ? AND check_id = ?
    `).run(prUrl, headSha, checkId)
  }

  hasDispatched(worktreePath, eventKey) {
    return Boolean(
      this.database
        .prepare("SELECT 1 FROM dispatched_events WHERE worktree_path = ? AND event_key = ?")
        .get(worktreePath, eventKey),
    )
  }

  markDispatched(worktreePath, eventKey, { dispatchId = null, boundaryKind = "prompt", destinationRole = null } = {}) {
    this.database
      .prepare("INSERT OR IGNORE INTO dispatched_events (worktree_path, event_key, created_at, dispatch_id, boundary_kind, destination_role) VALUES (?, ?, ?, ?, ?, ?)")
      .run(worktreePath, eventKey, new Date().toISOString(), dispatchId, boundaryKind, destinationRole)
  }

  markDispatchedBatch(worktreePath, eventKeys, { dispatchId, destinationRole }) {
    this.database.prepare(`
      INSERT OR IGNORE INTO dispatched_events (worktree_path, event_key, created_at, dispatch_id, destination_role)
      SELECT ?, value, ?, ?, ? FROM json_each(?)
    `).run(worktreePath, new Date().toISOString(), dispatchId, destinationRole, JSON.stringify(eventKeys))
  }

  /**
   * Atomically journals an event as dispatched and persists the accompanying
   * lane update. The dispatch marker and the lane save (for example the
   * review-budget unit consumed by a `changes_requested` dispatch) commit
   * together or roll back together, so recovery can never observe an event
   * journaled as dispatched without the lane state its dispatch recorded.
   */
  dispatch(worktreePath, eventKey, lane, metadata, { replaceCommand = false, liveTestReview } = {}) {
    this.database.exec("BEGIN IMMEDIATE")
    try {
      if (replaceCommand) {
        this.database.prepare("DELETE FROM dispatched_events WHERE worktree_path = ? AND event_key = ? AND boundary_kind = 'command'").run(worktreePath, eventKey)
      }
      this.markDispatched(worktreePath, eventKey, metadata)
      this.saveLane(lane)
      if (liveTestReview) this.saveLiveTestReview(worktreePath, liveTestReview)
      this.database.exec("COMMIT")
    } catch (error) {
      this.database.exec("ROLLBACK")
      throw error
    }
  }

  resetCompactionTransition(worktreePath, eventKey, lane) {
    this.database.exec("BEGIN IMMEDIATE")
    try {
      this.clearDispatched(worktreePath, eventKey)
      this.saveLane(lane)
      this.database.exec("COMMIT")
    } catch (error) {
      this.database.exec("ROLLBACK")
      throw error
    }
  }

  /** Returns dispatched event keys and their recorded delivery timestamps. */
  dispatchedEvents(worktreePath) {
    const rows = this.database
      .prepare("SELECT event_key, created_at FROM dispatched_events WHERE worktree_path = ?")
      .all(worktreePath)
    return new Map(rows.map((row) => [row.event_key, row.created_at]))
  }

  /** Full observability markers for evidence attribution; legacy timestamp API stays stable. */
  dispatchRecords(worktreePath) {
    const rows = this.database
      .prepare("SELECT event_key, created_at, dispatch_id, boundary_kind, destination_role FROM dispatched_events WHERE worktree_path = ?")
      .all(worktreePath)
    return new Map(rows.map((row) => [row.event_key, {
      createdAt: row.created_at, dispatchId: row.dispatch_id, boundaryKind: row.boundary_kind,
      destinationRole: row.destination_role,
    }]))
  }

  /** Removes one recorded delivery so an operator-approved retry can re-dispatch it. */
  clearDispatched(worktreePath, eventKey) {
    this.database
      .prepare("DELETE FROM dispatched_events WHERE worktree_path = ? AND event_key = ?")
      .run(worktreePath, eventKey)
  }

  /**
   * Atomically claims a lane for dispatch and returns an ownership token, or
   * `null` when another dispatcher holds the current claim. Only the holder of
   * the returned token may renew or release the claim, so a dispatcher whose
   * stale lease was taken over cannot delete the replacement claim. A claim
   * abandoned by a crashed process is stolen once it is older than the timeout;
   * an active dispatcher keeps its lease fresh via `renewLaneClaim`.
   */
  claimLane(worktreePath) {
    this.database.exec("BEGIN IMMEDIATE")
    try {
      const existing = this.database
        .prepare("SELECT claimed_at FROM lane_claims WHERE worktree_path = ?")
        .get(worktreePath)
      const token = randomUUID()
      const now = new Date().toISOString()
      if (existing) {
        const age = Date.now() - Date.parse(existing.claimed_at)
        if (Number.isFinite(age) && age < CLAIM_TIMEOUT_MS) return null
        this.database
          .prepare("UPDATE lane_claims SET token = ?, claimed_at = ? WHERE worktree_path = ?")
          .run(token, now, worktreePath)
        return token
      }
      const inserted = this.database
        .prepare("INSERT OR IGNORE INTO lane_claims (worktree_path, token, claimed_at) VALUES (?, ?, ?)")
        .run(worktreePath, token, now)
      return inserted.changes > 0 ? token : null
    } finally {
      this.database.exec("COMMIT")
    }
  }

  /**
   * Refreshes a claim's lease, but only for the owner of its current
   * generation. An active dispatcher calls this on an interval so its claim
   * never ages into the takeover timeout while a send is in flight.
   */
  renewLaneClaim(worktreePath, token) {
    const result = this.database
      .prepare("UPDATE lane_claims SET claimed_at = ? WHERE worktree_path = ? AND token = ?")
      .run(new Date().toISOString(), worktreePath, token)
    return result.changes > 0
  }

  /** Releases a dispatch claim only if the caller owns its current generation. */
  releaseLane(worktreePath, token) {
    const result = this.database
      .prepare("DELETE FROM lane_claims WHERE worktree_path = ? AND token = ?")
      .run(worktreePath, token)
    return result.changes > 0
  }
}

function toLane(row) {
  return {
    worktreePath: row.worktree_path,
    authorSessionId: row.author_session_id,
    reviewerSessionId: row.reviewer_session_id,
    authorHarness: row.author_harness,
    reviewerHarness: row.reviewer_harness,
    authorTool: row.author_tool,
    reviewerTool: row.reviewer_tool,
    state: row.state,
    maxRounds: row.max_rounds,
    planning: row.planning,
    planningSource: row.planning_source,
    planningReason: row.planning_reason,
    phase: row.phase,
    planModel: row.plan_model,
    authorModel: row.author_model,
    reviewerModel: row.reviewer_model,
    transitionHandoffPath: row.transition_handoff_path,
    transitionWorkflowId: row.transition_workflow_id,
    transitionRequestedAt: row.transition_requested_at,
    transitionCompaction: row.transition_compaction_json ? JSON.parse(row.transition_compaction_json) : null,
    planVerdictPath: row.plan_verdict_path,
    planVerdictId: row.plan_verdict_id,
    iterationCount: row.iteration_count,
    currentIteration: row.current_iteration,
    reviewBudget: row.review_budget,
    reviewBudgetConsumed: row.review_budget_consumed,
    prReviewReserve: row.pr_review_reserve,
    invalidResumeState: row.invalid_resume_state,
    invalidResumePhase: row.invalid_resume_phase,
    investigationCapture: row.investigation_capture,
    authorEvidence: row.author_evidence_json ? JSON.parse(row.author_evidence_json) : null,
    reviewerEvidence: row.reviewer_evidence_json ? JSON.parse(row.reviewer_evidence_json) : null,
  }
}
