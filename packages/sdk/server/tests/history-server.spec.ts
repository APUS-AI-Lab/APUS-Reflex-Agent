import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { NewMemoryRecord } from '@deepseek-ai/dsh-continuum'
import type { Agent, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { SessionEventNotification, SessionHistoryTimeline } from '@deepseek-ai/dsh-sdk-protocol'
import { HarnessSdkJsonRpcServer, type HarnessSdkJsonRpcServerOptions } from '../src/index.ts'

const history = [
  { role: 'user' as const, content: 'My brother is 28.' },
  { role: 'assistant' as const, content: 'I will remember that.' },
]
const historyTimeline: SessionHistoryTimeline = {
  version: 1,
  basis: 'session',
  source: 'longmemeval_haystack',
  messageCount: 2,
  historySha256: '19a8698cdc8376d9ba05d292c4f58d55e8b6b41f8fe70fbf948a035a7dfb6e05',
  segments: [{
    start: 0,
    end: 2,
    sourceSessionIndex: 0,
    rawMessageCount: 2,
    omittedMessageIndices: [],
    statementTime: {
      value: '2023-05-20T02:21',
      raw: '2023/05/20 (Sat) 02:21',
      precision: 'minute',
      granularity: 'session',
      zone: 'unspecified',
    },
  }],
  sha256: '2d625794d39f352d88175854de221bf3226118dce025c66463f7b1fedc729728',
}
const prompt = [{ type: 'text' as const, text: 'How old is my brother?' }]
const servers: HarnessSdkJsonRpcServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.shutdown()))
})

function setup(
  withMemory: boolean,
  debugHistoryReplay = true,
  options: Partial<HarnessSdkJsonRpcServerOptions> = {},
) {
  const agents = new Map<string, Agent>()
  const written: NewMemoryRecord[] = []
  const sequence: string[] = []
  const notifications: { method: string; params?: object }[] = []
  const memory = {
    state: () => ({ enabled: true, mode: 'active' }),
    create: (_agent: Agent, record: NewMemoryRecord) => {
      written.push(record)
      // Mirror Continuum's synchronous observe(): queued then immediately applied.
      _agent.session.append('continuum/memory-index-queued', {
        recordId: record.id, pendingRecords: 0, revision: 1,
      })
      _agent.session.append('continuum/memory-index-rebuilt', {
        scope: 'bounded', indexedRecords: 1, pendingRecords: 0, consumed: 1,
        appliedRecords: [{ recordId: record.id, revision: 1, terms: [] }],
        startedAt: 1, endedAt: 1,
      })
      return record
    },
    whenSettled: vi.fn(async (_agent: Agent) => {}),
    admitReplayedHistory: vi.fn(async (_agent: Agent) => { sequence.push('admit') }),
  }
  const ctx = new Context()
  const create = vi.fn(async (options: CreateAgentOptions) => {
    const session = Session.create(options.sessionId, options.seed)
    const append = session.append.bind(session)
    vi.spyOn(session, 'append').mockImplementation((...args) => {
      const event = append.apply(session, args)
      ctx.emit('session/event', session, event)
      return event
    })
    const agent = Object.assign({} as Agent, {
      id: options.sessionId,
      session,
      followup: (_message: unknown) => {},
      whenIdle: async () => {},
    })
    agents.set(String(options.sessionId), agent)
    return { agent, dispose: async () => {} }
  })
  ctx.provide('agents', { create, get: (id: SessionId) => agents.get(String(id)) })
  ctx.provide('sessions', {
    get: (id: SessionId) => agents.get(String(id))?.session,
    flush: async () => true,
  })
  ctx.provide('sessionPersistence', {
    open: async (id: SessionId) => {
      const agent = agents.get(String(id))
      if (agent === undefined) throw Object.assign(new Error('unknown test session'), { name: 'SessionPersistenceNotFoundError' })
      return {
        header: agent.session.header,
        read: async () => ({ events: agent.session.snapshotEvents() }),
        close: async () => {},
      }
    },
  })
  if (withMemory) ctx.provide('continuumMemory', memory)
  const server = new HarnessSdkJsonRpcServer(ctx, {
    request: async () => { throw new Error('unexpected host request') },
    notify: (method, params) => {
      notifications.push(params === undefined ? { method } : { method, params })
      if (method === 'session.event') {
        sequence.push(`event:${(params as SessionEventNotification).event.seq}`)
      }
    },
  }, { debugHistoryReplay, ...options })
  Object.assign(server, { initialized: true })
  servers.push(server)
  return { create, written, agents, server, memory, notifications, sequence }
}

async function replayAndPrompt(server: HarnessSdkJsonRpcServer, sessionId: string): Promise<void> {
  await server.replayHistory({ replayId: `replay-${sessionId}`, sessionId, historyMessages: history })
  await server.prompt({ sessionId, contentBlocks: prompt })
}

describe('SDK history admission', () => {
  it('persists session source time without changing the replayed messages', async () => {
    const { agents, server } = setup(true)
    await server.handleRequest('debug/session/replay-history', {
      replayId: 'replay-timeline', sessionId: 'history-timeline', historyMessages: history, historyTimeline,
    })

    const events = agents.get('history-timeline')!.session.snapshotEvents()
    const intent = events.find(event => event.type === 'debug/history-replay-intent')
    expect(intent?.data).toMatchObject({ historyTimeline })
    expect(events.filter(event => event.type === 'user/message' || event.type === 'assistant/message')
      .map(event => event.type === 'user/message' ? event.data.content : event.data.message.content))
      .toEqual(history.map(message => [{ type: 'text', text: message.content }]))
  })

  it('rejects an incomplete timeline before creating a session', async () => {
    const { create, server } = setup(true)
    await expect(server.handleRequest('debug/session/replay-history', {
      replayId: 'replay-bad-timeline', sessionId: 'bad-timeline', historyMessages: history,
      historyTimeline: { ...historyTimeline, segments: [{ ...historyTimeline.segments[0]!, end: 1 }] },
    })).rejects.toThrow(/history timeline/)
    expect(create).not.toHaveBeenCalled()
  })

  it('rejects an invalid time table through the direct history entry before creating a session', async () => {
    const { create, server } = setup(true)
    await expect(server.replayHistory({
      replayId: 'replay-direct-invalid', sessionId: 'direct-invalid', historyMessages: history,
      historyTimeline: { ...historyTimeline, sha256: '0'.repeat(64) },
    })).rejects.toThrow(/history timeline digest/)
    expect(create).not.toHaveBeenCalled()
  })

  it('resumes only the identical timeline under the same replay identity', async () => {
    const { agents, server } = setup(true)
    const params = {
      replayId: 'replay-timeline-resume', sessionId: 'history-timeline-resume',
      historyMessages: history, historyTimeline,
    }
    const first = await server.handleRequest('debug/session/replay-history', params)
    await expect(server.handleRequest('debug/session/replay-history', params)).resolves.toEqual(first)
    await expect(server.handleRequest('debug/session/replay-history', {
      ...params, historyTimeline: undefined,
    })).rejects.toThrow(/different history parameters/)
    const events = agents.get(params.sessionId)!.session.snapshotEvents()
    expect(events.filter(event => event.type === 'user/message')).toHaveLength(1)
    expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(1)
  })

  it('rejects debug history replay unless the deployment explicitly enables it', async () => {
    const { create, server } = setup(true, false)
    await expect(server.handleRequest('debug/session/replay-history', {
      replayId: 'replay-disabled', sessionId: 'debug-disabled', historyMessages: history,
    })).rejects.toThrow(/debug history replay is disabled/)
    expect(create).not.toHaveBeenCalled()
  })

  it('opens native history without a debug receipt or memory admission', async () => {
    const { agents, create, server } = setup(false, false)
    const sessionId = 'native-history'
    const params = { sessionId, historyMessages: history }
    await expect(server.handleRequest('session/open-native-history', params)).resolves.toEqual({ sessionId })
    const session = agents.get(sessionId)!.session
    expect(session.deriveMessages().map(message => message.role)).toEqual(['user', 'assistant'])
    expect(session.snapshotEvents().some(event => event.type === 'debug/history-replay')).toBe(false)
    await expect(server.handleRequest('session/open-native-history', params)).rejects.toThrow(/creation-only/)
    expect(create).toHaveBeenCalledTimes(1)
    await server.prompt({ sessionId, contentBlocks: prompt })

    const active = setup(true)
    await expect(active.server.handleRequest('session/open-native-history', params)).rejects.toThrow(/native history/)
    expect(active.create).not.toHaveBeenCalled()
  })

  it('rejects historyMessages on the ordinary prompt wire', async () => {
    const { create, server } = setup(false)
    await expect(server.handleRequest('session/prompt', {
      sessionId: 'ordinary-history', contentBlocks: prompt, historyMessages: history,
    })).rejects.toThrow(/debug\/session\/replay-history/)
    expect(create).not.toHaveBeenCalled()
  })

  it('rejects a foreign workspace and unsupported attachment fields before creation', async () => {
    const { create, server } = setup(false)
    await expect(server.replayHistory({
      replayId: 'foreign-workspace', sessionId: 'foreign-workspace', historyMessages: history,
      cwd: '/definitely-not-the-initialized-workspace',
    })).rejects.toThrow(/workspace/)
    await expect(server.handleRequest('debug/session/replay-history', {
      replayId: 'attachments', sessionId: 'attachments', historyMessages: history,
      attachments: [{ id: 'not-implemented' }],
    })).rejects.toThrow(/attachments|unsupported/)
    await expect(server.handleRequest('debug/session/replay-history', {
      replayId: 'missing-store', sessionId: 'missing-store', historyMessages: [{
        role: 'user', content: [{
          type: 'file', attachment: { attachmentId: `sha256:${'00'.repeat(32)}`, name: 'fact.bin', bytes: 1 },
        }],
      }],
    })).rejects.toThrow(/ctx\.attachments/)
    expect(create).not.toHaveBeenCalled()
  })

  it('applies the complete UTF-8 byte budget at its exact boundary', async () => {
    const params = {
      replayId: 'byte-boundary', sessionId: 'byte-boundary',
      historyMessages: [{ role: 'user', content: '原文🪶' }],
    }
    const bytes = Buffer.byteLength(JSON.stringify(params))
    const exact = setup(false, true, { debugHistoryMaxBytes: bytes })
    await exact.server.handleRequest('debug/session/replay-history', params)
    expect(exact.create).toHaveBeenCalledOnce()

    const over = setup(false, true, { debugHistoryMaxBytes: bytes - 1 })
    await expect(over.server.handleRequest('debug/session/replay-history', params))
      .rejects.toThrow(/byte/)
    expect(over.create).not.toHaveBeenCalled()
  })

  it('rejects a replay above the configured message count before creation', async () => {
    const { create, server } = setup(false, true, { debugHistoryMaxMessages: 1 })
    await expect(server.replayHistory({
      replayId: 'message-limit', sessionId: 'message-limit', historyMessages: history,
    })).rejects.toThrow(/message/)
    expect(create).not.toHaveBeenCalled()
  })

  it('queues concurrent replays above the configured active limit', async () => {
    const pending = Promise.withResolvers<undefined>()
    const { create, memory, server } = setup(true, true, { debugHistoryMaxConcurrent: 1 })
    memory.whenSettled.mockImplementationOnce(() => pending.promise)
    const first = server.replayHistory({
      replayId: 'concurrent-a', sessionId: 'concurrent-a', historyMessages: history,
    })
    const second = server.replayHistory({
      replayId: 'concurrent-b', sessionId: 'concurrent-b', historyMessages: history,
    })
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(create).toHaveBeenCalledOnce()
      expect(memory.whenSettled).toHaveBeenCalledOnce()
      pending.resolve(undefined)
      await Promise.all([first, second])
      expect(create).toHaveBeenCalledTimes(2)
    } finally {
      pending.resolve(undefined)
      await Promise.allSettled([first, second])
    }
  })

  it('appends native Session sources when Continuum is absent', async () => {
    const state = setup(false)
    const { create, agents, server } = state
    await replayAndPrompt(server, 'control')
    const options = create.mock.calls[0]?.[0]
    expect(options?.seed).toBeUndefined()
    const text = agents.get('control')!.session.deriveMessages().flatMap(message => message.content)
      .map(block => block.type === 'text' ? block.text : '').join('\n')
    expect(text).toContain('My brother is 28.')
    expect(text).toContain('I will remember that.')
  })

  it('keeps native history visible and delegates replay admission without direct writes', async () => {
    const { memory, written, agents, server } = setup(true)
    const replay = await server.replayHistory({ replayId: 'replay-active', sessionId: 'replayed', historyMessages: history })
    expect(replay.canPrompt).toBe(false)
    await expect(server.prompt({ sessionId: 'replayed', contentBlocks: prompt })).rejects.toThrow(/durable receipt/)

    const text = agents.get('replayed')!.session.deriveMessages().flatMap(message => message.content)
      .map(block => block.type === 'text' ? block.text : '').join('\n')
    expect(text).toContain('My brother is 28.')
    expect(text).toContain('I will remember that.')
    expect(text).not.toContain('历史已导入 Continuum')
    expect(memory.admitReplayedHistory).not.toHaveBeenCalled()
    expect(memory.whenSettled).toHaveBeenCalled()
    expect(written).toEqual([])
  })

  it('marks replayed assistant text uncovered without execution admission evidence', async () => {
    const { server } = setup(true)

    const replay = await server.replayHistory({
      replayId: 'missing-execution', sessionId: 'missing-execution',
      historyMessages: [{ role: 'assistant', content: 'Recorded answer without an admission receipt.' }],
    })

    expect(replay).toMatchObject({ replayedMessages: 1, uncoveredSources: 1, canPrompt: false })
  })

  it('counts only the source a partial execution window left unexamined', async () => {
    const { memory, server } = setup(true)
    memory.whenSettled.mockImplementationOnce(async (agent: Agent) => {
      const session = agent.session
      const events = session.snapshotEvents()
      const start = events.find(event => event.type === 'step/start')
      const end = events.find(event => event.type === 'step/end')
      const assistants = events.filter(event => event.type === 'assistant/message')
      const first = assistants[0]
      const second = assistants[1]
      if (start?.type !== 'step/start' || end?.type !== 'step/end'
        || first?.type !== 'assistant/message' || second?.type !== 'assistant/message') {
        throw new Error('the public replay log must contain one step with two assistant sources')
      }
      const firstText = first.data.message.content
        .flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
      session.append('continuum/memory-write-candidates', {
        version: 1, writeId: 'partial-execution', origin: 'execution', status: 'candidates_ready',
        triggerRef: { sessionId: session.id, eventSeq: end.seq, eventType: 'step/end' },
        window: { kind: 'execution', stepStartSeq: start.seq, stepEndSeq: end.seq },
        candidates: [{
          candidateId: 'first', sourceRefs: [{ sessionId: session.id, eventSeq: first.seq }],
          normalization: {
            textBlocksOnly: true, joinSeparator: '\n', trim: true,
            sourceChars: firstText.length, candidateChars: firstText.length, truncated: false,
          },
        }],
        exclusions: [], unexaminedSourceRefs: [{ sessionId: session.id, eventSeq: second.seq }],
        coverage: {
          sourceWindowComplete: false, candidateListComplete: false,
          missingEvidence: ['execution candidate limit stopped the scan before the window ended'],
        },
      })
    })

    const replay = await server.replayHistory({
      replayId: 'partial-execution', sessionId: 'partial-execution', historyMessages: [
        { role: 'assistant', content: 'First inspected answer.' },
        { role: 'assistant', content: 'Second unread answer.' },
      ],
    })

    expect(replay).toMatchObject({ replayedMessages: 2, uncoveredSources: 1, canPrompt: false })
  })

  it('does not cover a skipped turn between two execution windows received out of order', async () => {
    const { memory, server } = setup(true)
    let published = false
    memory.whenSettled.mockImplementation(async (agent: Agent) => {
      const session = agent.session
      const events = session.snapshotEvents()
      const starts = events.filter(event => event.type === 'step/start')
      const ends = events.filter(event => event.type === 'step/end')
      if (published || ends.length !== 3) return
      published = true
      for (const index of [2, 0]) {
        const end = ends[index]!
        session.append('continuum/memory-write-candidates', {
          version: 1, writeId: `execution-${index}`, origin: 'execution', status: 'skipped',
          triggerRef: { sessionId: session.id, eventSeq: end.seq, eventType: 'step/end' },
          window: { kind: 'execution', stepStartSeq: starts[index]!.seq, stepEndSeq: end.seq },
          candidates: [], exclusions: [],
          coverage: { sourceWindowComplete: true, candidateListComplete: true, missingEvidence: [] },
        })
      }
    })
    const replay = await server.replayHistory({
      replayId: 'gap', sessionId: 'gap', historyMessages: [...history, ...history, ...history],
    })
    // All three users lack write receipts. Only the middle assistant lacks a covering execution window.
    expect(replay).toMatchObject({ replayedTurns: 3, uncoveredSources: 4, canPrompt: false })
  })

  it('does not permit a current prompt when a historical write has candidates but no settlement', async () => {
    const { memory, server } = setup(true)
    memory.whenSettled.mockImplementationOnce(async (agent: Agent) => {
      const session = agent.session
      const start = session.snapshotEvents().find(event => event.type === 'step/start')!
      const end = session.snapshotEvents().find(event => event.type === 'step/end')!
      session.append('continuum/memory-write-candidates', {
        version: 1, writeId: 'pending-history', origin: 'execution', status: 'candidates_ready',
        triggerRef: { sessionId: session.id, eventSeq: end.seq, eventType: 'step/end' },
        window: { kind: 'execution', stepStartSeq: start.seq, stepEndSeq: end.seq },
        candidates: [], exclusions: [],
        coverage: { sourceWindowComplete: true, candidateListComplete: true, missingEvidence: [] },
      })
    })
    const replay = await server.replayHistory({
      replayId: 'pending-history', sessionId: 'pending-history',
      historyMessages: [{ role: 'assistant', content: 'This source has no durable write result.' }],
    })
    expect(replay).toMatchObject({ sourcePersistence: 'durable', uncoveredSources: 0, canPrompt: false })
    await expect(server.prompt({ sessionId: 'pending-history', contentBlocks: prompt }))
      .rejects.toThrow(/no durable receipt/)
  })

  it('publishes the native replay sources in order and marks them as historical', async () => {
    const { memory, notifications, sequence, server } = setup(true)

    await server.replayHistory({ replayId: 'source-events', sessionId: 'source-events', historyMessages: history })

    const seeds = notifications.flatMap((notification) => {
      if (notification.method !== 'session.event') return []
      const payload = notification.params as SessionEventNotification
      return payload.sourcePhase === 'history_replay' ? [payload] : []
    })
    expect(seeds).toHaveLength(7)
    expect(seeds.map(payload => payload.event.type)).toEqual([
      'turn/start', 'step/start', 'system/message', 'user/message',
      'assistant/message', 'step/end', 'turn/end',
    ])
    const positions = seeds.map(payload => sequence.indexOf(`event:${payload.event.seq}`))
    expect(positions).toEqual(positions.toSorted((a, b) => a - b))
    expect(positions.every(position => position >= 0)).toBe(true)
    expect(memory.admitReplayedHistory).not.toHaveBeenCalled()
  })

  it('only emits aggregate replay diagnostics when enabled', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      vi.stubEnv('DSH_HISTORY_DIAGNOSTICS', '')
      const { server } = setup(false)
      await replayAndPrompt(server, 'diagnostic-off')
      expect(write.mock.calls.filter(([line]) => String(line).startsWith('DSH_HISTORY_DIAG_NODE '))).toEqual([])

      vi.stubEnv('DSH_HISTORY_DIAGNOSTICS', '1')
      const enabled = setup(false)
      await replayAndPrompt(enabled.server, 'diagnostic-on')
      const lines = write.mock.calls.map(([line]) => String(line))
        .filter(line => line.startsWith('DSH_HISTORY_DIAG_NODE '))
      const records = lines.map(
        line => JSON.parse(line.slice('DSH_HISTORY_DIAG_NODE '.length)) as { phase: string; historyMessages: number; heapUsed: number })
      expect(records.map(record => record.phase)).toEqual([
        'replay_start', 'replay_sources_durable', 'replay_receipt_durable',
      ])
      expect(records.map(record => record.historyMessages)).toEqual([2, 2, 2])
      const numeric: unknown = expect.any(Number)
      const text: unknown = expect.any(String)
      for (const record of records) {
        expect(record).toEqual({
          phase: text, elapsedMs: numeric, historyMessages: 2,
          heapUsed: numeric, heapTotal: numeric, external: numeric, rss: numeric,
        })
        expect(record.heapUsed).toBeGreaterThan(0)
      }
      expect(lines.join('')).not.toMatch(/diagnostic-on|brother/)
    } finally {
      vi.unstubAllEnvs()
      write.mockRestore()
    }
  })

  it('rejects an unsupported history role at the JSON-RPC request boundary', async () => {
    const { create, server } = setup(false, true)
    await expect(server.handleRequest('debug/session/replay-history', {
      replayId: 'invalid-role',
      sessionId: 'invalid-role-history',
      historyMessages: [{ role: 'system', content: 'not a user/assistant history message' }],
    })).rejects.toThrow(/role/)
    expect(create).not.toHaveBeenCalled()
  })

  it('rejects the superseded history field at the JSON-RPC request boundary', async () => {
    const { create, server } = setup(false)
    await expect(server.handleRequest('session/prompt', {
      sessionId: 'legacy-wire-history',
      contentBlocks: prompt,
      history,
    })).rejects.toThrow(/historyMessages/)
    expect(create).not.toHaveBeenCalled()
  })
})
