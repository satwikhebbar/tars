import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

export function openCodeDatabasePath(env = process.env) {
  return join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "opencode.db")
}

/** Native compaction requests and their corresponding completed summary turns. */
export function readOpenCodeCompactions({ sessionId, databasePath = openCodeDatabasePath() }) {
  const db = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const rows = db.prepare(`SELECT m.id, m.data FROM message m JOIN part p ON p.message_id = m.id
      WHERE m.session_id = ? AND json_extract(p.data, '$.type') = 'compaction'`).all(sessionId)
    const summaries = db.prepare("SELECT data FROM message WHERE session_id = ? AND json_extract(data, '$.summary') = 1").all(sessionId)
      .map((row) => JSON.parse(row.data))
    return rows.map((row) => {
      const matches = summaries.filter((summary) => summary.parentID === row.id)
      if (matches.length > 1) return { id: row.id, status: "ambiguous" }
      const summary = matches[0]
      return { id: row.id, status: !summary?.time?.completed ? "pending" : summary.error || summary.finish !== "stop" ? "failed" : "completed" }
    })
  } finally { db.close() }
}
