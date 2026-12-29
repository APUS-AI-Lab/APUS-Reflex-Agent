import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

class ReplayAdapter extends MockAdapter {
  override async resolveModel(provider: string, model: string) {
    return { ...await super.resolveModel(provider, model), context: { contextWindow: 1400 } }
  }
}

async function withRuntime<T>(
  root: string,
  run: (sdk: HarnessSdkJsonRpcServer, ctx: Context, adapter: ReplayAdapter) => Promise<T>,
  options: { model?: string; maxTokens?: number; thresholdRatio?: number } = {},
): Promise<T> {
  const config = join(root, 'cordis.yml')
  const builtins = {
    projection: SessionProjectionRegistry, llm: LlmRuntime, sessions: SessionStore,
    persistence: JsonlSessionPersistence, prompt: SystemPrompt, tools: ToolRuntime,
    meter: TokenMeter, agents: AgentRegistry, loop: AgentLoop, compaction: BasicCompactionEngine,
  }
  const configs: Record<string, object> = {
    persistence: { root: join(root, 'sessions'), compression: 'none' },
    prompt: { personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: false },
    loop: { agents: [] },
    compaction: { auto: false, thresholdRatio: options.thresholdRatio ?? 0.5, headroomTokens: 64, retainTokens: 100, maxTokens: 32 },
  }
  await writeFile(config, JSON.stringify(Object.keys(builtins).map(id => ({
    id, name: `cordis:${id}`, config: configs[id],
  }))))
  const ctx = await boot('sdk-native-recovery-test', config, [], (root) => {
    Object.assign(root.loader.builtins, builtins)
  })
  const sdk = new HarnessSdkJsonRpcServer(ctx, {
    request: async () => { throw new Error('unexpected SDK host request') }, notify: () => {},
  }, { debugHistoryReplay: true })
  try {
    const adapter = new ReplayAdapter(Array.from({ length: 16 }, () => textResponse('A short summary.')))
    ctx.llm.registerAdapter(['recording'], adapter)
    await sdk.initialize({ cwd: root, provider: 'recording', model: options.model ?? 'recording',
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
    })
    return await run(sdk, ctx, adapter)
  } finally {
    try {
      await sdk.shutdown()
    } finally {
      await ctx.fiber.dispose()
    }
  }
}

it.each([
  ['route', { model: 'other-model' }],
  ['output budget', { maxTokens: 64 }],
  ['pressure policy', { thresholdRatio: 0.7 }],
] as const)('refuses a completed replay after its %s changes across runtime restarts', async (_field, changed) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-replay-config-'))
  const params = {
    replayId: 'stable-replay', sessionId: 'stable-session',
    historyMessages: [{ role: 'user', content: 'Short recorded history.' }],
  }
  try {
    const receipt = await withRuntime(root, sdk => sdk.handleRequest('debug/session/replay-history', params))
    expect(receipt).toMatchObject({ canPrompt: true, replayedMessages: 1 })
    await withRuntime(root, async (sdk, _ctx, adapter) => {
      await expect(sdk.handleRequest('debug/session/replay-history', params)).rejects.toThrow(/different replay configuration/)
      expect(adapter.requests).toHaveLength(0)
    }, changed)
    await withRuntime(root, async (sdk, _ctx, adapter) => {
      await expect(sdk.handleRequest('debug/session/replay-history', params)).resolves.toEqual(receipt)
      expect(adapter.requests).toHaveLength(0)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['raw', 'digest'] as const)('reads a completed receipt with the legacy %s fingerprint', async (format) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-legacy-replay-'))
  const sessionId = SessionId('legacy-session')
  const params = { replayId: 'legacy-replay', sessionId: String(sessionId), historyMessages: [] }
  const input = JSON.stringify({ sessionId: params.sessionId, cwd: null, agentPreset: null, historyMessages: [] })
  const fingerprint = format === 'raw' ? input : createHash('sha256').update(input).digest('hex')
  const receipt = {
    replayId: params.replayId, sessionId: params.sessionId, replayedMessages: 0, replayedTurns: 0,
    admittedRecords: 0, deduplicatedRecords: 0, rejectedCandidates: 0, failedCandidates: 0,
    uncoveredSources: 0, sourcePersistence: 'durable', indexPersistence: 'not-applicable', historyMode: 'native', canPrompt: true,
  } as const
  try {
    await withRuntime(root, async (_sdk, ctx) => {
      const handle = await ctx.agents.create({ sessionId, meta: { cwd: root } })
      try {
        handle.agent.session.append('debug/history-replay', { version: 1, replayId: params.replayId, fingerprint, receipt })
        expect(await ctx.sessions.flush(handle.agent.session)).toBe(true)
      } finally {
        await handle.dispose()
      }
    })
    await withRuntime(root, async (sdk, _ctx, adapter) => {
      await expect(sdk.handleRequest('debug/session/replay-history', params)).resolves.toEqual(receipt)
      expect(adapter.requests).toHaveLength(0)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('infers below-threshold without fabricating token counts for a closed turn with no compression', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-native-inferred-'))
  const sessionId = SessionId('closed-turn-no-progress')
  const params = { replayId: 'inferred-replay', sessionId: String(sessionId),
    historyMessages: [{ role: 'user', content: 'Short recorded history.' }] }
  try {
    await withRuntime(root, async (sdk, ctx, adapter) => {
      const stop = new Error('interrupted after turn/end and before its replay progress')
      const append = Object.getOwnPropertyDescriptor(Session.prototype, 'append')?.value as Session['append']
      const interrupt = vi.spyOn(Session.prototype, 'append').mockImplementation(function (
        this: Session, ...args: Parameters<Session['append']>
      ) {
        if (this.id === sessionId && args[0] === 'debug/history-replay-progress') throw stop
        return append.apply(this, args)
      })
      try {
        await expect(sdk.handleRequest('debug/session/replay-history', params)).rejects.toBe(stop)
      } finally {
        interrupt.mockRestore()
      }
      const live = ctx.sessions.get(sessionId)
      if (live === undefined) throw new Error('the interrupted replay left no live session')
      expect(await ctx.sessions.flush(live)).toBe(true)
      expect(adapter.requests).toHaveLength(0)
    })
    await withRuntime(root, async (sdk, ctx, adapter) => {
      await expect(sdk.handleRequest('debug/session/replay-history', params)).resolves.toMatchObject({ canPrompt: true })
      await using stored = await ctx.sessionPersistence.open(sessionId, 'read')
      const { events } = await stored.read()
      const end = events.findLast(event => event.type === 'turn/end')
      const progress = events.findLast(event => event.type === 'debug/history-replay-progress')
      expect(end).toBeDefined()
      expect(progress?.data).toEqual({ version: 1, replayId: params.replayId, nextMessageIndex: 1,
        throughSeq: end?.seq, closedTurn: 1, pressureOutcome: 'below-threshold', pressureEvidence: 'inferred-from-closed-turn' })
      expect(replaySources(events)).toHaveLength(1)
      expect(events.filter(event => event.type === 'compaction/start')).toHaveLength(0)
      expect(adapter.requests).toHaveLength(0)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

function replaySources(events: readonly SessionEvent[]) {
  return events.filter((event): event is SessionEvent<'assistant/message'> | SessionEvent<'user/message'> =>
    event.type === 'assistant/message' || (event.type === 'user/message' && event.data.source.kind === 'user'),
  )
}

it.each(['before-turn-end', 'after-turn-end', 'start-only', 'summary-without-end', 'wrong-range', 'wrong-turn'] as const)('recovers a replay interrupted at %s without repeating durable work', async (interruption) => {
  const incomplete = interruption === 'start-only' || interruption === 'summary-without-end'
  const valid = interruption === 'before-turn-end' || interruption === 'after-turn-end'
  const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-native-recovery-'))
  const sessionId = SessionId('native-recovery-replay')
  const params = {
    replayId: 'native-recovery-replay',
    sessionId: String(sessionId),
    historyMessages: Array.from({ length: 10 }, (_, index) => [
      { role: 'user' as const, content: `Historical user ${index}: ${'past conversation '.repeat(90)}` },
      { role: 'assistant' as const, content: `Historical answer ${index}: ${'original reply '.repeat(90)}` },
    ]).flat(),
  }
  try {
    const interrupted = await withRuntime(root, async (sdk, ctx, adapter) => {
      const stop = new Error(`test interruption ${interruption}`)
      const originalAppend = Object.getOwnPropertyDescriptor(Session.prototype, 'append')?.value as Session['append']
      let compactedTurn: number | undefined
      const interrupt = vi.spyOn(Session.prototype, 'append').mockImplementation(function (
        this: Session, ...args: Parameters<Session['append']>
      ) {
        const type = args[0] as string
        const data = args[1] as { turn?: number | null; closedTurn?: number; shadowedRange?: { start: number; end: number } } | undefined
        if (this.id !== sessionId) return originalAppend.apply(this, args)
        if (type === 'compaction/start' && data?.turn != null) compactedTurn = data.turn
        if (compactedTurn !== undefined) {
          if (interruption === 'start-only' && type === 'compaction/summary') throw stop
          if (incomplete && (type === 'compaction/end' || type === 'debug/history-replay-progress')) throw stop
          if (interruption === 'wrong-range' && type === 'compaction/summary' && data?.shadowedRange !== undefined) {
            Object.assign(data, { shadowedSeqs: [data.shadowedRange.start - 1] })
          }
          if (interruption === 'wrong-turn' && type === 'compaction/end' && data?.turn != null) {
            Object.assign(data, { turn: data.turn - 1 })
          }
          if (interruption !== 'after-turn-end' && type === 'turn/end' && data?.turn === compactedTurn
            || interruption === 'after-turn-end' && type === 'debug/history-replay-progress' && data?.closedTurn === compactedTurn) throw stop
        }
        return originalAppend.apply(this, args)
      })
      try {
        await expect(sdk.handleRequest('debug/session/replay-history', params)).rejects.toBe(stop)
      } finally {
        interrupt.mockRestore()
      }
      const live = ctx.sessions.get(sessionId)
      if (live === undefined) throw new Error('the interrupted replay left no live session')
      expect(await ctx.sessions.flush(live)).toBe(true)
      const events = live.snapshotEvents()
      if (compactedTurn === undefined) throw new Error('the replay compacted no historical turn')
      const starts = events.filter((event): event is SessionEvent<'compaction/start'> =>
        event.type === 'compaction/start' && event.data.turn === compactedTurn,
      )
      expect(starts).toHaveLength(1)
      const compactionId = starts[0]?.data.compactionId
      const ends = events.filter((event): event is SessionEvent<'compaction/end'> =>
        event.type === 'compaction/end' && event.data.compactionId === compactionId,
      )
      expect(ends).toHaveLength(incomplete ? 0 : 1)
      expect(ends[0]?.data.error).toBeUndefined()
      expect(events.filter(event => event.type === 'compaction/summary' && event.data.compactionId === compactionId))
        .toHaveLength(interruption === 'start-only' ? 0 : 1)
      expect(events.filter(event => event.type === 'turn/end' && event.data.turn === compactedTurn))
        .toHaveLength(interruption === 'after-turn-end' ? 1 : 0)
      expect(events.filter(event => event.type === 'debug/history-replay-progress'
        && event.data.closedTurn === compactedTurn)).toHaveLength(0)
      expect(adapter.requests.length).toBeGreaterThanOrEqual(1)
      return {
        turn: compactedTurn, compactionId, throughSeq: ends[0]?.seq,
        sources: replaySources(events).map(event => event.seq),
        summaryCalls: adapter.requests.length,
      }
    })

    if (interruption === 'wrong-turn' || interruption === 'wrong-range') {
      const rejection = interruption === 'wrong-turn' ? /changes its owner turn/ : /do not name an exact current surface span/
      await withRuntime(root, async (sdk, _ctx, adapter) => {
        await expect(sdk.handleRequest('debug/session/replay-history', params)).rejects.toThrow(rejection)
        await expect(sdk.handleRequest('session/prompt', {
          sessionId: String(sessionId), contentBlocks: [{ type: 'text', text: 'Current question' }],
        })).rejects.toThrow()
        expect(adapter.requests).toHaveLength(0)
      })
      return
    }
    if (!valid) {
      await withRuntime(root, async (sdk, ctx, adapter) => {
        await expect(sdk.handleRequest('debug/session/replay-history', params)).resolves.toMatchObject({ canPrompt: false })
        await expect(sdk.handleRequest('session/prompt', {
          sessionId: String(sessionId), contentBlocks: [{ type: 'text', text: 'Current question' }],
        })).rejects.toThrow(/no durable receipt/)
        expect(adapter.requests).toHaveLength(0)
        await using stored = await ctx.sessionPersistence.open(sessionId, 'read')
        const { events } = await stored.read()
        expect(replaySources(events).map(event => event.seq)).toEqual(interrupted.sources)
        expect(events.filter(event => event.type === 'compaction/start')).toHaveLength(1)
        expect(events.filter(event => event.type === 'compaction/summary')).toHaveLength(interruption === 'start-only' ? 0 : 1)
        expect(events.filter(event => event.type === 'compaction/end')).toHaveLength(incomplete ? 0 : 1)
        expect(events.findLast(event => event.type === 'debug/history-replay-progress')?.data)
          .toMatchObject({ pressureOutcome: 'failed', pressureFailure: 'compaction-failed' })
      })
      return
    }

    await withRuntime(root, async (sdk, ctx, adapter) => {
      await expect(sdk.handleRequest('debug/session/replay-history', params)).resolves.toMatchObject({
        historyMode: 'native', replayedMessages: 20, replayedTurns: 10, canPrompt: true,
      })
      await using stored = await ctx.sessionPersistence.open(sessionId, 'read')
      const { events } = await stored.read()
      const progress = events.filter(event => event.type === 'debug/history-replay-progress'
        && event.data.closedTurn === interrupted.turn)
      expect(progress).toHaveLength(1)
      const restored = progress[0]
      if (restored?.type !== 'debug/history-replay-progress') throw new Error('the resumed replay wrote no progress')
      expect(restored.data.pressureOutcome).toBe('compacted')
      expect(restored.data.compactionId).toBe(interrupted.compactionId)
      expect(Number(restored.data.compactionThroughSeq)).toBe(Number(interrupted.throughSeq))
      const starts = events.filter(event => event.type === 'compaction/start' && event.data.turn === interrupted.turn)
      const summaries = events.filter(event => event.type === 'compaction/summary'
        && event.data.compactionId === interrupted.compactionId)
      expect(starts).toHaveLength(1)
      expect(summaries).toHaveLength(1)
      expect(new Set(events.filter(event => event.type === 'compaction/start')
        .map(event => String(event.data.compactionId))).size)
        .toBe(events.filter(event => event.type === 'compaction/start').length)
      expect(events.filter(event => event.type === 'turn/end' && event.data.turn === interrupted.turn)).toHaveLength(1)
      const sources = replaySources(events)
      const historySources = params.historyMessages.map(message => message.content)
      expect(sources.map(event => event.type === 'user/message' ? event.data.content : event.data.message.content))
        .toEqual(historySources.map(content => [{ type: 'text', text: content }]))
      expect(sources.slice(0, interrupted.sources.length).map(event => event.seq)).toEqual(interrupted.sources)
      expect(adapter.requests.length).toBeGreaterThanOrEqual(interrupted.summaryCalls)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
