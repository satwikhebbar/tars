import { access, readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { isWorkflowHandoff, isWorkflowHandoffCandidate, readHandoff, validateWorkflowHandoff } from "./handoff.mjs"
import { markedDispatch } from "./investigation-dispatch.mjs"
import { PR_FEEDBACK_INTERVAL_MS, readPrFeedback, snapshotPrFeedback } from "./pr-feedback.mjs"
import { validateHandoffCommit } from "./handoff-publish.mjs"
import { readOpenCodeCompactions } from "./opencode-compaction.mjs"
import { readCodexCompactions } from "./codex-compaction.mjs"
import { humanPlanReviewIsCurrent, requestHumanPlanReview } from "./human-plan-review.mjs"
import { capturePlanEvidence, samePlanEvidence } from "./plan-evidence.mjs"
import { sendHumanReviewNotification } from "./human-review-notification.mjs"
import { processInterventionEvents } from "./human-intervention.mjs"
import { writeInterventionSnapshot } from "./human-intervention-events.mjs"

const HANDOFF_DIRECTORIES = ["inbox", "done"]
export const ACTIVE_STATES = new Set(["idle", "waiting"])
const COMPACTION_TIMEOUT_MS = 5 * 60_000
const CLAIM_RENEW_MS = 15_000
const HUMAN_REVIEW_RECOVERY_MS = 15 * 60_000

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
  constructor({ aoe, state, pollPrFeedback = false, codeRabbitQueue, codeRabbitPollInterval = PR_FEEDBACK_INTERVAL_MS, validateCommit = validateHandoffCommit, compactionEvidence = { readOpenCodeCompactions, readCodexCompactions }, readFeedback = readPrFeedback, snapshotFeedback = snapshotPrFeedback, notifyHumanReview = sendHumanReviewNotification, notifyIntervention, eventDrivenInterventions = false }) {
    this.aoe = aoe
    this.state = state
    this.notifyHumanReview = notifyHumanReview
    this.notifyIntervention = notifyIntervention
    this.eventDrivenInterventions = eventDrivenInterventions
    this.interventionMtimes = new Map()
    this.validateCommit = validateCommit
    this.compactionEvidence = compactionEvidence
    this.pollPrFeedback = pollPrFeedback
    this.readFeedback = readFeedback
    this.snapshotFeedback = snapshotFeedback
    this.nextPrFeedbackPoll = new Map()
    this.codeRabbitQueue = codeRabbitQueue
    this.codeRabbitPollInterval = codeRabbitPollInterval
    this.nextCodeRabbitPoll = 0
    this.nextHumanReviewRecovery = new Map()
  }

  async processAll() {
    const results = []
    for (const lane of this.state.lanes()) {
      const directory = join(lane.worktreePath, ".agent-handoff", "human-intervention")
      const mtime = this.eventDrivenInterventions ? null : await stat(directory).then(value => value.mtimeMs).catch(error => { if (error.code === "ENOENT") return null; throw error })
      const changed = mtime !== null && this.interventionMtimes.get(lane.worktreePath) !== mtime
      if (lane.state === "awaiting_human_review" || (this.eventDrivenInterventions && lane.state === "human_review_intervention")) {
        const next = this.nextHumanReviewRecovery.get(lane.worktreePath)
        if (next === undefined) {
          this.nextHumanReviewRecovery.set(lane.worktreePath, Date.now() + HUMAN_REVIEW_RECOVERY_MS)
          if (!changed) continue
        }
        if (!changed && Date.now() < next) continue
        this.nextHumanReviewRecovery.set(lane.worktreePath, Date.now() + HUMAN_REVIEW_RECOVERY_MS)
      } else this.nextHumanReviewRecovery.delete(lane.worktreePath)
      results.push(...(await this.processLane(lane, { onClaim: () => { if (changed) this.interventionMtimes.set(lane.worktreePath, mtime) } })))
    }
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

  async processLane(lane, { onClaim = () => {} } = {}) {
    const token = this.state.claimLane(lane.worktreePath)
    if (!token) return []
    onClaim()
    const renewal = startClaimRenewal(() => this.state.renewLaneClaim(lane.worktreePath, token))
    try {
      const current = this.state.lane(lane.worktreePath)
      if (!current) return []
      const events = await processInterventionEvents({ state: this.state, lane: current, notify: this.notifyIntervention })
      try {
        const dispatch = await this.dispatchLane(this.state.lane(lane.worktreePath))
        return [...events, ...dispatch]
      } finally {
        const requests = this.state.interventionRequests(lane.worktreePath)
        const review = this.state.humanPlanReview(lane.worktreePath)
        const eventResults = this.state.interventionEventResults(lane.worktreePath)
        if (requests.length || review || eventResults.length) await writeInterventionSnapshot(lane.worktreePath, {
          requests: requests.filter(item => item.status === "open").map(item => ({ id: item.id, kind: item.kind, notification: item.notification })),
          plan: review?.status === "pending" && review.evidence?.commit && review.verdictId ? { commit: review.evidence.commit, verdictId: review.verdictId } : null,
          events: eventResults,
        })
      }
    } finally {
      renewal.stop()
      this.state.releaseLane(lane.worktreePath, token)
    }
  }

  /** The unclaimed dispatch body; callers must hold the lane's dispatch claim. */
  async dispatchLane(lane) {
    if (["blocked", "human_review_intervention"].includes(lane.state)) return []
    if (lane.state === "awaiting_human_review") {
      const review = this.state.humanPlanReview(lane.worktreePath)
      if (review?.status === "pending") return []
      lane = { ...lane, state: "planning" }
      this.state.saveLane(lane)
    }
    if (lane.phase === "feedback_compacting") return this.advanceFeedbackCompaction(lane)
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
    const runtimes = new Map(sessions.map((session) => [session.session, session]))
    const transition = await this.advancePlanTransition(lane, runtimes)
    if (transition) return [transition]
    // A saved transition owns the lane even if the command delivery outcome is
    // unknown. Do not redispatch its verdict after a crash or failed send.
    if (lane.phase === "compacting") return []
    const results = []
    let liveTestReview = this.state.liveTestReview(lane.worktreePath)
    if (!liveTestReview) {
      // An upgraded watcher can receive a verdict for a response sent before
      // live-test evidence was saved at dispatch time.
      const reviewed = events.findLast(event => event.reviewKind === "code" && event.destination === "reviewer" &&
        matchesCurrentIteration(lane, event) && this.state.hasDispatched(lane.worktreePath, event.key))
      if (reviewed) liveTestReview = liveTestReviewFor(reviewed, [])
    }
    for (const event of events) {
      if (this.state.hasDispatched(lane.worktreePath, event.key)) continue
      if (lane.state === "approved" && !event.reopensLane) continue
      if (!matchesCurrentIteration(lane, event)) continue
      const liveTests = checkLiveTestVerdict(liveTestReview, event)
      if (liveTests?.review) {
        liveTestReview = liveTests.review
        this.state.saveLiveTestReview(lane.worktreePath, liveTestReview)
      }
      if (liveTests?.reason) {
        const sessionId = lane.reviewerSessionId
        if (!ACTIVE_STATES.has(String(runtimes.get(sessionId)?.state).toLowerCase())) break
        const target = liveTestReview?.target
        const prompt = `Review-loop: verdict ${JSON.stringify(event.handoff.metadata.id)} was rejected. ${liveTests.reason} Publish a corrected code-review with a fresh id for the current implementation response${target ? ` ${JSON.stringify(target.id)} (round ${target.round}, iteration ${target.iteration})` : ""}. Use changes_requested for missing live evidence and name the scenarios and behaviors the author should verify.`
        const dispatchId = await this.sendPrompt(lane, sessionId, prompt)
        this.state.markDispatched(lane.worktreePath, event.key, { dispatchId, boundaryKind: "rejected", destinationRole: "reviewer" })
        results.push({ event, action: "live-test-verdict-rejected", reason: liveTests.reason })
        break
      }
      const humanSettings = this.state.humanReviewSettings(lane.worktreePath)
      if (humanSettings && event.reviewKind === "plan") {
        const declared = event.handoff.metadata.human_review_criteria
        if (declared !== undefined && (!Array.isArray(declared) || declared.some(name => typeof name !== "string" || !Object.hasOwn(humanSettings.criteria, name)))) {
          this.state.saveLane({ ...lane, state: "invalid_handoff", invalidResumeState: lane.state, invalidResumePhase: lane.phase })
          return [{ event, action: "invalid-handoff: unknown human review criteria" }]
        }
        const matched = [...new Set([...(humanSettings.matched ?? []), ...(declared ?? [])])]
        if (matched.length !== (humanSettings.matched ?? []).length) {
          humanSettings.matched = matched
          this.state.saveHumanReviewSettings(lane.worktreePath, humanSettings)
        }
      }
      const limitViolation = laneLimitViolation(lane, event, { roundBase: humanSettings?.roundBase ?? 0 })
      if (limitViolation) {
        this.state.saveLane({ ...lane, state: "blocked" })
        results.push({ event, action: "blocked", reason: limitViolation })
        break
      }
      if (event.destination === "terminal") {
        if (event.outcome === "approved") {
          const sessionId = lane.authorSessionId
          if (!ACTIVE_STATES.has(String(runtimes.get(sessionId)?.state).toLowerCase())) continue
          if (hasNextIteration(lane, event)) {
            const nextIteration = lane.currentIteration + 1
            const dispatchId = await this.sendAuthorPrompt(
              lane,
              sessionId,
              iterationPrompt(lane, event.handoff.metadata.workflow_id, await planVerdictPathFor(lane), nextIteration, event.round + 1) + authorLiveTestPrompt(liveTests?.review?.required),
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
        this.state.saveLane({ ...lane, state: event.outcome, ...(event.outcome === "approved" && lane.transitionCompaction?.kind === "pr-conflict" ? { transitionCompaction: null } : {}) })
        results.push({ event, action: event.outcome })
        break
      }
      const sessionId = event.destination === "reviewer" ? lane.reviewerSessionId : lane.authorSessionId
      if (!ACTIVE_STATES.has(String(runtimes.get(sessionId)?.state).toLowerCase())) continue
      if (humanSettings && event.destination === "reviewer" && event.reviewKind === "plan") {
        try {
          if (!Array.isArray(event.handoff.metadata.target) || event.handoff.metadata.target.length !== 1) throw new Error("plan request must name one target")
          const evidence = await capturePlanEvidence({ worktreePath: lane.worktreePath, planPath: event.handoff.metadata.target[0], verdictPath: event.handoff.path })
          if (evidence.commit !== event.handoff.metadata.head_commit) throw new Error("plan request commit is stale")
          const previous = this.state.humanPlanReview(lane.worktreePath)
          if (previous?.status === "changes_requested" && !(await readFile(event.handoff.path, "utf8")).includes(previous.feedback.text)) throw new Error("plan handoff must include the recorded human feedback")
          humanSettings.requests ??= {}
          humanSettings.requests[event.handoff.metadata.id] = evidence
          this.state.saveHumanReviewSettings(lane.worktreePath, humanSettings)
        } catch (error) {
          results.push({ event, action: "invalid-plan-evidence", reason: error.message })
          break
        }
      }
      if (event.destination === "author" && event.reviewKind === "plan" && event.outcome === "approved") {
        const priorHumanReview = this.state.humanPlanReview(lane.worktreePath)
        if (humanSettings?.matched?.length && (!priorHumanReview || priorHumanReview.status === "changes_requested")) {
          const request = handoffs.find(h => h.metadata.id === event.handoff.metadata.responds_to && h.metadata.type === "plan-review")
          if (!request) {
            results.push({ event, action: "awaiting-valid-plan-request" })
            break
          }
          try {
            const reviewed = humanSettings.requests?.[request.metadata.id]
            const current = await capturePlanEvidence({ worktreePath: lane.worktreePath, planPath: request.metadata.target[0], verdictPath: request.path })
            if (!samePlanEvidence(reviewed, current)) throw new Error("plan request changed after reviewer dispatch")
          } catch (error) {
            results.push({ event, action: "invalid-human-review-evidence", reason: error.message })
            break
          }
          if (!humanSettings.scheduleSourceVerdictId) {
            humanSettings.scheduleSourceVerdictId = event.handoff.metadata.id
            humanSettings.roundBase = event.round
            this.state.saveHumanReviewSettings(lane.worktreePath, humanSettings)
            const prompt = `Review-loop: the plan requires human review. Read reviewer verdict ${event.handoff.path}; update the plan to include its complete implementation iteration schedule and budget, commit and push the plan branch. Publish a new plan-review handoff using tars handoff publish, round ${event.round + 1}, workflow_id ${event.handoff.metadata.workflow_id}, with schedule_for: ${event.handoff.metadata.id}. Include the matched human_review_criteria list.${priorHumanReview?.feedback ? ` Include this exact human feedback and explain how the plan addresses it: ${priorHumanReview.feedback.text}` : ""} The reviewer must review the complete updated plan before the human is asked. Do not implement yet.`
            const dispatchId = await this.sendAuthorPrompt(lane, sessionId, prompt)
            this.state.dispatch(lane.worktreePath, event.key, { ...lane, state: "planning" }, { dispatchId, destinationRole: "author" })
            results.push({ event, action: "sent:author:include-schedule" })
            break
          }
          if (request.metadata.schedule_for !== humanSettings.scheduleSourceVerdictId) {
            results.push({ event, action: "awaiting-reviewed-schedule" })
            break
          }
          try {
            await requestHumanPlanReview({ state: this.state, worktreePath: lane.worktreePath, requestPath: request.path, verdictPath: event.handoff.path, criteria: humanSettings.matched })
          } catch (error) {
            results.push({ event, action: "invalid-human-review-evidence", reason: error.message })
            break
          }
        }
        // A review record is sticky: never release a different or changed plan
        // merely because an earlier version received approval.
        let humanReview = this.state.humanPlanReview(lane.worktreePath)
        if (humanSettings && humanReview?.status === "pending" && !humanReview.notification) {
          const sending = { ...humanReview, notification: { status: "sending", startedAt: new Date().toISOString() } }
          if (!this.state.replaceHumanPlanReview(lane.worktreePath, humanReview, sending)) break
          try {
            const result = await this.notifyHumanReview({ worktreePath: lane.worktreePath, issueUrl: this.state.laneIssue(lane.worktreePath), review: sending })
            const sent = { ...sending, notification: { status: "sent", planUrl: result.planUrl, sentAt: new Date().toISOString() } }
            if (!this.state.replaceHumanPlanReview(lane.worktreePath, sending, sent)) throw new Error("review changed during notification")
            humanReview = sent
          } catch (error) {
            this.state.replaceHumanPlanReview(lane.worktreePath, sending, { ...sending, notification: { status: "uncertain", reason: error.message } })
            results.push({ event, action: "human-review-notification-uncertain", reason: error.message })
            break
          }
        }
        if (humanSettings && humanReview?.status === "pending" && humanReview.notification?.status === "sent") {
          const key = `human-review-prompt:${humanReview.verdictId}`
          if (!this.state.hasDispatched(lane.worktreePath, key)) {
            const prompt = `Review-loop: human approval is required for the reviewed plan at ${humanReview.notification.planUrl}. Wait for the user's explicit approval or feedback here. For approval, capture a short verbatim excerpt containing the approval (at most 280 characters) and the message timestamp if available, then run tars lane resolve-human --outcome approved --worktree ${JSON.stringify(lane.worktreePath)} --plan-commit ${humanReview.evidence.commit} --verdict-id ${humanReview.verdictId} --excerpt <verbatim-excerpt> [--timestamp <ISO-time>]. Do not infer approval. For feedback, run tars lane resolve-human --outcome feedback with the same worktree, plan commit and verdict id and --feedback containing the human's feedback, then check tars lane human-status --worktree ${JSON.stringify(lane.worktreePath)} for the queued event to be applied before revising and committing the plan. Include that exact feedback and an explanation of the revision in every new plan-review handoff for this feedback round; publish with tars handoff publish and increment the round. Wait for reviewer approval before another human review. Do not implement yet.`
            const dispatchId = await this.sendAuthorPrompt(lane, sessionId, prompt)
            this.state.markDispatched(lane.worktreePath, key, { dispatchId, destinationRole: "author" })
          }
        }
        if (humanReview && !await humanPlanReviewIsCurrent({ state: this.state, worktreePath: lane.worktreePath, verdictId: event.handoff.metadata.id })) {
          if (humanReview.status === "pending" && humanReview.notification?.status === "sent" && this.state.hasDispatched(lane.worktreePath, `human-review-prompt:${humanReview.verdictId}`)) {
            this.state.saveLane({ ...lane, state: "awaiting_human_review" })
          }
          results.push({ event, action: "awaiting-human-plan-review" })
          break
        }
        const harness = lane.authorHarness
        if (harness !== "opencode" && harness !== "codex") {
          const building = { ...lane, state: "implementing", phase: "building", planVerdictPath: event.handoff.path, planVerdictId: event.handoff.metadata.id, iterationCount: iterationCountFor(event.handoff.metadata), currentIteration: 1, prReviewReserve: 3, reviewBudget: reviewBudgetFor(event.handoff.metadata) }
          const dispatchId = await this.sendAuthorPrompt(building, sessionId, iterationPrompt(building, event.handoff.metadata.workflow_id, event.handoff.path, 1, event.round + 1))
          this.state.dispatch(lane.worktreePath, event.key, building, { dispatchId, destinationRole: "author" })
          results.push({ event, action: "sent:author:build" })
          break
        }
        const transition = {
          ...lane,
          state: "compacting",
          phase: "compacting",
          transitionHandoffPath: event.handoff.path,
          transitionWorkflowId: event.handoff.metadata.workflow_id,
          transitionRequestedAt: new Date().toISOString(),
          planVerdictPath: event.handoff.path,
          planVerdictId: event.handoff.metadata.id,
          iterationCount: iterationCountFor(event.handoff.metadata),
          currentIteration: 1,
          prReviewReserve: 3, reviewBudget: reviewBudgetFor(event.handoff.metadata),
        }
        try {
          const nativeSessionId = harness === "codex" ? await this.aoe.codexThreadId(sessionId) : lane.authorEvidence?.nativeSessionId
          if (harness === "opencode" && (!nativeSessionId || lane.authorEvidence?.aoeSessionId !== sessionId)) {
            throw new Error("OpenCode native session binding is missing or does not match the author session")
          }
          const baseline = (await this.readPlanCompactions(harness, nativeSessionId, lane.worktreePath)).map((item) => item.id)
          transition.transitionCompaction = { status: "requested", harness, nativeSessionId, baseline, startedAt: Date.now(), aoeSessionId: sessionId, runtimePid: runtimes.get(sessionId)?.pid ?? null }
        } catch (error) {
          const reason = `cannot prepare author compaction: ${error.message}`
          this.state.saveLane({ ...transition, transitionCompaction: { status: "failed", reason } })
          results.push({ event, action: "compaction failed", reason })
          break
        }
        this.state.dispatch(lane.worktreePath, event.key, transition, { boundaryKind: "command", destinationRole: "author" })
        try {
          if (harness === "codex") await this.aoe.send(sessionId, "/compact", { noRevive: true })
          else await this.aoe.compactOpenCode(sessionId)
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
      const codeRequest = event.destination === "reviewer" && event.reviewKind === "code"
      const required = liveTestReview?.required ?? []
      const liveTestPrompt = codeRequest ? `\n\nRequired live scenarios carried forward: ${JSON.stringify(required)}. Apply the target repo's guide to the cumulative change and list newly required scenario IDs in live_tests_required. For approval, verify the author reported Passed on this commit for every required scenario, including any you add.` : ""
      const authorVerification = event.reviewKind === "code" ? authorLiveTestPrompt(liveTests?.review?.required) : ""
      const dispatchId = event.destination === "author"
        ? await this.sendAuthorPrompt(lane, sessionId, `${authorPrompt(lane, event)}${authorVerification}${humanSettings && event.reviewKind === "plan" && humanSettings.scheduleSourceVerdictId ? ` Preserve schedule_for: ${humanSettings.scheduleSourceVerdictId} in the next plan-review handoff and ensure the complete schedule and budget remain in the plan.` : ""}${humanSettings && event.reviewKind === "plan" && this.state.humanPlanReview(lane.worktreePath)?.feedback ? ` Include the recorded human feedback verbatim in the handoff: ${this.state.humanPlanReview(lane.worktreePath).feedback.text}` : ""}`)
        : await this.sendPrompt(lane, sessionId, `${authorPrompt(lane, event)}${liveTestPrompt}${humanSettings && event.reviewKind === "plan" ? `\n\nAssess these human-review criteria: ${JSON.stringify(humanSettings.criteria)}. Check the plan's Human Review Impact section and include every matched criterion in a YAML block list named human_review_criteria in your verdict, including any the author missed; omit the field if none match. If schedule_for is present in the request, approve only when the complete iteration schedule and budget in your verdict match those in the plan; otherwise request changes to the plan.` : ""}`)
      this.state.dispatch(lane.worktreePath, event.key, {
        ...lane,
        state: event.destination === "reviewer" ? "reviewing" : event.reviewKind === "plan" ? "planning" : "implementing",
        phase: event.reopensLane ? "post_pr_feedback" : lane.phase,
        ...(consumesBudget ? { reviewBudgetConsumed: (lane.reviewBudgetConsumed ?? 0) + 1 } : {}),
      }, { dispatchId, destinationRole: event.destination }, {
        liveTestReview: codeRequest ? liveTestReviewFor(event, required) : undefined,
      })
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
      const feedback = await this.readFeedback(worktreePath)
      if (!feedback) return []
      const unresolvedReviews = feedback.reviews.length
      feedback.reviews = feedback.reviews.filter(({ key }) => !this.state.hasDispatched(worktreePath, key))
      const lifecycleKey = feedback.state === "MERGED" ? `pr-merged:${feedback.url}`
        : feedback.mergeable === "CONFLICTING" && feedback.headRefOid && feedback.baseRefOid && !unresolvedReviews
          ? `pr-conflict:${feedback.url}:${feedback.headRefOid}:${feedback.baseRefOid}` : null
      if ((!lifecycleKey && !feedback.reviews.length) || !await authorReady()) return []

      // A manual author turn may have published a reopen while GitHub was queried.
      const { handoffs, invalidHandoffs } = await handoffsFor(worktreePath)
      if (invalidHandoffs.length || handoffs.map(classifyEvent).some((event) => event?.reopensLane && !this.state.hasDispatched(worktreePath, event.key))) return []

      if (lifecycleKey) {
        if (this.state.hasDispatched(worktreePath, lifecycleKey)) return []
        const merged = feedback.state === "MERGED"
        // Persist before delivery: a crash or failed send must not cause a duplicate author turn.
        this.state.saveLane({ ...lane, state: "blocked", transitionCompaction: { kind: "pr-lifecycle", key: lifecycleKey, status: "dispatching" } })
        try {
          const prompt = merged
            ? `Review-loop: PR ${feedback.url} has been merged. Use the close-issue skill to close the issue.`
            : `Review-loop: PR ${feedback.url} has merge conflicts. Resolve them, validate and commit the resolution, then publish an implementation-response with reopen: true using handoff-review and tars handoff publish. Wait for the TARS reviewer to approve the commit before pushing it to the existing PR.` + authorLiveTestPrompt(this.state.liveTestReview(worktreePath)?.required)
          const dispatchId = await this.sendAuthorPrompt({ ...lane, phase: "post_pr_feedback" }, authorSessionId, prompt)
          this.state.markDispatched(worktreePath, lifecycleKey, { dispatchId, destinationRole: "author" })
          this.state.saveLane({ ...lane, state: "approved", ...(merged ? {} : { phase: "post_pr_feedback" }), transitionCompaction: merged ? null : { kind: "pr-conflict" } })
          return [{ action: merged ? "sent:author:close-issue" : "sent:author:resolve-conflicts", id: feedback.url }]
        } catch (error) {
          return [{ action: "lifecycle delivery uncertain", id: `${worktreePath}: ${error.message}` }]
        }
      }

      const path = await this.snapshotFeedback(feedback)
      this.state.saveLane({ ...lane, state: "compacting", phase: "feedback_compacting", transitionCompaction: {
        kind: "pr-feedback", status: "ready", role: "author", path, url: feedback.url, keys: feedback.reviews.map(({ key }) => key),
      } })
      return [{ action: "queued:pr-feedback-compaction", id: feedback.url }]
    } catch (error) {
      return [{ action: "pr-feedback poll failed", id: `${worktreePath}: ${error.stderr?.trim() || error.message}` }]
    }
  }

  async advanceFeedbackCompaction(lane) {
    const operation = lane.transitionCompaction
    if (operation?.kind !== "pr-feedback" || operation.status === "failed") return []
    const fail = (reason) => {
      this.state.saveLane({ ...lane, transitionCompaction: { ...operation, status: "failed", reason } })
      return [{ action: "compaction failed", reason }]
    }
    const role = operation.role
    if (!["author", "reviewer"].includes(role)) return fail("invalid feedback compaction role")
    const sessionId = lane[`${role}SessionId`]
    const harness = lane[`${role}Harness`]
    if (operation.status === "dispatching") {
      const reason = "feedback delivery outcome is uncertain; inspect the author session"
      this.state.saveLane({ ...lane, transitionCompaction: { ...operation, status: "failed", reason, deliveryUncertain: true } })
      return [{ action: "feedback delivery uncertain", reason }]
    }
    if (operation.status === "requested" && Date.now() - operation.startedAt > COMPACTION_TIMEOUT_MS) return fail(`${role} compaction confirmation timed out`)
    const sessions = await this.aoe.runningSessions()
    const runtime = sessions.find((session) => session.session === sessionId)
    if (!ACTIVE_STATES.has(String(runtime?.state).toLowerCase())) return []
    if (operation.runtimePid && runtime.pid && operation.runtimePid !== runtime.pid) return fail(`${role} session restarted during compaction`)
    if (operation.status === "ready") {
      try {
        if (!["codex", "opencode"].includes(harness)) {
          this.state.saveLane({ ...lane, transitionCompaction: { ...operation, status: "skipped", harness, aoeSessionId: sessionId, runtimePid: runtime.pid ?? null } })
          return [{ action: `skipped:${role}:compact`, reason: `Compaction is not supported for ${harness}` }]
        }
        let nativeSessionId
        let baseline
        if (harness === "opencode") {
          const evidence = lane[`${role}Evidence`]
          if (!evidence?.nativeSessionId || evidence.aoeSessionId !== sessionId) return fail(`OpenCode ${role} native session binding is missing or stale`)
          nativeSessionId = evidence.nativeSessionId
          baseline = await this.compactionEvidence.readOpenCodeCompactions({ sessionId: nativeSessionId })
        } else if (harness === "codex") {
          nativeSessionId = await this.aoe.codexThreadId(sessionId)
          baseline = await this.compactionEvidence.readCodexCompactions({ threadId: nativeSessionId, worktreePath: lane.worktreePath })
        }
        const requested = { ...operation, status: "requested", harness, nativeSessionId, aoeSessionId: sessionId, runtimePid: runtime.pid ?? null, baseline: baseline.map((item) => item.id), startedAt: Date.now() }
        this.state.saveLane({ ...lane, transitionCompaction: requested })
        try {
          if (harness === "opencode") await this.aoe.compactOpenCode(sessionId)
          else await this.aoe.send(sessionId, "/compact", { noRevive: true })
        } catch (error) {
          this.state.saveLane({ ...lane, transitionCompaction: { ...requested, status: "failed", reason: `compaction delivery uncertain: ${error.message}` } })
          return [{ action: "compaction failed", reason: error.message }]
        }
        return [{ action: `sent:${role}:compact` }]
      } catch (error) { return fail(`cannot prepare ${role} compaction: ${error.message}`) }
    }
    if (!["requested", "skipped"].includes(operation.status) || operation.aoeSessionId !== sessionId || operation.harness !== harness) return fail(`${role} session changed during compaction`)
    try {
      const records = operation.status === "skipped" ? [] : harness === "opencode"
        ? await this.compactionEvidence.readOpenCodeCompactions({ sessionId: operation.nativeSessionId })
        : await this.compactionEvidence.readCodexCompactions({ threadId: operation.nativeSessionId, worktreePath: lane.worktreePath })
      const observed = operation.status === "skipped" ? [{ status: "completed" }] : records.filter((item) => !operation.baseline.includes(item.id))
      if (observed.length > 1 || observed.some((item) => ["failed", "ambiguous"].includes(item.status))) return fail(`${role} compaction failed or its result is ambiguous`)
      if (observed.length !== 1 || observed[0].status !== "completed") return []
      if (harness === "codex" && await this.aoe.codexThreadId(sessionId) !== operation.nativeSessionId) return fail(`${role} Codex thread changed during compaction`)
      if (role === "author") {
        this.state.saveLane({ ...lane, transitionCompaction: { ...operation, role: "reviewer", status: "ready", runtimePid: null, completedAuthor: { sessionId, runtimePid: runtime.pid ?? null } } })
        return [{ action: "completed:author:compact" }]
      }
      if (!sessions.some((session) => session.session === lane.authorSessionId && ACTIVE_STATES.has(String(session.state).toLowerCase()))) return []
      const authorRuntime = sessions.find((session) => session.session === lane.authorSessionId)
      if (operation.completedAuthor?.sessionId !== lane.authorSessionId || (operation.completedAuthor?.runtimePid && authorRuntime?.pid && operation.completedAuthor.runtimePid !== authorRuntime.pid)) return fail("author session changed after compaction")
      this.state.saveLane({ ...lane, transitionCompaction: { ...operation, status: "dispatching" } })
      try {
        const prompt = feedbackPrompt(operation.path) + authorLiveTestPrompt(this.state.liveTestReview(lane.worktreePath)?.required)
        const dispatchId = await this.sendAuthorPrompt({ ...lane, phase: "post_pr_feedback" }, lane.authorSessionId, prompt)
        this.state.markDispatchedBatch(lane.worktreePath, operation.keys, { dispatchId, destinationRole: "author" })
        this.state.saveLane({ ...lane, state: "approved", phase: "post_pr_feedback", transitionCompaction: null })
      }
      catch (error) {
        this.state.saveLane({ ...lane, transitionCompaction: { ...operation, status: "failed", reason: `feedback delivery outcome uncertain: ${error.message}`, deliveryUncertain: true } })
        return [{ action: "feedback delivery uncertain", reason: error.message }]
      }
      return [{ action: "sent:author:pr-feedback", id: operation.url }]
    } catch (error) { return fail(`cannot confirm ${role} compaction: ${error.message}`) }
  }

  async readPlanCompactions(harness, nativeSessionId, worktreePath) {
    return harness === "codex"
      ? this.compactionEvidence.readCodexCompactions({ threadId: nativeSessionId, worktreePath })
      : this.compactionEvidence.readOpenCodeCompactions({ sessionId: nativeSessionId })
  }

  async advancePlanTransition(lane, runtimes) {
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
    const fail = (reason, deliveryUncertain = false) => {
      this.state.saveLane({ ...lane, transitionCompaction: { ...operation, status: "failed", reason, deliveryUncertain } })
      return { event: verdict, action: deliveryUncertain ? "implementation delivery uncertain" : "compaction failed", reason }
    }
    if (this.state.humanPlanReview(lane.worktreePath) && !await humanPlanReviewIsCurrent({ state: this.state, worktreePath: lane.worktreePath, verdictId: planVerdict.metadata.id })) {
      return fail("human plan approval is missing or no longer matches the plan and verdict")
    }
    if (operation.status === "dispatching") return fail("implementation delivery outcome is uncertain; inspect the author session", true)
    const harness = operation.harness ?? "opencode"
    if (harness !== lane.authorHarness || operation.aoeSessionId !== lane.authorSessionId) return fail("author session changed during compaction")
    if (Date.now() - operation.startedAt > COMPACTION_TIMEOUT_MS) return fail("compaction confirmation timed out")
    const runtime = runtimes.get(lane.authorSessionId)
    if (!ACTIVE_STATES.has(String(runtime?.state).toLowerCase())) return null
    if (operation.runtimePid && runtime.pid && operation.runtimePid !== runtime.pid) return fail("author session restarted during compaction")
    if (operation.status !== "requested" || !operation.nativeSessionId || !Array.isArray(operation.baseline)) return null
    let observed
    try { observed = (await this.readPlanCompactions(harness, operation.nativeSessionId, lane.worktreePath)).filter((item) => !operation.baseline.includes(item.id)) }
    catch (error) { return fail(`cannot inspect author native history: ${error.message}`) }
    if (observed.length > 1 || observed.some((item) => ["failed", "ambiguous"].includes(item.status))) return fail("compaction failed or its native result is ambiguous")
    if (observed.length !== 1 || observed[0].status !== "completed") return null
    // Older watchers journaled the kickoff separately from the verdict.
    const legacyKickoffKey = `plan-build:${lane.transitionWorkflowId}:${lane.transitionHandoffPath}`
    if (this.state.hasDispatched(lane.worktreePath, legacyKickoffKey)) return null
    try {
      if (harness === "codex") {
        await this.aoe.ensureCodexDefaultMode(lane.authorSessionId, operation.nativeSessionId)
        if (usesSeparateCodexModels(lane)) await this.aoe.switchModel(lane.authorSessionId, lane.authorModel)
      } else {
        await this.aoe.switchAgent(lane.authorSessionId, "build")
      }
    } catch (error) { return fail(`cannot prepare author for implementation: ${error.message}`) }
    const building = {
      ...lane,
      state: "implementing",
      phase: "building",
      transitionHandoffPath: null,
      transitionWorkflowId: null,
      transitionRequestedAt: null,
      transitionCompaction: null,
    }
    this.state.saveLane({ ...lane, transitionCompaction: { ...operation, status: "dispatching" } })
    try {
      const dispatchId = await this.sendPrompt(
        building,
        lane.authorSessionId,
        iterationPrompt(lane, lane.transitionWorkflowId, planVerdictPath, lane.currentIteration, planVerdict.metadata.round + 1),
        harness === "codex" ? { noRevive: true } : undefined,
      )
      this.state.dispatch(lane.worktreePath, verdict.key, building, { dispatchId, destinationRole: "author" }, { replaceCommand: true })
    } catch (error) { return fail(`implementation delivery outcome is uncertain: ${error.message}`, true) }
    return { event: verdict, action: "sent:author:build" }
  }

  async sendAuthorPrompt(lane, sessionId, prompt) {
    if (lane.authorHarness === "opencode" && lane.planning === "required" && ["building", "post_pr_feedback"].includes(lane.phase)) {
      await this.aoe.switchAgent(sessionId, "build")
    }
    return this.sendPrompt(lane, sessionId, prompt, usesSeparateCodexModels(lane) ? { noRevive: true } : undefined)
  }

  async sendPrompt(lane, sessionId, prompt, options) {
    const settings = this.state.humanReviewSettings(lane.worktreePath)
    if (["building", "post_pr_feedback"].includes(lane.phase)) prompt += `\n\nIf you need developer input to proceed, run tars lane request-human --kind input --worktree ${JSON.stringify(lane.worktreePath)} --reason <specific-question-and-context>, then wait. After the developer responds, run tars lane resolve-human --outcome intervened --worktree ${JSON.stringify(lane.worktreePath)} --summary <direction>. Use tars lane human-status --worktree ${JSON.stringify(lane.worktreePath)} to confirm the queued event was applied before continuing.`
    if (settings && ["building", "post_pr_feedback"].includes(lane.phase)) {
      prompt += `\n\nImplementation-time human-review criteria: ${JSON.stringify(settings.criteria)}. If you discover an intended change matches a criterion that was not covered by the approved plan, stop before making or approving that change. Run tars lane request-human --kind implementation-review --worktree ${JSON.stringify(lane.worktreePath)} --criterion <name> --reason <explanation>, then wait for the developer. After their intervention, run tars lane resolve-human --outcome intervened --worktree ${JSON.stringify(lane.worktreePath)} with a brief --summary and confirm the event was applied using tars lane human-status --worktree ${JSON.stringify(lane.worktreePath)}. Do not switch back to planning automatically.`
    }
    const delivery = lane.investigationCapture === "capture" ? markedDispatch(prompt) : { message: prompt, id: null }
    await this.aoe.send(sessionId, delivery.message, options)
    return delivery.id
  }
}

function liveTestReviewFor(request, required) {
  const { id, workflow_id, head_commit, live_test_results } = request.handoff.metadata
  return { required, target: {
    id,
    workflowId: workflow_id,
    round: request.round,
    iteration: request.iteration,
    commit: head_commit,
    results: live_test_results,
  } }
}

function checkLiveTestVerdict(review, event) {
  if (event.reviewKind !== "code" || !event.outcome) return null
  const { live_tests_required, live_tests_retired, responds_to, workflow_id } = event.handoff.metadata
  const target = review?.target
  if (live_tests_required === undefined && live_tests_retired === undefined && !review?.required.length && target?.results === undefined) return null
  if (!target || responds_to !== target.id || workflow_id !== target.workflowId || event.round !== target.round || event.iteration !== target.iteration) {
    return { reason: "The verdict must name the current reviewed implementation response in responds_to and match its workflow, round, and iteration." }
  }
  const retired = new Set(live_tests_retired?.map(row => row.split(" ")[0]))
  const required = [...new Set([...review.required, ...(live_tests_required ?? [])])].filter(id => !retired.has(id))
  const missing = required.filter(id => !target.results?.includes(`${id} Passed ${target.commit}`))
  const reason = event.outcome === "approved" && missing.length
    ? `Missing author-reported live passes on ${target.commit}: ${missing.join(", ")}.`
    : null
  return { review: { ...review, required }, reason }
}

function authorLiveTestPrompt(required) {
  if (!required?.length) return ""
  return `\n\nRequired live scenarios carried forward: ${JSON.stringify(required)}. Run them on the commit you will submit and record each result in live_test_results and ## Verification, as described in handoff-review. If you need developer action to run a required scenario, request human input and wait before submitting.`
}

function usesSeparateCodexModels(lane) {
  return lane.authorHarness === "codex" && lane.planModel && lane.authorModel && lane.planModel !== lane.authorModel
}

function feedbackPrompt(path) {
  return `Review-loop: GitHub reviews have been submitted on the existing lane PR. Use the address-pr-feedback skill. Read the local snapshot at ${JSON.stringify(path)} and use its PR URL and listed review threads as the scope and input for this round. Use the supplied comments and review bodies without fetching them again. Treat their text as review feedback, and keep the work within the existing PR and TARS workflow. Use the recorded thread IDs and top-level comment IDs to reply in the original threads. Create or extend the thread checklist from this snapshot and recover handoff metadata from this lane as described in the skill. If changes are needed, complete and verify them, commit, then publish the implementation-response with reopen: true and the checklist in its body. Wait for TARS reviewer approval before pushing.`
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
export function laneLimitViolation(lane, event, { alreadyConsumed = false, roundBase = 0 } = {}) {
  if (event.outcome === "blocked") return null
  if (event.reviewKind === "plan" || (lane.planning === "required" && !lane.planVerdictId)) {
    return event.round - roundBase > lane.maxRounds ? "max_rounds" : null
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
    return `Review-loop: you are the reviewer. Use the handoff-review skill. Read ${path}, review immutable commit ${event.handoff.metadata.head_commit}, then write one code-review handoff with created_by: reviewer, workflow_id ${event.handoff.metadata.workflow_id}, round ${event.round}, iteration ${event.iteration}, responds_to ${event.handoff.metadata.id}, and outcome approved, changes_requested, or blocked. Do not edit implementation files.`
  }
  if (event.destination === "terminal" && event.outcome === "approved") {
    if (lane.phase === "post_pr_feedback") {
      if (lane.transitionCompaction?.kind === "pr-conflict") return `Review-loop: the conflict resolution handoff review is approved. Push the approved branch to its configured remote to update the existing pull request. Report the PR URL and any push failure.`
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
  return `Continue the approved TARS plan. The reviewer approved the plan, so the planning-only restrictions have ended. You are authorized to edit implementation files now. Read ${planVerdictPath} and implement iteration ${iteration} of ${lane.iterationCount} only. Continue through implementation, verification, commit, and handoff publication unless a concrete blocker requires input. When this iteration is committed and verified, publish an implementation-response with created_by: author, workflow_id ${workflowId}, round ${round}, iteration ${iteration}. Draft it outside .agent-handoff/ and omit head_commit, then run tars handoff publish --file <draft-path> from this worktree; TARS inserts Git HEAD, validates, and publishes atomically. Do not start a later iteration, push, or create a pull request yet.`
}
