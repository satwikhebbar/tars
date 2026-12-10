import { randomUUID } from "node:crypto"
import { link, mkdir, open, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

// Files in this queue are written by the lane author, which may not be able to
// write the coordinator's database. A complete event is published atomically.
export async function publishInterventionEvent(worktreePath, event) {
  validateInterventionEvent(event)
  const directory = join(worktreePath, ".agent-handoff", "human-intervention")
  await mkdir(directory, { recursive: true })
  const name = `${event.id}.json`
  const temporary = join(directory, `.${name}.${randomUUID()}.tmp`)
  try {
    const file = await open(temporary, "wx", 0o600)
    try {
      await file.writeFile(`${JSON.stringify(event)}\n`)
      await file.sync()
    } finally { await file.close() }
    await link(temporary, join(directory, name))
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error })
  }
  return join(directory, name)
}

export function validateInterventionEvent(event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error("Invalid intervention event")
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(event.id ?? "")) throw new Error("Invalid event ID")
  if (!["request", "resolve", "notification-recovery"].includes(event.action)) throw new Error("Invalid intervention action")
  if (!Number.isFinite(Date.parse(event.createdAt))) throw new Error("Invalid intervention timestamp")
  if (event.action === "request") {
    if (!["input", "implementation-review"].includes(event.kind)) throw new Error("Invalid intervention kind")
    if (typeof event.reason !== "string" || !event.reason.trim() || event.reason.length > 4000) throw new Error("Intervention reason must contain 1–4000 characters")
    if (event.kind === "implementation-review" && (typeof event.criterion !== "string" || !event.criterion.trim())) throw new Error("Implementation review requires a criterion")
    if (event.contextUrl !== undefined) {
      let url
      try { url = new URL(event.contextUrl) } catch { throw new Error("Invalid context URL") }
      if (url.protocol !== "https:") throw new Error("Context URL must use HTTPS")
    }
  } else if (event.action === "notification-recovery") {
    if (!event.requestId || !["sent", "retry"].includes(event.outcome)) throw new Error("Notification recovery requires a request ID and outcome sent or retry")
  } else {
    if (typeof event.requestId !== "string" || !event.requestId.trim()) throw new Error("Resolution requires a request ID")
    if (!["intervened", "approved", "feedback"].includes(event.outcome)) throw new Error("Invalid intervention outcome")
    if (event.summary !== undefined && (typeof event.summary !== "string" || event.summary.length > 4000)) throw new Error("Intervention summary must contain at most 4000 characters")
    if (event.outcome === "approved" && (typeof event.excerpt !== "string" || !event.excerpt.trim() || [...event.excerpt].length > 280)) throw new Error("Approval excerpt must contain 1–280 characters")
    if (event.outcome === "feedback" && (typeof event.feedback !== "string" || !event.feedback.trim() || event.feedback.length > 4000)) throw new Error("Feedback must contain 1–4000 characters")
    if (event.outcome !== "intervened" && (!event.planCommit || !event.verdictId)) throw new Error("Plan decision requires its plan commit and verdict ID")
    if (event.timestamp !== undefined && !Number.isFinite(Date.parse(event.timestamp))) throw new Error("Invalid message timestamp")
  }
}

export async function readInterventionEvents(worktreePath) {
  const directory = join(worktreePath, ".agent-handoff", "human-intervention")
  let files
  try { files = await readdir(directory) } catch (error) {
    if (error.code === "ENOENT") return []
    throw error
  }
  const events = []
  for (const name of files.filter(name => /^[0-9a-f-]+\.json$/.test(name)).sort()) {
    const event = JSON.parse(await readFile(join(directory, name), "utf8"))
    validateInterventionEvent(event)
    if (`${event.id}.json` !== name) throw new Error(`Intervention event ID does not match ${name}`)
    events.push(event)
  }
  return events.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
}

export async function writeInterventionSnapshot(worktreePath, snapshot) {
  const directory = join(worktreePath, ".agent-handoff", "human-intervention")
  await mkdir(directory, { recursive: true })
  const path = join(directory, "current.json")
  const contents = `${JSON.stringify(snapshot)}\n`
  if (await readFile(path, "utf8").catch(error => { if (error.code === "ENOENT") return null; throw error }) === contents) return
  const temporary = join(directory, `.${randomUUID()}.tmp`)
  try { await writeFile(temporary, contents, { flag: "wx", mode: 0o600 }); await rename(temporary, path) }
  finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error }) }
}

export async function readInterventionSnapshot(worktreePath) {
  const path = join(worktreePath, ".agent-handoff", "human-intervention", "current.json")
  try { return JSON.parse(await readFile(path, "utf8")) }
  catch (error) { if (error.code === "ENOENT") return null; throw error }
}
