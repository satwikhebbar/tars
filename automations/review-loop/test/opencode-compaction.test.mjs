import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { readOpenCodeCompactions } from "../lib/opencode-compaction.mjs"

test("correlates compaction summaries with one native session", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tars-native-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const databasePath = join(dir, "opencode.db")
  const db = new DatabaseSync(databasePath)
  db.exec("CREATE TABLE session(id TEXT, directory TEXT); CREATE TABLE message(id TEXT, session_id TEXT, data TEXT); CREATE TABLE part(message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);")
  db.prepare("INSERT INTO session VALUES (?, ?)").run("ses_a", "/worktree")
  const part = db.prepare("INSERT INTO part VALUES (?, ?, ?, ?)")
  part.run("shell", "ses_a", 100, JSON.stringify({ type: "tool", tool: "bash", state: { status: "completed", input: { command: "printf tars_marker" }, output: "tars_marker" } }))
  const message = db.prepare("INSERT INTO message VALUES (?, ?, ?)")
  message.run("request", "ses_a", JSON.stringify({ role: "user" }))
  part.run("request", "ses_a", 200, JSON.stringify({ type: "compaction", auto: false }))
  message.run("summary", "ses_a", JSON.stringify({ summary: true, parentID: "request", time: { completed: 300 }, finish: "stop" }))
  db.close()
  assert.deepEqual(readOpenCodeCompactions({ sessionId: "ses_a", databasePath }), [{ id: "request", status: "completed" }])
})

test("does not confuse pending, failed, or ambiguous summaries with completed compaction", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tars-native-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const databasePath = join(dir, "opencode.db")
  const db = new DatabaseSync(databasePath)
  db.exec("CREATE TABLE message(id TEXT, session_id TEXT, data TEXT); CREATE TABLE part(message_id TEXT, session_id TEXT, data TEXT);")
  const message = db.prepare("INSERT INTO message VALUES (?, ?, ?)")
  const part = db.prepare("INSERT INTO part VALUES (?, ?, ?)")
  for (const id of ["pending", "failed", "ambiguous"]) {
    message.run(id, "ses_a", "{}")
    part.run(id, "ses_a", JSON.stringify({ type: "compaction" }))
  }
  message.run("failure", "ses_a", JSON.stringify({ summary: true, parentID: "failed", time: { completed: 300 }, error: { name: "error" } }))
  for (const id of ["one", "two"]) message.run(id, "ses_a", JSON.stringify({ summary: true, parentID: "ambiguous", time: { completed: 300 }, finish: "stop" }))
  db.close()
  assert.deepEqual(readOpenCodeCompactions({ sessionId: "ses_a", databasePath }).map(({ id, status }) => [id, status]), [
    ["pending", "pending"], ["failed", "failed"], ["ambiguous", "ambiguous"],
  ])
})
