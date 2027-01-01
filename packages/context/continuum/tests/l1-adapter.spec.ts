import { describe, expect, it } from 'vitest'
import { MemoryId } from '../src/records.ts'
import type { MemoryRecord } from '../src/records.ts'
import type {
  CandidateGroups, DocumentContribution, FusionResult, HybridDraft, HybridRankingLimits,
  RankedRoute, SnapshotSelector,
} from '../src/bm25-types.ts'
import type {
  ContinuumHybridTextRanker, ContinuumTextRanker, L1RankedRecord,
} from '../src/l1.ts'

const selector: SnapshotSelector = {
  userPartition: 'longmemeval', algorithmVersion: 'v1', indexPath: '/tmp/bm25.sqlite', scopes: ['workspace'],
}
const limits: HybridRankingLimits = {
  maxPool: 16, maxRerankCandidates: 8, maxCandidates: 4, routeAbove: 16, rrfK: 60,
  bm25K1: 1.2, bm25B: 0.75, maxQueryTermsPerStatement: 32, queryCacheEntries: 64,
  maxPostingRows: 1_000, maxSourceSpansPerTerm: 8, protectLexicalRecall: true,
}
const record: MemoryRecord = {
  id: MemoryId('record-a'), revision: 1, kind: 'fact', scope: 'workspace', content: 'migration',
  sourceRefs: [{ sessionId: 's' as never, eventSeq: 0 as never }], status: 'active',
}
const contribution: DocumentContribution = {
  algorithmVersion: 'v1', unicodeVersion: '15.1.0', regexVersion: '2024.11.6',
  lengths: { 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1 },
  postings: [{ order: 2, term: 'mi', tf: 1, spans: [{ start: 0, end: 2 }] }],
  complete: true, unexamined: [],
}
const draft: HybridDraft = {
  snapshotVersion: 1,
  directRoutes: (['2', '3', '4', '5', '6', '7', '8'] as const).map(routeId => ({ routeId, rows: [] })),
  metadataRoute: { routeId: 'metadata', rows: [] },
  candidateKeys: [{ recordId: 'record-a', revision: 1 }],
  unranked: [{ key: { recordId: 'record-b', revision: 1 }, reason: 'no-window-match' }],
  budgetDrops: [], unsettled: [],
}
const fusion: FusionResult = {
  fusedCases: [{ recordId: 'record-a', revision: 1, fusedRank: 1, fusedScore: 0.5, routeContributions: { 2: 0.5 } }],
  unranked: [{ key: { recordId: 'record-b', revision: 1 }, reason: 'no-fusion-contribution' }],
}
const legacyRow: L1RankedRecord = {
  recordId: 'record-a', revision: 1, fusedRank: 1, fusedScore: 0.5, routeContributions: { 2: 0.5 },
  matchSpan: { start: 0, end: 2 },
}

/** A ranker that implements only the legacy L1 operation. */
const legacyOnly: ContinuumTextRanker = {
  untaggedLimit: 2,
  rank: async () => [legacyRow],
}

/** A provider that adds the three hybrid operations behind the same legacy surface. */
const hybrid: ContinuumHybridTextRanker = {
  untaggedLimit: 2,
  rank: async () => [legacyRow],
  indexDocument: async () => contribution,
  rankStored: async (_selector, _query, _groups, _limits) => draft,
  fuse: async () => fusion,
}

describe('hybrid ranker type seam', () => {
  it('lets a legacy-only ranker satisfy the legacy interface and exposes hybrid operations separately', () => {
    expect(legacyOnly.untaggedLimit).toBe(2)
    expect(Object.hasOwn(hybrid, 'indexDocument')).toBe(true)
    expect(Object.hasOwn(hybrid, 'rankStored')).toBe(true)
    expect(Object.hasOwn(hybrid, 'fuse')).toBe(true)
  })

  it('keeps the legacy rank result unchanged: fused cases only, branded ids intact', async () => {
    const result = await hybrid.rank({ query: 'migration', corpus: [], candidates: [], topK: 4 }, new AbortController().signal)
    expect(result).toEqual([legacyRow])
    expect(result[0]?.recordId).toBe('record-a')
    expect(result[0]?.revision).toBe(1)
  })

  it('returns one DocumentContribution per index request', async () => {
    await expect(hybrid.indexDocument(record, new AbortController().signal)).resolves.toBe(contribution)
  })

  it('returns the draft with all seven direct routes and no synthetic L1 route before completion', async () => {
    const groups: CandidateGroups = { metadata: [] }
    const ranked = await hybrid.rankStored(selector, 'migration', groups, limits, new AbortController().signal)
    expect(ranked.directRoutes.map(route => route.routeId)).toEqual(['2', '3', '4', '5', '6', '7', '8'])
    expect(ranked.l1Route).toBeUndefined()
    expect(ranked.snapshotVersion).toBe(1)
  })

  it('returns fusion cases and unranked reasons from the same selector', async () => {
    const routes: readonly RankedRoute[] = [draft.metadataRoute, ...draft.directRoutes]
    const result = await hybrid.fuse(selector, routes, limits, new AbortController().signal)
    expect(result.fusedCases).toEqual(fusion.fusedCases)
    expect(result.unranked).toEqual(fusion.unranked)
  })
})
