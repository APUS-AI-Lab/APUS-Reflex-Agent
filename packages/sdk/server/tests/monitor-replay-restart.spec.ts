import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { Session } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import Monitor from '@deepseek-ai/dsh-session-telemetry-autoeval'
import { expect, it, vi } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

const restartScenarios = ['complete', 'queue-gap', 'historical-gap', 'root-unqueued', 'redaction-refuses', 'before-receipt'] as const

it.each(restartScenarios)('continues the original monitored replay after restart: %s', async (scenario) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-replay-monitor-restart-'))
  const rows: { sequence: number; final: boolean; phase: unknown; event: unknown }[] = []
  const monitorContext = { version: 1, runId: 'original-run', rootSessionId: 'root', triggerKind: 'debug-replay', traceUserId: 'qa' }
  const replay = { sessionId: 'root', replayId: 'replay', monitorContext,
    historyMessages: [{ role: 'user', content: 'Past question' }, { role: 'assistant', content: 'Past answer' }] }
  const prompt = { sessionId: 'root', monitorContext, contentBlocks: [{ type: 'text', text: 'Current question' }] }
  async function runtime<T>(run: (sdk: HarnessSdkJsonRpcServer, monitor: Monitor, adapter: MockAdapter) => Promise<T>): Promise<T> {
    const ctx = new Context()
    const storage = new JsonStorageBackend(join(root, 'outbox'))
    let sdk: HarnessSdkJsonRpcServer | undefined
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Jsonl, { root: join(root, 'sessions'), compression: 'none' })
      const firstRuntime = rows.length === 0
      ctx.on('session-telemetry/record', (record, next) => {
        const type = record.attributes['event.type']
        if (scenario === 'root-unqueued' && firstRuntime && record.attributes['monitor.run_id'] === monitorContext.runId) {
          throw new Error('fixture interruption before root events were queued')
        }
        if (type === 'debug/history-replay' && (scenario === 'redaction-refuses' || (firstRuntime && scenario === 'queue-gap'))) {
          throw new Error('test redaction withheld the replay receipt')
        }
        if (scenario === 'historical-gap' && type === 'assistant/message' && record.attributes['monitor.source_phase'] === 'history_replay') {
          if (firstRuntime) throw new Error('test redaction withheld the original answer')
          return { ...next(), body: { redacted: true } }
        }
        return next()
      })
      await ctx.plugin(Monitor, {
        kv: storage.kv, limits: { maxBytes: 65536, batchItems: 32 }, pendingHandoffs: 128,
        send: async (batch) => {
          for (const item of batch) {
            expect(item.run_id).toBe(monitorContext.runId)
            rows.push({ sequence: item.delivery_seq, final: item.final, phase: item.source_phase, event: item.event })
          }
          return { status: 'accepted', durable: true, count: batch.length }
        },
      })
      const native = ctx.get('sessionTelemetry')
      if (!(native instanceof Monitor)) throw new Error('native monitor did not mount')
      const adapter = new MockAdapter([textResponse('ok')])
      ctx.llm.registerAdapter(['recording'], adapter)
      sdk = new HarnessSdkJsonRpcServer(ctx, {
        request: async () => { throw new Error('unexpected host request') }, notify: () => {},
      }, { debugHistoryReplay: true })
      await sdk.initialize({ cwd: root, provider: 'recording', model: 'recording' })
      return await run(sdk, native, adapter)
    } finally {
      await sdk?.shutdown()
      await ctx.fiber.dispose()
      await storage.close()
    }
  }
  const signal = new AbortController().signal
  try {
    await runtime(async (sdk, native, adapter) => {
      if (scenario === 'before-receipt') {
        const append = Object.getOwnPropertyDescriptor(Session.prototype, 'append')?.value as Session['append']
        const fault = vi.spyOn(Session.prototype, 'append').mockImplementation(function (this: Session, ...args) {
          if (String(this.id) === 'root' && args[0] === 'debug/history-replay') throw new Error('fixture interruption before receipt')
          return append.apply(this, args)
        })
        try {
          await expect(sdk.handleRequest('debug/session/replay-history', replay)).rejects.toThrow('fixture interruption before receipt')
        } finally {
          fault.mockRestore()
        }
      } else {
        expect(await sdk.handleRequest('debug/session/replay-history', replay)).toMatchObject({ canPrompt: true })
      }
      expect(await native.deliverNext(monitorContext.runId, signal)).toBe(true)
      expect(rows.some(row => row.final)).toBe(false)
      expect(adapter.requests).toHaveLength(0)
    })
    await runtime(async (sdk, native, adapter) => {
      if (scenario === 'redaction-refuses') {
        await expect(sdk.handleRequest('session/prompt', prompt)).rejects.toThrow(/redaction withheld/)
        expect(adapter.requests).toHaveLength(0)
        expect(rows.some(row => row.final)).toBe(false)
        return
      }
      const originalHistory = rows.filter(row => row.phase === 'history_replay')
      if (scenario === 'root-unqueued') {
        expect(rows).toMatchObject([{ sequence: 1, final: false, event: { type: 'run/start' } }])
        expect(originalHistory).toEqual([])
      } else {
        expect(originalHistory).not.toHaveLength(0)
      }
      if (scenario === 'before-receipt') {
        await expect(sdk.handleRequest('session/prompt', prompt)).rejects.toThrow(/durable receipt/)
        expect(await sdk.handleRequest('debug/session/replay-history', replay)).toMatchObject({ canPrompt: true })
        expect(adapter.requests).toHaveLength(0)
      }
      await expect(sdk.handleRequest('session/prompt', prompt)).resolves.toHaveProperty('messageId')
      await vi.waitFor(async () => {
        await native.deliverNext(monitorContext.runId, signal)
        expect(rows.filter(row => row.final)).toHaveLength(1)
      })
      expect(adapter.requests).toHaveLength(1)
      const deliveredHistory = rows.filter(row => row.phase === 'history_replay')
      if (scenario === 'root-unqueued') {
        expect(deliveredHistory.map(row => row.event)).toMatchObject([
          { type: 'turn/start' }, { type: 'step/start' }, { type: 'system/message' }, { type: 'user/message' },
          { type: 'assistant/message' }, { type: 'step/end' }, { type: 'turn/end' },
        ])
        expect(rows.filter(row => row.event && typeof row.event === 'object' && 'type' in row.event
          && row.event.type === 'debug/history-replay')).toHaveLength(1)
      } else if (scenario === 'historical-gap') {
        expect(deliveredHistory.slice(0, originalHistory.length)).toEqual(originalHistory)
        expect(deliveredHistory.slice(originalHistory.length).map(row => row.event)).toMatchObject([
          { type: 'assistant/message', data: { redacted: true } }, { type: 'step/end' }, { type: 'turn/end' },
        ])
      } else {
        expect(deliveredHistory).toEqual(originalHistory)
      }
      expect(rows.map(row => row.sequence)).toEqual(rows.map((_, index) => index + 1))
      expect(rows.filter(row => row.event && typeof row.event === 'object' && 'type' in row.event && row.event.type === 'run/start')).toHaveLength(1)
    })
    if (scenario === 'redaction-refuses') return
    await runtime(async (sdk, _native, adapter) => {
      await expect(sdk.handleRequest('session/prompt', prompt)).rejects.toThrow(/monitor|replay/)
      expect(adapter.requests).toHaveLength(0)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
