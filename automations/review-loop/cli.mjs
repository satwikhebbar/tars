#!/usr/bin/env node
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { watch as watchFiles } from "node:fs"
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs, promisify } from "node:util"
import { DatabaseSync } from "node:sqlite"
import { AoeClient, createPair, discoverPair, findActiveWorktreeSession, validatePair } from "./lib/aoe.mjs"
import { CloveClient } from "./lib/clove.mjs"
import { assertHarnessAvailable, loadHarnessConfig, loadLaneConfig, provisionConfiguredWorktreeFiles, provisionWorktreeHarnessRequirements, resolveHarness, resolveHarnessModel, workspaceProvider } from "./lib/harnesses.mjs"
import { ReviewLoopCoordinator } from "./lib/coordinator.mjs"
import { CodeRabbitReviewQueue } from "./lib/coderabbit.mjs"
import { PR_FEEDBACK_INTERVAL_MS } from "./lib/pr-feedback.mjs"
import { readHandoff, validateWorkflowHandoff } from "./lib/handoff.mjs"
import { publishHandoff, validateHandoffCommit } from "./lib/handoff-publish.mjs"
import { closeLane, issueOpeningPrompt, planOpeningPrompt, recoverLane, registerLane, setLaneLimits, startExistingLane, startLane, worktreeForIssue } from "./lib/lane.mjs"
import { chooseLanePreflight, fallbackLanePreflight } from "./lib/namer.mjs"
import { prepareHarnessPreflight } from "./lib/preflight.mjs"
import { assertLaneModels } from "./lib/models.mjs"
import { readIssue } from "./lib/github.mjs"
import { withIssueLane } from "./lib/issue-lanes.mjs"
import { analyzeLane, formatAnalysis, resumeLane } from "./lib/recovery.mjs"
import { StateStore } from "./lib/state.mjs"
import { loadHumanReviewCriteria } from "./lib/human-review-config.mjs"
import { assertCaptureSupported } from "./lib/investigation-capture.mjs"
import { assertQuiet } from "./lib/investigation-evidence.mjs"
import { prepareLaneEvidence } from "./lib/investigation-prepare.mjs"
import { EvidenceSnapshots } from "./lib/investigation-snapshot.mjs"
import { queryEvidence } from "./lib/investigation-query.mjs"
import { resolveInvestigationQuestion } from "./lib/investigation-question.mjs"
import { runInvestigationAnalyst } from "./lib/investigation-analyst.mjs"
import { readReportFile, validateInvestigationReport, renderInvestigationReport } from "./lib/investigation-report.mjs"
import { publishInterventionEvent, readInterventionSnapshot } from "./lib/human-intervention-events.mjs"

const DEFAULT_INTERVAL_MS = 2_000
const DEFAULT_MAX_ROUNDS = 5
const watchTimeFormat = new Intl.DateTimeFormat("sv-SE", {
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "shortOffset",
})
const execFileAsync = promisify(execFile)
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

async function main() {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      worktree: { type: "string" },
      "author-session": { type: "string" },
      "reviewer-session": { type: "string" },
      author: { type: "string" },
      reviewer: { type: "string" },
      config: { type: "string" },
      state: { type: "string" },
      interval: { type: "string" },
      "max-rounds": { type: "string" },
      "review-budget": { type: "string" },
      "create-sessions": { type: "boolean", default: false },
      "retry-compaction": { type: "boolean", default: false },
      dispatch: { type: "boolean", default: false },
      repo: { type: "string" },
      issue: { type: "string" },
      branch: { type: "string" },
      "worktree-name": { type: "string" },
      prompt: { type: "string" },
      planning: { type: "string" },
      "plan-model": { type: "string" },
      "author-model": { type: "string" },
      "classifier-model": { type: "string" },
      "reviewer-model": { type: "string" },
      investigate: { type: "string" },
      "snapshot-id": { type: "string" },
      "reader-lease": { type: "string" },
      cursor: { type: "string" },
      "event-id": { type: "string" },
      "block-id": { type: "string" },
      "source-id": { type: "string" },
      "message-id": { type: "string" },
      "event-type": { type: "string" },
      "tool-name": { type: "string" },
      action: { type: "string" },
      "path-under": { type: "string" },
      query: { type: "string" },
      "min-visible-output-bytes": { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      field: { type: "string" },
      "field-path": { type: "string" },
      "field-key": { type: "boolean", default: false },
      "line-start": { type: "string" },
      "line-end": { type: "string" },
      "byte-start": { type: "string" },
      "byte-end": { type: "string" },
      question: { type: "string" },
      "ad-hoc": { type: "string" },
      "report-guidance": { type: "string" },
      "analyst-model": { type: "string" },
      "cache-root": { type: "string" },
      context: { type: "string" },
      file: { type: "string" },
      output: { type: "string" },
      "plan-commit": { type: "string" },
      "verdict-id": { type: "string" },
      excerpt: { type: "string" },
      feedback: { type: "string" },
      criterion: { type: "string" },
      reason: { type: "string" },
      timestamp: { type: "string" },
      kind: { type: "string" },
      outcome: { type: "string" },
      "request-id": { type: "string" },
      summary: { type: "string" },
      "context-url": { type: "string" },
      "resume-state": { type: "string" },
      once: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      resume: { type: "boolean", default: false },
      role: { type: "string" },
      path: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
  })
  const command = positionals[0] ?? "help"
  if (values.help) {
    printUsage()
    return
  }
  if (command === "handoff" && positionals[1] === "publish") {
    if (!values.file) throw new Error("handoff publish requires --file <draft-path>")
    const result = await publishHandoff({ draftPath: values.file, worktreePath: values.worktree ?? process.cwd() })
    console.log(`published: ${result.path}\nhead_commit: ${result.headCommit}`)
    return
  }
  if (command === "lane" && positionals[1] === "investigate" && positionals[2]) {
    if (positionals[2] !== "validate-report") throw new Error("Unknown investigation command.")
    await validateAnalystFile(values)
    return
  }
  if (command === "lane" && positionals[1] === "evidence" && positionals[2]) {
    await evidenceQuery({ method: positionals[2], values })
    return
  }
  if (command === "lane" && ["indexes", "remove-index", "prune-indexes"].includes(positionals[1])) {
    await evidenceCache({ action: positionals[1], values })
    return
  }
  if (command === "lane" && positionals[1] === "human-status") {
    if (!values.worktree || values.issue) throw new Error("human-status requires --worktree")
    const snapshot = await readInterventionSnapshot(await realpath(values.worktree))
    console.log(snapshot ? JSON.stringify(snapshot, null, 2) : "No processed human intervention events")
    return
  }
  if (command === "lane" && ["request-human", "resolve-human", "recover-human-notification"].includes(positionals[1])) {
    await queueHumanCommand(positionals[1], values)
    return
  }
  if (command === "lane" && positionals[1] === "halt-for-human") {
    await queueHumanCommand("request-human", { ...values, kind: "implementation-review" })
    return
  }
  if (command === "lane" && ["approve-plan", "plan-feedback"].includes(positionals[1])) {
    await queueHumanCommand("resolve-human", { ...values, outcome: positionals[1] === "approve-plan" ? "approved" : "feedback" })
    return
  }
  const state = new StateStore(values.state ?? defaultStatePath())
  try {
    await state.open()
    if (command === "start") await start({ values, state, config: await loadHarnessConfig(values.config) })
    else if (command === "watch") await watch({ values, state })
    else if (command === "lane" && positionals[1] === "register") await register({ values, state, config: await loadHarnessConfig(values.config) })
    else if (command === "lane" && positionals[1] === "start") await launch({ values, state })
    else if (command === "lane" && positionals[1] === "close") await close({ values, state })
    else if (command === "lane" && positionals[1] === "set-max-rounds") await setMaxRounds({ values, state })
    else if (command === "lane" && positionals[1] === "recover") await recover({ values, state })
    else if (command === "lane" && positionals[1] === "resume") await resume({ values, state })
    else if (command === "lane" && positionals[1] === "diagnose") await resume({ values, state, diagnose: true })
    else if (command === "lane" && positionals[1] === "evidence") await evidence({ values, state })
    else if (command === "lane" && positionals[1] === "investigate") await investigateLane({ values, state })
    else if (command === "handoff" && positionals[1] === "validate") await validateHandoff({ values })
    else if (command === "status") printStatus(state)
    else printUsage()
  } catch (error) {
    if (command !== "watch") throw error
    logWatchError(error)
    process.exitCode = 1
  } finally {
    state.close()
  }
}

async function queueHumanCommand(command, values) {
  if (Boolean(values.worktree) === Boolean(values.issue)) throw new Error("Specify exactly one of --worktree or --issue")
  let db
  try {
    let worktreePath
    if (values.worktree) worktreePath = await realpath(values.worktree)
    else {
      db = new DatabaseSync(values.state ?? defaultStatePath(), { readOnly: true })
      const issue = positiveInteger(values.issue, undefined, "--issue")
      const rows = db.prepare("SELECT l.worktree_path, i.issue_url FROM lanes l LEFT JOIN lane_issues i USING(worktree_path)").all()
      const matches = rows.filter(row => row.issue_url ? new RegExp(`/issues/${issue}/?$`).test(row.issue_url) : new RegExp(`^issue-${issue}-`).test(row.worktree_path.split("/").at(-1)))
      if (matches.length !== 1) throw new Error("Issue does not identify exactly one registered lane")
      worktreePath = matches[0].worktree_path
    }
    const id = randomUUID()
    const base = { id, createdAt: new Date().toISOString() }
    let event
    if (command === "request-human") {
      event = { ...base, action: "request", kind: values.kind, reason: values.reason, ...(values.criterion ? { criterion: values.criterion } : {}), ...(values["context-url"] ? { contextUrl: values["context-url"] } : {}) }
    } else if (command === "recover-human-notification") {
      event = { ...base, action: "notification-recovery", requestId: values["request-id"], outcome: values.outcome }
    } else {
      const outcome = values.outcome
      let requestId = values["request-id"]
      if (!requestId && outcome === "intervened") {
        const snapshot = await readInterventionSnapshot(worktreePath)
        const ids = (snapshot?.requests ?? []).map(item => item.id)
        if (ids.length !== 1) throw new Error("Specify --request-id when there is not exactly one open request")
        requestId = ids[0]
      }
      let planCommit = values["plan-commit"]
      let verdictId = values["verdict-id"]
      if (outcome === "approved" || outcome === "feedback") {
        const snapshot = await readInterventionSnapshot(worktreePath)
        planCommit ??= snapshot?.plan?.commit
        verdictId ??= snapshot?.plan?.verdictId
        requestId ??= verdictId
      }
      event = { ...base, action: "resolve", requestId, outcome, ...(values.summary ? { summary: values.summary } : {}), ...(values["resume-state"] ? { resumeState: values["resume-state"] } : {}), ...(values.excerpt ? { excerpt: values.excerpt } : {}), ...(values.feedback ? { feedback: values.feedback } : {}), ...(values.timestamp ? { timestamp: values.timestamp } : {}), ...(planCommit ? { planCommit } : {}), ...(verdictId ? { verdictId } : {}) }
    }
    await publishInterventionEvent(worktreePath, event)
    console.log(`queued: ${event.id}${event.action === "request" ? ` request=${event.id}` : ` request=${event.requestId}`} (watcher must process this event)`)
  } finally { db?.close() }
}

function rolesFor(values, config) {
  return { author: resolveHarness(config, values.author ?? config.defaults.author), reviewer: resolveHarness(config, values.reviewer ?? config.defaults.reviewer) }
}

async function start({ values, state, config }) {
  rejectCaptureOutsideLaneStart(values)
  if (!values.worktree) throw new Error("start requires --worktree <path>")
  const worktreePath = await realpath(values.worktree)
  const aoe = new AoeClient()
  const roles = rolesFor(values, config)
  await Promise.all([assertHarnessAvailable(roles.author), assertHarnessAvailable(roles.reviewer)])
  const selectedPair = await selectPair(aoe, worktreePath, values, roles)
  const pair = await validatePair(aoe, worktreePath, selectedPair, roles)
  const maxRounds = positiveInteger(values["max-rounds"], DEFAULT_MAX_ROUNDS, "--max-rounds")
  await startExistingLane({ aoe, state, worktreePath, pair, roles, maxRounds })
  await watch({ values, state, aoe })
}

async function watch({ values, state, aoe = new AoeClient() }) {
  const interval = positiveInteger(values.interval, DEFAULT_INTERVAL_MS, "--interval")
  const hourlyLimit = positiveInteger(process.env.TARS_CODERABBIT_REVIEWS_PER_HOUR, 1, "TARS_CODERABBIT_REVIEWS_PER_HOUR")
  const codeRabbitPollInterval = Math.max(1, Math.min(PR_FEEDBACK_INTERVAL_MS, Math.floor(60 * 60_000 / hourlyLimit)))
  const codeRabbitQueue = new CodeRabbitReviewQueue({ state, hourlyLimit })
  const coordinator = new ReviewLoopCoordinator({ aoe, state, pollPrFeedback: true, codeRabbitQueue, codeRabbitPollInterval, eventDrivenInterventions: true })
  const watchers = new Map()
  const pending = new Set()
  const fallbackToPolling = error => {
    coordinator.eventDrivenInterventions = false
    for (const watcher of watchers.values()) watcher.close()
    watchers.clear()
    logWatchError(error)
  }
  let running = false
  const processOnce = async () => {
    if (running) return
    running = true
    try {
      if (coordinator.eventDrivenInterventions) {
        const lanes = state.lanes()
        const paths = new Set(lanes.map(lane => lane.worktreePath))
        for (const [path, watcher] of watchers) if (!paths.has(path)) { watcher.close(); watchers.delete(path); pending.delete(path) }
        for (const lane of lanes) {
          if (watchers.has(lane.worktreePath)) continue
          try {
            const directory = join(lane.worktreePath, ".agent-handoff", "human-intervention")
            await mkdir(directory, { recursive: true })
            const watcher = watchFiles(directory, () => pending.add(lane.worktreePath))
            watcher.on("error", fallbackToPolling)
            watchers.set(lane.worktreePath, watcher)
            pending.add(lane.worktreePath)
          } catch (error) { fallbackToPolling(error); break }
        }
      }
      const results = await coordinator.processAll()
      if (coordinator.eventDrivenInterventions) for (const path of [...pending]) {
        const lane = state.lane(path)
        if (!lane) { pending.delete(path); continue }
        let claimed = false
        const extra = await coordinator.processLane(lane, { onClaim: () => { claimed = true; pending.delete(path) } })
        if (!claimed) pending.add(path)
        results.push(...extra)
      }
      for (const result of results) console.log(watchLogLine(formatDispatchResult(result)))
    } finally { running = false }
  }
  try {
    await processOnce()
    if (!values.once) await waitForInterrupt(processOnce, interval)
  } finally { for (const watcher of watchers.values()) watcher.close() }
}

function formatDispatchResult(result) {
  return [result.action, result.id ?? result.event?.handoff?.metadata?.id, result.reason].filter(Boolean).join(": ")
}

async function register({ values, state, config }) {
  rejectCaptureOutsideLaneStart(values)
  if (!values.worktree) throw new Error("lane register requires --worktree <path>")
  const worktreePath = await realpath(values.worktree)
  const maxRounds = positiveInteger(values["max-rounds"], DEFAULT_MAX_ROUNDS, "--max-rounds")
  const roles = rolesFor(values, config)
  await Promise.all([assertHarnessAvailable(roles.author), assertHarnessAvailable(roles.reviewer)])
  await Promise.all([provisionWorktreeHarnessRequirements({ root: ROOT, harness: roles.author, worktreePath }), provisionWorktreeHarnessRequirements({ root: ROOT, harness: roles.reviewer, worktreePath })])
  const aoe = laneAoe(new AoeClient())
  const pair = await registerLane({ aoe, state, worktreePath, maxRounds, roles, pair: explicitPair(values), createSessions: values["create-sessions"] })
  console.log(`registered: ${worktreePath}\t${pair.authorSessionId}\t${pair.reviewerSessionId}`)
}

async function launch({ values, state }) {
  if (!values.repo || !values.issue) throw new Error("lane start requires --repo <path> and --issue <number>")
  const issueNumber = positiveInteger(values.issue, undefined, "--issue")
  const repoPath = await realpath(values.repo)
  const config = await loadLaneConfig({ repoPath, configPath: values.config })
  const provider = workspaceProvider(config)
  const clove = provider === "clove" ? new CloveClient() : null
  const humanReviewCriteria = await loadHumanReviewCriteria(repoPath)
  const roles = rolesFor(values, config)
  const investigationCapture = resolveInvestigation(values.investigate)
  if (investigationCapture) assertCaptureSupported(roles)
  const supportsPlanModel = ["codex", "opencode"].includes(roles.author.key)
  if (values["plan-model"] !== undefined && !supportsPlanModel) throw new Error("--plan-model is supported only when the author harness is OpenCode or Codex.")
  const authorModel = resolveHarnessModel(config, roles.author.key, "author", values["author-model"])
  const reviewerModel = resolveHarnessModel(config, roles.reviewer.key, "reviewer", values["reviewer-model"])
  const configuredPlanModel = values["plan-model"] ?? (supportsPlanModel && values.planning !== "never" ? resolveHarnessModel(config, roles.author.key, "planning") : undefined)
  const classifierModel = resolveHarnessModel(config, roles.author.key, "classifier", values["classifier-model"])
    ?? authorModel
  await assertLaneModels([
    { harness: roles.author, model: authorModel, role: "author" },
    { harness: roles.reviewer, model: reviewerModel, role: "reviewer" },
    { harness: roles.author, model: configuredPlanModel, role: "planning" },
  ], { cwd: repoPath })
  await Promise.all([assertHarnessAvailable(roles.author), assertHarnessAvailable(roles.reviewer)])
  let planningReason = null
  const explicitPlanning = values.planning === "always" || values.planning === "never"
  const classifier = !explicitPlanning ? await prepareHarnessPreflight(roles.author, { model: classifierModel }) : null
  try {
    const issue = await readIssue(repoPath, issueNumber)
    await withIssueLane({ state, issue, run: async () => {
      const fallback = fallbackLanePreflight(issue)
      const preflight = explicitPlanning ? fallback : await chooseLanePreflight(issue, classifier.run, {
        onFallback: (error) => { planningReason = summarizePreflightError(error) },
      })
      const planning = resolvePlanning(values.planning, preflight.planning)
      const planningSource = explicitPlanning ? "override" : planningReason ? "fallback" : "classifier"
      console.error(`lane preflight: source=${planningSource} planning=${planning}${planningReason ? ` reason=${planningReason}` : ""}`)
      const planModel = planning === "required" ? configuredPlanModel : roles.author.key === "opencode" ? values["plan-model"] : undefined
      const names = values.branch
        ? { branch: values.branch, worktreeName: values["worktree-name"] ?? fallback.worktreeName }
        : preflight
      const maxRounds = positiveInteger(values["max-rounds"], DEFAULT_MAX_ROUNDS, "--max-rounds")
      const workflowId = randomUUID()
      const baseOpeningPrompt = values.prompt
        ? `${values.prompt}\n\nTARS workflow metadata for the first handoff: workflow_id ${workflowId}, round 1.`
        : planning === "required"
          ? planOpeningPrompt(issue, workflowId)
          : issueOpeningPrompt(issue, workflowId)
      const criteriaText = Object.entries(humanReviewCriteria).map(([name, description]) => `- ${name}: ${description}`).join("\n")
      const openingPrompt = `${baseOpeningPrompt}\n\nWhen blocked on developer input, run tars lane request-human --kind input --worktree <this-worktree> --reason <question and context>, wait for the developer, then run tars lane resolve-human --outcome intervened --worktree <this-worktree> --summary <direction>. Confirm each queued event using tars lane human-status --worktree <this-worktree>.\n\nHuman-review criteria for this lane:\n${criteriaText}\n${planning === "required" ? "Include a Human Review Impact section in the plan assessing each criterion. In every plan-review handoff list matched names under human_review_criteria (omit the field when none match); either the author or reviewer can flag a match. Commit the plan and use tars handoff publish for the request. Do not begin implementation before TARS releases the gate." : "If implementation may match a criterion, stop before making that change; run tars lane request-human --kind implementation-review --worktree <this-worktree> --criterion <name> --reason <explanation>, and wait for the developer. After intervention, run tars lane resolve-human --outcome intervened --worktree <this-worktree> --summary <direction>."}`
      const lane = await startLane({
        aoe: laneAoe(new AoeClient()),
        state,
        repoPath,
        issue,
        branch: names.branch,
        worktreeName: values["worktree-name"] ?? names.worktreeName,
        maxRounds,
        planning,
        planningSource,
        planningReason,
        authorModel, reviewerModel, planModel, roles,
        investigationCapture, humanReviewCriteria,
        clove,
        provision: async (worktreePath) => {
          await Promise.all([provisionWorktreeHarnessRequirements({ root: ROOT, harness: roles.author, worktreePath }), provisionWorktreeHarnessRequirements({ root: ROOT, harness: roles.reviewer, worktreePath })])
          await provisionConfiguredWorktreeFiles({ config, repoPath, worktreePath })
        },
        openingPrompt,
      })
      console.log(`started: ${lane.worktreePath}\t${lane.authorSessionId}\t${lane.reviewerSessionId}\t${names.branch}`)
    } })
  } finally {
    await classifier?.dispose()
  }
}

async function close({ values, state }) {
  if (values.worktree && values.issue) throw new Error("Specify either --worktree <path> or --issue <number>, not both.")
  if (!values.worktree && !values.issue) throw new Error("lane close requires --worktree <path> or --issue <number>")
  const worktreePath = values.worktree
    ? await realpath(values.worktree).catch((error) => { if (error.code === "ENOENT") return resolve(values.worktree); throw error })
    : worktreeForIssue(state, positiveInteger(values.issue, undefined, "--issue"))
  await closeLane({ aoe: laneAoe(new AoeClient()), state, worktreePath, force: values.force })
  console.log(`closed: ${worktreePath}`)
}

async function evidence({ values, state }) {
  if (values.worktree && values.issue) throw new Error("Specify either --worktree <path> or --issue <number>, not both.")
  if (!values.worktree && !values.issue) throw new Error("lane evidence requires --worktree <path> or --issue <number>")
  const worktreePath = values.worktree
    ? await realpath(values.worktree)
    : worktreeForIssue(state, positiveInteger(values.issue, undefined, "--issue"))
  const result = await prepareLaneEvidence({ state, aoe: new AoeClient(), worktreePath, force: values.force })
  console.log(`Evidence snapshot ${result.reused ? "reused" : "created"}: ${result.snapshotId}`)
  console.log(`Snapshot cutoff: ${result.cutoff}; expires: ${result.expiresAt}`)
  for (const [role, source] of Object.entries(result.coverage)) {
    const detail = source.harness === "codex"
      ? `${source.bundleCount ?? 0} bundles, ${source.reducedBytes ?? 0} reduced bytes`
      : `${source.bytes ?? 0} export bytes, ${source.messageCount ?? "unknown"} messages, session ${source.nativeSessionId ?? "unknown"}`
    console.log(`${role}: ${source.status} (${source.harness})${source.status === "unavailable" ? `: ${source.reason}` : `; ${detail}`}`)
  }
  for (const gap of result.gaps) console.log(`  coverage gap: ${gap}`)
  console.log(`SQLite: ${result.directory}/evidence.sqlite (${result.sizeBytes} bytes; ${result.eventCount} events)`)
  console.log("Evidence cached only; progressive analysis is not available yet.")
}

async function evidenceCache({ action, values }) {
  const cache = new EvidenceSnapshots()
  if (action === "remove-index") {
    if (!values["snapshot-id"]) throw new Error("lane remove-index requires --snapshot-id <id>")
    await cache.remove(values["snapshot-id"])
    console.log(`Removed evidence snapshot ${values["snapshot-id"]}`)
  } else if (action === "prune-indexes") {
    const removed = await cache.prune()
    console.log(`Pruned ${removed.length} expired evidence snapshots`)
  } else {
    for (const snapshot of await cache.list()) {
      console.log(`${snapshot.snapshotId}\t${snapshot.usable ? "usable" : "expired/incompatible"}\t${snapshot.sizeBytes} bytes\texpires=${snapshot.expiresAt}\t${snapshot.directory}`)
    }
  }
}

async function evidenceQuery({ method, values }) {
  const number = (key) => {
    if (values[key] === undefined) return undefined
    if (!/^\d+$/.test(values[key]) || !Number.isSafeInteger(Number(values[key]))) throw new Error(`--${key} must be a nonnegative integer.`)
    return Number(values[key])
  }
  const time = (key) => {
    if (values[key] === undefined) return undefined
    const value = /^\d+$/.test(values[key]) ? Number(values[key]) : Date.parse(values[key])
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`--${key} must be an ISO timestamp or Unix milliseconds.`)
    return value
  }
  const filters = {}
  for (const [flag, key] of [["block-id", "blockId"], ["source-id", "sourceId"], ["message-id", "messageId"],
    ["role", "role"], ["event-type", "eventType"], ["tool-name", "toolName"], ["action", "action"],
    ["path", "path"], ["path-under", "pathUnder"], ["query", "query"]]) {
    if (values[flag] !== undefined) filters[key] = values[flag]
  }
  for (const [key, value] of [["minVisibleOutputBytes", number("min-visible-output-bytes")], ["from", time("from")], ["to", time("to")]]) {
    if (value !== undefined) filters[key] = value
  }
  const answer = await queryEvidence({ snapshotId: values["snapshot-id"], method, filters,
    cache: new EvidenceSnapshots({ root: values["cache-root"] }),
    cursor: values.cursor, readerLease: values["reader-lease"], eventId: values["event-id"],
    field: values.field, fieldPath: values["field-path"], fieldKey: values["field-key"],
    lineStart: number("line-start"), lineEnd: number("line-end"), byteStart: number("byte-start"), byteEnd: number("byte-end") })
  console.log(JSON.stringify(answer))
}

async function validateAnalystFile(values) {
  if (!values.file || !values.context) throw new Error("validate-report requires --file and --context from the analyst dispatch.")
  const context = await readReportFile(values.context)
  if (!context.snapshotId || !context.worktreePath || !context.question || !context.readerLease || !context.cacheRoot) throw new Error("Invalid report validation context.")
  await validateInvestigationReport(await readReportFile(values.file), context, { cache: new EvidenceSnapshots({ root: context.cacheRoot }) })
  console.log(JSON.stringify({ valid: true, snapshotId: context.snapshotId }))
}

async function investigateLane({ values, state }) {
  if (values.worktree && values.issue) throw new Error("Specify either --worktree <path> or --issue <number>, not both.")
  if (!values.worktree && !values.issue) throw new Error("lane investigate requires --worktree <path> or --issue <number>")
  const question = await resolveInvestigationQuestion({ question: values.question, adHoc: values["ad-hoc"], guidance: values["report-guidance"] })
  if (values.output) {
    try {
      await lstat(values.output)
      throw new Error(`EEXIST: report destination already exists: ${values.output}`)
    } catch (error) { if (error.code !== "ENOENT") throw error }
  }
  const worktreePath = values.worktree ? await realpath(values.worktree) : worktreeForIssue(state, positiveInteger(values.issue, undefined, "--issue"))
  const cache = new EvidenceSnapshots()
  const snapshot = await prepareLaneEvidence({ state, aoe: new AoeClient(), worktreePath, cache })
  console.error(`Evidence snapshot ${snapshot.reused ? "reused" : "created"}: ${snapshot.snapshotId}; collected ${snapshot.createdAt}; cutoff ${snapshot.cutoff ?? snapshot.asOf}; ${snapshot.sizeBytes} bytes.`)
  for (const gap of snapshot.gaps) console.error(`Evidence gap: ${gap}`)
  const lane = state.lane(worktreePath)
  if (!lane) throw new Error(`No active lane for ${worktreePath}.`)
  await assertQuiet(new AoeClient(), lane)
  const model = values["analyst-model"] ?? (lane.authorHarness === "codex" ? lane.authorModel : lane.reviewerHarness === "codex" ? lane.reviewerModel : undefined)
  const controller = new AbortController()
  const interrupt = () => controller.abort()
  process.once("SIGINT", interrupt); process.once("SIGTERM", interrupt)
  try {
    const answer = await runInvestigationAnalyst({ snapshot, worktreePath, question, model, cache, signal: controller.signal })
    const report = renderInvestigationReport({ answer, snapshot, worktreePath })
    if (values.output) await writeFile(values.output, report, { flag: "wx", mode: 0o600 })
    console.log(report.trimEnd())
    if (values.output) console.error(`Markdown report written to ${values.output}`)
  } finally { process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", interrupt) }
}

async function recover({ values, state }) {
  if (!values.worktree) throw new Error("lane recover requires --worktree <path>")
  if (!values.role) throw new Error("lane recover requires --role author or --role reviewer")
  // A trashed worktree does not exist at its registered path, so `realpath`
  // cannot be used here. Lanes are stored by their absolute, normalized path.
  const worktreePath = resolve(values.worktree)
  const result = await recoverLane({ aoe: laneAoe(new AoeClient()), state, worktreePath, role: values.role })
  console.log(`recovered: ${worktreePath}\t${result.role}\t${result.sessionId}\trestored=${result.restored}\tstarted=${result.started}\tlane=${result.lane.state}`)
}

async function setMaxRounds({ values, state }) {
  if (values.worktree && values.issue) throw new Error("Specify either --worktree <path> or --issue <number>, not both.")
  if (!values.worktree && !values.issue) throw new Error("lane set-max-rounds requires --worktree <path> or --issue <number>")
  if (!values["max-rounds"] && !values["review-budget"]) {
    throw new Error("lane set-max-rounds requires --max-rounds <number> or --review-budget <number>")
  }
  const worktreePath = values.worktree
    ? await realpath(values.worktree)
    : worktreeForIssue(state, positiveInteger(values.issue, undefined, "--issue"))
  const maxRounds = positiveInteger(values["max-rounds"], undefined, "--max-rounds")
  const reviewBudget = positiveInteger(values["review-budget"], undefined, "--review-budget")
  const lane = setLaneLimits({ state, worktreePath, maxRounds, reviewBudget, resume: values.resume })
  console.log(`limits: ${worktreePath}\tmax-rounds=${lane.maxRounds}\treview-budget=${lane.reviewBudget ?? "unset"}\tstate=${lane.state}`)
}

async function validateHandoff({ values }) {
  if (!values.path) throw new Error("handoff validate requires --path <path>")
  const handoff = await readHandoff(values.path)
  const errors = validateWorkflowHandoff(handoff)
  if (!errors.length) errors.push(...await validateHandoffCommit(handoff, values.worktree ?? process.cwd()))
  if (errors.length) throw new Error(`Invalid handoff ${values.path}: ${errors.join(", ")}`)
  console.log(`valid: ${values.path}`)
}

function explicitPair(values) {
  if (values["author-session"] && values["reviewer-session"]) return { authorSessionId: values["author-session"], reviewerSessionId: values["reviewer-session"] }
  if (values["author-session"] || values["reviewer-session"]) throw new Error("Specify both --author-session and --reviewer-session, or neither.")
  return null
}

async function resume({ values, state, diagnose = false }) {
  if (values.worktree && values.issue) throw new Error("Specify either --worktree <path> or --issue <number>, not both.")
  if (!values.worktree && !values.issue) throw new Error("lane resume requires --worktree <path> or --issue <number>")
  const worktreePath = values.worktree
    ? await realpath(values.worktree)
    : worktreeForIssue(state, positiveInteger(values.issue, undefined, "--issue"))
  if (diagnose) {
    if (values.dispatch || values["create-sessions"] || values["retry-compaction"]) throw new Error("lane diagnose is read-only; use lane resume for recovery")
    console.log(formatAnalysis(await analyzeLane({ aoe: new AoeClient(), state, worktreePath })))
    return
  }
  const result = await resumeLane({
    // Pass the raw client: processLane needs runningSessions(), which laneAoe() does not expose.
    aoe: new AoeClient(),
    state,
    worktreePath,
    dispatch: true,
    unblock: true,
    createSessions: values["create-sessions"],
    retryCompaction: values["retry-compaction"],
  })
  console.log(formatAnalysis(result.analysis))
  if (result.action) console.log(`dispatched: ${formatDispatchResult(result.action)}`)
}

async function selectPair(aoe, worktreePath, values, roles) {
  const explicit = explicitPair(values)
  if (explicit) return explicit
  try {
    return await discoverPair(aoe, worktreePath, roles)
  } catch (error) {
    if (!values["create-sessions"]) throw error
    return createPair(aoe, worktreePath, roles)
  }
}

function printStatus(state) {
  for (const lane of state.allLanes()) {
    const owner = state.cloveWorkspace(lane.worktreePath)
    if ((!lane.authorSessionId || !lane.reviewerSessionId) && !owner) continue
    const review = state.humanPlanReview(lane.worktreePath)
    const intervention = state.interventionRequests(lane.worktreePath).find(item => item.status === "open")
    console.log(`${lane.worktreePath}\t${lane.state}\t${lane.planning}\t${lane.planningSource}\t${lane.planningReason ?? "-"}\t${lane.authorHarness}\t${lane.authorSessionId}\t${lane.reviewerHarness}\t${lane.reviewerSessionId}${owner ? `\tworkspace=clove\tworkspace-phase=${owner.phase}${owner.phase !== "ready" ? " (retry lane close)" : ""}` : ""}${review ? `\thuman-review=${review.status}\tplan=${review.evidence.commit}\tverdict=${review.verdictId}\tnotification=${review.notification?.status ?? "not-sent"}` : ""}${intervention ? `\thuman-input=${intervention.id}\treason=${intervention.reason}\tnotification=${intervention.notification?.status}` : ""}`)
  }
}

function defaultStatePath() {
  const stateHome = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state")
  return join(stateHome, "agent-review-loop", "state.sqlite")
}

function positiveInteger(value, fallback, name) {
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`)
  return parsed
}

function watchLogLine(message) {
  return `[${watchTimeFormat.format(new Date())}] ${message}`
}

function logWatchError(error) {
  console.error(watchLogLine(error instanceof Error ? error.message : error))
}

async function waitForInterrupt(tick, interval) {
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      void tick().catch(logWatchError)
    }, interval)
    process.once("SIGINT", () => {
      clearInterval(timer)
      resolve()
    })
  })
}

function printUsage() {
  console.log(`Usage:
  tars start --worktree <path> [--author <harness> --reviewer <harness>] [--author-session <id> --reviewer-session <id> | --create-sessions] [--once]
  tars watch [--once]
  tars handoff validate --path <handoff-file>
  tars handoff publish --file <draft-path> [--worktree <path>]
  tars lane register --worktree <path> [--author <harness> --reviewer <harness>] [--author-session <id> --reviewer-session <id> | --create-sessions]
  tars lane start --repo <path> --issue <number> [--author <harness> --reviewer <harness>] [--author-model <model> --reviewer-model <model>] [--classifier-model <model>] [--planning auto|always|never] [--plan-model <model>] [--investigate capture] [--branch <name>] [--worktree-name <name>] [--prompt <text>]
  tars lane close (--worktree <path> | --issue <number>) [--force]
  tars lane approve-plan (--worktree <path> | --issue <number>) --plan-commit <sha> --verdict-id <id> --excerpt <approval> [--timestamp <ISO-time>]
  tars lane plan-feedback (--worktree <path> | --issue <number>) --plan-commit <sha> --verdict-id <id> --feedback <text> [--timestamp <ISO-time>]
  tars lane halt-for-human (--worktree <path> | --issue <number>) --criterion <name> --reason <explanation>
  tars lane request-human (--worktree <path> | --issue <number>) --kind input|implementation-review --reason <text> [--criterion <name>] [--context-url <https-url>]
  tars lane resolve-human (--worktree <path> | --issue <number>) --outcome intervened|approved|feedback [--request-id <id>] [--summary <text>] [--resume-state <state>] [--plan-commit <sha> --verdict-id <id>] [--excerpt <text> | --feedback <text>]
  tars lane recover-human-notification (--worktree <path> | --issue <number>) --request-id <id> --outcome sent|retry
  tars lane human-status --worktree <path>
  tars lane set-max-rounds (--worktree <path> | --issue <number>) [--max-rounds <number> | --review-budget <number>] (at least one required) [--resume]
  tars lane recover --worktree <path> --role author|reviewer
  tars lane resume (--worktree <path> | --issue <number>) [--dispatch] [--create-sessions] [--retry-compaction]
  tars lane diagnose (--worktree <path> | --issue <number>)
  tars lane evidence (--worktree <path> | --issue <number>) [--force]
  tars lane evidence overview --snapshot-id <id> [--cursor <cursor>]
  tars lane evidence list_events --snapshot-id <id> [--role author|reviewer] [--block-id <id>] [--event-type <type>] [--tool-name <name>] [--action <kind>] [--path <exact-path> | --path-under <directory>] [--query <exact-query>] [--min-visible-output-bytes <bytes>] [--from <time>] [--to <time>] [--cursor <cursor>]
  tars lane evidence get_event_content --snapshot-id <id> --event-id <id> --field <field-id> [--line-start <line>] [--line-end <line>] [--byte-start <byte>] [--byte-end <byte>] [--cursor <cursor>]
  tars lane evidence get_event_details --snapshot-id <id> --event-id <id> [--field <field-id> | --field-path <JSON-pointer>] [--cursor <cursor>]
  tars lane indexes
  tars lane remove-index --snapshot-id <id>
  tars lane prune-indexes
  tars lane investigate (--worktree <path> | --issue <number>) [--question navigation-efficiency | --ad-hoc <text>] [--report-guidance <text>] [--analyst-model <model>] [--output <markdown-path>]
  tars lane investigate validate-report --file <answer.json> --context <assigned-context.json>
  tars status

Model names for --author-model and --reviewer-model use the selected harness's syntax:
  Codex:    bare model ID, e.g. --author codex --author-model gpt-6-luna
  OpenCode: provider/model, e.g. --author opencode --author-model openai/gpt-6-luna
  Other harnesses: use their native model names.
  --plan-model takes a bare model ID for Codex or provider/model for OpenCode.
  --classifier-model selects the isolated classifier model using the author harness syntax.
  Classifier model precedence: --classifier-model, configured classifier model,
  resolved author model, then the harness default. OpenCode validates this selection
  in its isolated --pure environment; use --classifier-model if the author model is unavailable there.
  Omit a model flag to use the configured TARS role model or the harness default.`)
}

function resolveInvestigation(value) {
  if (value === undefined) return false
  if (value === "capture") return true
  throw new Error("--investigate must be capture")
}

function rejectCaptureOutsideLaneStart(values) {
  if (values.investigate !== undefined) throw new Error("--investigate capture is supported only by tars lane start for newly launched sessions.")
}

function laneAoe(client) {
  return {
    discoverPair: (worktreePath, roles) => discoverPair(client, worktreePath, roles),
    createPair: (worktreePath, roles) => createPair(client, worktreePath, roles),
    findOrCreateWorktreeSession: async (repoPath, branch, title, options = {}) => {
      const existing = await findWorktreeSession(client, repoPath, branch, options.tool)
      if (existing && options.requireNew) throw new Error(`lane start requires a new ${options.tool} session so models can be validated before launch; found existing AoE session ${existing.id} for branch ${branch}. Use lane register/watch for an existing lane.`)
      return existing ?? client.createWorktreeSession(repoPath, branch, title, options)
    },
    addSession: (worktreePath, tool, title, options) => client.addSession(worktreePath, tool, title, options),
    attachWorktreeSession: (repoPath, branch, title, command, options) => client.attachWorktreeSession(repoPath, branch, title, command, options),
    moveSessionToGroup: (sessionId, group) => client.moveSessionToGroup(sessionId, group),
    deleteGroup: (group) => client.deleteGroup(group),
    send: (sessionId, message) => client.send(sessionId, message),
    listSessions: () => client.listSessions(),
    listTrashedSessionIds: () => client.listTrashedSessionIds(),
    runtimeSessions: (options) => client.runtimeSessions(options),
    restoreSession: (sessionId) => client.restoreSession(sessionId),
    startSession: (sessionId) => client.startSession(sessionId),
    removeSession: (sessionId, options) => client.removeSession(sessionId, options),
  }
}

function resolvePlanning(value, suggested) {
  if (value === undefined || value === "auto") return suggested
  if (value === "always") return "required"
  if (value === "never") return "not_required"
  throw new Error("--planning must be auto, always, or never")
}

function summarizePreflightError(error) {
  let detail = error?.stderr?.trim() || error?.stdout?.trim() || error?.message || String(error)
  // Node's execFile error message repeats the entire command before the
  // useful subprocess output. Prefer the latter even when stderr is absent.
  if (detail.startsWith("Command failed:") && detail.includes("\n")) detail = detail.slice(detail.indexOf("\n") + 1)
  return detail.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\s+/g, " ").slice(0, 500)
}

async function findWorktreeSession(client, repoPath, branch, tool) {
  return findActiveWorktreeSession(await client.listSessions(), repoPath, branch, tool)
}

await main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
