import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import Jev from '../../../experimental/apus-dsh-jev-plugin/src/index.ts'
import type { ContinuumMemoryAdmitter } from '../src/context.ts'
import ContinuumMemory from '../src/service.ts'

async function withRuntime<T>(
  root: string,
  judgeExecution: NonNullable<ContinuumMemoryAdmitter['judgeExecution']>,
  run: (ctx: Context, adapter: MockAdapter) => Promise<T>,
): Promise<T> {
  const ctx = new Context()
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt, { personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: false })
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    const adapter = new MockAdapter([])
    ctx.llm.registerAdapter(['recording'], adapter)
    await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'jev-test' })
    await ctx.plugin({
      name: 'test-admitter',
      apply: (ctx) => { ctx.provide('continuumMemoryAdmitter', { admit: async () => ({ admitted: [] }), judgeExecution }) },
    })
    await ctx.plugin(ContinuumMemory, {
      enabled: true, mode: 'active', admission: 'user-message', executionAdmission: 'verified',
      candidatePool: 'all', scopes: ['workspace'], maxCandidates: 8, maxExcerptBytes: 2048, maxTotalBytes: 8192,
    })
    return await run(ctx, adapter)
  } finally {
    await ctx.fiber.dispose()
  }
}

function sourceHistory(withAnswer = true) {
  const draft = Session.create(SessionId('continuum-recovery-source'))
  draft.append('turn/start', { turn: 1 })
  draft.append('step/start', { turn: 1, step: 1 })
  draft.append('system/message', { turn: 1, step: 1, message: createSystemMessage('') }, { surfaceOp: 'append' })
  draft.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'When is the review?' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  if (withAnswer) draft.append('assistant/message', {
    turn: 1, step: 1, stream: [],
    message: createAssistantMessage({
      content: [{ type: 'text', text: 'The review is Friday.' }], source: { provider: 'imported-history', model: 'unknown' },
    }),
  }, { surfaceOp: 'append' })
  draft.append('step/end', { turn: 1, step: 1 })
  draft.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  return draft.snapshotEvents()
}

async function durableWrites(ctx: Context, id: ReturnType<typeof SessionId>) {
  await using session = await ctx.sessionPersistence.open(id, 'read')
  const { events } = await session.read()
  return {
    candidates: events.filter(event => event.type === 'continuum/memory-write-candidates'),
    records: events.filter(event => event.type === 'continuum/memory-record'),
    results: events.filter(event => event.type === 'continuum/memory-write-result'),
    tags: events.filter(event => event.type === 'continuum/memory-index'),
    lexical: events.filter(event => event.type === 'continuum/memory-index-rebuilt'),
    queued: events.filter(event => event.type === 'continuum/memory-index-queued'),
  }
}

it('does not judge or write fully settled replay admissions again after a JSONL restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-continuum-replay-admission-'))
  const id = SessionId('continuum-restore-admissions')
  const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(
    async (_agent, input) => input.candidates.map(candidate => ({ id: candidate.id, tags: ['history'] })),
  )
  try {
    const before = await withRuntime(root, judge, async (ctx, adapter) => {
      const { agent } = await ctx.agents.create({ sessionId: id, seed: sourceHistory() })
      await ctx.continuumMemory.admitReplayedHistory(agent)
      expect(await ctx.sessions.flush(agent.session)).toBe(true)
      expect(judge).toHaveBeenCalledOnce()
      expect(adapter.requests).toEqual([])
      const writes = await durableWrites(ctx, id)
      expect(writes.results.map(event => event.data.origin)).toEqual(['user-message', 'execution'])
      expect(writes.records.map(event => event.data.record.content)).toEqual(['When is the review?', 'The review is Friday.'])
      return writes
    })

    await withRuntime(root, judge, async (ctx, adapter) => {
      const { agent } = await ctx.agents.resume({ resumeSessionId: id })
      await ctx.continuumMemory.admitReplayedHistory(agent)
      expect(await ctx.sessions.flush(agent.session)).toBe(true)
      expect(judge).toHaveBeenCalledOnce()
      expect(await durableWrites(ctx, id)).toEqual(before)
      expect(adapter.requests).toEqual([])
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['l1', 'lexical'] as const)('rebuilds a missing %s index without rewriting its durable record', async (failure) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-continuum-replay-index-'))
  const id = SessionId(`repair-${failure}`)
  const judge = vi.fn<NonNullable<ContinuumMemoryAdmitter['judgeExecution']>>(async () => [])
  try {
    const before = await withRuntime(root, judge, async (ctx) => {
      const { agent } = await ctx.agents.create({ sessionId: id, seed: sourceHistory(false) })
      const append = Object.getOwnPropertyDescriptor(Session.prototype, 'append')?.value as Session['append']
      const fault = vi.spyOn(Session.prototype, 'append').mockImplementation(function (this: Session, ...args) {
        if (this.id === id && (failure === 'l1' ? args[0] === 'continuum/memory-index'
          : args[0] === 'continuum/memory-index-rebuilt' && 'scope' in args[1] && args[1].scope === 'bounded')) {
          throw new Error('test interruption while recording the derived index')
        }
        return append.apply(this, args)
      })
      try {
        await ctx.continuumMemory.admitReplayedHistory(agent)
      } finally {
        fault.mockRestore()
      }
      expect(await ctx.sessions.flush(agent.session)).toBe(true)
      const writes = await durableWrites(ctx, id)
      expect(writes.records).toHaveLength(1)
      expect(writes.queued).toHaveLength(1)
      return writes
    })
    await withRuntime(root, judge, async (ctx) => {
      const { agent } = await ctx.agents.resume({ resumeSessionId: id })
      await ctx.continuumMemory.admitReplayedHistory(agent)
      expect(await ctx.sessions.flush(agent.session)).toBe(true)
      const after = await durableWrites(ctx, id)
      expect(after.records).toEqual(before.records)
      expect(after.queued).toEqual(before.queued)
      expect(after.tags).toHaveLength(1)
      expect(after.lexical.filter(event => event.data.scope === 'bounded')).toHaveLength(1)
      expect(after.results.filter(event => event.data.origin === 'user-message').at(-1)?.data.partialFailures).toEqual([])
      expect(judge).not.toHaveBeenCalled()
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
