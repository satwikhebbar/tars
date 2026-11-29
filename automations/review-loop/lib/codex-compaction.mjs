import { spawn } from "node:child_process"
import { createInterface } from "node:readline"

/** Query persisted Codex history without resuming or taking ownership of its writer. */
export async function readCodexCompactions({ threadId, worktreePath, command = "codex", timeoutMs = 10_000 }) {
  const child = spawn(command, ["app-server"], { cwd: worktreePath, stdio: ["pipe", "pipe", "pipe"] })
  const lines = createInterface({ input: child.stdout })
  const pending = new Map()
  let nextId = 0
  let failure
  const fail = (error) => {
    failure ??= error
    for (const request of pending.values()) request.reject(failure)
    pending.clear()
  }
  const timer = setTimeout(() => fail(new Error("Codex history request timed out")), timeoutMs)
  child.on("error", fail)
  child.stdin.on("error", fail)
  child.stderr.resume()
  child.on("exit", () => fail(new Error("Codex app-server exited during history request")))
  lines.on("line", (line) => {
    let message
    try { message = JSON.parse(line) } catch { fail(new Error("Invalid JSON from Codex app-server")); return }
    const request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id)
    if (message.error) request.reject(new Error(message.error.message ?? "Codex history request failed"))
    else request.resolve(message.result)
  })
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`)
  const request = (method, params) => {
    if (failure) return Promise.reject(failure)
    return new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      send({ id, method, params })
    })
  }
  try {
    await request("initialize", { clientInfo: { name: "tars", version: "1.0.0" }, capabilities: { experimentalApi: true } })
    send({ method: "initialized" })
    const { thread } = await request("thread/read", { threadId, includeTurns: false })
    if (thread?.id !== threadId || thread.cwd !== worktreePath) throw new Error("Codex thread identity or working directory does not match the lane")
    const compactions = []
    const cursors = new Set()
    let cursor = null
    do {
      const page = await request("thread/turns/list", { threadId, cursor, limit: 100, sortDirection: "desc", itemsView: "full" })
      if (!Array.isArray(page?.data)) throw new Error("Invalid Codex thread history")
      for (const turn of page.data) {
        for (const item of turn.items ?? []) {
          if (item.type !== "contextCompaction") continue
          if (!turn.id || !item.id) throw new Error("Codex compaction is missing its native identity")
          compactions.push({ id: `${turn.id}:${item.id}`, status: turn.status === "completed" && !turn.error ? "completed" : turn.status === "inProgress" ? "pending" : "failed" })
        }
      }
      cursor = page.nextCursor ?? null
      if (cursor && (typeof cursor !== "string" || cursors.has(cursor))) throw new Error("Invalid Codex thread history pagination")
      cursors.add(cursor)
    } while (cursor)
    return compactions
  } finally {
    clearTimeout(timer)
    lines.close()
    child.stdin.destroy()
    child.kill("SIGKILL")
  }
}
