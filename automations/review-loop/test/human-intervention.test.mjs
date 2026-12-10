import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import test from "node:test"
import { StateStore } from "../lib/state.mjs"
import { notifyIntervention, processInterventionEvents } from "../lib/human-intervention.mjs"
import { publishInterventionEvent, writeInterventionSnapshot } from "../lib/human-intervention-events.mjs"
import { ReviewLoopCoordinator } from "../lib/coordinator.mjs"

const exec = promisify(execFile)
const cli = fileURLToPath(new URL("../cli.mjs", import.meta.url))

test("notification mentions the authenticated user and links the supplied context", async () => {
  const calls = []
  const fakeExec = async (command, args, options) => { calls.push({ command, args, options }); return { stdout: calls.length === 1 ? "developer\n" : "" } }
  await notifyIntervention({ worktreePath: "/lane", issueUrl: "https://github.com/example/repo/issues/104", request: { id: "request-1", reason: "Need a scope decision", contextUrl: "https://github.com/example/repo/pull/2" }, exec: fakeExec })
  assert.deepEqual(calls[0].args, ["api", "--hostname", "github.com", "user", "--jq", ".login"])
  assert.match(calls[1].args.at(-1), /@developer.*needs your input/s)
  assert.match(calls[1].args.at(-1), /https:\/\/github.com\/example\/repo\/pull\/2/)
})

test("conflicting queued plan decisions fail closed", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tars-plan-conflict-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const state = new StateStore(join(root, "state.sqlite")); await state.open(); t.after(() => state.close())
  state.saveLane({ worktreePath: root, authorSessionId: "a", reviewerSessionId: "r", state: "awaiting_human_review", phase: "planning", maxRounds: 5 })
  state.saveHumanPlanReview(root, { status: "pending", verdictId: "verdict", evidence: { commit: "commit" } })
  const base = { action: "resolve", requestId: "verdict", planCommit: "commit", verdictId: "verdict", createdAt: new Date().toISOString() }
  await publishInterventionEvent(root, { ...base, id: randomUUID(), outcome: "approved", excerpt: "I approve" })
  await publishInterventionEvent(root, { ...base, id: randomUUID(), outcome: "feedback", feedback: "Change the plan" })
  const results = await processInterventionEvents({ state, lane: state.lane(root) })
  assert.equal(results.filter(item => item.action === "human-intervention-rejected").length, 2)
  assert.equal(state.humanPlanReview(root).status, "pending")
  assert.equal(state.lane(root).state, "awaiting_human_review")
})

test("the watcher ingests a queued request and posts through gh", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tars-watch-human-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, "bin"), log = join(root, "gh.log"), db = join(root, "state.sqlite")
  await mkdir(bin)
  const gh = join(bin, "gh")
  await writeFile(gh, `#!${process.execPath}\nconst fs = require('node:fs');\nif (process.argv[2] === 'api') console.log('developer');\nelse fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));\n`)
  await chmod(gh, 0o755)
  const state = new StateStore(db); await state.open(); t.after(() => state.close())
  state.saveLane({ worktreePath: root, authorSessionId: "a", reviewerSessionId: "r", state: "blocked", phase: "building", maxRounds: 5 })
  state.bindLaneIssue(root, "https://github.com/example/repo/issues/104")
  await exec(process.execPath, [cli, "lane", "request-human", "--worktree", root, "--kind", "input", "--reason", "Need a decision"])
  const result = await exec(process.execPath, [cli, "watch", "--once", "--state", db], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })
  assert.match(result.stdout, /human-intervention-notified/)
  assert.match(await readFile(log, "utf8"), /@developer/)
  assert.equal(state.interventionRequests(root)[0].notification.status, "sent")
})

test("a running watcher wakes on a new lane-local event", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tars-watch-event-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, "bin"), db = join(root, "state.sqlite")
  await mkdir(bin)
  const gh = join(bin, "gh")
  await writeFile(gh, `#!${process.execPath}\nif (process.argv[2] === 'api') console.log('developer');\n`)
  await chmod(gh, 0o755)
  const state = new StateStore(db); await state.open(); t.after(() => state.close())
  state.saveLane({ worktreePath: root, authorSessionId: "a", reviewerSessionId: "r", state: "human_review_intervention", phase: "building", maxRounds: 5 })
  state.bindLaneIssue(root, "https://github.com/example/repo/issues/104")
  const child = spawn(process.execPath, [cli, "watch", "--state", db, "--interval", "50"], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: "ignore" })
  t.after(() => { if (child.exitCode === null) child.kill("SIGINT") })
  const waitUntil = async predicate => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 25)) }
    throw new Error("Timed out waiting for watcher")
  }
  await waitUntil(async () => Boolean(await stat(join(root, ".agent-handoff", "human-intervention")).catch(() => null)))
  await exec(process.execPath, [cli, "lane", "request-human", "--worktree", root, "--kind", "input", "--reason", "Need a decision"])
  await waitUntil(() => state.interventionRequests(root)[0]?.notification?.status === "sent")
  child.kill("SIGINT")
  await new Promise(resolve => child.once("exit", resolve))
})

test("input requests notify once, preserve dispatch state, and resolve without database writes from the author", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tars-input-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const db = join(root, "state.sqlite")
  const state = new StateStore(db); await state.open(); t.after(() => state.close())
  state.saveLane({ worktreePath: root, authorSessionId: "a", reviewerSessionId: "r", state: "reviewing", phase: "post_pr_feedback", maxRounds: 5 })
  state.bindLaneIssue(root, "https://github.com/owner/repo/issues/104")
  const run = (...args) => exec(process.execPath, [cli, "lane", ...args, "--worktree", root, "--state", join(root, "unavailable", "state.sqlite")])
  const queued = await run("request-human", "--kind", "input", "--reason", "Which scope should I use?")
  const id = /request=([a-f0-9-]+)/.exec(queued.stdout)[1]
  assert.equal(state.interventionRequests(root).length, 0)
  let notifications = 0
  const processEvents = async () => {
    const results = await processInterventionEvents({ state, lane: state.lane(root), notify: async () => { notifications++ } })
    await writeInterventionSnapshot(root, { requests: state.interventionRequests(root).filter(item => item.status === "open") })
    return results
  }
  await processEvents()
  assert.equal(notifications, 1)
  assert.equal(state.lane(root).state, "reviewing")
  assert.equal(state.interventionRequests(root)[0].notification.status, "sent")
  await processEvents(); assert.equal(notifications, 1)
  await run("resolve-human", "--outcome", "intervened", "--summary", "Keep scope")
  await processEvents()
  assert.equal(state.interventionRequests(root)[0].status, "resolved")
  assert.equal(state.interventionRequests(root)[0].resolution.requestId, id)
  assert.equal(state.lane(root).state, "reviewing")
})

test("uncertain notification stays unsent across restart until explicitly recovered", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tars-notify-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const state = new StateStore(join(root, "state.sqlite")); await state.open(); t.after(() => state.close())
  state.saveLane({ worktreePath: root, authorSessionId: "a", reviewerSessionId: "r", state: "watching", phase: "building", maxRounds: 5 })
  const run = (...args) => exec(process.execPath, [cli, "lane", ...args, "--worktree", root])
  const queued = await run("request-human", "--kind", "input", "--reason", "Need a decision")
  const id = /request=([a-f0-9-]+)/.exec(queued.stdout)[1]
  let attempts = 0
  const processEvents = notify => processInterventionEvents({ state, lane: state.lane(root), notify })
  await processEvents(async () => { attempts++; throw new Error("delivery outcome unknown") })
  assert.equal(state.interventionRequests(root)[0].notification.status, "uncertain")
  await processEvents(async () => { attempts++ })
  assert.equal(attempts, 1)
  await run("recover-human-notification", "--request-id", id, "--outcome", "retry")
  await processEvents(async () => { attempts++ })
  assert.equal(attempts, 2)
  assert.equal(state.interventionRequests(root)[0].notification.status, "sent")
})

test("implementation review stops dispatch and only its matching resolution restores the previous state", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tars-implementation-stop-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const db = join(root, "state.sqlite")
  const state = new StateStore(db); await state.open(); t.after(() => state.close())
  state.saveLane({ worktreePath: root, authorSessionId: "a", reviewerSessionId: "r", state: "approved", phase: "building", maxRounds: 5 })
  state.saveHumanReviewSettings(root, { criteria: { database: "schema" } })
  const run = (...args) => exec(process.execPath, [cli, "lane", ...args, "--worktree", root, "--state", db])
  await run("request-human", "--kind", "implementation-review", "--criterion", "database", "--reason", "New migration")
  const processEvents = async () => {
    const results = await processInterventionEvents({ state, lane: state.lane(root), notify: async () => {} })
    await writeInterventionSnapshot(root, { requests: state.interventionRequests(root).filter(item => item.status === "open") })
    return results
  }
  await processEvents(); assert.equal(state.lane(root).state, "human_review_intervention")
  await run("resolve-human", "--outcome", "intervened", "--request-id", "old-request")
  assert.match((await processEvents()).find(item => item.action === "human-intervention-rejected").reason, /not open/)
  assert.equal(state.lane(root).state, "human_review_intervention")
  await run("resolve-human", "--outcome", "intervened")
  await processEvents(); assert.equal(state.lane(root).state, "approved")
})

test("the watcher notices a queued resolution while a plan lane is on its slow recovery interval", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tars-wakeup-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const db = join(root, "state.sqlite")
  const state = new StateStore(db); await state.open(); t.after(() => state.close())
  state.saveLane({ worktreePath: root, authorSessionId: "a", reviewerSessionId: "r", state: "awaiting_human_review", phase: "planning", maxRounds: 5 })
  const coordinator = new ReviewLoopCoordinator({ state, aoe: {}, notifyIntervention: async () => {} })
  coordinator.dispatchLane = async () => []
  await coordinator.processAll()
  await exec(process.execPath, [cli, "lane", "request-human", "--worktree", root, "--kind", "input", "--reason", "Clarify scope"])
  assert.equal((await coordinator.processAll()).some(item => item.action === "human-intervention-recorded"), true)
  await exec(process.execPath, [cli, "lane", "resolve-human", "--worktree", root, "--outcome", "intervened"])
  assert.equal((await coordinator.processAll()).some(item => item.action === "human-intervention-recorded"), true)
  assert.equal(state.interventionRequests(root)[0].status, "resolved")
  const restarted = new ReviewLoopCoordinator({ state, aoe: {}, notifyIntervention: async () => { throw new Error("duplicate notification") } })
  restarted.dispatchLane = async () => []
  await restarted.processAll()
  assert.equal(state.interventionRequests(root)[0].notification.status, "sent")
})

test("a busy lane claim does not lose a queued wakeup", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tars-human-claim-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const state = new StateStore(join(root, "state.sqlite")); await state.open(); t.after(() => state.close())
  state.saveLane({ worktreePath: root, authorSessionId: "a", reviewerSessionId: "r", state: "awaiting_human_review", phase: "planning", maxRounds: 5 })
  const coordinator = new ReviewLoopCoordinator({ state, aoe: {}, notifyIntervention: async () => {} })
  coordinator.dispatchLane = async () => []
  await coordinator.processAll()
  const claim = state.claimLane(root)
  await exec(process.execPath, [cli, "lane", "request-human", "--worktree", root, "--kind", "input", "--reason", "Need direction"])
  await coordinator.processAll()
  assert.equal(state.interventionRequests(root).length, 0)
  state.releaseLane(root, claim)
  await coordinator.processAll()
  assert.equal(state.interventionRequests(root)[0].status, "open")
})

test("legacy implementation stops require an explicitly supplied prior state", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "tars-human-legacy-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const state = new StateStore(join(root, "state.sqlite")); await state.open(); t.after(() => state.close())
  state.saveLane({ worktreePath: root, authorSessionId: "a", reviewerSessionId: "r", state: "human_review_intervention", phase: "post_pr_feedback", maxRounds: 5 })
  state.saveHumanReviewSettings(root, { criteria: { database: "schema" }, intervention: { criterion: "database", reason: "scope" } })
  const run = (...args) => exec(process.execPath, [cli, "lane", "resolve-human", "--worktree", root, "--outcome", "intervened", "--request-id", "legacy", ...args])
  await run()
  assert.match((await processInterventionEvents({ state, lane: state.lane(root) }))[0].reason, /prior --resume-state/)
  assert.equal(state.lane(root).state, "human_review_intervention")
  await run("--resume-state", "approved", "--summary", "Keep scope")
  await processInterventionEvents({ state, lane: state.lane(root) })
  assert.equal(state.lane(root).state, "approved")
  assert.equal(state.humanReviewSettings(root).intervention.resolution.summary, "Keep scope")
})
