import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { connectWorkerEvents, listenWorkerEvents } from '../web-session-events.mjs'

// Requires the built protocol used by the Web profile.
const { JsonRpcLineTransport } = await import(resolve(process.env.DSH_TEST_ROOT ?? '.', 'packages/sdk/protocol/lib/index.js'))

test('only bound workers can request decisions; cancellation and disconnect release the host request', { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'web-events-'))
  const path = join(dir, 'events.sock')
  const key = randomUUID()
  let started, cancelled, count = 0
  let pool, project
  const stop = await listenWorkerEvents({ on() {}, provide: (_, value) => { pool = value }, typertGateway: {
    requestWorkerDecision(event, agent, request, signal) {
      count++
      assert.equal(agent, 'root')
      if (event === 'approval/request') return { approved: false }
      started.resolve()
      return new Promise((_, reject) => signal.addEventListener('abort', () => {
        cancelled.resolve()
        reject(new Error('cancelled'))
      }, { once: true }))
    },
  } }, JsonRpcLineTransport, path, key)
  const cleanup = []
  let link
  const ctx = {
    sessionProjections: { onChanged: fn => { project = fn } },
    sessionController: { async *control() { yield { type: 'baseline', value: { projections: {} } } } },
    effect: fn => cleanup.push(fn()), provide: (_, value) => { link = value } }
  t.after(async () => {
    for (const close of cleanup) close()
    await stop()
    await rm(dir, { recursive: true })
  })
  await assert.rejects(connectWorkerEvents(ctx, JsonRpcLineTransport, path, randomUUID()))
  assert.equal(link, undefined)
  await connectWorkerEvents(ctx, JsonRpcLineTransport, path, key)
  assert.deepEqual(await pool.snapshots(AbortSignal.timeout(1000)), [{ projections: {} }])
  const frames = []
  const unsubscribe = pool.subscribe(frame => frames.push(frame))
  project({ id: 'root' }, 'queue', [], 42)
  await pool.snapshots(AbortSignal.timeout(1000))
  unsubscribe()
  assert.deepEqual(frames, [{ type: 'projection', sessionId: 'root', key: 'queue', value: [], seq: 42 }])
  await assert.rejects(link.ask('invalid', 'root', {}, new AbortController().signal))
  assert.deepEqual(await link.ask('approval/request', 'root', {}, new AbortController().signal), { approved: false })
  for (const disconnect of [false, true]) {
    started = Promise.withResolvers()
    cancelled = Promise.withResolvers()
    const control = new AbortController()
    const rejected = assert.rejects(link.ask('user-questions/request', 'root', {}, control.signal))
    await started.promise
    if (disconnect) cleanup.pop()()
    else control.abort()
    await Promise.all([rejected, cancelled.promise])
  }
  assert.equal(count, 3)
})
