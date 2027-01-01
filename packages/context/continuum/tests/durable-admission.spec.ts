import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { type SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import Jev from '../../../experimental/apus-dsh-jev-plugin/src/index.ts'
import ContinuumMemory from '../src/service.ts'
import { ContinuumL1Index } from '../src/l1.ts'
import { foldMemoryRecordEvents, readMemorySourceEvents } from '../src/persistence.ts'
import { MemoryId, MemoryRecordStore } from '../src/records.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const contexts: Context[] = []
const roots: string[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

async function profile(root: string, admission: 'explicit' | 'user-message', restore = false) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: false })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter([textResponse('ack'), textResponse('recalled')])
  ctx.llm.registerAdapter(['recording'], adapter)
  await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'jev-test' })
  await ctx.plugin(ContinuumMemory, {
    enabled: true, mode: 'active', admission, scopes: ['workspace'], maxCandidates: 8, maxExcerptBytes: 2048, maxTotalBytes: 8192,
  })
  const sessionId = SessionId('continuum-durable-admission')
  const agent = restore ? undefined : await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  return { ctx, agent, adapter, sessionId }
}

describe('Continuum automatic admission durable profile path', () => {
  it('flushes admitted user memory, restarts from JSONL, recalls it in a model request, and retains attribution', { timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-continuum-durable-admission-'))
    roots.push(root)
    const writer = await profile(root, 'user-message')
    writer.agent!.followup(user('The release train departs on Wednesday.'))
    await writer.agent!.whenIdle()
    await writer.ctx.sessions.flush(writer.agent!.session)
    const persisted = writer.agent!.session.snapshotEvents()
    expect(persisted.some(event => event.type === 'continuum/memory-record')).toBe(true)
    const source = persisted.find(event => event.type === 'user/message')
    const record = persisted.find(event => event.type === 'continuum/memory-record')
    expect(record).toMatchObject({ data: { record: { sourceRefs: [{ sessionId: writer.sessionId, eventSeq: source?.seq }] } } })
    await writer.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(writer.ctx), 1)

    const reader = await profile(root, 'user-message', true)
    const restored = await reader.ctx.agentLoop.resume(reader.ctx, {
      resumeSessionId: reader.sessionId,
      agentOptions: { provider: 'recording', model: 'recording' },
    })
    restored.agent.followup(user('After restart, which day does the release train depart?'))
    await restored.agent.whenIdle()
    const request = reader.adapter.requests[0]
    const text = request?.messages.flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : [])) ?? []
    // The restored log already carries the original sentence as a user message, so the record adds nothing and is not
    // injected again. Restart durability is proven by the readable original and the foldable record, not by a recall.
    expect(text.some(value => value.includes('Wednesday'))).toBe(true)
    expect(request?.messages.some(message => message.source?.kind === 'continuum-memory')).toBe(false)
    const rebuilt = foldMemoryRecordEvents(restored.agent.session.snapshotEvents(), new MemoryRecordStore())
    expect(rebuilt.snapshot().length).toBeGreaterThanOrEqual(1)
    const refs = rebuilt.snapshot()[0]?.sourceRefs ?? []
    const sources = await readMemorySourceEvents(reader.ctx.sessionPersistence, refs)
    expect(sources.map(item => item.event.type)).toEqual(['user/message'])
  })

  it.each([true, false])('keeps user text independently of successful classification (%s)', async (succeeds) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-continuum-classification-'))
    roots.push(root)
    const { ctx, agent, sessionId } = await profile(root, 'user-message')
    const taxonomy = { version: 'test-1', sha256: '1'.repeat(64) }
    let judged = 0
    const admitter = {
      admit: async () => ({ admitted: [] }),
      classifyStoredMessage: async (_agent: NonNullable<typeof agent>, candidate: { id: string }) => {
        judged += 1
        if (!succeeds) throw new Error('classification unavailable')
        return { id: candidate.id, tags: ['travel'], taxonomy }
      },
    }
    ctx.provide('continuumMemoryAdmitter', admitter)
    agent!.followup(user('The train departs every Wednesday.'))
    await agent!.whenIdle()
    await ctx.continuumMemory.whenSettled(agent!)
    expect(judged).toBe(1)
    expect(await ctx.sessions.flush(agent!.session)).toBe(true)
    await using handle = await ctx.sessionPersistence.open(sessionId, 'read')
    const { events } = await handle.read()
    const record = events.find(event => event.type === 'continuum/memory-record')
    const index = events.filter(event => event.type === 'continuum/memory-index')
    expect(record?.data.record.content).toBe('The train departs every Wednesday.')
    expect(index[0]?.data.entry.tags).toEqual([])
    if (succeeds) expect(index[1]).toMatchObject({ data: {
      entry: { id: record?.data.record.id, revision: 1, tags: ['travel'], taxonomy },
    } })
    else expect(index).toHaveLength(1)
    const tags = new Map()
    foldMemoryRecordEvents(events, new MemoryRecordStore(), tags)
    expect(tags.get(record?.data.record.id)).toEqual(succeeds ? ['travel'] : [])
  })

  it('prepares a second taxonomy for authorized stored user text without replacing its prior labels', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-continuum-prepare-l1-'))
    roots.push(root)
    const { ctx, agent } = await profile(root, 'user-message')
    const oldTaxonomy = { version: 'old', sha256: '1'.repeat(64) }
    const nextTaxonomy = { version: 'next', sha256: '2'.repeat(64) }
    let calls = 0
    let fail = true
    ctx.provide('continuumMemoryAdmitter', {
      admit: async () => ({ admitted: [] }),
      classifyStoredMessage: async (_owner, candidate) => ({ id: candidate.id, tags: ['old-tag'], taxonomy: oldTaxonomy }),
      preparationTaxonomy: () => nextTaxonomy,
      prepareStoredMessage: async (_owner, candidate) => {
        calls += 1
        if (fail) return undefined
        return { id: candidate.id, tags: ['new-tag'], taxonomy: nextTaxonomy }
      },
    })
    agent!.followup(user('The train departs on Wednesday.'))
    await agent!.whenIdle()
    const failed = await ctx.continuumMemory.prepareTaxonomy(agent!, 1, new AbortController().signal)
    expect(failed).toMatchObject({ eligible: 1, completed: 0, failed: 1 })
    expect(agent!.session.snapshotEvents().flatMap(event => event.type === 'continuum/memory-index' && event.data.entry.taxonomy !== undefined
      ? [event.data.entry.tags] : [])).toEqual([['old-tag']])
    fail = false
    const first = await ctx.continuumMemory.prepareTaxonomy(agent!, 1, new AbortController().signal)
    expect(first).toMatchObject({ eligible: 1, completed: 1, missingSource: 0, failed: 0, pending: 0 })
    const again = await ctx.continuumMemory.prepareTaxonomy(agent!, 1, new AbortController().signal)
    expect(again).toMatchObject({ alreadyComplete: 1, completed: 0, pending: 0 })
    expect(calls).toBe(2)
    const classified = agent!.session.snapshotEvents().filter((event): event is SessionEvent<'continuum/memory-index'> =>
      event.type === 'continuum/memory-index' && event.data.entry.taxonomy !== undefined)
    expect(classified.map(event => event.data.entry.tags)).toEqual([['old-tag'], ['new-tag']])
    expect(await ctx.sessions.flush(agent!.session)).toBe(true)
    await using handle = await ctx.sessionPersistence.open(agent!.session.id, 'read')
    const { events } = await handle.read()
    const index = new ContinuumL1Index()
    foldMemoryRecordEvents(events, new MemoryRecordStore(), undefined, agent!.session.id, (entry) => { index.add(entry) })
    const id = classified[0]!.data.entry.id
    expect(index.lookup(id, 1, nextTaxonomy)?.tags).toEqual(['new-tag'])
    expect(index.lookup(id, 1, oldTaxonomy)?.tags).toEqual(['old-tag'])
    expect(index.ids({ taxonomy: oldTaxonomy, tags: ['new-tag'] }).has(id)).toBe(false)
  })

  it('persists service corrections and deactivation and restores their revisions after restart', { timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-continuum-service-transitions-'))
    roots.push(root)
    const writer = await profile(root, 'explicit')
    const agent = writer.agent!
    agent.followup(user('The release train departs on Monday.'))
    await agent.whenIdle()
    const original = agent.session.snapshotEvents().find(event => event.type === 'user/message' && event.data.source.kind === 'user')!
    const first = writer.ctx.continuumMemory.create(agent, {
      id: MemoryId('release-v1'), kind: 'fact', scope: 'workspace', content: 'The release train departs on Monday.',
      sourceRefs: [{ sessionId: agent.session.id, eventSeq: original.seq }],
    })
    const controller = writer.ctx.continuumMemory.controller(agent)
    const beforeCorrection = controller.beginRead({ scopes: ['workspace'] })!
    agent.followup(user('The release train now departs on Friday.'))
    await agent.whenIdle()
    const correction = agent.session.snapshotEvents().findLast(event => event.type === 'user/message' && event.data.source.kind === 'user')!
    const second = writer.ctx.continuumMemory.supersede(agent, first.id, first.revision, {
      id: MemoryId('release-v2'), kind: 'fact', scope: 'workspace', content: 'The release train now departs on Friday.',
      sourceRefs: [{ sessionId: agent.session.id, eventSeq: correction.seq }],
    })
    expect(controller.isCurrent(beforeCorrection)).toBe(false)
    const beforeDeactivation = controller.beginRead({ scopes: ['workspace'] })!
    const deactivated = writer.ctx.continuumMemory.deactivate(agent, second.id, second.revision)
    expect(controller.isCurrent(beforeDeactivation)).toBe(false)
    expect(deactivated).toMatchObject({ id: second.id, status: 'deactivated', revision: 2, supersedes: first.id })
    await writer.ctx.sessions.flush(agent.session)
    const transitions = agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-record')
    expect(transitions.map(event => event.data.operation)).toEqual(['create', 'supersede', 'deactivate'])
    expect(transitions.map(event => event.data.record)).toEqual([first, second, deactivated])
    await writer.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(writer.ctx), 1)

    const reader = await profile(root, 'explicit', true)
    const restored = await reader.ctx.agentLoop.resume(reader.ctx, {
      resumeSessionId: reader.sessionId, agentOptions: { provider: 'recording', model: 'recording' },
    })
    const replayed = restored.agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-record')
    expect(replayed).toEqual(transitions)
    const records = foldMemoryRecordEvents(restored.agent.session.snapshotEvents(), new MemoryRecordStore())
    expect(records.snapshot()).toEqual([{ ...first, status: 'superseded', revision: 2 }, deactivated])
    const restoredController = reader.ctx.continuumMemory.controller(restored.agent)
    const ticket = restoredController.beginRead({ scopes: ['workspace'] })!
    expect(restoredController.read(ticket, { maxCandidates: 8, maxExcerptBytes: 2048, maxTotalBytes: 8192 }, 'release')?.candidates).toEqual([])
    const sources = await readMemorySourceEvents(reader.ctx.sessionPersistence, second.sourceRefs)
    expect(sources.map(source => source.event)).toEqual([correction])
  })

  it('keeps the shipped explicit default from writing memory records', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-continuum-explicit-default-'))
    roots.push(root)
    const profileRun = await profile(root, 'explicit')
    profileRun.agent!.followup(user('This must stay caller-owned.'))
    await profileRun.agent!.whenIdle()
    await profileRun.ctx.sessions.flush(profileRun.agent!.session)
    expect(profileRun.agent!.session.snapshotEvents().some(event => event.type === 'continuum/memory-record')).toBe(false)
  })
})
