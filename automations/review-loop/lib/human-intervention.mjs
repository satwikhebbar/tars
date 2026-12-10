import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { readInterventionEvents } from "./human-intervention-events.mjs"
import { approveHumanPlanReview, recordHumanPlanFeedback } from "./human-plan-review.mjs"

const run = promisify(execFile)

export async function notifyIntervention({ worktreePath, issueUrl, request, exec = run }) {
  const url = new URL(issueUrl)
  if (url.protocol !== "https:" || !/^\/[^/]+\/[^/]+\/issues\/\d+\/?$/.test(url.pathname)) throw new Error("A GitHub issue URL is required")
  const login = (await exec("gh", ["api", "--hostname", url.hostname, "user", "--jq", ".login"], { cwd: worktreePath })).stdout.trim()
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(login)) throw new Error("Cannot identify authenticated GitHub user")
  const body = `<!-- tars-intervention:${request.id} -->\n@${login} the author needs your input.\n\nLane: \`${worktreePath}\`\n\n${request.reason}${request.contextUrl ? `\n\n[Relevant context](${request.contextUrl})` : ""}\n\nPlease return to the author to provide direction.`
  await exec("gh", ["issue", "comment", issueUrl, "--body", body], { cwd: worktreePath })
}

// Called with the lane claim held. Event application and its journal entry are
// committed together; an interrupted notification is never sent a second time.
export async function processInterventionEvents({ state, lane, notify = notifyIntervention }) {
  const path = lane.worktreePath
  const results = []
  for (const request of state.interventionRequests(path).filter(item => item.notification?.status === "sending")) {
    state.saveInterventionRequest(path, { ...request, notification: { status: "uncertain", reason: "Watcher stopped while notification was being sent" } })
  }
  const events = await readInterventionEvents(path)
  const pendingDecisions = events.filter(event => event.action === "resolve" && ["approved", "feedback"].includes(event.outcome) && !state.interventionEventResult(path, event.id))
  for (const event of events) {
    if (state.interventionEventResult(path, event.id)) continue
    try {
      if (pendingDecisions.includes(event) && pendingDecisions.filter(other => other.requestId === event.requestId).length > 1) throw new Error("Multiple decisions were queued for this plan; submit one decision after inspecting the lane")
      if (event.action === "request") {
        const current = state.lane(path)
        const open = state.interventionRequests(path).filter(item => item.status === "open")
        if (open.length) throw new Error("A human intervention request is already open")
        if (event.kind === "implementation-review") {
          const settings = state.humanReviewSettings(path)
          if (!settings || !Object.hasOwn(settings.criteria, event.criterion)) throw new Error("Unknown human-review criterion")
          if (!["building", "post_pr_feedback"].includes(current.phase)) throw new Error("Implementation review requires an implementation phase")
        }
        state.database.exec("BEGIN IMMEDIATE")
        try {
          state.saveInterventionRequest(path, { ...event, status: "open", priorState: current.state, notification: { status: "pending" } })
          if (event.kind === "implementation-review") state.saveLane({ ...current, state: "human_review_intervention" })
          state.saveInterventionEventResult(path, event.id, "applied")
          state.database.exec("COMMIT")
        } catch (error) { state.database.exec("ROLLBACK"); throw error }
      } else if (event.action === "notification-recovery") {
        const request = state.interventionRequests(path).find(item => item.id === event.requestId && item.status === "open")
        if (!request || request.notification?.status !== "uncertain") throw new Error("Request has no uncertain notification")
        state.database.exec("BEGIN IMMEDIATE")
        try {
          state.saveInterventionRequest(path, { ...request, notification: { status: event.outcome === "retry" ? "pending" : "sent", recoveredAt: new Date().toISOString() } })
          state.saveInterventionEventResult(path, event.id, "applied")
          state.database.exec("COMMIT")
        } catch (error) { state.database.exec("ROLLBACK"); throw error }
      } else if (event.outcome === "intervened") {
        const request = state.interventionRequests(path).find(item => item.id === event.requestId && item.status === "open")
        if (!request && event.requestId === "legacy") {
          const current = state.lane(path)
          const settings = state.humanReviewSettings(path)
          if (current.state !== "human_review_intervention" || !settings?.intervention || !["approved", "implementing", "reviewing", "watching"].includes(event.resumeState) || state.interventionRequests(path).some(item => item.status === "open")) throw new Error("Legacy stop requires its explicit prior --resume-state and no open request")
          state.database.exec("BEGIN IMMEDIATE")
          try {
            state.saveHumanReviewSettings(path, { ...settings, intervention: { ...settings.intervention, resolution: event } })
            state.saveLane({ ...current, state: event.resumeState })
            state.saveInterventionEventResult(path, event.id, "applied")
            state.database.exec("COMMIT")
          } catch (error) { state.database.exec("ROLLBACK"); throw error }
          results.push({ action: "human-intervention-recorded", id: event.id })
          continue
        }
        if (!request) throw new Error("Request is not open or has changed")
        state.database.exec("BEGIN IMMEDIATE")
        try {
          state.saveInterventionRequest(path, { ...request, status: "resolved", resolution: event })
          const current = state.lane(path)
          if (request.kind === "implementation-review" && current.state === "human_review_intervention") state.saveLane({ ...current, state: request.priorState })
          state.saveInterventionEventResult(path, event.id, "applied")
          state.database.exec("COMMIT")
        } catch (error) { state.database.exec("ROLLBACK"); throw error }
      } else {
        const review = state.humanPlanReview(path)
        if (!review || event.requestId !== review.verdictId) throw new Error("Plan review request has changed")
        const options = { state, worktreePath: path, expectedCommit: event.planCommit, expectedVerdictId: event.verdictId, timestamp: event.timestamp, eventId: event.id }
        if (review.approval?.eventId !== event.id && review.feedback?.eventId !== event.id) {
          if (event.outcome === "approved") await approveHumanPlanReview({ ...options, excerpt: event.excerpt })
          else await recordHumanPlanFeedback({ ...options, feedback: event.feedback })
        }
        state.saveInterventionEventResult(path, event.id, "applied")
      }
      results.push({ action: "human-intervention-recorded", id: event.id })
    } catch (error) {
      state.saveInterventionEventResult(path, event.id, `rejected: ${error.message}`)
      results.push({ action: "human-intervention-rejected", id: event.id, reason: error.message })
    }
  }
  for (const request of state.interventionRequests(path).filter(item => item.status === "open" && item.notification?.status === "pending")) {
    const sending = { ...request, notification: { status: "sending", startedAt: new Date().toISOString() } }
    state.saveInterventionRequest(path, sending)
    try {
      await notify({ worktreePath: path, issueUrl: state.laneIssue(path), request: sending })
      state.saveInterventionRequest(path, { ...sending, notification: { status: "sent", sentAt: new Date().toISOString() } })
      results.push({ action: "human-intervention-notified", id: request.id })
    } catch (error) {
      state.saveInterventionRequest(path, { ...sending, notification: { status: "uncertain", reason: error.message } })
      results.push({ action: "human-intervention-notification-uncertain", id: request.id, reason: error.message })
    }
  }
  return results
}
