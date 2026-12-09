import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

/** Capture the exact committed plan and verdict that an approval refers to. */
export async function capturePlanEvidence({ worktreePath, planPath, verdictPath }) {
  const root = resolve(worktreePath)
  const absolutePlan = resolve(root, planPath)
  const target = relative(root, absolutePlan)
  if (!target || target === ".." || target.startsWith(`..${sep}`) || isAbsolute(target)) {
    throw new Error("Plan must be a file inside the lane worktree")
  }
  const git = async (...args) => (await execFileAsync("git", ["-C", root, ...args])).stdout.trim()
  const commit = await git("rev-parse", "--verify", "HEAD^{commit}")
  // Resolve the literal tree path through ls-tree, avoiding revision syntax in
  // user-supplied paths and rejecting untracked files.
  const entry = await git("ls-tree", "-z", commit, "--", `:(literal)${target}`)
  const match = entry.match(/^100(?:644|755) blob ([0-9a-f]{40,64})\t([^\0]+)\0?$/)
  if (!match || match[2] !== target) throw new Error("Plan must be a tracked regular file at HEAD")
  const committed = await execFileAsync("git", ["-C", root, "cat-file", "blob", match[1]], { encoding: "buffer" })
  const current = await readFile(absolutePlan)
  if (!current.equals(committed.stdout)) throw new Error("Plan has uncommitted changes")
  const verdict = await readFile(verdictPath)
  return { commit, planPath: target, planBlob: match[1], verdictHash: createHash("sha256").update(verdict).digest("hex") }
}

/** Approval is valid only while every part of its evidence still matches. */
export function samePlanEvidence(left, right) {
  return Boolean(left && right && ["commit", "planPath", "planBlob", "verdictHash"].every((key) => typeof left[key] === "string" && left[key] === right[key]))
}
