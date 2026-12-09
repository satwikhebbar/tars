import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import test from "node:test"
import { ReviewLoopCoordinator } from "../lib/coordinator.mjs"
import { approveHumanPlanReview, recordHumanPlanFeedback } from "../lib/human-plan-review.mjs"
import { StateStore } from "../lib/state.mjs"

const exec = promisify(execFile)

test("human feedback repeats reviewer and schedule review before a version-bound approval releases the lane", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tars-human-flow-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = async (...args) => (await exec("git", ["-C", root, ...args])).stdout.trim()
  await git("init"); await git("config", "user.email", "test@example.com"); await git("config", "user.name", "Test")
  await mkdir(join(root, ".agent-handoff", "inbox"), { recursive: true })
  const state = new StateStore(join(root, "state.sqlite")); await state.open(); t.after(() => state.close())
  state.saveLane({ worktreePath: root, authorSessionId: "author", reviewerSessionId: "reviewer", authorHarness: "claude", reviewerHarness: "codex", state: "planning", planning: "required", phase: "planning", maxRounds: 5 })
  state.saveHumanReviewSettings(root, { criteria: { database: "schema" }, matched: [] })
  state.bindLaneIssue(root, "https://github.com/owner/repo/issues/1")
  const sent = []
  const aoe = { runningSessions: async () => [{ session: "author", state: "idle" }, { session: "reviewer", state: "idle" }], send: async (session, message) => sent.push({ session, message }) }
  const coordinator = new ReviewLoopCoordinator({ state, aoe, notifyHumanReview: async ({ review }) => ({ planUrl: `https://example.com/${review.evidence.commit}` }) })
  const handoff = (id, text) => writeFile(join(root, ".agent-handoff", "inbox", `${id}.md`), `---\nid: ${id}\n${text}\n---\n${text.includes("schedule_for:") || text.includes("round: 3") ? "Please reconsider data retention." : ""}\n`)
  const plan = async text => { await writeFile(join(root, "plan.md"), text); await git("add", "plan.md"); await git("commit", "-m", text); return git("rev-parse", "HEAD") }
  const request = (id, round, sha, extra = "") => handoff(id, `type: plan-review\ncreated_by: author\nworkflow_id: flow\nround: ${round}\nhead_commit: ${sha}\ntarget:\n  - plan.md\nhuman_review_criteria:\n  - database${extra}`)
  const verdict = (id, round, respondsTo) => handoff(id, `type: plan-review-verdict\ncreated_by: reviewer\nworkflow_id: flow\nround: ${round}\nresponds_to: ${respondsTo}\noutcome: approved\niteration_count: 1\nreview_budget: 6`)
  const sha1 = await plan("first plan")
  await handoff("request1", `type: plan-review\ncreated_by: author\nworkflow_id: flow\nround: 1\nhead_commit: ${sha1}\ntarget:\n  - plan.md`)
  assert.equal((await coordinator.processAll())[0].action, "sent:codex")
  await handoff("verdict1", "type: plan-review-verdict\ncreated_by: reviewer\nworkflow_id: flow\nround: 1\nresponds_to: request1\noutcome: approved\niteration_count: 1\nreview_budget: 6\nhuman_review_criteria:\n  - database")
  assert.equal((await coordinator.processAll())[0].action, "sent:author:include-schedule")
  const sha2 = await plan("first plan with schedule")
  await request("request2", 2, sha2, "\nschedule_for: verdict1"); assert.equal((await coordinator.processAll())[0].action, "sent:codex")
  const request2Path = join(root, ".agent-handoff", "inbox", "request2.md")
  const originalRequest2 = await readFile(request2Path, "utf8")
  await writeFile(request2Path, `${originalRequest2}\nChanged after review dispatch.\n`)
  await verdict("verdict2", 2, "request2"); assert.equal((await coordinator.processAll())[0].action, "invalid-human-review-evidence")
  await writeFile(request2Path, originalRequest2)
  assert.equal((await coordinator.processAll())[0].action, "awaiting-human-plan-review")
  const first = state.humanPlanReview(root); assert.equal(first.notification.status, "sent")
  assert.equal(state.lane(root).state, "awaiting_human_review")
  assert.deepEqual(await coordinator.processAll(), [])
  assert.deepEqual(await coordinator.processAll(), [])
  coordinator.nextHumanReviewRecovery.set(root, 0)
  assert.deepEqual(await coordinator.processAll(), [])
  const restarted = new ReviewLoopCoordinator({ state, aoe })
  assert.deepEqual(await restarted.processAll(), [])
  await recordHumanPlanFeedback({ state, worktreePath: root, expectedCommit: sha2, expectedVerdictId: "verdict2", feedback: "Please reconsider data retention." })
  assert.equal(state.lane(root).state, "planning")
  const sha3 = await plan("revised plan")
  await request("request3", 3, sha3); assert.equal((await coordinator.processAll())[0].action, "sent:codex")
  await verdict("verdict3", 3, "request3"); assert.equal((await coordinator.processAll())[0].action, "sent:author:include-schedule")
  const sha4 = await plan("revised plan with schedule")
  await request("request4", 4, sha4, "\nschedule_for: verdict3"); assert.equal((await coordinator.processAll())[0].action, "sent:codex")
  await verdict("verdict4", 4, "request4"); assert.equal((await coordinator.processAll())[0].action, "awaiting-human-plan-review")
  const second = state.humanPlanReview(root); assert.equal(second.round, 2)
  await assert.rejects(approveHumanPlanReview({ state, worktreePath: root, expectedCommit: sha2, expectedVerdictId: "verdict2", excerpt: "I approve" }), /stale/)
  await approveHumanPlanReview({ state, worktreePath: root, expectedCommit: sha4, expectedVerdictId: "verdict4", excerpt: "I approve this plan" })
  assert.equal(state.lane(root).state, "planning")
  // Simulate an older writer leaving a decided lane asleep: the slow recovery
  // reconciles it even if the immediate command did not run.
  state.saveLane({ ...state.lane(root), state: "awaiting_human_review" })
  coordinator.nextHumanReviewRecovery.set(root, 0)
  assert.equal((await coordinator.processAll())[0].action, "sent:author:build")
  assert.deepEqual(await coordinator.processLane(state.lane(root)), [])
  assert.equal(sent.filter(x => /human approval is required/.test(x.message)).length, 2)
})
