import { groupForWorktree } from "./aoe.mjs"
import { captureLaunchCommand, createOpenCodeEvidence, openCodeAttachCommand, stopOpenCodeServer } from "./investigation-capture.mjs"
import {
  ACTIVE_STATES,
  classifyEvent,
  compareEvents,
  handoffsFor,
  laneLimitViolation,
  matchesCurrentIteration,
  ReviewLoopCoordinator,
  readHandoffs,
  startClaimRenewal,
} from "./coordinator.mjs"

const STALE_AFTER_MS = 10 * 60 * 1000
const QUEUE_DIRECTORIES = ["inbox", "in-progress", "done", "archive"]
const PROGRESSING_STATES = new Set(["reviewing", "implementing", "planning"])

/**
 * Evidence-based lane diagnosis. Reads durable handoff files, the persisted
 * lane row, the dispatch journal, and AoE session liveness, then reports the
 * single next action -- or why none can be taken. Never sends or mutates.
 */
export async function analyzeLane({ aoe, state, worktreePath }) {
  const lane = state.lane(worktreePath)
  if (!lane) throw new Error(`No registered lane for ${worktreePath}.`)
  const { handoffs } = await handoffsFor(worktreePath)
  const allHandoffs = await readAllHandoffs(worktreePath)
  const events = handoffs.map(classifyEvent).filter(Boolean).sort(compareEvents)
  const dispatched = state.dispatchedEvents(worktreePath)
  const dispatchRecords = state.dispatchRecords(worktreePath)
  const laneLimit = (event, options = {}) => laneLimitViolation(lane, event, { ...options, roundBase: state.humanReviewSettings(worktreePath)?.roundBase ?? 0 })
  const sessions = await aoe.listSessions()
  const runtime = await aoe.runtimeSessions({ includeDead: true })
  const author = sessionInfo(lane.worktreePath, sessions, runtime, lane.authorSessionId, lane.authorTool)
  const reviewer = sessionInfo(lane.worktreePath, sessions, runtime, lane.reviewerSessionId, lane.reviewerTool)

  const analysis = {
    worktreePath,
    lane,
    sessions: { author, reviewer },
    verdict: null,
    reasons: [],
    nextEvent: null,
    nextTarget: null,
    pending: [],
    unconfirmed: [],
  }
  analysis.intervention = state.interventionRequests?.(worktreePath).find(item => item.status === "open")
  const finish = (verdict, reason) => {
    analysis.verdict = verdict
    analysis.reasons.push(reason)
    return analysis
  }

  if (lane.state === "human_review_intervention") {
    const intervention = state.humanReviewSettings(worktreePath)?.intervention
    return finish("blocked", `manual human intervention required${intervention ? ` for ${intervention.criterion}: ${intervention.reason}` : ""}; inspect the lane before taking further action`)
  }
  const humanReview = state.humanPlanReview(worktreePath)
  if (humanReview?.status === "pending") {
    return finish("blocked", `awaiting human review of ${humanReview.evidence.commit}; notification: ${humanReview.notification?.status ?? "not sent"}`)
  }

  if (lane.state === "invalid_handoff") {
    return finish("blocked", "lane holds an invalid handoff; remove or fix it in the queue before resuming")
  }
  if (lane.state === "blocked") {
    const blocker = events.findLast((event) => event.outcome === "blocked" && matchesCurrentIteration(lane, event) && !hasAdvancement(allHandoffs, event))
    if (blocker) {
      return finish("blocked", `reviewer reported a blocker in ${blocker.handoff.path}; resolve that blocker, then explicitly unblock with lane set-max-rounds --resume (include the desired limits)`)
    }
    const limited = events.find((event) => !dispatched.has(event.key) && matchesCurrentIteration(lane, event) && laneLimit(event))
    if (limited) {
      const limit = laneLimit(limited)
      return finish("blocked", `${limited.key} exceeds ${limit === "review_budget" ? `review budget ${lane.reviewBudget} (consumed ${lane.reviewBudgetConsumed ?? 0}; PR reserve ${lane.prReviewReserve ?? 0})` : `max_rounds ${lane.maxRounds}`}; raise that limit with lane set-max-rounds --resume`)
    }
    const waiting = events.filter((event) => !dispatched.has(event.key) && matchesCurrentIteration(lane, event))
    if (waiting.length === 1) {
      const event = waiting[0]
      const limits = Number.isInteger(lane.reviewBudget)
        ? ` --review-budget ${lane.reviewBudget}`
        : ""
      analysis.nextEvent = event
      analysis.nextTarget = targetSession(lane, event)
      analysis.canUnblock = true
      return finish("blocked", `saved blocked state remains, but current limits allow ${event.key} (${event.handoff.path}); no unresolved reviewer blocker was found. Run tars lane resume to clear this stop and continue, or use: tars lane set-max-rounds --worktree ${JSON.stringify(worktreePath)} --max-rounds ${lane.maxRounds}${limits} --resume`)
    }
    return finish("blocked", "lane state is blocked; changing limits alone does not clear it: use lane set-max-rounds --resume after resolving the blocker")
  }
  if (
    lane.state === "approved" &&
    !events.some(
      (event) => event.reopensLane && (!dispatched.has(event.key) || !hasAdvancement(allHandoffs, event)),
    )
  ) {
    return finish("no_action", "delivery complete: approved lane has no pending reopen")
  }

  const unusable = []
  if (!author.exists) {
    unusable.push(`author (${author.status === "missing" ? "not found" : "reused by another worktree or tool"})`)
  }
  if (!reviewer.exists) {
    unusable.push(`reviewer (${reviewer.status === "missing" ? "not found" : "reused by another worktree or tool"})`)
  }
  if (unusable.length) return finish("sessions_missing", `registered ${unusable.join(" and ")} session cannot be used`)

  const inactive = [
    ["author", author],
    ["reviewer", reviewer],
  ].filter(([, info]) => info.exists && (info.activity === "dead" || info.activity === "unknown"))
  if (inactive.length) {
    const detail = inactive.map(([role, info]) => `${role} session is ${info.activity}`).join(" and ")
    return finish("inactive_sessions", detail)
  }

  if (lane.phase === "compacting" && lane.transitionHandoffPath) {
    if (!lane.transitionCompaction) return finish("ambiguous", "legacy compaction transition has no completion evidence; inspect the author session before reconciling")
    if (lane.transitionCompaction.status === "dispatching") return finish("ambiguous", "implementation delivery outcome is uncertain; inspect the author session before reconciling")
    if (lane.transitionCompaction.status === "failed") return finish("ambiguous", `${lane.transitionCompaction.reason}; inspect the author session before reconciling`)
    const verdict = allHandoffs.map(classifyEvent).find((event) => event?.handoff.metadata.id === lane.planVerdictId && event.reviewKind === "plan")
    if (!verdict || !dispatched.has(verdict.key)) {
      return finish("ambiguous", "compaction delivery was not journaled; inspect the author session before reconciling the transition")
    }
    return finish("in_flight", "plan-to-build compact transition is in progress")
  }

  if (lane.phase === "feedback_compacting") {
    const operation = lane.transitionCompaction
    if (!operation || operation.status === "failed" || operation.status === "dispatching") {
      return finish("ambiguous", operation?.reason ?? "feedback compaction or delivery outcome is uncertain; inspect the sessions")
    }
    return finish("in_flight", "PR feedback compaction is in progress")
  }

  const overLimit = events.filter(
    (event) => !dispatched.has(event.key) && laneLimit(event) && matchesCurrentIteration(lane, event),
  )
  if (overLimit.length) {
    const violation = laneLimit(overLimit[0])
    const detail =
      violation === "review_budget"
        ? `review budget ${lane.reviewBudget} (consumed ${lane.reviewBudgetConsumed ?? 0}; PR reserve ${lane.prReviewReserve ?? 0})`
        : `max_rounds ${lane.maxRounds}`
    return finish("blocked", `undispatched event exceeds ${detail}`)
  }

  const pending = events.filter(
    (event) =>
      !dispatched.has(event.key) &&
      !(lane.state === "approved" && !event.reopensLane) &&
      matchesCurrentIteration(lane, event) &&
      !laneLimit(event),
  )
  analysis.pending = pending

  if (pending.length > 1) {
    return finish(
      "ambiguous",
      `${pending.length} actionable pending events: ${pending.map((event) => event.key).join(", ")}`,
    )
  }
  if (pending.length === 1) {
    return pendingVerdict(
      analysis,
      lane,
      pending[0],
      targetSession(lane, pending[0]) === lane.reviewerSessionId ? reviewer : author,
      dispatched,
    )
  }

  if (lane.phase === "compacting") {
    return finish("in_flight", "plan-to-build compact transition is in progress")
  }

  const unconfirmed = events.filter(
    (event) =>
      dispatched.has(event.key) &&
      dispatchRecords.get(event.key)?.boundaryKind !== "rejected" &&
      // Terminal blockers are recorded decisions, not prompts awaiting an agent.
      event.outcome !== "blocked" &&
      matchesCurrentIteration(lane, event) &&
      !laneLimit(event, { alreadyConsumed: true }) &&
      !hasAdvancement(allHandoffs, event),
  )
  analysis.unconfirmed = unconfirmed

  if (unconfirmed.length > 1) {
    return finish(
      "ambiguous",
      `${unconfirmed.length} recorded deliveries lack confirmation: ${unconfirmed.map((event) => event.key).join(", ")}`,
    )
  }
  if (unconfirmed.length === 1) {
    return pendingVerdict(
      analysis,
      lane,
      unconfirmed[0],
      targetSession(lane, unconfirmed[0]) === lane.reviewerSessionId ? reviewer : author,
      dispatched,
    )
  }

  const anyBusy = [author, reviewer].some(
    (info) => info.exists && info.activity !== "dead" && !ACTIVE_STATES.has(info.activity),
  )
  if (PROGRESSING_STATES.has(lane.state) && anyBusy) {
    return finish("in_flight", `${lane.state} with an active session; waiting for the agent`)
  }
  if (PROGRESSING_STATES.has(lane.state)) {
    return finish("ambiguous", `lane state ${lane.state} but no handoff or session activity evidence`)
  }
  return finish("no_action", "no pending action; awaiting the agent's next handoff")
}

function pendingVerdict(analysis, lane, event, session, dispatched) {
  analysis.nextEvent = event
  analysis.nextTarget = targetSession(lane, event)
  const role = session.id === lane.reviewerSessionId ? "reviewer" : "author"
  if (!ACTIVE_STATES.has(session.activity)) {
    return { ...analysis, verdict: "in_flight", reasons: [`${role} session is busy (${session.activity})`] }
  }
  if (dispatched.has(event.key)) {
    const recordedAt = Date.parse(dispatched.get(event.key) ?? "")
    const age = Number.isFinite(recordedAt) ? Date.now() - recordedAt : NaN
    if (!Number.isFinite(age) || age >= STALE_AFTER_MS) {
      return {
        ...analysis,
        verdict: "stale_delivery",
        reasons: [`recorded delivery ${event.key} has no advancement and the ${role} session is idle`],
      }
    }
    return {
      ...analysis,
      verdict: "in_flight",
      reasons: [`recorded delivery ${event.key} is recent; waiting on ${role}`],
    }
  }
  return {
    ...analysis,
    verdict: "needs_dispatch",
    reasons: [`one actionable ${event.handoff.metadata.type} event for ${role}`],
  }
}

/**
 * Resumes a lane only on explicit operator intent. Read-only unless `dispatch`
 * or `createSessions` is set, and each flag enables exactly one recovery action
 * only when the evidence supports it.
 */
export async function resumeLane({ aoe, state, worktreePath, dispatch = false, unblock = false, createSessions = false, retryCompaction = false, captureRuntime, validateCommit, compactionEvidence }) {
  let analysis = await analyzeLane({ aoe, state, worktreePath })

  if (retryCompaction) {
    const token = state.claimLane(worktreePath)
    if (!token) throw new Error(`Cannot retry compaction: lane ${worktreePath} is claimed`)
    const renewal = startClaimRenewal(() => state.renewLaneClaim(worktreePath, token))
    try {
      analysis = await analyzeLane({ aoe, state, worktreePath })
      const lane = analysis.lane
      if (lane.phase === "feedback_compacting" && analysis.verdict === "ambiguous") {
        const operation = lane.transitionCompaction
        if (!operation || operation.status === "dispatching" || operation.deliveryUncertain) throw new Error("Cannot retry uncertain feedback delivery automatically; inspect the author session and reconcile it first")
        state.saveLane({ ...lane, transitionCompaction: { ...operation, status: "ready", reason: null, runtimePid: null } })
        const coordinator = new ReviewLoopCoordinator({ aoe, state, validateCommit, compactionEvidence })
        const result = await coordinator.dispatchLane(state.lane(worktreePath))
        return { analysis: await analyzeLane({ aoe, state, worktreePath }), action: result[0] ?? null }
      }
      if (lane.phase !== "compacting" || analysis.verdict !== "ambiguous") throw new Error("Compaction can be retried only after an ambiguous or failed transition has been inspected")
      const events = (await readAllHandoffs(worktreePath)).map(classifyEvent).filter(Boolean)
      const verdict = events.find((event) => event.handoff.metadata.id === lane.planVerdictId && event.reviewKind === "plan")
      if (!verdict) throw new Error("Cannot locate the plan verdict for the compaction transition")
      state.resetCompactionTransition(worktreePath, verdict.key, { ...lane, state: "planning", phase: "planning", transitionHandoffPath: null, transitionWorkflowId: null, transitionRequestedAt: null, transitionCompaction: null })
      const coordinator = new ReviewLoopCoordinator({ aoe, state, validateCommit, compactionEvidence })
      const result = await coordinator.dispatchLane(state.lane(worktreePath))
      return { analysis: await analyzeLane({ aoe, state, worktreePath }), action: result[0] ?? null }
    } finally {
      renewal.stop()
      state.releaseLane(worktreePath, token)
    }
  }

  if (createSessions) {
    if (analysis.verdict !== "sessions_missing") {
      throw new Error(
        `Refusing --create-sessions: verdict is ${analysis.verdict}, not sessions_missing. ${analysis.reasons.join("; ")}`,
      )
    }
    await recreateMissingSessions({ aoe, state, lane: analysis.lane, captureRuntime })
    analysis = await analyzeLane({ aoe, state, worktreePath })
  }

  if (!dispatch) return { analysis, action: null }

  if (!["needs_dispatch", "stale_delivery"].includes(analysis.verdict) && !(unblock && analysis.canUnblock)) {
    if (unblock) return { analysis, action: null }
    throw new Error(`Refusing --dispatch: verdict is ${analysis.verdict}. ${analysis.reasons.join("; ")}`)
  }

  // The claim spans the stale-marker clear through the prompt send so no other
  // dispatcher (for example a concurrently polling watcher) can observe the
  // cleared marker and dispatch the same event. The token makes release
  // ownership-aware: a takeover cannot be undone by the previous owner.
  const token = state.claimLane(worktreePath)
  if (!token) {
    throw new Error(
      `Refusing --dispatch: lane ${worktreePath} is claimed by another dispatcher. Stop the shared watcher or retry.`,
    )
  }
  const renewal = startClaimRenewal(() => state.renewLaneClaim(worktreePath, token))
  try {
    // Re-check under the dispatcher claim before clearing any saved stop.
    analysis = await analyzeLane({ aoe, state, worktreePath })
    if (unblock && analysis.canUnblock) {
      state.saveLane({ ...analysis.lane, state: analysis.lane.phase === "planning" ? "planning" : "implementing" })
      analysis = await analyzeLane({ aoe, state, worktreePath })
    }
    if (!["needs_dispatch", "stale_delivery"].includes(analysis.verdict)) {
      return { analysis, action: null }
    }
    if (analysis.verdict === "stale_delivery") {
      state.clearDispatched(worktreePath, analysis.nextEvent.key)
    }
    const coordinator = new ReviewLoopCoordinator({ aoe, state, validateCommit })
    const results = await coordinator.dispatchLane(state.lane(worktreePath))
    if (!results.length) {
      throw new Error(
        `Resume dispatched nothing for ${worktreePath}; run lane diagnose to see the current verdict.`,
      )
    }
    return { analysis: await analyzeLane({ aoe, state, worktreePath }), action: results[0] }
  } finally {
    renewal.stop()
    state.releaseLane(worktreePath, token)
  }
}

async function recreateMissingSessions({ aoe, state, lane, captureRuntime }) {
  const sessions = await aoe.listSessions()
  const suffix = lane.worktreePath.split("/").filter(Boolean).at(-1) ?? "worktree"
  const group = groupForWorktree(lane.worktreePath)
  const updated = { ...lane }
  const authorValid = sessions.some(
    (session) =>
      session.id === lane.authorSessionId && session.path === lane.worktreePath && session.tool === lane.authorTool,
  )
  const reviewerValid = sessions.some(
    (session) =>
      session.id === lane.reviewerSessionId && session.path === lane.worktreePath && session.tool === lane.reviewerTool,
  )
  if (!authorValid) {
    const previous = updated.authorEvidence
    const options = await replacementOptions(updated, "author", captureRuntime)
    const before = new Set((await aoe.listSessions()).map((session) => session.id))
    try {
      const author = await aoe.addSession(lane.worktreePath, lane.authorTool, `Review loop author resume (${suffix})`, { ...options, group })
      updated.authorSessionId = author.id
      if (updated.authorEvidence?.harness === "opencode") updated.authorEvidence = { ...updated.authorEvidence, aoeSessionId: author.id }
      state.saveLane(updated)
      await stopOpenCodeServer(previous, captureRuntime)
    } catch (error) {
      await removeFailedReplacement(aoe, lane.worktreePath, lane.authorTool, before)
      await stopOpenCodeServer(updated.authorEvidence, captureRuntime)
      throw error
    }
  }
  if (!reviewerValid) {
    const previous = updated.reviewerEvidence
    const options = await replacementOptions(updated, "reviewer", captureRuntime)
    const before = new Set((await aoe.listSessions()).map((session) => session.id))
    try {
      const reviewer = await aoe.addSession(lane.worktreePath, lane.reviewerTool, `Review loop reviewer resume (${suffix})`, { ...options, group })
      updated.reviewerSessionId = reviewer.id
      if (updated.reviewerEvidence?.harness === "opencode") updated.reviewerEvidence = { ...updated.reviewerEvidence, aoeSessionId: reviewer.id }
      state.saveLane(updated)
      await stopOpenCodeServer(previous, captureRuntime)
    } catch (error) {
      await removeFailedReplacement(aoe, lane.worktreePath, lane.reviewerTool, before)
      await stopOpenCodeServer(updated.reviewerEvidence, captureRuntime)
      throw error
    }
  }
}

async function removeFailedReplacement(aoe, worktreePath, tool, before) {
  const created = (await aoe.listSessions().catch(() => [])).filter(
    (session) => session.path === worktreePath && session.tool === tool && !before.has(session.id),
  )
  for (const session of created) await aoe.removeSession(session.id, { purge: true, force: true }).catch(() => {})
}

async function replacementOptions(lane, role, captureRuntime) {
  const harness = lane[`${role}Harness`] ?? lane[`${role}Tool`]
  const evidenceKey = `${role}Evidence`
  if (lane.investigationCapture !== "capture" && !(harness === "opencode" && lane[evidenceKey]?.harness === "opencode")) return { extraArgs: recoveryModelArgs(lane, role) }
  if (harness === "codex") {
    return { extraArgs: recoveryModelArgs(lane, role), command: captureLaunchCommand({ key: "codex" }, lane[evidenceKey]) }
  }
  if (harness !== "opencode") throw new Error(`Cannot replace capture-enabled ${role} session for ${harness}.`)
  const previous = lane[evidenceKey]
  const planning = role === "author" && lane.phase === "planning"
  const model = role === "author" ? lane.authorModel : lane.reviewerModel
  const evidence = await createOpenCodeEvidence({
    worktreePath: lane.worktreePath, role, model, agent: planning ? "tars-plan" : "build",
    buildModel: role === "author" ? lane.authorModel : lane.reviewerModel,
    planModel: planning ? lane.planModel : null, runtime: captureRuntime,
  })
  const { previous: history = [], ...priorSession } = previous ?? {}
  lane[evidenceKey] = { ...evidence, previous: previous ? [...history, priorSession] : [] }
  return { extraArgs: [], command: openCodeAttachCommand(evidence) }
}

function recoveryModelArgs(lane, role) {
  if (role === "reviewer") return lane.reviewerModel ? ["--model", lane.reviewerModel] : []
  if (lane.phase === "planning" && lane.authorTool === "opencode") {
    return ["--agent", "tars-plan", ...(lane.planModel ? ["--model", lane.planModel] : [])]
  }
  const planning = (lane.invalidResumePhase ?? lane.phase) === "planning"
  const model = planning && lane.authorHarness === "codex" ? lane.planModel ?? lane.authorModel : lane.authorModel
  return model ? ["--model", model] : []
}

function sessionInfo(worktreePath, sessions, runtime, sessionId, tool) {
  const registered = sessions.find((session) => session.id === sessionId)
  const status = !registered
    ? "missing"
    : registered.path !== worktreePath || registered.tool !== tool
      ? "mismatched"
      : "ok"
  const entry = runtime.find((entry) => entry.session === sessionId)
  return {
    id: sessionId,
    exists: status === "ok",
    status,
    activity: status === "ok" ? (entry ? String(entry.state).toLowerCase() : "unknown") : status,
    substrate: entry?.substrate,
  }
}

function targetSession(lane, event) {
  if (event.destination === "terminal") return lane.authorSessionId
  return event.destination === "reviewer" ? lane.reviewerSessionId : lane.authorSessionId
}

function hasAdvancement(handoffs, event) {
  const { workflow_id, id } = event.handoff.metadata
  return handoffs.some((handoff) => {
    const metadata = handoff.metadata
    if (metadata.id === id) return false
    if (metadata.responds_to === id) return true
    return sameWorkflow(metadata.workflow_id, workflow_id) && Number.isInteger(metadata.round) && metadata.round > event.round
  })
}

/**
 * A plan verdict commonly uses the issue number (for example, `10`), while
 * its implementation iterations use a decimal workflow id (`10.0`). They
 * are one workflow for advancement purposes, not separate lanes.
 */
function sameWorkflow(left, right) {
  const normalizedLeft = String(left ?? "").trim()
  const normalizedRight = String(right ?? "").trim()
  if (!normalizedLeft || !normalizedRight) return false
  if (normalizedLeft === normalizedRight) return true
  const numericLeft = Number(normalizedLeft)
  const numericRight = Number(normalizedRight)
  return Number.isFinite(numericLeft) && Number.isFinite(numericRight) && numericLeft === numericRight
}

async function readAllHandoffs(worktreePath) {
  const entries = await readHandoffs(worktreePath, QUEUE_DIRECTORIES)
  return entries.map((entry) => entry.handoff)
}

/** Renders a one-glance, greppable diagnosis for the CLI. */
export function formatAnalysis(analysis) {
  const { lane, sessions } = analysis
  const iteration = lane.iterationCount > 1 ? `, iteration ${lane.currentIteration}/${lane.iterationCount}` : ""
  const budget = Number.isInteger(lane.reviewBudget)
    ? `, review budget ${lane.reviewBudget} (consumed ${lane.reviewBudgetConsumed ?? 0}${lane.prReviewReserve ? `; PR reserve ${lane.prReviewReserve}` : ""})`
    : ""
  const lines = [
    `Worktree: ${analysis.worktreePath}`,
    `State:    ${lane.state} (phase ${lane.phase}${iteration}${budget})`,
    `Sessions: author ${sessions.author.id} [${sessions.author.activity}]`,
    `          reviewer ${sessions.reviewer.id} [${sessions.reviewer.activity}]`,
    `Verdict:  ${analysis.verdict}`,
  ]
  if (analysis.intervention) lines.push(`Human input: ${analysis.intervention.id} (${analysis.intervention.kind}); ${analysis.intervention.reason}; notification: ${analysis.intervention.notification?.status ?? "pending"}`)
  for (const reason of analysis.reasons) lines.push(`  reason: ${reason}`)
  if (analysis.nextEvent) {
    lines.push(`Next:     ${analysis.nextEvent.key} -> ${analysis.nextTarget} [${analysis.nextEvent.destination}]`)
  }
  return lines.join("\n")
}
