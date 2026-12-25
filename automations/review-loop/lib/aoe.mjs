import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

/** Adapter around AoE's documented CLI, isolated for testability. */
export class AoeClient {
  constructor(command = "aoe", tmuxCommand = "tmux") {
    this.command = command
    this.tmuxCommand = tmuxCommand
  }

  async listSessions() {
    const { stdout } = await execFileAsync(this.command, ["list", "--json"])
    return JSON.parse(stdout)
  }

  /** Returns session IDs retained in AoE's trash, independent of stale paths in `list --json`. */
  async listTrashedSessionIds() {
    const { stdout } = await execFileAsync(this.command, ["session", "list-trash"])
    return parseTrashedSessionIds(stdout)
  }

  async runningSessions() {
    const { stdout } = await execFileAsync(this.command, ["ps", "--json"])
    return JSON.parse(stdout)
  }

  async runtimeSessions({ includeDead = false } = {}) {
    const args = ["ps", "--json"]
    if (includeDead) args.push("--dead")
    const { stdout } = await execFileAsync(this.command, args)
    return JSON.parse(stdout)
  }

  async send(sessionId, message, { noRevive = false } = {}) {
    await execFileAsync(this.command, ["send", ...(noRevive ? ["--no-revive"] : []), sessionId, message])
  }

  async switchModel(sessionId, model, { attempts = 20, pollIntervalMs = 250 } = {}) {
    const before = codexModelChanges((await this.captureSession(sessionId)).content).filter((id) => id === model).length
    await this.send(sessionId, `/model ${model}`, { noRevive: true })
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      await delay(pollIntervalMs)
      const changes = codexModelChanges((await this.captureSession(sessionId)).content)
      if (changes.at(-1) === model && changes.filter((id) => id === model).length > before) return
    }
    throw new Error(`Codex session ${sessionId} did not confirm the switch to ${model}. Check the session and use a Codex CLI that supports /model <model>.`)
  }

  async switchAgent(sessionId, agent, { attempts = 8, pollIntervalMs = 250 } = {}) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const capture = await this.captureSession(sessionId)
      if (agentLabelFromCapture(capture.content) === agent) return
      await this.sendKey(sessionId, "Tab")
      await delay(pollIntervalMs)
    }
    const capture = await this.captureSession(sessionId)
    throw new Error(`OpenCode session ${sessionId} did not switch to the ${agent} agent (current: ${agentLabelFromCapture(capture.content) ?? "unknown"}).`)
  }

  async compactOpenCode(sessionId) {
    await this.sendKey(sessionId, "C-x", "c")
  }

  async codexThreadId(sessionId, { attempts = 20, pollIntervalMs = 250 } = {}) {
    return (await this.codexStatus(sessionId, { attempts, pollIntervalMs })).threadId
  }

  async codexStatus(sessionId, { attempts = 20, pollIntervalMs = 250 } = {}) {
    const before = (await this.captureSession(sessionId, 200)).content ?? ""
    await this.send(sessionId, "/status", { noRevive: true })
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      await delay(pollIntervalMs)
      const after = (await this.captureSession(sessionId, 200)).content ?? ""
      const command = [...after.matchAll(/^[ \t]*\/status[ \t]*$/gm)].at(-1)
      const output = command ? after.slice(command.index) : ""
      const ids = codexStatusIds(output)
      if (after !== before && ids.length === 1) {
        const mode = output.match(/^\s*Collaboration mode:\s*(\S+)[ \t]*$/m)?.[1]
        return { threadId: ids[0], mode }
      }
    }
    throw new Error(`Codex session ${sessionId} did not display a fresh, unambiguous /status session ID.`)
  }

  async ensureCodexDefaultMode(sessionId, threadId) {
    const status = await this.codexStatus(sessionId)
    if (status.threadId !== threadId) throw new Error("Codex author thread changed during plan approval")
    if (status.mode === "Default") return
    if (status.mode !== "Plan") throw new Error("Could not verify the Codex collaboration mode")
    const paneId = await this.sessionPane(sessionId)
    await execFileAsync(this.tmuxCommand, ["send-keys", "-t", paneId, "BTab"])
    const updated = await this.codexStatus(sessionId)
    if (updated.threadId !== threadId || updated.mode !== "Default") throw new Error("Codex did not confirm Default mode in the planning thread")
  }

  async sendKey(sessionId, ...keys) {
    const paneId = await this.openCodePane(sessionId)
    await execFileAsync(this.tmuxCommand, ["send-keys", "-t", paneId, ...keys])
  }

  async openCodePane(sessionId) {
    const paneId = await this.sessionPane(sessionId)
    const capture = await this.captureSession(sessionId)
    if (!agentLabelFromCapture(capture.content)) throw new Error(`Could not verify the OpenCode agent in AoE session ${sessionId}.`)
    return paneId
  }

  async sessionPane(sessionId) {
    const { stdout } = await execFileAsync(this.tmuxCommand, [
      "list-panes",
      "-a",
      "-F",
      "#{session_name}\t#{pane_id}",
    ])
    const suffix = `_${sessionId.slice(0, 8)}`
    const panes = stdout
      .split("\n")
      .map((line) => line.split("\t"))
      .filter(([sessionName, paneId]) => sessionName?.endsWith(suffix) && /^%\d+$/.test(paneId ?? ""))
    // AoE can keep a shell wrapper as pane_current_command while OpenCode is
    // its foreground child. Never guess when the AoE session has multiple panes.
    if (panes.length !== 1) throw new Error(`Expected one tmux pane for AoE session ${sessionId}; found ${panes.length}.`)
    return panes[0][1]
  }

  async removeSession(sessionId, { deleteWorktree = false, deleteBranch = false, force = false, purge = false } = {}) {
    const args = ["remove", sessionId]
    if (deleteWorktree) args.push("--delete-worktree")
    if (deleteBranch) args.push("--delete-branch")
    if (force) args.push("--force")
    if (purge) args.push("--purge")
    await execFileAsync(this.command, args)
  }

  async addSession(worktreePath, tool, title, { extraArgs = [], group, command, start = true } = {}) {
    const before = await this.listSessions()
    const args = ["add", worktreePath, ...(command?.startsWith("opencode attach ") ? ["--cmd", command] : ["--tool", tool]), "--title", title]
    if (extraArgs.length) args.push("--extra-args", extraArgs.join(" "))
    if (group) args.push("--group", group)
    // AoE recognizes an OpenCode attach command as OpenCode. Its --cmd and
    // --tool flags are mutually exclusive; Codex trace overrides use --tool.
    if (command && !command.startsWith("opencode attach ")) args.push("--cmd-override", command)
    await execFileAsync(this.command, args)
    const session = await this.findNewSession(before, tool)
    if (start) await this.startSession(session.id)
    return session
  }

  async createWorktreeSession(repoPath, branch, title, { tool = "opencode", extraArgs = [], group, command, start = true } = {}) {
    const before = await this.listSessions()
    const args = [
      "add",
      repoPath,
      "--tool",
      tool,
      "--title",
      title,
      "--worktree",
      branch,
      "--new-branch",
    ]
    if (group) args.push("--group", group)
    // AoE forwards this value to the OpenCode process when the session starts.
    // Keep it a single argument because AoE owns shell splitting at that boundary.
    if (extraArgs.length) args.push("--extra-args", extraArgs.join(" "))
    if (command) args.push("--cmd-override", command)
    await execFileAsync(this.command, args)
    const session = await this.findNewSession(before, tool)
    if (start) await this.startSession(session.id)
    return session
  }

  /** Adopts a worktree retained after its unstarted placeholder is removed. */
  async attachWorktreeSession(repoPath, branch, title, command, { group } = {}) {
    const before = await this.listSessions()
    const args = ["add", repoPath, "--worktree", branch, "--cmd", command, "--title", title]
    if (group) args.push("--group", group)
    await execFileAsync(this.command, args)
    const session = await this.findNewSession(before, "opencode")
    await this.startSession(session.id)
    return session
  }

  async moveSessionToGroup(sessionId, group) {
    await execFileAsync(this.command, ["group", "move", sessionId, group])
  }

  /** Removes a TARS lane group, returning its retained AoE trash records to the default group. */
  async deleteGroup(group) {
    try {
      await execFileAsync(this.command, ["group", "delete", group, "--force"])
    } catch (error) {
      if (String(error?.stderr ?? "").includes("Group not found:")) return false
      throw error
    }
    return true
  }

  async startSession(sessionId) {
    try {
      await execFileAsync(this.command, ["session", "start", sessionId])
    } catch (error) {
      if (String(error?.stderr ?? error?.message ?? "").includes("agent hook paths have not been acknowledged")) {
        throw new Error(
          "AoE has not acknowledged its agent hook paths on this machine. Capture does not need this acknowledgement, but AoE requires it to launch this harness. Open the AoE TUI, create a temporary Codex or OpenCode session, review the hook paths and commands in the acknowledgement dialog, accept, then remove the temporary session and retry the TARS lane start.",
          { cause: error },
        )
      }
      throw error
    }
    await waitForSessionReady(this, sessionId)
  }

  /** Restores an AoE session and its worktree from AoE's retained trash. */
  async restoreSession(sessionId) {
    await execFileAsync(this.command, ["session", "restore", sessionId])
  }

  async captureSession(sessionId, lines = 20) {
    const { stdout } = await execFileAsync(this.command, [
      "session",
      "capture",
      sessionId,
      "--lines",
      String(lines),
      "--strip-ansi",
      "--json",
    ])
    return JSON.parse(stdout)
  }

  async findNewSession(before, tool) {
    const priorIds = new Set(before.map((session) => session.id))
    const created = (await this.listSessions()).filter((session) => session.tool === tool && !priorIds.has(session.id))
    if (created.length !== 1)
      throw new Error(`Expected one newly-created ${tool} AoE session; found ${created.length}.`)
    return created[0]
  }
}

export function codexStatusIds(content = "") {
  return [...content.matchAll(/^\s*Session:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/gim)].map((match) => match[1])
}

function codexModelChanges(content = "") {
  return [...content.matchAll(/^\s*• Model changed to (\S+)/gm)].map((match) => match[1])
}

export function agentLabelFromCapture(content = "") {
  const matches = [...content.matchAll(/(?:^|\n)[ \t]*(?:┃[ \t]*)?([A-Za-z][A-Za-z0-9-]*)\s+·\s+/g)]
  const label = matches.at(-1)?.[1]
  return label?.toLowerCase().replaceAll(" ", "-")
}

export function parseTrashedSessionIds(output) {
  return new Set([...output.matchAll(/^\s*([a-f0-9]{16})\s+/gim)].map((match) => match[1]))
}

/**
 * Waits until AoE can read visible terminal content before sending an initial
 * prompt. `aoe session start` returns as soon as tmux exists, which can be
 * before an interactive agent has installed its input handler.
 */
export async function waitForSessionReady(client, sessionId, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30_000
  const pollIntervalMs = options.pollIntervalMs ?? 250
  const sleep = options.sleep ?? delay
  const startedAt = Date.now()
  let lastError

  while (Date.now() - startedAt < timeoutMs) {
    try {
      const capture = await client.captureSession(sessionId)
      if (capture.content?.trim()) {
        // Let the terminal UI finish installing its key handler after first paint.
        await sleep(500)
        return
      }
    } catch (error) {
      lastError = error
    }
    await sleep(pollIntervalMs)
  }

  const detail = lastError instanceof Error ? ` (${lastError.message})` : ""
  throw new Error(`AoE session ${sessionId} did not become ready within ${timeoutMs}ms${detail}`)
}

/** Returns the live AoE session for a managed worktree, never a trashed record. */
export function findActiveWorktreeSession(sessions, repoPath, branch, tool) {
  const normalizedRepoPath = `${repoPath.replace(/\/$/, "")}/`
  const matching = sessions.filter(
    (session) =>
      session.tool === tool &&
      session.worktree?.branch === branch &&
      session.worktree?.main_repo_path === normalizedRepoPath &&
      !session.path?.includes("/.aoe-trash/"),
  )
  if (matching.length > 1) throw new Error(`Found ${matching.length} existing ${tool} sessions for branch ${branch}.`)
  return matching[0]
}

/** Locates exactly one explicitly role-bound session pair in a worktree. */
export async function discoverPair(client, worktreePath, roles) {
  const legacyShape = !roles
  roles ??= { author: { tool: "opencode", displayName: "OpenCode" }, reviewer: { tool: "codex", displayName: "Codex" } }
  const sessions = await client.listSessions()
  const matching = sessions.filter((session) => session.path === worktreePath)
  if (roles.author.tool === roles.reviewer.tool) {
    throw new Error("Author and reviewer use the same harness; supply explicit --author-session and --reviewer-session.")
  }
  const author = matching.filter((session) => session.tool === roles.author.tool)
  const reviewer = matching.filter((session) => session.tool === roles.reviewer.tool)
  if (author.length !== 1 || reviewer.length !== 1) {
    throw new Error(
      `Expected exactly one ${roles.author.displayName} author and one ${roles.reviewer.displayName} reviewer AoE session for ${worktreePath}. Supply explicit --author-session and --reviewer-session when sessions are ambiguous.`,
    )
  }
  return legacyShape ? { opencodeSessionId: author[0].id, codexSessionId: reviewer[0].id } : { authorSessionId: author[0].id, reviewerSessionId: reviewer[0].id }
}

/** Verifies an explicitly supplied pair belongs to the selected worktree and roles. */
export async function validatePair(client, worktreePath, pair, roles) {
  roles ??= { author: { tool: "opencode", displayName: "OpenCode" }, reviewer: { tool: "codex", displayName: "Codex" } }
  pair = { authorSessionId: pair.authorSessionId ?? pair.opencodeSessionId, reviewerSessionId: pair.reviewerSessionId ?? pair.codexSessionId }
  const sessions = await client.listSessions()
  const author = sessions.find((session) => session.id === pair.authorSessionId)
  const reviewer = sessions.find((session) => session.id === pair.reviewerSessionId)
  if (pair.authorSessionId === pair.reviewerSessionId) throw new Error("Author and reviewer must be separate AoE sessions.")
  if (author?.path !== worktreePath || author.tool !== roles.author.tool) {
    throw new Error(`AoE session ${pair.authorSessionId} is not the requested author session for ${worktreePath}.`)
  }
  if (reviewer?.path !== worktreePath || reviewer.tool !== roles.reviewer.tool) {
    throw new Error(`AoE session ${pair.reviewerSessionId} is not the requested reviewer session (not a Codex session) for ${worktreePath}.`)
  }
  return pair
}

/** Creates an initially empty pair in one worktree, then returns its validated IDs. */
export async function createPair(client, worktreePath, roles) {
  const legacyShape = !roles
  roles ??= { author: { tool: "opencode", displayName: "OpenCode" }, reviewer: { tool: "codex", displayName: "Codex" } }
  const suffix = worktreePath.split("/").filter(Boolean).at(-1) ?? "worktree"
  const group = groupForWorktree(worktreePath)
  await client.addSession(worktreePath, roles.author.tool, `TARS author (${suffix})`, { extraArgs: roles.author.launchArgs ?? [], group })
  await client.addSession(worktreePath, roles.reviewer.tool, `TARS reviewer (${suffix})`, { extraArgs: roles.reviewer.launchArgs ?? [], group })
  return discoverPair(client, worktreePath, legacyShape ? undefined : roles)
}

/** Provides a stable, visible AoE group for both sessions in one TARS lane. */
export function groupForWorktree(worktreePath) {
  const normalizedPath = worktreePath.replace(/\/+$/, "") || "/"
  const name = normalizedPath.split("/").filter(Boolean).at(-1) || "worktree"
  const identity = createHash("sha256").update(normalizedPath).digest("hex").slice(0, 10)
  return `TARS/${name}-${identity}`
}
