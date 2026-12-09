import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import test from "node:test"
import { capturePlanEvidence, samePlanEvidence } from "../lib/plan-evidence.mjs"

const run = promisify(execFile)

test("approval evidence binds the committed plan and verdict and rejects dirty plans", async () => {
  const root = await mkdtemp(join(tmpdir(), "tars-plan-evidence-"))
  const git = (...args) => run("git", ["-C", root, ...args])
  await git("init")
  await git("config", "user.email", "test@example.com")
  await git("config", "user.name", "Test")
  await mkdir(join(root, "plans"))
  const plan = join(root, "plans", "plan.md")
  const verdict = join(root, "verdict.md")
  await writeFile(plan, "plan one\n")
  await writeFile(verdict, "approved\n")
  await git("add", "plans/plan.md")
  await git("commit", "-m", "plan")
  const input = { worktreePath: root, planPath: "plans/plan.md", verdictPath: verdict }
  const evidence = await capturePlanEvidence(input)
  assert.equal(samePlanEvidence(evidence, await capturePlanEvidence(input)), true)
  await writeFile(verdict, "changed verdict\n")
  assert.equal(samePlanEvidence(evidence, await capturePlanEvidence(input)), false)
  await writeFile(plan, "changed plan\n")
  await assert.rejects(capturePlanEvidence(input), /uncommitted changes/)
  await assert.rejects(capturePlanEvidence({ ...input, planPath: "../outside" }), /inside the lane/)
  await assert.rejects(capturePlanEvidence({ ...input, planPath: "verdict.md" }), /tracked regular file/)
})
