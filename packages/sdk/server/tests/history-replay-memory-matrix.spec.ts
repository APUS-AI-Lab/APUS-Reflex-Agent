import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import LlmRuntime, { type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import Monitor from '@deepseek-ai/dsh-session-telemetry-autoeval'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

class CountingAdapter extends MockAdapter {
  calls = 0
  maxInputBytes = 0

  override async resolveModel(provider: string, model: string) {
    return { ...await super.resolveModel(provider, model), context: { contextWindow: 8_000 } }
  }

  override async * stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls += 1
    this.maxInputBytes = Math.max(this.maxInputBytes, Buffer.byteLength(JSON.stringify(request.messages)))
    yield * textResponse('A short summary.')
  }
}

function sample(phase: string, turn: number, events: number, surfaceNodes: number) {
  const { heapUsed, heapTotal, rss, external, arrayBuffers } = process.memoryUsage()
  return { phase, turn, events, surfaceNodes, heapUsed, heapTotal, rss, external, arrayBuffers }
}

it.each([
  { name: 'replay-only', pressure: false, monitored: false },
  { name: 'replay-monitor', pressure: false, monitored: true },
  { name: 'replay-pressure', pressure: true, monitored: false },
  { name: 'replay-pressure-monitor', pressure: true, monitored: true },
])('records real replay and pressure boundaries: $name', async ({ name, pressure, monitored }) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-replay-memory-'))
  const storage = new JsonStorageBackend(join(root, 'outbox'))
  try {
    const config = join(root, 'cordis.yml')
    const entries = {
      projection: SessionProjectionRegistry, llm: LlmRuntime, sessions: SessionStore,
      persistence: JsonlSessionPersistence, prompt: SystemPrompt, tools: ToolRuntime,
      meter: TokenMeter, agents: AgentRegistry, loop: AgentLoop,
      ...(pressure ? { compaction: BasicCompactionEngine } : {}),
    }
    const configs: Record<string, object> = {
      persistence: { root: join(root, 'sessions'), compression: 'none' },
      prompt: { personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: false },
      loop: { agents: [] },
      compaction: { auto: false, thresholdRatio: 0.5, headroomTokens: 64, retainTokens: 160, maxTokens: 32 },
    }
    await writeFile(config, JSON.stringify(Object.keys(entries).map(id => ({ id, name: `cordis:${id}`, config: configs[id] }))))
    const ctx = await boot('sdk-replay-memory', config, [], (ctx) => { Object.assign(ctx.loader.builtins, entries) })
    const sdk = new HarnessSdkJsonRpcServer(ctx, {
      request: async () => { throw new Error('unexpected SDK host request') }, notify: () => {},
    }, { debugHistoryReplay: true })
    let monitor: Monitor | undefined
    let delivered = 0
    let deliveredBytes = 0
    let deliveredThrough = 0
    const sessionId = SessionId('memory-matrix')
    try {
      if (monitored) {
        await ctx.plugin(Monitor, {
          kv: storage.kv, limits: { maxBytes: 2 * 1024 * 1024, batchItems: 32 }, pendingHandoffs: 128,
          send: async (batch) => {
            for (const envelope of batch) {
              expect(envelope.delivery_seq).toBe(++deliveredThrough)
              delivered += 1
              deliveredBytes += Buffer.byteLength(JSON.stringify(envelope))
            }
            return { status: 'accepted', durable: true, count: batch.length }
          },
        })
        const backend = ctx.get('sessionTelemetry')
        if (!(backend instanceof Monitor)) throw new Error('native monitor did not mount')
        monitor = backend
      }
      const adapter = new CountingAdapter([])
      ctx.llm.registerAdapter(['recording'], adapter)
      await sdk.initialize({ cwd: root, provider: 'recording', model: 'recording' })
      const turns = 32
      const historyMessages = Array.from({ length: turns }, (_, index) => [
        { role: 'user', content: `Historical user ${index}: ${'past conversation '.repeat(180)}` },
        { role: 'assistant', content: `Historical answer ${index}: ${'original reply '.repeat(180)}` },
      ]).flat()
      const samples = [sample('before-replay', 0, 0, 0)]
      const unlisten = ctx.on('session/event', (session, event) => {
        if (session.id !== sessionId) return
        if (event.type === 'turn/end' || event.type === 'compaction/start' || event.type === 'compaction/end') {
          samples.push(sample(event.type, event.data.turn ?? 0, Number(session.seq), session.surface.nodes.length))
        }
      })
      const runId = 'memory-matrix-run'
      try {
        await expect(sdk.handleRequest('debug/session/replay-history', {
          sessionId: String(sessionId), replayId: 'memory-matrix-replay', historyMessages,
          ...(monitored ? { monitorContext: { version: 1, runId, rootSessionId: String(sessionId), triggerKind: 'debug-replay', traceUserId: 'fixture' } } : {}),
        })).resolves.toMatchObject({ historyMode: 'native', replayedTurns: turns, replayedMessages: turns * 2, canPrompt: true })
      } finally {
        unlisten()
      }
      const outboxBeforeDelivery = monitor?.status(runId)
      if (monitor !== undefined) {
        const signal = AbortSignal.timeout(5_000)
        while (await monitor.deliverNext(runId, signal)) {
          signal.throwIfAborted()
        }
        expect(delivered).toBeGreaterThan(turns)
        expect(monitor.status(runId)).toMatchObject({ pending: 0, acceptedThrough: delivered })
      }
      await using stored = await ctx.sessionPersistence.open(sessionId, 'read')
      const { events } = await stored.read()
      const starts = events.filter(event => event.type === 'compaction/start')
      const ends = events.filter(event => event.type === 'compaction/end')
      expect(ends.map(event => [event.data.compactionId, event.data.error]))
        .toEqual(starts.map(event => [event.data.compactionId, undefined]))
      expect(adapter.calls).toBe(ends.length)
      if (pressure) expect(ends.length).toBeGreaterThanOrEqual(2)
      else expect(ends).toHaveLength(0)
      expect(events.filter(event => event.type === 'turn/end')).toHaveLength(turns)
      expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(turns)
      expect(samples.filter(row => row.phase === 'turn/end')).toHaveLength(turns)
      const outputDir = process.env.DSH_REPLAY_MEMORY_SAMPLE_DIR
      if (outputDir) {
        await writeFile(join(outputDir, `${name}.json`), JSON.stringify({
          name, pid: process.pid, node: process.version, historyBytes: Buffer.byteLength(JSON.stringify(historyMessages)),
          compactions: ends.length, maxSummaryInputBytes: adapter.maxInputBytes, delivered, deliveredBytes,
          outboxBeforeDelivery, samples,
        }) + '\n', { mode: 0o600 })
      }
    } finally {
      try { await sdk.shutdown() } finally { await ctx.fiber.dispose() }
    }
  } finally {
    try { await storage.close() } finally { await rm(root, { recursive: true, force: true }) }
  }
}, 30_000)
