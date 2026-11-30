import assert from "node:assert/strict"
import test from "node:test"
import { readPrFeedback } from "../lib/pr-feedback.mjs"

test("submitted bot reviews can wake the author when the bot has push access", async () => {
  const url = "https://github.com/example/repo/pull/100"
  const submittedAt = "2026-11-18T12:38:19Z"
  const pullRequest = { id: "pr-100", url, state: "OPEN", isDraft: false }
  const threads = [true, false].map((authorCanPushToRepository) => ({
    id: `thread-${authorCanPushToRepository}`,
    isResolved: false,
    comments: { nodes: [{
      pullRequestReview: {
        id: `review-${authorCanPushToRepository}`,
        submittedAt,
        state: "COMMENTED",
        authorCanPushToRepository,
        author: { __typename: "Bot", login: "review-bot" },
      },
    }] },
  }))
  const pages = [{ data: { node: { reviewThreads: { nodes: threads } } } }]
  const feedback = await readPrFeedback(process.cwd(), {
    exec: async (_command, args) => ({ stdout: JSON.stringify(args[0] === "pr" ? pullRequest : pages) }),
  })

  assert.deepEqual(feedback.reviews.map(({ key, author, threads }) => ({ key, author, threads: threads.map(({ id }) => id) })), [
    { key: `pr-feedback:review-true:${submittedAt}`, author: "review-bot", threads: ["thread-true"] },
  ])
})

test("merged PRs are returned without querying review threads", async () => {
  let calls = 0
  const result = await readPrFeedback(process.cwd(), { exec: async () => {
    calls++
    return { stdout: JSON.stringify({ url: "https://github.com/a/b/pull/1", state: "MERGED" }) }
  } })
  assert.equal(result.state, "MERGED")
  assert.equal(calls, 1)
})
