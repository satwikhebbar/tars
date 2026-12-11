import { readFile } from "node:fs/promises"

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/
const WORKFLOW_TYPES = new Set(["plan-review", "plan-review-verdict", "implementation-response", "code-review"])
const SCENARIO_ID = /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/
const LIVE_TEST_RESULT = /^([A-Za-z0-9][A-Za-z0-9_.:/-]*) (Passed|Failed|Blocked) ([0-9a-f]{40}|[0-9a-f]{64})$/

/** Reads the deliberately small YAML subset used by the agent handoff protocol. */
export async function readHandoff(path) {
  const contents = await readFile(path, "utf8")
  const match = contents.match(FRONTMATTER)
  if (!match) return null
  return { path, metadata: parseFrontmatter(match[1]) }
}

/** Parses scalar keys and simple string lists without adding a runtime dependency. */
export function parseFrontmatter(source) {
  const metadata = {}
  let listKey = null
  for (const rawLine of source.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trimStart().startsWith("#")) continue
    const list = rawLine.match(/^\s+-\s+(.+)$/)
    if (list && listKey) {
      metadata[listKey].push(parseScalar(list[1]))
      continue
    }
    const keyValue = rawLine.match(/^([A-Za-z_][\w-]*):\s*(.*)$/)
    if (!keyValue) {
      listKey = null
      continue
    }
    const [, key, rawValue] = keyValue
    if (!rawValue.trim()) {
      metadata[key] = []
      listKey = key
      continue
    }
    metadata[key] = parseScalar(rawValue, key === "head_commit")
    listKey = null
  }
  return metadata
}

/** Returns only actionable, protocol-v2 handoffs. */
export function isWorkflowHandoff(handoff) {
  return validateWorkflowHandoff(handoff).length === 0
}

/** Identifies a handoff intended for the review-loop protocol, even if incomplete. */
export function isWorkflowHandoffCandidate(handoff) {
  return Boolean(handoff?.metadata && WORKFLOW_TYPES.has(handoff.metadata.type))
}

/** Returns deterministic protocol errors; an empty array means the handoff is actionable. */
export function validateWorkflowHandoff(handoff, { requiresReopen = false } = {}) {
  if (!handoff?.metadata) return ["missing YAML frontmatter"]
  const { metadata } = handoff
  const errors = []
  if (!WORKFLOW_TYPES.has(metadata.type)) return ["unsupported or missing type"]
  if (typeof metadata.id !== "string" || !metadata.id.trim()) errors.push("missing id")
  if (!(typeof metadata.workflow_id === "string" && metadata.workflow_id.trim()) && !Number.isInteger(metadata.workflow_id)) errors.push("missing workflow_id")
  if (!Number.isInteger(metadata.round) || metadata.round < 1) errors.push("missing positive integer round")
  if (metadata.type === "plan-review" && (!Array.isArray(metadata.target) || metadata.target.length === 0)) errors.push("missing target")
  if (metadata.type === "implementation-response" && (typeof metadata.head_commit !== "string" || !metadata.head_commit.trim())) errors.push("missing head_commit")
  if (requiresReopen && metadata.type === "implementation-response" && metadata.reopen !== true) errors.push("approved lane requires reopen: true")
  if (["plan-review-verdict", "code-review"].includes(metadata.type) && !["approved", "changes_requested", "blocked"].includes(metadata.outcome)) errors.push("missing valid outcome")
  if (metadata.live_test_results !== undefined) {
    if (metadata.type !== "implementation-response" || !Array.isArray(metadata.live_test_results) ||
        metadata.live_test_results.some(value => typeof value !== "string" || !LIVE_TEST_RESULT.test(value))) {
      errors.push("live_test_results must be an implementation-response list of '<scenario-id> <Passed|Failed|Blocked> <full-commit-sha>'")
    } else if (new Set(metadata.live_test_results.map(value => value.split(" ")[0])).size !== metadata.live_test_results.length) {
      errors.push("live_test_results must contain at most one result per scenario")
    }
  }
  const { live_tests_required: required, live_tests_retired: retired } = metadata
  if ((required !== undefined || retired !== undefined) &&
      (metadata.type !== "code-review" || typeof metadata.responds_to !== "string" || !metadata.responds_to.trim())) {
    errors.push("live-test requirements and retirements require a code-review with responds_to")
  }
  if (required !== undefined && (!Array.isArray(required) || required.some(id => typeof id !== "string" || !SCENARIO_ID.test(id)))) {
    errors.push("live_tests_required must be a block list of scenario IDs")
  }
  const retiredIds = Array.isArray(retired) ? retired.map(value => typeof value === "string" ? value.match(/^(\S+) \S.*$/)?.[1] : null) : null
  if (retired !== undefined && (!retiredIds || retiredIds.some(id => !id || !SCENARIO_ID.test(id)))) {
    errors.push("live_tests_retired must be a block list of '<scenario-id> <reason>'")
  }
  if (Array.isArray(required) && retiredIds?.some(id => required.includes(id))) {
    errors.push("a live scenario cannot be required and retired in the same verdict")
  }
  if (metadata.type === "plan-review-verdict" && metadata.outcome === "approved") {
    const hasBudget =
      (Number.isInteger(metadata.review_budget) && metadata.review_budget > 0) ||
      (Number.isInteger(metadata.review_budget_per_iteration) && metadata.review_budget_per_iteration > 0)
    if (!Number.isInteger(metadata.iteration_count) || metadata.iteration_count < 1 || !hasBudget) {
      errors.push("approved plan verdict requires positive iteration_count and review_budget or review_budget_per_iteration")
    }
  }
  return errors
}

function parseScalar(value, stringOnly = false) {
  const trimmed = value.trim()
  if (stringOnly) {
    const quoted = trimmed.match(/^(["'])(.*)\1$/)
    return quoted ? quoted[2] : trimmed
  }
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  if (trimmed === "true") return true
  if (trimmed === "false") return false
  const quoted = trimmed.match(/^(["'])(.*)\1$/)
  return quoted ? quoted[2] : trimmed
}
