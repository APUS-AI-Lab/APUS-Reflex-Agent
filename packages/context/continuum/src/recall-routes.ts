/** Compose the nine recall routes, apply the L1 gate and bound the Jev rerank list. */
import type {
  CandidateGroups, FusedRecord, HybridDraft, HybridRankingLimits, HybridRecall,
  L1CandidateGroup, L1GateEvidence, MemoryTagProjection, RankedRoute, RankedRouteRow,
  RecordKey, RouteBudgetDrop, RouteId, SnapshotSelector, UnrankedRecord,
} from './bm25-types.ts'
import type { ContinuumHybridTextRanker, L1QueryCategories } from './l1.ts'
import type { MemoryRecord } from './records.ts'
import { rankedMemoryCandidate, type MemoryCandidate } from './retrieval.ts'
import { evidenceMatches, evidenceSpan, evidenceTerms, exchangePeers, rankEvidence, searchSubject, withSourcePeers } from './evidence-recall.ts'

/** Identify the worker's scoped read conflict without relying on a shared module instance.
 * @param error - Failure returned by the ranking transport.
 * @returns True only for the snapshot conflict response, not for invalid input or a timeout.
 */
export function isSnapshotConflict(error: unknown): boolean {
  return error instanceof Error && error.name === 'JsonRpcResponseError' && 'code' in error && error.code === -32041
}

/** One recall request shared by the draft and completion stages. */
export interface HybridRecallRequest {
  /** Revisions already present in this request. Remove them before route depth truncation, not before gating. */
  readonly visible?: ReadonlyMap<string, number> | undefined
  readonly selector: SnapshotSelector
  readonly query: string
  readonly metadata: CandidateGroups['metadata']
  /** Live, authorized source projection. It never crosses the SQLite worker boundary. */
  readonly authorized?: readonly MemoryRecord[] | undefined
  /** Current-session excerpts verified against the original message and the pinned index. */
  readonly readbacks?: readonly MemoryCandidate[]
  readonly limits: HybridRankingLimits
}

/** Inputs that complete the draft after the query has been classified once. */
export interface HybridRecallCompletion extends HybridRecallRequest {
  /** Settled categories, or undefined when classification was unavailable. */
  readonly categories?: L1QueryCategories
  /** Current same-taxonomy label projections; other users and scopes never apply. */
  readonly tags: readonly MemoryTagProjection[]
}

/** Per-record route facts retained after truncation, independent of RRF contribution. */
export interface RecallRouteFacts {
  readonly routeRanks: Readonly<Partial<Record<RouteId, number>>>
  readonly matchedTerms: readonly string[]
  readonly sourceSpans: readonly { readonly start: number; readonly end: number }[]
}

/** Complete nine-route recall plus the bounded Jev input and the per-route facts behind it. */
export interface HybridRecallPlan extends HybridRecall {
  /** Routes entering fusion after the L1 gate and per-route K1 depth truncation. */
  readonly routes: readonly RankedRoute[]
  readonly routeRanks: ReadonlyMap<string, RecallRouteFacts>
  /** At most K1 fused records ordered by fused score then record ID. */
  readonly jevCandidates: readonly FusedRecord[]
  /** Fused records excluded from the Jev list only by the K1 count limit. */
  readonly capacityDrops: readonly RecordKey[]
  /** False when the gate triggered and no usable categories remained. */
  readonly active: boolean
}

/** A hybrid candidate with the route evidence that produced its fused rank. */
export interface RoutedMemoryCandidate extends MemoryCandidate {
  /** SQLite snapshot from which the fused facts were derived. */
  readonly snapshotVersion?: number
  readonly fusedRank: number
  readonly fusedScore: number
  readonly routeContributions: Readonly<Partial<Record<RouteId, number>>>
  /** True when any direct window route contains the record, independent of RRF contribution. */
  readonly lexicalHit: boolean
  readonly routeFacts: RecallRouteFacts
}

/** One fused record that could not become a candidate. */
export interface RoutedCandidateDrop {
  readonly key: RecordKey
  readonly reason: 'stale-record' | 'excerpt-budget'
}

/** Candidate projection result; K2 is deliberately not applied here. */
export interface RoutedCandidateSet {
  readonly candidates: readonly RoutedMemoryCandidate[]
  readonly dropped: readonly RoutedCandidateDrop[]
}

const DIRECT_ROUTES: readonly RouteId[] = ['2', '3', '4', '5', '6', '7', '8']

/**
 * Build the first recall stage from one pinned snapshot.
 *
 * The metadata request belongs to the caller: this function never infers a second
 * classification and never requests L1 categories before they are settled.
 * @param ranker - hybrid provider whose `rankStored` owns all BM25 computation.
 * @param request - authorized selector, query, metadata groups and limits.
 * @param signal - cancellation for the ranking operation.
 * @returns the draft with seven direct routes and the metadata route.
 */
export async function buildHybridDraft(
  ranker: ContinuumHybridTextRanker,
  request: HybridRecallRequest,
  signal: AbortSignal,
): Promise<HybridDraft> {
  assertHybridLimits(request.limits)
  signal.throwIfAborted()
  const query = request.authorized === undefined ? request.query : searchSubject(request.query)
  const draft = await ranker.rankStored(request.selector, query, { metadata: request.metadata }, request.limits, signal)
  signal.throwIfAborted()
  assertSnapshotVersion(draft.snapshotVersion)
  if (!request.authorized || draft.unsettled.length || !request.selector.currentSessionId) return draft
  const records = request.authorized.filter(record => record.status === 'active' && request.selector.scopes.includes(record.scope)
    && record.sourceRefs.every(ref => ref.sessionId === request.selector.currentSessionId))
  return supplementMetadata(draft, records, request)
}

/** Combine live source cues with metadata without replacing BM25 window scores or inventing a lexical hit. */
function supplementMetadata(draft: HybridDraft, records: readonly MemoryRecord[], request: HybridRecallRequest): HybridDraft {
  const terms = evidenceTerms(request.query)
  const matches = records.flatMap((record) => {
    const matchedTerms = evidenceMatches(record, terms)
    return matchedTerms.length ? [{ record, matchedTerms, score: matchedTerms.length }] : []
  })
  const readbacks = request.readbacks?.filter(item => records.includes(item.record) && item.id === item.record.id) ?? []
  if (!matches.length && !readbacks.length) return draft
  const { maxPool, rrfK } = request.limits
  const evidence = withSourcePeers(rankEvidence(matches, request.query), records, terms, maxPool, request.query)
  const rows = new Map<string, RankedRouteRow>()
  const put = (row: RankedRouteRow) => {
    const id = keyOf(row.key)
    if (rows.has(id)) return
    const rank = rows.size + 1
    rows.set(id, { ...row, rank, score: 1 / (rrfK + rank) })
  }
  // Only reserve space for source readbacks; they still pass through ordinary gating and scoring.
  for (const item of readbacks.slice(0, maxPool - 1)) {
    const direct = matches.find(m => m.record === item.record)
    put({ key: { recordId: item.id, revision: item.record.revision }, rank: 0, score: 0,
      matchedTerms: direct?.matchedTerms ?? [], sourceSpans: [{ start: item.excerptStart, end: item.excerptEnd }] })
  }
  // Alternate the two orders so explicit source conditions still have seats in a full metadata route.
  for (let i = 0; i < Math.max(evidence.length, draft.metadataRoute.rows.length); i++) {
    const original = draft.metadataRoute.rows[i]
    if (original) put(original)
    const item = evidence[i]
    if (!item) continue
    const { record, matchedTerms } = item
    const key = { recordId: String(record.id), revision: record.revision }
    const span = evidenceSpan(item)
    put({ key, rank: 0, score: 0, matchedTerms, sourceSpans: span ? [span] : [] })
  }
  // Only the unrestricted rank pass can offer additional exchanges without displacing ordinary matches.
  if (request.limits.rankAll) {
    for (const { record } of exchangePeers(matches, records)) {
      put({ key: { recordId: record.id, revision: record.revision }, rank: 0, score: 0, matchedTerms: [], sourceSpans: [] })
    }
  }
  const kept = [...rows.values()].slice(0, maxPool)
  const keys = new Map(kept.map(row => [keyOf(row.key), row.key]))
  const budgetDrops = [...draft.budgetDrops]
  for (const row of [...rows.values()].slice(maxPool)) budgetDrops.push({ routeId: 'metadata', key: row.key, reason: 'route-capacity' })
  const unranked = draft.unranked.filter(row => !keys.has(keyOf(row.key)))
  for (const key of draft.candidateKeys) keys.set(keyOf(key), key)
  return { ...draft, metadataRoute: { routeId: 'metadata', rows: kept }, candidateKeys: [...keys.values()], budgetDrops, unranked }
}

/**
 * Add the settled L1 route to an existing draft, gate the nine routes and fuse them once.
 *
 * The seven windows and the metadata route come from the draft; only the L1 route is
 * requested, against the same snapshot and without a second query classification.
 * @param ranker - hybrid provider whose `fuse` owns RRF.
 * @param draft - first stage produced by {@link buildHybridDraft}.
 * @param completion - settled categories, tags and the same selector and limits.
 * @param signal - cancellation propagated through ranking and fusion.
 * @returns the gate evidence, the truncated per-route input and at most K1 Jev candidates.
 */
export async function completeHybridRecall(
  ranker: ContinuumHybridTextRanker,
  draft: HybridDraft,
  completion: HybridRecallCompletion,
  signal: AbortSignal,
): Promise<HybridRecallPlan> {
  assertHybridLimits(completion.limits)
  if (completion.selector.snapshotVersion !== undefined
    && completion.selector.snapshotVersion !== draft.snapshotVersion) {
    throw new TypeError('hybrid recall must use one snapshot version')
  }
  signal.throwIfAborted()
  const selector: SnapshotSelector = { ...completion.selector, snapshotVersion: draft.snapshotVersion }
  const status = completion.categories === undefined
    ? 'unavailable' as const
    : completion.categories.tags.length === 0 ? 'empty' as const : 'settled' as const

  let l1Route: RankedRoute = { routeId: 'l1', rows: [] }
  let completedBudgetDrops: readonly RouteBudgetDrop[] = []
  let completedUnsettled = [] as typeof draft.unsettled
  if (status === 'settled' && completion.categories !== undefined && draft.unsettled.length === 0) {
    const group: L1CandidateGroup = {
      taxonomy: completion.categories.taxonomy,
      selectedTagIds: completion.categories.tags,
      untaggedLimit: ranker.untaggedLimit,
      status: 'settled',
    }
    const query = completion.authorized === undefined ? completion.query : searchSubject(completion.query)
    const completed = await ranker.rankStored(selector, query, { metadata: [], l1: group }, completion.limits, signal)
    signal.throwIfAborted()
    if (completed.snapshotVersion !== draft.snapshotVersion) throw new TypeError('hybrid recall must use one snapshot version')
    l1Route = completed.l1Route ?? { routeId: 'l1', rows: [] }
    completedBudgetDrops = completed.budgetDrops
    completedUnsettled = completed.unsettled
  }

  const nineRoutes: readonly RankedRoute[] = [draft.metadataRoute, ...draft.directRoutes, l1Route]
  const selectedTagIds = completion.categories?.tags ?? []
  const gate = applyL1Gate(nineRoutes, {
    status,
    selectedTagIds,
    taxonomy: completion.categories?.taxonomy,
    tags: completion.tags,
    visible: completion.visible,
    selector,
    limits: completion.limits,
  })
  signal.throwIfAborted()

  const metadataRoute = gate.routes.find(route => route.routeId === 'metadata') as RankedRoute
  const directRoutes = DIRECT_ROUTES.flatMap((routeId) => {
    const route = gate.routes.find(candidate => candidate.routeId === routeId)
    return route === undefined ? [] : [route]
  })
  const gatedL1 = gate.routes.find(route => route.routeId === 'l1') as RankedRoute
  const unranked = mergeUnranked(draft.unranked, [])
  const budgetDrops = Object.freeze([...draft.budgetDrops, ...completedBudgetDrops])
  const unsettled = Object.freeze([...new Map([...draft.unsettled, ...completedUnsettled]
    .map(range => [JSON.stringify(range), range] as const)).values()])
  if (!gate.active || unsettled.length > 0) {
    return freezePlan({
      snapshotVersion: draft.snapshotVersion, directRoutes, metadataRoute, l1Route: gatedL1,
      candidateKeys: draft.candidateKeys, unranked, budgetDrops, unsettled,
      routes: [], routeRanks: new Map(), fusedCases: [], jevCandidates: [], capacityDrops: [],
      gateEvidence: gate.evidence, active: false,
    })
  }

  // The fusion provider suppresses a constant route's repeated contribution. Count a sole shared hit exactly once.
  const firstDirect = completion.authorized && directRoutes.find(route => route.rows.length)?.rows[0]
  const single = firstDirect && gate.routes.every(route => route.rows.every(row => keyOf(row.key) === keyOf(firstDirect.key)))
  const fusionInput = single
    ? gate.routes.map(route => route.rows[0] === firstDirect ? route : { ...route, rows: [] })
    : gate.routes
  const contributions = completion.authorized ? distinctWindows(fusionInput) : fusionInput
  const fusionLimits = completion.limits.rankAll
    ? { ...completion.limits, maxRerankCandidates: Math.max(1, contributions.reduce((n, route) => n + route.rows.length, 0)) }
    : completion.limits
  const fusion = await ranker.fuse(selector, contributions, fusionLimits, signal)
  signal.throwIfAborted()
  const fused = dedupeFused([...fusion.fusedCases]
    .filter(item => Number.isFinite(item.fusedScore) && item.fusedScore > 0)
    .sort(compareFused))
  const byRoute = completion.authorized && fused.some(item => item.matchSpan === undefined)
    ? gate.routes.map(route => ({ id: route.routeId, rows: new Map(route.rows.map(row => [keyOf(row.key), row])) })) : []
  const ordered = fused.map((item) => {
    if (!byRoute.length || item.matchSpan !== undefined) return item
    const key = keyOf(item)
    let best: RankedRouteRow | undefined
    for (const route of byRoute) {
      const row = route.rows.get(key)
      if (row?.sourceSpans.length && (item.routeContributions[route.id] ?? 0) > 0 && (!best || row.rank < best.rank)) best = row
    }
    const matchSpan = best?.sourceSpans[0]
    return matchSpan ? { ...item, matchSpan } : item
  })
  const k1 = completion.limits.rankAll ? ordered.length : completion.limits.maxRerankCandidates
  // A verified readback can advance only inside this snapshot's gated, positive fusion.
  // Preserve the best direct result and never manufacture a score or a second binding.
  const readbackKeys = new Set(completion.readbacks?.map(item => keyOf({ recordId: item.id, revision: item.record.revision })))
  const priority = readbackKeys.size && ordered.length > k1
    ? ordered.filter((row, index) => index === 0 || readbackKeys.has(keyOf(row))) : []
  const pool = priority.length > 1 ? [...priority, ...ordered.filter(row => !priority.includes(row))] : ordered
  const jevCandidates = pool.slice(0, k1)
  const capacityDrops = pool.slice(k1).map(({ recordId, revision }) => ({ recordId, revision }))
  const routeRanks = factsByKey(gate.routes)
  return freezePlan({
    snapshotVersion: draft.snapshotVersion, directRoutes, metadataRoute, l1Route: gatedL1,
    candidateKeys: draft.candidateKeys, unranked: mergeUnranked(draft.unranked, fusion.unranked),
    budgetDrops, unsettled,
    routes: gate.routes, routeRanks, fusedCases: ordered, jevCandidates, capacityDrops,
    gateEvidence: gate.evidence, active: true,
  })
}

/** Reserve one rerank position for a verified peer from this same gated fusion.
 * @param plan - original result of the nine routes, with versioned contributions.
 * @param anchor - exact version of the hit that led to the lookup.
 * @param peers - eligible versions after current authorization and source checks.
 * @param limits - original candidate limits and lexical protection policy.
 * @returns unchanged scores and route ranks, with any displaced candidate recorded as a capacity drop.
 */
export function preferHybridPeer(
  plan: HybridRecallPlan, anchor: RecordKey, peers: readonly RecordKey[], limits: HybridRankingLimits,
): HybridRecallPlan {
  if (!plan.active || plan.unsettled.length > 0 || !plan.jevCandidates.some(item => keyOf(item) === keyOf(anchor))) return plan
  const eligible = new Set(peers.map(keyOf))
  const current = new Set(plan.jevCandidates.map(keyOf))
  const peer = plan.fusedCases.find(item => eligible.has(keyOf(item)) && !current.has(keyOf(item)))
  if (!peer || !plan.routeRanks.has(keyOf(peer))) return plan
  const removable = plan.jevCandidates.findLast((item) => {
    if (keyOf(item) === keyOf(anchor)) return false
    const facts = plan.routeRanks.get(keyOf(item))
    return facts !== undefined && (!limits.protectLexicalRecall || !DIRECT_ROUTES.some(route => facts.routeRanks[route] !== undefined))
  })
  if (!removable) return plan
  const kept = [...plan.jevCandidates.filter(item => item !== removable), peer]
  if (kept.length > limits.maxRerankCandidates || kept.length > limits.maxPool) return plan
  const keys = new Set(kept.map(keyOf))
  return freezePlan({ ...plan, jevCandidates: Object.freeze(kept), capacityDrops: Object.freeze(plan.fusedCases
    .filter(item => !keys.has(keyOf(item))).map(({ recordId, revision }) => ({ recordId, revision }))) })
}

interface L1GateInput {
  readonly visible?: ReadonlyMap<string, number> | undefined
  readonly status: 'settled' | 'empty' | 'unavailable'
  readonly selectedTagIds: readonly string[]
  readonly taxonomy?: { readonly version: string; readonly sha256: string } | undefined
  readonly tags: readonly MemoryTagProjection[]
  readonly selector: SnapshotSelector
  readonly limits: HybridRankingLimits
}

/** Gate outcome before fusion: either the nine routes, or an empty active selection. */
export interface L1GateOutcome {
  readonly routes: readonly RankedRoute[]
  readonly evidence: L1GateEvidence
  readonly active: boolean
}

/**
 * Apply the L1 category gate to the nine full routes.
 *
 * The gate runs only when the deduplicated candidate count exceeds `routeAbove`.
 * It removes a record from every route but never rescales a score; ranks are then
 * recomputed per route and only ranks at or above depth K1 are kept, ties included.
 * @param routes - metadata, seven direct windows and L1, before K1 truncation.
 * @param input - settled category status, tag projections and authorization selector.
 * @returns truncated routes and the evidence explaining every exclusion.
 */
export function applyL1Gate(routes: readonly RankedRoute[], input: L1GateInput): L1GateOutcome {
  const unique = new Set<string>()
  for (const route of routes) for (const row of route.rows) unique.add(keyOf(row.key))
  const triggered = !input.limits.rankAll && unique.size > input.limits.routeAbove
  const selectedTagIds = input.status === 'settled' ? input.selectedTagIds : []
  if (!triggered) {
    return {
      routes: routes.map(route => truncateRoute(route,
        input.limits.rankAll ? route.rows.length : input.limits.maxRerankCandidates, input.visible)),
      evidence: Object.freeze({ triggered: false, status: 'not-triggered', selectedTagIds, excludedKeys: [] }),
      active: true,
    }
  }
  if (input.status !== 'settled' || selectedTagIds.length === 0) {
    return {
      routes: [],
      evidence: Object.freeze({
        triggered: true, status: input.status === 'empty' ? 'empty-categories' : 'unavailable',
        selectedTagIds, excludedKeys: [],
      }),
      active: false,
    }
  }
  const selected = new Set(selectedTagIds)
  const lexical = new Set<string>()
  for (const route of routes) {
    if (!DIRECT_ROUTES.includes(route.routeId)) continue
    for (const row of route.rows) lexical.add(keyOf(row.key))
  }
  const projections = new Map<string, MemoryTagProjection>()
  for (const projection of input.tags) {
    if (projection.userPartition !== input.selector.userPartition) continue
    if (!input.selector.scopes.includes(projection.scope)) continue
    projections.set(keyOf(projection.key), projection)
  }
  const excluded = new Set<string>()
  for (const route of routes) {
    for (const row of route.rows) {
      const key = keyOf(row.key)
      if (excluded.has(key)) continue
      if (input.limits.protectLexicalRecall && lexical.has(key)) continue
      const projection = projections.get(key)
      if (projection === undefined || !projection.complete || projection.tags.length === 0) continue
      if (input.taxonomy === undefined) continue
      if (projection.taxonomy.version !== input.taxonomy.version
        || projection.taxonomy.sha256 !== input.taxonomy.sha256) continue
      if (projection.tags.some(tag => selected.has(tag))) continue
      excluded.add(key)
    }
  }
  const filtered = routes.map(route => truncateRoute({
    routeId: route.routeId,
    rows: route.rows.filter(row => !excluded.has(keyOf(row.key))),
  }, input.limits.maxRerankCandidates, input.visible))
  return {
    routes: filtered,
    evidence: Object.freeze({
      triggered: true, status: 'applied', selectedTagIds,
      excludedKeys: Object.freeze([...excluded].map(parseKey)),
    }),
    active: true,
  }
}

/**
 * Project fused records onto exact active revisions with bounded excerpts.
 *
 * K2 and the request byte budget stay with their owners: every fused record is
 * offered so an unscored record can never consume a K2 slot.
 * @param plan - completed recall whose `jevCandidates` are in Jev order.
 * @param records - exact revisions resolved for this request, keyed by `recordId#revision`.
 * @param config - excerpt byte limit only.
 * @returns candidates with fused and route facts, plus records that could not be projected.
 */
export function toMemoryCandidates(
  plan: HybridRecallPlan,
  records: ReadonlyMap<string, MemoryRecord>,
  config: { readonly maxExcerptBytes: number },
): RoutedCandidateSet {
  if (!Number.isSafeInteger(config.maxExcerptBytes) || config.maxExcerptBytes < 1) {
    throw new TypeError('maxExcerptBytes must be a positive safe integer')
  }
  const candidates: RoutedMemoryCandidate[] = []
  const dropped: RoutedCandidateDrop[] = []
  for (const fused of plan.jevCandidates) {
    const key = keyOf(fused)
    const record = records.get(key)
    if (record === undefined || String(record.id) !== fused.recordId || record.revision !== fused.revision) {
      dropped.push({ key: { recordId: fused.recordId, revision: fused.revision }, reason: 'stale-record' })
      continue
    }
    const facts = plan.routeRanks.get(key) ?? { routeRanks: {}, matchedTerms: [], sourceSpans: [] }
    const candidate = rankedMemoryCandidate(record, fused.fusedScore, config.maxExcerptBytes, fused.matchSpan)
    if (candidate === undefined) {
      dropped.push({ key: { recordId: fused.recordId, revision: fused.revision }, reason: 'excerpt-budget' })
      continue
    }
    candidates.push(Object.freeze({
      ...candidate,
      snapshotVersion: plan.snapshotVersion,
      fusedRank: fused.fusedRank,
      fusedScore: fused.fusedScore,
      routeContributions: fused.routeContributions,
      lexicalHit: DIRECT_ROUTES.some(routeId => facts.routeRanks[routeId] !== undefined),
      routeFacts: facts,
    }))
  }
  return Object.freeze({ candidates: Object.freeze(candidates), dropped: Object.freeze(dropped) })
}

/** Upper bound on logical reranking, independent of each provider's transport limits. */
export const MAX_RERANK_CANDIDATES = 128

/** Validate the hybrid ranking limits frozen by the plan.
 * @param limits - deployment settings for K1, K2, route capacity and fusion.
 */
export function assertHybridLimits(limits: HybridRankingLimits): void {
  const positive = (name: string, value: number): void => {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive safe integer`)
  }
  positive('maxPool', limits.maxPool)
  positive('maxRerankCandidates', limits.maxRerankCandidates)
  positive('maxCandidates', limits.maxCandidates)
  positive('routeAbove', limits.routeAbove)
  positive('rrfK', limits.rrfK)
  positive('maxQueryTermsPerStatement', limits.maxQueryTermsPerStatement)
  positive('queryCacheEntries', limits.queryCacheEntries)
  positive('maxPostingRows', limits.maxPostingRows)
  positive('maxSourceSpansPerTerm', limits.maxSourceSpansPerTerm)
  if (limits.maxRerankCandidates > MAX_RERANK_CANDIDATES) throw new TypeError(`maxRerankCandidates must not exceed ${MAX_RERANK_CANDIDATES}`)
  if (limits.maxCandidates > limits.maxRerankCandidates) throw new TypeError('maxCandidates must not exceed maxRerankCandidates')
  if (limits.maxRerankCandidates > limits.maxPool) throw new TypeError('maxRerankCandidates must not exceed maxPool')
  if (!Number.isFinite(limits.bm25K1) || limits.bm25K1 <= 0) throw new TypeError('bm25K1 must be positive')
  if (!Number.isFinite(limits.bm25B) || limits.bm25B < 0 || limits.bm25B > 1) throw new TypeError('bm25B must be within [0, 1]')
}

function truncateRoute(route: RankedRoute, depth: number, visible?: ReadonlyMap<string, number>): RankedRoute {
  const rows = route.rows
    .filter(row => Number.isFinite(row.score) && row.score > 0 && visible?.get(row.key.recordId) !== row.key.revision)
    .sort(compareRows)
  const ranked: RankedRouteRow[] = []
  const seen = new Set<string>()
  let rank = 0
  for (const [index, row] of rows.entries()) {
    // Equal scores share their first position. Even duplicate revisions count towards lower ranks.
    if (row.score !== rows[index - 1]?.score) rank = index + 1
    if (rank > depth) break
    const key = keyOf(row.key)
    if (seen.has(key)) continue
    seen.add(key)
    ranked.push(Object.freeze({ ...row, rank }))
  }
  return Object.freeze({ routeId: route.routeId, rows: Object.freeze(ranked) })
}

// Count overlapping direct-window evidence at its best rank. Preserve the unmodified routes for source attribution.
function distinctWindows(routes: readonly RankedRoute[]): readonly RankedRoute[] {
  const windows = routes.filter(route => DIRECT_ROUTES.includes(route.routeId)).flatMap(route => route.rows)
    .sort((a, b) => a.rank - b.rank)
  const accepted = new Map<string, RankedRouteRow['sourceSpans']>()
  const redundant = new Set<RankedRouteRow>()
  for (const row of windows) {
    if (!row.sourceSpans.length) continue
    const id = keyOf(row.key)
    const prior = accepted.get(id) ?? []
    const remaining = row.sourceSpans.filter(span => !prior.some(old => old.start < span.end && span.start < old.end))
    if (!remaining.length) redundant.add(row)
    else accepted.set(id, [...prior, ...remaining])
  }
  return routes.map(route => DIRECT_ROUTES.includes(route.routeId)
    ? { ...route, rows: route.rows.filter(row => !redundant.has(row)) } : route)
}

function compareRows(left: RankedRouteRow, right: RankedRouteRow): number {
  if (left.score !== right.score) return right.score - left.score
  if (left.key.recordId !== right.key.recordId) return left.key.recordId < right.key.recordId ? -1 : 1
  return left.key.revision - right.key.revision
}

function compareFused(left: FusedRecord, right: FusedRecord): number {
  if (left.fusedScore !== right.fusedScore) return right.fusedScore - left.fusedScore
  if (left.recordId !== right.recordId) return left.recordId < right.recordId ? -1 : 1
  return left.revision - right.revision
}

function dedupeFused(cases: readonly FusedRecord[]): readonly FusedRecord[] {
  const seen = new Set<string>()
  const kept: FusedRecord[] = []
  for (const item of cases) {
    const key = keyOf(item)
    if (seen.has(key)) continue
    seen.add(key)
    kept.push(item)
  }
  return kept
}

function mergeUnranked(left: readonly UnrankedRecord[], right: readonly UnrankedRecord[]): readonly UnrankedRecord[] {
  const seen = new Set<string>()
  const kept: UnrankedRecord[] = []
  for (const item of [...left, ...right]) {
    const key = `${keyOf(item.key)}#${item.reason}`
    if (seen.has(key)) continue
    seen.add(key)
    kept.push(item)
  }
  return Object.freeze(kept)
}

function factsByKey(routes: readonly RankedRoute[]): ReadonlyMap<string, RecallRouteFacts> {
  const facts = new Map<string, { routeRanks: Partial<Record<RouteId, number>>; matchedTerms: readonly string[]; sourceSpans: RecallRouteFacts['sourceSpans'] }>()
  for (const route of routes) {
    for (const row of route.rows) {
      const key = keyOf(row.key)
      const existing = facts.get(key) ?? { routeRanks: {}, matchedTerms: [], sourceSpans: [] }
      existing.routeRanks[route.routeId] = row.rank
      if (existing.matchedTerms.length === 0 && row.matchedTerms.length > 0) existing.matchedTerms = row.matchedTerms
      if (existing.sourceSpans.length === 0 && row.sourceSpans.length > 0) existing.sourceSpans = row.sourceSpans
      facts.set(key, existing)
    }
  }
  const frozen = new Map<string, RecallRouteFacts>()
  for (const [key, value] of facts) {
    frozen.set(key, Object.freeze({
      routeRanks: Object.freeze({ ...value.routeRanks }), matchedTerms: Object.freeze([...value.matchedTerms]),
      sourceSpans: Object.freeze([...value.sourceSpans]),
    }))
  }
  return frozen
}

function keyOf(key: { readonly recordId: string; readonly revision: number }): string {
  return JSON.stringify([key.recordId, key.revision])
}

function parseKey(value: string): RecordKey {
  const [recordId, revision] = JSON.parse(value) as [string, number]
  return { recordId, revision }
}

function assertSnapshotVersion(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('snapshotVersion must be a non-negative safe integer')
}

function freezePlan(plan: HybridRecallPlan): HybridRecallPlan {
  return Object.freeze(plan)
}
