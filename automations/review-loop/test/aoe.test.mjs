import assert from "node:assert/strict"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { AoeClient, agentLabelFromCapture, createPair, discoverPair, findActiveWorktreeSession, groupForWorktree, parseTrashedSessionIds, validatePair, waitForSessionReady } from "../lib/aoe.mjs"

const WORKTREE = "/tmp/kipp-review"

test("uses mutually exclusive AoE command flags for captured OpenCode and Codex sessions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tars-aoe-args-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const command = join(root, "aoe-fixture")
  const log = join(root, "args.jsonl")
  await writeFile(command, `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n")\n`)
  await chmod(command, 0o755)
  const makeClient = (tool) => {
    const client = new AoeClient(command)
    let calls = 0
    client.listSessions = async () => ++calls === 1 ? [] : [{ id: `${tool}-new`, path: WORKTREE, tool }]
    client.startSession = async () => {}
    return client
  }
  const attach = "opencode attach http://127.0.0.1:4188 --session ses_native1"
  await makeClient("opencode").addSession(WORKTREE, "opencode", "Reviewer", { command: attach, group: "TARS/test" })
  await makeClient("codex").addSession(WORKTREE, "codex", "Reviewer", { command: "env CODEX_ROLLOUT_TRACE_ROOT='/tmp/traces' codex" })
  await makeClient("opencode").attachWorktreeSession("/repo", "issue/1", "Author", attach, { group: "TARS/test" })
  const calls = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual(calls[0], ["add", WORKTREE, "--cmd", attach, "--title", "Reviewer", "--group", "TARS/test"])
  assert.deepEqual(calls[1], ["add", WORKTREE, "--tool", "codex", "--title", "Reviewer", "--cmd-override", "env CODEX_ROLLOUT_TRACE_ROOT='/tmp/traces' codex"])
  assert.deepEqual(calls[2], ["add", "/repo", "--worktree", "issue/1", "--cmd", attach, "--title", "Author", "--group", "TARS/test"])
})

test("discovers exactly one pair from the requested worktree", async () => {
  const pair = await discoverPair(new ListAoe(sessions()), WORKTREE)
  assert.deepEqual(pair, { opencodeSessionId: "open-1", codexSessionId: "codex-1" })
})

test("explicit pair registration rejects a session from another worktree", async () => {
  const client = new ListAoe([...sessions(), { id: "codex-other", path: "/tmp/other", tool: "codex" }])
  await assert.rejects(
    () => validatePair(client, WORKTREE, { opencodeSessionId: "open-1", codexSessionId: "codex-other" }),
    /not a Codex session/,
  )
})

test("creates a pair only when discovery finds none", async () => {
  const client = new CreateAoe()
  const pair = await createPair(client, WORKTREE)
  assert.deepEqual(pair, { opencodeSessionId: "new-open", codexSessionId: "new-codex" })
  assert.equal(client.added.length, 2)
  assert.deepEqual(client.added.map((entry) => entry.options), [
    { extraArgs: [], group: groupForWorktree(WORKTREE) },
    { extraArgs: [], group: groupForWorktree(WORKTREE) },
  ])
})

test("derives a stable TARS group from a worktree path", () => {
  const first = groupForWorktree("/repo-worktrees/issue-44-add-calendar-export")
  assert.match(first, /^TARS\/issue-44-add-calendar-export-[0-9a-f]{10}$/)
  assert.equal(groupForWorktree("/repo-worktrees/issue-44-add-calendar-export/"), first)
  assert.notEqual(first, groupForWorktree("/other-worktrees/issue-44-add-calendar-export"))
  assert.match(groupForWorktree("/"), /^TARS\/worktree-[0-9a-f]{10}$/)
})

test("requires explicit bindings when author and reviewer use the same harness", async () => {
  const roles = { author: { tool: "claude", displayName: "Claude" }, reviewer: { tool: "claude", displayName: "Claude" } }
  const client = new ListAoe([{ id: "author", path: WORKTREE, tool: "claude" }, { id: "reviewer", path: WORKTREE, tool: "claude" }])
  await assert.rejects(() => discoverPair(client, WORKTREE, roles), /supply explicit --author-session/)
  assert.deepEqual(await validatePair(client, WORKTREE, { authorSessionId: "author", reviewerSessionId: "reviewer" }, roles), { authorSessionId: "author", reviewerSessionId: "reviewer" })
})

test("waits for visible terminal content before treating a new session as ready", async () => {
  const captures = [{ content: "" }, { content: "OpenCode is ready" }]
  const waits = []
  await waitForSessionReady({ captureSession: async () => captures.shift() }, "open-1", {
    pollIntervalMs: 1,
    sleep: async (milliseconds) => waits.push(milliseconds),
  })
  assert.deepEqual(waits, [1, 500])
})

test("does not reuse a trashed worktree session", () => {
  const session = findActiveWorktreeSession([
    { id: "trashed", tool: "codex", path: "/repo-worktrees/.aoe-trash/trashed", worktree: { branch: "issue/3", main_repo_path: "/repo/" } },
    { id: "live", tool: "codex", path: "/repo-worktrees/issue-3", worktree: { branch: "issue/3", main_repo_path: "/repo/" } },
  ], "/repo", "issue/3", "codex")
  assert.equal(session.id, "live")
  assert.equal(findActiveWorktreeSession([
    { id: "trashed", tool: "codex", path: "/repo-worktrees/.aoe-trash/trashed", worktree: { branch: "issue/3", main_repo_path: "/repo/" } },
  ], "/repo", "issue/3", "codex"), undefined)
})

test("parses only AoE trash session IDs", () => {
  const ids = parseTrashedSessionIds("Trashed sessions:\n  e874feb8d3c44b59  Issue 1 author\n  f8acc4ad5e1f4902  Issue 1 reviewer\n")
  assert.deepEqual([...ids], ["e874feb8d3c44b59", "f8acc4ad5e1f4902"])
})

test("reads the selected OpenCode agent from the terminal footer", () => {
  assert.equal(agentLabelFromCapture("old output\n  Tars-Plan · DeepSeek V4 Flash\n"), "tars-plan")
  assert.equal(agentLabelFromCapture("old output\n  Build · DeepSeek V4 Flash\n"), "build")
  assert.equal(agentLabelFromCapture("  ┃  Tars-Plan · DeepSeek V4 Flash\n"), "tars-plan")
})

test("waits for a fresh Codex model confirmation in the requested session", async () => {
  const client = new AoeClient()
  const prior = "  • Model changed to gpt-6-luna medium for this session only"
  const captures = [prior, prior, `${prior}\n${prior}`]
  client.captureSession = async (id) => {
    assert.equal(id, "author")
    return { content: captures.shift() }
  }
  client.send = async (...args) => {
    assert.deepEqual(args, ["author", "/model gpt-6-luna", { noRevive: true }])
  }
  await client.switchModel("author", "gpt-6-luna", { attempts: 2, pollIntervalMs: 0 })
  assert.equal(captures.length, 0)
  client.captureSession = async () => ({ content: prior })
  await assert.rejects(client.switchModel("author", "gpt-6-luna", { attempts: 1, pollIntervalMs: 0 }), /did not confirm/)
})

test("reads only a fresh Codex status session ID", async () => {
  const client = new AoeClient()
  const prior = "Session: 01a21bee-b5da-7ac1-a736-ab3ac2c7ff3b"
  const next = "Session: 01a21bee-b5da-7ac1-a736-ab3ac2c7ff3c"
  const captures = [prior, prior, `${prior}\n/status\n${next}`]
  client.captureSession = async () => ({ content: captures.shift() })
  client.send = async (...args) => assert.deepEqual(args, ["reviewer", "/status", { noRevive: true }])
  assert.equal(await client.codexThreadId("reviewer", { attempts: 2, pollIntervalMs: 0 }), "01a21bee-b5da-7ac1-a736-ab3ac2c7ff3c")
  client.captureSession = async () => ({ content: prior })
  await assert.rejects(client.codexThreadId("reviewer", { attempts: 1, pollIntervalMs: 0 }), /fresh/)
})

test("leaves a Codex author in Default or switches from Plan and confirms the same thread", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tars-codex-tmux-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const command = join(root, "tmux")
  const log = join(root, "calls")
  await writeFile(command, `#!${process.execPath}
const fs = require("node:fs")
const args = process.argv.slice(2)
if (args[0] === "list-panes") process.stdout.write("aoe_12345678\\t%12\\n")
else fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n")
`)
  await chmod(command, 0o755)
  const client = new AoeClient("aoe", command)
  const session = "1234567890abcdef"
  const status = (mode, threadId = "thread") => ({ mode, threadId })
  const results = [status("Default"), status("Plan"), status("Default"), status("Plan", "wrong")]
  client.codexStatus = async () => results.shift()
  await client.ensureCodexDefaultMode(session, "thread")
  await client.ensureCodexDefaultMode(session, "thread")
  await assert.rejects(client.ensureCodexDefaultMode(session, "thread"), /thread changed/)
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n").map(JSON.parse), [["send-keys", "-t", "%12", "BTab"]])
})

test("cycles the live OpenCode session until the requested primary agent is visible", async () => {
  const client = new SwitchAoe(["Tars-Plan · model", "Build · model"])
  await client.switchAgent("session-1", "build", { pollIntervalMs: 0 })
  assert.deepEqual(client.keys, ["Tab"])
})

test("invokes the OpenCode compaction shortcut as a single key sequence", async () => {
  const client = new AoeClient()
  const calls = []
  client.sendKey = async (...args) => calls.push(args)
  await client.compactOpenCode("author")
  assert.deepEqual(calls, [["author", "C-x", "c"]])
})

test("targets the unique AoE pane even when OpenCode is running under a shell wrapper", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tars-tmux-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const command = join(root, "tmux")
  const log = join(root, "calls")
  await writeFile(command, `#!${process.execPath}\nconst fs = require("node:fs")\nconst args = process.argv.slice(2)\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n")\nif (args[0] === "list-panes") process.stdout.write("aoe_12345678\\t%12\\nother_87654321\\t%13\\n")\n`)
  await chmod(command, 0o755)
  const client = new AoeClient("aoe", command)
  client.captureSession = async () => ({ content: "Tars-Plan · model" })
  await client.sendKey("1234567890abcdef", "Tab")
  const calls = (await readFile(log, "utf8")).trim().split("\n").map(JSON.parse)
  assert.deepEqual(calls[1], ["send-keys", "-t", "%12", "Tab"])
})

test("refuses to send keys when pane selection or the OpenCode footer is ambiguous", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tars-tmux-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const command = join(root, "tmux")
  await writeFile(command, `#!${process.execPath}\nprocess.stdout.write("aoe_12345678\\t%12\\naoe_12345678\\t%13\\n")\n`)
  await chmod(command, 0o755)
  const client = new AoeClient("aoe", command)
  await assert.rejects(client.sendKey("1234567890abcdef", "Tab"), /found 2/)
  await writeFile(command, `#!${process.execPath}\nprocess.stdout.write("aoe_12345678\\t%12\\n")\n`)
  client.captureSession = async () => ({ content: "zsh prompt" })
  await assert.rejects(client.sendKey("1234567890abcdef", "Tab"), /Could not verify/)
})

function sessions() {
  return [
    { id: "open-1", path: WORKTREE, tool: "opencode" },
    { id: "codex-1", path: WORKTREE, tool: "codex" },
    { id: "open-other", path: "/tmp/other", tool: "opencode" },
  ]
}

class ListAoe {
  constructor(sessionList) {
    this.sessionList = sessionList
  }

  async listSessions() {
    return this.sessionList
  }
}

class CreateAoe extends ListAoe {
  constructor() {
    super([])
    this.added = []
  }

  async addSession(path, tool, title, options) {
    this.added.push({ path, tool, title, options })
    this.sessionList.push({ id: tool === "opencode" ? "new-open" : "new-codex", path, tool })
  }
}

class SwitchAoe extends AoeClient {
  constructor(footers) {
    super()
    this.footers = footers
    this.keys = []
  }

  async captureSession() {
    return { content: this.footers.shift() }
  }

  async sendKey(_sessionId, key) {
    this.keys.push(key)
  }
}
