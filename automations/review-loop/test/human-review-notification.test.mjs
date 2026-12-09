import assert from "node:assert/strict"
import test from "node:test"
import { prepareHumanReviewNotification } from "../lib/human-review-notification.mjs"

test("notification links the exact pushed commit and the authenticated owner", async () => {
  const sha = "a".repeat(40)
  const responses = ["topic", "origin/topic", "git@github.com:owner/repo.git", `${sha}\trefs/heads/topic`, "alice"]
  const calls = []
  const exec = async (command, args) => { calls.push([command, ...args]); return { stdout: responses.shift() } }
  const review = { evidence: { commit: sha, planPath: "plans/my plan.md" }, verdictId: "v1", criteria: ["database"] }
  const result = await prepareHumanReviewNotification({ worktreePath: "/lane", issueUrl: "https://github.com/owner/repo/issues/42", review, exec })
  assert.equal(result.planUrl, `https://github.com/owner/repo/blob/${sha}/plans/my%20plan.md`)
  assert.match(result.body, /@alice human review/)
  assert.equal(calls.at(-1)[0], "gh")
})

test("notification rejects an unpushed plan and mismatched remote", async () => {
  const review = { evidence: { commit: "a".repeat(40), planPath: "plan.md" }, verdictId: "v1", criteria: ["ux"] }
  const setup = values => async () => ({ stdout: values.shift() })
  await assert.rejects(prepareHumanReviewNotification({ worktreePath: "/lane", issueUrl: "https://github.com/owner/repo/issues/1", review, exec: setup(["topic", "origin/topic", "git@github.com:owner/other.git"]) }), /does not match/)
  await assert.rejects(prepareHumanReviewNotification({ worktreePath: "/lane", issueUrl: "https://github.com/owner/repo/issues/1", review, exec: setup(["topic", "origin/topic", "git@github.com:owner/repo.git", "oldsha\trefs/heads/topic"]) }), /Push the reviewed plan/)
})
