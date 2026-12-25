import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { StateStore } from "../lib/state.mjs"
import { closeCloveLane, recoverLane, startLane, worktreeForIssue } from "../lib/lane.mjs"
import { CloveClient } from "../lib/clove.mjs"

const roles = { author: { key: "codex", tool: "codex" }, reviewer: { key: "codex", tool: "codex" } }

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "tars-clove-test-"))
  const state = new StateStore(join(directory, "state.sqlite"))
  await state.open()
  const owner = { repo: directory, path: join(directory, "missing-mount"), name: "example", branch: "issue-7-test", phase: "provisioning" }
  let failRemoval = false
  const clove = {
    prepare: async () => owner,
    create: async () => { assert.equal(state.cloveWorkspace(owner.path).branch, owner.branch); assert.equal(state.lanes().length, 0) },
    mount: async () => {},
    remove: async () => { if (failRemoval) throw new Error("mount busy") },
    setBusy: (value) => { failRemoval = value },
  }
  const sessions = []
  const events = []
  const aoe = {
    addSession: async (path, tool, title, options) => { assert.equal(options.start, false); const session = { id: `s${sessions.length + 1}`, path, tool }; sessions.push(session); return session },
    startSession: async (id) => { assert.ok(state.lane(owner.path).authorSessionId); events.push(`start:${id}`) },
    moveSessionToGroup: async () => {},
    send: async () => {},
    listSessions: async () => [...sessions],
    removeSession: async (id, options) => { assert.equal(options.deleteWorktree, undefined); sessions.splice(sessions.findIndex((s) => s.id === id), 1); events.push(`remove:${id}`) },
    deleteGroup: async () => {},
    runtimeSessions: async () => sessions.map((s) => ({ session: s.id, substrate: "tmux", state: "dead" })),
  }
  const options = { aoe, state, clove, repoPath: directory, issue: { number: 7, url: "https://github.com/test/repo/issues/7" }, branch: owner.branch, worktreeName: owner.name, maxRounds: 5, openingPrompt: "test", roles, validateModels: async () => {} }
  return { state, owner, clove, aoe, sessions, events, options }
}

test("Clove ownership is durable before creation and sessions attach without owning the worktree", async () => {
  const f = await fixture()
  try {
    await startLane(f.options)
    assert.equal(f.state.cloveWorkspace(f.owner.path).phase, "ready")
    assert.equal(f.state.lane(f.owner.path).state, "watching")
    assert.equal(worktreeForIssue(f.state, 7), f.owner.path)
    assert.deepEqual(f.events, ["start:s1", "start:s2"])
    f.state.saveLane({ ...f.state.lane(f.owner.path), state: "approved" })
    await closeCloveLane({ ...f, worktreePath: f.owner.path, lane: f.state.lane(f.owner.path), owner: f.state.cloveWorkspace(f.owner.path) })
    assert.equal(f.state.lane(f.owner.path), null)
    assert.equal(f.state.cloveWorkspace(f.owner.path), null)
  } finally { f.state.close() }
})

test("failed startup and blocked removal retain a discoverable partial lane for retry", async () => {
  const f = await fixture()
  try {
    f.clove.setBusy(true)
    await assert.rejects(() => startLane({ ...f.options, provision: async () => { throw new Error("setup failed") } }), /cleanup is pending.*mount busy/s)
    assert.equal(f.state.lanes().length, 0)
    assert.equal(worktreeForIssue(f.state, 7), f.owner.path)
    assert.equal(f.state.cloveWorkspace(f.owner.path).phase, "closing")
    f.state.close()
    await f.state.open()
    f.clove.setBusy(false)
    await closeCloveLane({ ...f, worktreePath: f.owner.path, lane: f.state.lane(f.owner.path), owner: f.state.cloveWorkspace(f.owner.path), force: true })
    assert.equal(f.state.lane(f.owner.path), null)
  } finally { f.state.close() }
})

test("unrelated sessions prevent Clove cleanup", async () => {
  const f = await fixture()
  try {
    await startLane(f.options)
    f.sessions.push({ id: "external", path: f.owner.path, tool: "codex" })
    await assert.rejects(() => closeCloveLane({ ...f, worktreePath: f.owner.path, lane: f.state.lane(f.owner.path), owner: f.state.cloveWorkspace(f.owner.path), force: true }), /unrelated AoE/)
    assert.ok(f.state.lane(f.owner.path))
  } finally { f.state.close() }
})

test("an uncertain Clove creation remains visible until explicitly reconciled", async () => {
  const f = await fixture()
  try {
    f.clove.create = async () => { throw new Error("creation interrupted") }
    await assert.rejects(() => startLane(f.options), /creation may be incomplete/)
    assert.equal(f.state.cloveWorkspace(f.owner.path).phase, "creation-uncertain")
    assert.equal(worktreeForIssue(f.state, 7), f.owner.path)
    await closeCloveLane({ ...f, worktreePath: f.owner.path, lane: f.state.lane(f.owner.path), owner: f.state.cloveWorkspace(f.owner.path), force: true })
    assert.equal(f.state.lane(f.owner.path), null)
  } finally { f.state.close() }
})

test("an unrecorded session after interrupted attachment blocks automatic cleanup", async () => {
  const f = await fixture()
  try {
    f.aoe.addSession = async (path, tool) => {
      f.sessions.push({ id: "orphan", path, tool })
      throw new Error("interrupted attachment")
    }
    await assert.rejects(() => startLane(f.options), /cleanup is pending.*unrelated AoE/s)
    assert.ok(f.state.cloveWorkspace(f.owner.path))
    assert.equal(f.sessions.length, 1)
    assert.equal(f.state.lanes().length, 0)
  } finally { f.state.close() }
})

test("session recovery remounts a Clove workspace without dispatching a task", async () => {
  const f = await fixture()
  try {
    await startLane(f.options)
    let mounts = 0
    f.clove.mount = async () => { mounts += 1 }
    const result = await recoverLane({ ...f, worktreePath: f.owner.path, role: "author" })
    assert.equal(result.started, true)
    assert.equal(result.sessionId, "s1")
    assert.equal(mounts, 1)
  } finally { f.state.close() }
})

test("Clove lane refuses to close while an owned session is in AoE trash", async () => {
  const f = await fixture()
  try {
    await startLane(f.options)
    f.aoe.listTrashedSessionIds = async () => new Set(["s1"])
    await assert.rejects(() => closeCloveLane({ ...f, worktreePath: f.owner.path, lane: f.state.lane(f.owner.path), owner: f.state.cloveWorkspace(f.owner.path), force: true }), /in trash/)
    assert.equal(f.sessions.length, 2)
  } finally { f.state.close() }
})

test("a retried forced close rechecks any session that survived an earlier failure", async () => {
  const f = await fixture()
  try {
    await startLane(f.options)
    f.aoe.removeSession = async () => { throw new Error("AoE unavailable") }
    await assert.rejects(() => closeCloveLane({ ...f, worktreePath: f.owner.path, lane: f.state.lane(f.owner.path), owner: f.state.cloveWorkspace(f.owner.path), force: true }), /AoE unavailable/)
    assert.equal(f.state.cloveWorkspace(f.owner.path).phase, "closing")
    f.aoe.runtimeSessions = async () => f.sessions.map((s) => ({ session: s.id, substrate: "tmux", state: "running" }))
    await assert.rejects(() => closeCloveLane({ ...f, worktreePath: f.owner.path, lane: f.state.lane(f.owner.path), owner: f.state.cloveWorkspace(f.owner.path), force: true }), /stop both registered/)
  } finally { f.state.close() }
})

test("Clove removal rejects a replaced workspace identity", async () => {
  const client = new CloveClient(async () => ({ stdout: JSON.stringify([{ name: "lane", path: "/different", branch: "branch" }]) }))
  await assert.rejects(() => client.remove({ repo: "/repo", name: "lane", path: "/expected", branch: "branch" }), /identity changed/)
})

test("Clove removal retains ownership while the local branch remains", async () => {
  let removed = false
  const owner = { repo: "/repo", name: "lane", path: "/lane", branch: "issue-7" }
  const run = async (command, args) => {
    if (command === "clove" && args.includes("list")) return { stdout: JSON.stringify(removed ? [] : [{ name: owner.name, path: owner.path, branch: owner.branch, mounted: true }]) }
    if (command === "clove" && args.includes("remove")) { removed = true; return { stdout: "{}" } }
    if (command === "git" && args.includes("worktree")) return { stdout: "" }
    if (command === "git" && args.includes("for-each-ref")) return { stdout: "refs/heads/issue-7\n" }
    throw new Error(`Unexpected command ${command} ${args.join(" ")}`)
  }
  await assert.rejects(() => new CloveClient(run).remove(owner), /retained branch.*unpushed work/)
})

test("forced dirty Clove removal refuses processes before force-unmount is possible", async () => {
  const owner = { repo: "/repo", name: "lane", path: "/lane", branch: "issue-7" }
  let removed = false
  const run = async (command, args) => {
    if (command === "clove" && args.includes("list")) return { stdout: JSON.stringify([{ name: owner.name, path: owner.path, branch: owner.branch, mounted: true }]) }
    if (command === "git" && args.includes("status")) return { stdout: " M important-file\n" }
    if (command === "clove" && args.includes("ps")) return { stdout: JSON.stringify({ lane: [{ pid: 123 }] }) }
    if (command === "clove" && args.includes("remove")) { removed = true; return { stdout: "{}" } }
    throw new Error(`Unexpected command ${command} ${args.join(" ")}`)
  }
  await assert.rejects(() => new CloveClient(run).remove(owner, { force: true }), /Processes still use/)
  assert.equal(removed, false)
})

test("Clove reports JSON errors from stdout", async () => {
  const run = async () => { const error = new Error("command failed"); error.stdout = JSON.stringify({ error: "bad path" }); throw error }
  await assert.rejects(() => new CloveClient(run).list("/repo"), /Clove list failed: bad path/)
})

test("a Clove clone with failed setup steps is not considered ready", async () => {
  const client = new CloveClient(async () => ({ stdout: JSON.stringify({ failed_steps: ["pnpm"] }) }))
  await assert.rejects(() => client.create({ repo: "/repo", name: "lane", path: "/lane", branch: "branch" }), /setup failed.*pnpm/)
})
