import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { expect, it, vi } from 'vitest'
import AutoEvalMonitorBackend from '../src/index.ts'
import { persistRunIntent } from '../src/intent.ts'
import type { MonitorEnvelope } from '../src/outbox.ts'

it.each([true, false])('reopens the original delivery from JSONL and checks closure without sending twice: %s', async (closed) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-native-delivery-recovery-'))
  const id = SessionId('recover-root')
  const attempts: (readonly MonitorEnvelope[])[] = []
  const lookups: unknown[] = []
  const signal = new AbortController().signal
  async function boot(automatic = false) {
    const ctx = new Context()
    const storage = new JsonStorageBackend(join(root, 'queue'))
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, limits: { maxBytes: 8192, batchItems: 4 }, pendingHandoffs: 8,
      ...(automatic ? { automaticDelivery: {
        maxAttempts: 2, retryDelayMs: 1, attemptTimeoutMs: 2000,
        lookup: async (query) => {
          lookups.push(query)
          if (!closed) return { state: 'pending' }
          return { state: lookups.length === 1 ? 'stored' : 'closed', through: query.through, trace_id: 'trace-1' }
        },
      } } : {}),
      send: async (batch) => {
        attempts.push(batch)
        return { status: 'accepted', durable: attempts.length > 1, count: batch.length }
      },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('monitor did not mount')
    return { ctx, backend, close: async () => { await ctx.fiber.dispose(); await storage.close() } }
  }
  try {
    const writer = await boot()
    try {
      const session = writer.ctx.sessions.create(id)
      await using _log = await writer.ctx.sessionPersistence.create(session.header)
      await writer.backend.begin(session, { runId: 'original-run', triggerKind: 'sdk', traceUserId: 'qa' })
      session.append('turn/start', { turn: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await writer.ctx.sessions.flush(session)
      await writer.backend.finish('original-run', 'succeeded')
      expect(await writer.backend.deliverNext('original-run', signal)).toBe(false)
    } finally {
      await writer.close()
    }
    const recovery = await boot(true)
    try {
      const readEvents = async () => {
        await using log = await recovery.ctx.sessionPersistence.open(id, 'read')
        return (await log.read()).events
      }
      const original = await readEvents()
      await expect(recovery.backend.recoverDelivery(id, 'different-run')).rejects.toThrow(/intent/)
      await recovery.backend.recoverDelivery(id, 'original-run')
      await vi.waitFor(() => {
        expect(recovery.backend.status('original-run')).toMatchObject({ phase: closed ? 'closed' : 'degraded', acceptedThrough: 4 })
      })
      expect(lookups).toEqual([{ run_id: 'original-run', through: 4 }, { run_id: 'original-run', through: 4 }])
      expect(attempts).toHaveLength(2)
      expect(attempts[1]).toEqual(attempts[0])
      expect(recovery.ctx.sessions.list()).toEqual([])
      expect(await readEvents()).toEqual(original)
      expect(recovery.backend.status('original-run')).toMatchObject({ acceptedThrough: 4, pending: 0 })
    } finally {
      await recovery.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.each([8, 1, 2])('recovers a bound replay question from its durable turn with %i queue slots', async (maxItems) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-replay-binding-'))
  const id = SessionId('replay-root')
  const identity = { runId: 'replay-run', triggerKind: 'sdk', traceUserId: 'fixture' } as const
  const sent: MonitorEnvelope[] = []
  const published: number[] = []
  const delayedStartup = maxItems === 2
  let unavailable = delayedStartup ? 2 : 0
  async function boot(automatic: boolean) {
    const ctx = new Context()
    const storage = new JsonStorageBackend(join(root, 'queue'))
    const index = await storage.kv.open({ name: 'delivery_index', version: 1, tables: ['runs'], hasGlobal: false, layout: 'per-record' })
    if (automatic && maxItems === 8) {
      const open = storage.kv.open.bind(storage.kv)
      vi.spyOn(storage.kv, 'open').mockImplementation(async (descriptor) => {
        const unit = await open(descriptor)
        const setGlobal = unit.setGlobal.bind(unit)
        vi.spyOn(unit, 'setGlobal').mockImplementation(async (value) => {
          await setGlobal(value)
          if (typeof value === 'object' && value !== null && 'eventCount' in value && typeof value.eventCount === 'number') {
            published.push(value.eventCount)
          }
        })
        return unit
      })
    }
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, deliveryIndex: index, limits: { maxBytes: 8192, batchItems: 4, maxItems }, pendingHandoffs: 2,
      ...(automatic ? { automaticDelivery: { maxAttempts: 2, retryDelayMs: 1, attemptTimeoutMs: 200 } } : {}),
      send: async (batch) => {
        if (unavailable-- > 0) throw new Error('temporary startup outage')
        sent.push(...batch)
        return { status: 'accepted', durable: true, count: batch.length }
      },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('monitor did not mount')
    return { ctx, backend, close: async () => { await ctx.fiber.dispose(); await storage.close() } }
  }
  try {
    const writer = await boot(false)
    try {
      const session = writer.ctx.sessions.create(id)
      await using _log = await writer.ctx.sessionPersistence.create(session.header)
      await writer.backend.beginReplay(session, identity)
      const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'question' }] })
      await writer.backend.bindReplayTurn(session, identity, String(message.id))
      // Simulate losing the in-memory capture and terminal callback after the prompt claim.
      vi.spyOn(writer.backend, 'emit').mockImplementation(() => {})
      vi.spyOn(writer.backend, 'finish').mockResolvedValue(undefined)
      session.append('turn/start', { turn: 1 })
      session.append('user/message', message, { surfaceOp: 'append' })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await writer.ctx.sessions.flush(session)
      expect(writer.backend.status(identity.runId)?.pending).toBe(1)
    } finally { await writer.close() }
    const recovery = await boot(true)
    try {
      if (delayedStartup) recovery.backend.restorePendingDelivery()
      else await recovery.backend.recoverDelivery(id, identity.runId, true)
      await vi.waitFor(() => { expect(recovery.backend.status(identity.runId)).toMatchObject({ acceptedThrough: 5, pending: 0 }) })
      expect(sent.map(e => e.delivery_seq)).toEqual([1, 2, 3, 4, 5])
      // Two recovered sources fit in a single handoff. Do not publish a cursor between them.
      if (maxItems === 8) expect(published.slice(0, published.indexOf(5))).not.toContain(2)
      expect(sent).toMatchObject(['run/start', 'turn/start', 'user/message', 'turn/end', 'run/end'].map(type => ({ event: { type } })))
      expect(sent.at(-1)).toMatchObject({ final: true, event: { data: { status: 'succeeded' } } })
      expect(recovery.ctx.sessions.list()).toEqual([])
    } finally { await recovery.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

it.each(['legacy', 'invalid-checkpoint', 'other-message', 'synthetic-end', 'redaction-rejected', 'next-run', 'child-source'] as const)(
  'does not fabricate a terminal event for a checkpoint without proof: %s', async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-native-delivery-no-terminal-'))
    const id = SessionId('unfinished-root')
    const runId = 'unfinished-run'
    async function boot() {
      const ctx = new Context()
      const storage = new JsonStorageBackend(join(root, 'queue'))
      const index = await storage.kv.open({ name: 'delivery_index', version: 1, tables: ['runs'], hasGlobal: false, layout: 'per-record' })
      const send = vi.fn(async () => ({ status: 'pending' }))
      await ctx.plugin(SessionStore)
      await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
      await ctx.plugin(AutoEvalMonitorBackend, {
        kv: storage.kv, deliveryIndex: index, limits: { maxBytes: 8192, batchItems: 4 }, pendingHandoffs: 8, send,
      })
      const backend = ctx.sessionTelemetry
      if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('monitor did not mount')
      return { ctx, backend, storage, index, send, close: async () => { await ctx.fiber.dispose(); await storage.close() } }
    }
    try {
      const previous = await boot()
      try {
        const session = previous.ctx.sessions.create(id)
        await using _log = await previous.ctx.sessionPersistence.create(session.header)
        await previous.backend.begin(session, { runId, triggerKind: 'sdk', traceUserId: 'fixture' })
        const entry: Record<string, unknown> = { root: id, runId }
        if (scenario === 'invalid-checkpoint') entry.terminal = { status: 'unrecognized', time: 123 }
        if (scenario !== 'legacy' && scenario !== 'invalid-checkpoint') {
          const missingSuffix = scenario === 'redaction-rejected' || scenario === 'next-run' || scenario === 'child-source'
          const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'fixture' }] })
          entry.binding = { messageId: scenario === 'other-message' ? 'different-message' : String(message.id), firstSeq: session.seq }
          if (missingSuffix) {
            const emit = previous.backend.emit.bind(previous.backend)
            vi.spyOn(previous.backend, 'emit').mockImplementation((record) => {
              if (record.attributes['session.id'] !== String(id)) emit(record)
            })
          }
          if (scenario === 'child-source') {
            const child = previous.ctx.sessions.create(SessionId('known-child'), { meta: { parentSession: id, origin: 'subagent' } })
            child.append('turn/start', { turn: 1 })
          }
          if (scenario === 'next-run') {
            await persistRunIntent(previous.ctx, session, { runId: 'next-run', triggerKind: 'sdk', traceUserId: 'fixture' })
          }
          session.append('turn/start', { turn: 1 })
          session.append('user/message', message, { surfaceOp: 'append' })
          session.append('turn/end', { turn: 1, reason: { kind: scenario === 'synthetic-end' ? 'interrupted' : 'completed' } })
          await previous.ctx.sessions.flush(session)
          await vi.waitFor(() => { expect(previous.backend.status(runId)?.pending).toBe(scenario === 'child-source' ? 2 : missingSuffix ? 1 : 4) })
        }
        await previous.index.putRecord('runs', createHash('sha256').update(runId).digest('hex'), entry)
      } finally {
        await previous.close()
      }
      const current = await boot()
      try {
        if (scenario === 'redaction-rejected') {
          current.ctx.on('session-telemetry/record', (_record, next) => {
            const record = next()
            return record.attributes['event.type'] === 'user/message'
              ? { ...record, attributes: { ...record.attributes, 'monitor.run_id': 'foreign-run' } } : record
          })
        }
        const recovery = current.backend.recoverDelivery(id, runId, true)
        if (scenario === 'invalid-checkpoint') await expect(recovery).rejects.toThrow(/terminal delivery checkpoint is invalid/)
        else if (scenario === 'redaction-rejected') await expect(recovery).rejects.toThrow(/cannot be verified after redaction/)
        else await expect(recovery).resolves.toBeUndefined()
        if (scenario === 'redaction-rejected' || scenario === 'next-run' || scenario === 'child-source') {
          const name = `monitor_${createHash('sha256').update(runId).digest('hex')}`
          const unit = await current.storage.kv.open({ name, version: 1, tables: ['events'], hasGlobal: true, layout: 'per-record' })
          try {
            const global = await unit.getGlobal()
            expect(global).toMatchObject({ finalEnqueued: false, eventCount: scenario === 'next-run' ? 1 : 2 })
            if (scenario === 'redaction-rejected') expect(global).toMatchObject({ phase: 'degraded' })
          } finally { await unit.close() }
        }
        expect(current.backend.status(runId)).toBeUndefined()
        expect(current.ctx.sessions.list()).toEqual([])
        expect(current.send).not.toHaveBeenCalled()
      } finally {
        await current.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

it('retries the same uncertain batch after cooling down and confirms a delayed closure without a restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-delivery-retry-'))
  const ctx = new Context()
  const storage = new JsonStorageBackend(join(root, 'queue'))
  const sent: (readonly MonitorEnvelope[])[] = []
  let checks = 0
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, limits: { maxBytes: 8192, batchItems: 4 }, pendingHandoffs: 8,
      automaticDelivery: { maxAttempts: 2, retryDelayMs: 1, attemptTimeoutMs: 100,
        lookup: async () => ++checks <= 2 ? { state: 'pending' } : { state: 'closed', trace_id: 'trace', through: 4 },
      },
      send: async (batch) => {
        sent.push(batch)
        if (sent.length <= 2) throw new Error('temporary outage')
        return { status: 'accepted', durable: true, count: batch.length }
      },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('monitor did not mount')
    const session = ctx.sessions.create(SessionId('retry-root'))
    await using _writer = await ctx.sessionPersistence.create(session.header)
    await backend.begin(session, { runId: 'retry-run', triggerKind: 'sdk', traceUserId: 'qa' })
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await backend.finish('retry-run', 'succeeded')
    await vi.waitFor(() => {
      expect(backend.status('retry-run')).toMatchObject({
        phase: 'closed', acceptedThrough: 4, storedThrough: 4, pending: 0,
      })
    }, { timeout: 2500 })
    expect(sent[0]).toEqual(sent[1])
    expect(sent[1]).toEqual(sent[2])
    expect(sent.slice(2).flat().map(e => e.delivery_seq)).toEqual([1, 2, 3, 4])
    expect(checks).toBe(3)
  } finally {
    await ctx.fiber.dispose()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([{ maxItems: 1, maxBytes: 8192 }, { maxItems: 12, maxBytes: 1200 }])(
  'waits for durable receipts instead of losing the ledger tail or terminal under $maxBytes bytes and $maxItems items',
  async (limits) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-send-pressure-'))
    const ctx = new Context()
    const storage = new JsonStorageBackend(join(root, 'queue'))
    const sent: MonitorEnvelope[] = []
    let sendAttempts = 0
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
      await ctx.plugin(AutoEvalMonitorBackend, {
        kv: storage.kv, limits: { ...limits, batchItems: 3 }, pendingHandoffs: 2,
        automaticDelivery: { maxAttempts: 1, retryDelayMs: 1, attemptTimeoutMs: 100 },
        send: async (batch) => {
          if (++sendAttempts === 1) throw new Error('temporary outage')
          sent.push(...batch)
          return { status: 'accepted', durable: true, count: batch.length }
        },
      })
      const backend = ctx.sessionTelemetry
      if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('monitor did not mount')
      const session = ctx.sessions.create(SessionId('cap-root'))
      await using _log = await ctx.sessionPersistence.create(session.header)
      await backend.begin(session, { runId: 'pressure', triggerKind: 'sdk', traceUserId: 'qa' })
      for (let turn = 1; turn <= 4; turn++) {
        session.append('turn/start', { turn })
        session.append('turn/end', { turn, reason: { kind: 'completed' } })
      }
      const finishing = backend.finish('pressure', 'succeeded')
      const attachedDuringPressure = backend['runs'].get('pressure')?.withdraw !== undefined
      await finishing
      expect(attachedDuringPressure).toBe(false)
      await vi.waitFor(() => { expect(backend.status('pressure')).toMatchObject({ pending: 0, acceptedThrough: 10 }) })
      expect(sent.map(e => e.delivery_seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
      expect(sent).toMatchObject([
        'run/start', 'turn/start', 'turn/end', 'turn/start', 'turn/end', 'turn/start', 'turn/end', 'turn/start', 'turn/end', 'run/end',
      ].map(type => ({ event: { type } })))
      expect(sent.at(-1)).toMatchObject({ final: true, event: { data: { status: 'succeeded' } } })
    } finally {
      await ctx.fiber.dispose()
      await storage.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it('records the terminal locally while the receiver is full instead of blocking the business turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-native-delivery-stalled-'))
  const ctx = new Context()
  const storage = new JsonStorageBackend(join(root, 'queue'))
  const attempted: (readonly MonitorEnvelope[])[] = []
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, limits: { maxBytes: 8192, batchItems: 1, maxItems: 1, reserveItems: 3 }, pendingHandoffs: 8,
      automaticDelivery: { maxAttempts: 1, retryDelayMs: 1, attemptTimeoutMs: 2000 },
      // A full receiver never confirms intake; the durable local queue still owns the events.
      send: async (batch) => { attempted.push(batch); throw new Error('receiver queue is full') },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('monitor did not mount')
    const session = ctx.sessions.create(SessionId('stalled-root'))
    await using _writer = await ctx.sessionPersistence.create(session.header)
    await backend.begin(session, { runId: 'stalled-run', triggerKind: 'sdk', traceUserId: 'qa' })
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    let settled = false
    const finishing = backend.finish('stalled-run', 'succeeded').then(() => { settled = true })
    void finishing.catch(() => {})
    await vi.waitFor(() => { expect(settled).toBe(true) }, { timeout: 1500 })
    await finishing
    expect(backend.status('stalled-run')).toMatchObject({ phase: 'degraded', acceptedThrough: 0, pending: 4 })
    expect(attempted.length).toBeGreaterThan(0)
  } finally {
    await ctx.fiber.dispose()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([400, 409, 503])('backs off on HTTP %i without losing the original pending batch', async (httpStatus) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-monitor-http-retry-'))
  const ctx = new Context()
  const storage = new JsonStorageBackend(join(root, 'queue'))
  const attempts: (readonly MonitorEnvelope[])[] = []
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, limits: { maxBytes: 8192, batchItems: 1 }, pendingHandoffs: 2,
      automaticDelivery: { maxAttempts: 3, retryDelayMs: 1, attemptTimeoutMs: 2000 },
      send: async (batch) => {
        attempts.push(batch)
        throw Object.assign(new Error('receiver refused intake'), { httpStatus })
      },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('monitor did not mount')
    const session = ctx.sessions.create(SessionId('backoff-root'))
    await using _log = await ctx.sessionPersistence.create(session.header)
    await backend.begin(session, { runId: 'backoff', triggerKind: 'sdk', traceUserId: 'qa' })
    await vi.waitFor(() => { expect(backend['runs'].get('backoff')?.cooldown).toBeDefined() })
    expect(attempts).toHaveLength(1)
    expect(backend.status('backoff')).toMatchObject({ pending: 1, acceptedThrough: 0, deliveryFailure: { httpStatus } })
  } finally {
    await ctx.fiber.dispose()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('pauses automatic sends after the configured failures without blocking ledger completion', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-native-delivery-budget-'))
  const ctx = new Context()
  const storage = new JsonStorageBackend(join(root, 'queue'))
  const attempted: (readonly MonitorEnvelope[])[] = []
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, limits: { maxBytes: 8192, batchItems: 4 }, pendingHandoffs: 8,
      automaticDelivery: { maxAttempts: 2, retryDelayMs: 1, attemptTimeoutMs: 2000 },
      send: async (batch) => { attempted.push(batch); return { status: 'pending' } },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('monitor did not mount')
    const session = ctx.sessions.create(SessionId('budget-root'))
    await using _writer = await ctx.sessionPersistence.create(session.header)
    await backend.begin(session, { runId: 'budget-run', triggerKind: 'sdk', traceUserId: 'qa' })
    await vi.waitFor(() => {
      expect(attempted).toHaveLength(2)
      expect(backend.status('budget-run')?.phase).toBe('degraded')
    })
    expect(attempted[0]).toEqual(attempted[1])
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await backend.finish('budget-run', 'succeeded')
    expect(backend.status('budget-run')).toMatchObject({ phase: 'degraded', acceptedThrough: 0, pending: 4 })
    expect(attempted).toHaveLength(2)
  } finally {
    await ctx.fiber.dispose()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([false, true])('separates transport time from local shard reads (local deadline exceeded: %s)', async (expired) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-local-read-budget-'))
  const storage = new JsonStorageBackend(join(root, 'queue'))
  const ctx = new Context()
  const clocks: AbortController[] = []
  const received: number[] = []
  const realTimeout = AbortSignal.timeout.bind(AbortSignal)
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    if (ms !== (expired ? 5678 : 1234)) return realTimeout(ms)
    const clock = new AbortController()
    clocks.push(clock)
    return clock.signal
  })
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    const open = storage.kv.open.bind(storage.kv)
    vi.spyOn(storage.kv, 'open').mockImplementation(async (descriptor) => {
      const unit = await open(descriptor)
      const get = unit.getRecord.bind(unit)
      let reads = 0
      vi.spyOn(unit, 'getRecord').mockImplementation(async (table, key) => {
        const event = await get(table, key)
        if (table === 'events' && key === '1' && event !== undefined && ++reads === 2) {
          for (const clock of clocks) clock.abort(new DOMException('slow local read', 'TimeoutError'))
        }
        return event
      })
      return unit
    })
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, limits: { maxBytes: 8192, batchItems: 1 }, pendingHandoffs: 2,
      automaticDelivery: { maxAttempts: 1, retryDelayMs: 1, attemptTimeoutMs: 1234, localTimeoutMs: 5678 },
      send: async (events, signal) => {
        signal.throwIfAborted()
        received.push(...events.map(e => e.delivery_seq))
        return { status: 'accepted', durable: true, count: events.length }
      },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('monitor did not mount')
    const session = ctx.sessions.create(SessionId('slow-source'))
    await using _log = await ctx.sessionPersistence.create(session.header)
    await backend.begin(session, { runId: 'slow', triggerKind: 'sdk', traceUserId: 'fixture' })
    if (expired) {
      await vi.waitFor(() => { expect(backend['runs'].get('slow')?.cooldown).toBeDefined() })
      expect(received).toEqual([])
      expect(backend.status('slow')).toMatchObject({ acceptedThrough: 0, pending: 1 })
      return
    }
    await vi.waitFor(() => { expect(backend.status('slow')?.phase).toMatch(/accepted|degraded/) })
    expect(received).toEqual([1])
    expect(backend.status('slow')).toMatchObject({ acceptedThrough: 1, pending: 0 })
    expect(clocks.length).toBeGreaterThan(0)
  } finally {
    timeout.mockRestore()
    await ctx.fiber.dispose()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})
