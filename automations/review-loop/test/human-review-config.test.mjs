import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { DEFAULT_HUMAN_REVIEW_CRITERIA, loadHumanReviewCriteria } from "../lib/human-review-config.mjs"

test("criteria accept named YAML descriptions and reject malformed configuration", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tars-criteria-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  assert.deepEqual(await loadHumanReviewCriteria(root), DEFAULT_HUMAN_REVIEW_CRITERIA)
  await mkdir(join(root, ".tars"))
  const path = join(root, ".tars", "human-review.yaml")
  await writeFile(path, 'criteria:\n  payments-api: "Any change to the API: endpoints or interface"\n')
  assert.deepEqual(await loadHumanReviewCriteria(root), { ...DEFAULT_HUMAN_REVIEW_CRITERIA, "payments-api": "Any change to the API: endpoints or interface" })
  await writeFile(path, "criteria:\n  database: one\n  database: two\n")
  await assert.rejects(loadHumanReviewCriteria(root), /Invalid human review criteria/)
  await writeFile(path, "criteria:\n  Not_valid: yes\n")
  await assert.rejects(loadHumanReviewCriteria(root), /Invalid human review criterion/)
})
