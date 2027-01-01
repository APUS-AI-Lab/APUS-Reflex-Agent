import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import AgentRegistry, { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionLogOffset, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { mkdtemp, readdir, rm, readFile, writeFile, copyFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { JsonStorageBackend } from '../../../storage/storage-json/src/index.ts'
import { comparisonOptions, type ComparisonInput, type ComparisonResult } from '../src/conflict.ts'
import { thresholdEvidence, workVotes } from './threshold-evidence.ts'
import Jev from '../../../experimental/apus-dsh-jev-plugin/src/index.ts'
import ContinuumMemory, { type ContinuumConfig } from '../src/service.ts'
import { MemoryId, type MemoryAttachmentDerivation, type MemorySourceRef } from '../src/records.ts'
import { MemoryRecordIndex } from '../src/memory-index.ts'
import { ContinuumMemoryIndexStore } from '../src/bm25-store.ts'
import type {
  CandidateGroups, DocumentContribution, FusionResult, HybridDraft, L1GateEvidence, SnapshotSelector,
} from '../src/bm25-types.ts'
import type { ContinuumHybridTextRanker, L1RankedRecord } from '../src/l1.ts'
import type {
  ContinuumAdmittedMemory, ContinuumAdmissionCandidate, ContinuumMemoryAdmission, ContinuumMemoryAdmitter,
  ContinuumMemorySelection, ContinuumMemorySelector,
} from '../src/context.ts'

const ALGORITHM = { algorithmVersion: 'bm25-rrf-v1', unicodeVersion: '15.1.0', regexVersion: '2026.12.2' }
const contribution: DocumentContribution = {
  ...ALGORITHM, lengths: { 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1 },
  postings: [{ order: 2, term: 'red green', tf: 1, spans: [{ start: 0, end: 9 }] }],
  complete: true, unexamined: [],
}

class TestRanker extends Service implements ContinuumHybridTextRanker {
  readonly untaggedLimit = 0
  constructor(ctx: Context, private readonly gate: Promise<void>, private readonly fail: boolean) {
    super(ctx, 'continuumTextRanker')
  }
  async rank(): Promise<readonly L1RankedRecord[]> { return [] }
  async indexDocument(): Promise<DocumentContribution> {
    await this.gate
    if (this.fail) throw new Error('tokenization failed')
    if (this.incompleteNext) {
      this.incompleteNext = false
      return { ...contribution, ...this.algorithm, complete: false, unexamined: [{ start: 1, end: 9, reason: 'max-grams' }] }
    }
    return { ...contribution, ...this.algorithm }
  }
  async rankStored(selector: SnapshotSelector, _query: string, groups: CandidateGroups): Promise<HybridDraft> {
    this.storedCalls.push({ selector, groups })
    if (this.empty) {
      return {
        snapshotVersion: selector.snapshotVersion ?? 1,
        directRoutes: (['2', '3', '4', '5', '6', '7', '8'] as const).map(routeId => ({ routeId, rows: [] })),
        metadataRoute: { routeId: 'metadata', rows: [] },
        ...(groups.l1 === undefined ? {} : { l1Route: { routeId: 'l1' as const, rows: [] } }),
        candidateKeys: [], unranked: [], budgetDrops: this.budgetDrops, unsettled: this.unsettled ? [{ reason: 'max-posting-rows' }] : [],
      }
    }
    const rows = [
      {
        key: { recordId: 'record-a', revision: 1 }, score: 2, rank: 1,
        matchedTerms: ['red green'], sourceSpans: [{ start: 0, end: 9 }],
      },
      {
        key: { recordId: 'record-b', revision: 1 }, score: 1, rank: 2,
        matchedTerms: ['red green'], sourceSpans: [{ start: 0, end: 9 }],
      },
    ]
    return {
      snapshotVersion: selector.snapshotVersion ?? 1,
      directRoutes: (['2', '3', '4', '5', '6', '7', '8'] as const).map(routeId => ({
        routeId, rows: routeId === '2' ? rows : [],
      })),
      metadataRoute: { routeId: 'metadata', rows },
      ...(groups.l1 === undefined ? {} : { l1Route: { routeId: 'l1' as const,
        rows: rows.map(row => ({ ...row, routeContributions: { l1: 1 / 61 } })) } }),
      candidateKeys: [{ recordId: 'record-a', revision: 1 }, { recordId: 'record-b', revision: 1 }],
      unranked: [], budgetDrops: this.budgetDrops, unsettled: this.unsettled ? [{ reason: 'max-posting-rows' }] : [],
    }
  }
  readonly storedCalls: { readonly selector: SnapshotSelector; readonly groups: CandidateGroups }[] = []
  budgetDrops: HybridDraft['budgetDrops'] = []
  fuseCalls = 0
  empty = false
  unsettled = false
  incompleteNext = false
  algorithm = ALGORITHM
  async fuse(): Promise<FusionResult> {
    this.fuseCalls += 1
    if (this.empty) return { fusedCases: [], unranked: [] }
    return {
      fusedCases: [{
        recordId: 'record-a', revision: 1, fusedRank: 1, fusedScore: 0.75,
        routeContributions: { 2: 0.75 }, matchSpan: { start: 0, end: 9 },
      }, {
        recordId: 'record-b', revision: 1, fusedRank: 2, fusedScore: 0.5,
        routeContributions: { 2: 0.5 }, matchSpan: { start: 0, end: 9 },
      }],
      unranked: [],
    }
  }
}

class TestAdmitter extends Service implements ContinuumMemoryAdmitter {
  executionCalls = 0
  constructor(ctx: Context) { super(ctx, 'continuumMemoryAdmitter') }
  async admit(): Promise<ContinuumMemoryAdmission> { return { admitted: [] } }
  async classifyStoredMessage(_agent: Agent, candidate: ContinuumAdmissionCandidate): Promise<ContinuumAdmittedMemory> {
    return { id: candidate.id, tags: ['preference'], taxonomy: { version: 'taxonomy-1', sha256: 'a'.repeat(64) } }
  }
  async judgeExecution(
    _agent: Agent, input: { readonly candidates: readonly ContinuumAdmissionCandidate[] },
  ): Promise<ContinuumAdmittedMemory[]> {
    this.executionCalls += 1
    return input.candidates.map(candidate => ({ id: candidate.id, tags: ['preference'], taxonomy: { version: 'taxonomy-1', sha256: 'a'.repeat(64) } }))
  }
}

class TestSelector extends Service implements ContinuumMemorySelector {
  constructor(ctx: Context) { super(ctx, 'continuumMemorySelector') }
  calls = 0
  declare assessCoverage?: NonNullable<ContinuumMemorySelector['assessCoverage']>
  scoredBatches = 0
  readonly comparisons: ComparisonInput[] = []
  async compareEvidence(_agent: Agent, input: ComparisonInput): Promise<ComparisonResult> {
    this.comparisons.push(input)
    const choice = { scope: 'comparable', relation: 'update', use: 'right' }[input.step]
    const probabilities = Object.fromEntries(comparisonOptions[input.step].map(key => [key, Number(key === choice)]))
    if (!await input.prepare({ step: input.step }, [input.step])) return { kind: 'unknown', reason: 'missing receipt' }
    return { kind: 'answered', choice, confidence: 1, probabilities }
  }
  beforeReturn: (() => void) | undefined
  gateEvidence: L1GateEvidence | undefined
  receivedK1: number | undefined
  runtimeConfiguration() {
    return {
      mode: 'active' as const, selection: 'rank' as const, minRelevance: 0,
      taxonomy: { version: 'taxonomy-1', sha256: 'a'.repeat(64) },
    }
  }
  async select(_agent: Agent, input: Parameters<ContinuumMemorySelector['select']>[1]): Promise<ContinuumMemorySelection> {
    this.calls += 1
    this.receivedK1 = input.limits?.maxRerankCandidates
    const expanded = await input.expandL1?.({ taxonomy: this.runtimeConfiguration().taxonomy, tags: ['preference'] })
    this.gateEvidence = expanded?.gateEvidence
    const ids = (expanded?.candidates ?? input.candidates).map(candidate => candidate.id)
    if (ids.length > 0) this.scoredBatches += 1
    this.beforeReturn?.()
    const evidence = thresholdEvidence(ids)
    return {
      mode: 'active', selectedIds: ids, baselineIds: ids, outcome: 'jev',
      evaluation: { ...evidence, rankedIds: ids, policy: { selection: 'rank', minRelevance: 0 } },
    }
  }
}

const contexts: Context[] = []
const readers: ContinuumMemoryIndexStore[] = []
const roots: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(readers.splice(0).map(store => store.close(50)))
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  vi.restoreAllMocks()
})

async function harness(
  gate: Promise<void>, fail = false, admission: 'explicit' | 'user-message' = 'explicit', withTags = false,
  reopen?: {
    readonly indexPath?: string
    readonly persistenceRoot?: string
    readonly sessionId: string
    readonly seed?: readonly SessionEvent[]
    readonly limits?: {
      readonly maxCandidates: number
      readonly maxPool: number
      readonly maxRerankCandidates: number
    }
    readonly algorithm?: typeof ALGORITHM
    readonly executionAdmission?: 'verified'
    readonly online?: 'lexical' | 'hybrid'
    readonly windowSlots?: number
    readonly windowBytes?: number
    readonly maxPendingWrites?: number
    readonly accessPolicy?: ContinuumConfig['accessPolicy']
    readonly withTool?: boolean
    readonly withLookup?: boolean
    readonly workContext?: ContinuumConfig['workContext']
    readonly vote?: Parameters<typeof workVotes>[0]
    readonly sharing?: 'scoped' | 'session'
    readonly sessionIndexPool?: { maxOpen: number; maxWriters: number; maxReaders: number }
    readonly projectGrant?: string
    readonly coverage?: boolean
    readonly evidencePlan?: Pick<NonNullable<ContinuumConfig['evidencePlan']>, 'mode' | 'groupedEvidence' | 'scanRefs' | 'pageRows' | 'maxRetainedRefs'>
    readonly compare?: true | 'query'
    readonly recovery?: {
      readonly manifestPath: string
      readonly manifestSha256: string
      readonly indexPath: string
    }
  },
) {
  const root = reopen?.indexPath !== undefined && reopen.persistenceRoot !== undefined
    ? undefined : await mkdtemp(join(tmpdir(), 'dsh-continuum-hybrid-write-'))
  if (root !== undefined) roots.push(root)
  const indexPath = reopen?.indexPath ?? join(root as string, 'index.sqlite')
  const persistenceRoot = reopen?.persistenceRoot ?? join(root as string, 'sessions')
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root: persistenceRoot, compression: 'none' })
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: false })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter([
    ...(reopen?.withLookup ? [toolCallResponse('lookup-1', 'memory_search', { query: 'red green setting' })] : []),
    ...(reopen?.withTool ? [toolCallResponse('tool-1', 'check', {})] : []), textResponse('first answer'), textResponse('second answer'),
  ])
  ctx.llm.registerAdapter(['recording'], adapter)
  if (reopen?.withTool) ctx.tools.register(defineContentToolFixture({
    name: 'check', description: 'Check the local calendar.', parameters: {},
    async execute() { return [{ type: 'text' as const, text: 'tool confirmation' }] },
  }))
  await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'jev-test' })
  const ranker = new TestRanker(reopen?.online === 'lexical' ? ctx.isolate('continuumTextRanker') : ctx, gate, fail)
  ranker.algorithm = reopen?.algorithm ?? ALGORITHM
  if (withTags) await ctx.plugin(TestAdmitter)
  let selector!: TestSelector
  await ctx.plugin({ name: 'test-selector', apply: (ctx) => { selector = new TestSelector(ctx) } })
  const mounted: ContinuumMemorySelector = selector
  if (reopen?.withLookup) mounted.direct = async (_, text) => [{ text, purposes: ['fact'] }]
  if (reopen?.vote) mounted.judgeWork = workVotes(reopen.vote)
  if (reopen?.compare) {
    const backend = new JsonStorageBackend(join(persistenceRoot, 'comparison-store'))
    ctx.provide('storage.backend.json', backend)
    ctx.effect(() => () => backend.close())
  }
  const plugin = await ctx.plugin(ContinuumMemory, {
    ...(reopen?.workContext ? { workContext: reopen.workContext } : {}),
    ...(reopen?.online ? { historyRetainTokens: 1 } : {}),
    ...(reopen?.windowSlots ? { historyReplayConcurrency: reopen.windowSlots } : {}),
    ...(reopen?.windowBytes ? { historyReplayOverlapBytes: reopen.windowBytes } : {}),
    ...(reopen?.accessPolicy ? { accessPolicy: reopen.accessPolicy } : {}),
    ...(reopen?.maxPendingWrites ? { maxPendingWrites: reopen.maxPendingWrites } : {}),
    ...(reopen?.evidencePlan ? { evidencePlan: reopen.evidencePlan } : {}),
    ...(reopen?.coverage ? { evidenceCoverageMode: 'active' as const, historyRetainTokens: 1 } : {}),
    ...(reopen?.compare ? { conflict: { queryMode: 'active' as const, writeMode: reopen.compare === 'query' ? 'off' as const : 'active' as const, singleWriter: true,
      calibrationVersion: 'test', minChoiceConfidence: 0.8, comparisonTimeoutMs: 5000 } } : {}),
    enabled: true, mode: 'active', admission, executionAdmission: reopen?.executionAdmission ?? 'off', scopes: ['workspace'],
    candidatePool: reopen?.online ?? 'hybrid', userPartition: 'user-a', indexPath,
    ...(reopen?.sessionIndexPool ? { sessionIndexPool: reopen.sessionIndexPool } : {}),
    ...(reopen?.sharing ? { sharing: reopen.sharing, projectGrant: reopen.projectGrant } : {}),
    maxCandidates: reopen?.limits?.maxCandidates ?? 8,
    maxPool: reopen?.limits?.maxPool ?? 16,
    maxRerankCandidates: reopen?.limits?.maxRerankCandidates ?? 8,
    maxExcerptBytes: 2048, maxTotalBytes: 8192, trace: true,
    ...(reopen?.recovery === undefined ? {} : {
      recoveryManifestPath: reopen.recovery.manifestPath,
      recoveryManifestSha256: reopen.recovery.manifestSha256,
      recoveryIndexPath: reopen.recovery.indexPath,
    }),
  })
  const sessionId = SessionId(reopen?.sessionId ?? 'hybrid-write')
  const agent = reopen?.seed === undefined
    ? await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
    : (await ctx.agents.create({
      sessionId, agentOptions: { provider: 'recording', model: 'recording' }, seed: reopen.seed,
      meta: { isSeeded: true }, inheritedEventCount: SessionLogOffset(reopen.seed.length),
    })).agent
  return { ctx, agent, adapter, service: ctx.continuumMemory, indexPath, persistenceRoot, ranker, selector, plugin }
}

async function readSnapshot(path: string, algorithm = ALGORITHM) {
  const reader = new ContinuumMemoryIndexStore({ userPartition: 'user-a', algorithm, path })
  readers.push(reader)
  await reader.open()
  return reader.readSnapshot(['workspace'])
}

function sourceMessage(agent: Awaited<ReturnType<typeof harness>>['agent']) {
  return agent.session.append('user/message', createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text: 'red green' }],
  }), { surfaceOp: 'append' })
}

const attachmentId = brandString<MemoryAttachmentDerivation['attachmentId']>(`sha256:${'a'.repeat(64)}`)

function fileSource(agent: Awaited<ReturnType<typeof harness>>['agent']) {
  return agent.session.append('user/message', createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'file', attachment: { attachmentId, name: 'data.json', bytes: 3 } }],
  }), { surfaceOp: 'append' })
}

function derivation(
  source: MemorySourceRef,
  status: MemoryAttachmentDerivation['verification']['status'],
  bytes = 3,
  text = 'item settled',
): MemoryAttachmentDerivation {
  return {
    source, attachmentId, mediaType: 'application/json', bytes, sha256: 'a'.repeat(64), text,
    producer: { tool: 'json-reader', version: '1' }, generatedAt: 10,
    verification: { status, checkedAt: 9 },
  }
}

describe('hybrid create indexing', () => {
  it('does not send an incomplete snapshot to the direct fallback', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, { sessionId: 'unsettled', coverage: true })
    const source = sourceMessage(h.agent)
    h.service.create(h.agent, { id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content: 'red green alpha',
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }] })
    await h.service.whenSettled(h.agent)
    h.ranker.unsettled = true
    h.selector.select = async () => { throw new Error('An incomplete draft reached the selector') }
    const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'red green' }] })]
    const step = await agentEvents(h.ctx, h.agent).waterfall('agent/pre-step', {
      messages, turn: 2, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages }))
    expect(step).toEqual({ kind: 'enter', messages })
  })

  it('retains a checked original excerpt when classification returns no categories and fusion is skipped', async () => {
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'coverage-empty-route', coverage: true, sharing: 'session', executionAdmission: 'verified',
    })
    h.ranker.empty = true
    h.selector.assessCoverage = (_, rows) => ({ missing: [], order: rows.map(row => row.id), notes: new Map() })
    h.selector.select = async (_, input) => {
      const hits = input.candidates.filter(candidate => candidate.score > 0).map(candidate => candidate.id)
      return { mode: 'active', outcome: 'jev', selectedIds: hits, baselineIds: hits, evaluation: thresholdEvidence(hits) }
    }
    const { session } = h.agent
    const boundary = session.append('turn/start', { turn: 1 })
    await h.service.admitReplayedHistory(h.agent, { replayId: 'empty-route', afterSeq: boundary.seq }, async () => {
      session.append('step/start', { turn: 1, step: 1 })
      sourceMessage(h.agent)
      session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
        content: [{ type: 'text', text: `Garden designs\n${'x'.repeat(1700)}\n4. Maple grove\n${'z'.repeat(1000)}` }],
        source: { provider: 'fixture', model: 'history' },
      }) }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    })
    await h.service.whenSettled(h.agent)
    session.append('turn/start', { turn: 2 })
    const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'What was the 4th garden design?' }] })
    const result = await agentEvents(h.ctx, h.agent).waterfall('agent/pre-step', {
      messages: [user], turn: 2, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [user] }))
    expect(JSON.stringify(result)).toContain('4. Maple grove')
  })

  it('rebuilds a missing settled source and classification on replay without a new judgement', async () => {
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'coverage-replay', coverage: true, sharing: 'session',
    })
    const { session } = h.agent
    const boundary = session.append('turn/start', { turn: 1 })
    const scope = { replayId: 'coverage-replay', afterSeq: boundary.seq }
    await h.service.admitReplayedHistory(h.agent, scope, async () => { sourceMessage(h.agent) })
    await h.service.whenSettled(h.agent)
    const admissions = () => session.snapshotEvents().filter(event => event.type === 'continuum/memory-admission').length
    const before = admissions()
    const db = new DatabaseSync(h.indexPath)
    try {
      const sources = () => db.prepare('SELECT * FROM bm25_sources').all()
      const tags = () => db.prepare('SELECT * FROM bm25_tags').all()
      expect(sources()).toHaveLength(1)
      expect(tags()).toHaveLength(1)
      db.exec('DELETE FROM bm25_sources; DELETE FROM bm25_tags')
      await h.service.admitReplayedHistory(h.agent, scope)
      await h.service.whenSettled(h.agent)
      expect(sources()).toHaveLength(1)
      expect(tags()).toHaveLength(1)
      expect(admissions()).toBe(before)
    } finally { db.close() }
  })

  it('offers a same-taxonomy source with no lexical hits for judgement in the same snapshot', async () => {
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'coverage-tags', coverage: true, sharing: 'session',
    })
    h.ranker.empty = true
    h.selector.assessCoverage = (_, rows) => ({ missing: rows.length ? [] : ['ingredients'], order: rows.map(row => row.id), notes: new Map() })
    const source = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'I grow basil and mint.' }] })
    h.agent.session.append('user/message', source, { surfaceOp: 'append' })
    await Promise.resolve()
    await h.service.whenSettled(h.agent)
    expect(h.agent.session.snapshotEvents().some(event => event.type === 'continuum/memory-index-rebuilt')).toBe(true)
    h.agent.session.append('request/context', { provider: 'recording', model: 'recording', contextWindow: 1 })
    h.agent.session.append('turn/start', { turn: 2 })
    const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Suggest homegrown ingredients.' }] })
    const result = await agentEvents(h.ctx, h.agent).waterfall('agent/pre-step', {
      messages: [user], turn: 2, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [user] }))
    expect(JSON.stringify(result)).toContain('I grow basil and mint.')
    expect(h.selector.scoredBatches).toBe(1)
  })

  it.each(['fact', 'collection', 'assistant', 'other taxonomy', 'unmatched', 'reject'] as const)(
    'offers a category-only original alongside a full lexical page without preselecting it (%s)', async (mode) => {
      const h = await harness(Promise.resolve(), false, 'user-message', true, {
        sessionId: 'independent-category', coverage: true, sharing: 'session', executionAdmission: 'verified',
        limits: { maxCandidates: 2, maxRerankCandidates: 2, maxPool: 8 },
        evidencePlan: { mode: 'active', groupedEvidence: true, scanRefs: 2, pageRows: 2, maxRetainedRefs: 8 },
      })
      const selector: ContinuumMemorySelector = h.selector
      const settings = h.selector.runtimeConfiguration()
      selector.runtimeConfiguration = () => ({ ...settings, evidenceSelection: true })
      selector.direct = async (_, text) => [{ text, purposes: [mode === 'collection' ? 'collection' : 'fact'] }]
      h.selector.assessCoverage = (_, rows) => ({ missing: [], order: rows.map(row => row.id), notes: new Map() })
      const wanted = 'I finished a triathlon in spring.'
      for (const id of ['record-a', 'record-b']) {
        const source = sourceMessage(h.agent)
        h.service.create(h.agent, { id: MemoryId(id), kind: 'fact', scope: 'workspace', content: `red green ${id}`,
          sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }] })
      }
      if (mode === 'assistant') {
        const { session } = h.agent
        session.append('turn/start', { turn: 1 })
        session.append('step/start', { turn: 1, step: 1 })
        session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
          content: [{ type: 'text', text: wanted }], source: { provider: 'fixture', model: 'history' },
        }) }, { surfaceOp: 'append' })
        session.append('step/end', { turn: 1, step: 1 })
        session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      } else h.agent.session.append('user/message', createUserMessage({ source: { kind: 'user' },
        content: [{ type: 'text', text: wanted }] }), { surfaceOp: 'append' })
      await Promise.resolve()
      await h.service.whenSettled(h.agent)
      const offered: string[] = []
      h.selector.select = async (_, input) => {
        const expanded = await input.expandL1?.({ taxonomy: mode === 'other taxonomy'
          ? { ...settings.taxonomy, sha256: 'b'.repeat(64) } : settings.taxonomy,
        tags: [mode === 'unmatched' ? 'procedure' : 'preference'] })
        const rows = expanded?.candidates ?? input.candidates
        offered.push(...rows.map(row => row.excerpt))
        const ids = rows.filter(row => row.excerpt === wanted && mode !== 'reject').map(row => row.id)
        return { mode: 'active', outcome: 'jev', baselineIds: rows.map(row => row.id), selectedIds: ids,
          evaluation: thresholdEvidence(ids) }
      }
      h.agent.session.append('request/context', { provider: 'recording', model: 'recording', contextWindow: 1 })
      h.agent.session.append('turn/start', { turn: 2 })
      const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'red green' }] })]
      const result = await agentEvents(h.ctx, h.agent).waterfall('agent/pre-step', {
        messages, turn: 2, step: 1, signal: new AbortController().signal,
      }, () => Promise.resolve({ kind: 'enter' as const, messages }))
      expect(offered.filter(text => text.startsWith('red green')).length).toBeGreaterThanOrEqual(2)
      expect(offered.filter(text => text === wanted)).toHaveLength(mode === 'other taxonomy' || mode === 'unmatched' ? 0 : 1)
      expect(JSON.stringify(result).includes(wanted)).toBe(['fact', 'collection', 'assistant'].includes(mode))
    })

  it('does not cold-build the legacy lexical map and preserves the read user identity', async () => {
    const rebuild = vi.spyOn(MemoryRecordIndex.prototype, 'rebuild')
    const h = await harness(Promise.resolve())
    const source = sourceMessage(h.agent)
    h.service.create(h.agent, {
      id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content: 'red green',
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }],
    })
    await h.service.whenSettled(h.agent)
    expect(rebuild).not.toHaveBeenCalled()
    const ticket = h.service.controller(h.agent).beginRead({ userPartition: 'user-a', scopes: ['workspace'] })
    expect(ticket?.principal.userPartition).toBe('user-a')
  })

  it('reopens the existing SQLite snapshot instead of restarting its version', async () => {
    vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', 'true')
    const first = await harness(Promise.resolve())
    const firstSource = sourceMessage(first.agent)
    first.service.create(first.agent, {
      id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content: 'red green',
      sourceRefs: [{ sessionId: first.agent.session.id, eventSeq: firstSource.seq }],
    })
    await first.service.whenSettled(first.agent)
    await first.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(first.ctx), 1)

    const second = await harness(Promise.resolve(), false, 'explicit', false, {
      indexPath: first.indexPath, sessionId: 'hybrid-write-reopened',
    })
    const secondSource = sourceMessage(second.agent)
    second.service.create(second.agent, {
      id: MemoryId('record-b'), kind: 'fact', scope: 'workspace', content: 'blue green',
      sourceRefs: [{ sessionId: second.agent.session.id, eventSeq: secondSource.seq }],
    })
    await second.service.whenSettled(second.agent)
    const snapshot = await readSnapshot(first.indexPath)
    expect(snapshot.snapshotVersion).toBe(2)
    expect(snapshot.documents.map(document => document.key.recordId).sort()).toEqual(['record-a', 'record-b'])
  })

  it('keeps isolated pool writes independent under a SQLite lock and reopens each exact snapshot', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'pool-a', sharing: 'session', sessionIndexPool: { maxOpen: 2, maxWriters: 2, maxReaders: 1 },
    })
    const b = await h.ctx.agentLoop.create(SessionId('pool-b'), { provider: 'recording', model: 'recording' })
    const add = (agent: Agent, id: string) => {
      const source = sourceMessage(agent)
      h.service.create(agent, {
        id: MemoryId(id), kind: 'fact', scope: 'workspace', content: 'red green',
        sourceRefs: [{ sessionId: agent.session.id, eventSeq: source.seq }],
      })
      return h.service.whenSettled(agent)
    }
    const draft = (agent: Agent) => h.service.beginHybridRecall(agent,
      h.service.controller(agent).beginRead({ scopes: ['workspace'] })!, 'red green', 1, 1, new AbortController().signal)
    await add(h.agent, 'record-a')
    const first = await draft(h.agent)
    expect(first?.activeRecords).toBe(1)
    const path = first!.request.selector.indexPath
    expect(path).not.toBe(h.indexPath)
    const lock = new DatabaseSync(path)
    let blocked: Promise<unknown> | undefined
    try {
      lock.exec('BEGIN IMMEDIATE')
      blocked = add(h.agent, 'second-a')
      await add(b, 'record-b')
      const other = await draft(b)
      expect(other?.activeRecords).toBe(1)
      expect(other?.request.selector.indexPath).not.toBe(path)
      expect(other?.request.selector.snapshotVersion).toBe(1)
      expect(h.agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-index-rebuilt')).toHaveLength(1)
    } finally {
      lock.close()
      await blocked
    }
    const updated = await draft(h.agent)
    expect(updated?.request.selector.snapshotVersion).toBe(2)
    expect(updated?.activeRecords).toBe(2)
    const c = await h.ctx.agentLoop.create(SessionId('pool-c'), { provider: 'recording', model: 'recording' })
    await add(c, 'third-c')
    const reopened = await draft(b)
    expect(reopened?.request.selector.snapshotVersion).toBe(1)
    expect(reopened?.activeRecords).toBe(1)
    expect((await draft(h.agent))?.request.selector.indexPath).toBe(path)
  })

  it('commits two ordered records per isolated session across 32 concurrent writers', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'writer-0', sharing: 'session', sessionIndexPool: { maxOpen: 32, maxWriters: 32, maxReaders: 4 },
    })
    const peers = await Promise.all(Array.from({ length: 31 }, (_, i) => h.ctx.agentLoop.create(
      SessionId(`writer-${i + 1}`), { provider: 'recording', model: 'recording' },
    )))
    const agents = [h.agent, ...peers]
    await Promise.all(agents.map(async (agent) => {
      for (const id of ['first', 'second']) {
        const source = sourceMessage(agent)
        h.service.create(agent, {
          id: MemoryId(id), kind: 'fact', scope: 'workspace', content: 'red green',
          sourceRefs: [{ sessionId: agent.session.id, eventSeq: source.seq }],
        })
      }
      await h.service.whenSettled(agent)
      const applied = agent.session.snapshotEvents().flatMap(event => event.type === 'continuum/memory-index-rebuilt'
        ? (event.data.appliedRecords ?? []).map(key => key.recordId) : [])
      expect(applied).toEqual(['first', 'second'])
    }))
    await h.plugin.dispose()
    const dir = `${h.indexPath}.sessions`
    const files = (await readdir(dir)).filter(file => file.endsWith('.sqlite'))
    expect(files).toHaveLength(32)
    const owners = new Set<string>()
    for (const file of files) {
      const db = new DatabaseSync(join(dir, file), { readOnly: true })
      try {
        const rows = db.prepare('SELECT session_id, record_id FROM bm25_sources ORDER BY event_seq').all()
        expect(rows.map(row => row['record_id'])).toEqual(['first', 'second'])
        expect(rows[0]?.['session_id']).toBe(rows[1]?.['session_id'])
        owners.add(String(rows[0]?.['session_id']))
      } finally { db.close() }
    }
    expect(owners).toEqual(new Set(agents.map(agent => String(agent.session.id))))
  })

  it('isolates the same SQLite index at startup without a cross-session grant', async () => {
    vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', undefined)
    const writer = await harness(Promise.resolve(), false, 'explicit', false, { sessionId: 'local-writer', sharing: 'scoped' })
    const event = sourceMessage(writer.agent)
    const created = writer.service.create(writer.agent, {
      id: MemoryId('local-ink'), kind: 'fact', scope: 'workspace', content: 'red green',
      sourceRefs: [{ sessionId: writer.agent.session.id, eventSeq: event.seq }],
    })
    await writer.service.whenSettled(writer.agent)
    const keys = [{ recordId: String(created.id), revision: 1 }]
    const signal = new AbortController().signal
    expect((await writer.service.resolveRecordKeys(writer.agent, keys, signal))[0]?.record?.content).toBe('red green')
    expect(await writer.ctx.sessions.flush(writer.agent.session)).toBe(true)
    await writer.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(writer.ctx), 1)
    const reader = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'isolated-reader', indexPath: writer.indexPath, persistenceRoot: writer.persistenceRoot, sharing: 'scoped',
    })
    expect((await reader.service.resolveRecordKeys(reader.agent, keys, signal))[0]?.record).toBeUndefined()
    const ticket = reader.service.controller(reader.agent).beginRead({ scopes: ['workspace'] })!
    const draft = await reader.service.beginHybridRecall(reader.agent, ticket, 'red green', 1, 1, signal)
    expect(draft?.activeRecords).toBe(0)
    expect(draft?.candidates).toEqual([])
  })

  it('resolves a record from a closed source Session without substituting another revision', async () => {
    vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', 'true')
    const first = await harness(Promise.resolve())
    const source = sourceMessage(first.agent)
    const created = first.service.create(first.agent, {
      id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content: 'red green',
      sourceRefs: [{ sessionId: first.agent.session.id, eventSeq: source.seq }],
    })
    await first.service.whenSettled(first.agent)
    expect(await first.ctx.sessions.flush(first.agent.session)).toBe(true)
    await first.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(first.ctx), 1)

    const second = await harness(Promise.resolve(), false, 'explicit', false, {
      indexPath: first.indexPath, persistenceRoot: first.persistenceRoot, sessionId: 'hybrid-write-reader',
    })
    const [resolved, missing] = await second.service.resolveRecordKeys(second.agent, [
      { recordId: created.id, revision: 1 }, { recordId: created.id, revision: 99 },
    ], new AbortController().signal)
    expect(resolved?.record?.content).toBe('red green')
    expect(resolved?.record?.sourceRefs).toEqual(created.sourceRefs)
    expect(missing?.record).toBeUndefined()
    expect(missing?.unresolved).toBeDefined()
  })

  it.each([false, true])('keeps the shared index and its grants on cold readback (session pool: %s)', async (pooled) => {
    vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', 'true')
    const pool = pooled ? { sessionIndexPool: { maxOpen: 2, maxWriters: 2, maxReaders: 1 } } : {}
    const first = await harness(Promise.resolve(), false, 'explicit', false, {
      ...pool, sessionId: 'scope-writer', sharing: 'scoped', projectGrant: 'project-1',
    })
    for (const [id, text] of [['record-a', 'I prefer red green ink.'], ['record-b', 'Pretend I prefer red green ink.'],
      ['record-c', 'This project uses red green tags.']] as const) {
      const event = first.agent.session.append('user/message', createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text }],
      }), { surfaceOp: 'append' })
      first.service.create(first.agent, {
        id: MemoryId(id), kind: 'fact', scope: 'workspace', content: text,
        sourceRefs: [{ sessionId: first.agent.session.id, eventSeq: event.seq }],
      })
    }
    await first.service.whenSettled(first.agent)
    expect(await first.ctx.sessions.flush(first.agent.session)).toBe(true)
    await first.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(first.ctx), 1)
    for (const [id, sharing, project, expected] of [
      ['current', 'scoped', 'project-1', ['record-a', 'record-c']],
      ['unrelated', 'scoped', 'project-2', ['record-a']],
      ['isolated', 'session', 'project-1', []],
    ] as const) {
      const h = await harness(Promise.resolve(), false, 'explicit', false, {
        ...pool, sessionId: id, sharing, projectGrant: project, indexPath: first.indexPath, persistenceRoot: first.persistenceRoot,
      })
      const keys = ['record-a', 'record-b', 'record-c'].map(recordId => ({ recordId, revision: 1 }))
      const signal = new AbortController().signal
      const result = await h.service.resolveRecordKeys(h.agent, keys, signal)
      expect(result.flatMap(row => row.record ? [row.record.id] : [])).toEqual(expected)
      const ticket = h.service.controller(h.agent).beginRead({ scopes: ['workspace'], userPartition: 'user-a' })!
      const draft = await h.service.beginHybridRecall(h.agent, ticket, 'red green', 1, 1, signal)
      if (pooled && sharing === 'session') {
        expect(draft).toBeUndefined()
      } else {
        expect(draft?.activeRecords).toBe(expected.length)
        expect(draft?.candidates.map(c => c.id)).toEqual(expected.filter(key => key !== 'record-c'))
        expect(draft?.request.selector.indexPath).toBe(first.indexPath)
      }
      await h.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(h.ctx), 1)
    }
  })

  it.each([['decrease', 1], ['default', 4], ['increase', 16]] as const)(
    'limits actual query comparisons to the %s allowance without dropping selected sources', async (choice, expected) => {
      const h = await harness(Promise.resolve(), false, 'explicit', false, {
        sessionId: 'pair-allowance', sharing: 'session', online: 'lexical', compare: 'query',
        workContext: { mode: 'active', maxRefs: 32, maxAgeMs: 60000, maxBytes: 4096, advice: false,
          recallBudgetRanges: { maxQueryPairs: { min: 1, max: 16 } } },
        vote: () => ({ maxQueryPairs: choice }),
      })
      const { session } = h.agent
      for (let index = 0; index < 7; index++) {
        const text = `I now prefer ink number ${index}.`
        const event = session.append('user/message', createUserMessage({
          source: { kind: 'user' }, content: [{ type: 'text', text }],
        }), { surfaceOp: 'append' })
        h.service.create(h.agent, { id: MemoryId(`ink-${index}`), kind: 'fact', scope: 'workspace', content: text,
          sourceRefs: [{ sessionId: session.id, eventSeq: event.seq }] })
      }
      await h.service.whenSettled(h.agent)
      expect(await h.ctx.sessions.flush(session)).toBe(true)
      session.append('request/context', { provider: 'recording', model: 'recording', contextWindow: 1 })
      session.append('turn/start', { turn: 1 })
      const question = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Which ink do I prefer now?' }] })
      const decision = await agentEvents(h.ctx, h.agent).waterfall('agent/pre-step', {
        messages: [question], turn: 1, step: 1, signal: new AbortController().signal,
      }, () => Promise.resolve({ kind: 'enter' as const, messages: [question] }))
      const source = decision.kind === 'enter' && decision.messages[1]?.source
      expect(source && source.kind === 'continuum-memory' && source.recordIds).toHaveLength(7)
      const comparisons = h.selector.comparisons.filter(call => call.step === 'use')
      expect(comparisons).toHaveLength(expected)
      expect(new Set(comparisons.map(call => `${call.left.text}:${call.right.text}`)).size).toBe(expected)
    })

  it('reports a committed same-session relation and the independently confirmed order', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'same-owner', sharing: 'session', online: 'lexical', compare: true,
    })
    const observed = new Map<string, unknown>()
    h.ctx.provide('sessionNativeMonitor', { captureObservationEvidence(owner: unknown, kind: string,
      build: () => unknown, current?: () => boolean) {
      if (owner === h.agent.session && current?.()) observed.set(kind, build())
    } } as never)
    const { session } = h.agent
    for (const [id, text] of [['a', 'I prefer red green ink.'], ['b', 'I prefer blue ink now.']] as const) {
      const event = session.append('user/message', createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text }],
      }), { surfaceOp: 'append' })
      h.service.create(h.agent, { id: MemoryId(id), kind: 'fact', scope: 'workspace', content: text,
        sourceRefs: [{ sessionId: session.id, eventSeq: event.seq }] })
      await h.service.whenSettled(h.agent)
      expect(await h.ctx.sessions.flush(session)).toBe(true)
    }
    await vi.waitFor(() => expect(observed.get('memory_relation')).toMatchObject({
      input: { left: { recordId: 'a', revision: 1 }, right: { recordId: 'b', revision: 1 } }, output: { status: 'committed' },
    }))
    session.append('request/context', { provider: 'recording', model: 'recording', contextWindow: 1 })
    session.append('turn/start', { turn: 1 })
    const question = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Which ink do I prefer now?' }] })
    await agentEvents(h.ctx, h.agent).waterfall('agent/pre-step', {
      messages: [question], turn: 1, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [question] }))
    expect(observed.get('memory_order')).toMatchObject({ input: { sessionId: 'same-owner', before: expect.arrayContaining(['a@1', 'b@1']) },
      output: { proposed: ['b@1', 'a@1'], digest: expect.stringMatching(/^[0-9a-f]{64}$/u) } })
  })

  it('links a change between two source sessions at write time and uses both originals at question time', async () => {
    vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', 'true')
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'scope-reader', sharing: 'scoped', compare: true,
    })
    for (const [id, text] of [['record-a', 'I prefer red green ink.'], ['record-b', 'I prefer blue ink now.']] as const) {
      const writer = await h.ctx.agentLoop.create(SessionId(id), { provider: 'recording', model: 'recording' })
      const event = writer.session.append('user/message', createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text }],
      }), { surfaceOp: 'append' })
      h.service.create(writer, { id: MemoryId(id), kind: 'fact', scope: 'workspace', content: text,
        sourceRefs: [{ sessionId: writer.session.id, eventSeq: event.seq }] })
      await h.service.whenSettled(writer)
      expect(await h.ctx.sessions.flush(writer.session)).toBe(true)
    }
    await vi.waitFor(() => { expect(h.selector.comparisons.map(call => call.step)).toEqual(['scope', 'relation']) })
    const question = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Which ink do I prefer now?' }] })
    const decision = await agentEvents(h.ctx, h.agent).waterfall('agent/pre-step', {
      messages: [question], turn: 1, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [question] }))
    expect(h.selector.comparisons.at(-1)).toMatchObject({ step: 'use', question: 'Which ink do I prefer now?',
      left: { text: 'I prefer red green ink.', role: 'user' }, right: { text: 'I prefer blue ink now.', role: 'user' } })
    expect(decision).toMatchObject({ kind: 'enter', messages: [question,
      { source: { kind: 'continuum-memory', recordIds: ['record-b', 'record-a'] } }] })
  })

  it('resolves every candidate key in bounded chunks when the union exceeds maxPool', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'hybrid-key-chunks', limits: { maxCandidates: 2, maxPool: 2, maxRerankCandidates: 2 },
    })
    const keys = []
    for (const id of ['record-a', 'record-b', 'record-c']) {
      const source = sourceMessage(h.agent)
      h.service.create(h.agent, {
        id: MemoryId(id), kind: 'fact', scope: 'workspace', content: `content ${id}`,
        sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }],
      })
      keys.push({ recordId: id, revision: 1 })
    }
    await h.service.whenSettled(h.agent)
    const resolved = await h.service.resolveRecordKeys(h.agent, keys, new AbortController().signal)
    expect(resolved.map(item => item.key.recordId)).toEqual(['record-a', 'record-b', 'record-c'])
    expect(resolved.every(item => item.record !== undefined)).toBe(true)
  })

  it('keeps legal derived text but rejects mismatched attachment evidence', async () => {
    vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', 'true')
    const first = await harness(Promise.resolve())
    const definitions = [
      { id: 'missing', status: 'missing' as const, bytes: 3, text: 'item settled' },
      { id: 'unverified', status: 'unverified' as const, bytes: 3, text: 'item settled' },
      { id: 'wrong-bytes', status: 'verified' as const, bytes: 4, text: 'item settled' },
      { id: 'wrong-text', status: 'verified' as const, bytes: 3, text: 'other text' },
    ]
    for (const definition of definitions) {
      const event = fileSource(first.agent)
      const source = { sessionId: first.agent.session.id, eventSeq: event.seq }
      first.service.create(first.agent, {
        id: MemoryId(definition.id), kind: 'fact', scope: 'workspace', content: 'item settled', sourceRefs: [source],
        attachmentDerivations: [derivation(source, definition.status, definition.bytes, definition.text)],
      })
    }
    await first.service.whenSettled(first.agent)
    expect(await first.ctx.sessions.flush(first.agent.session)).toBe(true)
    await first.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(first.ctx), 1)

    const second = await harness(Promise.resolve(), false, 'explicit', false, {
      indexPath: first.indexPath, persistenceRoot: first.persistenceRoot, sessionId: 'hybrid-attachment-reader',
    })
    const resolved = await second.service.resolveRecordKeys(second.agent,
      definitions.map(definition => ({ recordId: definition.id, revision: 1 })), new AbortController().signal)
    expect(resolved[0]?.record?.attachmentDerivations?.[0]?.verification.status).toBe('missing')
    expect(resolved[1]?.record?.attachmentDerivations?.[0]?.verification.status).toBe('unverified')
    expect(resolved[2]?.record).toBeUndefined()
    expect(resolved[3]?.record).toBeUndefined()
  })

  it('rebuilds only the requested isolated session and refuses an unrelated recovery target', async () => {
    const name = 'isolated-recovery'
    const pool = { maxOpen: 2, maxReaders: 2, maxWriters: 1 }
    const first = await harness(Promise.resolve(), true, 'user-message', true, {
      sessionId: name, sharing: 'session', sessionIndexPool: pool,
    })
    sourceMessage(first.agent)
    await first.service.whenSettled(first.agent)
    const seed = first.agent.session.snapshotEvents()
    expect(seed.some(event => event.type === 'continuum/memory-record')).toBe(true)
    expect(await first.ctx.sessions.flush(first.agent.session)).toBe(true)
    await first.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(first.ctx), 1)
    const logs = (await readdir(first.persistenceRoot, { recursive: true })).filter(path => path.endsWith('.jsonl'))
    expect(logs).toHaveLength(1)
    const logPath = join(first.persistenceRoot, logs[0]!)
    const manifestPath = join(first.persistenceRoot, 'pool-manifest.json')
    const target = join(first.persistenceRoot, 'recovered.sqlite')
    const freeze = async (events: readonly SessionEvent[]) => {
      await writeFile(manifestPath, JSON.stringify({
        schemaVersion: 1, userPartition: 'user-a', ...ALGORITHM,
        sessions: [{ sessionId: name, scopes: ['workspace'], logPath,
          sourceSha256: createHash('sha256').update(await readFile(logPath)).digest('hex'),
          throughEventSeq: Math.max(...events.map(event => Number(event.seq))) }],
      }))
      return createHash('sha256').update(await readFile(manifestPath)).digest('hex')
    }
    const manifestSha256 = await freeze(seed)
    const restored = await harness(Promise.resolve(), false, 'explicit', true, {
      sessionId: 'recovery-host', sharing: 'session', sessionIndexPool: pool,
      indexPath: first.indexPath, persistenceRoot: first.persistenceRoot,
      recovery: { manifestPath, manifestSha256, indexPath: target },
    })
    const recall = (agent: Agent) => restored.ctx.continuumMemory.beginHybridRecall(agent,
      restored.ctx.continuumMemory.controller(agent).beginRead({ userPartition: 'user-a', scopes: ['workspace'] })!,
      'red green', 1, 1, new AbortController().signal)
    const resumed = await restored.ctx.agents.resume({ resumeSessionId: SessionId(name) })
    const session = resumed.agent.session
    expect(await restored.ctx.sessions.flush(session)).toBe(true)
    expect(session.snapshotEvents().length).toBeGreaterThan(seed.length)
    await expect(recall(resumed.agent)).rejects.toThrow('source digest mismatch')
    await restored.plugin.dispose()
    await restored.ctx.plugin(ContinuumMemory, {
      enabled: true, mode: 'active', admission: 'explicit', scopes: ['workspace'], sharing: 'session', sessionIndexPool: pool,
      candidatePool: 'hybrid', userPartition: 'user-a', indexPath: first.indexPath,
      maxCandidates: 8, maxPool: 16, maxRerankCandidates: 8, maxExcerptBytes: 2048, maxTotalBytes: 8192,
      recoveryManifestPath: manifestPath, recoveryManifestSha256: await freeze(session.snapshotEvents()), recoveryIndexPath: target,
    })
    const stage = await recall(resumed.agent)
    expect(stage?.activeRecords).toBe(1)
    expect(stage?.request.selector.indexPath.startsWith(`${target}.sessions`)).toBe(true)
    const other = await restored.ctx.agentLoop.create(SessionId('missing-session'), { provider: 'recording', model: 'recording' })
    await expect(recall(other)).rejects.toMatchObject({ code: 'source-missing' })
    expect(await stage?.currentSnapshot?.()).toBe(true)
  })

  it('replays a missing SQLite index and its settled tags without reclassifying', async () => {
    vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', 'true')
    const first = await harness(Promise.resolve(), true, 'user-message', true)
    sourceMessage(first.agent)
    await Promise.resolve()
    await first.service.whenSettled(first.agent)
    const seed = first.agent.session.snapshotEvents()
    expect(seed.some(event => event.type === 'continuum/memory-index' && event.data.entry.taxonomy !== undefined)).toBe(true)
    expect(seed.some(event => event.type === 'continuum/memory-index-rebuilt')).toBe(false)
    await first.ctx.sessions.flush(first.agent.session)
    await first.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(first.ctx), 1)

    const files = await readdir(first.persistenceRoot, { recursive: true })
    const logName = files.find(name => name.endsWith('.jsonl'))
    if (logName === undefined) throw new Error('source Session log was not persisted')
    const logPath = join(first.persistenceRoot, logName)
    const algorithm = { ...ALGORITHM, algorithmVersion: 'bm25-rrf-v2' }
    const manifestPath = join(first.persistenceRoot, 'recovery.json')
    const targetPath = join(first.persistenceRoot, 'recovered.sqlite')
    const manifest = {
      schemaVersion: 1, userPartition: 'user-a', ...algorithm,
      sessions: [{
        sessionId: 'hybrid-write', scopes: ['workspace'], logPath,
        sourceSha256: createHash('sha256').update(await readFile(logPath)).digest('hex'),
        throughEventSeq: Math.max(...seed.map(event => Number(event.seq))),
      }],
    }
    await writeFile(manifestPath, JSON.stringify(manifest))
    const manifestSha256 = createHash('sha256').update(await readFile(manifestPath)).digest('hex')
    const classify = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage')
    const second = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'hybrid-recovery-read', seed, indexPath: first.indexPath, persistenceRoot: first.persistenceRoot,
      algorithm, recovery: { manifestPath, manifestSha256, indexPath: targetPath },
    })
    const recoveredTicket = second.service.controller(second.agent).beginRead({ userPartition: 'user-a', scopes: ['workspace'] })
    if (recoveredTicket === undefined) throw new Error('missing recovery read ticket')
    const stage = await second.service.beginHybridRecall(second.agent, recoveredTicket, 'red green', 1, 1, new AbortController().signal)
    expect(stage?.request.selector.indexPath).toBe(targetPath)
    await second.service.whenSettled(second.agent)
    expect(classify).not.toHaveBeenCalled()
    const snapshot = await readSnapshot(targetPath, algorithm)
    expect(snapshot.documents.map(document => document.key.recordId)).toEqual(['hybrid-write:0'])
    const db = new DatabaseSync(targetPath)
    const tags = db.prepare('SELECT taxonomy_version, tags_json, complete FROM bm25_tags').get() as
      { taxonomy_version: string; tags_json: string; complete: number } | undefined
    db.close()
    expect(tags).toEqual({ taxonomy_version: 'taxonomy-1', tags_json: '["preference"]', complete: 1 })

    const reopened = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'hybrid-recovery-reopen', seed, indexPath: first.indexPath, persistenceRoot: first.persistenceRoot,
      algorithm, recovery: { manifestPath, manifestSha256, indexPath: targetPath },
    })
    const reopenedTicket = reopened.service.controller(reopened.agent).beginRead({ userPartition: 'user-a', scopes: ['workspace'] })
    if (reopenedTicket === undefined) throw new Error('missing reopened read ticket')
    const reopenedStage = await reopened.service.beginHybridRecall(
      reopened.agent, reopenedTicket, 'red green', 1, 1, new AbortController().signal)
    expect(reopenedStage?.request.selector.indexPath).toBe(targetPath)

    const third = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'hybrid-no-manifest', seed, indexPath: first.indexPath, persistenceRoot: first.persistenceRoot,
    })
    const noManifestTicket = third.service.controller(third.agent).beginRead({ userPartition: 'user-a', scopes: ['workspace'] })
    if (noManifestTicket === undefined) throw new Error('missing no-manifest read ticket')
    const noManifest = await third.service.beginHybridRecall(
      third.agent, noManifestTicket, 'red green', 1, 1, new AbortController().signal)
    expect(noManifest).toBeUndefined()

    const partialPath = join(first.persistenceRoot, 'partial.json')
    const partialTarget = join(first.persistenceRoot, 'partial.sqlite')
    await writeFile(partialPath, JSON.stringify({
      ...manifest, sessions: [{ ...manifest.sessions[0]!, throughEventSeq: Math.max(...seed.map(event => Number(event.seq))) - 1 }],
    }))
    const partial = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'hybrid-partial', seed, indexPath: first.indexPath, persistenceRoot: first.persistenceRoot, algorithm,
      recovery: {
        manifestPath: partialPath, indexPath: partialTarget,
        manifestSha256: createHash('sha256').update(await readFile(partialPath)).digest('hex'),
      },
    })
    const ticket = partial.service.controller(partial.agent).beginRead({ userPartition: 'user-a', scopes: ['workspace'] })
    if (ticket === undefined) throw new Error('missing recovery read ticket')
    await expect(partial.service.beginHybridRecall(partial.agent, ticket, 'red green', 1, 1, new AbortController().signal))
      .rejects.toMatchObject({ code: 'source-missing' })

    const wrongDigest = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'hybrid-wrong-digest', seed, indexPath: first.indexPath, persistenceRoot: first.persistenceRoot, algorithm,
      recovery: {
        manifestPath, manifestSha256: '0'.repeat(64), indexPath: join(first.persistenceRoot, 'wrong-digest.sqlite'),
      },
    })
    const wrongTicket = wrongDigest.service.controller(wrongDigest.agent).beginRead({ userPartition: 'user-a', scopes: ['workspace'] })
    if (wrongTicket === undefined) throw new Error('missing wrong-digest read ticket')
    await expect(wrongDigest.service.beginHybridRecall(
      wrongDigest.agent, wrongTicket, 'red green', 1, 1, new AbortController().signal))
      .rejects.toMatchObject({ code: 'corrupt' })

    await writeFile(logPath, `${await readFile(logPath, 'utf8')}\n`)
    const staleSource = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'hybrid-stale-source', seed, indexPath: first.indexPath, persistenceRoot: first.persistenceRoot,
      algorithm, recovery: { manifestPath, manifestSha256, indexPath: targetPath },
    })
    const staleTicket = staleSource.service.controller(staleSource.agent).beginRead({ userPartition: 'user-a', scopes: ['workspace'] })
    if (staleTicket === undefined) throw new Error('missing stale-source read ticket')
    await expect(staleSource.service.beginHybridRecall(
      staleSource.agent, staleTicket, 'red green', 1, 1, new AbortController().signal))
      .rejects.toMatchObject({ code: 'source-missing' })
  })

  it('recovers a record whose source refs span sessions', async () => {
    vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', 'true')
    const first = await harness(Promise.resolve(), true, 'explicit')
    const primarySource = sourceMessage(first.agent)
    const secondary = await first.ctx.agentLoop.create(SessionId('hybrid-secondary-source'), {
      provider: 'recording', model: 'recording',
    })
    const secondarySource = sourceMessage(secondary)
    first.service.create(first.agent, {
      id: MemoryId('cross-source-record'), kind: 'fact', scope: 'workspace', content: 'red green',
      sourceRefs: [
        { sessionId: first.agent.session.id, eventSeq: primarySource.seq },
        { sessionId: secondary.session.id, eventSeq: secondarySource.seq },
      ],
    })
    await first.service.whenSettled(first.agent)
    const primarySeed = first.agent.session.snapshotEvents()
    const secondarySeed = secondary.session.snapshotEvents()
    await first.ctx.sessions.flush(first.agent.session)
    await first.ctx.sessions.flush(secondary.session)
    await first.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(first.ctx), 1)

    const persistedLog = async (sessionId: SessionId) => {
      const files = await readdir(first.persistenceRoot, { recursive: true })
      for (const name of files.filter(file => file.endsWith('.jsonl'))) {
        const path = join(first.persistenceRoot, name)
        const bytes = await readFile(path)
        const header = JSON.parse(bytes.toString('utf8').split('\n')[0]!) as { id?: string }
        if (header.id === sessionId) return { path, bytes }
      }
      throw new Error(`source Session ${sessionId} was not persisted`)
    }
    const primaryLog = await persistedLog(first.agent.session.id)
    const secondaryLog = await persistedLog(secondary.session.id)
    const algorithm = { ...ALGORITHM, algorithmVersion: 'bm25-rrf-v2' }
    const manifestPath = join(first.persistenceRoot, 'cross-source-recovery.json')
    const targetPath = join(first.persistenceRoot, 'cross-source-recovered.sqlite')
    const manifest = {
      schemaVersion: 1, userPartition: 'user-a', ...algorithm,
      sessions: [
        {
          sessionId: first.agent.session.id, scopes: ['workspace'], logPath: primaryLog.path,
          sourceSha256: createHash('sha256').update(primaryLog.bytes).digest('hex'),
          throughEventSeq: Math.max(...primarySeed.map(event => Number(event.seq))),
        },
        {
          sessionId: secondary.session.id, scopes: ['workspace'], logPath: secondaryLog.path,
          sourceSha256: createHash('sha256').update(secondaryLog.bytes).digest('hex'),
          throughEventSeq: Math.max(...secondarySeed.map(event => Number(event.seq))),
        },
      ],
    }
    await writeFile(manifestPath, JSON.stringify(manifest))
    const second = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'hybrid-cross-source-read', seed: primarySeed,
      indexPath: first.indexPath, persistenceRoot: first.persistenceRoot, algorithm,
      recovery: {
        manifestPath, manifestSha256: createHash('sha256').update(await readFile(manifestPath)).digest('hex'),
        indexPath: targetPath,
      },
    })
    const ticket = second.service.controller(second.agent).beginRead({ userPartition: 'user-a', scopes: ['workspace'] })
    if (ticket === undefined) throw new Error('missing cross-source recovery ticket')
    const stage = await second.service.beginHybridRecall(
      second.agent, ticket, 'red green', 1, 1, new AbortController().signal)
    expect(stage?.request.selector.indexPath).toBe(targetPath)
    const snapshot = await readSnapshot(targetPath, algorithm)
    expect(snapshot.documents.map(document => document.key.recordId)).toEqual(['cross-source-record'])
    expect(new Set(snapshot.sources.map(source => String(source.sessionId)))).toEqual(
      new Set([String(first.agent.session.id), String(secondary.session.id)]))
  })

  it('rebuilds a stale draft once and never retries a ranking budget failure', async () => {
    const h = await harness(Promise.resolve())
    const source = sourceMessage(h.agent)
    h.service.create(h.agent, {
      id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content: 'red green',
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }],
    })
    await h.service.whenSettled(h.agent)
    const ticket = h.service.controller(h.agent).beginRead({ userPartition: 'user-a', scopes: ['workspace'] })!
    const begin = () => h.service.beginHybridRecall(h.agent, ticket, 'red green', 1, 1, new AbortController().signal)
    const stale = Object.assign(new Error('Continuum snapshot changed'), { code: -32041, name: 'JsonRpcResponseError' })
    const rank = vi.spyOn(h.ranker, 'rankStored').mockRejectedValueOnce(stale)
    const stage = await begin()
    expect(rank).toHaveBeenCalledTimes(2)
    expect(stage?.request.selector.scopeFingerprint).toMatch(/^[a-f0-9]{64}$/u)
    rank.mockRejectedValueOnce(stale).mockRejectedValueOnce(stale)
    await expect(begin()).resolves.toBeUndefined()
    expect(rank).toHaveBeenCalledTimes(4)
    const invalid = Object.assign(new Error('Invalid Continuum input'), { code: -32602 })
    rank.mockRejectedValueOnce(invalid)
    await expect(begin()).rejects.toBe(invalid)
    expect(rank).toHaveBeenCalledTimes(5)
  })

  it('matches seven routes to exact revisions without rescanning all rows per candidate', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'wide-query', limits: { maxPool: 500, maxCandidates: 8, maxRerankCandidates: 8 },
    })
    const keys = Array.from({ length: 500 }, (_, i) => {
      const source = sourceMessage(h.agent)
      const id = MemoryId(`wide-${String(i).padStart(3, '0')}`)
      h.service.create(h.agent, { id, kind: 'fact', scope: 'workspace', content: 'red green',
        sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }] })
      return { recordId: id, revision: 1 }
    })
    await h.service.whenSettled(h.agent)
    const ticket = h.service.controller(h.agent).beginRead({ userPartition: 'user-a', scopes: ['workspace'] })!
    let visits = 0
    const directRoutes = (['2', '3', '4', '5', '6', '7', '8'] as const).map(routeId => ({
      routeId, rows: keys.map((key, index) => ({
        get key() { visits++; return routeId === '8' ? { ...key, revision: 2 } : key },
        rank: index + 1, score: Number(routeId), matchedTerms: ['red'], sourceSpans: [{ start: 0, end: 3 }],
      })),
    }))
    vi.spyOn(h.ranker, 'rankStored').mockImplementationOnce(async selector => ({
      snapshotVersion: selector.snapshotVersion!, candidateKeys: keys, directRoutes, metadataRoute: { routeId: 'metadata', rows: [] },
      unranked: [], budgetDrops: [], unsettled: [],
    }))
    const start = performance.now()
    const stage = await h.service.beginHybridRecall(h.agent, ticket, 'red', 1, 1, new AbortController().signal)
    if (process.env.DSH_HISTORY_DIAGNOSTICS === '1') console.log('wide-query', visits, performance.now() - start)
    expect(stage?.candidates.map(c => [c.id, c.score])).toEqual(keys.map(k => [k.recordId, 7]))
    expect(visits).toBeLessThanOrEqual(2 * keys.length * directRoutes.length)
  }, 20_000)

  it('builds and completes one hybrid recall against the same snapshot', async () => {
    const h = await harness(Promise.resolve())
    const source = sourceMessage(h.agent)
    h.service.create(h.agent, {
      id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content: 'red green',
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }],
    })
    await h.service.whenSettled(h.agent)
    const ticket = h.service.controller(h.agent).beginRead({ userPartition: 'user-a', scopes: ['workspace'] })
    if (ticket === undefined) throw new Error('missing read ticket')
    const stage = await h.service.beginHybridRecall(h.agent, ticket, '当前会话 red green', 1, 1, new AbortController().signal)
    if (stage === undefined) throw new Error('missing hybrid draft stage')
    expect(stage.request.selector).toMatchObject({
      userPartition: 'user-a', indexPath: h.indexPath, snapshotVersion: 1, currentSessionId: h.agent.session.id,
    })
    expect(stage.request.metadata).toContainEqual({ sessionId: h.agent.session.id })
    expect(stage.candidates[0]?.record.content).toBe('red green')
    expect(h.ranker.storedCalls).toHaveLength(1)
    expect(h.ranker.storedCalls[0]?.groups.l1).toBeUndefined()

    const completed = await h.service.completeHybridRecall(h.agent, stage, {
      taxonomy: { version: 'taxonomy-1', sha256: 'a'.repeat(64) }, tags: ['preference'],
    }, new AbortController().signal)
    expect(h.ranker.storedCalls).toHaveLength(2)
    expect(h.ranker.storedCalls[1]?.selector.snapshotVersion).toBe(stage.draft.snapshotVersion)
    expect(h.ranker.storedCalls[1]?.groups.l1?.selectedTagIds).toEqual(['preference'])
    expect(h.ranker.fuseCalls).toBe(1)
    expect(completed.candidates[0]?.fusedRank).toBe(1)
    expect(completed.evidence.status).toBe('ranked')
    expect(completed.evidence.rows[0]?.routeContributions).toEqual({ l1: 1 / 61 })
    expect(completed.active).toBe(true)
  })

  it('keeps all hybrid recall stages off the whole-snapshot read API', async () => {
    const h = await harness(Promise.resolve())
    const source = sourceMessage(h.agent)
    h.service.create(h.agent, {
      id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content: 'red green',
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }],
    })
    await h.service.whenSettled(h.agent)
    const whole = vi.spyOn(ContinuumMemoryIndexStore.prototype, 'readSnapshot')
    const ticket = h.service.controller(h.agent).beginRead({ userPartition: 'user-a', scopes: ['workspace'] })
    if (ticket === undefined) throw new Error('missing read ticket')
    const stage = await h.service.beginHybridRecall(h.agent, ticket, '当前会话 red green', 1, 1, new AbortController().signal)
    if (stage === undefined) throw new Error('missing hybrid draft stage')
    await h.service.resolveRecordKeys(h.agent, stage.draft.candidateKeys, new AbortController().signal)
    await h.service.completeHybridRecall(h.agent, stage, {
      taxonomy: { version: 'taxonomy-1', sha256: 'a'.repeat(64) }, tags: ['preference'],
    }, new AbortController().signal)
    expect(whole).not.toHaveBeenCalled()
  })

  it('reuses a verified hybrid answer source without rescoring the unchanged snapshot', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'recheck-snapshot', sharing: 'session', withLookup: true,
    })
    const source = sourceMessage(h.agent)
    const record = h.service.create(h.agent, {
      id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content: 'red green: expect a steady signal',
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }],
    })
    await h.service.whenSettled(h.agent)
    const { session } = h.agent
    session.append('turn/start', { turn: 1 })
    const input = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check red green.' }] })
    session.append('user/message', input, { surfaceOp: 'append' })
    const project = async (step: number) => {
      const messages = step === 1 ? [input] : []
      const decision = await agentEvents(h.ctx, h.agent).waterfall('agent/pre-step', {
        messages, turn: 1, step, signal: new AbortController().signal,
      }, () => Promise.resolve({ kind: 'enter' as const, messages }))
      if (decision.kind !== 'enter') throw new Error('Expected authorized access')
      for (const message of decision.messages) if (message !== input) session.append('user/message', message, { surfaceOp: 'append' })
      const history = h.ctx.get('requestHistory') as import('@deepseek-ai/dsh-session').RequestHistory | undefined
      if (!history) throw new Error('Missing hybrid request history')
      return history.project(session, session.deriveMessages(), { turn: 1, step })
        .filter(message => message.source.kind === 'continuum-memory').map(message => message.id)
    }
    const first = await project(1)
    expect(first).toHaveLength(1)
    expect(await project(2)).toEqual(first)
    expect(h.selector.calls).toBe(1)
    h.service.deactivate(h.agent, record.id, record.revision)
    await h.service.whenSettled(h.agent)
    expect(await project(3)).toEqual([])
  })

  it('resizes work references and UTF-8 quotes independently without losing older references', async () => {
    const choices = [
      { maxRefs: 'decrease', maxBytes: 'increase' },
      { maxRefs: 'increase', maxBytes: 'increase' },
      { maxRefs: 'increase', maxBytes: 'decrease' },
      { maxRefs: 'increase', maxBytes: 'default' },
      undefined,
    ] as const
    let calls = 0
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'work-allowances', sharing: 'session', online: 'lexical',
      workContext: { mode: 'active', maxRefs: 32, maxAgeMs: 60000, maxBytes: 4096, advice: false,
        recallBudgetRanges: { maxRefs: { min: 32, max: 512 }, maxBytes: { min: 4096, max: 65536 } } },
    })
    const { session } = h.agent
    const mounted: ContinuumMemorySelector = h.selector
    const batches: { count: number; bytes: number; oldest: string | undefined }[] = []
    mounted.judgeWork = workVotes(({ rows, query }) => {
      batches.push({ count: rows.length, bytes: Buffer.byteLength(query + rows.map(row => row.text).join('')),
        oldest: rows.at(-1)?.ids[0] })
      return choices[calls++]
    })
    // Each complete quote is 120 bytes: the role prefix, three digits and 37 three-byte characters.
    const ids = Array.from({ length: 520 }, (_, i) => session.append('user/message', createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: `${String(i).padStart(3, '0')}${'记'.repeat(37)}` }],
    }), { surfaceOp: 'append' }).data.id)
    session.append('turn/start', { turn: 1 })
    const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Review notes.' }] })]
    for (let step = 1; step <= choices.length + 1; step++) {
      await agentEvents(h.ctx, h.agent).waterfall('agent/pre-step', {
        messages, turn: 1, step, signal: new AbortController().signal,
      }, () => Promise.resolve({ kind: 'enter' as const, messages }))
    }
    expect(calls).toBe(6)
    expect(batches).toEqual([
      { count: 128, bytes: 15373, oldest: ids[392] },
      { count: 32, bytes: 3853, oldest: ids[488] },
      { count: 512, bytes: 61453, oldest: ids[8] },
      { count: 34, bytes: 4093, oldest: ids[486] },
      { count: 136, bytes: 16333, oldest: ids[384] },
      { count: 128, bytes: 15373, oldest: ids[392] },
    ])
  })

  it('keeps the independent recall allowance active without a task projection', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'recall-without-task', sharing: 'session', coverage: true,
      evidencePlan: { mode: 'active', groupedEvidence: true },
      workContext: { mode: 'off', maxRefs: 128, maxAgeMs: 60000, maxBytes: 16384, advice: false,
        recallBudgetRanges: { maxExcerptBytes: { min: 1024, base: 2048, max: 8192 } } },
    })
    const resolve = h.adapter.resolveModel.bind(h.adapter)
    h.adapter.resolveModel = async (provider, model) => ({
      ...await resolve(provider, model), context: { contextWindow: 65536 }, defaultMaxTokens: 2048,
    })
    const source = sourceMessage(h.agent)
    h.service.create(h.agent, { id: MemoryId('independent-record'), kind: 'fact', scope: 'workspace', content: 'red green',
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }] })
    await h.service.whenSettled(h.agent)
    const mounted: ContinuumMemorySelector = h.selector
    const votes: object[] = []
    mounted.judgeWork = async (_, input) => {
      votes.push({ lane: input.lane, range: input.recallBudgets?.maxExcerptBytes, groups: input.rows.length })
      return undefined
    }
    h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check red green.' }] }))
    await h.agent.whenIdle()
    expect(votes).toEqual([{ lane: 'recall', range: { min: 1024, base: 2048, max: 8192 }, groups: 0 }])
    expect(h.adapter.requests).toHaveLength(1)
  })

  it('omits a read limit above the entire corpus and does not trim history on an unseen work group', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'small-corpus', sharing: 'session', coverage: true,
      workContext: { mode: 'active', maxRefs: 32, maxAgeMs: 60000, maxBytes: 4096, advice: false,
        historyRetainRange: { min: 1, max: 8192 }, recallBudgetRanges: true },
    })
    const { session } = h.agent
    session.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: 'earlier observation '.repeat(1100) }] }), { surfaceOp: 'append' })
    const source = sourceMessage(h.agent)
    h.service.create(h.agent, { id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content: 'red green',
      sourceRefs: [{ sessionId: session.id, eventSeq: source.seq }] })
    await h.service.whenSettled(h.agent)
    const mounted: ContinuumMemorySelector = h.selector
    const sent: object[] = []
    mounted.judgeWork = async (_, input) => {
      sent.push({ lane: input.lane, empty: !input.rows.length, reads: input.recallBudgets?.maxSourceReads,
        history: input.historyBudget, excerpt: input.recallBudgets?.maxExcerptBytes })
      return undefined
    }
    h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check red green.' }] }))
    await h.agent.whenIdle()
    expect(sent).toEqual([
      { lane: 'task', empty: false, reads: undefined, history: undefined, excerpt: undefined },
      { lane: 'recall', empty: true, reads: undefined, history: undefined, excerpt: { min: 1024, base: 2048, max: 8192 } },
    ])
  })

  it('resizes the actual hybrid excerpt and invalidates an oversized cached recall', async () => {
    let reads = 0
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'excerpt-allowance', sharing: 'session', withLookup: true,
      workContext: { mode: 'active', maxRefs: 32, maxAgeMs: 60000, maxBytes: 4096, advice: false,
        recallBudgetRanges: { maxExcerptBytes: { min: 1024, max: 8192 } } },
      vote: () => ({ maxExcerptBytes: ++reads === 1 ? 'increase' : 'decrease' }),
    })
    const source = sourceMessage(h.agent)
    const content = `red green ${'evidence '.repeat(400)}tail`
    h.service.create(h.agent, { id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content,
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }] })
    await h.service.whenSettled(h.agent)
    h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check red green.' }] }))
    await h.agent.whenIdle()
    expect(h.adapter.requests).toHaveLength(2)
    const sizes = h.adapter.requests.map(request => request.messages.find(message => message.source?.kind === 'continuum-memory'))
    expect(JSON.stringify(sizes[0])).toContain(content)
    expect(JSON.stringify(sizes[1])).toContain('red green')
    expect(JSON.stringify(sizes[1])).not.toContain('tail')
  })

  it('waits for queued tags on a later automatic hybrid read without blocking the first dispatch', async () => {
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'next-step-tags', sharing: 'session', withTool: true, coverage: true,
    })
    const source = sourceMessage(h.agent)
    await Promise.resolve()
    const content = 'red green instrument calibration: channel delta'
    h.service.create(h.agent, { id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content,
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }] })
    await h.service.whenSettled(h.agent)
    const wait = Promise.withResolvers<undefined>()
    let tagged = false
    vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage').mockImplementationOnce(async (_, candidate) => {
      await wait.promise
      tagged = true
      return { id: candidate.id, tags: ['preference'], taxonomy: { version: 'taxonomy-1', sha256: 'a'.repeat(64) } }
    })
    const select = h.selector.select.bind(h.selector)
    const entered = Promise.withResolvers<undefined>()
    const calls: boolean[] = []
    h.selector.select = async (agent, input) => {
      calls.push(tagged)
      if (!h.adapter.requests.length) return { mode: 'active', outcome: 'jev', baselineIds: [],
        selectedIds: [], evaluation: thresholdEvidence([]) }
      const result = await select(agent, input)
      entered.resolve(undefined)
      await h.service.whenSettled(agent)
      return result
    }
    let fallback: ReturnType<typeof setTimeout> | undefined
    try {
      h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the instrument.' }] }))
      await vi.waitFor(() => { expect(h.agent.session.snapshotEvents().some(e => e.type === 'tool/result')).toBe(true) })
      fallback = setTimeout(() => { entered.resolve(undefined) }, 500)
      await entered.promise
    } finally {
      clearTimeout(fallback)
      wait.resolve(undefined)
      await h.agent.whenIdle()
      await h.service.whenSettled(h.agent)
    }
    const memory = h.adapter.requests[1]?.messages.filter(m => m.source?.kind === 'continuum-memory')
    expect(JSON.stringify(memory)).toContain(content)
    expect(calls).toEqual([false, true])
  })

  it('starts an explicit hybrid lookup after the current user tag commit and delivers its selected source', async () => {
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'concurrent-tags', sharing: 'session', withLookup: true,
    })
    const source = sourceMessage(h.agent)
    await Promise.resolve()
    const content = 'red green calibration: channel delta'
    h.service.create(h.agent, { id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content,
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }] })
    await h.service.whenSettled(h.agent)
    const wait = Promise.withResolvers<undefined>()
    let tagged = false
    vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage').mockImplementationOnce(async (_, candidate) => {
      await wait.promise
      tagged = true
      return { id: candidate.id, tags: ['preference'], taxonomy: { version: 'taxonomy-1', sha256: 'a'.repeat(64) } }
    })
    const calls: boolean[] = []
    const entered = Promise.withResolvers<undefined>()
    const select = h.selector.select.bind(h.selector)
    h.selector.select = async (agent, input) => {
      if (input.query !== 'red green setting') return { mode: 'active', outcome: 'jev', baselineIds: [],
        selectedIds: [], evaluation: thresholdEvidence([]) }
      calls.push(tagged)
      entered.resolve(undefined)
      await h.service.whenSettled(agent)
      return select(agent, input)
    }
    let fallback: ReturnType<typeof setTimeout> | undefined
    try {
      h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the instrument.' }] }))
      await vi.waitFor(() => { expect(h.agent.session.snapshotEvents().some(e => e.type === 'tool/call')).toBe(true) })
      // A lookup that correctly waits for the writer cannot signal entry before release.
      fallback = setTimeout(() => { entered.resolve(undefined) }, 500)
      await entered.promise
    } finally {
      clearTimeout(fallback)
      wait.resolve(undefined)
      await h.agent.whenIdle()
      await h.service.whenSettled(h.agent)
    }
    const result = h.adapter.requests[1]?.messages.find(m => m.role === 'tool')
    expect(result).toMatchObject({ isError: false })
    expect(JSON.stringify(result?.content)).toContain(content)
    expect(calls).toEqual([true])
  })

  it('delivers the reloaded hybrid lookup as a paired observation in the next request', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'hybrid-observation', sharing: 'session', withLookup: true,
    })
    const source = sourceMessage(h.agent)
    const content = 'red green calibration: channel delta'
    const record = h.service.create(h.agent, {
      id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content,
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }],
    })
    await h.service.whenSettled(h.agent)
    const resolved = await h.service.resolveRecordKeys(h.agent, [{ recordId: record.id, revision: 1 }], new AbortController().signal)
    expect(resolved[0]?.record).toEqual(record)
    const choose = h.selector.select.bind(h.selector)
    h.selector.select = async (agent, input) => input.query === 'red green setting'
      ? choose(agent, input) : { mode: 'active', outcome: 'jev', baselineIds: [], selectedIds: [], evaluation: thresholdEvidence([]) }
    h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the instrument.' }] }))
    await h.agent.whenIdle()
    expect(h.adapter.requests).toHaveLength(2)
    expect(JSON.stringify(h.adapter.requests[0]?.messages)).not.toContain(content)
    const sent = h.adapter.requests[1]!.messages
    const observation = sent.find(message => message.role === 'tool')
    expect(observation).toMatchObject({ isError: false })
    expect(JSON.stringify(observation?.content)).toContain(content)
    expect(sent.some(message => message.role === 'assistant' && message.content.some(block =>
      block.type === 'tool-call' && block.name === 'memory_search' && block.id === observation?.toolCallId))).toBe(true)
  })

  it('can offer a verified local readback outside the hybrid pool but not a stale or invented revision', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, { sessionId: 'readbacks', sharing: 'session' })
    const source = sourceMessage(h.agent)
    const record = h.service.create(h.agent, {
      id: MemoryId('verified'), kind: 'fact', scope: 'workspace', content: 'red green',
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }],
    })
    await h.service.whenSettled(h.agent)
    const req = (original: typeof record) => h.service.beginHybridRecall(h.agent,
      h.service.controller(h.agent).beginRead({ userPartition: 'user-a', scopes: ['workspace'] })!, 'unrelated wording', 2, 3,
      new AbortController().signal, [{ id: original.id, record: original, score: 0, excerpt: original.content,
        excerptStart: 0, excerptEnd: original.content.length }])
    const stage = await req(record)
    expect(stage?.draft.metadataRoute.rows[0]?.key.recordId).toBe('verified')
    expect(await stage?.verifiedSources?.([record, { ...record, revision: 2 }])).toEqual(new Set([record]))
    expect(stage?.candidates.map(candidate => candidate.excerpt)).toEqual(['red green'])
    expect((await req({ ...record, content: 'changed' }))?.candidates).toHaveLength(0)
    expect((await req({ ...record, revision: 2 }))?.candidates).toHaveLength(0)
    h.service.deactivate(h.agent, record.id, record.revision)
    await h.service.whenSettled(h.agent)
    expect((await req(record))?.candidates).toHaveLength(0)
    expect(await stage?.verifiedSources?.([record])).toEqual(new Set())
  })

  it('applies K2 after the hybrid selector without filling from the remaining pool', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'hybrid-prestep', limits: { maxCandidates: 1, maxPool: 16, maxRerankCandidates: 16 },
    })
    for (const id of ['record-a', 'record-b']) {
      const source = sourceMessage(h.agent)
      h.service.create(h.agent, {
        id: MemoryId(id), kind: 'fact', scope: 'workspace', content: id === 'record-a' ? 'red green alpha' : 'red green beta',
        sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }],
      })
    }
    await h.service.whenSettled(h.agent)
    const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '当前会话 red green' }] })
    const result = await agentEvents(h.ctx, h.agent).waterfall('agent/pre-step', {
      messages: [user], turn: 1, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [user] }))
    expect(result.kind).toBe('enter')
    if (result.kind !== 'enter') return
    expect(result.messages).toHaveLength(2)
    expect(result.messages[1]?.source).toMatchObject({ kind: 'continuum-memory', recordIds: ['record-a'] })
    expect(h.selector.calls).toBe(1)
    expect(h.selector.receivedK1).toBe(16)
    expect(h.selector.gateEvidence?.triggered).toBe(false)
    expect(h.ranker.storedCalls).toHaveLength(2)
    expect(h.ranker.fuseCalls).toBe(1)
    const events = h.agent.session.snapshotEvents()
    expect(events.find(event => event.type === 'continuum/memory-retrieval')).toBeUndefined()
    const db = new DatabaseSync(h.indexPath)
    const traceRow = db.prepare('SELECT payload_json FROM bm25_recall_traces WHERE user_id = ?').get('user-a') as
      { payload_json: string } | undefined
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    db.close()
    const trace = JSON.parse(traceRow?.payload_json ?? '{}') as { recallId: string; excludedRecords: readonly object[] }
    expect(trace).toMatchObject({
      retrievalFacts: {
        snapshotVersion: 2,
        routes: [
          { routeId: 'metadata' }, { routeId: '2' }, { routeId: '3' }, { routeId: '4' },
          { routeId: '5' }, { routeId: '6' }, { routeId: '7' }, { routeId: '8' }, { routeId: 'l1' },
        ],
        candidates: [
          { record: { recordId: 'record-a', fusedRank: 1, fusedScore: 0.75, snapshotVersion: 2 } },
          { record: { recordId: 'record-b', fusedRank: 2, fusedScore: 0.5, snapshotVersion: 2 } },
        ],
      },
      injectedIds: ['record-a'],
      dropped: [{ id: 'record-b', reason: 'jev-k2' }],
      selection: { selectedIds: ['record-a', 'record-b'], unscoredIds: [] },
    })
    expect(trace.excludedRecords).toContainEqual(expect.objectContaining({ recordId: 'record-b', revision: 1 }))
    const traceOutput = process.env.CONTINUUM_TRACE_TEST_OUTPUT
    if (traceOutput !== undefined) {
      const exportedIndexPath = `${traceOutput}.sqlite`
      await copyFile(h.indexPath, exportedIndexPath)
      await writeFile(traceOutput, JSON.stringify({
        userPartition: 'user-a', recallId: trace.recallId, derived: trace, indexPath: exportedIndexPath,
        events, requestView: { turn: 1, step: 1, messages: result.messages },
      }))
    }
  })

  it('does not mark a final fused candidate as excluded by an internal route capacity drop', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'hybrid-route-capacity', limits: { maxCandidates: 2, maxPool: 16, maxRerankCandidates: 16 },
    })
    for (const id of ['record-a', 'record-b']) {
      const source = sourceMessage(h.agent)
      h.service.create(h.agent, {
        id: MemoryId(id), kind: 'fact', scope: 'workspace', content: `red green ${id}`,
        sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }],
      })
    }
    await h.service.whenSettled(h.agent)
    h.ranker.budgetDrops = [
      { routeId: '2', key: { recordId: 'record-a', revision: 1 }, reason: 'route-capacity' },
      { routeId: '2', key: { recordId: 'record-z', revision: 1 }, reason: 'route-capacity' },
    ]
    const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '当前会话 red green' }] })
    const result = await agentEvents(h.ctx, h.agent).waterfall('agent/pre-step', {
      messages: [user], turn: 1, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [user] }))
    expect(result.kind).toBe('enter')
    const db = new DatabaseSync(h.indexPath)
    const row = db.prepare('SELECT payload_json FROM bm25_recall_traces WHERE user_id = ?').get('user-a') as
      { payload_json: string } | undefined
    db.close()
    const trace = JSON.parse(row?.payload_json ?? '{}') as {
      retrievalFacts: { handoff: readonly object[]; excluded: { recordId: string }[] }
      excludedRecords: readonly object[]
    }
    expect(trace.retrievalFacts.handoff).toContainEqual(expect.objectContaining({ recordId: 'record-a', fusedRank: 1 }))
    expect(trace.retrievalFacts.excluded.filter((entry: { recordId: string }) => entry.recordId === 'record-a')).toEqual([])
    expect(trace.excludedRecords).toContainEqual(expect.objectContaining({ recordId: 'record-z', revision: 1 }))
  })

  it('does not dispatch relevance scoring for an empty hybrid candidate set', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'hybrid-empty', limits: { maxCandidates: 1, maxPool: 2, maxRerankCandidates: 2 },
    })
    h.ranker.empty = true
    const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '当前会话 red green' }] })
    const result = await agentEvents(h.ctx, h.agent).waterfall('agent/pre-step', {
      messages: [user], turn: 1, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [user] }))
    expect(result.kind === 'enter' ? result.messages : []).toEqual([user])
    expect(h.selector.calls).toBe(0)
    expect(h.selector.scoredBatches).toBe(0)
  })

  it('discards a draft invalidated during category expansion without rerunning selection or failing the turn', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'hybrid-expansion-conflict', limits: { maxCandidates: 1, maxPool: 2, maxRerankCandidates: 2 },
    })
    const source = sourceMessage(h.agent)
    h.service.create(h.agent, {
      id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content: 'red green alpha',
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }],
    })
    await h.service.whenSettled(h.agent)
    const read = h.ranker.rankStored.bind(h.ranker)
    const stale = Object.assign(new Error('Continuum snapshot changed'), { code: -32041, name: 'JsonRpcResponseError' })
    const rank = vi.spyOn(h.ranker, 'rankStored').mockImplementationOnce(read).mockRejectedValueOnce(stale)
    const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '当前会话 red green' }] })
    const result = await agentEvents(h.ctx, h.agent).waterfall('agent/pre-step', {
      messages: [user], turn: 1, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [user] }))
    expect(result).toMatchObject({ kind: 'enter', messages: [user] })
    expect(rank).toHaveBeenCalledTimes(2)
    expect(h.selector.calls).toBe(1)
    expect(h.selector.scoredBatches).toBe(0)
    expect(h.ranker.fuseCalls).toBe(0)
  })

  it('drops a hybrid result when the read generation is invalidated before selection returns', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', false, {
      sessionId: 'hybrid-stale', limits: { maxCandidates: 1, maxPool: 2, maxRerankCandidates: 2 },
    })
    const source = sourceMessage(h.agent)
    h.service.create(h.agent, {
      id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content: 'red green alpha',
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }],
    })
    await h.service.whenSettled(h.agent)
    h.selector.beforeReturn = () => {
      h.service.controller(h.agent).setSwitch({ enabled: false, mode: 'off', reflexMounted: true })
    }
    const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '当前会话 red green' }] })
    const result = await agentEvents(h.ctx, h.agent).waterfall('agent/pre-step', {
      messages: [user], turn: 1, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages: [user] }))
    expect(result.kind === 'enter' ? result.messages : []).toEqual([user])
    expect(h.selector.scoredBatches).toBe(1)
    expect(h.ranker.fuseCalls).toBe(1)
  })

  it('settles only after the same record reaches SQLite and records its rebuild', async () => {
    vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', 'true')
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const h = await harness(gate)
    const source = sourceMessage(h.agent)
    const created = h.service.create(h.agent, {
      id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content: 'red green',
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: source.seq }],
    })
    let settled = false
    const waiting = h.service.whenSettled(h.agent).then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    release()
    await waiting

    const snapshot = await readSnapshot(h.indexPath)
    expect(snapshot.snapshotVersion).toBe(1)
    expect(snapshot.documents.map(document => document.key)).toEqual([{ recordId: created.id, revision: 1 }])
    const rebuilt = h.agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-index-rebuilt')
    expect(rebuilt.at(-1)).toMatchObject({
      type: 'continuum/memory-index-rebuilt',
      data: { scope: 'bounded', pendingRecords: 0, appliedRecords: [{ recordId: created.id, revision: 1 }] },
    })
  })

  it('chains automatic user-message admission through the same queue without self-waiting', async () => {
    vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', 'true')
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const h = await harness(gate, false, 'user-message')
    sourceMessage(h.agent)
    await Promise.resolve()
    let settled = false
    const waiting = h.service.whenSettled(h.agent).then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    release()
    await waiting

    const snapshot = await readSnapshot(h.indexPath)
    expect(snapshot.snapshotVersion).toBe(1)
    expect(snapshot.documents).toHaveLength(1)
    expect(h.agent.session.snapshotEvents().some(event => event.type === 'continuum/memory-record'
      && event.data.origin === 'user-message' && event.data.record.content === 'red green')).toBe(true)
  })

  it('supersedes and deactivates exact revisions in the shared SQLite projection', async () => {
    vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', 'true')
    const h = await harness(Promise.resolve())
    const source = sourceMessage(h.agent)
    const sourceRefs = [{ sessionId: h.agent.session.id, eventSeq: source.seq }] as const
    const original = h.service.create(h.agent, {
      id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content: 'red green', sourceRefs: [...sourceRefs],
    })
    await h.service.whenSettled(h.agent)
    const transitions = vi.spyOn(ContinuumMemoryIndexStore.prototype, 'transition')
    const creates = vi.spyOn(ContinuumMemoryIndexStore.prototype, 'enqueue')
    const successor = h.service.supersede(h.agent, original.id, 1, {
      id: MemoryId('record-b'), kind: 'fact', scope: 'workspace', content: 'red green', sourceRefs: [...sourceRefs],
    })
    await h.service.whenSettled(h.agent)
    expect(transitions).toHaveBeenCalledTimes(1)
    expect(transitions.mock.calls[0]?.[0].record).toMatchObject({ id: successor.id, revision: 1, status: 'active' })
    expect(transitions.mock.calls[0]?.[2]).toEqual({ recordId: original.id, revision: 1 })
    expect(creates).not.toHaveBeenCalled()

    const afterSupersede = await readSnapshot(h.indexPath)
    expect(afterSupersede.documents.map(document => document.key)).toEqual([{ recordId: successor.id, revision: 1 }])
    const db = new DatabaseSync(h.indexPath)
    const retired = db.prepare('SELECT revision, status FROM bm25_documents WHERE record_id = ? ORDER BY revision').all(original.id)
    db.close()
    expect(retired).toEqual([{ revision: 1, status: 'superseded' }, { revision: 2, status: 'superseded' }])

    h.service.deactivate(h.agent, successor.id, 1)
    await h.service.whenSettled(h.agent)
    const afterDeactivate = await readSnapshot(h.indexPath)
    expect(afterDeactivate.documents).toEqual([])
    expect(afterDeactivate.corpus.filter(row => row.order === 2).map(row => [row.documentCount, row.totalLength])).toEqual([[0, 0]])
  })

  it('does not publish a buffered user label after the replay grant changes', async () => {
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'prefix-invalidation', executionAdmission: 'verified', sharing: 'session', windowSlots: 2,
    })
    const { session } = h.agent
    const gate = Promise.withResolvers<undefined>()
    const boundary = session.append('turn/start', { turn: 1 })
    const classify = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage').mockImplementationOnce(async (_agent, row) => {
      await gate.promise
      return { id: row.id, tags: ['preference'], taxonomy: { version: 'taxonomy-1', sha256: 'a'.repeat(64) } }
    })
    const run = h.service.admitReplayedHistory(h.agent, { replayId: 'prefix', afterSeq: boundary.seq, concurrency: 2 }, async () => {
      for (let i = 0; i < 3; i++) sourceMessage(h.agent)
    })
    try {
      await vi.waitFor(() => { expect(classify).toHaveBeenCalledTimes(2) })
      h.service.controller(h.agent).invalidate()
    } finally {
      gate.resolve(undefined)
      await expect(run).rejects.toThrow('Replay admission changed')
      await h.service.whenSettled(h.agent)
    }
    expect(classify).toHaveBeenCalledTimes(2)
    expect(session.snapshotEvents().some(event => event.type === 'continuum/memory-index'
      && event.data.entry.tags.includes('preference'))).toBe(false)
  })

  it('replenishes a settled replay prefix while a later user is still pending', async () => {
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'prefix-replay', executionAdmission: 'verified', sharing: 'session', windowSlots: 2,
    })
    const { session } = h.agent
    const gate = Promise.withResolvers<undefined>()
    const boundary = session.append('turn/start', { turn: 1 })
    const order: string[] = []
    const classify = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage').mockImplementation(async (_agent, row) => {
      order.push(row.id)
      if (order.length === 2) await gate.promise
      return { id: row.id, tags: ['preference'], taxonomy: { version: 'taxonomy-1', sha256: 'a'.repeat(64) } }
    })
    const tagged = () => session.snapshotEvents().flatMap(event => event.type === 'continuum/memory-index'
      && event.data.entry.tags.includes('preference') ? [String(event.data.entry.id)] : [])
    const run = h.service.admitReplayedHistory(h.agent, { replayId: 'prefix', afterSeq: boundary.seq, concurrency: 2 }, async () => {
      for (let i = 0; i < 4; i++) sourceMessage(h.agent)
    })
    try {
      await vi.waitFor(() => { expect(classify).toHaveBeenCalledTimes(3) })
      expect(tagged()).toEqual(order.slice(0, 1))
    } finally {
      gate.resolve(undefined)
      await run
      await h.service.whenSettled(h.agent)
    }
    expect(order).toHaveLength(4)
    expect(tagged()).toEqual(order)
  })

  it('admits the next window while the prior index is blocked, then settles both in order', async () => {
    const gate = Promise.withResolvers<undefined>()
    const h = await harness(gate.promise, false, 'user-message', true, {
      sessionId: 'paired-replay', executionAdmission: 'verified', sharing: 'session',
    })
    const { session } = h.agent
    const boundary = session.append('turn/start', { turn: 1 })
    const classify = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage')
    const index = vi.spyOn(h.ranker, 'indexDocument')
    const append = async () => { sourceMessage(h.agent) }
    const pair = h.service.admitReplayedHistory(h.agent, {
      replayId: 'paired', afterSeq: boundary.seq, concurrency: 2,
    }, append, new AbortController().signal, append)
    try {
      await vi.waitFor(() => { expect(index).toHaveBeenCalledTimes(1) })
      expect(classify).toHaveBeenCalledTimes(2)
      expect(session.snapshotEvents().some(e => e.type === 'continuum/memory-index-rebuilt')).toBe(false)
    } finally {
      gate.resolve(undefined)
      await pair
      await h.service.whenSettled(h.agent)
    }
    const events = session.snapshotEvents()
    const records = events.flatMap(e => e.type === 'continuum/memory-record' ? [e.data.record.id] : [])
    const applied = events.flatMap(e => e.type === 'continuum/memory-index-rebuilt'
      ? (e.data.appliedRecords ?? []).map(r => r.recordId) : [])
    expect(records).toHaveLength(2)
    expect(applied).toEqual(records.flatMap(id => [id, id]))
    expect(index).toHaveBeenCalledTimes(2)
    expect(classify).toHaveBeenCalledTimes(2)
    const db = new DatabaseSync(h.indexPath, { readOnly: true })
    try {
      for (const table of ['bm25_documents', 'bm25_tags']) {
        const rows = db.prepare(`SELECT record_id FROM ${table} WHERE complete = 1`).all()
        expect(rows.map(row => row.record_id).sort()).toEqual([...records].sort())
      }
    } finally { db.close() }
    expect((await readSnapshot(h.indexPath)).documents).toHaveLength(0)
  })

  it.each([true, false])('keeps live indexing independent of recall and respects sendToJev=%s', async (sendToJev) => {
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'index-only', sharing: 'session', online: 'lexical', executionAdmission: 'verified',
      accessPolicy: { version: 'v1', expiresAt: Date.now() + 60_000, index: true, recall: false, readback: false, sendToJev },
    })
    const users = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage')
    const steps = vi.spyOn(TestAdmitter.prototype, 'judgeExecution')
    h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Meeting on Tuesday.' }] }))
    await h.agent.whenIdle()
    await h.service.whenSettled(h.agent)
    expect(h.service.controller(h.agent).beginRead({ scopes: ['workspace'] })).toBeUndefined()
    expect(h.adapter.requests).toHaveLength(1)
    expect(h.adapter.requests[0]!.messages.some(m => m.source?.kind === 'continuum-memory')).toBe(false)
    const events = h.agent.session.snapshotEvents()
    expect(users.mock.calls.length).toBe(sendToJev ? 1 : 0)
    expect(steps.mock.calls.length).toBe(sendToJev ? 1 : 0)
    expect(events.some(e => e.type === 'continuum/memory-record' && e.data.record.content === 'Meeting on Tuesday.')).toBe(true)
    expect(events.filter(e => e.type === 'continuum/memory-index' && e.data.entry.tags.includes('preference'))).toHaveLength(sendToJev ? 2 : 0)
  })

  it.each([1, 2])('rejects queued work after invalidation with a %i-record allowance', async (maxPendingWrites) => {
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'grant-withdrawal', executionAdmission: 'verified', sharing: 'session', online: 'lexical', windowSlots: 1, maxPendingWrites,
    })
    const hold = Promise.withResolvers<undefined>()
    const classify = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage').mockImplementationOnce(async (_agent, row) => {
      await hold.promise
      return { id: row.id, tags: ['preference'], taxonomy: { version: 'taxonomy-1', sha256: 'a'.repeat(64) } }
    })
    const judge = vi.spyOn(TestAdmitter.prototype, 'judgeExecution')
    h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Held.' }] }))
    try {
      const cutoff = maxPendingWrites === 1 ? 'step/end' : 'turn/end'
      await vi.waitFor(() => { expect(h.agent.session.snapshotEvents().some(event => event.type === cutoff)).toBe(true) })
      expect(classify).toHaveBeenCalledOnce()
      h.service.controller(h.agent).invalidate()
    } finally {
      hold.resolve(undefined)
      await h.agent.whenIdle()
      await h.service.whenSettled(h.agent)
    }
    expect(judge.mock.calls.length).toBe(0)
    const events = h.agent.session.snapshotEvents()
    expect(events.some(e => e.type === 'continuum/memory-index' && e.data.entry.tags.length > 0)).toBe(false)
    expect(events.filter(e => e.type === 'continuum/memory-record')).toHaveLength(1)
  })

  it.each([
    { limit: 'bytes', windowBytes: 15, windowSlots: 4, maxPendingWrites: 8 },
    { limit: 'records', windowBytes: 128, windowSlots: 4, maxPendingWrites: 3 },
    { limit: 'slots', windowBytes: 128, windowSlots: 1, maxPendingWrites: 8 },
  ])('bounds online $limit while another session replays independently', async (limits) => {
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: `online-${limits.limit}-limit`, executionAdmission: 'verified', sharing: 'session', online: 'hybrid', ...limits,
    })
    vi.stubEnv('DSH_HISTORY_DIAGNOSTICS', '1')
    const stderr = vi.spyOn(process.stderr, 'write')
    h.ranker.empty = true
    const gate = Promise.withResolvers<undefined>()
    const users = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage').mockImplementationOnce(async (_agent, row) => {
      await gate.promise
      return { id: row.id, tags: ['preference'], taxonomy: { version: 'taxonomy-1', sha256: 'a'.repeat(64) } }
    })
    const steps = vi.spyOn(TestAdmitter.prototype, 'judgeExecution')
    const peer = await h.ctx.agentLoop.create(SessionId('separate-replay'), { provider: 'recording', model: 'recording' })
    const boundary = peer.session.append('turn/start', { turn: 1 })
    try {
      h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮问题' }] }))
      await vi.waitFor(() => { expect(users).toHaveBeenCalledOnce() })
      const { indexed } = await h.service.admitReplayWindow(peer, { replayId: 'separate', afterSeq: boundary.seq, concurrency: 1 },
        async () => { sourceMessage(peer) }, new AbortController().signal)
      await indexed
      expect(peer.session.snapshotEvents().some(e => e.type === 'continuum/memory-index-rebuilt')).toBe(true)
      await vi.waitFor(() => { expect(h.agent.session.snapshotEvents().some(e => e.type === 'turn/end')).toBe(true) })
      h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Next.' }] }))
      await vi.waitFor(() => { expect(h.agent.session.snapshotEvents().filter(e => e.type === 'step/end')).toHaveLength(2) })
      expect(h.adapter.requests).toHaveLength(2)
      expect(steps.mock.calls.length).toBe(limits.limit === 'records' ? 1 : 0)
      expect(users).toHaveBeenCalledTimes(limits.limit === 'records' ? 3 : 2)
    } finally {
      gate.resolve(undefined)
      await h.agent.whenIdle()
      await h.service.whenSettled(h.agent)
    }
    expect(steps.mock.calls.map(([, input]) => input.candidates.map(row => row.content))).toEqual([['first answer'], ['second answer']])
    expect(users).toHaveBeenCalledTimes(3)
    const events = h.agent.session.snapshotEvents()
    expect(events.filter(e => e.type === 'continuum/memory-record')).toHaveLength(4)
    const prefix = 'DSH_HISTORY_DIAG_ONLINE '
    const loads = stderr.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith(prefix))
      .map(line => JSON.parse(line.slice(prefix.length)) as { slots: number; records: number; bytes: number })
    expect(loads.at(-1)).toEqual({ slots: 0, records: 0, bytes: 0 })
    expect(Math.max(...loads.map(load => load.records))).toBe(limits.limit === 'records' ? 3 : 4)
    expect(Math.max(...loads.map(load => load.slots))).toBe(limits.limit === 'records' ? 2 : 1)
    expect(Math.max(...loads.map(load => load.bytes))).toBeLessThanOrEqual(limits.windowBytes)
    expect(loads).toContainEqual({ slots: 1, records: 1, bytes: 15 })
  })

  it('queues optional execution behind one busy decision slot without blocking the next live turn', async () => {
    const gate = Promise.withResolvers<undefined>()
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'limited-live', executionAdmission: 'verified', sharing: 'session', online: 'hybrid', windowSlots: 1,
    })
    h.ranker.empty = true
    const users = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage').mockImplementationOnce(async (_agent, row) => {
      await gate.promise
      return { id: row.id, tags: ['preference'], taxonomy: { version: 'taxonomy-1', sha256: 'a'.repeat(64) } }
    })
    const steps = vi.spyOn(TestAdmitter.prototype, 'judgeExecution')
    try {
      h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'First question.' }] }))
      await vi.waitFor(() => { expect(users).toHaveBeenCalledOnce() })
      await vi.waitFor(() => { expect(h.agent.session.snapshotEvents().some(event => event.type === 'turn/end')).toBe(true) })
      h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Next question.' }] }))
      await vi.waitFor(() => { expect(h.adapter.requests).toHaveLength(2) })
      expect(steps).not.toHaveBeenCalled()
      expect(users).toHaveBeenCalledOnce()
    } finally {
      gate.resolve(undefined)
      await h.agent.whenIdle()
      await h.service.whenSettled(h.agent)
    }
    expect(users).toHaveBeenCalledTimes(2)
    expect(steps).toHaveBeenCalledTimes(2)
    const applied = h.agent.session.snapshotEvents().filter(e => e.type === 'continuum/memory-index-rebuilt')
    expect(applied.length).toBeGreaterThanOrEqual(4)
  })

  it.each(['lexical', 'hybrid'] as const)('recalls the confirmed correction before indexing finishes in %s', async (online) => {
    const release = Promise.withResolvers<undefined>()
    const h = await harness(release.promise, false, 'user-message', true, {
      sessionId: `fresh-${online}`, executionAdmission: 'verified', sharing: 'session', online,
    })
    const seen = vi.spyOn(h.selector, 'select')
    h.ranker.empty = true
    const ask = (text: string) => {
      h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    }
    try {
      ask('The meeting moved from Monday to Tuesday.')
      await vi.waitFor(() => { expect(h.agent.session.snapshotEvents().some(e => e.type === 'turn/end')).toBe(true) })
      const source = h.agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.source.kind === 'user')!
      h.agent.session.append('user/message', createUserMessage({ source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
        content: [{ type: 'text', text: 'Prior scheduling discussion.' }] }), {
        surfaceOp: { op: 'replace', startSeq: source.seq, endSeq: source.seq }, sourceEventSeqs: [source.seq],
      })
      ask('When is the meeting?')
      await vi.waitFor(() => { expect(h.adapter.requests).toHaveLength(2) })
      const messages = h.adapter.requests[1]!.messages
      expect(messages.some(m => m.source?.kind === 'user' && JSON.stringify(m.content).includes('Tuesday'))).toBe(false)
      expect(seen.mock.calls.at(-1)?.[1].candidates.filter(c => c.excerpt.includes('Tuesday'))).toHaveLength(1)
      const recall = messages.find(m => m.source?.kind === 'continuum-memory')
      expect(JSON.stringify(recall?.content)).toContain('The meeting moved from Monday to Tuesday.')
      if (online === 'hybrid') expect(h.agent.session.snapshotEvents().some(e => e.type === 'continuum/memory-index-rebuilt')).toBe(false)
    } finally {
      release.resolve(undefined)
      await h.agent.whenIdle()
      await h.service.whenSettled(h.agent)
    }
  })

  for (const online of ['lexical', 'hybrid'] as const) {
    it.each(['user', 'assistant', 'tool'])('answers the next turn before pending %s work settles in ' + online, async (kind) => {
      const gate = Promise.withResolvers<undefined>()
      const h = await harness(Promise.resolve(), false, 'user-message', true, {
        sessionId: `live-${online}-${kind}`, executionAdmission: 'verified', sharing: 'session', online, withTool: kind === 'tool',
      })
      h.ranker.empty = true
      let waiting = false
      const hold = async () => { waiting = true; await gate.promise }
      if (kind === 'user') {
        const classify = TestAdmitter.prototype.classifyStoredMessage.bind(h.ctx.continuumMemoryAdmitter)
        vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage').mockImplementationOnce(async function (this: TestAdmitter, ...args) {
          await hold()
          return classify.apply(this, args)
        })
      } else {
        const judge = TestAdmitter.prototype.judgeExecution.bind(h.ctx.continuumMemoryAdmitter)
        vi.spyOn(TestAdmitter.prototype, 'judgeExecution').mockImplementation(async function (this: TestAdmitter, ...args) {
          if (args[1].candidates.some(c => c.content === (kind === 'tool' ? 'tool confirmation' : 'first answer'))) await hold()
          return judge.apply(this, args)
        })
      }
      const ask = (text: string) => {
        h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
      }
      try {
        ask('The meeting moved to Tuesday.')
        await vi.waitFor(() => { expect(waiting).toBe(true) })
        await vi.waitFor(() => { expect(h.agent.session.snapshotEvents().some(e => e.type === 'turn/end')).toBe(true) })
        ask('What is the capital of Spain?')
        await vi.waitFor(() => {
          expect(h.agent.session.snapshotEvents().some(e => e.type === 'assistant/message'
            && e.data.message.content.some(block => block.type === 'text' && block.text === 'second answer'))).toBe(true)
        })
        expect(h.adapter.requests).toHaveLength(kind === 'tool' ? 3 : 2)
        let done = false
        void h.service.whenSettled(h.agent).then(() => { done = true })
        await Promise.resolve()
        expect(done).toBe(false)
      } finally {
        gate.resolve(undefined)
        await h.agent.whenIdle()
        await h.service.whenSettled(h.agent)
      }
      const events = h.agent.session.snapshotEvents()
      expect(events.filter(e => e.type === 'turn/end')).toHaveLength(2)
      expect(events.some(e => e.type === 'continuum/memory-record' && e.data.record.content === 'first answer')).toBe(true)
    })
  }

  it('hands off local-only live indexing without calling Jev or blocking a follow-up', async () => {
    const gate = Promise.withResolvers<undefined>()
    const h = await harness(gate.promise, false, 'user-message', true, {
      sessionId: 'local-only', sharing: 'session', online: 'hybrid',
      accessPolicy: { version: 'local', expiresAt: Date.now() + 60_000, index: true, recall: false, readback: false, sendToJev: false },
    })
    const classify = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage')
    const indexing = vi.spyOn(h.ranker, 'indexDocument')
    const ask = (text: string) => {
      h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    }
    const { session } = h.agent
    try {
      ask('Remember the appointment.')
      await vi.waitFor(() => { expect(indexing).toHaveBeenCalledOnce() })
      await vi.waitFor(() => { expect(session.snapshotEvents().some(e => e.type === 'turn/end')).toBe(true) })
      ask('What is the capital of Spain?')
      await vi.waitFor(() => { expect(h.adapter.requests).toHaveLength(2) })
      expect(session.snapshotEvents().some(e => e.type === 'continuum/memory-index-rebuilt')).toBe(false)
    } finally {
      gate.resolve(undefined)
      await h.agent.whenIdle()
      await h.service.whenSettled(h.agent)
    }
    expect(classify).not.toHaveBeenCalled()
    expect(indexing).toHaveBeenCalledTimes(2)
    expect(session.snapshotEvents().filter(e => e.type === 'continuum/memory-index-rebuilt')).toHaveLength(2)
  })

  it('commits a live document before delayed labels, then adds only its own labels once', async () => {
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'late-live', sharing: 'session', online: 'hybrid',
    })
    const release = Promise.withResolvers<undefined>()
    const classify = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage').mockImplementationOnce(async (_agent, row) => {
      await release.promise
      return { id: row.id, tags: ['preference'], taxonomy: { version: 'taxonomy-1', sha256: 'a'.repeat(64) } }
    })
    const index = vi.spyOn(h.ranker, 'indexDocument')
    const { session } = h.agent
    const id = `${session.id}:${sourceMessage(h.agent).seq}`
    const confirmations = () => session.snapshotEvents().flatMap(e => e.type === 'continuum/memory-index-rebuilt'
      ? (e.data.appliedRecords ?? []).map(row => row.recordId) : [])
    try {
      await vi.waitFor(() => { expect(confirmations()).toEqual([id]) })
      const db = new DatabaseSync(h.indexPath, { readOnly: true })
      try {
        expect(db.prepare('SELECT record_id FROM bm25_documents WHERE complete=1').all()).toEqual([{ record_id: id }])
        expect(db.prepare('SELECT record_id FROM bm25_tags').all()).toEqual([])
      } finally { db.close() }
    } finally {
      release.resolve(undefined)
      await h.service.whenSettled(h.agent)
    }
    expect(index).toHaveBeenCalledOnce()
    expect(classify).toHaveBeenCalledOnce()
    expect(confirmations()).toEqual([id, id])
    const db = new DatabaseSync(h.indexPath, { readOnly: true })
    try {
      expect(db.prepare('SELECT record_id, tags_json FROM bm25_tags WHERE complete=1').all())
        .toEqual([{ record_id: id, tags_json: '["preference"]' }])
    } finally { db.close() }
  })

  it('pairs ready live labels with each original document without waiting for another turn', async () => {
    const gate = Promise.withResolvers<undefined>()
    const h = await harness(gate.promise, false, 'user-message', true, {
      sessionId: 'paired-live', sharing: 'session', online: 'hybrid',
    })
    const classify = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage')
    const begins = vi.spyOn(DatabaseSync.prototype, 'exec')
    const { session } = h.agent
    const ids = Array.from({ length: 3 }, () => `${session.id}:${sourceMessage(h.agent).seq}`)
    try {
      await vi.waitFor(() => {
        expect(session.snapshotEvents().filter(e => e.type === 'continuum/memory-index' && e.data.entry.taxonomy)).toHaveLength(3)
      })
      expect(session.snapshotEvents().some(e => e.type === 'continuum/memory-index-rebuilt')).toBe(false)
    } finally {
      gate.resolve(undefined)
      await h.service.whenSettled(h.agent)
    }
    const transactions = begins.mock.calls.filter(([sql]) => sql === 'BEGIN IMMEDIATE').length
    begins.mockRestore()
    expect(classify).toHaveBeenCalledTimes(3)
    const db = new DatabaseSync(h.indexPath, { readOnly: true })
    try {
      expect(db.prepare(`SELECT d.record_id, t.tags_json FROM bm25_documents d JOIN bm25_tags t
        USING (user_id, scope, record_id, revision) WHERE d.complete=1 AND t.complete=1 ORDER BY d.rowid`).all())
        .toEqual(ids.map(record_id => ({ record_id, tags_json: '["preference"]' })))
    } finally { db.close() }
    expect(session.snapshotEvents().filter(e => e.type === 'continuum/memory-index-rebuilt')).toHaveLength(6)
    // One store initialization plus at most one transaction per document and its ready labels.
    expect(transactions).toBeLessThanOrEqual(4)
  })

  it.each([
    { windowBytes: 1024, expected: 2 },
    { windowBytes: 9, expected: 1 },
  ])('tokenizes rolling replay originals within $windowBytes bytes before the first decision settles', async ({ windowBytes, expected }) => {
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'replay-prepare', executionAdmission: 'verified', sharing: 'session', windowSlots: 2, windowBytes,
    })
    const release = Promise.withResolvers<undefined>()
    const classify = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage').mockImplementationOnce(async (_agent, row) => {
      await release.promise
      return { id: row.id, tags: ['preference'], taxonomy: { version: 'taxonomy-1', sha256: 'a'.repeat(64) } }
    })
    const tokenize = vi.spyOn(h.ranker, 'indexDocument')
    const { session } = h.agent
    session.append('turn/start', { turn: 1 })
    const signal = new AbortController().signal
    const ids: string[] = []
    const replay = () => h.service.admitReplayWindow(h.agent, {
      replayId: 'prepare', afterSeq: SessionSeq(Number(session.seq) - 1), concurrency: 1,
    }, async () => { ids.push(`${session.id}:${sourceMessage(h.agent).seq}`) }, signal)
    const first = replay()
    try {
      await vi.waitFor(() => { expect(classify).toHaveBeenCalledOnce() })
      await replay()
      await replay()
      // Each source contains nine UTF-8 bytes and retains its reservation until submission.
      expect(tokenize).toHaveBeenCalledTimes(expected)
      expect(session.snapshotEvents().some(e => e.type === 'continuum/memory-index-rebuilt')).toBe(false)
    } finally {
      release.resolve(undefined)
      await (await first).indexed
      await h.service.whenSettled(h.agent)
    }
    expect(tokenize).toHaveBeenCalledTimes(3)
    expect(classify).toHaveBeenCalledTimes(3)
    const applied = session.snapshotEvents().flatMap(e => e.type === 'continuum/memory-index-rebuilt'
      ? e.data.appliedRecords?.map(row => row.recordId) ?? [] : [])
    expect(applied).toEqual(ids.flatMap(id => [id, id]))
    const db = new DatabaseSync(h.indexPath, { readOnly: true })
    try {
      expect(db.prepare(`SELECT d.record_id, t.tags_json FROM bm25_documents d JOIN bm25_tags t
        USING (user_id, scope, record_id, revision) WHERE d.complete=1 AND t.complete=1 ORDER BY d.rowid`).all())
        .toEqual(ids.map(record_id => ({ record_id, tags_json: '["preference"]' })))
    } finally { db.close() }
  })

  it('discards a prepared replay document after cancellation without publishing an index confirmation', async () => {
    const gate = Promise.withResolvers<undefined>()
    const h = await harness(gate.promise, false, 'user-message', true, {
      sessionId: 'replay-prepare-cancel', executionAdmission: 'verified', sharing: 'session',
    })
    const { session } = h.agent
    const boundary = session.append('turn/start', { turn: 1 })
    const cancel = new AbortController()
    const tokenize = vi.spyOn(h.ranker, 'indexDocument')
    const enqueue = vi.spyOn(ContinuumMemoryIndexStore.prototype, 'enqueue')
    const { indexed } = await h.service.admitReplayWindow(h.agent, {
      replayId: 'prepare-cancel', afterSeq: boundary.seq, concurrency: 1,
    }, async () => { sourceMessage(h.agent) }, cancel.signal)
    try {
      await vi.waitFor(() => { expect(tokenize).toHaveBeenCalledOnce() })
    } finally {
      cancel.abort(new Error('Cancelled during tokenization'))
      gate.resolve(undefined)
    }
    await expect(indexed).rejects.toThrow('Cancelled during tokenization')
    await h.service.whenSettled(h.agent)
    expect(enqueue).not.toHaveBeenCalled()
    expect(session.snapshotEvents().some(e => e.type === 'continuum/memory-index-rebuilt')).toBe(false)
  })

  it('joins an early tokenizer failure to its replay window and reports the queued operation, not its text', async () => {
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'replay-prepare-error', executionAdmission: 'verified', sharing: 'session',
    })
    const { session } = h.agent
    const boundary = session.append('turn/start', { turn: 1 })
    vi.stubEnv('DSH_HISTORY_DIAGNOSTICS', '1')
    const log = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const tokenize = vi.spyOn(h.ranker, 'indexDocument').mockRejectedValueOnce(new Error('Invalid document'))
    const { indexed } = await h.service.admitReplayWindow(h.agent, {
      replayId: 'prepare-error', afterSeq: boundary.seq, concurrency: 1,
    }, async () => { sourceMessage(h.agent) }, new AbortController().signal)
    await expect(indexed).rejects.toThrow('Replay index is unconfirmed')
    const lines = log.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith('DSH_HISTORY_DIAG_INDEX '))
    log.mockRestore()
    const events = session.snapshotEvents()
    expect(tokenize).toHaveBeenCalledOnce()
    expect(events.some(e => e.type === 'continuum/memory-index-rebuilt')).toBe(false)
    const queued = events.filter(e => e.type === 'continuum/memory-index-queued')
    expect(queued).toHaveLength(2)
    const duration: unknown = expect.any(Number)
    expect(lines.map((line): unknown => JSON.parse(line.slice('DSH_HISTORY_DIAG_INDEX '.length))))
      .toEqual(queued.map(event => ({ queuedSeq: event.seq, queueMs: duration, runMs: duration, completed: false })))
  })

  it('replenishes fresh windows while SQLite waits, never publishing progress out of order', async () => {
    const gate = Promise.withResolvers<undefined>()
    const h = await harness(gate.promise, false, 'user-message', true, {
      sessionId: 'rolling-replay', executionAdmission: 'verified', sharing: 'session',
    })
    const { session } = h.agent
    const classify = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage')
    session.append('turn/start', { turn: 1 })
    const signal = new AbortController().signal
    const order: number[] = []
    const begins = vi.spyOn(DatabaseSync.prototype, 'exec')
    const jobs = Array.from({ length: 3 }, (_, i) => h.service.admitReplayWindow(h.agent, {
      replayId: 'rolling', afterSeq: SessionSeq(Number(session.seq) - 1), concurrency: 1,
    }, async () => { sourceMessage(h.agent) }, signal).then(({ indexed }) => {
      return indexed.then(() => { order.push(i) })
    }))
    try {
      await vi.waitFor(() => { expect(classify).toHaveBeenCalledTimes(3) })
      expect(order).toEqual([])
    } finally {
      gate.resolve(undefined)
      await Promise.all(jobs)
    }
    const transactions = begins.mock.calls.filter(([sql]) => sql === 'BEGIN IMMEDIATE').length
    begins.mockRestore()
    expect(order).toEqual([0, 1, 2])
    // One store initialization and one transaction per record, including its settled tags.
    expect(transactions).toBeLessThanOrEqual(4)
    expect(classify).toHaveBeenCalledTimes(3)
    expect(session.snapshotEvents().filter(e => e.type === 'continuum/memory-index-rebuilt')).toHaveLength(6)
  })

  it('resumes a rejected second writer without reclassifying or rebuilding a committed first window', async () => {
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'paired-interrupted', executionAdmission: 'verified', sharing: 'session', coverage: true,
    })
    const boundary = h.agent.session.append('turn/start', { turn: 1 })
    const scope = { replayId: 'retry-pair', afterSeq: boundary.seq, concurrency: 2 }
    const index = vi.spyOn(h.ranker, 'indexDocument')
    const classify = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage')
    const first = async () => { sourceMessage(h.agent) }
    const fail = async () => { throw new Error('second window interrupted') }
    await expect(h.service.admitReplayedHistory(h.agent, scope, first, undefined, fail)).rejects.toThrow('second window interrupted')
    expect(index).toHaveBeenCalledTimes(1)
    await h.service.admitReplayedHistory(h.agent, scope, async () => {})
    await h.service.whenSettled(h.agent)
    expect(index).toHaveBeenCalledTimes(1)
    expect(classify).toHaveBeenCalledTimes(1)
    const db = new DatabaseSync(h.indexPath)
    try {
      db.exec('DELETE FROM bm25_tags')
      await h.service.admitReplayedHistory(h.agent, scope, async () => {})
      await h.service.whenSettled(h.agent)
      expect(db.prepare('SELECT complete FROM bm25_tags').all()).toEqual([{ complete: 1 }])
      expect(index).toHaveBeenCalledTimes(1)
      expect(classify).toHaveBeenCalledTimes(1)
    } finally { db.close() }
  })

  it('indexes both sources of a fresh replay turn in source order before advancing', async () => {
    vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', 'true')
    const h = await harness(Promise.resolve(), false, 'user-message', true, {
      sessionId: 'hybrid-replay-order', executionAdmission: 'verified',
    })
    const { session } = h.agent
    const boundary = session.append('turn/start', { turn: 1 })
    await h.service.admitReplayedHistory(h.agent, { replayId: 'ordered', afterSeq: boundary.seq }, async () => {
      session.append('step/start', { turn: 1, step: 1 })
      sourceMessage(h.agent)
      session.append('assistant/message', {
        turn: 1, step: 1, stream: [], message: createAssistantMessage({
          content: [{ type: 'text', text: 'red green' }], source: { provider: 'imported-history', model: 'unknown' },
        }),
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    })
    await h.service.whenSettled(h.agent)
    const events = session.snapshotEvents()
    const records = events.flatMap(e => e.type === 'continuum/memory-record' ? [e.data.record.id] : [])
    const applied = events.flatMap(e => e.type === 'continuum/memory-index-rebuilt'
      ? (e.data.appliedRecords ?? []).map(r => r.recordId) : [])
    expect(records).toHaveLength(2)
    expect([...new Set(applied)]).toEqual(records)
    const snapshot = await readSnapshot(h.indexPath)
    expect(snapshot.documents).toHaveLength(2)
    const db = new DatabaseSync(h.indexPath, { readOnly: true })
    try {
      expect(db.prepare('SELECT record_id FROM bm25_tags WHERE complete = 1').all()).toHaveLength(2)
    } finally { db.close() }
  })

  it('commits an execution record before applying its hybrid tags', async () => {
    const h = await harness(Promise.resolve(), false, 'explicit', true, {
      sessionId: 'hybrid-execution-order', executionAdmission: 'verified',
    })
    const warnings = vi.spyOn(h.ctx.logger, 'warn')
    h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'run once' }] }))
    await h.agent.whenIdle()
    await h.service.whenSettled(h.agent)
    expect(warnings.mock.calls).toEqual([])
    expect(h.ctx.get('continuumMemoryAdmitter')).toBeInstanceOf(TestAdmitter)
    expect((h.ctx.get('continuumMemoryAdmitter') as TestAdmitter).executionCalls).toBe(1)

    const db = new DatabaseSync(h.indexPath)
    const documents = db.prepare("SELECT record_id FROM bm25_documents WHERE origin = 'execution'").all()
    const tags = db.prepare('SELECT record_id, taxonomy_version, tags_json, complete FROM bm25_tags').all()
    db.close()
    expect(documents).toHaveLength(1)
    expect(tags).toEqual([expect.objectContaining({
      record_id: documents[0]!.record_id, taxonomy_version: 'taxonomy-1', tags_json: '["preference"]', complete: 1,
    })])
  })

  it.each(['document', 'tags'] as const)('repairs only the missing replay %s without reclassification', async (failure) => {
    const h = await harness(Promise.resolve(), false, 'user-message', true)
    const index = vi.spyOn(h.ranker, 'indexDocument')
    const tags = vi.spyOn(ContinuumMemoryIndexStore.prototype, 'applyTags')
    const classify = vi.spyOn(TestAdmitter.prototype, 'classifyStoredMessage')
    sourceMessage(h.agent)
    await h.service.whenSettled(h.agent)
    if (failure === 'document') index.mockRejectedValueOnce(new Error('index wait timeout'))
    else tags.mockRejectedValueOnce(new Error('tag write unavailable'))
    sourceMessage(h.agent)
    await h.service.whenSettled(h.agent)
    expect(await h.ctx.sessions.flush(h.agent.session)).toBe(true)
    const signal = new AbortController().signal
    const check = () => h.service.reconcileReplayIndexes!(h.agent, h.agent.session.snapshotEvents(), signal)
    expect(await check()).toEqual({ complete: true, changed: true })
    expect(await check()).toEqual({ complete: true, changed: false })
    expect(index).toHaveBeenCalledTimes(failure === 'document' ? 3 : 2)
    expect(classify).toHaveBeenCalledTimes(2)
    const db = new DatabaseSync(h.indexPath, { readOnly: true })
    try {
      expect(db.prepare('SELECT record_id FROM bm25_documents WHERE complete = 1').all()).toHaveLength(2)
      expect(db.prepare('SELECT record_id FROM bm25_tags WHERE complete = 1').all()).toHaveLength(2)
    } finally { db.close() }
  })

  it('projects settled tags after the hybrid record is committed', async () => {
    const h = await harness(Promise.resolve(), false, 'user-message', true)
    expect(h.ctx.get('continuumMemoryAdmitter')).toBeInstanceOf(TestAdmitter)
    sourceMessage(h.agent)
    await Promise.resolve()
    await h.service.whenSettled(h.agent)

    const db = new DatabaseSync(h.indexPath)
    const row = db.prepare('SELECT taxonomy_version, tags_json, complete FROM bm25_tags').get() as
      { taxonomy_version: string; tags_json: string; complete: number } | undefined
    db.close()
    expect(row).toEqual({ taxonomy_version: 'taxonomy-1', tags_json: '["preference"]', complete: 1 })
  })

  it.each(['ranker-error', 'missing-source'] as const)('keeps the fact but leaves %s unsettled without a rebuild', async (kind) => {
    const h = await harness(Promise.resolve(), kind === 'ranker-error')
    const source = sourceMessage(h.agent)
    const created = h.service.create(h.agent, {
      id: MemoryId('record-a'), kind: 'fact', scope: 'workspace', content: 'red green',
      sourceRefs: [{ sessionId: h.agent.session.id, eventSeq: kind === 'missing-source' ? SessionSeq(999) : source.seq }],
    })
    await h.service.whenSettled(h.agent)

    const ticket = h.service.controller(h.agent).beginRead({ scopes: ['workspace'] })
    expect(
      ticket !== undefined && h.service.controller(h.agent).authorizedCorpus(ticket)?.some(record => record.id === created.id),
    ).toBe(true)
    expect(created.status).toBe('active')
    const snapshot = await readSnapshot(h.indexPath)
    expect(snapshot.documents).toEqual([])
    const events = h.agent.session.snapshotEvents()
    expect(events.some(event => event.type === 'continuum/memory-record' && event.data.record.id === created.id)).toBe(true)
    expect(events.some(event => event.type === 'continuum/memory-index-queued' && event.data.recordId === created.id)).toBe(true)
    expect(events.some(event => event.type === 'continuum/memory-index-rebuilt'
      && event.data.appliedRecords?.some(record => record.recordId === created.id))).toBe(false)
  })

  it('replays an incomplete record exactly once after reopening its Session', async () => {
    vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', 'true')
    const first = await harness(Promise.resolve(), false, 'user-message')
    first.ranker.incompleteNext = true
    sourceMessage(first.agent)
    await Promise.resolve()
    await first.service.whenSettled(first.agent)
    const seed = first.agent.session.snapshotEvents()
    expect(seed.some(event => event.type === 'continuum/memory-record')).toBe(true)
    let db = new DatabaseSync(first.indexPath)
    let checkpoint = db.prepare('SELECT status, payload_json FROM bm25_checkpoints').get() as
      { status: string; payload_json: string }
    expect(checkpoint.status).toBe('failed')
    expect((JSON.parse(checkpoint.payload_json) as { unexamined: readonly object[] }).unexamined).toEqual([{ start: 1, end: 9, reason: 'max-grams' }])
    db.close()
    await first.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(first.ctx), 1)

    const stored = seed.find(event => event.type === 'continuum/memory-record')
    if (stored?.type !== 'continuum/memory-record' || stored.data.attemptId === undefined
      || stored.data.writeId === undefined || stored.data.origin === undefined) throw new Error('missing recorded write identity')
    const replay = new ContinuumMemoryIndexStore({ userPartition: 'user-a', algorithm: ALGORITHM, path: first.indexPath })
    readers.push(replay)
    await replay.open()
    const replaySources = stored.data.record.sourceRefs.map(ref => ({
      ...ref, time: seed.find(event => event.seq === ref.eventSeq)?.time ?? 0,
    }))
    await replay.enqueue({
      userPartition: 'user-a', record: stored.data.record,
      attribution: { writeId: stored.data.writeId, attemptId: stored.data.attemptId, origin: stored.data.origin },
      sources: [replaySources[0]!, ...replaySources.slice(1)],
    }, contribution)
    const snapshot = await readSnapshot(first.indexPath)
    expect(snapshot.snapshotVersion).toBe(1)
    expect(snapshot.documents).toHaveLength(1)
    db = new DatabaseSync(first.indexPath)
    checkpoint = db.prepare('SELECT status, payload_json FROM bm25_checkpoints').get() as
      { status: string; payload_json: string }
    const count = db.prepare('SELECT COUNT(*) AS count FROM bm25_documents').get() as { count: number }
    db.close()
    expect(checkpoint.status).toBe('committed')
    expect(count.count).toBe(1)
  })
})
