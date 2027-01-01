import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

class ReplayAdapter extends MockAdapter {
  override async resolveModel(provider: string, model: string) {
    return { ...await super.resolveModel(provider, model), context: { contextWindow: 1400 } }
  }
}

async function withRuntime(run: (sdk: HarnessSdkJsonRpcServer, ctx: Context, adapter: ReplayAdapter) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-native-pressure-'))
  try {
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
      compaction: { auto: false, thresholdRatio: 0.5, headroomTokens: 64, retainTokens: 100, maxTokens: 32 },
    }
    await writeFile(config, JSON.stringify(Object.keys(builtins).map(id => ({
      id, name: `cordis:${id}`, config: configs[id],
    }))))
    const ctx = await boot('sdk-native-pressure-test', config, [], (ctx) => {
      Object.assign(ctx.loader.builtins, builtins)
    })
    const sdk = new HarnessSdkJsonRpcServer(ctx, {
      request: async () => { throw new Error('unexpected SDK host request') }, notify: () => {},
    }, { debugHistoryReplay: true })
    try {
      const adapter = new ReplayAdapter(Array.from({ length: 10 }, () => textResponse('A short summary.')))
      ctx.llm.registerAdapter(['recording'], adapter)
      await sdk.initialize({ cwd: root, provider: 'recording', model: 'recording' })
      await run(sdk, ctx, adapter)
    } finally {
      try {
        await sdk.shutdown()
      } finally {
        await ctx.fiber.dispose()
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

it('compacts native history between replayed turns without regenerating source answers', async () => {
  await withRuntime(async (sdk, ctx, adapter) => {
    const sessionId = SessionId('native-pressure-replay')
    const historyMessages = Array.from({ length: 10 }, (_, index) => [
      { role: 'user' as const, content: `Historical user ${index}: ${'past conversation '.repeat(90)}` },
      { role: 'assistant' as const, content: `Historical answer ${index}: ${'original reply '.repeat(90)}` },
    ]).flat()
    await expect(sdk.handleRequest('debug/session/replay-history', {
      replayId: 'native-pressure-replay', sessionId: String(sessionId), historyMessages,
    })).resolves.toMatchObject({ historyMode: 'native', replayedTurns: 10, replayedMessages: 20, canPrompt: true })
    await using stored = await ctx.sessionPersistence.open(sessionId, 'read')
    const { events } = await stored.read()
    const starts = events.filter(event => event.type === 'compaction/start')
    expect(starts.length).toBeGreaterThanOrEqual(2)
    expect(new Set(starts.map(event => event.data.turn)).size).toBeGreaterThanOrEqual(2)
    for (const start of starts) {
      const stepEnd = events.find(event => event.type === 'step/end' && event.data.turn === start.data.turn)
      const summary = events.find(event => event.type === 'compaction/summary' && event.data.compactionId === start.data.compactionId)
      const end = events.filter(event => event.type === 'compaction/end')
        .find(event => event.data.compactionId === start.data.compactionId)
      const turnEnd = events.find(event => event.type === 'turn/end' && event.data.turn === start.data.turn)
      expect(stepEnd).toBeDefined()
      expect(summary).toBeDefined()
      expect(end).toBeDefined()
      expect(turnEnd).toBeDefined()
      expect(Number(stepEnd?.seq)).toBeLessThan(Number(start.seq))
      expect(Number(start.seq)).toBeLessThan(Number(summary?.seq))
      expect(Number(summary?.seq)).toBeLessThan(Number(end?.seq))
      expect(Number(end?.seq)).toBeLessThan(Number(turnEnd?.seq))
      expect(end?.data.error).toBeUndefined()
    }
    expect(events.filter(event => event.type === 'user/message' && event.data.source.kind === 'compact-checkpoint'))
      .toHaveLength(starts.length)
    expect(events.filter(event => event.type === 'assistant/message').map(event => event.data.message.content))
      .toEqual(historyMessages.filter(message => message.role === 'assistant').map(message => [{ type: 'text', text: message.content }]))
    expect(adapter.requests).toHaveLength(starts.length)
  })
})

it('does not allow the current question after the pressure summary fails', async () => {
  await withRuntime(async (sdk, ctx, adapter) => {
    adapter.stream = async function* () {
      throw new Error('summary provider unavailable')
    }
    const sessionId = SessionId('native-pressure-failure')
    const historyMessages = Array.from({ length: 8 }, (_, index) => ({
      role: 'user' as const, content: `Historical user ${index}: ${'past conversation '.repeat(110)}`,
    }))
    const params = { replayId: 'native-pressure-failure', sessionId: String(sessionId), historyMessages }
    await expect(sdk.handleRequest('debug/session/replay-history', params))
      .resolves.toMatchObject({ historyMode: 'native', sourcePersistence: 'durable', canPrompt: false })
    await expect(sdk.handleRequest('session/prompt', {
      sessionId: String(sessionId), contentBlocks: [{ type: 'text', text: 'Current question' }],
    })).rejects.toThrow(/no durable receipt/)
    await expect(sdk.handleRequest('debug/session/replay-history', params))
      .resolves.toMatchObject({ canPrompt: false, sourcePersistence: 'durable' })
    adapter.stream = ReplayAdapter.prototype.stream.bind(adapter)
    const resumed = await sdk.handleRequest('debug/session/replay-history', params)
    expect(resumed).toMatchObject({ canPrompt: true, replayedMessages: 8, replayedTurns: 8 })
    const { events } = await (await ctx.sessionPersistence.open(sessionId, 'read')).read()
    expect(events.filter(event => event.type === 'turn/end')).toHaveLength(8)
    expect(events.filter(event => event.type === 'compaction/summary')).toHaveLength(events
      .filter(event => event.type === 'debug/history-replay-progress' && event.data.pressureOutcome === 'compacted').length)
    expect(events.filter(event => event.type === 'compaction/end')
      .some(event => event.data.error?.includes('summary provider unavailable'))).toBe(true)
    expect(events.some(event => event.type === 'debug/history-replay')).toBe(true)
    expect(adapter.requests.every(request => !JSON.stringify(request.messages).includes('Current question'))).toBe(true)
  })
})

it('records the pressure left behind by a compacted replay turn', async () => {
  await withRuntime(async (sdk, ctx) => {
    const sessionId = SessionId('native-pressure-post-compaction')
    const historyMessages = Array.from({ length: 8 }, (_, index) => ({
      role: 'user' as const, content: `Historical user ${index}: ${'past conversation '.repeat(110)}`,
    }))
    await sdk.handleRequest('debug/session/replay-history', {
      replayId: 'native-pressure-post-compaction',
      sessionId: String(sessionId),
      historyMessages,
    })
    const { events } = await (await ctx.sessionPersistence.open(sessionId, 'read')).read()
    const compacted = events.filter((event): event is SessionEvent<'debug/history-replay-progress'> =>
      event.type === 'debug/history-replay-progress' && event.data.pressureOutcome === 'compacted'
      && event.data.pressureTokens !== undefined)
    expect(compacted.length).toBeGreaterThan(0)
    for (const progress of compacted) {
      // A live compaction records the measurement taken after the replacement.
      // Reporting only the pre-compaction value makes a working compaction read
      // as one that left pressure unchanged or higher.
      expect(progress.data.pressureAfterTokens).toBeDefined()
      expect(progress.data.pressureAfterTokens!).toBeLessThan(progress.data.pressureTokens!)
    }
  })
})
