import { access, readFile, rm, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { promisify } from "node:util"
import { groupForWorktree } from "./aoe.mjs"
import { captureLaunchCommand, createOpenCodeEvidence, ensureOpenCodeServer, openCodeAttachCommand, prepareCapture, stopOpenCodeServer } from "./investigation-capture.mjs"
import { markedDispatch } from "./investigation-dispatch.mjs"
import { assertLaneModels, readCodexDefaultModel } from "./models.mjs"
import { issueKey } from "./issue-lanes.mjs"
import { CloveClient } from "./clove.mjs"

const execFileAsync = promisify(execFile)

/** Starts watching an existing pair after placing both role-bound sessions in its lane group. */
export async function startExistingLane({ aoe, state, worktreePath, pair, roles, maxRounds }) {
  const group = groupForWorktree(worktreePath)
  await aoe.moveSessionToGroup(pair.authorSessionId, group)
  await aoe.moveSessionToGroup(pair.reviewerSessionId, group)
  state.saveLane({
    worktreePath,
    ...pair,
    authorHarness: roles.author.key,
    reviewerHarness: roles.reviewer.key,
    authorTool: roles.author.tool,
    reviewerTool: roles.reviewer.tool,
    state: "watching",
    maxRounds,
  })
}

/** Registers an existing pair without starting another coordinator poller. */
export async function registerLane({ aoe, state, worktreePath, maxRounds, roles, pair, createSessions = false }) {
  const selected = createSessions ? await aoe.createPair(worktreePath, roles) : pair ?? await aoe.discoverPair(worktreePath, roles)
  const group = groupForWorktree(worktreePath)
  const authorSessionId = selected.authorSessionId ?? selected.opencodeSessionId
  const reviewerSessionId = selected.reviewerSessionId ?? selected.codexSessionId
  await aoe.moveSessionToGroup(authorSessionId, group)
  await aoe.moveSessionToGroup(reviewerSessionId, group)
  const lane = {
    worktreePath,
    ...selected,
    authorSessionId,
    reviewerSessionId,
    authorHarness: roles.author.key,
    reviewerHarness: roles.reviewer.key,
    authorTool: roles.author.tool,
    reviewerTool: roles.reviewer.tool,
    state: "watching",
    maxRounds,
  }
  state.saveLane(lane)
  return lane
}

/**
 * Updates a lane's dispatch limits (max_rounds and/or review budget) without
 * changing its sessions. An explicit resume explicitly clears a prior stop and
 * restores the lane to the phase that was active when it stopped. It is
 * deliberately opt-in because blocked may also represent a reviewer-reported
 * blocker. Raising a review budget never resets the consumed counter.
 */
export function setLaneLimits({ state, worktreePath, maxRounds, reviewBudget, resume = false }) {
  const lane = normalizeLane(state.lane(worktreePath))
  if (!lane) throw new Error(`No registered lane for ${worktreePath}.`)
  if (maxRounds === undefined && reviewBudget === undefined) {
    throw new Error("setLaneLimits requires --max-rounds or --review-budget")
  }
  const stateAfterResume = lane.phase === "planning" ? "planning" : "implementing"
  const updated = {
    ...lane,
    ...(maxRounds !== undefined ? { maxRounds } : {}),
    ...(reviewBudget !== undefined ? { reviewBudget } : {}),
    state: resume && lane.state === "blocked" ? stateAfterResume : lane.state,
  }
  state.saveLane(updated)
  return updated
}

/** Creates one AoE-managed implementation worktree and its reviewer session. */
export async function startLane({ aoe, state, repoPath, issue, branch, worktreeName, maxRounds, openingPrompt, planning, planningSource, planningReason, authorModel, reviewerModel, planModel, roles, provision, validateModels = assertLaneModels, resolveCodexDefaultModel = readCodexDefaultModel, investigationCapture = false, captureRuntime, captureHome, humanReviewCriteria, clove = null }) {
  roles ??= { author: { key: "opencode", tool: "opencode" }, reviewer: { key: "codex", tool: "codex" } }
  const openCodePlanning = planning === "required" && roles.author.key === "opencode"
  const codexPlanningModel = planning === "required" && roles.author.key === "codex" ? planModel : undefined
  const authorLaunchArgs = openCodePlanning ? ["--agent", "tars-plan", ...modelArgs(planModel)] : modelArgs(codexPlanningModel ?? authorModel)
  const capture = investigationCapture ? await prepareCapture({ roles, codexHome: captureHome }) : null
  let authorNative = null
  let reviewerNative = null
  let author
  let reviewer
  let worktreePath
  let registered = false
  let owner
  let partial
  let cloveRecorded = false
  let cloveCreated = false
  const savePartial = () => state.saveLane(partial)
  try {
    const authorOptions = {
      tool: roles.author.tool,
      extraArgs: capture && roles.author.key === "opencode" ? [] : [...(roles.author.launchArgs ?? []), ...authorLaunchArgs],
      command: captureLaunchCommand(roles.author, capture?.roles.author),
      requireNew: true,
      start: false,
    }
    if (clove) {
      owner = await clove.prepare(repoPath, branch, worktreeName)
      worktreePath = owner.path
      partial = { worktreePath, authorSessionId: "", reviewerSessionId: "", authorHarness: roles.author.key, reviewerHarness: roles.reviewer.key, authorTool: roles.author.tool, reviewerTool: roles.reviewer.tool, state: "provisioning", maxRounds }
      state.beginCloveLane(partial, owner, issue.url ? issueKey(issue.url) : null)
      cloveRecorded = true
      await clove.create(owner)
      cloveCreated = true
      author = await aoe.addSession(worktreePath, roles.author.tool, worktreeName, { ...authorOptions, group: groupForWorktree(worktreePath) })
      partial.authorSessionId = author.id
      savePartial()
    } else {
      author = await aoe.findOrCreateWorktreeSession(repoPath, branch, worktreeName, authorOptions)
      worktreePath = author.path
    }
    const group = groupForWorktree(worktreePath)
    await provision?.(worktreePath)
    if (codexPlanningModel && authorModel === undefined) {
      authorModel = await resolveCodexDefaultModel({ cwd: worktreePath, harness: roles.author })
    }
    await validateModels([
      { harness: roles.author, model: authorModel, role: "author" },
      { harness: roles.reviewer, model: reviewerModel, role: "reviewer" },
      { harness: roles.author, model: planModel, role: "planning" },
    ], { cwd: worktreePath })
    if (roles.author.key === "opencode") {
      authorNative = await createOpenCodeEvidence({
        worktreePath, role: "author", model: authorModel, harness: roles.author,
        agent: planning === "required" ? "tars-plan" : "build", buildModel: authorModel, planModel, runtime: captureRuntime,
      })
      if (capture) capture.roles.author = authorNative
      await aoe.removeSession(author.id, { purge: true })
      author = null
      if (clove) {
        partial.authorSessionId = ""
        savePartial()
        author = await aoe.addSession(worktreePath, roles.author.tool, worktreeName, { group, command: openCodeAttachCommand(authorNative), start: false })
        partial.authorSessionId = author.id
        partial.authorEvidence = authorNative
        savePartial()
        await aoe.startSession(author.id)
      } else {
        author = await aoe.attachWorktreeSession(repoPath, branch, worktreeName, openCodeAttachCommand(authorNative), { group })
      }
      authorNative.aoeSessionId = author.id
    } else {
      await aoe.startSession(author.id)
    }
    await aoe.moveSessionToGroup(author.id, group)
    if (roles.reviewer.key === "opencode") {
      reviewerNative = await createOpenCodeEvidence({ worktreePath, role: "reviewer", model: reviewerModel, harness: roles.reviewer, agent: "build", buildModel: reviewerModel, runtime: captureRuntime })
      if (capture) capture.roles.reviewer = reviewerNative
    }
    reviewer = await aoe.addSession(worktreePath, roles.reviewer.tool, `Issue ${issue.number} reviewer`, {
      extraArgs: reviewerNative ? [] : [...(roles.reviewer.launchArgs ?? []), ...modelArgs(reviewerModel)],
      group,
      command: reviewerNative ? openCodeAttachCommand(reviewerNative) : captureLaunchCommand(roles.reviewer, capture?.roles.reviewer),
      ...(clove ? { start: false } : {}),
    })
    if (clove) {
      partial.reviewerSessionId = reviewer.id
      partial.reviewerEvidence = reviewerNative
      savePartial()
      await aoe.startSession(reviewer.id)
    }
    if (reviewerNative) reviewerNative.aoeSessionId = reviewer.id
    state.saveLane({
      worktreePath,
      authorSessionId: author.id,
      reviewerSessionId: reviewer.id,
      opencodeSessionId: author.id,
      codexSessionId: reviewer.id,
      authorHarness: roles.author.key,
      reviewerHarness: roles.reviewer.key,
      authorTool: roles.author.tool,
      reviewerTool: roles.reviewer.tool,
      state: "watching",
      maxRounds,
      planning,
      planningSource,
      planningReason,
      phase: planning === "required" ? "planning" : "building",
      planModel: planModel ?? null,
      authorModel: authorModel ?? null,
      reviewerModel: reviewerModel ?? null,
      investigationCapture: capture?.mode ?? "off",
      authorEvidence: capture?.roles.author ?? authorNative,
      reviewerEvidence: capture?.roles.reviewer ?? reviewerNative,
    })
    if (humanReviewCriteria) state.saveHumanReviewSettings(worktreePath, { criteria: humanReviewCriteria, matched: [] })
    if (issue.url) state.bindLaneIssue?.(worktreePath, issueKey(issue.url))
    if (owner) state.saveCloveWorkspace(worktreePath, { ...owner, phase: "ready" })
    registered = true
    const opening = capture ? markedDispatch(openingPrompt) : { message: openingPrompt, id: null }
    await aoe.send(author.id, opening.message)
    if (capture) state.markDispatched(worktreePath, "lane-start", { dispatchId: opening.id, destinationRole: "author" })
    return { worktreePath, authorSessionId: author.id, reviewerSessionId: reviewer.id, opencodeSessionId: author.id, codexSessionId: reviewer.id }
  } catch (error) {
    if (!registered) {
      if (cloveRecorded) {
        if (!cloveCreated) {
          state.saveCloveWorkspace(worktreePath, { ...owner, phase: "creation-uncertain" })
          error.message += `\nClove creation may be incomplete for ${worktreePath}. Inspect clove list and clove gc --json, then retry lane close --worktree ${worktreePath} --force.`
        } else {
          try { await closeCloveLane({ aoe, state, worktreePath, lane: partial, owner, clove, rollback: true }) }
          catch (cleanupError) { error.message += `\nClove cleanup is pending for ${worktreePath}: ${cleanupError.message}. Resolve the blocker and retry lane close --worktree ${worktreePath} --force.` }
        }
      } else if (!clove) await cleanupFailedStart({ aoe, author, reviewer, worktreePath, repoPath, branch, capture, captureRuntime })
      if (!capture && (!clove || !partial?.authorEvidence)) await stopOpenCodeServer(authorNative, captureRuntime).catch(() => {})
      if (!capture && (!clove || !partial?.reviewerEvidence)) await stopOpenCodeServer(reviewerNative, captureRuntime).catch(() => {})
      if (clove && capture && !partial?.authorEvidence) await stopOpenCodeServer(authorNative ?? capture.roles.author, captureRuntime).catch(() => {})
      if (clove && capture && !partial?.reviewerEvidence) await stopOpenCodeServer(reviewerNative ?? capture.roles.reviewer, captureRuntime).catch(() => {})
    }
    throw error
  }
}

async function cleanupFailedStart({ aoe, author, reviewer, worktreePath, repoPath, branch, capture, captureRuntime }) {
  // AoE creates a session record before starting its terminal. If start fails,
  // addSession() throws before it can return that reviewer to us. Discover it
  // from this freshly-created worktree and remove it before its owner, whose
  // removal releases the worktree and branch.
  const related = worktreePath
    ? await aoe.listSessions().catch(() => [])
    : []
  const sessionIds = new Set([
    ...(reviewer ? [reviewer.id] : []),
    ...related.filter((session) => session.path === worktreePath && session.id !== author?.id).map((session) => session.id),
  ])
  const orphanOwner = !author ? [...sessionIds].shift() : null
  if (orphanOwner) sessionIds.delete(orphanOwner)
  for (const sessionId of sessionIds) {
    await aoe.removeSession(sessionId, { purge: true, force: true }).catch(() => {})
  }
  if (author) {
    await aoe.removeSession(author.id, {
      deleteWorktree: true,
      deleteBranch: true,
      force: true,
      purge: true,
    }).catch(() => {})
  }
  if (orphanOwner) {
    await aoe.removeSession(orphanOwner, { deleteWorktree: true, deleteBranch: true, force: true, purge: true }).catch(() => {})
  } else if (!author && worktreePath && repoPath && branch) {
    await execFileAsync("git", ["-C", repoPath, "worktree", "remove", "--force", worktreePath]).catch(() => {})
    await execFileAsync("git", ["-C", repoPath, "branch", "-D", branch]).catch(() => {})
  }
  if (worktreePath) await removeRetainedCaptureWorktree(worktreePath, { force: true }).catch(() => {})
  await stopOpenCodeServer(capture?.roles.author, captureRuntime).catch(() => {})
  await stopOpenCodeServer(capture?.roles.reviewer, captureRuntime).catch(() => {})
  if (capture) await rm(capture.root, { recursive: true, force: true }).catch(() => {})
}

function modelArgs(model) {
  return model ? ["--model", model] : []
}

/**
 * Retires an approved AoE lane. AoE owns its worktree lock, so the reviewer
 * session is removed first and the implementation session performs the final
 * worktree and branch deletion.
 */
export async function closeLane({ aoe, state, worktreePath, force = false }) {
  const lane = normalizeLane(state.lane(worktreePath))
  if (!lane) throw new Error(`No registered lane for ${worktreePath}.`)
  const owner = state.cloveWorkspace?.(worktreePath)
  if (owner) return closeCloveLane({ aoe, state, worktreePath, lane, owner, force, clove: new CloveClient() })
  if (!isApprovedForRetirement(lane) && !force) {
    throw new Error(`Lane ${worktreePath} is ${lane.state}; only approved lanes can be closed.`)
  }

  const sessions = await aoe.listSessions()
  const expectedIds = new Set([lane.authorSessionId, lane.reviewerSessionId])
  const trashedIds = await aoe.listTrashedSessionIds?.() ?? new Set()
  if ([...expectedIds].every((sessionId) => trashedIds.has(sessionId))) {
    if (lane.authorEvidence?.harness === "opencode" || (lane.investigationCapture === "capture" && lane.authorHarness === "opencode")) {
      await removeRetainedCaptureWorktree(worktreePath, { force })
    }
    await aoe.deleteGroup(groupForWorktree(worktreePath))
    await stopOpenCodeServer(lane.authorEvidence)
    await stopOpenCodeServer(lane.reviewerEvidence)
    state.deleteLane(worktreePath)
    return lane
  }

  const sessionsInWorktree = sessions.filter((session) => session.path === worktreePath)
  const unexpected = sessionsInWorktree.filter((session) => !expectedIds.has(session.id))
  if (unexpected.length) {
    throw new Error(
      `Refusing to close ${worktreePath}: it has unrelated AoE session(s): ${unexpected.map((s) => s.id).join(", ")}.`,
    )
  }

  const author = sessions.find((session) => session.id === lane.authorSessionId)
  const reviewer = sessions.find((session) => session.id === lane.reviewerSessionId)
  if (author && (author.path !== worktreePath || author.tool !== lane.authorTool)) {
    throw new Error(`AoE session ${author.id} is no longer the registered author session for ${worktreePath}.`)
  }
  if (reviewer && (reviewer.path !== worktreePath || reviewer.tool !== lane.reviewerTool)) {
    throw new Error(`AoE session ${reviewer.id} is no longer the registered reviewer session for ${worktreePath}.`)
  }
  if (!author && !reviewer) {
    if ((lane.authorEvidence?.harness === "opencode" || (lane.investigationCapture === "capture" && lane.authorHarness === "opencode")) && await pathExists(worktreePath)) {
      await removeRetainedCaptureWorktree(worktreePath, { force })
      await aoe.deleteGroup(groupForWorktree(worktreePath))
      await stopOpenCodeServer(lane.authorEvidence)
      await stopOpenCodeServer(lane.reviewerEvidence)
      state.deleteLane(worktreePath)
      return lane
    }
    throw new Error(
      `Neither registered AoE session exists for ${worktreePath}; cannot safely release its worktree lock.`,
    )
  }

  if (force) {
    await assertStoppedDeadSessions(aoe, [lane.authorSessionId, lane.reviewerSessionId])
  }

  if (!force && (lane.authorEvidence?.harness === "opencode" || (lane.investigationCapture === "capture" && lane.authorHarness === "opencode")) && await pathExists(worktreePath)) {
    const { stdout } = await execFileAsync("git", ["-C", worktreePath, "status", "--porcelain", "--untracked-files=all"])
    if (stdout.trim()) throw new Error(`Refusing to close ${worktreePath}: worktree has modified or untracked files; commit them or use --force.`)
  }

  // TARS owns both sessions. Purge instead of leaving linked worktrees in
  // AoE's trash, which would keep the lane branch checked out and prevent a
  // future retry with the same issue/branch name.
  if (author && reviewer) await aoe.removeSession(reviewer.id, { purge: true })
  const finalSession = author ?? reviewer
  await aoe.removeSession(finalSession.id, {
    deleteWorktree: true,
    deleteBranch: true,
    force,
    purge: true,
  })
  if (lane.authorEvidence?.harness === "opencode" || (lane.investigationCapture === "capture" && lane.authorHarness === "opencode")) {
    await removeRetainedCaptureWorktree(worktreePath, { force })
  }
  await aoe.deleteGroup(groupForWorktree(worktreePath))
  await stopOpenCodeServer(lane.authorEvidence)
  await stopOpenCodeServer(lane.reviewerEvidence)
  state.deleteLane(worktreePath)
  return lane
}

/** Remove sessions without transferring ownership of the workspace to AoE. */
export async function closeCloveLane({ aoe, state, worktreePath, lane, owner, force = false, rollback = false, clove }) {
  if (!rollback && owner.phase !== "closing" && !isApprovedForRetirement(lane) && !force) {
    throw new Error(`Lane ${worktreePath} is ${lane.state}; only approved lanes can be closed.`)
  }
  const sessions = await aoe.listSessions()
  const ids = [lane.authorSessionId, lane.reviewerSessionId].filter(Boolean)
  const expected = new Set(ids)
  const trashed = await aoe.listTrashedSessionIds?.() ?? new Set()
  const retained = ids.filter((id) => trashed.has(id))
  if (retained.length) throw new Error(`AoE retains session(s) ${retained.join(", ")} in trash; restore or purge them before retrying lane close.`)
  const unrelated = sessions.filter((session) => session.path === worktreePath && !expected.has(session.id))
  if (unrelated.length) throw new Error(`Refusing to close ${worktreePath}: unrelated AoE session(s): ${unrelated.map((s) => s.id).join(", ")}.`)
  const owned = sessions.filter((session) => expected.has(session.id))
  for (const session of owned) {
    const tool = session.id === lane.authorSessionId ? lane.authorTool : lane.reviewerTool
    if (session.path !== worktreePath || session.tool !== tool) throw new Error(`AoE session ${session.id} no longer matches the registered lane.`)
  }
  if (!rollback && force && owned.length) await assertStoppedDeadSessions(aoe, owned.map((session) => session.id))
  if (!rollback && owner.phase === "ready") await clove.mount(owner)
  if (!force && await pathExists(worktreePath)) {
    const { stdout } = await execFileAsync("git", ["-C", worktreePath, "status", "--porcelain", "--untracked-files=all"])
    if (stdout.trim()) throw new Error(`Refusing to close ${worktreePath}: worktree has modified or untracked files; commit them or use --force.`)
  }
  state.saveCloveWorkspace(worktreePath, { ...owner, phase: "closing" })
  for (const session of owned) await aoe.removeSession(session.id, { purge: true })
  await stopOpenCodeServer(lane.authorEvidence)
  await stopOpenCodeServer(lane.reviewerEvidence)
  await clove.remove(owner, { force: force && !rollback })
  const remaining = await aoe.listSessions()
  if (remaining.some((session) => expected.has(session.id) || session.path === worktreePath)) throw new Error(`AoE still has sessions for ${worktreePath}; resolve them and retry lane close.`)
  await aoe.deleteGroup(groupForWorktree(worktreePath))
  state.deleteLane(worktreePath)
  return lane
}

/** AoE can retain a worktree when its OpenCode owner was recreated with --cmd. */
async function removeRetainedCaptureWorktree(worktreePath, { force }) {
  if (!await pathExists(worktreePath)) return
  const { stdout: common } = await execFileAsync("git", ["-C", worktreePath, "rev-parse", "--git-common-dir"])
  const gitDir = isAbsolute(common.trim()) ? common.trim() : resolve(worktreePath, common.trim())
  const { stdout: branch } = await execFileAsync("git", ["-C", worktreePath, "symbolic-ref", "--quiet", "--short", "HEAD"])
  await execFileAsync("git", ["--git-dir", gitDir, "worktree", "unlock", worktreePath]).catch(() => {})
  await execFileAsync("git", ["--git-dir", gitDir, "worktree", "remove", ...(force ? ["--force"] : []), worktreePath])
  await execFileAsync("git", ["--git-dir", gitDir, "branch", "-D", branch.trim()])
}

/**
 * A validation error may temporarily mask an already-approved lane while the
 * watcher preserves its prior state for recovery.  That stale handoff must not
 * prevent an otherwise complete, merged lane from being retired.
 */
function isApprovedForRetirement(lane) {
  return lane.state === "approved" || (lane.state === "invalid_handoff" && lane.invalidResumeState === "approved")
}

/**
 * Restores one stopped or trashed role session without dispatching workflow work.
 * The operator must explicitly resume/re-deliver a task afterwards, so recovery
 * cannot duplicate a push, pull-request operation, or handoff.
 */
export async function recoverLane({ aoe, state, worktreePath, role, captureRuntime, clove = new CloveClient() }) {
  const lane = normalizeLane(state.lane(worktreePath))
  if (!lane) throw new Error(`No registered lane for ${worktreePath}.`)
  if (role !== "author" && role !== "reviewer") throw new Error("lane recover requires --role author or --role reviewer.")
  const owner = state.cloveWorkspace?.(worktreePath)
  if (owner) {
    if (owner.phase !== "ready") throw new Error(`Clove workspace is ${owner.phase}; finish lane close before recovering a session.`)
    await clove.mount(owner)
  }

  const sessionId = role === "author" ? lane.authorSessionId : lane.reviewerSessionId
  const expectedTool = role === "author" ? lane.authorTool : lane.reviewerTool
  let sessions = await aoe.listSessions()
  let session = sessions.find((entry) => entry.id === sessionId)
  if (!session) throw new Error(`Registered ${role} AoE session ${sessionId} no longer exists; TARS cannot reconstruct it.`)
  if (session.tool !== expectedTool) throw new Error(`AoE session ${sessionId} is not the registered ${role} harness for ${worktreePath}.`)

  const trashed = isTrashedSession(session)
  if (trashed) {
    if (owner) throw new Error(`AoE moved session ${sessionId} to a trash worktree; inspect it before recovering this Clove lane.`)
    const restoreGitPointer = await prepareTrashedWorktreeGitPointer(session.path, worktreePath)
    let restored = false
    try {
      await aoe.restoreSession(sessionId)
      restored = true
    } finally {
      await restoreGitPointer?.({ restored })
    }
    sessions = await aoe.listSessions()
    session = sessions.find((entry) => entry.id === sessionId)
    if (!session || session.path !== worktreePath || session.tool !== expectedTool) {
      throw new Error(`AoE restored ${sessionId}, but it is not the registered ${role} session at ${worktreePath}.`)
    }
  } else if (session.path !== worktreePath) {
    throw new Error(`AoE session ${sessionId} is no longer located at the registered worktree ${worktreePath}.`)
  }

  await aoe.moveSessionToGroup(sessionId, groupForWorktree(worktreePath))
  const runtime = (await aoe.runtimeSessions({ includeDead: true })).find((entry) => entry.session === sessionId)
  const started = runtime?.state !== "running"
  if (started && (lane.investigationCapture === "capture" || lane[`${role}Evidence`]?.harness === "opencode")) {
    const evidenceKey = role === "author" ? "authorEvidence" : "reviewerEvidence"
    const refreshed = await ensureOpenCodeServer({ evidence: lane[evidenceKey], worktreePath, runtime: captureRuntime })
    if (refreshed !== lane[evidenceKey]) {
      lane[evidenceKey] = refreshed
      state.saveLane(lane)
    }
  }
  if (started) await aoe.startSession(sessionId)
  return { lane, sessionId, role, restored: trashed, started }
}

function isTrashedSession(session) {
  return session.path?.includes("/.aoe-trash/")
}

/**
 * AoE's trash directory adds one path segment. Linked-worktree `.git` files
 * use relative gitdirs, so temporarily add that segment only when the original
 * target is broken and the adjusted target is known to exist.
 */
export async function prepareTrashedWorktreeGitPointer(trashedWorktreePath, worktreePath) {
  const gitFile = join(trashedWorktreePath, ".git")
  let original
  try {
    original = await readFile(gitFile, "utf8")
  } catch (error) {
    if (error?.code === "ENOENT") return null
    throw error
  }
  const match = /^(gitdir:\s*)(.+?)(\r?\n?)$/.exec(original)
  if (!match || isAbsolute(match[2])) return null
  const currentTarget = resolve(dirname(gitFile), match[2])
  const adjustedTarget = resolve(dirname(gitFile), "..", match[2])
  if (await pathExists(currentTarget) || !(await pathExists(adjustedTarget))) return null

  await writeFile(gitFile, `${match[1]}../${match[2]}${match[3]}`)
  return async ({ restored }) => {
    await writeFile(join(restored ? worktreePath : trashedWorktreePath, ".git"), original)
  }
}

async function pathExists(path) {
  try {
    await access(path)
    return true
  } catch (error) {
    if (error?.code === "ENOENT") return false
    throw error
  }
}

function normalizeLane(lane) {
  if (!lane) return lane
  return {
    ...lane,
    authorSessionId: lane.authorSessionId ?? lane.opencodeSessionId,
    reviewerSessionId: lane.reviewerSessionId ?? lane.codexSessionId,
    authorTool: lane.authorTool ?? "opencode",
    reviewerTool: lane.reviewerTool ?? "codex",
  }
}

/**
 * Resolves a registered lane for an issue number. Persisted issue bindings
 * support custom worktree names; legacy lanes fall back to TARS's
 * `issue-<number>-<slug>` convention. Multiple matches are an error.
 */
export function worktreeForIssue(state, issueNumber) {
  const worktreeName = new RegExp(`^issue-${issueNumber}-[a-z0-9]+(?:-[a-z0-9]+)*$`)
  const issueUrl = new RegExp(`/issues/${issueNumber}/?$`, "i")
  const matches = (state.allLanes?.() ?? state.lanes()).filter((lane) => {
    if (state.allLanes && (!lane.authorSessionId || !lane.reviewerSessionId) && !state.cloveWorkspace?.(lane.worktreePath)) return false
    const boundIssue = state.laneIssue?.(lane.worktreePath)
    if (boundIssue) return issueUrl.test(boundIssue)
    return worktreeName.test(lane.worktreePath.split("/").at(-1))
  })
  if (matches.length === 1) return matches[0].worktreePath
  if (matches.length === 0) {
    throw new Error(
      `No registered lane with a worktree named issue-${issueNumber}-<slug>. Use lane close --worktree <path> instead.`,
    )
  }
  throw new Error(
    `Found ${matches.length} registered lanes with a worktree named issue-${issueNumber}-<slug>. Use lane close --worktree <path> instead.`,
  )
}

/**
 * An aborted lane is allowed to delete a non-approved worktree only after the
 * user has stopped both agents. Requiring AoE's dead tmux records prevents a
 * cleanup command from terminating or discarding work under a live pane.
 */
async function assertStoppedDeadSessions(aoe, sessionIds) {
  const runtimeSessions = await aoe.runtimeSessions({ includeDead: true })
  const liveOrMissing = sessionIds.filter((sessionId) => {
    const runtime = runtimeSessions.find((entry) => entry.session === sessionId)
    return runtime?.substrate !== "tmux" || runtime.state !== "dead"
  })
  if (liveOrMissing.length) {
    throw new Error(
      `Refusing forced close: stop both registered AoE sessions first and confirm their panes are dead. Not dead: ${liveOrMissing.join(", ")}.`,
    )
  }
}

export function issueOpeningPrompt(issue, workflowId = randomUUID()) {
  return `You are the author for GitHub issue #${issue.number}: ${issue.title}\n${issue.url ? `\n${issue.url}\n` : ""}\nThis lane is direct-build: begin implementation now. Its next durable artifact is an implementation-response handoff; do not ask the user to choose a planning workflow or create a plan artifact. Use workflow_id: ${workflowId} and round: 1 in your first handoff; preserve the workflow_id and increment round in later handoffs. Do not include iteration for this direct-build lane. Use the issue-kickoff skill to initialize this already-created AoE worktree, then continue its workflow. Do not create, move, or rename a worktree or branch. When implementation is ready, follow handoff-review to commit, verify, and draft the first implementation-response with created_by: author outside .agent-handoff/ and omit head_commit; run tars handoff publish --file <draft-path> from this worktree to insert Git HEAD and publish atomically.`
}

export function planOpeningPrompt(issue, workflowId = randomUUID()) {
  return `You are the author planning GitHub issue #${issue.number}: ${issue.title}\n${issue.url ? `\n${issue.url}\n` : ""}\nUse workflow_id: ${workflowId} and round: 1 in your initial plan-review handoff; preserve the workflow_id and increment round in later handoffs. No iteration is assigned for the initial plan-review handoff, so omit iteration. Use the issue-kickoff skill to initialize this already-created AoE worktree. During the TARS planning phase, inspect and design only. Write the requested plan artifact under plans/, commit that plan artifact, then follow handoff-review to publish a plan-review handoff with created_by: author. Wait for TARS to report that the reviewer approved the plan before editing implementation files.`
}
