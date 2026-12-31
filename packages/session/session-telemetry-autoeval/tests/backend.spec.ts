import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import SessionStore, { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { expect, it, vi } from 'vitest'
import AutoEvalMonitorBackend from '../src/index.ts'
import { persistRunIntent } from '../src/intent.ts'
import type { MonitorEnvelope } from '../src/outbox.ts'

it.each(['replay', 'manual', 'sdk'] as const)('bounds root copies and delivers an ordered %s burst in groups', async (source) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-replay-range-'))
  const ctx = new Context()
  const storage = new JsonStorageBackend(join(root, 'queue'))
  const sent: MonitorEnvelope[] = []
  try {
    const index = await storage.kv.open({ name: 'index', version: 1, tables: ['runs'], hasGlobal: false, layout: 'per-record' })
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, deliveryIndex: index, limits: { maxBytes: 65536, batchItems: 4 }, pendingHandoffs: 4,
      automaticDelivery: { maxAttempts: 1, retryDelayMs: 1, attemptTimeoutMs: 500 },
      send: async (batch) => {
        sent.push(...batch)
        return { status: 'accepted', durable: true, count: batch.length }
      },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('native monitor did not mount')
    const session = ctx.sessions.create(SessionId('range-root'))
    await using _log = await ctx.sessionPersistence.create(session.header)
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'An online question' }] })
    if (source === 'replay') await backend.beginReplay(session, { runId: 'range', triggerKind: 'evaluation', traceUserId: 'qa' })
    else await backend.trackTurn(session, { runId: 'range', triggerKind: source, traceUserId: 'qa',
      ...(source === 'manual' ? { traceScope: 'session' as const } : {}) }, String(message.id))
    const run = backend['runs'].get('range')
    if (!run) throw new Error('missing monitor registration')
    const commits = vi.spyOn(run.unit, 'setGlobal')
    const timing: string[] = []
    const terminal: string[] = []
    vi.stubEnv('DSH_HISTORY_DIAGNOSTICS', '1')
    const output = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      if (typeof chunk === 'string' && chunk.startsWith('DSH_HISTORY_DIAG_MONITOR ')) timing.push(chunk)
      if (typeof chunk === 'string' && chunk.startsWith('DSH_HISTORY_DIAG_MONITOR_END ')) terminal.push(chunk)
      return true
    })
    const replay = source === 'replay'
    const count = replay ? 64 : 63
    if (replay) {
      for (let turn = 1; turn <= 32; turn++) {
        backend.withReplaySource(session, () => session.append('turn/start', { turn }))
        backend.withReplaySource(session, () => session.append('turn/end', { turn, reason: { kind: 'completed' } }))
      }
    } else {
      session.append('turn/start', { turn: 1 })
      session.append('user/message', message, { surfaceOp: 'append' })
      for (let step = 1; step <= 30; step++) {
        session.append('step/start', { turn: 1, step })
        session.append('step/end', { turn: 1, step })
      }
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    }
    expect(run.queue.length).toBeLessThanOrEqual(4)
    if (replay) {
      await ctx.sessions.flush(session)
      await backend.finish('range', 'succeeded')
    }
    await vi.waitFor(() => {
      if (run.error) throw run.error
      expect(sent.at(-1)?.final).toBe(true)
    })
    const rootRows = sent.filter(row => row.source_session_id === run.root)
    expect(rootRows.map(row => row.seq)).toEqual(Array.from({ length: count }, (_, i) => run.firstSeq + i))
    expect(rootRows.every(row => row.source_phase === (replay ? 'history_replay' : undefined))).toBe(true)
    if (!replay) expect(rootRows[1]?.event).toMatchObject({ type: 'user/message', data: { id: message.id } })
    const writes = commits.mock.calls.map(([state]) => state as { sources: { id: string; seq: number }[] })
    const positions = writes.map(state => state.sources.find(source => source.id === 'range-root')?.seq)
    expect(new Set(positions.filter(seq => seq !== undefined)).size).toBe(16)
    await vi.waitFor(() => { expect(run.outbox.finalAcceptedPosition()).toBe(sent.length) })
    expect(await backend.confirmReceipt('range', async query => ({
      state: 'closed', through: query.through, trace_id: 'range-trace',
    }), new AbortController().signal)).toBe(true)
    output.mockRestore()
    expect(terminal).toHaveLength(2)
    expect(terminal.join('')).not.toContain('range-root')
    expect(terminal.join('')).not.toContain('An online question')
    expect(terminal.map(line => JSON.parse(line.slice('DSH_HISTORY_DIAG_MONITOR_END '.length)))).toMatchObject([
      { phase: 'queued', flushMs: expect.any(Number), drainMs: expect.any(Number), elapsedMs: expect.any(Number) },
      { phase: 'closed', through: sent.length, elapsedMs: expect.any(Number) },
    ])
    expect(timing).toHaveLength(1)
    expect(timing[0]).not.toContain('range-root')
    const duration: unknown = expect.any(Number)
    expect(JSON.parse(timing[0]?.slice('DSH_HISTORY_DIAG_MONITOR '.length) ?? 'null')).toMatchObject({
      count, committed: true, flushMs: duration, queueMs: duration, readMs: duration,
      projectMs: duration, persistMs: duration, capacityMs: duration, elapsedMs: duration,
    })
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await ctx.fiber.dispose()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([30_000, 25])('drains a partial replay range on finish or after %i ms', async (replayReadDelayMs) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-replay-coalesce-'))
  const ctx = new Context()
  const storage = new JsonStorageBackend(join(root, 'queue'))
  const sent: MonitorEnvelope[] = []
  try {
    const index = await storage.kv.open({ name: 'index', version: 1, tables: ['runs'], hasGlobal: false, layout: 'per-record' })
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'zstd' })
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, deliveryIndex: index, limits: { maxBytes: 65536, batchItems: 4 }, pendingHandoffs: 8,
      automaticDelivery: { maxAttempts: 1, retryDelayMs: 1, attemptTimeoutMs: 2000, replayReadDelayMs },
      send: async (batch) => {
        sent.push(...batch)
        return { status: 'accepted', durable: true, count: batch.length }
      },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('native monitor did not mount')
    const session = ctx.sessions.create(SessionId('replay-batched'))
    await using _writer = await ctx.sessionPersistence.create(session.header)
    await backend.beginReplay(session, { runId: 'coalesce', triggerKind: 'evaluation', traceUserId: 'qa' })
    const start = Number(session.seq)
    const read = vi.spyOn(ctx.sessionPersistence, 'open')
    const rows = () => sent.filter(row => row.source_session_id === session.id).map(row => row.seq)
    for (let turn = 1; turn <= 3; turn++) {
      backend.withReplaySource(session, () => session.append('turn/start', { turn }))
      backend.withReplaySource(session, () => session.append('turn/end', { turn, reason: { kind: 'completed' } }))
      if (turn === 1 && replayReadDelayMs === 30_000) {
        await ctx.sessions.flush(session)
        expect(read).not.toHaveBeenCalledWith(session.id, 'read')
      }
      if (turn === 2) await vi.waitFor(() => { expect(rows()).toEqual([start, start + 1, start + 2, start + 3]) })
    }
    if (replayReadDelayMs === 25) await vi.waitFor(() => { expect(rows()).toHaveLength(6) })
    await backend.finish('coalesce', 'succeeded')
    await vi.waitFor(() => { expect(sent.at(-1)?.final).toBe(true) })
    expect(rows()).toEqual(Array.from({ length: 6 }, (_, i) => start + i))
    expect(read.mock.calls.filter(([id, mode]) => id === session.id && mode === 'read')).toHaveLength(2)
  } finally {
    vi.restoreAllMocks()
    await ctx.fiber.dispose()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('retains a summary request captured between two live log ranges', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-online-summary-'))
  const ctx = new Context()
  const storage = new JsonStorageBackend(join(root, 'queue'))
  const sent: MonitorEnvelope[] = []
  try {
    const deliveryIndex = await storage.kv.open({ name: 'index', version: 1, tables: ['runs'], hasGlobal: false, layout: 'per-record' })
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, deliveryIndex, limits: { maxBytes: 65536, batchItems: 4 }, pendingHandoffs: 1,
      summaryRequestBytes: 2048, telemetryAttributes: true,
      automaticDelivery: { maxAttempts: 1, retryDelayMs: 1, attemptTimeoutMs: 500 },
      send: async (batch) => {
        sent.push(...batch)
        return { status: 'accepted', durable: true, count: batch.length }
      },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('native monitor did not mount')
    ctx.on('session-telemetry/record', (_record, next) => {
      const record = next()
      return { ...record, attributes: { ...record.attributes, 'session.cwd': '/private', 'secret': 'fixture-only' } }
    })
    const session = ctx.sessions.create(SessionId('summary-root'))
    await using _writer = await ctx.sessionPersistence.create(session.header)
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Calendar' }] })
    await backend.trackTurn(session, { runId: 'summary', triggerKind: 'sdk', traceUserId: 'qa' }, String(message.id))
    session.append('turn/start', { turn: 1 })
    const { seq } = session.append('user/message', message, { surfaceOp: 'append' })
    const compactionId = CompactionId('summary-call')
    session.append('compaction/start', { turn: 1, compactionId })
    const input = { model: 'fixture', provider: 'mock', messages: [message] }
    const capture = backend.captureSummaryRequest(session, input)
    if (!capture) throw new Error('summary capture not installed')
    const summary = capture(compactionId, () => session.append('compaction/summary', {
      compactionId, summary: [], rawOutput: [], llmStreamCall: true, shadowedRange: { start: seq, end: seq },
      shadowedSeqs: [seq], shadowedTokenCount: 2, provider: input.provider, model: input.model,
    }))
    session.append('compaction/end', { turn: 1, compactionId })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await vi.waitFor(() => { expect(sent.at(-1)?.final).toBe(true) })
    expect(sent.map(row => row.delivery_seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(sent.find(row => row.summary_request_view)?.telemetry_attributes).toEqual({
      'session.id': 'summary-root', 'session.format_version': session.header.version,
      'event.type': 'compaction/summary', 'event.seq': summary.seq,
      'monitor.run_id': 'summary', 'monitor.trigger_kind': 'sdk', 'monitor.root_session_id': 'summary-root',
      'monitor.evidence_kind': 'compaction-request',
    })
    expect(sent.find(row => row.seq === seq && row.source_session_id === 'summary-root')?.telemetry_attributes)
      .toMatchObject({ 'event.type': 'user/message', 'event.seq': seq })
    expect(sent.at(-1)).not.toHaveProperty('telemetry_attributes')
    expect(sent.filter(row => row.summary_request_view)).toMatchObject([
      { seq: summary.seq, summary_request_view: { ...input, compactionId, settlementSeq: summary.seq } },
    ])
  } finally {
    await ctx.fiber.dispose()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('queues every record when a burst exceeds the handoff slots instead of failing the run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-native-monitor-handoff-'))
  const ctx = new Context()
  const storage = new JsonStorageBackend(root)
  const sent: (readonly MonitorEnvelope[])[] = []
  const writers: SessionHandle[] = []
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, limits: { maxBytes: 65536, batchItems: 2 }, pendingHandoffs: 2,
      send: async (batch) => {
        sent.push(batch)
        return { status: 'accepted', durable: true, count: batch.length }
      },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('the native monitor did not mount')
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    const session = ctx.sessions.create(SessionId('burst-root'))
    writers.push(await ctx.sessionPersistence.create(session.header))
    await backend.begin(session, { runId: 'run-burst', triggerKind: 'manual', traceUserId: 'qa-group' })

    // One burst larger than the two handoff slots: every record must still be
    // accepted. The budget bounds how many writes are in flight, not how many
    // records a scan may hand over.
    for (let turn = 1; turn <= 5; turn += 1) {
      session.append('turn/start', { turn })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    const delivery = backend['runs'].get('run-burst')
    expect(delivery?.withdraw).toBeTypeOf('function')
    await backend.finish('run-burst', 'succeeded')
    // The pending outbox must not retain the Session through either disposer.
    expect(delivery?.withdraw).toBeUndefined()
    expect(delivery?.unwatch).toBeUndefined()

    // Every record reached the durable queue. `status().pending` counts queued
    // events waiting for delivery, not write slots, so it stays non-zero until
    // the automatic delivery pass runs; the phase is what proves the run was
    // not failed by the burst.
    const status = backend.status('run-burst')
    expect(status?.phase).not.toBe('degraded')
    const signal = new AbortController().signal
    for (let pass = 0; pass < 20; pass += 1) {
      if (!await backend.deliverNext('run-burst', signal)) break
    }
    expect(sent.flat().length).toBeGreaterThanOrEqual(10)
  } finally {
    for (const writer of writers) await writer.close().catch(() => {})
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps an excluded free-execution run in native Session storage without an external outbox', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-native-monitor-trace-only-'))
  const ctx = new Context()
  const storage = new JsonStorageBackend(root)
  const sent: (readonly MonitorEnvelope[])[] = []
  const writers: SessionHandle[] = []
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, limits: { maxBytes: 8192, batchItems: 2 }, pendingHandoffs: 8,
      excludedBenchmarks: ['terminalbench-trace'],
      send: async (batch) => { sent.push(batch) },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('the native monitor did not mount')
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    const session = ctx.sessions.create(SessionId('trace-root'))
    writers.push(await ctx.sessionPersistence.create(session.header))
    await backend.begin(session, {
      runId: 'trace-run', triggerKind: 'manual', traceUserId: 'qa-group', benchmark: 'terminalbench-trace',
    })
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await backend.finish('trace-run', 'succeeded')
    expect(await backend.deliverNext('trace-run', new AbortController().signal)).toBe(false)
    expect(backend.status('trace-run')).toBeUndefined()
    expect(sent).toEqual([])
    expect(await ctx.sessions.flush(session)).toBe(true)
    await using reader = await ctx.sessionPersistence.open(session.id, 'read')
    const { events } = await reader.read()
    expect(events.map(event => event.type)).toEqual(['turn/start', 'turn/end'])
  } finally {
    for (const writer of writers) await writer.close().catch(() => {})
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('uses native Session capture only for the assigned root run and retries a stable batch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-native-monitor-backend-'))
  const ctx = new Context()
  const storage = new JsonStorageBackend(root)
  const sent: (readonly MonitorEnvelope[])[] = []
  const writers: SessionHandle[] = []
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, limits: { maxBytes: 8192, batchItems: 2 }, pendingHandoffs: 8,
      send: async (batch) => {
        sent.push(batch)
        return { status: 'accepted', durable: sent.length !== 1, count: batch.length }
      },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('the native monitor did not mount')
    const session = ctx.sessions.create(SessionId('root-session'))
    const unregistered = ctx.sessions.create(SessionId('not-a-run'))
    await expect(backend.begin(unregistered, { runId: 'unpersisted', triggerKind: 'manual', traceUserId: 'qa-group' }))
      .rejects.toThrow(/persistence/)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    writers.push(await ctx.sessionPersistence.create(session.header))
    const createStored = async (name: string) => {
      const live = ctx.sessions.create(SessionId(name))
      writers.push(await ctx.sessionPersistence.create(live.header))
      return live
    }
    unregistered.append('turn/start', { turn: 1 })
    await backend.begin(session, { runId: 'run-001', triggerKind: 'manual', traceUserId: 'qa-group' })
    {
      await using read = await ctx.sessionPersistence.open(session.id, 'read')
      const { events } = await read.read()
      expect(events.filter(event => event.type === 'monitor/run-intent')).toEqual([
        expect.objectContaining({ ignorable: true, data: {
          version: 1, rootSessionId: session.id, runId: 'run-001', triggerKind: 'manual', traceUserId: 'qa-group',
        } }),
      ])
    }
    await expect(persistRunIntent(ctx, session, { runId: 'run-001', triggerKind: 'manual', traceUserId: 'qa-group' }))
      .rejects.toThrow(/already durably registered/)
    const first = session.append('turn/start', { turn: 1 })
    const last = session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await backend.finish('run-001', 'succeeded')
    const signal = new AbortController().signal
    expect(await backend.deliverNext('run-001', signal)).toBe(false)
    expect(await backend.deliverNext('run-001', signal)).toBe(true)
    expect(sent[1]).toEqual(sent[0])
    expect(await backend.deliverNext('run-001', signal)).toBe(true)
    expect(await backend.deliverNext('run-001', signal)).toBe(false)
    const delivered = sent.slice(1).flat()
    expect(delivered.every(body => !('telemetry_attributes' in body))).toBe(true)
    expect(delivered.map(body => [body.delivery_seq, body.source_session_id, body.seq, body.event])).toEqual([
      [1, 'root-session:service', 0, expect.objectContaining({ type: 'run/start' })],
      [2, 'root-session', first.seq, first],
      [3, 'root-session', last.seq, last],
      [4, 'root-session:service', 1, expect.objectContaining({ type: 'run/end', data: { status: 'succeeded' } })],
    ])
    expect(delivered.every(body => body.trace_kind === 'run' && body.trace_user_id === 'qa-group')).toBe(true)
    expect(delivered.every(body => !('case_id' in body) && !('evaluation_id' in body))).toBe(true)
    expect(await backend.confirmReceipt('run-001', async (query) => {
      expect(query).toEqual({ run_id: 'run-001', through: 4 })
      return { state: 'closed', through: 4, trace_id: 'ordinary-trace' }
    }, signal)).toBe(true)
    expect(backend.statusForSession('root-session', 'run-001')).toMatchObject({ phase: 'closed', storedThrough: 4, traceId: 'ordinary-trace' })
    expect(backend.deliveryForSession('root-session', 'run-001')).toMatchObject({ finalEnqueued: true, traceId: 'ordinary-trace', acceptedThrough: 4 })
    expect(backend.deliveryForSession('other', 'run-001')).toBeUndefined()
    expect(backend.statusForSession('not-a-run', 'run-001')).toBeUndefined()
    expect(sent).toHaveLength(3)

    const evaluation = await createStored('evaluation-session')
    await backend.begin(evaluation, {
      runId: 'run-002', triggerKind: 'evaluation', traceUserId: 'qa-group', evaluationId: 'eval-1', caseId: 'case-1',
    })
    await backend.finish('run-002', 'succeeded')
    expect(await backend.deliverNext('run-002', signal)).toBe(true)
    expect(await backend.confirmReceipt('run-002', async (query) => {
      expect(query).toEqual({ evaluation_id: 'eval-1', case_id: 'case-1', through: 2 })
      return { state: 'stored', through: 2, trace_id: 'evaluation-trace' }
    }, signal)).toBe(true)
    expect(backend.status('run-002')).toMatchObject({ phase: 'stored', traceId: 'evaluation-trace' })

    const tagged = await createStored('tagged-session')
    ctx.on('session-telemetry/record', (_record, next) => {
      const record = next()
      return record.attributes['session.id'] === 'tagged-session' && record.attributes['event.type'] === 'user/message'
        ? { ...record, body: { projection: 'approved text' } } : record
    })
    await backend.begin(tagged, { runId: 'run-003', triggerKind: 'manual', traceUserId: 'qa-group' })
    const optional = backend.withReplaySource(tagged, () => tagged.append('turn/start', { turn: 1 }, { ignorable: true }))
    const original = tagged.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: 'not sent' }],
    }), { surfaceOp: 'append' })
    const replacement = tagged.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: 'also not sent' }],
    }), { surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq }, sourceEventSeqs: [original.seq] })
    await backend.finish('run-003', 'succeeded')
    for (let batch = 0; batch < 3; batch += 1) expect(await backend.deliverNext('run-003', signal)).toBe(true)
    const taggedEvents = sent.flat().filter(body => body.source_session_id === 'tagged-session')
    expect(taggedEvents.map(body => body.event)).toEqual([
      optional, { ...original, data: { projection: 'approved text' } }, { ...replacement, data: { projection: 'approved text' } },
    ])
    expect(taggedEvents.map(body => body.source_phase)).toEqual(['history_replay', undefined, undefined])
    expect(original.data.content).toEqual([{ type: 'text', text: 'not sent' }])

    const parent = await createStored('parent')
    await backend.begin(parent, { runId: 'parent-run', triggerKind: 'manual', traceUserId: 'qa-group' })
    parent.append('turn/start', { turn: 1 })
    const child = ctx.sessions.create(SessionId('child'), { meta: { parentSession: parent.id, origin: 'subagent' } })
    const childStarted = child.append('turn/start', { turn: 1 })
    const childEnded = child.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await backend.finish('parent-run', 'succeeded')
    while (await backend.deliverNext('parent-run', signal)) { /* Drain only this isolated run. */ }
    const childEvents = sent.flat().filter(body => body.source_session_id === 'child')
    expect(childEvents.map(body => [body.run_id, body.root_session_id, body.parent_session_id, body.event])).toEqual([
      ['parent-run', 'parent', 'parent', childStarted], ['parent-run', 'parent', 'parent', childEnded],
    ])
    await backend.begin(parent, { runId: 'later-run', triggerKind: 'manual', traceUserId: 'qa-group' })
    const restoredId = SessionId('restored-child')
    const restored = Session.fromRestore(restoredId, [], { ...child.header, id: restoredId }, SessionLogOffset(0), 'detached')
    const detach = ctx.sessions.enter(restored)
    try {
      ctx.sessions.announce(restored)
      restored.append('turn/start', { turn: 1 })
    } finally {
      detach()
    }
    child.append('turn/start', { turn: 2 })
    parent.append('turn/start', { turn: 2 })
    parent.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    await backend.finish('later-run', 'succeeded')
    while (await backend.deliverNext('later-run', signal)) { /* Drain only this isolated run. */ }
    const later = sent.flat().filter(body => body.run_id === 'later-run')
    expect(later.map(body => body.source_session_id)).toEqual(['parent:service', 'parent', 'parent', 'parent:service'])

    const scheduled = await createStored('scheduled')
    const reminder = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'scheduled work' }] })
    await backend.trackTurn(scheduled, { runId: 'scheduled-run', triggerKind: 'schedule', traceUserId: 'qa-group' }, String(reminder.id))
    scheduled.append('turn/start', { turn: 1 })
    scheduled.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    while (await backend.deliverNext('scheduled-run', signal)) { /* Drain only this isolated run. */ }
    expect(sent.flat().filter(body => body.run_id === 'scheduled-run').some(body => body.final)).toBe(false)
    scheduled.append('turn/start', { turn: 2 })
    scheduled.append('user/message', reminder, { surfaceOp: 'append' })
    scheduled.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    await vi.waitFor(() => { expect(backend.status('scheduled-run')?.pending).toBe(4) })
    while (await backend.deliverNext('scheduled-run', signal)) { /* Drain only this isolated run. */ }
    const terminal = sent.flat().filter(body => body.run_id === 'scheduled-run' && body.final)
    expect(terminal).toHaveLength(1)
    expect(terminal[0]).toMatchObject({ trigger_kind: 'schedule', event: { type: 'run/end', data: { status: 'succeeded' } } })
  } finally {
    await ctx.fiber.dispose()
    for (const writer of writers) await writer.close()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})


it('links two Web turns across an orphan intent and preserves the links on cold resend', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-web-predecessor-'))
  const sent: MonitorEnvelope[] = []
  const open = async () => {
    const ctx = new Context()
    const storage = new JsonStorageBackend(join(root, 'outbox'))
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    const deliveryIndex = await storage.kv.open({ name: 'test_index', version: 1, tables: ['runs'], hasGlobal: false, layout: 'per-record' })
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, deliveryIndex, limits: { maxBytes: 65536, batchItems: 32 }, pendingHandoffs: 32,
      send: async (batch) => {
        sent.push(...batch)
        return { status: 'accepted', durable: true, count: batch.length }
      },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('the native monitor did not mount')
    return { ctx, storage, backend }
  }
  const id = SessionId('web-session')
  const identity = (runId: string) => ({ runId, triggerKind: 'manual' as const, traceScope: 'session' as const, traceUserId: 'fixture' })
  const initial = await open()
  try {
    const session = initial.ctx.sessions.create(id)
    await using _writer = await initial.ctx.sessionPersistence.create(session.header)
    const turn = async (runId: string, number: number) => {
      const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'synthetic question' }] })
      await initial.backend.trackTurn(session, identity(runId), String(message.id))
      session.append('turn/start', { turn: number })
      session.append('user/message', message, { surfaceOp: 'append' })
      session.append('turn/end', { turn: number, reason: { kind: 'completed' } })
      await vi.waitFor(() => { expect(initial.backend.status(runId)?.pending).toBe(5) })
    }
    await turn('web-first', 1)
    await persistRunIntent(initial.ctx, session, identity('web-orphan'))
    await turn('web-second', 2)
    expect(await initial.ctx.sessions.flush(session)).toBe(true)
  } finally {
    await initial.ctx.fiber.dispose()
    await initial.storage.close()
  }
  const cold = await open()
  try {
    const signal = new AbortController().signal
    for (const runId of ['web-second', 'web-first']) {
      await cold.backend.recoverDelivery(id, runId, true)
      expect(await cold.backend.deliverNext(runId, signal)).toBe(true)
    }
    expect(sent.map(event => event.previous_run_id)).toEqual([
      'web-first', 'web-first', 'web-first', 'web-first', 'web-first', null, null, null, null, null,
    ])
    expect(sent.map(event => event.delivery_seq)).toEqual([1, 2, 3, 4, 5, 1, 2, 3, 4, 5])
    expect(sent.filter(event => event.final).map(event => event.run_id)).toEqual(['web-second', 'web-first'])
  } finally {
    await cold.ctx.fiber.dispose()
    await cold.storage.close()
    await rm(root, { recursive: true, force: true })
  }
})
