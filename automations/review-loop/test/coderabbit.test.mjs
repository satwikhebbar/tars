import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { CodeRabbitReviewQueue, readCodeRabbitStatus } from "../lib/coderabbit.mjs"
import { ReviewLoopCoordinator } from "../lib/coordinator.mjs"
import { StateStore } from "../lib/state.mjs"

const minute = 60_000
const now = Date.parse("2026-11-23T06:00:00Z")
const headSha = "3".repeat(40)
const prUrl = "https://github.com/example/project/pull/112"
const notice = (wait, head = headSha) => `<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->
> ## Review limit reached
> **Next included review available in ${wait}.**
> Reviewing files between ${"2".repeat(40)} and ${head}.
<!-- end of auto-generated comment: rate limited by coderabbit.ai -->`

test("matches the wait notice to an authentic check on the PR head", async () => {
  const blockedAt = "2026-11-23T04:57:53Z"
  const editedAt = "2026-11-23T05:55:00Z"
  const comment = { user: { login: "coderabbitai[bot]" }, body: notice("41 minutes"), created_at: blockedAt, updated_at: blockedAt }
  const pr = { url: prUrl, state: "OPEN", isDraft: false, headRefOid: headSha }
  const check = {
    id: 10, app: { slug: "coderabbitai" }, status: "completed", completed_at: blockedAt, output: { title: "Review rate limited" },
  }
  const checks = [check, { ...check, id: 12, app: { slug: "other-app" } }]
  const exec = async (command, args, options) => {
    assert.equal(command, "gh")
    assert.equal(options.cwd, "/lane")
    if (args[0] === "pr") return { stdout: JSON.stringify(pr) }
    if (args.at(-1).includes("/issues/112/comments")) return { stdout: JSON.stringify([[comment]]) }
    assert.match(args.at(-1), new RegExp(`/commits/${headSha}/check-runs`))
    return { stdout: JSON.stringify([{ check_runs: checks }]) }
  }
  const read = () => readCodeRabbitStatus("/lane", { exec })
  assert.equal((await read()).retryAt, Date.parse(blockedAt) + 41 * minute)

  comment.updated_at = editedAt
  comment.body = notice("1 hour and 5 minutes")
  checks.push({ ...check, id: 13, completed_at: editedAt })
  assert.equal((await read()).retryAt, Date.parse(editedAt) + 65 * minute)
  assert.equal((await read()).firstLimitedAt, Date.parse(blockedAt))

  comment.body = notice("41 minutes", "1".repeat(40))
  assert.equal((await read()).retryAt, undefined)
  comment.body = notice("41 minutes")
  checks.push({ ...check, id: 14, output: { title: "Review completed" } })
  assert.equal((await read()).retryAt, undefined)
  pr.isDraft = true
  assert.equal(await read(), null)
})

async function queueFixture(t, hourlyLimit) {
  const directory = await mkdtemp(join(tmpdir(), "tars-coderabbit-"))
  const state = new StateStore(join(directory, "state.sqlite"))
  await state.open()
  t.after(async () => {
    state.close()
    await rm(directory, { recursive: true, force: true })
  })
  t.mock.timers.enable({ apis: ["Date"], now })
  const statuses = new Map()
  const posts = []
  const scanned = []
  function lane(path, laneState) {
    state.saveLane({ worktreePath: path, state: laneState, authorSessionId: "author", reviewerSessionId: "reviewer", maxRounds: 5 })
  }
  const options = {
    state,
    hourlyLimit,
    readStatus: async (path) => {
      scanned.push(path)
      return statuses.get(path)
    },
    requestReview: async (candidate) => {
      posts.push(candidate.prUrl)
      return `${candidate.prUrl}#issuecomment-${posts.length}`
    },
  }
  return { state, statuses, posts, scanned, lane, queue: () => new CodeRabbitReviewQueue(options) }
}

function candidate(worktreePath, number, firstLimitedAt) {
  return {
    worktreePath, prUrl: `https://github.com/example/project/pull/${number}`, headSha, checkId: "first",
    firstLimitedAt, retryAt: now - minute, manualRequestAt: 0,
    completedChecks: [{ key: "first", completedAt: firstLimitedAt, rateLimited: true }],
  }
}

test("queues only active lanes in order and enforces the rolling cap across restart", async (t) => {
  const { state, statuses, posts, scanned, lane, queue } = await queueFixture(t, 1)
  const oldest = candidate("/z-first", 108, now - 60 * minute)
  const newest = candidate("/a-next", 109, now - 45 * minute)
  statuses.set(oldest.worktreePath, oldest).set(newest.worktreePath, newest)
  statuses.set("/blocked", candidate("/blocked", 100, now - 120 * minute))
  statuses.set("/unregistered", candidate("/unregistered", 90, now - 180 * minute))
  lane(oldest.worktreePath, "approved")
  lane(newest.worktreePath, "reviewing")
  lane("/blocked", "blocked")
  lane("/invalid", "invalid_handoff")

  const coordinator = new ReviewLoopCoordinator({ state, codeRabbitQueue: queue() })
  coordinator.processLane = async () => []
  assert.deepEqual(await coordinator.processAll(), [{ action: "requested:coderabbit:review", id: `${oldest.prUrl}#issuecomment-1` }])
  assert.deepEqual(scanned, ["/a-next", "/z-first"])
  assert.deepEqual(await coordinator.processAll(), [])
  assert.equal(scanned.length, 2)
  state.close()
  await state.open()
  t.mock.timers.tick(59 * minute)
  assert.deepEqual(await queue().poll(), [])
  t.mock.timers.tick(minute)
  await queue().poll()
  assert.deepEqual(posts, [oldest.prUrl, newest.prUrl])
})

test("higher quota allows serial requests within an hour and a new limit sets the next wait", async (t) => {
  const { statuses, posts, lane, queue } = await queueFixture(t, 2)
  const first = candidate("/first", 108, now - 60 * minute)
  const second = candidate("/second", 109, now - 45 * minute)
  const third = candidate("/third", 112, now - 30 * minute)
  for (const pr of [first, second, third]) {
    lane(pr.worktreePath, "approved")
    statuses.set(pr.worktreePath, pr)
  }
  const watcher = queue()
  await watcher.poll()
  t.mock.timers.tick(minute)
  await watcher.poll()
  assert.deepEqual(posts, [first.prUrl])

  const rejected = { key: "second", completedAt: now + minute, rateLimited: true }
  statuses.set(first.worktreePath, {
    ...first, checkId: rejected.key, completedChecks: [rejected, ...first.completedChecks], retryAt: now + 20 * minute,
  })
  t.mock.timers.tick(14 * minute)
  await watcher.poll()
  assert.deepEqual(posts, [first.prUrl])
  t.mock.timers.tick(5 * minute)
  await watcher.poll()
  assert.deepEqual(posts, [first.prUrl, first.prUrl])

  const accepted = { key: "third", completedAt: now + 21 * minute, rateLimited: false }
  statuses.set(first.worktreePath, {
    prUrl: first.prUrl, headSha, completedChecks: [accepted, rejected, ...first.completedChecks],
  })
  t.mock.timers.tick(21 * minute)
  await watcher.poll()
  assert.deepEqual(posts, [first.prUrl, first.prUrl, second.prUrl])
  t.mock.timers.tick(15 * minute)
  await watcher.poll()
  assert.deepEqual(posts, [first.prUrl, first.prUrl, second.prUrl])
})
