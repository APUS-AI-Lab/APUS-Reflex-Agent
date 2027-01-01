import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import Jev from '../../../experimental/apus-dsh-jev-plugin/src/index.ts'
import ContinuumMemory, {
  ContinuumConfig, ContinuumConfigFields, type ContinuumConfig as Config, type ContinuumMemoryService,
} from '../src/service.ts'
import {
  foldMemoryRecordEvents, type MemoryWriteCandidatesEventData, type MemoryWriteDecisionEventData,
  type MemoryWriteResultEventData,
} from '../src/persistence.ts'
import { MemoryId, MemoryRecordStore } from '../src/records.ts'
import type { ContinuumMemoryAdmitter } from '../src/context.ts'

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  vi.restoreAllMocks()
})

const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

interface HarnessOptions {
  readonly admitter?: ContinuumMemoryAdmitter
  readonly fullTextSources?: ('assistant' | 'tool')[]
  readonly executionAdmission?: Config['executionAdmission']
  readonly historyReplayConcurrency?: Config['historyReplayConcurrency']
  readonly admission?: Config['admission']
  /** Durability root; supplied only by restart cases. */
  readonly root?: string
  /** Overrides the default eight `ack` responses; `'hang'` keeps a step open until cancelled. */
  readonly responses?: (ReturnType<typeof textResponse> | 'hang')[]
}

async function harness(options: HarnessOptions = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  if (options.root !== undefined) await ctx.plugin(JsonlSessionPersistence, { root: options.root, compression: 'none' })
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: false })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter(options.responses ?? Array.from({ length: 8 }, () => textResponse('ack')))
  ctx.llm.registerAdapter(['recording'], adapter)
  await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'jev-test' })
  const admitterFiber = options.admitter === undefined
    ? undefined
    : await ctx.plugin({ name: 'test-admitter', apply: (ctx: Context) => { ctx.provide('continuumMemoryAdmitter', options.admitter) } })
  await ctx.plugin(ContinuumMemory, {
    enabled: true, mode: 'active', admission: options.admission ?? 'explicit', candidatePool: 'all', scopes: ['workspace'],
    maxCandidates: 8, maxExcerptBytes: 2048, maxTotalBytes: 8192, executionAdmission: options.executionAdmission ?? 'off',
    ...(options.fullTextSources ? { sharing: 'session' as const, fullTextSources: options.fullTextSources } : {}),
    ...(options.historyReplayConcurrency === undefined ? {} : { historyReplayConcurrency: options.historyReplayConcurrency }),
  })
  return { ctx, adapter, admitterFiber }
}

/** Execution judgements one Session recorded; absent events read as an empty list. */
const decisions = (session: { snapshotEvents(): readonly { type: string; data?: unknown }[] }) =>
  session.snapshotEvents().flatMap(event =>
    event.type === 'continuum/memory-write-decision' ? [event.data as MemoryWriteDecisionEventData] : [])

const keepAllExecution = (judge: NonNullable<ContinuumMemoryAdmitter['judgeExecution']>): ContinuumMemoryAdmitter => ({
  admit: async () => ({ admitted: [] }),
  judgeExecution: judge,
})

/** Execution candidate entries one Session recorded. */
const candidateEntries = (session: { snapshotEvents(): readonly { type: string; data?: unknown }[] }) =>
  session.snapshotEvents().flatMap(event =>
    event.type === 'continuum/memory-write-candidates' ? [event.data as MemoryWriteCandidatesEventData] : [])

/** Append one extra closed step carrying `texts` to an already idle Agent's Session. */
function appendStep(agent: { session: Session }, turn: number, texts: readonly string[]): void {
  const session = agent.session
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  for (const text of texts) {
    session.append('assistant/message', {
      turn, step: 1, stream: [],
      message: createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'recording', model: 'recording' } }),
    }, { surfaceOp: 'append' })
  }
  session.append('step/end', { turn, step: 1 })
}

/** Create one recorded turn whose assistant response may be absent. */
async function seededAgent(ctx: Context, id: string, userText: string, assistantText?: string) {
  const draft = Session.create(SessionId(`${id}-draft`))
  draft.append('turn/start', { turn: 1 })
  draft.append('step/start', { turn: 1, step: 1 })
  draft.append('system/message', {
    turn: 1, step: 1, message: createSystemMessage(''),
  }, { surfaceOp: 'append' })
  draft.append('user/message', user(userText), { surfaceOp: 'append' })
  if (assistantText !== undefined) {
    draft.append('assistant/message', {
      turn: 1, step: 1, stream: [],
      message: createAssistantMessage({
        content: [{ type: 'text', text: assistantText }],
        source: { provider: 'imported-history', model: 'unknown' },
      }),
    }, { surfaceOp: 'append' })
  }
  draft.append('step/end', { turn: 1, step: 1 })
  draft.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const handle = await ctx.agents.create({ sessionId: SessionId(id), seed: draft.snapshotEvents() })
  return handle.agent
}

/** Create several recorded turns without invoking the model. */
async function seededConversation(ctx: Context, id: string, count: number) {
  const draft = Session.create(SessionId(`${id}-draft`))
  for (let turn = 1; turn <= count; turn++) {
    draft.append('turn/start', { turn })
    draft.append('step/start', { turn, step: 1 })
    if (turn === 1) {
      draft.append('system/message', {
        turn, step: 1, message: createSystemMessage(''),
      }, { surfaceOp: 'append' })
    }
    draft.append('user/message', user(`Question ${turn}`), { surfaceOp: 'append' })
    draft.append('assistant/message', {
      turn, step: 1, stream: [],
      message: createAssistantMessage({
        content: [{ type: 'text', text: `Recorded answer ${turn}` }],
        source: { provider: 'imported-history', model: 'unknown' },
      }),
    }, { surfaceOp: 'append' })
    draft.append('step/end', { turn, step: 1 })
    draft.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return ctx.agents.create({ sessionId: SessionId(id), seed: draft.snapshotEvents() })
}

describe('Continuum execution admission', () => {
  it('admits a replayed user message through the normal write chain without a model call', async () => {
    const h = await harness({ admission: 'user-message' })
    const agent = await seededAgent(h.ctx, 'replayed-user', 'My brother is 28.')

    await h.ctx.continuumMemory.admitReplayedHistory(agent)

    const events = agent.session.snapshotEvents()
    const userEvent = events.find(event => event.type === 'user/message')
    const recordEvent = events.find(event => event.type === 'continuum/memory-record')
    expect(userEvent?.type).toBe('user/message')
    expect(recordEvent?.type).toBe('continuum/memory-record')
    if (userEvent?.type !== 'user/message' || recordEvent?.type !== 'continuum/memory-record') {
      throw new Error('the replay source and memory record must both exist')
    }
    expect(recordEvent.data.record.content).toBe('My brother is 28.')
    expect(recordEvent.data.record.sourceRefs).toEqual([{ sessionId: agent.session.id, eventSeq: userEvent.seq }])
    expect(candidateEntries(agent.session).map(event => event.origin)).toContain('user-message')
    expect(events.some(event => event.type === 'continuum/memory-write-result'
      && event.data.origin === 'user-message')).toBe(true)
    expect(agent.session.deriveMessages().some(message => message.content.some(
      block => block.type === 'text' && block.text === 'My brother is 28.',
    ))).toBe(true)
    expect(h.adapter.requests).toEqual([])
  })

  it('offers a replayed assistant response to the normal execution admitter', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
      async (_agent, input) => input.candidates.map(candidate => ({ id: candidate.id, tags: ['history'] })),
    )
    const h = await harness({
      admission: 'explicit', executionAdmission: 'verified', admitter: keepAllExecution(judge),
    })
    const agent = await seededAgent(h.ctx, 'replayed-assistant', 'Question.', 'Recorded answer.')

    await h.ctx.continuumMemory.admitReplayedHistory(agent)

    expect(judge).toHaveBeenCalledOnce()
    const candidates = judge.mock.calls[0]?.[1].candidates ?? []
    expect(candidates.map(candidate => candidate.content)).toContain('Recorded answer.')
    expect(candidates.map(candidate => candidate.content)).not.toContain('Question.')
    const records = agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-record')
    expect(records.map(event => event.data.record.content)).toContain('Recorded answer.')
    expect(candidateEntries(agent.session).map(event => event.origin)).toContain('execution')
    expect(h.adapter.requests).toEqual([])
  })

  it('indexes only an explicitly authorized original before Jev and preserves it without any semantic labels', async () => {
    const original = `${'abc '.repeat(4500)}\n27. Ultramarine\n${'xyz '.repeat(500)}end`
    const seen: number[] = []
    const h = await harness({
      executionAdmission: 'verified', fullTextSources: ['assistant'],
      admitter: keepAllExecution(async (agent) => {
        const controller = h.ctx.continuumMemory.controller(agent)
        const ticket = controller.beginRead({ scopes: ['workspace'] })!
        seen.push(controller.authorizedCorpus(ticket)!.filter(row => row.content === original).length)
        return []
      }),
    })
    const agent = await seededAgent(h.ctx, 'indexed-original', 'What is on the list?', original)
    await h.ctx.continuumMemory.admitReplayedHistory(agent)
    await h.ctx.continuumMemory.admitReplayedHistory(agent)
    expect(seen).toEqual([1])
    const controller = h.ctx.continuumMemory.controller(agent)
    const ticket = controller.beginRead({ scopes: ['workspace'] })!
    const result = controller.readWithReport(ticket, {
      maxCandidates: 1, maxTotalBytes: 1024, maxExcerptBytes: 90, candidatePool: 'lexical',
    }, 'Ultramarine')
    expect(result?.workingSet.text).toContain('27. Ultramarine')
    expect(controller.authorizedCorpus(ticket)).toHaveLength(1)
  })

  it('bounds an admitted execution record while retaining its conclusion and final verification', async () => {
    const longFact = `Verified root cause: ${'x'.repeat(3000)}\nVerified result: 11 passed.`
    const h = await harness({
      admission: 'explicit', executionAdmission: 'verified',
      admitter: keepAllExecution(async (_agent, input) => input.candidates.map(candidate => ({ id: candidate.id, tags: ['computing'] }))),
    })
    const agent = await seededAgent(h.ctx, 'bounded-execution-record', 'Question.', longFact)

    await h.ctx.continuumMemory.admitReplayedHistory(agent)

    const record = agent.session.snapshotEvents().find(event => event.type === 'continuum/memory-record')
    expect(record?.type).toBe('continuum/memory-record')
    if (record?.type !== 'continuum/memory-record') throw new Error('execution record was not written')
    expect(record.data.record.content).toHaveLength(2048)
    expect(record.data.record.content.startsWith('Verified root cause:')).toBe(true)
    expect(record.data.record.content).toContain('…[source excerpt omitted]…')
    expect(record.data.record.content.endsWith('Verified result: 11 passed.')).toBe(true)
    expect(record.data.record.sourceRefs).toHaveLength(1)
  })

  it('reads replay sources a bounded number of times and offers each step its own text', async () => {
    const offered: string[] = []
    const h = await harness({
      executionAdmission: 'verified',
      admitter: keepAllExecution(async (_agent, input) => {
        offered.push(...input.candidates.map(candidate => candidate.content))
        return []
      }),
    })
    const { agent } = await seededConversation(h.ctx, 'replayed-source-work', 12)
    const sources = agent.session.snapshotEvents()
    let sourceReads = 0
    const observed = new Proxy(sources, {
      get(target, key, receiver): unknown {
        if (typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key)) sourceReads += 1
        return Reflect.get(target, key, receiver)
      },
    })
    vi.spyOn(agent.session, 'snapshotEvents').mockReturnValueOnce(observed)

    await h.ctx.continuumMemory.admitReplayedHistory(agent)

    expect(offered).toEqual(Array.from({ length: 12 }, (_, index) => `Recorded answer ${index + 1}`))
    const candidates = candidateEntries(agent.session)
    expect(candidates.map(entry => entry.candidates[0]?.sourceRefs[0]?.eventSeq))
      .toEqual(sources.flatMap(event => event.type === 'assistant/message' ? [event.seq] : []))
    expect(candidates.every(entry => entry.coverage.sourceWindowComplete)).toBe(true)
    expect(sourceReads).toBeLessThanOrEqual(3 * sources.length)
  })

  it('overlaps replay judgements but settles their write chains in source order', async () => {
    const gate = Promise.withResolvers<undefined>()
    let calls = 0
    let inFlight = 0
    let maxInFlight = 0
    const publishedAtStart: number[] = []
    const committedAtStart: number[] = []
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
      async (agent, input, signal) => {
        // The candidate fact must precede the admitter's own prepared/settled
        // receipts; judging first would make the write chain read backwards.
        expect(agent.session.snapshotEvents().some(event =>
          event.type === 'continuum/memory-write-candidates'
          && event.data.writeId === input.writeId)).toBe(true)
        publishedAtStart.push(candidateEntries(agent.session).length)
        committedAtStart.push(decisions(agent.session).length)
        calls += 1
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        if (calls === 2) { gate.resolve(undefined) }
        const abort = () => { gate.reject(new Error('replay cancelled')) }
        signal?.addEventListener('abort', abort, { once: true })
        try {
          await gate.promise
          return input.candidates.map(candidate => ({ id: candidate.id, tags: ['history'] }))
        } finally {
          signal?.removeEventListener('abort', abort)
          inFlight -= 1
        }
      },
    )
    const h = await harness({
      admission: 'explicit', executionAdmission: 'verified', admitter: keepAllExecution(judge),
      historyReplayConcurrency: 2,
    })
    const { agent } = await seededConversation(h.ctx, 'replayed-parallel', 4)

    await h.ctx.continuumMemory.admitReplayedHistory(agent)

    expect(calls).toBe(4)
    expect(maxInFlight).toBe(2)
    expect(publishedAtStart).toEqual([2, 2, 4, 4])
    expect(committedAtStart).toEqual([0, 0, 2, 2])
    const results = agent.session.snapshotEvents().filter(event =>
      event.type === 'continuum/memory-write-result' && event.data.origin === 'execution')
    expect(results).toHaveLength(4)
    const replayCandidates = candidateEntries(agent.session).filter(entry => entry.origin === 'execution')
    expect(replayCandidates).toHaveLength(4)
    expect(new Set(replayCandidates.map(entry => entry.writeId)).size).toBe(4)
    const triggerSeqs = agent.session.snapshotEvents().flatMap((event) => {
      if (event.type !== 'continuum/memory-write-result' || event.data.origin !== 'execution') return []
      const data: MemoryWriteResultEventData = event.data
      return [Number(data.triggerRef!.eventSeq)]
    })
    expect(triggerSeqs).toEqual([...triggerSeqs].sort((left, right) => left - right))
    expect(h.adapter.requests).toEqual([])
  }, 2000)

  it.each([1, 3])('settles overlapping judgements before reporting cancellation on turn %i', async (turns) => {
    const controller = new AbortController()
    const reason = new Error('debug history replay was cancelled')
    const judging = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const h = await harness({
      admission: 'user-message', executionAdmission: 'verified', historyReplayConcurrency: 2,
      admitter: {
        ...keepAllExecution(async (_agent, input) => {
          if (input.candidates[0]?.content !== `Recorded answer ${turns}`) return []
          judging.resolve(undefined)
          await release.promise
          return []
        }),
        classifyStoredMessage: async () => {
          await judging.promise
          controller.abort(reason)
          return undefined
        },
      },
    })
    const { agent } = await seededConversation(h.ctx, 'cancel-overlap', turns)
    const replay = h.ctx.continuumMemory.admitReplayedHistory(agent, undefined, undefined, controller.signal)
    const outcome = replay.then(() => 'completed', (error: unknown) => error)
    await judging.promise
    await new Promise<undefined>(resolve => setImmediate(() => resolve(undefined)))
    const beforeRelease = await Promise.race([outcome, 'waiting'])
    release.resolve(undefined)
    expect(await outcome).toBe(reason)
    expect(beforeRelease).toBe('waiting')
    expect(decisions(agent.session)).toEqual([])
  })

  it('aborts the active replay window on agent disposal without starting another', async () => {
    const started = Promise.withResolvers<undefined>()
    const sources: string[] = []
    const attemptsAborted: string[] = []
    const h = await harness({
      executionAdmission: 'verified', historyReplayConcurrency: 2,
      admitter: keepAllExecution(async (_agent, input, signal) => {
        const text = input.candidates[0]!.content
        sources.push(text)
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            attemptsAborted.push(text)
            reject(signal.reason instanceof Error ? signal.reason : new Error('Replay aborted', { cause: signal.reason }))
          }, { once: true })
          if (sources.length === 2) started.resolve(undefined)
        })
      }),
    })
    const handle = await seededConversation(h.ctx, 'replayed-disposed', 5)
    vi.stubEnv('DSH_HISTORY_DIAGNOSTICS', '1')
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      const replay = h.ctx.continuumMemory.admitReplayedHistory(handle.agent)
      await started.promise
      await handle.dispose()
      await replay

      expect(sources).toEqual(['Recorded answer 1', 'Recorded answer 2'])
      expect(attemptsAborted).toEqual(sources)
      expect(candidateEntries(handle.agent.session)).toHaveLength(2)
      expect(decisions(handle.agent.session)).toEqual([])
      expect(h.adapter.requests).toEqual([])
      const prefix = 'DSH_HISTORY_DIAG_WINDOW '
      const diagnostics = stderr.mock.calls.map(([line]) => String(line))
        .filter(line => line.startsWith(prefix)).map((line): unknown => JSON.parse(line.slice(prefix.length)))
      const numeric: unknown = expect.any(Number)
      expect(diagnostics).toEqual([{
        window: 1, steps: 2, judgementsStarted: 2, judgementsRejected: 0, judgementsCancelled: 2,
        preDispatchMs: numeric, admitterMs: numeric, commitMs: numeric,
      }])
    } finally {
      stderr.mockRestore()
      vi.unstubAllEnvs()
    }
  }, 2000)

  it('writes no judgement and no record while executionAdmission is off', async () => {
    const h = await harness()
    const agent = await h.ctx.agentLoop.create(SessionId('execution-off'), { provider: 'recording', model: 'recording' })
    agent.followup(user('The API header is X-Orbit-Key.'))
    await agent.whenIdle()
    expect(decisions(agent.session)).toEqual([])
    expect(agent.session.snapshotEvents().some(event => event.type === 'continuum/memory-record')).toBe(false)
  })

  it('writes one judgement per step and records only what the admitter kept', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
      async (_agent, input) => input.candidates.map(candidate => ({ id: candidate.id, tags: ['work'] })),
    )
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-verified'), { provider: 'recording', model: 'recording' })
    agent.followup(user('The API header is X-Orbit-Key.'))
    await agent.whenIdle()
    const steps = agent.session.snapshotEvents().filter(event => event.type === 'step/end').length
    expect(steps).toBeGreaterThan(0)
    expect(decisions(agent.session)).toHaveLength(steps)
    expect(judge).toHaveBeenCalled()
    const candidates = judge.mock.calls[0]?.[1].candidates ?? []
    expect(candidates.length).toBeGreaterThan(0)
    expect(candidates.every(candidate => candidate.content.includes('ack'))).toBe(true)
    expect(candidates.every(candidate => !candidate.content.includes('X-Orbit-Key'))).toBe(true)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-record')).toHaveLength(1)
  })

  it('records no-new-facts without a record when the admitter keeps nothing', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(async () => [])
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-empty'), { provider: 'recording', model: 'recording' })
    agent.followup(user('One turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-record')).toEqual([])
    expect(decisions(agent.session).map(decision => decision.reason)).toContain('no-new-facts')
  })

  it('records a cancelled decision without calling the admitter when the turn was aborted', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(async () => [])
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-aborted'), { provider: 'recording', model: 'recording' })
    agent.followup(user('Slow request.'))
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
    expect(judge).not.toHaveBeenCalled()
    expect(agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-record')).toEqual([])
  })

  it('does not create a new fact from an identified history readback', async () => {
    const offered: string[] = []
    const { ctx } = await harness({
      executionAdmission: 'verified',
      admitter: keepAllExecution(async (_agent, { candidates }) => {
        offered.push(...candidates.map(candidate => candidate.content))
        return candidates.map(({ id }) => ({ id, tags: ['history'] }))
      }),
    })
    const agent = await ctx.agentLoop.create(SessionId('history-readback'), { provider: 'recording', model: 'recording' })
    const session = agent.session
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    const cases = [
      { name: 'history_read', hasCallReference: true }, { name: 'history_search', hasCallReference: true },
      { name: 'verify_budget', hasCallReference: true }, { name: 'history_read', hasCallReference: false },
      { name: 'memory_search', hasCallReference: true }, { name: 'memory_search', hasCallReference: false },
      { name: 'search_shared_history', hasCallReference: true }, { name: 'search_shared_history', hasCallReference: false },
    ]
    for (const [index, { name, hasCallReference }] of cases.entries()) {
      const callId = ToolCallId(`budget-${index}`)
      const call = session.append('tool/call', { turn: 1, step: 1, name, callId, arguments: '{}' })
      session.append('tool/result', {
        turn: 1, step: 1, message: createToolResultMessage({ callId, content: [{ type: 'text', text: `Output of ${name}` }], isError: false }),
      }, { surfaceOp: 'append', ...(hasCallReference ? { sourceEventSeqs: [call.seq] } : {}) })
    }
    session.append('step/end', { turn: 1, step: 1 })
    await ctx.continuumMemory.whenSettled(agent)
    expect(offered).toEqual(['Output of verify_budget'])
    const events = session.snapshotEvents()
    expect(events.filter(event => event.type === 'tool/result')).toHaveLength(8)
    const result = events.find(event => event.type === 'continuum/memory-write-result')
    expect(result?.data.candidateResults.map(({ status, reason }) => [status, reason])).toEqual([
      ['rejected', 'history-readback'], ['rejected', 'history-readback'], ['record_accepted', undefined], ['rejected', 'history-readback'],
      ['rejected', 'history-readback'], ['rejected', 'history-readback'],
      ['rejected', 'history-readback'], ['rejected', 'history-readback'],
    ])
    expect(events.filter(event => event.type === 'continuum/memory-record')).toHaveLength(1)
  })

  it('lets the next pre-step wait for the execution judgement queued by the last step', async () => {
    const gate = Promise.withResolvers<readonly { id: string; tags: readonly string[] }[]>()
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(() => gate.promise)
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-waits'), { provider: 'recording', model: 'recording' })
    agent.followup(user('First turn.'))
    await new Promise(resolve => setTimeout(resolve, 0))
    const settled = h.ctx.continuumMemory.whenSettled(agent)
    let resolved = false
    void settled.then(() => { resolved = true })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(resolved).toBe(false)
    gate.resolve([{ id: 'anything', tags: [] }])
    await settled
    expect(resolved).toBe(true)
  })

  it('resolves whenSettled immediately when no admission is queued', async () => {
    const h = await harness()
    const agent = await h.ctx.agentLoop.create(SessionId('execution-idle'), { provider: 'recording', model: 'recording' })
    await expect(h.ctx.continuumMemory.whenSettled(agent)).resolves.toBeUndefined()
  })

  it('drops a proposal judged before a disable and re-enable cycle', async () => {
    const gate = Promise.withResolvers<readonly { id: string; tags: readonly string[] }[]>()
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(() => gate.promise)
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-stale'), { provider: 'recording', model: 'recording' })
    agent.followup(user('First turn.'))
    await new Promise(resolve => setTimeout(resolve, 0))
    const controller = h.ctx.continuumMemory.controller(agent)
    controller.setSwitch({ enabled: false, mode: 'off', reflexMounted: true })
    controller.setSwitch({ enabled: true, mode: 'active', reflexMounted: true })
    gate.resolve([{ id: 'anything', tags: [] }])
    await h.ctx.continuumMemory.whenSettled(agent)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-record')).toEqual([])
  })

  it('creates each execution record once when the same facts are judged twice', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
      async (_agent, input) => input.candidates.map(candidate => ({ id: candidate.id, tags: [] })),
    )
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-once'), { provider: 'recording', model: 'recording' })
    agent.followup(user('One turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    const records = agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-record')
    expect(records.length).toBe(new Set(records.map(record => (record as { data: { record: { id: string } } }).data.record.id)).size)
  })

  it('records a failed decision without a record when the admitter throws', async () => {
    const h = await harness({
      admitter: keepAllExecution(() => Promise.reject(new Error('judge down'))),
      executionAdmission: 'verified',
    })
    h.ctx.logger.warn = vi.fn()
    const agent = await h.ctx.agentLoop.create(SessionId('execution-failed'), { provider: 'recording', model: 'recording' })
    agent.followup(user('First turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-record')).toEqual([])
    expect(decisions(agent.session).map(decision => (decision as { outcome: string }).outcome)).toContain('failed')
  })

  it('drains its execution judgement before the turn closes', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
      async (_agent, input) => input.candidates.map(candidate => ({ id: candidate.id, tags: [] })),
    )
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-stop'), { provider: 'recording', model: 'recording' })
    agent.followup(user('First turn.'))
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    const recordSeq = events.find(event => event.type === 'continuum/memory-record')?.seq
    const turnEndSeq = events.find(event => event.type === 'turn/end')?.seq
    // The turn-stopping listener awaited the queued judgement, so the record precedes `turn/end`.
    expect(recordSeq).toBeDefined()
    expect(turnEndSeq).toBeDefined()
    expect(Number(recordSeq)).toBeLessThan(Number(turnEndSeq))
  })

  it('restores execution records from the record event after a restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-continuum-execution-restart-'))
    roots.push(root)
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
      async (_agent, input) => input.candidates.map(candidate => ({ id: candidate.id, tags: ['work'] })),
    )
    const writer = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified', root })
    const agent = await writer.ctx.agentLoop.create(SessionId('execution-restart'), { provider: 'recording', model: 'recording' })
    agent.followup(user('First turn.'))
    await agent.whenIdle()
    await writer.ctx.continuumMemory.whenSettled(agent)
    await writer.ctx.sessions.flush(agent.session)
    await writer.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(writer.ctx), 1)

    const reader = new Context()
    contexts.push(reader)
    await reader.plugin(SessionStore)
    await reader.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const handle = await reader.sessionPersistence.open(SessionId('execution-restart'), 'read')
    try {
      const { events } = await handle.read()
      const store = foldMemoryRecordEvents(events, new MemoryRecordStore())
      expect(store.snapshot().length).toBeGreaterThan(0)
      expect(store.snapshot().every(record => record.content.includes('ack'))).toBe(true)
    } finally {
      await handle.close()
    }
  })

  it('defaults executionAdmission to off and accepts an explicit verified value', () => {
    expect(ContinuumConfig({}).executionAdmission).toBe('off')
    expect(ContinuumConfig({ executionAdmission: 'verified' })).toMatchObject({ executionAdmission: 'verified' })
    expect(ContinuumConfigFields).toHaveProperty('executionAdmission')
  })

  it('points each execution record at the message that carries its text', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
      async (_agent, input) => input.candidates.map(candidate => ({ id: candidate.id, tags: [] })),
    )
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-source'), { provider: 'recording', model: 'recording' })
    agent.followup(user('One turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    const events = agent.session.snapshotEvents()
    const record = events.find(event => event.type === 'continuum/memory-record')
    const ref = record?.type === 'continuum/memory-record' ? record.data.record.sourceRefs[0] : undefined
    expect(ref).toBeDefined()
    const source = events.find(event => event.seq === ref?.eventSeq)
    // The reference resolves to the assistant message, not the step boundary.
    expect(source?.type).toBe('assistant/message')
  })

  it('records the cancelled step instead of losing its candidate event', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(async () => [])
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified', responses: ['hang'] })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-cancel-settled'), { provider: 'recording', model: 'recording' })
    agent.followup(user('Slow request.'))
    // Cancel only after the step opened, so its `step/end` reaches the execution admission.
    while (!agent.session.snapshotEvents().some(event => event.type === 'step/start')) {
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    agent.cancel({ kind: 'user' })
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    const entries = candidateEntries(agent.session).filter(entry => entry.origin === 'execution')
    expect(entries.length).toBeGreaterThan(0)
    expect(entries.at(-1)).toMatchObject({
      status: 'skipped', reason: 'cancelled',
      // The judgement was skipped before any source was read, so coverage must not claim a complete window.
      coverage: { sourceWindowComplete: false, candidateListComplete: false, missingEvidence: ['cancelled: source window not inspected'] },
    })
    expect(entries.at(-1)?.unexaminedSourceRefs).toBeUndefined()
    expect(judge).not.toHaveBeenCalled()
  })

  it('records a skipped step without an admitter instead of losing its candidate event', async () => {
    const h = await harness({ executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-no-admitter-settled'), { provider: 'recording', model: 'recording' })
    agent.followup(user('One turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    const entries = candidateEntries(agent.session).filter(entry => entry.origin === 'execution')
    expect(entries.length).toBeGreaterThan(0)
    expect(entries.at(-1)).toMatchObject({
      status: 'skipped', reason: 'no-admitter',
      coverage: { sourceWindowComplete: false, candidateListComplete: false, missingEvidence: ['no-admitter: source window not inspected'] },
    })
  })

  it('reports a 33-source step as one unexamined source in the real candidate event', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(async () => [])
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-over-limit'), { provider: 'recording', model: 'recording' })
    agent.followup(user('First turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    appendStep(agent, 2, Array.from({ length: 33 }, (_, index) => `step fact ${String(index)}`))
    await h.ctx.continuumMemory.whenSettled(agent)
    const entry = candidateEntries(agent.session).filter(item => item.origin === 'execution').at(-1)
    expect(entry?.candidates).toHaveLength(32)
    expect(entry?.unexaminedSourceRefs).toHaveLength(1)
    expect(entry?.coverage).toEqual({
      sourceWindowComplete: false,
      candidateListComplete: false,
      missingEvidence: ['execution candidate limit stopped the scan before the window ended'],
    })
  })

  it('indexes the authorized 33rd original without enlarging the judgement window', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(async () => [])
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified', fullTextSources: ['assistant'] })
    const agent = await h.ctx.agentLoop.create(SessionId('authorized-overflow'), { provider: 'recording', model: 'recording' })
    agent.followup(user('First turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    const texts = Array.from({ length: 33 }, (_, index) => `step fact ${index}`)
    appendStep(agent, 2, texts)
    await h.ctx.continuumMemory.whenSettled(agent)
    const ctrl = h.ctx.continuumMemory.controller(agent)
    const read = ctrl.beginRead({ scopes: ['workspace'] })!
    expect(ctrl.authorizedCorpus(read)?.map(row => row.content).filter(text => texts.includes(text))).toEqual(texts)
    expect(judge.mock.calls.at(-1)?.[1].candidates.map(row => row.content)).toEqual(texts.slice(0, 32))
    expect(candidateEntries(agent.session).at(-1)?.unexaminedSourceRefs).toHaveLength(1)
  })

  it('reports an exact 32-source step as a complete window', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(async () => [])
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-exact-limit'), { provider: 'recording', model: 'recording' })
    agent.followup(user('First turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    appendStep(agent, 2, Array.from({ length: 32 }, (_, index) => `step fact ${String(index)}`))
    await h.ctx.continuumMemory.whenSettled(agent)
    const entry = candidateEntries(agent.session).filter(item => item.origin === 'execution').at(-1)
    expect(entry?.candidates).toHaveLength(32)
    expect(entry?.unexaminedSourceRefs).toBeUndefined()
    expect(entry?.coverage).toEqual({ sourceWindowComplete: true, candidateListComplete: true, missingEvidence: [] })
  })

  it('indexes each admitted execution record with the tags the admitter returned', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
      async (_agent, input) => input.candidates.map(candidate => ({ id: candidate.id, tags: ['work'] })),
    )
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-l1-tags'), { provider: 'recording', model: 'recording' })
    agent.followup(user('One turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    const events = agent.session.snapshotEvents()
    const record = events.find(event => event.type === 'continuum/memory-record')
    const index = events.find(event => event.type === 'continuum/memory-index')
    expect(record?.type).toBe('continuum/memory-record')
    expect(index?.type).toBe('continuum/memory-index')
    if (record?.type !== 'continuum/memory-record' || index?.type !== 'continuum/memory-index') return
    expect(record.data.record.sourceRefs[0]).toEqual(index.data.entry.source)
    expect(index.data.entry).toMatchObject({
      id: record.data.record.id, scope: record.data.record.scope, tags: ['work'],
    })
    expect(index.data.origin).toBe('execution')
    const result = events.find(event => event.type === 'continuum/memory-write-result')!
    expect(result.type === 'continuum/memory-write-result' ? result.data.indexEventRefs : []).toContainEqual(
      expect.objectContaining({ sessionId: agent.session.id, seq: index.seq, kind: 'l1' }),
    )
    expect(result.type === 'continuum/memory-write-result' ? result.data.attemptResults : []).toEqual([
      expect.objectContaining({ appendStatus: 'accepted', l1Status: 'added' }),
    ])
    // Re-read the recorded log, not the live projection: the L1 tags must survive replay.
    const tags = new Map<MemoryId, readonly string[]>()
    foldMemoryRecordEvents(events, new MemoryRecordStore(), tags)
    expect(tags.get(record.data.record.id)).toEqual(['work'])
  })

  it('keeps the single record and reports a failed L1 entry when its append throws', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
      async (_agent, input) => input.candidates.map(candidate => ({ id: candidate.id, tags: ['work'] })),
    )
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    h.ctx.logger.warn = vi.fn()
    const agent = await h.ctx.agentLoop.create(SessionId('execution-l1-failed'), { provider: 'recording', model: 'recording' })
    const original = agent.session.append.bind(agent.session)
    vi.spyOn(agent.session, 'append').mockImplementation(((type: string, ...rest: unknown[]) => {
      if (type === 'continuum/memory-index') throw new Error('index unavailable')
      return (original as unknown as (type: string, ...args: unknown[]) => unknown)(type, ...rest)
    }) as never)
    agent.followup(user('One turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    const events = agent.session.snapshotEvents()
    expect(events.filter(event => event.type === 'continuum/memory-record')).toHaveLength(1)
    expect(events.some(event => event.type === 'continuum/memory-index')).toBe(false)
    const decision = events.find(event => event.type === 'continuum/memory-write-decision')
    expect(decision?.type === 'continuum/memory-write-decision' ? decision.data : undefined)
      .toMatchObject({ outcome: 'admitted', reason: 'admitted', writtenRecords: 1 })
    const result = events.find(event => event.type === 'continuum/memory-write-result')!
    expect(result.type === 'continuum/memory-write-result' ? result.data.candidateResults : []).toEqual([
      expect.objectContaining({ status: 'record_accepted', reason: 'l1-index-rejected' }),
    ])
    expect(result.type === 'continuum/memory-write-result' ? result.data.attemptResults : []).toEqual([
      expect.objectContaining({ appendStatus: 'accepted', l1Status: 'failed' }),
    ])
    expect(result.type === 'continuum/memory-write-result' ? result.data.partialFailures : []).toHaveLength(1)
  })

  it('classifies a zero-write record append failure as failed instead of skipped', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
      async (_agent, input) => input.candidates.map(candidate => ({ id: candidate.id, tags: [] })),
    )
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    h.ctx.logger.warn = vi.fn()
    const agent = await h.ctx.agentLoop.create(SessionId('execution-append-failed'), { provider: 'recording', model: 'recording' })
    const original = agent.session.append.bind(agent.session)
    vi.spyOn(agent.session, 'append').mockImplementation(((type: string, ...rest: unknown[]) => {
      if (type === 'continuum/memory-record') throw new Error('record append unavailable')
      return (original as unknown as (type: string, ...args: unknown[]) => unknown)(type, ...rest)
    }) as never)
    agent.followup(user('One turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    expect(agent.session.snapshotEvents().some(event => event.type === 'continuum/memory-record')).toBe(false)
    const ctrl = h.ctx.continuumMemory.controller(agent)
    const ticket = ctrl.beginRead({ scopes: ['workspace'] })!
    expect(ctrl.authorizedCorpus(ticket)).toEqual([])
    const decision = decisions(agent.session).at(-1)
    expect(decision).toMatchObject({ outcome: 'failed', reason: 'error' })
    expect(decision).not.toHaveProperty('writtenRecords')
  })

  it('classifies a zero-write store rejection as failed instead of skipped', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
      async (_agent, input) => input.candidates.map(candidate => ({ id: candidate.id, tags: [] })),
    )
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    h.ctx.logger.warn = vi.fn()
    const agent = await h.ctx.agentLoop.create(SessionId('execution-store-failed'), { provider: 'recording', model: 'recording' })
    vi.spyOn(MemoryRecordStore.prototype, 'create').mockImplementation(() => { throw new Error('store unavailable') })
    agent.followup(user('One turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    expect(agent.session.snapshotEvents().some(event => event.type === 'continuum/memory-record')).toBe(false)
    expect(decisions(agent.session).at(-1)).toMatchObject({ outcome: 'failed', reason: 'error' })
    const result = agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-write-result').at(-1)
    expect(result?.type === 'continuum/memory-write-result' ? result.data.candidateResults : []).toEqual([
      expect.objectContaining({ status: 'failed', reason: 'store-rejected' }),
    ])
    expect(result?.type === 'continuum/memory-write-result' ? result.data.partialFailures : []).toHaveLength(1)
  })

  it('keeps a zero-candidate step distinct from a judgement that rejected every candidate', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(async () => [])
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-zero-candidates'), { provider: 'recording', model: 'recording' })
    agent.followup(user('One turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    appendStep(agent, 2, [])
    await h.ctx.continuumMemory.whenSettled(agent)
    const entry = candidateEntries(agent.session).filter(item => item.origin === 'execution').at(-1)
    expect(entry).toMatchObject({ status: 'skipped', reason: 'no-candidates', candidates: [] })
    expect(decisions(agent.session).at(-1)).toMatchObject({ outcome: 'skipped', reason: 'no-new-facts', candidateRecords: 0 })
  })

  it('keeps the top-level no-new-facts reason while every refused candidate carries judge-rejected', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(async () => [])
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-all-rejected'), { provider: 'recording', model: 'recording' })
    agent.followup(user('One turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    const result = agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-write-result').at(-1)
    const candidateResults = result?.type === 'continuum/memory-write-result' ? result.data.candidateResults : []
    expect(candidateResults.length).toBeGreaterThan(0)
    for (const candidate of candidateResults) {
      expect(candidate).toMatchObject({ candidateId: candidate.candidateId, status: 'rejected', reason: 'judge-rejected' })
    }
    expect(decisions(agent.session).at(-1)).toMatchObject({ outcome: 'skipped', reason: 'no-new-facts' })
  })

  it('keeps an already committed record and its L1 entry instead of writing them again', async () => {
    const holder: { current?: ContinuumMemoryService } = {}
    let seeded = false
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
      async (agent, input) => {
        const current = holder.current
        if (!seeded && current !== undefined && input.candidates.length > 0) {
          seeded = true
          const session = agent.session
          const stepEnd = session.snapshotEvents().findLast(event => event.type === 'step/end')!
          const candidate = input.candidates[0]!
          const id = MemoryId(`${String(session.id)}:execution:${String(stepEnd.seq)}:${candidate.id}`)
          // A previous admission of this same step already committed its record and L1 entry.
          current.create(agent, {
            id, kind: 'fact', scope: 'workspace', content: candidate.content,
            sourceRefs: [{ sessionId: session.id, eventSeq: SessionSeq(Number(candidate.id)) }],
          })
          session.append('continuum/memory-index', {
            operation: 'add', entry: { id, scope: 'workspace', tags: ['work'], source: { sessionId: session.id, eventSeq: SessionSeq(Number(candidate.id)) } },
          })
        }
        return input.candidates.map(candidate => ({ id: candidate.id, tags: ['work'] }))
      },
    )
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    holder.current = h.ctx.continuumMemory
    const agent = await h.ctx.agentLoop.create(SessionId('execution-existing'), { provider: 'recording', model: 'recording' })
    agent.followup(user('One turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    const events = agent.session.snapshotEvents()
    const recordIds = events.flatMap(event =>
      event.type === 'continuum/memory-record' ? [event.data.record.id] : [])
    expect(recordIds).toHaveLength(new Set(recordIds).size)
    expect(events.filter(event => event.type === 'continuum/memory-index').length)
      .toBe(new Set(events.flatMap(event => event.type === 'continuum/memory-index' ? [event.data.entry.id] : [])).size)
    const result = events.filter(event => event.type === 'continuum/memory-write-result').at(-1)
    expect(result?.type === 'continuum/memory-write-result' ? result.data.candidateResults : []).toContainEqual(
      expect.objectContaining({ status: 'already_exists', reason: 'existing-record' }),
    )
  })

  it('stays admitted with partialFailures when one L1 entry fails beside a written one', async () => {
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
      async (_agent, input) => input.candidates.map(candidate => ({ id: candidate.id, tags: ['work'] })),
    )
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    h.ctx.logger.warn = vi.fn()
    const agent = await h.ctx.agentLoop.create(SessionId('execution-partial'), { provider: 'recording', model: 'recording' })
    const original = agent.session.append.bind(agent.session)
    let failNextIndex = false
    vi.spyOn(agent.session, 'append').mockImplementation(((type: string, ...rest: unknown[]) => {
      if (type === 'continuum/memory-index' && failNextIndex) {
        failNextIndex = false
        throw new Error('index unavailable')
      }
      return (original as unknown as (type: string, ...args: unknown[]) => unknown)(type, ...rest)
    }) as never)
    agent.followup(user('One turn.'))
    await agent.whenIdle()
    await h.ctx.continuumMemory.whenSettled(agent)
    failNextIndex = true
    appendStep(agent, 2, ['fact one', 'fact two'])
    await h.ctx.continuumMemory.whenSettled(agent)
    const decision = decisions(agent.session).at(-1)
    expect(decision).toMatchObject({ outcome: 'admitted', reason: 'admitted', candidateRecords: 2, writtenRecords: 2 })
    const result = agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-write-result').at(-1)
    expect(result?.type === 'continuum/memory-write-result' ? result.data.partialFailures : []).toHaveLength(1)
    expect(result?.type === 'continuum/memory-write-result' ? result.data.attemptResults : []).toEqual([
      expect.objectContaining({ appendStatus: 'accepted', l1Status: 'failed' }),
      expect.objectContaining({ appendStatus: 'accepted', l1Status: 'added' }),
    ])
  })

  it('judges no record when the switching projection went stale during the judgement', async () => {
    const gate = Promise.withResolvers<readonly { id: string; tags: readonly string[] }[]>()
    const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
      async (_agent, input) => {
        await gate.promise
        return input.candidates.map(candidate => ({ id: candidate.id, tags: [] }))
      },
    )
    const h = await harness({ admitter: keepAllExecution(judge), executionAdmission: 'verified' })
    const agent = await h.ctx.agentLoop.create(SessionId('execution-stale-projection'), { provider: 'recording', model: 'recording' })
    agent.followup(user('One turn.'))
    await new Promise(resolve => setTimeout(resolve, 0))
    const controller = h.ctx.continuumMemory.controller(agent)
    controller.setSwitch({ enabled: false, mode: 'off', reflexMounted: true })
    controller.setSwitch({ enabled: true, mode: 'active', reflexMounted: true })
    gate.resolve([])
    await h.ctx.continuumMemory.whenSettled(agent)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-record')).toEqual([])
    expect(decisions(agent.session).map(decision => decision.reason)).toContain('stale')
  })
})
