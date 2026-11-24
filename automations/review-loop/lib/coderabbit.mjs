import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)
const HOUR_MS = 60 * 60_000
const RESPONSE_GRACE_MS = 15 * 60_000
const REVIEW_COMMAND = "@coderabbitai review"
const NOTICE = /<!-- This is an auto-generated comment: rate limited by coderabbit\.ai -->([\s\S]*?)<!-- end of auto-generated comment: rate limited by coderabbit\.ai -->/
const DELAY = /Next included review available in (?:(\d+) hours?(?:\s+(?:and\s+)?)?)?(?:(\d+) minutes?)?\./i
const REVIEW_REQUEST = /^@coderabbit(?:ai)? (?:full )?review$/i
const RATE_LIMITED_TITLE = "Review rate limited"

async function ghJson(args, cwd, exec = execFileAsync) {
  const { stdout } = await exec("gh", args, { cwd, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })
  return JSON.parse(stdout)
}

export async function readCodeRabbitStatus(worktreePath, { exec = execFileAsync } = {}) {
  let pr
  try {
    pr = await ghJson(["pr", "view", "--json", "url,state,isDraft,headRefOid"], worktreePath, exec)
  } catch (error) {
    if (/^no pull requests found for branch\b/im.test(error.stderr ?? "")) return null
    throw error
  }
  if (pr.state !== "OPEN" || pr.isDraft) return null

  const { hostname, pathname } = new URL(pr.url)
  const match = pathname.match(/^\/([^/]+\/[^/]+)\/pull\/(\d+)$/)
  if (!match || !/^[a-f0-9]{40}$/i.test(pr.headRefOid)) throw new Error(`Invalid PR identity for ${pr.url}`)
  const [, repo, number] = match
  const endpoint = `repos/${repo}/commits/${pr.headRefOid}/check-runs?check_name=CodeRabbit&filter=all&per_page=100`
  const checks = (await ghJson(["api", "--hostname", hostname, "--paginate", "--slurp", endpoint], worktreePath, exec))
    .flatMap((page) => page.check_runs)
    .filter((check) => check.app?.slug === "coderabbitai")
    .sort((a, b) => b.id - a.id)
  const check = checks[0]
  const completedChecks = checks
    .filter((run) => run.status === "completed")
    .map((run) => ({
      key: `${run.id}:${run.completed_at}`,
      completedAt: Date.parse(run.completed_at),
      rateLimited: run.output?.title === RATE_LIMITED_TITLE,
    }))
    .filter(({ completedAt }) => Number.isFinite(completedAt))
  const status = {
    prUrl: pr.url, headSha: pr.headRefOid, completedChecks,
    inProgress: Boolean(check && check.status !== "completed"),
  }
  if (status.inProgress || !completedChecks[0]?.rateLimited) return status

  // gh pr view omits the edit timestamp on some comments. The REST endpoint
  // supplies updated_at for the in-place edits CodeRabbit makes to its notice.
  const commentEndpoint = `repos/${repo}/issues/${number}/comments`
  const comments = (await ghJson(["api", "--hostname", hostname, "--paginate", "--slurp", `${commentEndpoint}?per_page=100`], worktreePath, exec)).flat()
  const notices = comments
    .filter(({ user }) => user?.login === "coderabbitai[bot]")
    .map((comment) => ({ updatedAt: Date.parse(comment.updated_at), text: comment.body?.match(NOTICE)?.[1] }))
    .filter(({ updatedAt, text }) => text && Number.isFinite(updatedAt))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const notice = notices[0]
  if (!notice) return status

  const limited = completedChecks[0]
  // The notice is edited in place. Match the current head where the notice gives
  // a commit range, and ignore an older notice while a new check is publishing.
  const noticeHead = notice.text.match(/\band ([a-f0-9]{40})\./i)?.[1]
  if ((noticeHead && noticeHead !== pr.headRefOid) || notice.updatedAt < limited.completedAt - 60_000) return status

  const delay = notice.text.match(DELAY)
  if (!delay?.[1] && !delay?.[2]) return status
  const waitMinutes = Number(delay?.[1] ?? 0) * 60 + Number(delay?.[2] ?? 0)
  const rateLimitedAt = Math.max(notice.updatedAt, limited.completedAt)
  const manualRequestAt = comments
    .filter((comment) => REVIEW_REQUEST.test(comment.body?.trim() ?? ""))
    .reduce((latest, comment) => Math.max(latest, Date.parse(comment.created_at) || 0), 0)
  return {
    ...status,
    checkId: limited.key,
    firstLimitedAt: Math.min(...completedChecks.filter((run) => run.rateLimited).map((run) => run.completedAt)),
    retryAt: rateLimitedAt + waitMinutes * 60_000,
    manualRequestAt: manualRequestAt >= rateLimitedAt ? manualRequestAt : 0,
    commentEndpoint,
    hostname,
    worktreePath,
  }
}

async function requestCodeRabbitReview({ hostname, commentEndpoint, worktreePath }) {
  const comment = await ghJson(["api", "--hostname", hostname, "--method", "POST", commentEndpoint, "-f", `body=${REVIEW_COMMAND}`], worktreePath)
  return comment.html_url
}

export function isCodeRabbitLane(lane) {
  return Boolean(lane && !["blocked", "invalid_handoff"].includes(lane.state))
}

/** Called under the watcher's shared CodeRabbit claim. */
export class CodeRabbitReviewQueue {
  constructor({ state, hourlyLimit, readStatus = readCodeRabbitStatus, requestReview = requestCodeRabbitReview }) {
    this.state = state
    this.hourlyLimit = hourlyLimit
    this.readStatus = readStatus
    this.requestReview = requestReview
  }

  async poll() {
    const recent = this.state.codeRabbitRequestsSince(Date.now() - HOUR_MS)
    const statuses = new Map()
    const results = []
    for (const lane of this.state.lanes().filter(isCodeRabbitLane)) {
      try {
        const status = await this.readStatus(lane.worktreePath)
        if (status) statuses.set(status.prUrl, status)
      } catch (error) {
        results.push({ action: "CodeRabbit poll failed", id: `${lane.worktreePath}: ${error.stderr?.trim() || error.message}` })
      }
    }

    const now = Date.now()
    let pending = false
    for (const request of recent) {
      const status = statuses.get(request.prUrl)
      const response = status?.headSha === request.headSha && status.completedChecks
        .filter((check) => check.key !== request.checkId && check.completedAt >= Math.floor(request.requestedAt / 1000) * 1000)
        .sort((a, b) => a.completedAt - b.completedAt)[0]
      if (response?.rateLimited) {
        this.state.rejectCodeRabbitRequest(request)
      } else if (!response && now - request.requestedAt < RESPONSE_GRACE_MS) {
        pending = true
      }
    }
    if (pending || [...statuses.values()].some(({ inProgress }) => inProgress)) return results
    if (this.state.codeRabbitRequestsSince(now - HOUR_MS).length >= this.hourlyLimit) return results

    const candidates = [...statuses.values()].filter(({ checkId }) => checkId)
    // A fresh limit notice applies to the shared allowance, including when a
    // manual review or an automatic review has taken the expected slot.
    if (candidates.some(({ retryAt, manualRequestAt }) => retryAt > now || now - manualRequestAt < RESPONSE_GRACE_MS)) return results
    candidates.sort((a, b) => a.firstLimitedAt - b.firstLimitedAt || a.prUrl.localeCompare(b.prUrl))
    for (const candidate of candidates) {
      if (!isCodeRabbitLane(this.state.lane(candidate.worktreePath))) continue
      // Reserve before posting. A crash or ambiguous network error cannot
      // trigger the same blocked check twice or bypass the rolling allowance.
      if (!this.state.reserveCodeRabbitRequest(candidate, Date.now())) continue
      try {
        const commentUrl = await this.requestReview(candidate)
        this.state.recordCodeRabbitComment(candidate, commentUrl)
        results.push({ action: "requested:coderabbit:review", id: commentUrl })
      } catch (error) {
        results.push({ action: "CodeRabbit request failed", id: `${candidate.prUrl}: ${error.stderr?.trim() || error.message}` })
      }
      break
    }
    return results
  }
}
