import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Session, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { expect, it, vi } from 'vitest'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

async function withRuntime<T>(
  root: string, run: (sdk: HarnessSdkJsonRpcServer, ctx: Context, adapter: MockAdapter) => Promise<T>,
): Promise<T> {
  const ctx = new Context()
  let sdk: HarnessSdkJsonRpcServer | undefined
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const adapter = new MockAdapter([])
    ctx.llm.registerAdapter(['recording'], adapter)
    sdk = new HarnessSdkJsonRpcServer(ctx, {
      request: async () => { throw new Error('unexpected SDK host request') },
      notify: () => {},
    }, { debugHistoryReplay: true })
    await sdk.initialize({ cwd: root, provider: 'recording', model: 'recording' })
    return await run(sdk, ctx, adapter)
  } finally {
    try {
      await sdk?.shutdown()
    } finally {
      await ctx.fiber.dispose()
    }
  }
}

async function persistedEvents(ctx: Context, id: SessionId): Promise<readonly SessionEvent[]> {
  await using session = await ctx.sessionPersistence.open(id, 'read')
  return (await session.read()).events
}

function historySources(events: readonly SessionEvent[]) {
  return events.flatMap((event) => {
    if (event.type !== 'user/message' && event.type !== 'assistant/message') return []
    const message = event.type === 'user/message' ? event.data : event.data.message
    return [{ seq: event.seq, id: message.id, type: event.type, content: message.content }]
  })
}

it('does not take ownership of stored history without a replay intent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-existing-history-'))
  const id = SessionId('replay-without-intent')
  try {
    await withRuntime(root, async (sdk, ctx, adapter) => {
      const first = await ctx.agents.create({ sessionId: id, meta: { cwd: root } })
      try {
        first.agent.session.append('turn/start', { turn: 1 })
        first.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        expect(await ctx.sessions.flush(first.agent.session)).toBe(true)
      } finally {
        await first.dispose()
      }
      const before = await persistedEvents(ctx, id)
      await expect(sdk.handleRequest('debug/session/replay-history', {
        sessionId: String(id), replayId: 'unknown-replay', historyMessages: [{ role: 'user', content: 'Recorded text.' }],
      })).rejects.toThrow(/without an owned replay intent/)
      expect(await persistedEvents(ctx, id)).toEqual(before)
      expect(adapter.requests).toHaveLength(0)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('resumes the same persisted history after interruption before the completion receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-incomplete-replay-'))
  const id = SessionId('replay-restart-session')
  const params = {
    sessionId: String(id), replayId: 'same-replay-after-restart',
    historyMessages: [
      { role: 'user', content: 'The date is Friday.' },
      { role: 'assistant', content: 'I noted it.' },
      { role: 'user', content: 'The place is Paris.' },
    ],
  }
  const stop = new Error('test interruption before completion receipt')
  try {
    const beforeRestart = await withRuntime(root, async (sdk, ctx, adapter) => {
      const originalAppend = Object.getOwnPropertyDescriptor(Session.prototype, 'append')?.value as Session['append']
      const failReceipt = vi.spyOn(Session.prototype, 'append').mockImplementation(function (this: Session, ...args) {
        if (this.id === id && args[0] === 'debug/history-replay') throw stop
        return originalAppend.apply(this, args)
      })
      try {
        await expect(sdk.handleRequest('debug/session/replay-history', params)).rejects.toBe(stop)
      } finally {
        failReceipt.mockRestore()
      }
      const events = await persistedEvents(ctx, id)
      expect(events.some(event => event.type === 'debug/history-replay')).toBe(false)
      expect(events.some(event => event.type === 'tool/call' || event.type === 'tool/result')).toBe(false)
      expect(adapter.requests).toEqual([])
      const sources = historySources(events)
      expect(sources.map(source => [source.type, source.content])).toEqual([
        ['user/message', [{ type: 'text', text: 'The date is Friday.' }]],
        ['assistant/message', [{ type: 'text', text: 'I noted it.' }]],
        ['user/message', [{ type: 'text', text: 'The place is Paris.' }]],
      ])
      return sources
    })

    await withRuntime(root, async (sdk, ctx, adapter) => {
      await expect(sdk.handleRequest('debug/session/replay-history', params)).resolves.toMatchObject({
        replayId: params.replayId, sessionId: params.sessionId, replayedMessages: 3,
        replayedTurns: 2, sourcePersistence: 'durable', historyMode: 'native', canPrompt: true,
      })
      const events = await persistedEvents(ctx, id)
      expect(historySources(events)).toEqual(beforeRestart)
      expect(events.filter(event => event.type === 'debug/history-replay')).toHaveLength(1)
      expect(events.some(event => event.type === 'tool/call' || event.type === 'tool/result')).toBe(false)
      expect(adapter.requests).toEqual([])
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('recovers the same time table and refuses another table on disk', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-replay-timeline-'))
  const id = SessionId('replay-timeline-restart')
  const timeline = {
    version: 1, basis: 'session', source: 'longmemeval_haystack', messageCount: 3,
    historySha256: 'bcf3efbf57717247fa149360001aee64e7552e9e4a2743244d428e624467e5c3',
    segments: [{ start: 0, end: 3, sourceSessionIndex: 0, rawMessageCount: 3, omittedMessageIndices: [], statementTime: null }],
  }
  const sign = (table: typeof timeline) => ({ ...table, sha256: createHash('sha256').update(JSON.stringify({
    basis: table.basis, historySha256: table.historySha256, messageCount: table.messageCount,
    segments: [{ end: 3, omittedMessageIndices: [], rawMessageCount: 3, sourceSessionIndex: 0, start: 0, statementTime: null }],
    source: table.source, version: table.version,
  })).digest('hex') })
  const params = {
    sessionId: String(id), replayId: 'timeline-after-restart', historyTimeline: sign(timeline),
    historyMessages: [
      { role: 'user', content: 'The date is Friday.' },
      { role: 'assistant', content: 'I noted it.' },
      { role: 'user', content: 'The place is Paris.' },
    ],
  }
  try {
    const original = await withRuntime(root, async sdk => sdk.handleRequest('debug/session/replay-history', params))
    await withRuntime(root, async (sdk, ctx, adapter) => {
      const before = await persistedEvents(ctx, id)
      expect(before.find(event => event.type === 'debug/history-replay-intent')?.data).toMatchObject({ historyTimeline: params.historyTimeline })
      await expect(sdk.handleRequest('debug/session/replay-history', {
        ...params, historyTimeline: Object.fromEntries(Object.entries(params.historyTimeline).reverse()),
      })).resolves.toEqual(original)
      await expect(sdk.handleRequest('debug/session/replay-history', {
        ...params, historyTimeline: sign({ ...timeline, source: 'different-source' }),
      })).rejects.toThrow(/different history parameters/)
      await expect(sdk.handleRequest('debug/session/replay-history', {
        ...params, historyTimeline: undefined,
      })).rejects.toThrow(/different history parameters/)
      expect(await persistedEvents(ctx, id)).toEqual(before)
      expect(adapter.requests).toEqual([])
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('continues an open historical turn without repairing it as a crashed live turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-replay-open-turn-'))
  const id = SessionId('replay-open-turn')
  const params = {
    sessionId: String(id), replayId: 'replay-open-turn',
    historyMessages: [
      { role: 'user', content: 'The date is Friday.' },
      { role: 'assistant', content: 'I noted it.' },
      { role: 'user', content: 'The place is Paris.' },
    ],
  }
  const stop = new Error('test interruption before historical assistant append')
  try {
    const prefix = await withRuntime(root, async (sdk, ctx, adapter) => {
      const originalAppend = Object.getOwnPropertyDescriptor(Session.prototype, 'append')?.value as Session['append']
      const failAssistant = vi.spyOn(Session.prototype, 'append').mockImplementation(function (this: Session, ...args) {
        if (this.id === id && args[0] === 'assistant/message') throw stop
        return originalAppend.apply(this, args)
      })
      try {
        await expect(sdk.handleRequest('debug/session/replay-history', params)).rejects.toBe(stop)
      } finally {
        failAssistant.mockRestore()
      }
      const live = ctx.sessions.get(id)
      expect(live).toBeDefined()
      expect(await ctx.sessions.flush(live!)).toBe(true)
      const events = await persistedEvents(ctx, id)
      expect(events.filter(event => event.type === 'debug/history-replay-intent')).toHaveLength(1)
      expect(events.some(event => event.type === 'turn/end')).toBe(false)
      expect(historySources(events)).toHaveLength(1)
      expect(adapter.requests).toEqual([])
      return historySources(events)
    })

    await withRuntime(root, async (sdk, ctx, adapter) => {
      await expect(sdk.handleRequest('session/prompt', {
        sessionId: String(id), contentBlocks: [{ type: 'text', text: 'Current query' }],
      })).rejects.toThrow(/no durable receipt/)
      await expect(sdk.handleRequest('debug/session/replay-history', {
        ...params, historyMessages: [{ role: 'user', content: 'Changed history.' }],
      })).rejects.toThrow(/different history parameters/)
      expect(historySources(await persistedEvents(ctx, id))).toEqual(prefix)
      await expect(sdk.handleRequest('debug/session/replay-history', params)).resolves.toMatchObject({
        replayedMessages: 3, replayedTurns: 2, sourcePersistence: 'durable', historyMode: 'native', canPrompt: true,
      })
      const events = await persistedEvents(ctx, id)
      expect(historySources(events).slice(0, 1)).toEqual(prefix)
      expect(historySources(events)).toHaveLength(3)
      expect(events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind)).toEqual(['completed', 'completed'])
      expect(events.filter(event => event.type === 'debug/history-replay-progress')).toHaveLength(2)
      expect(events.filter(event => event.type === 'debug/history-replay')).toHaveLength(1)
      expect(events.some(event => event.type === 'tool/call' || event.type === 'tool/result')).toBe(false)
      expect(adapter.requests).toEqual([])
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
