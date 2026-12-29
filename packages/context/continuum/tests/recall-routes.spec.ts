import { describe, expect, it, vi } from 'vitest'
import { MemoryId, type MemoryRecord } from '../src/records.ts'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type {
  CandidateGroups, FusionResult, FusedRecord, HybridDraft, HybridRankingLimits, L1GateEvidence,
  MemoryTagProjection, RankedRoute, RankedRouteRow, SnapshotSelector,
} from '../src/bm25-types.ts'
import type { ContinuumHybridTextRanker, L1QueryCategories } from '../src/l1.ts'
import {
  applyL1Gate, assertHybridLimits, buildHybridDraft, completeHybridRecall,
  preferHybridPeer, toMemoryCandidates, type HybridRecallCompletion, type HybridRecallRequest,
} from '../src/recall-routes.ts'

const sessionId = SessionId('session-a')
const selector: SnapshotSelector = {
  userPartition: 'longmemeval', algorithmVersion: 'algo-1', indexPath: '/tmp/index.sqlite', scopes: ['workspace'],
}

function limits(overrides: Partial<HybridRankingLimits> = {}): HybridRankingLimits {
  return {
    maxPool: 16, maxRerankCandidates: 8, maxCandidates: 4, routeAbove: 16,
    rrfK: 60, bm25K1: 1.2, bm25B: 0.75, maxQueryTermsPerStatement: 64, queryCacheEntries: 8,
    maxPostingRows: 128, maxSourceSpansPerTerm: 4, protectLexicalRecall: false, ...overrides,
  }
}

function key(recordId: string, revision = 1): { recordId: string; revision: number } {
  return { recordId, revision }
}

function row(recordId: string, score: number, revision = 1): RankedRouteRow {
  return { key: key(recordId, revision), score, rank: 0, matchedTerms: ['term'], sourceSpans: [{ start: 0, end: 2 }] }
}

function route(routeId: RankedRoute['routeId'], ...rows: RankedRouteRow[]): RankedRoute {
  return { routeId, rows }
}

function directRoutes(rows: readonly RankedRouteRow[] = []): readonly RankedRoute[] {
  return (['2', '3', '4', '5', '6', '7', '8'] as const).map(routeId => route(routeId, ...(routeId === '2' ? rows : [])))
}

function draftWith(
  metadata: RankedRoute, direct: readonly RankedRoute[] = directRoutes([]), extra: Partial<HybridDraft> = {},
): HybridDraft {
  return {
    snapshotVersion: 7, directRoutes: direct, metadataRoute: metadata, candidateKeys: [], unranked: [],
    budgetDrops: [], unsettled: [], ...extra,
  }
}

function fused(recordId: string, fusedScore: number, revision = 1): FusedRecord {
  return { recordId, revision, fusedRank: 0, fusedScore, routeContributions: { metadata: fusedScore } }
}

function projection(recordId: string, tags: readonly string[], overrides: Partial<MemoryTagProjection> = {}): MemoryTagProjection {
  return {
    userPartition: 'longmemeval', scope: 'workspace', key: key(recordId), tags,
    taxonomy: { version: 'l1-v1', sha256: 'abc' }, complete: true, ...overrides,
  }
}

interface RankerCalls {
  readonly rankStored: { selector: SnapshotSelector; query: string; groups: CandidateGroups; limits: HybridRankingLimits }[]
  readonly fuse: { selector: SnapshotSelector; routes: readonly RankedRoute[] }[]
}

/** Test double: only the worker boundary is replaced; gate, truncation and ordering stay under test. */
function ranker(options: {
  draft?: HybridDraft
  completed?: HybridDraft
  fusion?: (routes: readonly RankedRoute[]) => FusionResult
  calls?: RankerCalls
}): ContinuumHybridTextRanker {
  const calls = options.calls
  return {
    untaggedLimit: 2,
    indexDocument: vi.fn(),
    rank: vi.fn(),
    async rankStored(selected, query, groups, rankedLimits) {
      calls?.rankStored.push({ selector: selected, query, groups, limits: rankedLimits })
      return groups.l1 === undefined ? (options.draft as HybridDraft) : (options.completed as HybridDraft)
    },
    async fuse(selected, routes) {
      calls?.fuse.push({ selector: selected, routes })
      return options.fusion === undefined
        ? { fusedCases: [], unranked: [] }
        : options.fusion(routes)
    },
  }
}

function calls(): RankerCalls {
  return { rankStored: [], fuse: [] }
}

function categories(tags: readonly string[] = ['home']): L1QueryCategories {
  return { taxonomy: { version: 'l1-v1', sha256: 'abc' }, tags }
}

function completion(
  overrides: { [K in keyof HybridRecallCompletion]?: HybridRecallCompletion[K] | undefined } = {},
): HybridRecallCompletion {
  return { selector, query: 'q', metadata: [], limits: limits(), tags: [], ...overrides } as HybridRecallCompletion
}

function request(overrides: Partial<HybridRecallRequest> = {}): HybridRecallRequest {
  return { selector, query: 'q', metadata: [], limits: limits(), ...overrides }
}

function record(id: string, content = 'The migration is Friday.', revision = 1): MemoryRecord {
  return {
    id: MemoryId(id), revision, kind: 'fact', scope: 'workspace', content, status: 'active',
    sourceRefs: [{ sessionId, eventSeq: SessionSeq(0) }],
  }
}

function recordsOf(...items: readonly MemoryRecord[]): ReadonlyMap<string, MemoryRecord> {
  return new Map(items.map(item => [JSON.stringify([String(item.id), item.revision]), item]))
}

describe('recall route orchestration', () => {
  it('does not gate or truncate the full recall union before keep/drop decisions', async () => {
    const ids = Array.from({ length: 201 }, (_, i) => `row-${i}`)
    const draft = draftWith(route('metadata'), directRoutes(ids.map(id => row(id, 1))))
    const rank = ranker({ draft, fusion: () => ({ fusedCases: ids.map((id, i) => fused(id, 201 - i)), unranked: [] }) })
    const plan = await completeHybridRecall(rank, draft, completion({
      limits: limits({ maxPool: 201, maxRerankCandidates: 128, maxCandidates: 128, rankAll: true }),
      categories: categories([]),
    }), new AbortController().signal)
    expect(plan.jevCandidates.map(key => key.recordId)).toEqual(ids)
    expect(plan.capacityDrops).toEqual([])
    expect(plan.gateEvidence.triggered).toBe(false)
  })

  it('reserves at most one unprotected slot for a linked record in the same fusion snapshot', async () => {
    const draft = draftWith(route('metadata', row('a', 4), row('b', 2)), directRoutes([row('c', 2), row('d', 1)]))
    const rank = ranker({ draft, fusion: () => ({ fusedCases: ['a', 'b', 'c', 'd'].map((id, i) => fused(id, 4 - i)), unranked: [] }) })
    const config = limits({ maxRerankCandidates: 3, maxCandidates: 2, protectLexicalRecall: true })
    const plan = await completeHybridRecall(rank, draft, completion({ limits: config }), new AbortController().signal)
    const original = plan.jevCandidates.map(key => key.recordId)
    expect(original).toEqual(['a', 'b', 'c'])
    const revised = preferHybridPeer(plan, key('a'), [key('d')], config)
    expect(revised.jevCandidates.map(key => key.recordId)).toEqual(['a', 'c', 'd'])
    expect(revised.fusedCases).toEqual(plan.fusedCases)
    expect(revised.capacityDrops).toEqual([key('b')])
    for (const peer of [key('d', 2), key('absent'), key('c')]) expect(preferHybridPeer(plan, key('a'), [peer], config)).toBe(plan)
    expect(preferHybridPeer({ ...plan, active: false }, key('a'), [key('d')], config).jevCandidates).toEqual(plan.jevCandidates)
  })

  it('offers single-word and same-segment evidence to the hybrid selector without widening its authorized snapshot', async () => {
    const fact = (id: string, seq: number, content: string, segment: number, scope = 'workspace'): MemoryRecord => {
      const source = { sessionId, eventSeq: SessionSeq(seq) }
      return {
        ...record(id, content), scope, sourceRefs: [source],
        sourceTimes: [{ source, role: 'user', sourceSessionIndex: segment, messageIndex: seq, rawMessageIndex: seq, statementTime: null }],
      }
    }
    const anchor = fact('seed', 5, 'My parrot is called Kiwi.', 2)
    const peer = fact('detail', 34, `${'context '.repeat(80)}Kiwi has red feathers.`, 2)
    const authorized = [anchor, peer, fact('other', 7, 'Kiwi is green.', 3), fact('denied', 4, 'parrot', 2, 'private')]
    const subject = 'What colour is my parrot?'
    const options = {
      ...request({ query: `Current Date: 2026/01/03 (Sat) 00:42\n${subject}` }), selector: { ...selector, currentSessionId: sessionId }, authorized,
    }
    const spy = calls()
    const initial = draftWith(route('metadata'))
    const rank = ranker({ draft: initial, calls: spy, fusion: routes => ({
      fusedCases: routes.flatMap(route => route.rows.map(row => fused(row.key.recordId, row.score))), unranked: [],
    }) })
    const signal = new AbortController().signal
    const result = await buildHybridDraft(rank, options, signal)
    expect(spy.rankStored[0]?.query).toBe(subject)
    expect(result.candidateKeys).toEqual([key('seed'), key('detail')])
    expect(result.metadataRoute.rows.map(row => row.matchedTerms)).toEqual([['parrot'], []])
    expect(result.directRoutes.flatMap(route => route.rows)).toEqual([])
    const plan = await completeHybridRecall(rank, result, { ...options, tags: [] }, signal)
    const candidates = toMemoryCandidates(plan, recordsOf(...authorized), { maxExcerptBytes: 48 }).candidates
    expect(candidates.map(item => item.id)).toEqual(['seed', 'detail'])
    expect(candidates[1]?.excerpt).toContain('Kiwi has red feathers.')
    expect(candidates[1]?.lexicalHit).toBe(false)
    const unsettled = draftWith(route('metadata'), [], { unsettled: [{ reason: 'max-posting-rows' }] })
    expect((await buildHybridDraft(ranker({ draft: unsettled }), options, signal)).candidateKeys).toEqual([])
  })

  it('uses each matching turn to nominate its own reply and follow-up without borrowing a different conversation', async () => {
    const fact = (id: string, index: number, content: string, role: 'user' | 'assistant' = 'user', segment = 1): MemoryRecord => {
      const source = { sessionId, eventSeq: SessionSeq(index + 10) }
      return { ...record(id, content), sourceRefs: [source], sourceTimes: [{ source, role, sourceSessionIndex: segment,
        messageIndex: index, rawMessageIndex: index, statementTime: null }] }
    }
    const authorized = [
      fact('initial', 0, 'The relay has two options.'),
      fact('second', 4, 'Which relay setting uses copper?'),
      fact('reply', 5, 'Use the left terminal.', 'assistant'),
      fact('update', 6, 'I chose that one instead.'),
      fact('unrelated', 8, 'Next, draw a circle.'),
      fact('boundary', 5, 'This is the other answer.', 'assistant', 2),
      { ...fact('private', 5, 'Private terminal.', 'assistant'), scope: 'private' },
      { ...fact('stale', 5, 'The prototype.', 'assistant'), status: 'deactivated' as const },
    ]
    const rank = ranker({ draft: draftWith(route('metadata')), fusion: routes => ({
      fusedCases: routes.flatMap(r => r.rows.map(row => fused(row.key.recordId, row.score))), unranked: [],
    }) })
    const options = request({ query: 'Which relay setting did I choose?', authorized,
      selector: { ...selector, currentSessionId: sessionId }, limits: limits({ rankAll: true }) })
    const signal = new AbortController().signal
    const draft = await buildHybridDraft(rank, options, signal)
    const plan = await completeHybridRecall(rank, draft, { ...options, tags: [] }, signal)
    const rows = toMemoryCandidates(plan, recordsOf(...authorized), { maxExcerptBytes: 80 }).candidates
    expect(rows.map(item => item.id).sort()).toEqual(['initial', 'reply', 'second', 'update'])
    for (const id of ['reply', 'update']) {
      const peer = rows.find(row => row.id === id)
      expect(peer?.lexicalHit).toBe(false)
      expect(peer?.routeFacts.matchedTerms).toEqual([])
    }
  })

  it('anchors a bounded excerpt on co-occurring subject terms rather than the first unrelated mention', async () => {
    const source = record('maintenance', `Pressure readings pending. ${'🌿 archived logs. '.repeat(100)}Pump pressure was not stable.`)
    const options = request({ query: 'Pump pressure', authorized: [source], selector: { ...selector, currentSessionId: sessionId },
      limits: limits({ rankAll: true }) })
    const rank = ranker({ draft: draftWith(route('metadata')), fusion: () => ({
      fusedCases: [fused('maintenance', 1)], unranked: [],
    }) })
    const signal = new AbortController().signal
    const draft = await buildHybridDraft(rank, options, signal)
    const plan = await completeHybridRecall(rank, draft, { ...options, tags: [] }, signal)
    const [candidate] = toMemoryCandidates(plan, recordsOf(source), { maxExcerptBytes: 45 }).candidates
    expect(candidate?.excerpt).toContain('Pump pressure was not stable.')
    expect(candidate?.excerpt).toBe(source.content.slice(candidate?.excerptStart, candidate?.excerptEnd))
    expect(Buffer.byteLength(candidate?.excerpt ?? '')).toBeLessThanOrEqual(45)
  })

  it('reserves a slot for a verified prior readback without replacing the first hit or bypassing fusion', async () => {
    const saved = record('readback', 'Previously verified source.')
    const readback = { id: saved.id, record: saved, score: 0, excerpt: saved.content, excerptStart: 0, excerptEnd: saved.content.length }
    const options = completion({ authorized: [saved], limits: limits({ maxRerankCandidates: 2, maxCandidates: 2 }),
      readbacks: [readback], selector: { ...selector, currentSessionId: sessionId } })
    const draft = draftWith(route('metadata', row('readback', 1)), directRoutes([row('first', 4), row('second', 3)]))
    const run = (ids: string[]) => completeHybridRecall(ranker({ fusion: () => ({
      fusedCases: ids.map((id, i) => fused(id, 3 - i)), unranked: [],
    }) }), draft, options, new AbortController().signal)
    const plan = await run(['first', 'second', 'readback'])
    expect(plan.jevCandidates.map(c => c.recordId)).toEqual(['first', 'readback'])
    expect(plan.capacityDrops).toEqual([key('second')])
    expect((await run(['first', 'second'])).jevCandidates.map(c => c.recordId)).toEqual(['first', 'second'])
  })

  it('offers a sole direct match once when every route is constant for that revision', async () => {
    const draft = draftWith(route('metadata', row('only', 1)), directRoutes([row('only', 3)]))
    const spy = calls()
    const rank = ranker({ draft, calls: spy })
    const signal = new AbortController().signal
    const plan = await completeHybridRecall(rank, draft, { ...completion(), authorized: [record('only')] }, signal)
    expect(spy.fuse[0]?.routes.filter(entry => entry.rows.length).map(entry => entry.routeId)).toEqual(['2'])
    expect(plan.routeRanks.get(JSON.stringify(['only', 1]))?.routeRanks).toEqual({ metadata: 1, '2': 1 })
  })

  it('pins one snapshot version and asks for metadata only in the draft stage', async () => {
    const spy = calls()
    const draft = draftWith(route('metadata', row('a', 3)))
    const result = await buildHybridDraft(ranker({ draft, calls: spy }), request({ metadata: [{ kinds: ['task'] }] }), new AbortController().signal)
    expect(result.snapshotVersion).toBe(7)
    expect(spy.rankStored).toHaveLength(1)
    expect(spy.rankStored[0]?.groups).toEqual({ metadata: [{ kinds: ['task'] }] })
    expect(spy.rankStored[0]?.groups.l1).toBeUndefined()
  })

  it('completes against the same snapshot with one L1 request and one fusion', async () => {
    const spy = calls()
    const draft = draftWith(route('metadata', row('a', 3)), directRoutes([row('a', 2), row('b', 1)]))
    const completed = draftWith(route('metadata'), directRoutes(), { l1Route: route('l1', row('c', 4)) })
    const rank = ranker({ draft, completed, calls: spy, fusion: () => ({ fusedCases: [fused('a', 0.03), fused('b', 0.02), fused('c', 0.01)], unranked: [] }) })
    const plan = await completeHybridRecall(rank, draft, completion({ categories: categories(), tags: [] }), new AbortController().signal)
    expect(spy.rankStored).toHaveLength(1)
    expect(spy.rankStored[0]?.selector.snapshotVersion).toBe(7)
    expect(spy.rankStored[0]?.groups).toEqual({
      metadata: [], l1: { taxonomy: { version: 'l1-v1', sha256: 'abc' }, selectedTagIds: ['home'], untaggedLimit: 2, status: 'settled' },
    })
    expect(spy.fuse[0]?.selector.snapshotVersion).toBe(7)
    expect(spy.fuse[0]?.routes.map(item => item.routeId)).toEqual(['metadata', '2', '3', '4', '5', '6', '7', '8', 'l1'])
    expect(plan.jevCandidates.map(item => item.recordId)).toEqual(['a', 'b', 'c'])
  })

  it('does not classify a second time: an unavailable or empty category set issues no L1 request', async () => {
    for (const chosen of [undefined, categories([])]) {
      const spy = calls()
      const draft = draftWith(route('metadata', row('a', 1)))
      const rank = ranker({ draft, calls: spy, fusion: () => ({ fusedCases: [fused('a', 0.1)], unranked: [] }) })
      await completeHybridRecall(rank, draft, completion({ categories: chosen }), new AbortController().signal)
      expect(spy.rankStored).toHaveLength(0)
      expect(spy.fuse).toHaveLength(1)
    }
  })

  it('rejects a completion selector pinned to another snapshot', async () => {
    const draft = draftWith(route('metadata', row('a', 1)))
    const rank = ranker({ draft, fusion: () => ({ fusedCases: [], unranked: [] }) })
    await expect(completeHybridRecall(
      rank, draft, completion({ selector: { ...selector, snapshotVersion: 8 } }), new AbortController().signal,
    )).rejects.toThrow(TypeError)
  })

  it('keeps metadata and L1 candidates that share no window term', async () => {
    const draft = draftWith(route('metadata', row('meta-only', 5)), directRoutes([]))
    const completed = draftWith(route('metadata'), directRoutes(), { l1Route: route('l1', row('l1-only', 4)) })
    const rank = ranker({ draft, completed, fusion: () => ({ fusedCases: [fused('meta-only', 0.016), fused('l1-only', 0.016)], unranked: [] }) })
    const plan = await completeHybridRecall(rank, draft, completion({ categories: categories() }), new AbortController().signal)
    expect(plan.jevCandidates.map(item => item.recordId)).toEqual(['l1-only', 'meta-only'])
    const projected = toMemoryCandidates(plan, recordsOf(record('meta-only'), record('l1-only')), { maxExcerptBytes: 64 })
    expect(projected.candidates.map(item => [String(item.id), item.lexicalHit])).toEqual([['l1-only', false], ['meta-only', false]])
  })

  it('does not gate while unique candidates stay at or below routeAbove', async () => {
    const rows = [row('a', 3), row('b', 2)]
    const outcome = applyL1Gate([route('metadata', ...rows), route('l1', row('c', 1))], {
      status: 'settled', selectedTagIds: ['home'], taxonomy: { version: 'l1-v1', sha256: 'abc' },
      tags: [projection('a', ['work'])], selector, limits: limits({ routeAbove: 3 }),
    })
    expect(outcome.evidence).toEqual<L1GateEvidence>({ triggered: false, status: 'not-triggered', selectedTagIds: ['home'], excludedKeys: [] })
    expect(outcome.active).toBe(true)
    expect(outcome.routes.flatMap(item => item.rows.map(entry => entry.key.recordId))).toEqual(['a', 'b', 'c'])
  })

  it('excludes only comparable non-empty labels without intersection and keeps untagged or legacy records', async () => {
    const rows = [row('tagged-out', 5), row('untagged', 4), row('legacy', 3), row('tagged-in', 2), row('incomplete', 1)]
    const outcome = applyL1Gate([route('metadata', ...rows)], {
      status: 'settled', selectedTagIds: ['home'], taxonomy: { version: 'l1-v1', sha256: 'abc' },
      tags: [
        projection('tagged-out', ['work']), projection('legacy', ['home'], { taxonomy: { version: 'l1-v0', sha256: 'old' } }),
        projection('tagged-in', ['home', 'work']), projection('incomplete', ['work'], { complete: false }),
      ],
      selector, limits: limits({ routeAbove: 1 }),
    })
    expect(outcome.evidence.excludedKeys).toEqual([key('tagged-out')])
    expect(outcome.routes[0]?.rows.map(entry => entry.key.recordId)).toEqual(['untagged', 'legacy', 'tagged-in', 'incomplete'])
    expect(outcome.routes[0]?.rows.map(entry => entry.rank)).toEqual([1, 2, 3, 4])
  })

  it('empties the active selection when the gate triggered without usable categories', async () => {
    for (const [status, expected] of [['empty', 'empty-categories'], ['unavailable', 'unavailable']] as const) {
      const outcome = applyL1Gate([route('metadata', row('a', 1), row('b', 2))], {
        status, selectedTagIds: [], tags: [], selector, limits: limits({ routeAbove: 1 }),
      })
      expect(outcome.evidence).toEqual<L1GateEvidence>({ triggered: true, status: expected, selectedTagIds: [], excludedKeys: [] })
      expect(outcome.active).toBe(false)
      expect(outcome.routes).toEqual([])
    }
    const draft = draftWith(route('metadata', row('a', 1), row('b', 2)))
    const rank = ranker({ draft, fusion: () => ({ fusedCases: [fused('a', 1)], unranked: [] }) })
    const plan = await completeHybridRecall(
      rank, draft, completion({ categories: categories([]), limits: limits({ routeAbove: 1 }) }), new AbortController().signal,
    )
    expect(plan.active).toBe(false)
    expect(plan.jevCandidates).toEqual([])
  })

  it('stops an unsettled draft before L1, fusion or Jev candidates', async () => {
    const spy = calls()
    const draft = draftWith(route('metadata', row('a', 1)), directRoutes([row('a', 1)]), {
      unsettled: [{ reason: 'max-posting-rows' }],
    })
    const rank = ranker({ draft, calls: spy, fusion: () => ({ fusedCases: [fused('a', 1)], unranked: [] }) })
    const plan = await completeHybridRecall(rank, draft, completion({ categories: categories() }), new AbortController().signal)
    expect(spy.rankStored).toHaveLength(0)
    expect(spy.fuse).toHaveLength(0)
    expect(plan.active).toBe(false)
    expect(plan.jevCandidates).toEqual([])
    expect(plan.unsettled).toEqual([{ reason: 'max-posting-rows' }])
  })

  it('protects a direct lexical hit from the gate when configured', async () => {
    const routes = [route('metadata', row('a', 5)), route('2', row('a', 1)), route('l1', row('b', 2))]
    const input = {
      status: 'settled' as const, selectedTagIds: ['home'], taxonomy: { version: 'l1-v1', sha256: 'abc' },
      tags: [projection('a', ['work']), projection('b', ['work'])], selector,
    }
    const strict = applyL1Gate(routes, { ...input, limits: limits({ routeAbove: 1 }) })
    expect(strict.evidence.excludedKeys).toEqual([key('a'), key('b')])
    const protective = applyL1Gate(routes, { ...input, limits: limits({ routeAbove: 1, protectLexicalRecall: true }) })
    expect(protective.evidence.excludedKeys).toEqual([key('b')])
    expect(protective.routes.find(item => item.routeId === '2')?.rows.map(entry => entry.key.recordId)).toEqual(['a'])
  })

  it('lets a candidate outside the truncation line fill the head removed by the gate', async () => {
    const routes = [route('metadata', row('a', 4), row('b', 3), row('c', 2), row('d', 1)), route('2', row('d', 9))]
    const input = {
      status: 'settled' as const, selectedTagIds: ['home'], taxonomy: { version: 'l1-v1', sha256: 'abc' },
      tags: [projection('a', ['work'])], selector, limits: limits({ routeAbove: 1, maxRerankCandidates: 1 }),
    }
    const outcome = applyL1Gate(routes, input)
    expect(outcome.routes.find(item => item.routeId === 'metadata')?.rows.map(entry => entry.key.recordId)).toEqual(['b'])
    expect(outcome.routes.find(item => item.routeId === '2')?.rows.map(entry => entry.key.recordId)).toEqual(['d'])
  })

  it('keeps the K1 boundary tie as a depth while the Jev list stays at K1', async () => {
    const tied = [row('a', 5), row('b', 5), row('c', 5)]
    const draft = draftWith(route('metadata', ...tied))
    const rank = ranker({
      draft,
      fusion: () => ({ fusedCases: [fused('a', 0.03), fused('b', 0.03), fused('c', 0.03)], unranked: [] }),
    })
    const plan = await completeHybridRecall(rank, draft, completion(), new AbortController().signal)
    expect(plan.routes.find(item => item.routeId === 'metadata')?.rows).toHaveLength(3)
    expect(plan.routes.find(item => item.routeId === 'metadata')?.rows.map(entry => entry.rank)).toEqual([1, 1, 1])
    expect(plan.jevCandidates.map(item => item.recordId)).toEqual(['a', 'b', 'c'])
    expect(plan.capacityDrops).toEqual([])

    const wide = draftWith(route('metadata', ...Array.from({ length: 18 }, (_, index) => row(`r${String(index).padStart(2, '0')}`, 1))))
    const wideRank = ranker({ draft: wide, fusion: () => ({
      fusedCases: Array.from({ length: 18 }, (_, index) => fused(`r${String(index).padStart(2, '0')}`, 18 - index)), unranked: [],
    }) })
    const widePlan = await completeHybridRecall(
      wideRank, wide, completion({ limits: limits({ maxRerankCandidates: 16, maxCandidates: 8, routeAbove: 100 }) }),
      new AbortController().signal,
    )
    expect(widePlan.jevCandidates).toHaveLength(16)
    expect(widePlan.capacityDrops.map(item => item.recordId)).toEqual(['r16', 'r17'])
  })

  it('ranks a sorted route without recounting higher scores for each revision', () => {
    let reads = 0
    const rows = Array.from({ length: 500 }, (_, i) => ({
      ...row(`r${i}`, 1), get score() { reads++; return 500 - i },
    }))
    const outcome = applyL1Gate([route('2', row('r0', 501), row('b', 501), ...rows)], {
      status: 'unavailable', selectedTagIds: [], selector, tags: [], limits: limits({ rankAll: true, maxPool: 502 }),
    })
    const ranked = outcome.routes[0]!.rows
    expect(ranked).toHaveLength(501)
    expect(ranked.slice(0, 3).map(r => [r.key.recordId, r.rank])).toEqual([['b', 1], ['r0', 1], ['r1', 4]])
    expect(ranked.at(-1)?.rank).toBe(502)
    expect(reads).toBeLessThan(rows.length * 32)
  })

  it('orders all-equal route scores by record ID without adding a duplicate contribution', async () => {
    const draft = draftWith(route('metadata', row('b', 2), row('a', 2)), directRoutes([row('a', 2), row('b', 2)]))
    const rank = ranker({
      draft,
      fusion: () => ({ fusedCases: [fused('b', 0.028), fused('a', 0.028)], unranked: [{ key: key('z'), reason: 'no-fusion-contribution' }] }),
    })
    const plan = await completeHybridRecall(rank, draft, completion(), new AbortController().signal)
    expect(plan.jevCandidates.map(item => item.recordId)).toEqual(['a', 'b'])
    expect(plan.unranked).toEqual([{ key: key('z'), reason: 'no-fusion-contribution' }])
    expect(plan.routeRanks.get(JSON.stringify(['a', 1]))?.routeRanks).toEqual({ metadata: 1, '2': 1 })
  })

  it('drops records without an effective fused score from the Jev list', async () => {
    const draft = draftWith(route('metadata', row('a', 1)))
    const rank = ranker({ draft, fusion: () => ({ fusedCases: [fused('a', 0), fused('b', Number.NaN), fused('c', 0.02)], unranked: [] }) })
    const plan = await completeHybridRecall(rank, draft, completion(), new AbortController().signal)
    expect(plan.jevCandidates.map(item => item.recordId)).toEqual(['c'])
  })

  it('does not apply K2 or the byte budget when projecting candidates', async () => {
    const draft = draftWith(route('metadata', row('a', 1), row('b', 1), row('c', 1)), directRoutes([]))
    const rank = ranker({ draft, fusion: () => ({ fusedCases: [fused('a', 0.3), fused('b', 0.2), fused('c', 0.1)], unranked: [] }) })
    const plan = await completeHybridRecall(
      rank, draft, completion({ limits: limits({ maxCandidates: 1, maxRerankCandidates: 8 }) }), new AbortController().signal,
    )
    const projected = toMemoryCandidates(plan, recordsOf(record('a'), record('b'), record('c')), { maxExcerptBytes: 32 })
    expect(projected.candidates.map(item => item.fusedRank)).toEqual([0, 0, 0])
    expect(projected.candidates.map(item => item.snapshotVersion)).toEqual([7, 7, 7])
    expect(projected.candidates.map(item => String(item.id))).toEqual(['a', 'b', 'c'])
  })

  it('drops a stale or unreadable revision instead of substituting another one', async () => {
    const draft = draftWith(route('metadata', row('a', 1), row('b', 1), row('c', 1)))
    const rank = ranker({ draft, fusion: () => ({ fusedCases: [fused('a', 0.3), fused('b', 0.2, 2), fused('c', 0.1)], unranked: [] }) })
    const plan = await completeHybridRecall(rank, draft, completion(), new AbortController().signal)
    const atRevisionOne = { ...record('b'), revision: 1 }
    const projected = toMemoryCandidates(plan, recordsOf(record('a'), atRevisionOne, record('c', '')), { maxExcerptBytes: 16 })
    expect(projected.candidates.map(item => String(item.id))).toEqual(['a'])
    expect(projected.dropped.map(item => [item.key.recordId, item.reason])).toEqual([['b', 'stale-record'], ['c', 'excerpt-budget']])
  })

  it('never exposes another user or an unauthorized scope through the gate', async () => {
    const outcome = applyL1Gate([route('metadata', row('other-user', 5), row('private', 4), row('mine', 3))], {
      status: 'settled', selectedTagIds: ['home'], taxonomy: { version: 'l1-v1', sha256: 'abc' },
      tags: [
        projection('other-user', ['work'], { userPartition: 'membench' }),
        projection('private', ['work'], { scope: 'private' }),
        projection('mine', ['work']),
      ],
      selector, limits: limits({ routeAbove: 1 }),
    })
    expect(outcome.evidence.excludedKeys).toEqual([key('mine')])
  })

  it('selects the best contributing span without scanning every route again for each fused record', async () => {
    let reads = 0
    const ids = Array.from({ length: 500 }, (_, i) => `hit-${i}`)
    const routes = directRoutes().map(({ routeId }, index) => route(routeId, ...ids.map((id, i) => ({
      ...row(id, index === 1 ? i + 1 : ids.length - i),
      key: { get recordId() { reads++; return id }, revision: 1 },
      sourceSpans: [{ start: index * 2, end: index * 2 + 2 }],
    }))))
    const draft = draftWith(route('metadata'), routes)
    const fusedCases = ids.map((id, i) => ({
      ...fused(id, ids.length - i), routeContributions: { 2: 0, 3: 0.1, 4: 0.1, 5: 0.1 },
      ...(i === 1 ? { matchSpan: { start: 12, end: 14 } } : {}),
    }))
    const plan = await completeHybridRecall(ranker({ draft, fusion: () => ({ fusedCases, unranked: [] }) }), draft, completion({
      authorized: ids.map(id => record(id)), limits: limits({ rankAll: true, maxPool: ids.length }),
    }), new AbortController().signal)
    expect(plan.jevCandidates.map(item => item.recordId)).toEqual(ids)
    expect(plan.jevCandidates[0]?.matchSpan).toEqual({ start: 4, end: 6 })
    expect(plan.jevCandidates[1]?.matchSpan).toEqual({ start: 12, end: 14 })
    expect(plan.jevCandidates.at(-1)?.matchSpan).toEqual({ start: 2, end: 4 })
    expect(reads).toBeLessThan(routes.length * ids.length * 16)
  })

  it('counts overlapping source windows once but keeps disjoint spans for fusion', async () => {
    const spy = calls()
    const draft = draftWith(route('metadata'), [
      route('2', row('b', 3), { ...row('a', 1), sourceSpans: [{ start: 7, end: 12 }] }),
      route('3', { ...row('a', 4), sourceSpans: [{ start: 6, end: 14 }] }),
      route('4', { ...row('a', 5), sourceSpans: [{ start: 40, end: 55 }] }),
    ])
    await completeHybridRecall(ranker({ draft, calls: spy }), draft, completion({ authorized: [record('a'), record('b')] }),
      new AbortController().signal)
    expect(spy.fuse[0]?.routes.flatMap(route => route.rows.map(item => [route.routeId, item.key.recordId])))
      .toEqual([['2', 'b'], ['3', 'a'], ['4', 'a']])
  })

  it('validates K1, K2 and route capacity before any work', () => {
    expect(() => { assertHybridLimits(limits({ maxCandidates: 9, maxRerankCandidates: 8 })) }).toThrow(TypeError)
    expect(() => { assertHybridLimits(limits({ maxRerankCandidates: 17, maxPool: 32 })) }).not.toThrow()
    expect(() => { assertHybridLimits(limits({ maxRerankCandidates: 128, maxPool: 200 })) }).not.toThrow()
    expect(() => { assertHybridLimits(limits({ maxRerankCandidates: 129, maxPool: 200 })) }).toThrow(TypeError)
    expect(() => { assertHybridLimits(limits({ maxRerankCandidates: 8, maxPool: 4 })) }).toThrow(TypeError)
    expect(() => { assertHybridLimits(limits({ maxCandidates: 0 })) }).toThrow(TypeError)
    expect(() => { assertHybridLimits(limits({ bm25B: 1.5 })) }).toThrow(TypeError)
    expect(() => { assertHybridLimits(limits({ maxRerankCandidates: 16, maxCandidates: 8, maxPool: 16 })) }).not.toThrow()
  })

  it('propagates cancellation instead of returning a partial plan', async () => {
    const controller = new AbortController()
    controller.abort()
    const draft = draftWith(route('metadata', row('a', 1)))
    const rank = ranker({ draft, fusion: () => ({ fusedCases: [fused('a', 1)], unranked: [] }) })
    await expect(buildHybridDraft(rank, request(), controller.signal)).rejects.toThrow()
    await expect(completeHybridRecall(rank, draft, completion(), controller.signal)).rejects.toThrow()
  })
})

it('removes already visible revisions after checking the category gate but before the top sixteen', () => {
  const rows = Array.from({ length: 17 }, (_, index) => row(`source-${index}`, 20 - index))
  const result = applyL1Gate([route('2', ...rows)], {
    status: 'settled', selectedTagIds: ['work'], selector, tags: [], limits: limits({ maxRerankCandidates: 16, routeAbove: 16 }),
    visible: new Map([['source-1', 1], ['source-2', 2]]),
  })
  expect(result.evidence.triggered).toBe(true)
  const selected = result.routes.flatMap(entry => entry.rows.map(item => item.key.recordId))
  expect(selected).toContain('source-16')
  expect(selected).not.toContain('source-1')
  expect(selected).toContain('source-2')
})
