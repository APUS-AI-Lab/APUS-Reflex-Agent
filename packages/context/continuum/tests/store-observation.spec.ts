import { expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { JsonStorageBackend } from '../../../storage/storage-json/src/index.ts'
import { openConflictStore } from '../src/conflict-store.ts'
import { observedJournal } from '../src/store-observation.ts'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import Jev from '../../../experimental/apus-dsh-jev-plugin/src/index.ts'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import ContinuumMemory from '../src/service.ts'
import { ContinuumMemoryController } from '../src/policy.ts'
import { MemoryId, MemoryRecordStore } from '../src/records.ts'

it('offers only the committed local recall and invalidates evidence when its original ticket expires', async () => {
  const events = new Map<string, unknown>()
  const checks: (() => boolean)[] = []
  const agent = { session: { id: SessionId('owner') } } as Agent
  const store = new MemoryRecordStore()
  const sourceRefs: [{ sessionId: SessionId; eventSeq: SessionSeq }] = [{ sessionId: agent.session.id, eventSeq: SessionSeq(1) }]
  store.create({ id: MemoryId('r'), kind: 'fact', scope: 'private-scope', content: 'private-body', sourceRefs })
  const controller = new ContinuumMemoryController(store, { enabled: true, mode: 'active', reflexMounted: true })
  const ticket = controller.beginRead({ scopes: ['private-scope'], userPartition: 'private-partition' })!
  let committed = false
  let fail = false
  let allowText = false
  const monitor = {
    captureObservationEvidence(_: unknown, kind: string, build: (allow: boolean) => unknown, current: () => boolean) {
      if (!current()) return
      const value = build(allowText)
      if (value) events.set(kind, { committed, value })
      checks.push(current)
    },
  }
  const service = Object.create(ContinuumMemory.prototype) as ContinuumMemory
  Object.assign(service, {
    ctx: { get: (key: string) => key === 'sessionNativeMonitor' ? monitor : undefined },
    config: { scopes: ['private-scope'], sharing: 'session' }, disposedAgents: new WeakSet(),
    projections: new Map([[agent, { controller, store }]]),
    hybridStoreFor: async () => ({ [Symbol.dispose]() {}, store: { recordRecall: async () => {
      if (fail) throw new Error('rollback')
      committed = true
    } } }),
  })
  const record = { recordId: 'r', recordSessionId: 'owner', recordEventSeq: 2, revision: 1, snapshotVersion: 7,
    fusedRank: 1, fusedScore: 0.25, routeContributions: { l1: 0.25 }, content: 'private-body' }
  const input = (owner: string) => ({ recallId: 'rec', snapshotVersion: 7,
    observation: { ticket, turn: 2, step: 1, query: 'private-query' },
    payloadJson: JSON.stringify({ version: 1, recallId: 'rec', selection: null, injectedIds: ['r'], dropped: [], excludedRecords: [],
      coverage: { mode: 'shadow', missing: ['private-topic'], nominated: ['r'], sourceReads: 1, recovered: [] },
      retrievalFacts: { snapshotVersion: 7, participants: [], excluded: [], handoff: [record],
        candidates: [{ record: { ...record, recordSessionId: owner }, score: 1, excerptStart: 0, excerptEnd: 4 }],
        routes: [{ query: 'private-query', routeId: 'l1', index: 'sqlite_bm25', method: 'BM25' }],
        coverage: { complete: true, missingEvidence: [] }, retrievalPolicy: { maxCandidates: 4 } } }),
  })
  await service.recordHybridRecall(agent, input('owner'))
  expect(events.get('memory_retrieval')).toMatchObject({ committed: true, value: { metadata: { recallId: 'rec', snapshotVersion: 7 },
    output: { retrievalFacts: { candidates: [{ record: { recordId: 'r', revision: 1 } }] } } } })
  expect(events.get('memory_select')).toMatchObject({ value: { output: { selection: null, injectedIds: ['r'] } } })
  expect(events.get('memory_fusion')).toMatchObject({ value: { output: { candidates: [{ fusedScore: 0.25 }] } } })
  expect(events.get('memory_coverage')).toMatchObject({ value: { output: { sourceReads: 1 } } })
  expect(JSON.stringify([...events])).not.toContain('private-')
  events.clear()
  allowText = true
  await service.recordHybridRecall(agent, input('owner'))
  expect(events.get('memory_retrieval')).toMatchObject({ value: { input: { query: 'private-query' } } })
  expect(events.get('memory_coverage')).toMatchObject({ value: { output: { missing: ['private-topic'] } } })
  events.clear()
  allowText = false
  const picked = input('owner')
  const payload = JSON.parse(picked.payloadJson)
  payload.selection = { policy: { maxCandidates: 1 }, questionBindings: [{ key: 'q1', candidateId: 'r', stage: 'relevance' }],
    judgedIds: ['r'], baselineIds: [], selectedIds: ['r'], rankedIds: ['r'], unscoredIds: [], outcome: 'jev', response: 'private-response' }
  payload.excludedRecords = [{ recordId: 'r', revision: 1, reason: 'excerpt-budget' }]
  payload.dropped = [{ id: 'r', reason: 'excerpt-budget' }]
  payload.injectedIds = []
  await service.recordHybridRecall(agent, { ...picked, payloadJson: JSON.stringify(payload) })
  expect(events.get('memory_select')).toMatchObject({ value: { input: { policy: { maxCandidates: 1 }, questionBindings: payload.selection.questionBindings },
    output: { injectedIds: [], dropped: payload.dropped, selection: { judgedIds: ['r'], selectedIds: ['r'] } } } })
  expect(events.get('memory_retrieval')).toMatchObject({ value: { output: { excludedRecords: payload.excludedRecords } } })
  expect(JSON.stringify([...events])).not.toContain('private-')
  events.clear()
  await service.recordHybridRecall(agent, input('peer'))
  expect(events.size).toBe(0)
  fail = true
  await expect(service.recordHybridRecall(agent, input('owner'))).rejects.toThrow('rollback')
  expect(events.size).toBe(0)
  controller.invalidate()
  expect(checks.every(check => !check())).toBe(true)
})

it('preserves verified comparison stops and probabilities without copying the request', async () => {
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'dsh-comparison-observation-'))
  const backend = new JsonStorageBackend(root)
  try {
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('owner'))
    const rows: object[] = []
    ctx.provide('sessionNativeMonitor', { captureObservationEvidence(source: object, kind: string, build: () => object, current: () => boolean) {
      if (source === session && current()) rows.push({ kind, ...build() })
    } } as never)
    const store = await openConflictStore(backend)
    try {
      const journal = observedJournal(ctx, session, store, { recordSeq: 4 }, () => true)
      const key = await journal.prepare('private-identity', { query: 'private-request' }, ['scope'])
      if (!key) throw new Error('missing journal key')
      expect(await journal.stop(key, 'timeout')).toBe(true)
      expect(await journal.stop(key, 'timeout')).toBe(false)
      const next = await journal.prepare('private-next', { query: 'private-request' }, ['scope'])
      if (!next) throw new Error('missing second key')
      const choice = { choice: 'comparable', probabilities: { comparable: 1, complementary: 0, independent: 0, unknown: 0 } }
      expect(await journal.settle(next, { scope: 0.92 }, choice)).toBe(true)
      expect(rows).toHaveLength(4)
      expect(rows[0]).toMatchObject({ kind: 'memory_comparison', metadata: { recordSeq: 4, comparisonKey: key },
        input: { identity: expect.stringMatching(/^[0-9a-f]{64}$/u), keys: ['scope'] }, output: { status: 'prepared' } })
      expect(rows[1]).toMatchObject({ output: { status: 'prepared', stop: { reason: 'timeout', completedCount: null, failedKey: null } } })
      expect(rows[3]).toMatchObject({ metadata: { comparisonKey: next }, output: { status: 'settled', probabilities: { scope: 0.92 }, selection: choice } })
      expect(JSON.stringify(rows)).not.toContain('private-')
    } finally { await store.close() }
  } finally {
    await backend.close()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('attaches the exact SQLite commit to the native rebuild and distinguishes revoked read tickets', async () => {
  const ctx = new Context()
  const root = await mkdtemp(join(tmpdir(), 'dsh-index-observation-'))
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt, { personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: false })
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.llm.registerAdapter(['recording'], new MockAdapter([]))
    await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'jev-test' })
    const rows: object[] = []
    ctx.provide('sessionNativeMonitor', { captureObservationEvidence(_: object, kind: string, build: () => object, current: () => boolean) {
      if (current()) rows.push({ kind, ...build() })
    } } as never)
    ctx.provide('continuumTextRanker', {
      untaggedLimit: 0, async rank() { return [] }, async rankStored() {}, async fuse() {},
      async indexDocument() {
        return { algorithmVersion: 'bm25-rrf-v1', unicodeVersion: '15.1.0', regexVersion: '2026.12.2',
          lengths: { 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1 },
          postings: [{ order: 2, term: 'red green', tf: 1, spans: [{ start: 0, end: 9 }] }], complete: true, unexamined: [] }
      },
    } as never)
    const accessPolicy = { version: 'p1', expiresAt: Date.now() + 60000, index: true, recall: true, readback: false, sendToJev: false }
    await ctx.plugin(ContinuumMemory, { enabled: true, mode: 'active', admission: 'explicit', scopes: ['private-scope'],
      candidatePool: 'hybrid', sharing: 'session', accessPolicy, userPartition: 'private-user', indexPath: join(root, 'index.sqlite'),
      maxCandidates: 8, maxPool: 16, maxRerankCandidates: 8, maxExcerptBytes: 2048, maxTotalBytes: 8192, trace: true })
    const agent = await ctx.agentLoop.create(SessionId('owner'), { provider: 'recording', model: 'recording' })
    const source = agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: 'red green' }] }), { surfaceOp: 'append' })
    const service = ctx.continuumMemory
    service.create(agent, { id: MemoryId('record-a'), kind: 'fact', scope: 'private-scope', content: 'red green',
      sourceRefs: [{ sessionId: agent.session.id, eventSeq: source.seq }] })
    await service.whenSettled(agent)
    const rebuilt = agent.session.snapshotEvents().find(event => event.type === 'continuum/memory-index-rebuilt')
    expect(rebuilt).toBeDefined()
    expect(rows).toContainEqual(expect.objectContaining({ kind: 'index_commit', metadata: expect.objectContaining({ indexSeq: rebuilt?.seq }),
      output: { indexCommit: { recordId: 'record-a', revision: 1, snapshotVersion: 1, deduplicated: false } } }))
    expect(rows).toContainEqual(expect.objectContaining({ kind: 'memory_access', input: expect.objectContaining({ operation: 'index',
      sharing: 'session', accessPolicy }), output: expect.objectContaining({ allowed: true }) }))
    const controller = service.controller(agent)
    const ticket = controller.beginRead({ scopes: ['private-scope'] })!
    controller.invalidate()
    expect(await service.beginHybridRecall(agent, ticket, 'private-query', 1, 1, new AbortController().signal)).toBeUndefined()
    expect(rows.at(-1)).toMatchObject({ kind: 'memory_access', input: { operation: 'recall' },
      output: { allowed: false, generation: ticket.generation, denialReason: 'invalid-ticket-or-empty-scope' } })
    expect(JSON.stringify(rows)).not.toMatch(/red green|private-/u)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
