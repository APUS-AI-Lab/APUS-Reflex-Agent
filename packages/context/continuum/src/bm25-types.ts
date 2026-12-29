/** Shared types for the SQLite-backed hybrid recall pipeline. */
import type { MemoryTaxonomyIdentity, MemoryWriteOrigin } from './persistence.ts'
import type { MemoryRecord, MemorySourceRef } from './records.ts'

/** Supported sliding-window orders. */
export type WindowOrder = 2 | 3 | 4 | 5 | 6 | 7 | 8

/** A memory record and its exact revision. */
export interface RecordKey {
  readonly recordId: string
  readonly revision: number
}

/** A half-open UTF-16 range in original text. */
export interface SourceSpan {
  readonly start: number
  readonly end: number
}

/** A source interval excluded from an otherwise usable partial result. */
export interface UnexaminedRange extends SourceSpan {
  readonly reason: 'max-grams' | 'max-source-spans' | 'max-frame-bytes'
}

/** One unique term and its real frequency in one document and window. */
export interface DocumentPosting {
  readonly order: WindowOrder
  readonly term: string
  readonly tf: number
  readonly spans: readonly SourceSpan[]
}

/** Seven-window contributions derived from one record body. */
export interface DocumentContribution {
  readonly algorithmVersion: string
  readonly unicodeVersion: string
  readonly regexVersion: string
  readonly lengths: Readonly<Record<WindowOrder, number>>
  readonly postings: readonly DocumentPosting[]
  readonly complete: boolean
  readonly unexamined: readonly UnexaminedRange[]
}

/** Durable source metadata used by metadata recall. */
export interface IndexSource extends MemorySourceRef {
  /** Source event time in Unix milliseconds. */
  readonly time: number
  readonly turn?: number
  readonly step?: number
  readonly rootSessionId?: MemorySourceRef['sessionId']
  readonly partition?: string
}

/** Write identity and source facts associated with one memory transition. */
export interface IndexWrite {
  readonly userPartition: string
  readonly record: MemoryRecord
  readonly attribution: {
    readonly writeId: string
    readonly attemptId: string
    readonly origin: MemoryWriteOrigin
  }
  readonly sources: readonly [IndexSource, ...IndexSource[]]
}

/** A verified, immutable SQLite snapshot. Only the host may supply the file and scope grants. */
export interface HistoryIndexBase {
  readonly path: string
  readonly sha256: string
  readonly sourceSessionId: string
  readonly sessionId: string
  /** Pairs of original and branch-local scope keys. */
  readonly scopes: readonly (readonly [string, string])[]
}

/** Authorized corpus and optional source location for one query. */
export interface SnapshotSelector {
  readonly userPartition: string
  readonly algorithmVersion: string
  /** SQLite file backing this derived snapshot; supplied by deployment configuration, never by query text. */
  readonly indexPath: string
  /** Optional read-only history; indexPath always identifies the private database. */
  readonly historyBase?: HistoryIndexBase
  readonly scopes: readonly string[]
  readonly snapshotVersion?: number
  /** Scoped input identity at snapshotVersion. Without it the worker requires exact global version equality. */
  readonly scopeFingerprint?: string
  readonly currentSessionId?: MemorySourceRef['sessionId']
  readonly rootSessionId?: MemorySourceRef['sessionId']
}

/** One metadata condition; multiple groups are unioned without relevance scoring. */
export interface MetadataCandidateGroup {
  readonly kinds?: readonly MemoryRecord['kind'][]
  readonly origins?: readonly MemoryWriteOrigin[]
  readonly sessionId?: MemorySourceRef['sessionId']
  readonly rootSessionId?: MemorySourceRef['sessionId']
  readonly partition?: string
  readonly timeFrom?: number
  readonly timeTo?: number
  readonly eventSeqFrom?: MemorySourceRef['eventSeq']
  readonly eventSeqTo?: MemorySourceRef['eventSeq']
  readonly turn?: number
  readonly step?: number
  readonly recentBy?: 'time' | 'eventSeq'
}

/** Settled or explicitly unavailable L1 candidate selection. */
export interface L1CandidateGroup {
  readonly taxonomy: MemoryTaxonomyIdentity
  readonly selectedTagIds: readonly string[]
  readonly untaggedLimit: number
  readonly status: 'settled' | 'empty' | 'unavailable'
}

/** Independent candidate inputs for the nine routes. */
export interface CandidateGroups {
  readonly metadata: readonly MetadataCandidateGroup[]
  readonly l1?: L1CandidateGroup
}

/** External route identifiers used by hybrid fusion. */
export type RouteId = 'metadata' | 'l1' | `${WindowOrder}`

/** Ranking, fusion and bounded-query settings supplied by the owning deployment. */
export interface HybridRankingLimits {
  /** Preserve every authorized route hit for the keep/drop selector. */
  readonly rankAll?: boolean
  readonly maxPool: number
  readonly maxRerankCandidates: number
  readonly maxCandidates: number
  readonly routeAbove: number
  readonly rrfK: number
  readonly bm25K1: number
  readonly bm25B: number
  readonly maxQueryTermsPerStatement: number
  readonly queryCacheEntries: number
  readonly maxPostingRows: number
  readonly maxSourceSpansPerTerm: number
  readonly protectLexicalRecall: boolean
  readonly routeWeights?: Readonly<Partial<Record<RouteId, number>>>
}

/** One scored row in a direct window or an internally fused metadata/L1 route. */
export interface RankedRouteRow {
  readonly key: RecordKey
  readonly score: number
  readonly rank: number
  /** Internal metadata/L1 fusion facts; absent on direct BM25 routes. */
  readonly fusedScore?: number
  readonly fusedRank?: number
  readonly routeContributions?: Readonly<Partial<Record<RouteId, number>>>
  readonly matchedTerms: readonly string[]
  readonly sourceSpans: readonly SourceSpan[]
}

/** One independently ordered route. */
export interface RankedRoute {
  readonly routeId: RouteId
  readonly rows: readonly RankedRouteRow[]
}

/** One record after reciprocal-rank fusion. */
export interface FusedRecord extends RecordKey {
  readonly fusedRank: number
  readonly fusedScore: number
  readonly routeContributions: Readonly<Partial<Record<RouteId, number>>>
  readonly matchSpan?: SourceSpan
}

/** Why an eligible record did not receive a fused rank. */
export interface UnrankedRecord {
  readonly key: RecordKey
  readonly reason: 'no-window-match' | 'no-fusion-contribution' | 'budget-excluded' | 'unsettled'
}

/** A query range excluded by a configured work budget. */
export interface RouteBudgetDrop {
  readonly routeId?: RouteId
  readonly key?: RecordKey
  readonly reason: 'route-capacity' | 'query-budget' | 'source-span-capacity'
  readonly unread?: UnexaminedRange
}

/** A durable source interval whose index state is not settled. */
export interface UnsettledRange {
  readonly scope?: string
  readonly sessionId?: MemorySourceRef['sessionId']
  readonly fromEventSeq?: MemorySourceRef['eventSeq']
  readonly toEventSeq?: MemorySourceRef['eventSeq']
  /** First unread query window and term when a posting budget stopped the read. */
  readonly windowOrder?: WindowOrder
  readonly term?: string
  readonly reason: string
}

/** The first recall stage before settled L1 categories are supplied. */
export interface HybridDraft {
  readonly snapshotVersion: number
  readonly directRoutes: readonly RankedRoute[]
  readonly metadataRoute: RankedRoute
  readonly l1Route?: RankedRoute
  readonly candidateKeys: readonly RecordKey[]
  readonly unranked: readonly UnrankedRecord[]
  readonly budgetDrops: readonly RouteBudgetDrop[]
  readonly unsettled: readonly UnsettledRange[]
}

/** Observable result of applying the L1 route filter. */
export interface L1GateEvidence {
  readonly triggered: boolean
  readonly status: 'not-triggered' | 'applied' | 'empty-categories' | 'unavailable'
  readonly selectedTagIds: readonly string[]
  readonly excludedKeys: readonly RecordKey[]
}

/** Complete nine-route recall after L1 expansion, filtering and fusion. */
export interface HybridRecall extends HybridDraft {
  readonly l1Route: RankedRoute
  readonly fusedCases: readonly FusedRecord[]
  readonly gateEvidence: L1GateEvidence
}

/** Fusion output without recall-route bookkeeping. */
export interface FusionResult {
  readonly fusedCases: readonly FusedRecord[]
  readonly unranked: readonly UnrankedRecord[]
}

/** Current same-taxonomy labels used by L1 recall and filtering. */
export interface MemoryTagProjection {
  readonly userPartition: string
  readonly scope: string
  readonly key: RecordKey
  readonly taxonomy: MemoryTaxonomyIdentity
  readonly tags: readonly string[]
  readonly complete: boolean
}
