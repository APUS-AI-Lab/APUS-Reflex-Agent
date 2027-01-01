import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import Monitor from '@deepseek-ai/dsh-session-telemetry-autoeval'
import type { MonitorEnvelope } from '../../../session/session-telemetry-autoeval/src/outbox.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'shared-readonly-history': { kind: 'shared-readonly-history' }
  }
}
import { expect, it, vi } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

it.each(['debug-replay', 'evaluation'] as const)('uses one %s monitor run for history and its current prompt', async (triggerKind) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-monitored-replay-'))
  const ctx = new Context()
  const storage = new JsonStorageBackend(join(root, 'outbox'))
  const rows: Record<string, unknown>[] = []
  let sdk: HarnessSdkJsonRpcServer | undefined
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Jsonl, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(Monitor, {
      kv: storage.kv, limits: { maxBytes: 65536, batchItems: 32 }, pendingHandoffs: 128,
      send: async (batch) => {
        rows.push(...batch)
        return { status: 'accepted', durable: true, count: batch.length }
      },
    })
    const native = ctx.get('sessionTelemetry')
    if (!(native instanceof Monitor)) throw new Error('native monitor did not mount')
    const adapter = new MockAdapter([textResponse('ok')])
    ctx.llm.registerAdapter(['recording'], adapter)
    sdk = new HarnessSdkJsonRpcServer(ctx, { request: async () => { throw new Error('unexpected host request') }, notify: () => {} },
      { debugHistoryReplay: true, recordLlmDispatch: true })
    await sdk.initialize({ cwd: root, provider: 'recording', model: 'recording' })
    const monitorContext = { version: 1, runId: 'monitor-1', rootSessionId: 'root', triggerKind, traceUserId: 'qa',
      ...(triggerKind === 'evaluation' ? { evaluationId: 'eval-1', caseId: 'case-1', requestId: 'request-1',
        traceUserIdSource: 'explicit', benchmark: 'longmemevalv2', datasetVersion: 'small',
        datasetSha256: 'b'.repeat(64), runUser: 'batch-user', harness: 'APUS' } : {}),
    }
    const replay = { sessionId: 'root', replayId: 'replay-1', monitorContext,
      historyMessages: [{ role: 'user', content: 'Past question' }, { role: 'assistant', content: 'Past answer' }] }
    const append = Object.getOwnPropertyDescriptor(Session.prototype, 'append')?.value as Session['append']
    const interrupted = vi.spyOn(Session.prototype, 'append').mockImplementation(function (this: Session, ...args) {
      if (String(this.id) === 'root' && args[0] === 'debug/history-replay') throw new Error('fixture interruption before receipt')
      return append.apply(this, args)
    })
    try {
      await expect(sdk.handleRequest('debug/session/replay-history', replay)).rejects.toThrow('fixture interruption before receipt')
    } finally {
      interrupted.mockRestore()
    }
    const receipt = await sdk.handleRequest('debug/session/replay-history', replay)
    expect(receipt).toMatchObject({ canPrompt: true })
    expect(await sdk.handleRequest('debug/session/replay-history', replay)).toEqual(receipt)
    await expect(sdk.handleRequest('debug/session/replay-history', { ...replay, monitorContext: { ...monitorContext, traceUserId: 'other' } }))
      .rejects.toThrow(/different history parameters/)
    const signal = new AbortController().signal
    expect(await native.deliverNext('monitor-1', signal)).toBe(true)
    const monitorFields = triggerKind === 'evaluation' ? { request_id: 'request-1', trace_user_id_source: 'explicit',
      benchmark: 'longmemevalv2', dataset_version: 'small', dataset_sha256: 'b'.repeat(64), run_user: 'batch-user',
      harness: 'APUS', evaluation_id: 'eval-1', case_id: 'case-1' } : {}
    expect(rows[0]).toMatchObject({ ...monitorFields, trigger_kind: triggerKind, event: { type: 'run/start', data: {
      deployment: { initializedRoute: { provider: 'recording', model: 'recording' }, historyMode: 'native' },
    } } })
    if (triggerKind !== 'evaluation') expect(rows[0]).not.toHaveProperty('request_id')
    expect(rows.filter(row => row.source_phase === 'history_replay').map(row => row.event)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'user/message' }), expect.objectContaining({ type: 'turn/end' }),
    ]))
    expect(rows.some(row => row.final)).toBe(false)
    expect(adapter.requests).toHaveLength(0)
    const prompt = { sessionId: 'root', contentBlocks: [{ type: 'text', text: 'Current question' }] }
    await expect(sdk.handleRequest('session/prompt', prompt)).rejects.toThrow(/monitorRunId/)
    await expect(sdk.handleRequest('session/prompt', { ...prompt, monitorContext: { ...monitorContext, runId: 'different' } }))
      .rejects.toThrow(/monitorRunId/)
    await expect(sdk.handleRequest('session/prompt', { ...prompt, monitorContext: { ...monitorContext, traceUserId: 'other' } }))
      .rejects.toThrow(/monitor identity/)
    expect(adapter.requests).toHaveLength(0)

    const cold = new Context()
    const coldStorage = new JsonStorageBackend(join(root, 'outbox'))
    let coldSdk: HarnessSdkJsonRpcServer | undefined
    try {
      await mountAgentLoopTestDependencies(cold)
      await cold.plugin(Jsonl, { root: join(root, 'sessions'), compression: 'none' })
      await cold.plugin(Monitor, {
        kv: coldStorage.kv, limits: { maxBytes: 65536, batchItems: 32 }, pendingHandoffs: 128,
        send: async () => { throw new Error('cold lookup must not send anything') },
      })
      const coldAdapter = new MockAdapter([])
      cold.llm.registerAdapter(['recording'], coldAdapter)
      coldSdk = new HarnessSdkJsonRpcServer(cold, { request: async () => { throw new Error('unexpected host request') }, notify: () => {} },
        { debugHistoryReplay: true })
      await coldSdk.initialize({ cwd: root, provider: 'recording', model: 'recording' })
      await expect(coldSdk.handleRequest('session/prompt', prompt)).rejects.toThrow(/monitorRunId/)
      // This reader has no Agent factory or Session writer and cannot take over the live run.
      await expect(coldSdk.handleRequest('session/prompt', { ...prompt, monitorContext })).rejects.toThrow(/no agent factory/)
      expect(cold.sessions.list()).toEqual([])
      expect(coldAdapter.requests).toEqual([])
    } finally {
      await coldSdk?.shutdown()
      await cold.fiber.dispose()
      await coldStorage.close()
    }

    await sdk.handleRequest('session/prompt', { ...prompt, monitorContext })
    await vi.waitFor(async () => {
      await native.deliverNext('monitor-1', signal)
      expect(rows.filter(row => row.final)).toHaveLength(1)
    })
    await expect(sdk.handleRequest('session/prompt', { ...prompt, monitorContext })).rejects.toThrow(/monitor.*run/)
    expect(adapter.requests).toHaveLength(1)
    const settled = rows.find(row => row.event && typeof row.event === 'object' && 'type' in row.event
      && row.event.type === 'llm/dispatch-settled')
    const numeric: unknown = expect.any(Number)
    expect(settled).toMatchObject({ event: { data: { sessionId: 'root' } }, request_view: {
      sessionId: 'root', messages: adapter.requests[0]?.messages,
      dispatchSeq: numeric, settlementSeq: numeric,
    } })
    expect(new Set(rows.map(row => row.run_id))).toEqual(new Set(['monitor-1']))
    expect(rows.filter(row => row.event && typeof row.event === 'object' && 'type' in row.event && row.event.type === 'run/start')).toHaveLength(1)
    expect(rows.filter(row => row.event && typeof row.event === 'object' && 'type' in row.event
      && row.event.type === 'turn/end').map(row => row.source_phase)).toEqual(['history_replay', undefined])
    expect(rows.at(-1)).toMatchObject({ ...monitorFields, trigger_kind: triggerKind,
      final: true, event: { type: 'run/end', data: { status: 'succeeded' } } })

    await sdk.shutdown()
    sdk = undefined
    const disabled = new Context()
    let disabledSdk: HarnessSdkJsonRpcServer | undefined
    try {
      await mountAgentLoopTestDependencies(disabled)
      await disabled.plugin(AgentLoop, { agents: [] })
      await disabled.plugin(Jsonl, { root: join(root, 'sessions'), compression: 'none' })
      disabled.provide('sessionQuery', {
        observeSession: async (id: Session['id']) => {
          await using reader = await disabled.sessionPersistence.open(id, 'read')
          return { header: reader.header, [Symbol.dispose]: () => {} }
        },
      })
      const disabledAdapter = new MockAdapter([])
      disabled.llm.registerAdapter(['recording'], disabledAdapter)
      disabledSdk = new HarnessSdkJsonRpcServer(disabled, {
        request: async () => { throw new Error('unexpected host request') }, notify: () => {},
      })
      await disabledSdk.initialize({ cwd: root, provider: 'recording', model: 'recording' })
      await expect(disabledSdk.handleRequest('session/prompt', prompt)).rejects.toThrow(/Debug replay disabled/)
      expect(disabledAdapter.requests).toEqual([])
    } finally {
      await disabledSdk?.shutdown()
      await disabled.fiber.dispose()
    }
  } finally {
    await sdk?.shutdown()
    await ctx.fiber.dispose()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})


it.each([false, true])('hands off a durable replay before the receiver drains and restores its ordered history without another prompt (restart: %s)', async (restart) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-replay-pressure-'))
  const sent: MonitorEnvelope[] = []
  const sessionId = 'pressured'
  const monitorContext = { version: 1, runId: 'paused', rootSessionId: sessionId, triggerKind: 'evaluation', traceUserId: 'qa',
    evaluationId: 'registered', caseId: 'case', requestId: 'one' }
  const prompt = { sessionId, monitorContext, contentBlocks: [{ type: 'text', text: 'Current question' }] }
  const adapter = new MockAdapter([textResponse('current answer')])
  const boot = async (online: boolean) => {
    const ctx = new Context()
    const storage = new JsonStorageBackend(join(root, 'outbox'))
    const deliveryIndex = await storage.kv.open({ name: 'index', version: 1, tables: ['runs'], hasGlobal: false, layout: 'per-record' })
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Jsonl, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(Monitor, {
      kv: storage.kv, deliveryIndex, limits: { maxBytes: 65536, maxItems: 1, batchItems: 4 }, pendingHandoffs: 8,
      automaticDelivery: { maxAttempts: 1, retryDelayMs: 5, attemptTimeoutMs: 100 },
      send: async (batch) => {
        if (!online) return { status: 'pending' }
        sent.push(...batch)
        return { status: 'accepted', durable: true, count: batch.length }
      },
    })
    const native = ctx.get('sessionTelemetry')
    if (!(native instanceof Monitor)) throw new Error('native monitor did not mount')
    ctx.llm.registerAdapter(['recording'], adapter)
    const sdk = new HarnessSdkJsonRpcServer(ctx, { request: async () => { throw new Error('unexpected host request') }, notify: () => {} },
      { debugHistoryReplay: true, recordLlmDispatch: true })
    await sdk.initialize({ cwd: root, provider: 'recording', model: 'recording' })
    return { native, sdk, deliveryIndex, close: async () => { await sdk.shutdown(); await ctx.fiber.dispose(); await storage.close() } }
  }
  try {
    let writer = await boot(false)
    try {
      expect(await writer.sdk.handleRequest('debug/session/replay-history', { sessionId, replayId: 'first', monitorContext,
        historyMessages: [{ role: 'user', content: 'Past question' }, { role: 'assistant', content: 'Past answer' }],
      })).toMatchObject({ canPrompt: true })
      if (restart) {
        await writer.close()
        writer = await boot(false)
      }
      const waiting = writer.sdk.handleRequest('session/prompt', prompt)
      await expect(waiting).resolves.toHaveProperty('messageId')
      await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
      await expect(writer.sdk.handleRequest('session/prompt', prompt)).rejects.toThrow(/monitor.*run/)
      expect(writer.native.status('paused')).toMatchObject({ pending: 1, acceptedThrough: 0 })
      const other = { ...monitorContext, runId: 'second', rootSessionId: 'second', requestId: 'two', caseId: 'two' }
      await expect(writer.sdk.handleRequest('debug/session/replay-history', {
        sessionId: 'second', replayId: 'second', monitorContext: other,
        historyMessages: [{ role: 'user', content: 'Other question' }],
      })).rejects.toThrow(/monitor.*capacity/)
      expect(writer.native.status('second')).toBeUndefined()
    } finally { await writer.close() }
    const reader = await boot(true)
    try {
      await reader.native.recoverDelivery(SessionId(sessionId), 'paused', true)
      await vi.waitFor(() => { expect(sent.at(-1)?.final).toBe(true) })
      expect(sent.map(row => row.delivery_seq)).toEqual(sent.map((_, i) => i + 1))
      expect(sent.filter(row => row.source_phase === 'history_replay').map(row => row.event)).toMatchObject([
        { type: 'turn/start' }, { type: 'step/start' }, { type: 'system/message' }, { type: 'user/message' },
        { type: 'assistant/message' }, { type: 'step/end' }, { type: 'turn/end' },
      ])
      expect(sent.filter(row => row.request_view !== undefined)).toHaveLength(1)
      expect(sent.at(-1)).toMatchObject({ event: { type: 'run/end', data: { status: 'succeeded' } } })
      const next = { ...monitorContext, rootSessionId: 'next', caseId: 'next', runId: 'next', requestId: 'next' }
      await expect(reader.sdk.handleRequest('debug/session/replay-history', {
        sessionId: 'next', replayId: 'next', monitorContext: next,
        historyMessages: [{ role: 'user', content: 'Another question' }],
      })).resolves.toMatchObject({ canPrompt: true })
      vi.spyOn(reader.deliveryIndex, 'getRecord').mockResolvedValueOnce(undefined)
      await expect(reader.sdk.handleRequest('session/prompt', { ...prompt, sessionId: 'next', monitorContext: next }))
        .rejects.toThrow(/binding failed its durable readback/)
      expect(adapter.requests).toHaveLength(1)
    } finally { await reader.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('sends the exact request view for a monitored Web turn without an SDK server', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-monitored-web-'))
  const ctx = new Context()
  const storage = new JsonStorageBackend(join(root, 'outbox'))
  const rows: MonitorEnvelope[] = []
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Jsonl, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(Monitor, {
      kv: storage.kv, limits: { maxBytes: 65536, batchItems: 32 }, pendingHandoffs: 128,
      send: async (batch) => {
        rows.push(...batch)
        return { status: 'accepted', durable: true, count: batch.length }
      },
    })
    const native = ctx.get('sessionTelemetry')
    if (!(native instanceof Monitor)) throw new Error('native monitor did not mount')
    const adapter = new MockAdapter([textResponse('ok')])
    ctx.llm.registerAdapter(['recording'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('web-session'), { provider: 'recording', model: 'recording' })
    const message = createUserMessage({ source: { kind: 'user', entrypoint: 'web' }, content: [{ type: 'text', text: 'fixture question' }] })
    const recall = createUserMessage({ source: { kind: 'shared-readonly-history' }, content: [{ type: 'text', text: 'fixture recall source 32 and 33' }] })
    const dispose = ctx.on('agent/pre-step', async (_input, next) => {
      const decision = await next()
      return decision.kind === 'enter' ? { ...decision, messages: [...decision.messages, recall] } : decision
    })
    try {
      await native.trackTurn(agent.session, {
        runId: 'web-run', triggerKind: 'manual', traceScope: 'session', traceUserId: 'qa',
      }, String(message.id))
      agent.followup(message)
      await agent.whenIdle()
      const signal = new AbortController().signal
      await vi.waitFor(async () => {
        await native.deliverNext('web-run', signal)
        expect(rows.some(row => row.final)).toBe(true)
      })
      expect(adapter.requests).toHaveLength(1)
      const record = rows.find(row => row.request_view !== undefined)
      const numeric: unknown = expect.any(Number)
      expect(record).toMatchObject({ trace_scope: 'session', event: { type: 'llm/dispatch-settled' }, request_view: {
        sessionId: 'web-session', messages: adapter.requests[0]?.messages,
        dispatchSeq: numeric, settlementSeq: numeric,
      } })
      expect(adapter.requests[0]?.messages).toContainEqual(recall)
    } finally {
      dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})
