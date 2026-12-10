import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { StateStore } from "../lib/state.mjs"
import { approveHumanPlanReview, humanPlanReviewIsCurrent, requestHumanPlanReview } from "../lib/human-plan-review.mjs"
import { processInterventionEvents } from "../lib/human-intervention.mjs"

const run = promisify(execFile)

test("persists version-bound human decisions and rejects stale or missing evidence", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tars-human-review-")))
  const git = (...args) => run("git", ["-C", root, ...args])
  await git("init")
  await git("config", "user.email", "test@example.com")
  await git("config", "user.name", "Test")
  await writeFile(join(root, "plan.md"), "plan\n")
  await git("add", "plan.md")
  await git("commit", "-m", "plan")
  const commit = (await git("rev-parse", "HEAD")).stdout.trim()
  const requestPath = join(root, "request.md")
  await writeFile(requestPath, `---\nid: r1\ntype: plan-review\ncreated_by: author\nworkflow_id: 1\nround: 1\nhead_commit: ${commit}\ntarget:\n  - plan.md\n---\n`)
  const verdictPath = join(root, "verdict.md")
  const verdict = "---\nid: v1\ntype: plan-review-verdict\ncreated_by: reviewer\nworkflow_id: 1\nround: 1\nresponds_to: r1\noutcome: approved\niteration_count: 1\nreview_budget: 4\n---\nreview approved\n"
  await writeFile(verdictPath, verdict)
  const db = join(root, "state.sqlite")
  const state = new StateStore(db)
  await state.open()
  t.after(() => state.close())
  state.saveLane({ worktreePath: root, authorSessionId: "author", reviewerSessionId: "reviewer", state: "planning", maxRounds: 5 })
  const request = { state, worktreePath: root, requestPath, verdictPath, criteria: ["database"] }
  const pending = await requestHumanPlanReview(request)
  state.close()
  await state.open()
  assert.equal(state.humanPlanReview(root).status, "pending")
  const approval = { state, worktreePath: root, expectedCommit: pending.evidence.commit, expectedVerdictId: "v1", excerpt: "I approve this plan" }
  await assert.rejects(approveHumanPlanReview({ ...approval, expectedVerdictId: "other" }), /stale/)
  await assert.rejects(approveHumanPlanReview({ ...approval, excerpt: "x".repeat(281) }), /excerpt/)
  await writeFile(verdictPath, "review changed\n")
  await assert.rejects(approveHumanPlanReview(approval), /changed/)
  await writeFile(verdictPath, verdict)
  const staleWriter = Object.create(state)
  staleWriter.replaceHumanPlanReview = () => false
  await assert.rejects(approveHumanPlanReview({ ...approval, state: staleWriter }), /changed while recording/)
  const result = await approveHumanPlanReview(approval)
  assert.equal(result.status, "approved")
  assert.equal(result.approval.timestampSource, "recorded")
  assert.equal(await humanPlanReviewIsCurrent({ state, worktreePath: root, verdictId: "v1" }), true)
  assert.equal(await humanPlanReviewIsCurrent({ state, worktreePath: root, verdictId: "v2" }), false)
  assert.equal((await requestHumanPlanReview(request)).round, 2)
  assert.equal(state.humanPlanReview(root).approval, null)
  const cli = fileURLToPath(new URL("../cli.mjs", import.meta.url))
  const args = [cli, "lane", "approve-plan", "--worktree", root, "--state", db, "--plan-commit", commit, "--verdict-id", "v1", "--excerpt", "I approve this plan", "--timestamp", "2026-01-01T00:00:00Z"]
  await run(process.execPath, args.map((value) => value === "v1" ? "stale" : value))
  assert.match((await processInterventionEvents({ state, lane: state.lane(root) }))[0].reason, /changed/)
  assert.match((await run(process.execPath, args)).stdout, /queued:/)
  await processInterventionEvents({ state, lane: state.lane(root) })
  assert.equal(state.humanPlanReview(root).approval.timestampSource, "message")
  await requestHumanPlanReview(request)
  await writeFile(join(root, "plan.md"), "new plan\n")
  await git("add", "plan.md")
  await git("commit", "-m", "revise plan")
  await assert.rejects(approveHumanPlanReview(approval), /changed/)
  await assert.rejects(requestHumanPlanReview(request), /stale plan commit/)
  await writeFile(verdictPath, verdict.replace("responds_to: r1", "responds_to: different"))
  await assert.rejects(requestHumanPlanReview(request), /matching the plan request/)
})
