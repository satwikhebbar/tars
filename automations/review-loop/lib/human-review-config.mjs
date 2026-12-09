import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { parseDocument } from "yaml"

export const DEFAULT_HUMAN_REVIEW_CRITERIA = Object.freeze({
  database: "Changes to database schema or the lifecycle of stored data, including creation, migration, retention, and deletion.",
  ux: "Changes to user-facing behavior or workflows.",
})

/** Read once at lane creation; callers persist the result with the lane. */
export async function loadHumanReviewCriteria(repoPath) {
  const path = join(repoPath, ".tars", "human-review.yaml")
  let source
  try { source = await readFile(path, "utf8") }
  catch (error) { if (error.code === "ENOENT") return { ...DEFAULT_HUMAN_REVIEW_CRITERIA }; throw error }
  const document = parseDocument(source, { uniqueKeys: true })
  if (document.errors.length) throw new Error(`Invalid human review criteria in ${path}: ${document.errors[0].message}`)
  const data = document.toJS()
  if (!data || typeof data !== "object" || Array.isArray(data) || !data.criteria || typeof data.criteria !== "object" || Array.isArray(data.criteria) || Object.keys(data).some(key => key !== "criteria")) {
    throw new Error(`Expected a criteria mapping in ${path}`)
  }
  const criteria = { ...DEFAULT_HUMAN_REVIEW_CRITERIA }
  for (const [name, description] of Object.entries(data.criteria)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || typeof description !== "string" || !description.trim()) throw new Error(`Invalid human review criterion ${name} in ${path}`)
    criteria[name] = description.trim()
  }
  return criteria
}
