import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { readCodexCompactions } from "../lib/codex-compaction.mjs"
import { codexStatusIds } from "../lib/aoe.mjs"

test("recognizes only native session IDs in Codex status output", () => {
  assert.deepEqual(codexStatusIds("Session: 01a21bee-b5da-7ac1-a736-ab3ac2c7ff3b\nSession: unknown"), ["01a21bee-b5da-7ac1-a736-ab3ac2c7ff3b"])
})

test("reads all pages without resuming the thread and rejects a mismatched worktree", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tars-codex-test-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const executable = join(dir, "codex")
  await writeFile(executable, `#!/usr/bin/env node
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  let result;
  if (message.method === 'initialize') result = {};
  else if (message.method === 'thread/read') result = { thread: { id: message.params.threadId, cwd: ${JSON.stringify(dir)} } };
  else if (message.method === 'thread/turns/list') result = message.params.cursor ?
    { data: [{ id: 'turn2', status: 'failed', items: [{ id: 'item2', type: 'contextCompaction' }] }], nextCursor: null } :
    { data: [{ id: 'turn1', status: 'completed', items: [{ id: 'item1', type: 'contextCompaction' }] }], nextCursor: 'next' };
  else throw new Error('unexpected mutating request');
  process.stdout.write(JSON.stringify({ id: message.id, result }) + '\\n');
});`)
  await chmod(executable, 0o700)
  assert.deepEqual(await readCodexCompactions({ threadId: "thread", worktreePath: dir, command: executable }), [
    { id: "turn1:item1", status: "completed" }, { id: "turn2:item2", status: "failed" },
  ])
  await assert.rejects(readCodexCompactions({ threadId: "thread", worktreePath: tmpdir(), command: executable }), /does not match/)
})

test("rejects malformed history, repeated cursors, missing IDs, and unresponsive servers", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tars-codex-invalid-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const mode of ["invalid-json", "invalid-page", "cursor", "missing-id", "timeout"]) {
    const executable = join(dir, mode)
    await writeFile(executable, `#!${process.execPath}
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line), mode = ${JSON.stringify(mode)};
  if (m.id === undefined || mode === 'timeout') return;
  if (mode === 'invalid-json') return process.stdout.write('not-json\\n');
  let result = m.method === 'initialize' ? {} : m.method === 'thread/read' ? { thread: { id: m.params.threadId, cwd: ${JSON.stringify(dir)} } } :
    mode === 'invalid-page' ? { data: 'invalid' } : mode === 'cursor' ? { data: [], nextCursor: 'repeated' } :
    { data: [{ id: 'turn', status: 'completed', items: [{ type: 'contextCompaction' }] }] };
  process.stdout.write(JSON.stringify({ id: m.id, result }) + '\\n');
});`)
    await chmod(executable, 0o700)
    await assert.rejects(readCodexCompactions({ threadId: "thread", worktreePath: dir, command: executable, timeoutMs: mode === "timeout" ? 100 : 3000 }),
      mode === "invalid-json" ? /Invalid JSON/ : mode === "invalid-page" ? /Invalid Codex thread history/ : mode === "cursor" ? /pagination/ : mode === "missing-id" ? /native identity/ : /timed out/)
  }
})
