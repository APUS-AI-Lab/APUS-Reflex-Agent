/** Recover missing local projections against committed Session events and an independently queried SQLite file. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import Jev from '../../../experimental/apus-dsh-jev-plugin/src/index.ts'
import type { ContinuumHybridTextRanker } from '../src/l1.ts'
import ContinuumMemory from '../src/service.ts'

async function interruptedWrites(count: number, missing: Set<number>) {
  const root = await mkdtemp(join(tmpdir(), 'continuum-index-repair-'))
  const ctx = new Context()
  const indexPath = join(root, 'index.sqlite')
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: false })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['recording'], new MockAdapter([]))
  await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'unused' })
  const classify = vi.fn(async (_agent: object, candidate: { id: string }) => ({
    id: candidate.id, tags: ['history'], taxonomy: { version: 'test', sha256: 'c'.repeat(64) },
  }))
  ctx.provide('continuumMemoryAdmitter', { admit: async () => ({ admitted: [] }), classifyStoredMessage: classify })
  let interrupt = true
  const indexed: string[] = []
  const ranker: ContinuumHybridTextRanker = {
    untaggedLimit: 0,
    rank: async () => [],
    rankStored: async () => { throw new Error('Recovery must not execute a query') },
    fuse: async () => { throw new Error('Recovery must not execute a query') },
    indexDocument: async (record) => {
      indexed.push(record.id)
      if (interrupt && missing.has(Number(record.content.slice(8)))) throw new Error('Interrupted before document commit')
      return {
        algorithmVersion: 'bm25-rrf-v1', unicodeVersion: '15.1.0', regexVersion: '2026.12.2',
        lengths: { 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1 },
        postings: [{ order: 2, term: 'history', tf: 1, spans: [{ start: 0, end: 7 }] }], complete: true, unexamined: [],
      }
    },
  }
  ctx.provide('continuumTextRanker', ranker)
  await ctx.plugin(ContinuumMemory, {
    enabled: true, mode: 'active', admission: 'user-message', sharing: 'session', scopes: ['workspace'],
    candidatePool: 'hybrid', userPartition: 'isolated', indexPath, maxPool: 200,
    maxCandidates: 8, maxRerankCandidates: 128, maxExcerptBytes: 2048, maxTotalBytes: 8192,
  })
  const agent = await ctx.agentLoop.create(SessionId('repair'), { provider: 'recording', model: 'recording' })
  const { session } = agent
  const expected = new Set<string>()
  for (let i = 0; i < count; i++) {
    const source = session.append('user/message', createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: `history ${i}` }],
    }), { surfaceOp: 'append' })
    if (missing.has(i)) expected.add(`${session.id}:${source.seq}`)
    if (i % 64 === 63 || i === count - 1) {
      await Promise.resolve()
      await ctx.continuumMemory.whenSettled(agent)
    }
  }
  const read = async () => {
    expect(await ctx.sessions.flush(session)).toBe(true)
    await using handle = await ctx.sessionPersistence.open(session.id, 'read')
    return (await handle.read()).events
  }
  const events = await read()
  expect(events.filter(e => e.type === 'continuum/memory-record')).toHaveLength(count)
  expect(classify).toHaveBeenCalledTimes(count)
  expect(indexed).toHaveLength(count)
  indexed.length = 0
  interrupt = false
  const reconcile = (snapshot = events) => ctx.continuumMemory.reconcileReplayIndexes!(agent, snapshot, new AbortController().signal)
  const verify = (size: number) => {
    const db = new DatabaseSync(indexPath, { readOnly: true })
    try {
      for (const table of ['bm25_documents', 'bm25_sources', 'bm25_tags', 'bm25_checkpoints']) {
        const result = db.prepare(`SELECT COUNT(*) AS n, COUNT(DISTINCT record_id) AS ids FROM ${table}`).get()
        expect(result).toEqual({ n: size, ids: size })
      }
      expect(db.prepare('SELECT SUM(document_count) AS documents FROM bm25_corpus').get()).toEqual({ documents: size })
      expect(db.prepare('SELECT document_count FROM bm25_doc_freq WHERE window_order = 2 AND term = ?').get('history'))
        .toEqual({ document_count: size })
      expect(db.prepare('SELECT COUNT(*) AS n FROM bm25_checkpoints WHERE status != \'committed\'').get()).toEqual({ n: 0 })
      expect(db.prepare('SELECT COUNT(*) AS n FROM bm25_tags WHERE complete != 1 OR tags_json != \'["history"]\'').get()).toEqual({ n: 0 })
    } finally { db.close() }
  }
  return { expected, verify, indexed, classify, read, reconcile }
}

it('repairs the first queued record without any successful SQLite checkpoint', async () => {
  const h = await interruptedWrites(1, new Set([0]))
  expect(await h.reconcile()).toEqual({ complete: true, changed: true })
  expect(h.indexed).toEqual([...h.expected])
  expect(h.classify).toHaveBeenCalledOnce()
  h.verify(1)
})

it('confirms a committed projection without rebuilding it when the Session acknowledgement is missing', async () => {
  const h = await interruptedWrites(1, new Set())
  const stored = await h.read()
  const before = stored.filter(event => event.type !== 'continuum/memory-index-rebuilt')
  expect(before.length).toBeLessThan(stored.length)
  expect(await h.reconcile(before)).toEqual({ complete: true, changed: true })
  expect(h.indexed).toHaveLength(0)
  expect(h.classify).toHaveBeenCalledOnce()
  const latest = await h.read()
  expect(latest.slice(stored.length).filter(event => event.type === 'continuum/memory-index-rebuilt')).toHaveLength(1)
  expect(await h.reconcile(latest)).toEqual({ complete: true, changed: false })
  h.verify(1)
})

it('shares one outstanding repair without duplicating the write or corpus statistics', async () => {
  const h = await interruptedWrites(2, new Set([1]))
  h.verify(1)
  const results = await Promise.all([h.reconcile(), h.reconcile()])
  expect(results.every(result => result.complete)).toBe(true)
  expect(h.indexed).toEqual([...h.expected])
  expect(h.classify).toHaveBeenCalledTimes(2)
  h.verify(2)
})

it('repairs only the ten missing documents among 3314 accepted records without repeating classification', async () => {
  const h = await interruptedWrites(3314, new Set([8, 199, 200, 309, 650, 1111, 2290, 3071, 3301, 3313]))
  h.verify(3304)
  expect(await h.reconcile()).toEqual({ complete: true, changed: true })
  expect(h.indexed).toHaveLength(10)
  expect(new Set(h.indexed)).toEqual(h.expected)
  h.verify(3314)
  expect(await h.reconcile(await h.read())).toEqual({ complete: true, changed: false })
  expect(h.indexed).toHaveLength(10)
  expect(h.classify).toHaveBeenCalledTimes(3314)
}, 120_000)
