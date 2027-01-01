/** Run Continuum's Python text ranking pool with one bounded request per worker. */
import { Context, Service } from '@deepseek-ai/cordis'
import type {
  ContinuumHybridTextRanker, ContinuumTextRanker, L1RankedRecord,
} from '@deepseek-ai/dsh-continuum/src/l1.ts'
import type {
  CandidateGroups, DocumentContribution, FusedRecord, FusionResult, HybridDraft, HybridRankingLimits,
  RankedRoute, RankedRouteRow, RecordKey, RouteBudgetDrop, RouteId, SnapshotSelector,
  SourceSpan, UnrankedRecord, UnsettledRange, WindowOrder,
} from '@deepseek-ai/dsh-continuum/src/bm25-types.ts'
import type { MemoryRecord } from '@deepseek-ai/dsh-continuum/src/records.ts'
import { JsonRpcLineTransport, JsonRpcResponseError } from '@deepseek-ai/dsh-sdk-protocol'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import z from '@deepseek-ai/schemastery'
import { tmpdir } from 'node:os'

/** Deployment settings for a trusted Python interpreter with the worker package installed. */
export interface Config {
  /** Python executable that imports the installed Continuum worker in isolated mode. */
  readonly python: string
  /** Complete request and response envelope size limit. */
  readonly maxFrameBytes: number
  /** Maximum total query and document windows in one request. */
  readonly maxGrams: number
  /** One execution deadline after the worker is ready. */
  readonly timeoutMs: number
  /** Limit for starting a worker and completing its handshake. Defaults to timeoutMs. */
  readonly startupTimeoutMs?: number
  /** Absolute request budget shared by both attempts; defaults to queueTimeoutMs plus timeoutMs. */
  readonly requestTimeoutMs?: number
  /** Independent time limit for waiting for a slot. */
  readonly queueTimeoutMs?: number
  /** Number of lazily started, independently cancellable local workers. */
  readonly workerCount?: number
  /** Slots reserved for ranking and fusion, not document indexing. */
  readonly reservedQueryWorkers?: number
  /** Combined serialized request budget, including queue entries and envelope allowances. */
  readonly maxPendingBytes?: number
  /** Active and waiting requests combined. One preserves immediate rejection while busy. */
  readonly maxPendingRequests?: number
  /** Maximum number of compensation candidates without comparable tags. */
  readonly untaggedLimit: number
}

const timerMax = 2 ** 31 - 1
const Config = z.object({
  python: z.string().default('python3'),
  maxFrameBytes: z.number().step(1).min(1024).default(4 * 1024 * 1024),
  maxGrams: z.number().step(1).min(1).default(250_000),
  timeoutMs: z.number().step(1).min(1).max(timerMax).default(3_000),
  startupTimeoutMs: z.number().step(1).min(1).max(timerMax),
  requestTimeoutMs: z.number().step(1).min(1).max(timerMax),
  queueTimeoutMs: z.number().step(1).min(1).max(timerMax).default(3_000),
  workerCount: z.number().step(1).min(1).max(1024).default(1),
  reservedQueryWorkers: z.number().step(1).min(0).max(1023).default(0),
  maxPendingBytes: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(64 * 1024 * 1024),
  maxPendingRequests: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(1),
  untaggedLimit: z.number().step(1).min(0).default(2),
})

const directOrders = ['2', '3', '4', '5', '6', '7', '8'] as const
const routeIds: readonly RouteId[] = ['metadata', 'l1', ...directOrders]
const unrankedReasons = ['no-window-match', 'no-fusion-contribution', 'budget-excluded', 'unsettled'] as const
const dropReasons = ['route-capacity', 'query-budget', 'source-span-capacity'] as const

interface Slot {
  readonly queryOnly: boolean
  worker?: Worker
  busy: boolean
  starts: number
}

type Grant = (slot: Slot) => void

/** Only a dispatched, read-only query that hit its own execution deadline can be retried. */
class StoredReadTimeout extends Error {}

interface Worker {
  readonly handle: SubprocessHandle
  readonly peer: JsonRpcLineTransport
  timing: boolean
  indexPages: boolean
  outputBytes: number
}

interface IndexFailure {
  phase: string
  kind: string
  inputBytes: number
  outputBytes?: number
  elapsedMs: number
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalid(message: string): Error {
  return new Error(message)
}

/** Decode one record key, rejecting a missing id, non-integer revision or non-object. */
function decodeKey(value: unknown): RecordKey {
  if (!object(value) || typeof value.recordId !== 'string' || value.recordId.length === 0) throw invalid('Invalid Continuum record key')
  if (typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 1) throw invalid('Invalid Continuum record revision')
  return { recordId: value.recordId, revision: value.revision }
}

function decodeSpan(value: unknown): SourceSpan {
  if (!object(value) || typeof value.start !== 'number' || !Number.isSafeInteger(value.start) || value.start < 0
    || typeof value.end !== 'number' || !Number.isSafeInteger(value.end) || value.end <= value.start) throw invalid('Invalid Continuum source span')
  return { start: value.start, end: value.end }
}

/** Decode one ranked row shared by a direct route and, on completion, the metadata/L1 route. */
function decodeMatch(value: unknown): RankedRouteRow {
  if (!object(value) || typeof value.score !== 'number' || !Number.isFinite(value.score) || value.score <= 0) throw invalid('Invalid Continuum rank score')
  if (typeof value.rank !== 'number' || !Number.isSafeInteger(value.rank) || value.rank < 1) throw invalid('Invalid Continuum rank')
  if (!Array.isArray(value.matchedTerms) || !value.matchedTerms.every(term => typeof term === 'string' && term.length > 0)) throw invalid('Invalid Continuum matched terms')
  if (!Array.isArray(value.sourceSpans)) throw invalid('Invalid Continuum source spans')
  return {
    key: decodeKey(value.key), score: value.score, rank: value.rank,
    matchedTerms: value.matchedTerms, sourceSpans: value.sourceSpans.map(decodeSpan),
  }
}

/** Decode one route, accepting only a direct window `2..8` or the internal `metadata`/`l1` route. */
function decodeRoute(value: unknown, allowed: readonly RouteId[]): RankedRoute {
  if (!object(value) || typeof value.routeId !== 'string' || !allowed.includes(value.routeId as RouteId)) throw invalid('Invalid Continuum route id')
  if (!Array.isArray(value.rows)) throw invalid('Invalid Continuum route rows')
  return { routeId: value.routeId as RouteId, rows: value.rows.map(decodeMatch) }
}

/** Decode one record without an effective contribution, keeping the worker's reason. */
function decodeUnranked(value: unknown): UnrankedRecord {
  if (!object(value) || typeof value.reason !== 'string' || !unrankedReasons.includes(value.reason as (typeof unrankedReasons)[number])) throw invalid('Invalid Continuum unranked reason')
  return { key: decodeKey(value.key), reason: value.reason as UnrankedRecord['reason'] }
}

function decodeUnexamined(value: unknown): { readonly start: number; readonly end: number; readonly reason: 'max-grams' | 'max-source-spans' | 'max-frame-bytes' } {
  if (!object(value) || typeof value.reason !== 'string') throw invalid('Invalid Continuum unexamined range')
  const reason = value.reason
  if (reason !== 'max-grams' && reason !== 'max-source-spans' && reason !== 'max-frame-bytes') throw invalid('Invalid Continuum unexamined reason')
  return { ...decodeSpan(value), reason }
}

function decodeDrops(value: unknown): readonly RouteBudgetDrop[] {
  if (!Array.isArray(value)) throw invalid('Invalid Continuum budget drops')
  return value.map((drop: unknown) => {
    if (!object(drop) || typeof drop.reason !== 'string' || !dropReasons.includes(drop.reason as (typeof dropReasons)[number])) throw invalid('Invalid Continuum budget drop reason')
    if (drop.routeId !== undefined && !routeIds.includes(drop.routeId as RouteId)) throw invalid('Invalid Continuum budget drop route')
    const decoded: RouteBudgetDrop = {
      ...(drop.routeId === undefined ? {} : { routeId: drop.routeId as RouteId }),
      ...(drop.key === undefined ? {} : { key: decodeKey(drop.key) }),
      reason: drop.reason as RouteBudgetDrop['reason'],
      ...(drop.unread === undefined ? {} : { unread: decodeUnexamined(drop.unread) }),
    }
    return decoded
  })
}

function decodeUnsettled(value: unknown): readonly UnsettledRange[] {
  if (!Array.isArray(value)) throw invalid('Invalid Continuum unsettled ranges')
  return value.map((range: unknown) => {
    if (!object(range) || typeof range.reason !== 'string' || range.reason.length === 0) throw invalid('Invalid Continuum unsettled reason')
    const decoded: UnsettledRange = {
      ...(typeof range.scope === 'string' ? { scope: range.scope } : {}),
      ...(typeof range.sessionId === 'string' ? { sessionId: range.sessionId as NonNullable<UnsettledRange['sessionId']> } : {}),
      ...(typeof range.fromEventSeq === 'number' ? { fromEventSeq: range.fromEventSeq as NonNullable<UnsettledRange['fromEventSeq']> } : {}),
      ...(typeof range.toEventSeq === 'number' ? { toEventSeq: range.toEventSeq as NonNullable<UnsettledRange['toEventSeq']> } : {}),
      reason: range.reason,
    }
    return decoded
  })
}

function decodeSnapshot(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid('Invalid Continuum snapshot version')
  return value
}

/** Decode the hybrid draft, including every direct route and the bookkeeping lists. */
function decodeHybridDraft(value: unknown): HybridDraft {
  if (!object(value) || value.version !== 1) throw invalid('Invalid Continuum stored ranking response')
  if (!Array.isArray(value.directRoutes)) throw invalid('Invalid Continuum direct routes')
  const directRoutes = value.directRoutes.map((route: unknown) => decodeRoute(route, directOrders))
  if (new Set(directRoutes.map(route => route.routeId)).size !== directRoutes.length) throw invalid('Duplicate Continuum direct route')
  const metadataRoute = decodeRoute(value.metadataRoute, ['metadata'])
  const l1Route = value.l1Route === undefined ? undefined : decodeRoute(value.l1Route, ['l1'])
  if (!Array.isArray(value.candidateKeys)) throw invalid('Invalid Continuum candidate keys')
  const candidateKeys = value.candidateKeys.map(decodeKey)
  if (!Array.isArray(value.unranked)) throw invalid('Invalid Continuum unranked records')
  return {
    snapshotVersion: decodeSnapshot(value.snapshotVersion),
    directRoutes,
    metadataRoute,
    ...(l1Route === undefined ? {} : { l1Route }),
    candidateKeys,
    unranked: value.unranked.map(decodeUnranked),
    budgetDrops: decodeDrops(value.budgetDrops),
    unsettled: decodeUnsettled(value.unsettled),
  }
}

/** Decode the fusion result, accepting every external route and keeping the worker's unranked reason. */
function decodeFusion(value: unknown): FusionResult {
  if (!object(value) || value.version !== 1 || !Array.isArray(value.fusedCases) || !Array.isArray(value.unranked)) throw invalid('Invalid Continuum fusion response')
  return {
    fusedCases: value.fusedCases.map((row: unknown) => decodeFusedCase(row, routeIds)),
    unranked: value.unranked.map(decodeUnranked),
  }
}

/** Decode one fused case; `allowed` fixes which route contributions the response may carry. */
function decodeFusedCase(value: unknown, allowed: readonly RouteId[]): FusedRecord {
  if (!object(value) || typeof value.recordId !== 'string' || value.recordId.length === 0 || typeof value.revision !== 'number'
    || !Number.isSafeInteger(value.revision) || value.revision < 1 || typeof value.fusedRank !== 'number'
    || !Number.isSafeInteger(value.fusedRank) || value.fusedRank < 1 || typeof value.fusedScore !== 'number'
    || !Number.isFinite(value.fusedScore) || value.fusedScore <= 0 || !object(value.routeContributions)) throw invalid('Invalid Continuum rank row')
  const routeContributions: Partial<Record<RouteId, number>> = {}
  for (const [routeId, contribution] of Object.entries(value.routeContributions)) {
    if (!routeIds.includes(routeId as RouteId) || !allowed.includes(routeId as RouteId) || typeof contribution !== 'number'
      || contribution <= 0 || !Number.isFinite(contribution)) {
      throw invalid('Invalid Continuum rank contribution')
    }
    routeContributions[routeId as RouteId] = contribution
  }
  if (Object.keys(routeContributions).length === 0) throw invalid('Missing Continuum rank contributions')
  const span = value.matchSpan
  const matchSpan = span === undefined ? {} : {
    matchSpan: (() => {
      if (!object(span) || typeof span.start !== 'number' || !Number.isSafeInteger(span.start) || span.start < 0
        || typeof span.end !== 'number' || !Number.isSafeInteger(span.end) || span.end <= span.start) throw invalid('Invalid Continuum match span')
      return { start: span.start, end: span.end }
    })(),
  }
  return {
    recordId: value.recordId, revision: value.revision, fusedRank: value.fusedRank, fusedScore: value.fusedScore,
    routeContributions, ...matchSpan,
  }
}

/** Decode the legacy L1 ranking response, which keeps only the seven-window contributions. */
function decodeRanking(value: unknown): readonly L1RankedRecord[] {
  if (!object(value) || value.version !== 1 || !Array.isArray(value.fusedCases)) throw invalid('Invalid Continuum ranking response')
  return value.fusedCases.map((row: unknown) => {
    const fused = decodeFusedCase(row, directOrders)
    const contributions = fused.routeContributions
    if (fused.matchSpan === undefined || Object.keys(contributions).length === 0
      || Object.keys(contributions).some(routeId => !directOrders.includes(routeId as (typeof directOrders)[number]))) {
      throw invalid('Invalid Continuum rank contribution')
    }
    return { recordId: fused.recordId, revision: fused.revision, fusedRank: fused.fusedRank, fusedScore: fused.fusedScore,
      routeContributions: contributions, matchSpan: fused.matchSpan }
  })
}

function decodeDocumentContribution(value: unknown): DocumentContribution {
  if (!object(value) || typeof value.algorithmVersion !== 'string' || typeof value.unicodeVersion !== 'string'
    || typeof value.regexVersion !== 'string' || !object(value.lengths)) throw invalid('Invalid Continuum document contribution')
  const lengths = {} as Record<WindowOrder, number>
  for (const order of [2, 3, 4, 5, 6, 7, 8] as const) {
    const count = value.lengths[String(order)]
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw invalid('Invalid Continuum document length')
    lengths[order] = count
  }
  if (!Array.isArray(value.postings) || typeof value.complete !== 'boolean' || !Array.isArray(value.unexamined)) throw invalid('Invalid Continuum document contribution')
  return {
    algorithmVersion: value.algorithmVersion, unicodeVersion: value.unicodeVersion, regexVersion: value.regexVersion,
    lengths,
    postings: value.postings.map((posting: unknown) => {
      if (!object(posting) || typeof posting.order !== 'number' || !(posting.order >= 2 && posting.order <= 8 && Number.isSafeInteger(posting.order))
        || typeof posting.term !== 'string' || posting.term.length === 0 || typeof posting.tf !== 'number'
        || !Number.isSafeInteger(posting.tf) || posting.tf < 1 || !Array.isArray(posting.spans)) throw invalid('Invalid Continuum posting')
      return { order: posting.order as WindowOrder, term: posting.term, tf: posting.tf, spans: posting.spans.map(decodeSpan) }
    }),
    complete: value.complete,
    unexamined: value.unexamined.map(decodeUnexamined),
  }
}

/** Supply opt-in, local text ranking for Continuum recall. */
export default class ContinuumNormalization extends Service implements ContinuumHybridTextRanker {
  static Config = Config
  static inject = ['subprocess']

  readonly untaggedLimit: number
  private readonly slots: Slot[]
  private readonly lifetime = new AbortController()
  private readonly queries = new Set<Grant>()
  private readonly documents = new Set<Grant>()
  private readonly pending = new Set<Promise<unknown>>()
  private pendingBytes = 0
  private indexing = 0
  private indexBytes = 0
  private preferDocument = false

  private get disposed(): boolean { return this.lifetime.signal.aborted }

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'continuumTextRanker')
    this.untaggedLimit = config.untaggedLimit
    const count = config.workerCount ?? 1
    const reserve = config.reservedQueryWorkers ?? 0
    if (reserve >= count || count > (config.maxPendingRequests ?? 1)) {
      throw new RangeError('Continuum requires reservedQueryWorkers < workerCount <= maxPendingRequests')
    }
    this.slots = Array.from({ length: count }, (_, i) => ({ queryOnly: i < reserve, busy: false, starts: 0 }))
    ctx.effect(() => async () => {
      this.lifetime.abort()
      await Promise.allSettled(this.pending)
      await Promise.all(this.slots.map(slot => this.close(slot)))
    })
  }

  async rank(input: Parameters<ContinuumTextRanker['rank']>[0], signal: AbortSignal): Promise<readonly L1RankedRecord[]> {
    return this.request('continuum.rank', { ...input, version: 1 }, signal, 'ranking request', decodeRanking)
  }

  async indexDocument(record: MemoryRecord, signal: AbortSignal): Promise<DocumentContribution> {
    const started = performance.now()
    const detail: IndexFailure = { phase: 'admission', kind: 'failed', inputBytes: Buffer.byteLength(record.content), elapsedMs: 0 }
    try {
      return await this.request('continuum.indexDocument', {
        version: 1, recordId: record.id, revision: record.revision, content: record.content,
      }, signal, 'document indexing request', decodeDocumentContribution, detail)
    } catch (error: unknown) {
      if (error instanceof Error && Object.isExtensible(error) && error !== signal.reason) {
        detail.elapsedMs = performance.now() - started
        if (this.disposed) detail.kind = 'disposed'
        else if (signal.aborted) detail.kind = 'cancelled'
        else if (error.message.startsWith('Continuum ranker is busy')) detail.kind = 'busy'
        else if (/exceeds .*limit|exceeds .*budget|exceed the byte budget/.test(error.message)) detail.kind = 'budget'
        else if (/^Invalid Continuum|^Incomplete Continuum/.test(error.message)) {
          detail.kind = 'invalid'
          detail.phase = 'decode'
        } else if (error.message.startsWith('Continuum worker exited')) detail.kind = 'transport'
        Object.assign(error, { indexFailure: detail })
      }
      throw error
    }
  }

  async rankStored(
    selector: SnapshotSelector,
    query: string,
    candidateGroups: CandidateGroups,
    limits: HybridRankingLimits,
    signal: AbortSignal,
  ): Promise<HybridDraft> {
    const params = structuredClone({ version: 1, selector, query, candidateGroups, limits })
    return this.request('continuum.rankStored', params, signal, 'stored ranking request', decodeHybridDraft)
  }

  async fuse(
    selector: SnapshotSelector,
    routes: readonly RankedRoute[],
    limits: HybridRankingLimits,
    signal: AbortSignal,
  ): Promise<FusionResult> {
    return this.request('continuum.fuse', { version: 1, selector, routes, limits }, signal, 'fusion request', decodeFusion)
  }

  /** Reserve request capacity before enqueuing; no worker is shared by simultaneous calls. */
  private async request<T>(
    method: string, params: object, signal: AbortSignal, label: string, decode: (value: unknown) => T, detail?: IndexFailure,
  ): Promise<T> {
    const started = performance.now()
    const queueMs = this.config.queueTimeoutMs ?? this.config.timeoutMs
    const totalMs = this.config.requestTimeoutMs ?? Math.min(timerMax, queueMs + this.config.timeoutMs)
    const expires = started + totalMs
    signal.throwIfAborted()
    if (this.disposed) throw new Error('Continuum ranker is closed')
    const indexing = method === 'continuum.indexDocument'
    const limit = this.config.maxPendingRequests ?? 1
    const reserve = this.config.reservedQueryWorkers ?? 0
    if (this.pending.size >= limit || (indexing && this.indexing >= limit - reserve)) throw new Error('Continuum ranker is busy')
    const bytes = Buffer.byteLength(JSON.stringify(params), 'utf8') + 256
    if (bytes > this.config.maxFrameBytes) throw new Error('Authorized corpus exceeds the ranking request limit')
    const budget = this.config.maxPendingBytes ?? Number.MAX_SAFE_INTEGER
    const indexLimit = budget - Math.ceil(budget / this.slots.length * reserve)
    if (bytes > budget - this.pendingBytes || (indexing && bytes > indexLimit - this.indexBytes)) {
      throw new Error('Continuum ranker is busy: input byte budget exceeded')
    }
    this.pendingBytes += bytes
    if (indexing) {
      this.indexing++
      this.indexBytes += bytes
    }
    // Keep one admission and byte reservation across attempts. Release the slot before rejoining the queue.
    const run = (attempt: number) => this.execute(method, params, signal, label, indexing, bytes, started, expires, attempt, decode, detail)
    const work = run(1).catch((error: unknown) => {
      if (!(error instanceof StoredReadTimeout) || signal.aborted || this.disposed || performance.now() >= expires) throw error
      return run(2)
    })
    this.pending.add(work)
    try {
      return await work
    } finally {
      this.pending.delete(work)
      this.pendingBytes -= bytes
      if (indexing) {
        this.indexing--
        this.indexBytes -= bytes
      }
    }
  }

  private async execute<T>(
    method: string, params: object, signal: AbortSignal, label: string, indexing: boolean, bytes: number,
    started: number, expires: number, attempt: number, decode: (value: unknown) => T, detail?: IndexFailure,
  ): Promise<T> {
    const start = performance.now()
    const stop = AbortSignal.any([signal, this.lifetime.signal])
    const queueMs = this.config.queueTimeoutMs ?? this.config.timeoutMs
    const startupLimit = this.config.startupTimeoutMs ?? this.config.timeoutMs
    const trace = process.env.DSH_HISTORY_DIAGNOSTICS === '1'
    const overall = () => new Error(`Continuum ${label} reached its overall deadline`)
    let overallTimer: AbortSignal | undefined
    const phaseSignal = (ms: number) => {
      stop.throwIfAborted()
      const left = Math.ceil(expires - performance.now())
      if (left <= 0) throw overall()
      const timer = AbortSignal.timeout(Math.min(ms, left))
      // A timer capped by the total budget can fire just before the monotonic clock reaches expires.
      overallTimer = left <= ms ? timer : undefined
      return AbortSignal.any([stop, timer])
    }
    let slot: Slot | undefined
    let dispatched: number | undefined
    let startupMs = 0
    let dispatchMs: number | undefined
    let receivedMs: number | undefined
    let pythonMs: number | undefined
    let returnMs: number | undefined
    let decodeMs: number | undefined
    let deadline: AbortSignal | undefined
    let timerLagMs: number | undefined
    let phase = 'queue'
    let outcome = 'ok'
    try {
      slot = this.slots.find(item => !item.busy && (!indexing || !item.queryOnly))
      if (slot) slot.busy = true
      else slot = await this.waitForSlot(indexing, phaseSignal(queueMs))
      dispatched = performance.now()
      stop.throwIfAborted()
      if (dispatched >= expires) throw overall()
      if (dispatched - start > queueMs) throw new Error(`Continuum ${label} queue timed out after ${queueMs} ms`)
      let worker = slot.worker
      if (!worker) {
        const runtime = this.ctx.get('subprocess')
        if (!(runtime instanceof LocalSubprocessRuntime)) throw new Error('Continuum ranking requires the local subprocess provider')
        phase = 'startup'
        worker = await this.start(slot, runtime, phaseSignal(startupLimit))
        startupMs = performance.now() - dispatched
        phase = 'ready'
        if (startupMs > startupLimit) throw new Error(`Continuum ${label} startup timed out after ${startupLimit} ms`)
      }
      const measured = worker.timing && process.platform === 'linux'
      const execution = phaseSignal(this.config.timeoutMs)
      deadline = execution
      phase = 'execution'
      dispatchMs = performance.now()
      const due = Math.min(expires, dispatchMs + this.config.timeoutMs)
      const sent = Number(process.hrtime.bigint()) / 1e6
      const drain = new AbortController()
      let check: NodeJS.Immediate | undefined
      // An overdue timer can run before poll delivers a reply already waiting in the pipe.
      const onTimeout = () => {
        if (stop.aborted) return
        timerLagMs = Math.max(0, performance.now() - due)
        check = setImmediate(() => { drain.abort(execution.reason) })
      }
      if (measured) execution.addEventListener('abort', onTimeout, { once: true })
      let result: unknown
      const outputStart = worker.outputBytes
      try {
        const active = measured ? AbortSignal.any([stop, drain.signal]) : execution
        const request = worker.timing && (trace || measured) ? { ...params, measureTiming: true } : params
        const pages = indexing && worker.indexPages
        result = await worker.peer.request(method, pages ? { ...request, indexPages: true } : request, active)
        if (pages && object(result) && 'page' in result) {
          result = await this.receiveIndex(worker, result, decodeKey(params), active, outputStart)
        }
      } finally {
        if (detail && worker.outputBytes > outputStart) detail.outputBytes = worker.outputBytes - outputStart
        execution.removeEventListener('abort', onTimeout)
        if (check) clearImmediate(check)
      }
      receivedMs = performance.now()
      // A complete reply has already vacated the protocol. A late Node callback must not restart a healthy worker.
      phase = 'response'
      let finishedInTime = false
      if (worker.timing && object(result) && object(result._timing)) {
        const timing = result._timing
        if (typeof timing.pythonMs === 'number' && timing.pythonMs >= 0 && Number.isFinite(timing.pythonMs)) pythonMs = timing.pythonMs
        if (measured && typeof timing.finishedMs === 'number') {
          // Linux Node and Python processes share CLOCK_MONOTONIC. A duration alone cannot date a late reply.
          const elapsed = Number(process.hrtime.bigint()) / 1e6 - timing.finishedMs
          const completed = timing.finishedMs - sent
          if (elapsed >= 0 && completed >= 0 && pythonMs !== undefined && pythonMs <= completed) {
            returnMs = elapsed
            finishedInTime = completed < this.config.timeoutMs
          }
        }
      }
      stop.throwIfAborted()
      if (receivedMs >= expires) throw overall()
      const decoded = decode(result)
      decodeMs = performance.now() - receivedMs
      if (performance.now() >= expires) throw overall()
      if ((execution.aborted || receivedMs >= due) && !finishedInTime) {
        throw new DOMException('Worker completion not confirmed before the execution deadline', 'TimeoutError')
      }
      phase = 'completed'
      return decoded
    } catch (error: unknown) {
      const expired = performance.now() >= expires || (overallTimer?.aborted === true && this.timedOut(error))
      outcome = this.disposed ? 'disposed' : signal.aborted ? 'cancelled' : this.timedOut(error) || expired ? 'timeout' : 'failed'
      if (phase === 'startup' && dispatched !== undefined) startupMs = performance.now() - dispatched
      if (detail) {
        detail.phase = error instanceof JsonRpcResponseError ? 'request-rejected' : phase === 'ready' ? 'execution' : phase
        if (outcome === 'timeout' || error instanceof Error && error.message.includes('timed out')) detail.kind = 'timeout'
      }
      if (error instanceof JsonRpcResponseError && !stop.aborted) {
        phase = error.code === -32041 ? 'snapshot-conflict' : 'request-rejected'
        throw error
      }
      if (slot && (phase === 'startup' || phase === 'execution')) await this.close(slot)
      if (outcome === 'timeout') {
        if (expired) throw overall()
        if (phase === 'queue') throw new Error(`Continuum ${label} queue timed out after ${queueMs} ms`)
        if (phase === 'startup') throw new Error(`Continuum ${label} startup timed out after ${startupLimit} ms`)
        if (method === 'continuum.rankStored' && ((phase === 'execution' && deadline?.reason === error) || phase === 'response')) {
          throw new StoredReadTimeout(`Continuum ${label} timed out after ${this.config.timeoutMs} ms`, { cause: error })
        }
      }
      throw this.classify(error, signal, label)
    } finally {
      if (slot) this.release(slot)
      if (trace) {
        const now = performance.now()
        process.stderr.write(`DSH_HISTORY_DIAG_RANKER ${JSON.stringify({
          method, phase, outcome, bytes, attempt, queueMs: (dispatched ?? now) - start, startupMs,
          workerMs: dispatched === undefined ? 0 : now - dispatched, pythonMs, returnMs, decodeMs, timerLagMs,
          rpcMs: dispatchMs === undefined ? undefined : (receivedMs ?? now) - dispatchMs, totalMs: now - started,
          restarts: slot ? Math.max(0, slot.starts - 1) : 0,
          queued: this.queries.size + this.documents.size, pendingBytes: this.pendingBytes,
        })}\n`)
      }
    }
  }

  /** Consume one document on its existing worker and deadline. No partial page reaches the index store. */
  private async receiveIndex(
    worker: Worker, first: Record<string, unknown>, key: RecordKey, signal: AbortSignal, outputStart: number,
  ) {
    const { pages, stream } = first
    if (typeof pages !== 'number' || !Number.isSafeInteger(pages) || pages < 1 || pages > this.config.maxGrams
      || !(typeof stream === 'string' || typeof stream === 'number') || first.recordId !== key.recordId || first.revision !== key.revision
      || !object(first.lengths)) throw invalid('Invalid Continuum index page header')
    const postings = []
    let grams = 0
    const lengths = new Map<number, number>()
    let replies: PromiseSettledResult<unknown>[] = [{ status: 'fulfilled', value: first }]
    for (let page = 0; page < pages; page++) {
      signal.throwIfAborted()
      if (!replies.length) {
        // The worker targets one eighth of the frame budget per page. Queue one window in wire order;
        // drain all its requests before releasing this worker, including after a peer error.
        const length = Math.min(8, pages - page)
        replies = await Promise.allSettled(Array.from({ length }, (_, offset) =>
          worker.peer.request('continuum.indexPage', { version: 1, stream, page: page + offset }, signal)))
        signal.throwIfAborted()
      }
      const next = replies.shift()
      if (next?.status === 'rejected') throw next.reason
      const reply = next?.value
      if (!object(reply) || reply.stream !== stream || reply.page !== page || !Array.isArray(reply.rows)) {
        throw invalid('Invalid Continuum index page sequence')
      }
      if (worker.outputBytes - outputStart > this.config.maxFrameBytes) throw invalid('Continuum index pages exceed the byte budget')
      for (const row of reply.rows) {
        if (!Array.isArray(row) || row.length !== 4) throw invalid('Invalid Continuum index row')
        const fields: readonly unknown[] = row
        const [order, term, tf, offsets] = fields
        if (typeof order !== 'number' || typeof tf !== 'number' || !Number.isSafeInteger(tf) || tf < 1
          || !Array.isArray(offsets) || offsets.length !== tf * 2 || (grams += tf) > this.config.maxGrams) {
          throw invalid('Invalid Continuum index frequency')
        }
        lengths.set(order, (lengths.get(order) ?? 0) + tf)
        const positions: readonly unknown[] = offsets
        const spans = []
        for (let i = 0; i < positions.length; i += 2) spans.push({ start: positions[i], end: positions[i + 1] })
        postings.push({ order, term, tf, spans })
      }
    }
    for (const order of directOrders) {
      if (first.lengths[order] !== (lengths.get(Number(order)) ?? 0)) throw invalid('Incomplete Continuum index pages')
    }
    return { ...first, postings }
  }

  private waitForSlot(indexing: boolean, deadline: AbortSignal): Promise<Slot> {
    const queue = indexing ? this.documents : this.queries
    return new Promise((resolve, reject) => {
      const enter = (slot: Slot) => {
        queue.delete(enter)
        deadline.removeEventListener('abort', cancel)
        resolve(slot)
      }
      const cancel = () => {
        queue.delete(enter)
        reject(deadline.reason instanceof Error ? deadline.reason : new Error('Continuum request cancelled while waiting'))
      }
      queue.add(enter)
      deadline.addEventListener('abort', cancel, { once: true })
    })
  }

  /** Prefer the first waiting query, then alternate contested shared slots to avoid starving background indexing. */
  private release(slot: Slot): void {
    const document = !slot.queryOnly && this.documents.size && (!this.queries.size || this.preferDocument)
    if (!slot.queryOnly && this.documents.size && this.queries.size) this.preferDocument = !this.preferDocument
    else if (!slot.queryOnly) this.preferDocument = false
    const next = (document ? this.documents : this.queries).values().next()
    if (this.disposed || next.done) slot.busy = false
    else next.value(slot)
  }

  /**
   * Preserve why the request ended so cancellation, timeout, worker exit and protocol
   * failures stay distinguishable to the caller.
   * @param error - failure thrown by the transport or decoder.
   * @param signal - caller signal, used to distinguish caller cancellation.
   * @param label - phrase naming the abandoned request.
   * @returns the error to surface.
   */
  private classify(error: unknown, signal: AbortSignal, label: string): unknown {
    if (this.disposed) return new Error(`Continuum ranker was disposed during the ${label}`, { cause: error })
    if (signal.aborted) return new Error(`Continuum ${label} was cancelled`, { cause: signal.reason })
    if (this.timedOut(error)) return new Error(`Continuum ${label} timed out after ${this.config.timeoutMs} ms`, { cause: error })
    if (error instanceof Error && /worker|input closed|transport closed|protocol/i.test(error.message)) {
      return new Error(`Continuum worker exited during the ${label}`, { cause: error })
    }
    return error
  }

  private timedOut(error: unknown): boolean {
    return error instanceof DOMException && error.name === 'TimeoutError'
  }

  private async start(slot: Slot, runtime: LocalSubprocessRuntime, signal: AbortSignal): Promise<Worker> {
    const executable = await runtime.resolveExecutable(this.config.python, undefined, signal)
    signal.throwIfAborted()
    if (this.disposed) throw new Error('Continuum ranker is closed')
    slot.starts++
    const handle = runtime.spawn({
      argv: [executable, '-I', '-B', '-m', 'dsh_continuum_normalization.worker', '--max-frame-bytes', String(this.config.maxFrameBytes),
        '--max-grams', String(this.config.maxGrams)],
      cwd: tmpdir(), stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 1024 } }, graceMs: 500,
    })
    if (handle.stdout === undefined || handle.stdin === undefined) {
      handle.terminate()
      await handle.done
      throw new Error('Continuum worker has no protocol pipes')
    }
    const peer = new JsonRpcLineTransport(handle.stdout, handle.stdin)
    const worker = { handle, peer, timing: false, indexPages: false, outputBytes: 0 }
    slot.worker = worker
    peer.start()
    handle.stdout.on('data', (chunk: Buffer | string) => { worker.outputBytes += Buffer.byteLength(chunk) })
    void handle.done.then(() => { this.onExit(slot, worker) }, () => { this.onExit(slot, worker) })
    const info = await peer.request('continuum.normalizerInfo', { version: 1, timing: true, indexPages: true }, signal)
    if (!object(info) || info.version !== 1) throw new Error('Unsupported Continuum worker protocol')
    worker.timing = info.timing === true
    worker.indexPages = info.indexPages === true
    return worker
  }

  private onExit(slot: Slot, worker: Worker): void {
    worker.peer.close()
    if (slot.worker === worker) delete slot.worker
  }

  private async close(slot: Slot): Promise<void> {
    const worker = slot.worker
    if (!worker) return
    this.onExit(slot, worker)
    worker.handle.terminate()
    await worker.handle.done.catch((error: unknown) => {
      this.ctx.logger.warn(`Continuum ranking worker closed without an exit result: ${String(error)}`)
    })
  }
}
