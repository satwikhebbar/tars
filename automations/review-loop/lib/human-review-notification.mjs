import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)

/** Construct an immutable GitHub link only after checking the remote branch. */
export async function prepareHumanReviewNotification({ worktreePath, issueUrl, review, exec = run }) {
  const issue = new URL(issueUrl)
  const match = /^\/([^/]+)\/([^/]+)\/issues\/(\d+)\/?$/.exec(issue.pathname)
  if (issue.protocol !== "https:" || !match) throw new Error("A GitHub issue URL is required for human review")
  const git = async (...args) => (await exec("git", args, { cwd: worktreePath })).stdout.trim()
  const branch = await git("branch", "--show-current")
  if (!branch) throw new Error("Cannot notify for a detached HEAD")
  const upstream = await git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}")
  const slash = upstream.indexOf("/")
  if (slash < 1) throw new Error("Plan branch has no configured remote upstream")
  const remote = upstream.slice(0, slash)
  const remoteBranch = upstream.slice(slash + 1)
  const remoteUrl = await git("remote", "get-url", remote)
  const repository = `${issue.hostname}/${match[1]}/${match[2]}`.toLowerCase()
  const normalized = remoteUrl.replace(/\.git$/, "").replace(/^https?:\/\//, "").replace(/^ssh:\/\/git@/, "").replace(/^git@([^:]+):/, "$1/").replace(/\/$/, "").toLowerCase()
  if (normalized !== repository) throw new Error("Plan upstream does not match the issue repository")
  const remoteRef = await git("ls-remote", "--heads", remote, `refs/heads/${remoteBranch}`)
  if (remoteRef.split(/\s+/)[0] !== review.evidence.commit) throw new Error("Push the reviewed plan commit to its upstream before notification")
  const { stdout } = await exec("gh", ["api", "--hostname", issue.hostname, "user", "--jq", ".login"], { cwd: worktreePath })
  const login = stdout.trim()
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(login)) throw new Error("Cannot identify the authenticated GitHub user")
  const path = review.evidence.planPath.split("/").map(encodeURIComponent).join("/")
  const planUrl = `${issue.origin}/${match[1]}/${match[2]}/blob/${review.evidence.commit}/${path}`
  const marker = `<!-- tars-human-review:${review.verdictId}:${review.evidence.commit} -->`
  return { marker, planUrl, body: `${marker}\n@${login} human review is requested for this plan.\n\n[Review the plan](${planUrl})\n\nLane: \`${worktreePath}\`\nCriteria: ${review.criteria.join(", ")}\nReviewer verdict: \`${review.verdictId}\`\n\nPlease give the author feedback or explicitly approve this plan.` }
}

/** Call only after durably recording that delivery is in progress. */
export async function sendHumanReviewNotification(options) {
  const prepared = await prepareHumanReviewNotification(options)
  const exec = options.exec ?? run
  await exec("gh", ["issue", "comment", options.issueUrl, "--body", prepared.body], { cwd: options.worktreePath })
  return prepared
}
