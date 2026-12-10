import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { publishInterventionEvent, readInterventionEvents } from "../lib/human-intervention-events.mjs"

test("intervention events are published once and read in time order", async t => {
  const root = await mkdtemp(join(tmpdir(), "tars-intervention-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const request = { id: randomUUID(), action: "request", kind: "input", reason: "Need direction", createdAt: "2026-01-01T00:00:00Z" }
  const resolution = { id: randomUUID(), action: "resolve", requestId: request.id, outcome: "intervened", createdAt: "2026-01-01T00:00:01Z" }
  await publishInterventionEvent(root, resolution)
  await publishInterventionEvent(root, request)
  assert.deepEqual(await readInterventionEvents(root), [request, resolution])
  await assert.rejects(publishInterventionEvent(root, request), { code: "EEXIST" })
})

test("rejects incomplete requests and resolutions", async t => {
  const root = await mkdtemp(join(tmpdir(), "tars-intervention-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const event = { id: randomUUID(), action: "request", kind: "implementation-review", reason: "Migration", createdAt: new Date().toISOString() }
  await assert.rejects(publishInterventionEvent(root, event), /requires a criterion/)
  await assert.rejects(publishInterventionEvent(root, { ...event, action: "resolve", outcome: "intervened" }), /requires a request ID/)
  assert.deepEqual(await readInterventionEvents(root), [])
})
