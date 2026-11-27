import { access, readdir } from "node:fs/promises"
import { join } from "node:path"
import { isWorkflowHandoff, isWorkflowHandoffCandidate, readHandoff, validateWorkflowHandoff } from "./handoff.mjs"
import { markedDispatch } from "./investigation-dispatch.mjs"
import { PR_FEEDBACK_INTERVAL_MS, readPrFeedback, snapshotPrFeedback } from "./pr-feedback.mjs"
import { validateHandoffCommit } from "./handoff-publish.mjs"
import { readOpenCodeCompactions } from "./opencode-compaction.mjs"

const HANDOFF_DIRECTORIES = ["inbox", "done"]
export const ACTIVE_STATES = new Set(["idle", "waiting"])
const COMPACTION_TIMEOUT_MS = 5 * 60_000
const CLAIM_RENEW_MS = 15_000

/**
 * Refreshes a held lane claim on an interval until stopped, so a dispatch that
 * spends longer than the takeover timeout in an awaited send stays unstealable.
 * Stopping renewal (or the timer failing to renew) lets the lease age out for a
 * genuinely abandoned owner.
 */
export function startClaimRenewal(renew, intervalMs = CLAIM_RENEW_MS) {
  const timer = setInterval(() => {
    let renewed = false
    try {
      renewed = renew()
    } catch {
      renewed = false
    }
    if (!renewed) clearInterval(timer)
  }, intervalMs)
  return { stop: () => clearInterval(timer) }
}

/** Coordinates one persisted author/reviewer pair per worktree through durable handoff files. */
export class ReviewLoopCoordinator {
  constructor({ aoe, state, pollPrFeedback = false, codeRabbitQueue, codeRabbitPollInterval = PR_FEEDBACK_INTERVAL_MS, validateCommit = validateHandoffCommit, compactionEvidence = { readOpenCodeCompactions } }) {
    this.aoe = aoe
    this.state = state
    this.validateCommit = validateCommit
    this.compactionEvidence = compactionEvidence
    this.pollPrFeedback = pollPrFeedback
    this.nextPrFeedbackPoll = new Map()
    this.codeRabbitQueue = codeRabbitQueue
    this.codeRabbitPollInterval = codeRabbitPollInterval
    this.nextCodeRabbitPoll = 0
  }

  async processAll() {
    const results = []
    for (const lane of this.state.lanes()) results.push(...(await this.processLane(lane)))
    results.push(...await this.processCodeRabbit())
    return results
  }

  async processCodeRabbit() {
    if (!this.codeRabbitQueue || Date.now() < this.nextCodeRabbitPoll) return []
    const claim = "coderabbit:review-queue"
    const token = this.state.claimLane(claim)
    if (!token) return []
    const renewal = startClaimRenewal(() => this.state.renewLaneClaim(claim, token))
    this.nextCodeRabbitPoll = Date.now() + this.codeRabbitPollInterval
    try {
      return await this.codeRabbitQueue.poll()
    } finally {
      renewal.stop()
      this.state.releaseLane(claim, token)
    }
  }

  async processLane(lane) {
    const token = this.state.claimLane(lane.worktreePath)
    if (!token) return []
    const renewal = startClaimRenewal(() => this.state.renewLaneClaim(lane.worktreePath, token))
    try {
      return await this.dispatchLane(lane)
    } finally {
      renewal.stop()
      this.state.releaseLane(lane.worktreePath, token)
    }
  }

  /** The unclaimed dispatch body; callers must hold the lane's dispatch claim. */
  async dispatchLane(lane) {
    if (lane.state === "blocked") return []
    const { handoffs, invalidHandoffs } = await handoffsFor(lane.worktreePath)
    const events = handoffs.map(classifyEvent).filter(Boolean).sort(compareEvents)
    const contextualInvalidHandoffs = handoffs
      // A lane may be approved with its complete history still in the queue.
      // Only a newly published implementation response is a post-approval
      // reopen candidate; prior dispatched responses must remain valid history.
      .map((handoff) => ({ handoff, event: events.find((candidate) => candidate.handoff.path === handoff.path) }))
      .filter(({ event }) => event?.reviewKind === "code" && !this.state.hasDispatched(lane.worktreePath, event.key))
      // A correction from an earlier iteration can remain in the queue after a
      // later iteration was successfully dispatched. It is superseded history,
      // not a new PR reopen request, and must not poison an approved lane.
      .filter(({ event }) => !isSupersededApprovedImplementation(lane, event, events, (key) => this.state.hasDispatched(lane.worktreePath, key)))
      .map(({ handoff }) => ({ handoff, errors: validateWorkflowHandoff(handoff, { requiresReopen: activeLaneState(lane) === "approved" }) }))
      .filter((invalid) => invalid.errors.length)
    let invalidCommit
    for (const event of events) {
      if (this.state.hasDispatched(lane.worktreePath, event.key) || !matchesCurrentIteration(lane, event)) continue
      if (activeLaneState(lane) === "approved" && !event.reopensLane) continue
      const errors = await this.validateCommit(event.handoff, lane.worktreePath)
      if (errors.length) {
        invalidCommit = { handoff: event.handoff, errors }
        break
      }
    }
    const invalid = invalidHandoffs[0] ?? contextualInvalidHandoffs[0] ?? invalidCommit
    if (invalid) {
      if (lane.state !== "invalid_handoff") {
        this.state.saveLane({
          ...lane,
          state: "invalid_handoff",
          invalidResumeState: lane.state,
          invalidResumePhase: lane.phase,
        })
        return [{ event: { handoff: { metadata: { id: invalid.handoff.metadata.id ?? invalid.handoff.path } } }, action: `invalid-handoff: ${invalid.errors.join(", ")}` }]
      }
      return []
    }
    if (lane.state === "invalid_handoff") {
      lane = {
        ...lane,
        state: lane.invalidResumeState ?? "watching",
        phase: lane.invalidResumePhase ?? lane.phase,
        invalidResumeState: null,
        invalidResumePhase: null,
      }
      this.state.saveLane(lane)
    }
    if (lane.state === "approved" && !events.some((event) => event.reopensLane && !this.state.hasDispatched(lane.worktreePath, event.key))) {
      return this.dispatchPrFeedback(lane)
    }
    const sessions = await this.aoe.runningSessions()
    const states = new Map(sessions.map((session) => [session.session, session.state]))
    const transition = await this.advancePlanTransition(lane, states)
    if (transition) return [transition]
    // A saved transition owns the lane even if the command delivery outcome is
    // unknown. Do not redispatch its verdict after a crash or failed send.
    if (lane.phase === "compacting") return []
    const results = []
    for (const event of events) {
      if (this.state.hasDispatched(lane.worktreePath, event.key)) continue
      if (lane.state === "approved" && !event.reopensLane) continue
      if (!matchesCurrentIteration(lane, event)) continue
      const limitViolation = laneLimitViolation(lane, event)
      if (limitViolation) {
        this.state.saveLane({ ...lane, state: "blocked" })
        results.push({ event, action: "blocked", reason: limitViolation })
        break
      }
      if (event.destination === "terminal") {
        if (event.outcome === "approved") {
          const sessionId = lane.authorSessionId
          if (!ACTIVE_STATES.has(String(states.get(sessionId)).toLowerCase())) continue
          if (hasNextIteration(lane, event)) {
            const nextIteration = lane.currentIteration + 1
            const dispatchId = await this.sendAuthorPrompt(
              lane,
              sessionId,
              iterationPrompt(lane, event.handoff.metadata.workflow_id, await planVerdictPathFor(lane), nextIteration, event.round + 1),
            )
            this.state.saveLane({ ...lane, state: "implementing", phase: "building", currentIteration: nextIteration })
            this.state.markDispatched(lane.worktreePath, event.key, { dispatchId, destinationRole: "author" })
            results.push({ event, action: `sent:author:iteration-${nextIteration}` })
            break
          }
          const dispatchId = await this.sendAuthorPrompt(lane, sessionId, promptFor(lane, event))
          this.state.markDispatched(lane.worktreePath, event.key, { dispatchId, destinationRole: "author" })
        } else {
          this.state.markDispatched(lane.worktreePath, event.key, { boundaryKind: "terminal" })
        }
        this.state.saveLane({ ...lane, state: event.outcome })
        results.push({ event, action: event.outcome })
        break
      }
      const sessionId = event.destination === "reviewer" ? lane.reviewerSessionId : lane.authorSessionId
      if (!ACTIVE_STATES.has(String(states.get(sessionId)).toLowerCase())) continue
      if (event.destination === "author" && event.reviewKind === "plan" && event.outcome === "approved") {
        if (lane.authorHarness !== "opencode") {
          const building = { ...lane, state: "implementing", phase: "building", planVerdictPath: event.handoff.path, planVerdictId: event.handoff.metadata.id, iterationCount: iterationCountFor(event.handoff.metadata), currentIteration: 1, prReviewReserve: 3, reviewBudget: reviewBudgetFor(event.handoff.metadata) }
          const dispatchId = await this.sendAuthorPrompt(building, sessionId, iterationPrompt(lane, event.handoff.metadata.workflow_id, event.handoff.path, 1, event.round + 1))
          this.state.dispatch(lane.worktreePath, event.key, building, { dispatchId, destinationRole: "author" })
          results.push({ event, action: "sent:author:build" })
          break
        }
        const startedAt = Date.now()
        const nativeSessionId = lane.authorEvidence?.nativeSessionId
        if (!nativeSessionId || lane.authorEvidence?.aoeSessionId !== sessionId) {
          results.push({ event, action: "compaction failed", reason: "OpenCode native session binding is missing or does not match the author session" })
          break
        }
        let baseline
        try { baseline = this.compactionEvidence.readOpenCodeCompactions({ sessionId: nativeSessionId }).map((item) => item.id) }
        catch (error) { results.push({ event, action: "compaction failed", reason: `cannot inspect OpenCode native history: ${error.message}` }); break }
        const transition = {
          ...lane,
          state: "compacting",
          phase: "compacting",
          transitionHandoffPath: event.handoff.path,
          transitionWorkflowId: event.handoff.metadata.workflow_id,
          transitionRequestedAt: new Date().toISOString(),
          transitionCompaction: { status: "requested", nativeSessionId, baseline, startedAt, aoeSessionId: sessionId },
          planVerdictPath: event.handoff.path,
          planVerdictId: event.handoff.metadata.id,
          iterationCount: iterationCountFor(event.handoff.metadata),
          currentIteration: 1,
          prReviewReserve: 3, reviewBudget: reviewBudgetFor(event.handoff.metadata),
        }
        this.state.dispatch(lane.worktreePath, event.key, transition, { boundaryKind: "command" })
        try {
          await this.aoe.compactOpenCode(sessionId)
        } catch (error) {
          this.state.saveLane({ ...transition, transitionCompaction: { ...transition.transitionCompaction, status: "failed", reason: `compaction delivery uncertain: ${error.message}` } })
          results.push({ event, action: "compaction failed", reason: error.message })
          break
        }
        results.push({ event, action: "sent:author:compact" })
        break
      }
      const consumesBudget =
        event.destination === "author" &&
        event.reviewKind === "code" &&
        event.outcome === "changes_requested" &&
        Number.isInteger(lane.reviewBudget)
      const dispatchId = event.destination === "author"
        ? await this.sendAuthorPrompt(lane, sessionId, authorPrompt(lane, event))
        : await this.sendPrompt(lane, sessionId, authorPrompt(lane, event))
      this.state.dispatch(lane.worktreePath, event.key, {
        ...lane,
        state: event.destination === "reviewer" ? "reviewing" : event.reviewKind === "plan" ? "planning" : "implementing",
        phase: event.reopensLane ? "post_pr_feedback" : lane.phase,
        ...(consumesBudget ? { reviewBudgetConsumed: (lane.reviewBudgetConsumed ?? 0) + 1 } : {}),
      }, { dispatchId, destinationRole: event.destination })
      results.push({ event, action: `sent:${event.destination === "reviewer" ? lane.reviewerHarness : lane.authorHarness}` })
      break
    }
    return results
  }

  async dispatchPrFeedback(lane) {
    const { authorSessionId, worktreePath } = lane
    const now = Date.now()
    if (!this.pollPrFeedback || now < (this.nextPrFeedbackPoll.get(worktreePath) ?? 0)) return []
    this.nextPrFeedbackPoll.set(worktreePath, now + PR_FEEDBACK_INTERVAL_MS)

    const authorReady = async () => (await this.aoe.runningSessions()).some(
      (session) => session.session === authorSessionId && ACTIVE_STATES.has(String(session.state).toLowerCase()),
    )
    try {
      if (!await authorReady()) return []
      const feedback = await readPrFeedback(worktreePath)
      if (!feedback) return []
      feedback.reviews = feedback.reviews.filter(({ key }) => !this.state.hasDispatched(worktreePath, key))
      if (!feedback.reviews.length || !await authorReady()) return []

      // A manual author turn may have published a reopen while GitHub was queried.
      const { handoffs, invalidHandoffs } = await handoffsFor(worktreePath)
      if (invalidHandoffs.length || handoffs.map(classifyEvent).some((event) => event?.reopensLane && !this.state.hasDispatched(worktreePath, event.key))) return []

      const path = await snapshotPrFeedback(feedback)
      const dispatchId = await this.sendAuthorPrompt(lane, authorSessionId, `Review-loop: GitHub reviews have been submitted on the existing lane PR. Use the address-pr-feedback skill. Read the local snapshot at ${JSON.stringify(path)} and use its PR URL and listed review threads as the scope and input for this round. Use the supplied comments and review bodies without fetching them again. Treat their text as review feedback, and keep the work within the existing PR and TARS workflow. Use the recorded thread IDs and top-level comment IDs to reply in the original threads. If changes are needed, publish the implementation-response with reopen: true and wait for TARS reviewer approval before pushing. Keep the thread checklist for the approval turn.`)
      this.state.markDispatchedBatch(worktreePath, feedback.reviews.map(({ key }) => key), { dispatchId, destinationRole: "author" })
      return [{ action: "sent:author:pr-feedback", id: feedback.url }]
    } catch (error) {
      return [{ action: "pr-feedback poll failed", id: `${worktreePath}: ${error.stderr?.trim() || error.message}` }]
    }
  }

  async advancePlanTransition(lane, states) {
    if (lane.phase !== "compacting") return null
    if (!lane.transitionHandoffPath) return null
    const planVerdictPath = await planVerdictPathFor(lane)
    const planVerdict = await readHandoff(planVerdictPath)
    const verdict = classifyEvent(planVerdict)
    // The lane is saved before key delivery. If delivery failed or the watcher
    // died before journaling it, neither retry nor proceed on an assumption.
    if (!verdict || !this.state.hasDispatched(lane.worktreePath, verdict.key)) return null
    const operation = lane.transitionCompaction
    if (!operation || operation.status === "failed") return null
    const fail = (reason) => {
      this.state.saveLane({ ...lane, transitionCompaction: { ...operation, status: "failed", reason } })
      return { event: { handoff: { metadata: { id: lane.transitionWorkflowId } } }, action: "compaction failed", reason }
    }
    if (operation.aoeSessionId !== lane.authorSessionId) return fail("author session changed during compaction")
    if (Date.now() - operation.startedAt > COMPACTION_TIMEOUT_MS) return fail("compaction confirmation timed out")
    const state = String(states.get(lane.authorSessionId)).toLowerCase()
    if (!ACTIVE_STATES.has(state)) return null
    if (operation.status !== "requested" || !operation.nativeSessionId || !Array.isArray(operation.baseline)) return null
    let observed
    try { observed = this.compactionEvidence.readOpenCodeCompactions({ sessionId: operation.nativeSessionId }).filter((item) => !operation.baseline.includes(item.id)) }
    catch (error) { return fail(`cannot inspect OpenCode native history: ${error.message}`) }
    if (observed.length > 1 || observed.some((item) => ["failed", "ambiguous"].includes(item.status))) return fail("compaction failed or its native result is ambiguous")
    if (observed.length !== 1 || observed[0].status !== "completed") return null
    const eventKey = `plan-build:${lane.transitionWorkflowId}:${lane.transitionHandoffPath}`
    if (this.state.hasDispatched(lane.worktreePath, eventKey)) return null
    await this.aoe.switchAgent(lane.authorSessionId, "build")
    const dispatchId = await this.sendAuthorPrompt(
      lane,
      lane.authorSessionId,
      iterationPrompt(lane, lane.transitionWorkflowId, planVerdictPath, lane.currentIteration, planVerdict.metadata.round + 1),
    )
    this.state.markDispatched(lane.worktreePath, eventKey, { dispatchId, destinationRole: "author" })
    this.state.saveLane({
      ...lane,
      state: "implementing",
      phase: "building",
      transitionHandoffPath: null,
      transitionWorkflowId: null,
      transitionRequestedAt: null,
      transitionCompaction: null,
    })
    return { event: { handoff: { metadata: { id: lane.transitionWorkflowId } } }, action: "sent:author:build" }
  }

  async sendAuthorPrompt(lane, sessionId, prompt) {
    if (lane.authorHarness === "opencode" && lane.planning === "required" && ["building", "post_pr_feedback"].includes(lane.phase)) {
      await this.aoe.switchAgent(sessionId, "build")
    }
    if (lane.authorHarness === "codex" && lane.planModel && lane.authorModel && lane.planModel !== lane.authorModel) {
      const model = lane.phase === "planning" ? lane.planModel : lane.authorModel
      await this.aoe.switchModel(sessionId, model)
      return this.sendPrompt(lane, sessionId, prompt, { noRevive: true })
    }
    return this.sendPrompt(lane, sessionId, prompt)
  }

  async sendPrompt(lane, sessionId, prompt, options) {
    const delivery = lane.investigationCapture === "capture" ? markedDispatch(prompt) : { message: prompt, id: null }
    await this.aoe.send(sessionId, delivery.message, options)
    return delivery.id
  }
}

function activeLaneState(lane) {
  return lane.state === "invalid_handoff" ? lane.invalidResumeState ?? "watching" : lane.state
}

function isSupersededApprovedImplementation(lane, event, events, hasDispatched) {
  if (activeLaneState(lane) !== "approved") return false
  if (event?.reviewKind !== "code" || event.destination !== "reviewer") return false
  if (!Number.isInteger(event.iteration) || !Number.isInteger(lane.currentIteration) || event.iteration >= lane.currentIteration) return false
  return events.some(
    (candidate) =>
      candidate.reviewKind === "code" &&
      Number.isInteger(candidate.iteration) &&
      candidate.iteration >= lane.currentIteration &&
      hasDispatched(candidate.key),
  )
}

/** Reads active handoffs only; archived history is never re-dispatched. */
export async function handoffsFor(worktreePath) {
  const entries = await readHandoffs(worktreePath, HANDOFF_DIRECTORIES)
  const parsed = entries.map((entry) => entry.handoff)
  const invalidHandoffs = parsed
    .filter(isWorkflowHandoffCandidate)
    .filter((handoff) => !isWorkflowHandoff(handoff))
    .map((handoff) => ({ handoff, errors: validateWorkflowHandoff(handoff) }))
  return { handoffs: parsed.filter((handoff) => handoff && isWorkflowHandoff(handoff)), invalidHandoffs }
}

/**
 * Scans the listed `.agent-handoff/` directories and returns parsed handoffs
 * that pass the optional filter, with their paths for the callers that need them.
 */
export async function readHandoffs(worktreePath, directories, { filter = () => true } = {}) {
  const root = join(worktreePath, ".agent-handoff")
  const files = []
  for (const directory of directories) {
    try {
      const entries = await readdir(join(root, directory), { withFileTypes: true })
      files.push(
        ...entries
          .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
          .map((entry) => join(root, directory, entry.name)),
      )
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
    }
  }
  const parsed = await Promise.all(files.map(async (path) => ({ path, handoff: await readHandoff(path) })))
  return parsed.filter(({ handoff }) => handoff && filter(handoff))
}

async function planVerdictPathFor(lane) {
  if (lane.planVerdictPath) {
    try {
      await access(lane.planVerdictPath)
      return lane.planVerdictPath
    } catch {}
  }
  const matches = await readHandoffs(lane.worktreePath, ["inbox", "in-progress", "done", "archive"], {
    filter: (handoff) => handoff.metadata.id === lane.planVerdictId,
  })
  if (matches.length) return matches[0].path
  throw new Error(`Cannot find approved plan verdict ${lane.planVerdictId} for ${lane.worktreePath}.`)
}

export function classifyEvent(handoff) {
  const { metadata } = handoff
  if (metadata.type === "plan-review" && ["author", "opencode"].includes(metadata.created_by) && !metadata.outcome) {
    return {
      key: `plan:${metadata.id}`,
      handoff,
      round: metadata.round,
      destination: "reviewer",
      reviewKind: "plan",
    }
  }
  if (metadata.type === "plan-review-verdict" && ["reviewer", "codex"].includes(metadata.created_by) && typeof metadata.outcome === "string") {
    if (metadata.outcome === "blocked") {
      return {
        key: `plan-verdict:${metadata.id}:blocked`,
        handoff,
        round: metadata.round,
        destination: "terminal",
        outcome: "blocked",
      }
    }
    if (metadata.outcome === "approved" || metadata.outcome === "changes_requested") {
      return {
        key: `plan-verdict:${metadata.id}:${metadata.outcome}`,
        handoff,
        round: metadata.round,
        destination: "author",
        outcome: metadata.outcome,
        reviewKind: "plan",
      }
    }
  }
  if (metadata.type === "implementation-response" && (!metadata.created_by || ["author", "opencode"].includes(metadata.created_by)) && typeof metadata.head_commit === "string") {
    return {
      key: `implementation:${metadata.id}:${metadata.head_commit}`,
      handoff,
      round: metadata.round,
      destination: "reviewer",
      reviewKind: "code",
      iteration: iterationFor(metadata),
      reopensLane: metadata.reopen === true,
    }
  }
  if (metadata.type === "code-review" && (!metadata.created_by || ["reviewer", "codex"].includes(metadata.created_by)) && typeof metadata.outcome === "string") {
    if (metadata.outcome === "approved" || metadata.outcome === "blocked") {
      return {
        key: `review:${metadata.id}:${metadata.outcome}`,
        handoff,
        round: metadata.round,
        destination: "terminal",
        outcome: metadata.outcome,
        reviewKind: "code",
        iteration: iterationFor(metadata),
      }
    }
    if (metadata.outcome === "changes_requested") {
      return {
        key: `review:${metadata.id}:changes_requested`,
        handoff,
        round: metadata.round,
        destination: "author",
        outcome: metadata.outcome,
        reviewKind: "code",
        iteration: iterationFor(metadata),
      }
    }
  }
  return null
}

export function compareEvents(left, right) {
  return left.round - right.round || left.key.localeCompare(right.key)
}

/**
 * Returns the limit a queued event would violate -- `"max_rounds"` or
 * `"review_budget"` -- or `null` when it may be dispatched. Shared by the
 * coordinator and recovery so they cannot diverge. `alreadyConsumed` lets
 * recovery re-check an already-dispatched event without re-counting the unit
 * that its own dispatch consumed, so a last-budgeted retry stays a candidate
 * for stale re-delivery rather than being misreported as blocked.
 */
export function laneLimitViolation(lane, event, { alreadyConsumed = false } = {}) {
  if (event.outcome === "blocked") return null
  if (event.reviewKind === "plan" || (lane.planning === "required" && !lane.planVerdictId)) {
    return event.round > lane.maxRounds ? "max_rounds" : null
  }
  if (event.reviewKind !== "code") return null
  if (event.outcome === "changes_requested") {
    if (Number.isInteger(lane.reviewBudget)) {
      const reserve = lane.phase === "post_pr_feedback" || event.reopensLane ? 0 : (lane.prReviewReserve ?? 0)
      return (lane.reviewBudgetConsumed ?? 0) + (alreadyConsumed ? 0 : 1) > lane.reviewBudget - reserve ? "review_budget" : null
    }
    return event.round > lane.maxRounds ? "max_rounds" : null
  }
  if (!Number.isInteger(lane.reviewBudget)) return event.round > lane.maxRounds ? "max_rounds" : null
  return null
}

function promptFor(lane, event) {
  const path = event.handoff.path
  if (event.destination === "reviewer" && event.reviewKind === "plan") {
    return `Review-loop: you are the reviewer. Use the handoff-review skill. Read ${path} and review the requested plan artifact. Write exactly one plan-review-verdict handoff in the lane inbox with created_by: reviewer, workflow_id ${event.handoff.metadata.workflow_id}, round ${event.round}, responds_to ${event.handoff.metadata.id}, and outcome approved, changes_requested, or blocked. For approval, include a positive iteration_count, a numbered Implementation Iterations schedule, and the review budget the implementation may consume: either review_budget <total including PR reserve> or review_budget_per_iteration <allowance>. Allow at least 3 changes_requested retries per iteration plus 3 reserved for PR feedback; the coordinator enforces this minimum. Do not implement the plan or edit implementation files.`
  }
  if (event.destination === "reviewer") {
    return `Review-loop: you are the reviewer. Use the handoff-review skill. Read ${path}, review immutable commit ${event.handoff.metadata.head_commit}, then write one code-review handoff with created_by: reviewer, workflow_id ${event.handoff.metadata.workflow_id}, round ${event.round}, iteration ${event.iteration}, and outcome approved, changes_requested, or blocked. Do not edit implementation files.`
  }
  if (event.destination === "terminal" && event.outcome === "approved") {
    if (lane.phase === "post_pr_feedback") {
      return `Review-loop: the follow-up handoff review is approved. Push the approved branch to its configured remote so the existing pull request is updated. Then use address-pr-feedback to reply in the original GitHub threads for comments addressed by code changes, referencing the approved commit, and verify each reply is visible. Report the remote branch, existing PR URL, and any reply failures when finished. Do not create another handoff for this current push task, archive handoff files, inspect TARS internals, or make implementation changes unless needed to resolve a push blocker. If the user later asks you to address new feedback on this existing pull request, that is an explicit follow-up workflow: use address-pr-feedback and publish an implementation-response with reopen: true.`
    }
    return `Review-loop: the handoff review is approved and complete. Push the approved branch to its configured remote and create a pull request. Report the remote branch and PR URL when finished. Do not create another handoff for this current push/PR task, archive handoff files, inspect TARS internals, or make implementation changes unless needed to resolve a push or PR blocker. If the user later asks you to address feedback on this pull request, that is an explicit follow-up workflow: use address-pr-feedback and publish an implementation-response with reopen: true.`
  }
  if (event.destination === "author" && event.reviewKind === "plan") {
    if (event.outcome === "approved") {
      return ""
    }
    return `Review-loop: read ${path}, revise the plan to address the requested changes, validate the revised plan, then publish one plan-review handoff with workflow_id ${event.handoff.metadata.workflow_id} and round ${event.round + 1}. For an OpenCode TARS planning author, TARS explicitly permits writes to plans/ and .agent-handoff/ in this session: make those revisions now; do not ask the user to approve or exit planning. Do not begin implementation until the plan review is approved.`
  }
  const existingPrFeedback = event.reopensLane || lane.phase === "post_pr_feedback"
  const feedbackInstructions = existingPrFeedback
    ? "Preserve the address-pr-feedback thread checklist. Keep reopen: true in the implementation-response because this lane is addressing feedback on an existing approved pull request."
    : "This is a scheduled pre-PR iteration. Do not include reopen: true or an address-pr-feedback thread checklist in the implementation-response; no pull request exists yet."
  return `Review-loop: read reviewer handoff ${path} and address its requested changes for iteration ${event.iteration}. Validate and commit the result, then write one implementation-response handoff with workflow_id ${event.handoff.metadata.workflow_id}, round ${event.round + 1}, iteration ${event.iteration}. Draft the implementation-response outside .agent-handoff/, omit head_commit, then run tars handoff publish --file <draft-path> from this worktree; TARS inserts Git HEAD and publishes atomically. ${feedbackInstructions} Do not reply to original PR comments addressed by these code changes or push yet; TARS will send the commit through reviewer review and authorize the push after approval. Do not request a manual handoff.`
}

function authorPrompt(lane, event) {
  return promptFor(lane, event)
}

function iterationCountFor(metadata) {
  return Number.isInteger(metadata.iteration_count) && metadata.iteration_count > 0 ? metadata.iteration_count : 1
}

/** Derives the total implementation review budget from an approved plan verdict. */
export function reviewBudgetFor(metadata) {
  const iterations = iterationCountFor(metadata)
  const minimum = 3 * iterations + 3
  if (Number.isInteger(metadata.review_budget) && metadata.review_budget > 0) return Math.max(minimum, metadata.review_budget)
  if (Number.isInteger(metadata.review_budget_per_iteration) && metadata.review_budget_per_iteration > 0) {
    return Math.max(3, metadata.review_budget_per_iteration) * iterations + 3
  }
  return minimum
}

function iterationFor(metadata) {
  return Number.isInteger(metadata.iteration) && metadata.iteration > 0 ? metadata.iteration : 1
}

export function matchesCurrentIteration(lane, event) {
  if (event.reopensLane || lane.phase === "post_pr_feedback") return true
  if (lane.planning !== "required" || event.reviewKind !== "code") return true
  return event.iteration === lane.currentIteration
}

function hasNextIteration(lane, event) {
  if (lane.phase === "post_pr_feedback") return false
  return event.reviewKind === "code" && lane.currentIteration < lane.iterationCount
}

function iterationPrompt(lane, workflowId, planVerdictPath, iteration, round) {
  return `Continue the approved TARS plan. Read ${planVerdictPath} and implement iteration ${iteration} of ${lane.iterationCount} only. Keep the branch buildable and verified. When this iteration is committed and verified, publish an implementation-response with created_by: author, workflow_id ${workflowId}, round ${round}, iteration ${iteration}. Draft it outside .agent-handoff/ and omit head_commit, then run tars handoff publish --file <draft-path> from this worktree; TARS inserts Git HEAD, validates, and publishes atomically. Do not start a later iteration, push, or create a pull request yet.`
}
