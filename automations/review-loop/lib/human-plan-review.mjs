import { capturePlanEvidence, samePlanEvidence } from "./plan-evidence.mjs"
import { readHandoff, validateWorkflowHandoff } from "./handoff.mjs"

export const MAX_APPROVAL_EXCERPT = 280

/** Persist a pending decision against the exact current plan and verdict. */
export async function requestHumanPlanReview({ state, worktreePath, requestPath, verdictPath, criteria }) {
  if (!Array.isArray(criteria) || !criteria.length || criteria.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error("At least one human-review criterion is required")
  }
  const request = await readHandoff(requestPath)
  const verdict = await readHandoff(verdictPath)
  if (validateWorkflowHandoff(request).length || request.metadata.type !== "plan-review" || request.metadata.target.length !== 1 || typeof request.metadata.head_commit !== "string") {
    throw new Error("Plan review request must identify one plan and its committed version")
  }
  if (validateWorkflowHandoff(verdict).length || verdict.metadata.type !== "plan-review-verdict" || verdict.metadata.outcome !== "approved" ||
      !["reviewer", "codex"].includes(verdict.metadata.created_by) || verdict.metadata.responds_to !== request.metadata.id ||
      verdict.metadata.workflow_id !== request.metadata.workflow_id || verdict.metadata.round !== request.metadata.round) {
    throw new Error("An approved reviewer verdict matching the plan request is required")
  }
  const evidence = await capturePlanEvidence({ worktreePath, planPath: request.metadata.target[0], verdictPath })
  if (evidence.commit !== request.metadata.head_commit) throw new Error("Reviewer request references a stale plan commit")
  const previous = state.humanPlanReview(worktreePath)
  const review = {
    status: "pending", evidence, requestPath, verdictPath, verdictId: verdict.metadata.id, criteria: [...new Set(criteria)],
    round: (previous?.round ?? 0) + 1, requestedAt: new Date().toISOString(), approval: null,
  }
  state.saveHumanPlanReview(worktreePath, review)
  return review
}

/** Record the human's explicit decision, after checking that its evidence is still current. */
export async function approveHumanPlanReview({ state, worktreePath, expectedCommit, expectedVerdictId, excerpt, timestamp }) {
  const review = state.humanPlanReview(worktreePath)
  if (!review || review.status !== "pending") throw new Error("Lane is not awaiting human plan approval")
  if (review.evidence.commit !== expectedCommit || review.verdictId !== expectedVerdictId) throw new Error("Approval references a stale plan or verdict")
  if (typeof excerpt !== "string" || !excerpt.trim() || [...excerpt].length > MAX_APPROVAL_EXCERPT) {
    throw new Error(`Approval excerpt must contain 1–${MAX_APPROVAL_EXCERPT} characters`)
  }
  if (timestamp !== undefined && (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp)))) throw new Error("Approval timestamp must be a valid date")
  const current = await capturePlanEvidence({ worktreePath, planPath: review.evidence.planPath, verdictPath: review.verdictPath })
  if (!samePlanEvidence(current, review.evidence)) throw new Error("Plan or reviewer verdict changed after the human review request")
  const approved = { ...review, status: "approved", approval: { excerpt: excerpt.trim(), timestamp: timestamp ?? new Date().toISOString(), timestampSource: timestamp === undefined ? "recorded" : "message" } }
  if (!state.replaceHumanPlanReview(worktreePath, review, approved)) throw new Error("Human review changed while recording approval; retry with the current plan")
  return approved
}

/** Recheck the stored decision immediately before the coordinator releases a gate. */
export async function humanPlanReviewIsCurrent({ state, worktreePath, verdictId }) {
  const review = state.humanPlanReview(worktreePath)
  if (!review || review.status !== "approved" || review.verdictId !== verdictId || !review.approval) return false
  try {
    const current = await capturePlanEvidence({ worktreePath, planPath: review.evidence.planPath, verdictPath: review.verdictPath })
    return samePlanEvidence(current, review.evidence)
  } catch {
    return false
  }
}

/** Record the human's feedback before the author revises the plan. */
export async function recordHumanPlanFeedback({ state, worktreePath, expectedCommit, expectedVerdictId, feedback, timestamp }) {
  const review = state.humanPlanReview(worktreePath)
  if (!review || review.status !== "pending") throw new Error("Lane is not awaiting human plan feedback")
  if (review.evidence.commit !== expectedCommit || review.verdictId !== expectedVerdictId) throw new Error("Feedback references a stale plan or verdict")
  if (typeof feedback !== "string" || !feedback.trim() || [...feedback].length > 4000) throw new Error("Feedback must contain 1–4000 characters")
  if (timestamp !== undefined && (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp)))) throw new Error("Feedback timestamp must be a valid date")
  const current = await capturePlanEvidence({ worktreePath, planPath: review.evidence.planPath, verdictPath: review.verdictPath })
  if (!samePlanEvidence(current, review.evidence)) throw new Error("Plan or reviewer verdict changed after the human review request")
  const verdict = await readHandoff(review.verdictPath)
  const settings = state.humanReviewSettings(worktreePath)
  if (!settings) throw new Error("Human review configuration is missing")
  const next = { ...review, status: "changes_requested", feedback: { text: feedback.trim(), timestamp: timestamp ?? new Date().toISOString(), timestampSource: timestamp === undefined ? "recorded" : "message" } }
  state.recordHumanPlanFeedback(worktreePath, review, next, { ...settings, scheduleSourceVerdictId: null, roundBase: verdict.metadata.round })
  return next
}
