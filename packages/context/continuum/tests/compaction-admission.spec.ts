import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { SummarizationInput, SummaryResult } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import LlmRuntime, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { LlmResolvedModelInfo, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Jev from '../../../experimental/apus-dsh-jev-plugin/src/index.ts'
import ContinuumMemory, { type ContinuumConfig } from '../src/service.ts'
import { foldMemoryRecordEvents } from '../src/persistence.ts'
import { MemoryId, MemoryRecordStore } from '../src/records.ts'
import type { ContinuumMemoryAdmitter } from '../src/context.ts'
import { ContinuumMemoryController } from '../src/policy.ts'

const contexts: Context[] = []
const roots: string[] = []
const SIGNAL = new AbortController().signal

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  vi.restoreAllMocks()
})

/** A fixed checkpoint; the summarizer makes no model call. */
class FixedCompactionEngine extends BasicCompactionEngine {
  override summarize(_input: SummarizationInput, _agent: Agent): Promise<SummaryResult> {
    return Promise.resolve({ summary: [{ type: 'text', text: 'checkpoint' }], provider: 'summary', model: 'summary' })
  }
}

/** Records every request and answers each with one text block. */
class RecordingAdapter extends LlmAdapter {
  readonly requests: RequestMessage[][] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 100_000 } })
  }

  override async * stream(options: { messages: readonly RequestMessage[] }): AsyncIterable<StreamChunk> {
    this.requests.push([...options.messages])
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'answer '.repeat(200) } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const padding = (label: string) => `${label} ${'filler words for the history span '.repeat(40)}`

interface HarnessOptions {
  readonly admitter?: ContinuumMemoryAdmitter
  readonly admission?: ContinuumConfig['admission']
  readonly scopes?: string[]
  readonly lateMount?: boolean
  /** Durability root; supplied only by restart cases. */
  readonly root?: string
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
  await ctx.plugin(TokenMeter)
  const adapter = new RecordingAdapter()
  ctx.llm.registerAdapter(['recording'], adapter)
  const jev = await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'jev-test' })
  const admitterFiber = options.admitter === undefined
    ? undefined
    : await ctx.plugin({ name: 'test-admitter', apply: (ctx: Context) => { ctx.provide('continuumMemoryAdmitter', options.admitter) } })
  const compaction = new FixedCompactionEngine(ctx, { auto: false })
  const memory = () => ctx.plugin(ContinuumMemory, {
    enabled: true, mode: 'active', admission: options.admission ?? 'compaction', candidatePool: 'all', scopes: options.scopes ?? ['workspace'],
    maxCandidates: 8, maxExcerptBytes: 2048, maxTotalBytes: 8192,
  })
  if (options.lateMount !== true) await memory()
  const handle = await ctx.agents.create({ sessionId: SessionId('continuum-compaction'), agentOptions: { provider: 'recording', model: 'recording' } })
  if (options.lateMount === true) await memory()
  return { ctx, agent: handle.agent, handle, adapter, compaction, admitterFiber, jev }
}

/** Two closed turns whose human inputs compaction can replace. */
async function seed(agent: Agent): Promise<void> {
  agent.followup(user(`${padding('first')} The API key header is X-Orbit-Key.`))
  await agent.whenIdle()
  agent.followup(user(padding('second thanks')))
  await agent.whenIdle()
  agent.followup(user(padding('third')))
  await agent.whenIdle()
}

/** L1 index entries the Session log holds; an entry carries tags and a pointer, never the message text. */
const records = (agent: Agent) => agent.session.snapshotEvents().flatMap(event =>
  event.type === 'continuum/memory-index' ? [event.data.entry] : [])

/** Text of the L2 event an index entry points at. */
const sourceText = (agent: Agent, entry: ReturnType<typeof records>[number]) => {
  const source = agent.session.snapshotEvents().find(event => event.seq === entry.source.eventSeq)
  return source?.type === 'user/message' ? source.data.content.map(block => block.type === 'text' ? block.text : '').join('') : ''
}

/** Admitter that keeps every compacted message. */
const keepAll: ContinuumMemoryAdmitter = {
  admit: (_agent, input) => Promise.resolve({ admitted: input.candidates.map(candidate => ({ id: candidate.id, tags: ['people'] })) }),
}

const recalled = (adapter: RecordingAdapter) => (adapter.requests.at(-1) ?? []).filter(message => message.source?.kind === 'continuum-memory')
  .flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))

describe('Continuum compaction admission', () => {
  it('admits and recalls nothing without a Reflex admitter, as the base profile does', async () => {
    const h = await harness()
    await seed(h.agent)
    expect(await h.compaction.compactNow(h.agent, SIGNAL)).not.toBeNull()
    h.agent.followup(user('Which API key header did I name?'))
    await h.agent.whenIdle()
    expect(records(h.agent)).toEqual([])
    expect(recalled(h.adapter)).toEqual([])
  })

  it('keeps writing compaction candidates for human text and none for injected user-role messages', async () => {
    // The human-message entry ignores injected user-role messages; compaction
    // must keep working, because it reads the shadowed originals itself.
    const h = await harness({ admitter: keepAll })
    await seed(h.agent)
    h.agent.session.append('user/message', createUserMessage({
      source: { kind: 'continuum-memory', form: 'recall', version: 1, recordIds: ['injected'] },
      content: [{ type: 'text', text: 'Injected recall text that no person typed.' }],
    }), { surfaceOp: 'append' })
    await Promise.resolve()
    expect(await h.compaction.compactNow(h.agent, SIGNAL)).not.toBeNull()
    const candidates = h.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'continuum/memory-write-candidates' && event.data.origin === 'compaction' ? [event.data] : [])
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.status).toBe('candidates_ready')
    const offered = candidates[0]?.candidates ?? []
    expect(offered.length).toBeGreaterThan(0)
    expect(offered.every(candidate => !candidate.candidateId.includes('injected'))).toBe(true)
  })

  it('admits only the compacted human messages the admitter keeps, and the next read waits for them', async () => {
    const admit = vi.fn<ContinuumMemoryAdmitter['admit']>(async (_agent, input) => {
      await new Promise(resolve => setTimeout(resolve, 20))
      const kept = input.candidates.filter(candidate => candidate.content.includes('X-Orbit-Key'))
      return { admitted: [...kept.map(candidate => ({ id: candidate.id, tags: ['work', 'places'] })), { id: 'unknown', tags: ['work'] }] }
    })
    const h = await harness({ admitter: { admit } })
    await seed(h.agent)
    const result = await h.compaction.compactNow(h.agent, SIGNAL)
    expect(result).not.toBeNull()
    h.agent.followup(user('Which API key header did I name?'))
    await h.agent.whenIdle()
    expect(admit).toHaveBeenCalledTimes(1)
    const candidates = admit.mock.calls[0]?.[1].candidates ?? []
    expect(candidates.length).toBeGreaterThan(0)
    expect(candidates.every(candidate => candidate.content.length > 0 && !candidate.content.includes('answer'))).toBe(true)
    expect(admit.mock.calls[0]?.[1].isCurrent()).toBe(true)
    const admitted = records(h.agent)
    expect(admitted).toHaveLength(1)
    expect(admitted[0]).not.toHaveProperty('content')
    const indexEvent = h.agent.session.snapshotEvents().find(event => event.type === 'continuum/memory-index')
    expect(indexEvent?.type === 'continuum/memory-index' ? indexEvent.data.admission : undefined)
      .toEqual({ source: 'compaction', tagSource: 'reflex' })
    // The L1 append result is written back onto the attempt it belongs to, not left unverified.
    const compactionResult = h.agent.session.snapshotEvents()
      .flatMap(event => event.type === 'continuum/memory-write-result' && event.data.origin === 'compaction' ? [event.data] : [])
    expect(compactionResult).toHaveLength(1)
    expect(compactionResult[0]?.attemptResults).toEqual([
      expect.objectContaining({ appendStatus: 'accepted', l1Status: 'added' }),
    ])
    expect(sourceText(h.agent, admitted[0]!)).toContain('X-Orbit-Key')
    const source = h.agent.session.snapshotEvents().find(event => event.type === 'user/message' && event.data.source.kind === 'user')
    expect(admitted[0]).toEqual({
      id: `${String(h.agent.session.id)}:${String(source?.seq)}`, scope: 'workspace', tags: ['work', 'places'],
      source: { sessionId: h.agent.session.id, eventSeq: source?.seq },
    })
    // The record event states the content was stored; it precedes the index event that makes it findable.
    const recordEvent = h.agent.session.snapshotEvents().find(event => event.type === 'continuum/memory-record')
    expect(recordEvent).toBeDefined()
    expect(recordEvent?.type === 'continuum/memory-record' ? recordEvent.data.record : undefined)
      .toMatchObject({ id: admitted[0]?.id, status: 'active' })
    expect(recordEvent !== undefined && indexEvent !== undefined && recordEvent.seq < indexEvent.seq).toBe(true)
    expect(recalled(h.adapter).join('\n')).toContain('X-Orbit-Key')

    // A second compaction of the same span admits nothing twice.
    await h.compaction.compactNow(h.agent, SIGNAL)
    h.agent.followup(user('And again?'))
    await h.agent.whenIdle()
    expect(records(h.agent)).toHaveLength(1)
  })

  it('recovers compacted records from the record event after a restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-continuum-compaction-restart-'))
    roots.push(root)
    const h = await harness({ admitter: keepAll, root })
    await seed(h.agent)
    expect(await h.compaction.compactNow(h.agent, SIGNAL)).not.toBeNull()
    h.agent.followup(user('Which API key header did I name?'))
    await h.agent.whenIdle()
    await h.ctx.sessions.flush(h.agent.session)
    await h.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(h.ctx), 1)

    const reader = new Context()
    contexts.push(reader)
    await reader.plugin(SessionStore)
    await reader.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const handle = await reader.sessionPersistence.open(SessionId('continuum-compaction'), 'read')
    try {
      const { events } = await handle.read()
      const recordEvent = events.find(event => event.type === 'continuum/memory-record')
      expect(recordEvent).toBeDefined()
      const committed = recordEvent?.type === 'continuum/memory-record' ? recordEvent.data.record : undefined
      expect(committed).toBeDefined()
      // Simulate the crash window: the record was committed, its index event was not.
      const withoutIndex = events.filter(event => event.type !== 'continuum/memory-index')
      const tags = new Map<MemoryId, readonly string[]>()
      const store = foldMemoryRecordEvents(withoutIndex, new MemoryRecordStore(), tags)
      if (committed !== undefined) {
        // Recovery is pinned on the record event alone: it carries the content and the index supplied no tags.
        expect(store.get(MemoryId(committed.id))?.content).toBe(committed.content)
        expect(tags.has(MemoryId(committed.id))).toBe(false)
        expect(store.snapshot().some(record => record.content.includes('X-Orbit-Key'))).toBe(true)
      }
    } finally {
      await handle.close()
    }
  })

  it('admits every compacted human message when the admitter fails', async () => {
    const warn = vi.fn()
    const h = await harness({ admitter: { admit: () => Promise.reject(new Error('provider down')) } })
    h.ctx.logger.warn = warn
    await seed(h.agent)
    await h.compaction.compactNow(h.agent, SIGNAL)
    h.agent.followup(user('Next request.'))
    await h.agent.whenIdle()
    expect(records(h.agent).length).toBeGreaterThan(1)
    expect(h.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'continuum/memory-index' ? [event.data.admission?.tagSource] : [])
      .every(source => source === 'fallback-untagged')).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('admitting every compacted message'))
  })

  it('admits nothing when the admitter is removed before its judgement starts', async () => {
    const admit = vi.fn<ContinuumMemoryAdmitter['admit']>(() => Promise.resolve({ admitted: [] }))
    const h = await harness({ admitter: { admit } })
    await seed(h.agent)
    h.ctx.on('session/event', (_session, event) => {
      // The admission queued for this checkpoint starts after the admitter is gone.
      if (event.type === 'compaction/summary') void h.admitterFiber?.dispose()
    })
    await h.compaction.compactNow(h.agent, SIGNAL)
    h.agent.followup(user('Next request.'))
    await h.agent.whenIdle()
    expect(admit).not.toHaveBeenCalled()
    expect(records(h.agent)).toEqual([])
  })

  it('settles this compaction write when storing one record fails, instead of leaving candidates without a result', async () => {
    const h = await harness({ admitter: keepAll })
    await seed(h.agent)
    vi.spyOn(h.ctx.logger, 'warn').mockImplementation(() => undefined)
    const projections = (h.ctx.continuumMemory as unknown as {
      projections: Map<unknown, { store: { create: (record: unknown) => unknown } }>
    }).projections
    const held = projections.get(h.agent)
    if (held === undefined) throw new Error('no projection for the seeded agent')
    vi.spyOn(held.store, 'create').mockImplementationOnce(() => {
      throw new Error('store rejected this record')
    })

    await h.compaction.compactNow(h.agent, SIGNAL)
    await new Promise(resolve => setTimeout(resolve, 10))

    const results = h.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'continuum/memory-write-result' && event.data.origin === 'compaction'
        ? [event.data] : [])
    // 候选已经写进日志；没有结算，读者只看到“准备写”而不知道结果。
    expect(results).toHaveLength(1)
    const candidateResults = results[0]?.candidateResults ?? []
    // 一条记录存不进去，只让它自己失败；同批其它候选照常写入并对账。
    expect(candidateResults.filter(entry => entry.status === 'failed')).toEqual([
      expect.objectContaining({ reason: 'store-rejected' }),
    ])
    expect(candidateResults.some(entry => entry.status === 'record_accepted')).toBe(true)
    const storeFailure: unknown = expect.objectContaining({ stage: 'store' })
    expect(results[0]?.attemptResults).toEqual(expect.arrayContaining([
      expect.objectContaining({
        storeStatus: 'rejected', appendStatus: 'unverifiable', l1Status: 'not_applicable',
        failure: storeFailure,
      }),
    ]))
    expect(results[0]?.partialFailures).toEqual([expect.stringContaining(': store')])
  })

  it('stops a pending admission without a warning when the Agent is disposed', async () => {
    const warn = vi.fn()
    const gate = Promise.withResolvers<{ admitted: { id: string; tags: string[] }[] }>()
    const h = await harness({ admitter: { admit: () => gate.promise } })
    h.ctx.logger.warn = warn
    await seed(h.agent)
    await h.compaction.compactNow(h.agent, SIGNAL)
    await new Promise(resolve => setTimeout(resolve, 0))
    const events = h.agent.session.snapshotEvents().length
    await h.handle.dispose()
    gate.resolve({ admitted: [{ id: 'anything', tags: [] }] })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.agent.session.snapshotEvents()).toHaveLength(events)
    expect(warn).not.toHaveBeenCalled()
  })

  it('admits for an Agent created before the service mounted, and not without a scope', async () => {
    const late = await harness({ admitter: keepAll, lateMount: true })
    await seed(late.agent)
    await late.ctx.agents.withInitiator(late.agent, () => late.compaction.compactNow(late.agent, SIGNAL))
    late.agent.followup(user('Next request.'))
    await late.agent.whenIdle()
    expect(records(late.agent).length).toBeGreaterThan(0)

    const admit = vi.fn<ContinuumMemoryAdmitter['admit']>(() => Promise.resolve({ admitted: [] }))
    const unscoped = await harness({ admitter: { admit }, scopes: [] })
    await seed(unscoped.agent)
    await unscoped.compaction.compactNow(unscoped.agent, SIGNAL)
    expect(admit).not.toHaveBeenCalled()
  })

  it('offers nothing when the replaced span holds no human text', async () => {
    const admit = vi.fn<ContinuumMemoryAdmitter['admit']>(() => Promise.resolve({ admitted: [] }))
    const h = await harness({ admitter: { admit } })
    for (let turn = 0; turn < 3; turn += 1) {
      h.agent.followup(user('   '))
      await h.agent.whenIdle()
    }
    expect(await h.compaction.compactNow(h.agent, SIGNAL)).not.toBeNull()
    h.agent.followup(user('Next request.'))
    await h.agent.whenIdle()
    expect(admit).not.toHaveBeenCalled()
  })

  it('discards a judgement that settles after Reflex was removed, and warns when admission itself fails', async () => {
    const gate = Promise.withResolvers<{ admitted: { id: string; tags: string[] }[] }>()
    const h = await harness({ admitter: { admit: () => gate.promise } })
    await seed(h.agent)
    await h.compaction.compactNow(h.agent, SIGNAL)
    await new Promise(resolve => setTimeout(resolve, 0))
    await h.jev.dispose()
    gate.resolve({ admitted: [{ id: `${String(h.agent.session.id)}:1`, tags: [] }] })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(records(h.agent)).toEqual([])

    const warn = vi.fn()
    const failing = await harness({ admitter: keepAll })
    failing.ctx.logger.warn = warn
    await seed(failing.agent)
    vi.spyOn(ContinuumMemoryController.prototype, 'observe').mockImplementation(() => { throw new Error('append failed') })
    await failing.compaction.compactNow(failing.agent, SIGNAL)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('continuum memory index observation failed: append failed'))
  })

  it('ignores checkpoints in the other admission modes', async () => {
    const admit = vi.fn<ContinuumMemoryAdmitter['admit']>(() => Promise.resolve({ admitted: [] }))
    const h = await harness({ admitter: { admit }, admission: 'explicit' })
    await seed(h.agent)
    await h.compaction.compactNow(h.agent, SIGNAL)
    h.agent.followup(user('Next request.'))
    await h.agent.whenIdle()
    expect(admit).not.toHaveBeenCalled()
  })
})
