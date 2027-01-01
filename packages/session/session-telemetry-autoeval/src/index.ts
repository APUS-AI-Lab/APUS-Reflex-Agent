/** Route registered Session ledger records into a durable AutoEval queue. */
import type { Context } from '@deepseek-ai/cordis'
import { reviewedLedgerBody } from './ledger-evidence.ts'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
// Load the summary event declaration without loading a compaction provider.
import type {} from '@deepseek-ai/dsh-compaction'
import { SessionId, SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { buildRequestView, installRequestDispatchRecorder } from '@deepseek-ai/dsh-session-query'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import {
  SessionRunContextRegistry, SessionTelemetryBackend, SessionTelemetryCoordinator,
  type SessionRunContext, type SessionTelemetryRecord,
} from '@deepseek-ai/dsh-session-telemetry'
import type { KvFacet, KvUnit } from '@deepseek-ai/dsh-storage'
import { DurableMonitorOutbox, type MonitorEnvelope, type MonitorOutboxLimits, type MonitorSourceEnvelope } from './outbox.ts'
import { persistRunIntent, readRunIntent, type NativeMonitorRunIntent } from './intent.ts'

export { AutoEvalHttpSink, type AutoEvalHttpOptions } from './http.ts'

/** Identity that the producer already owns before delivering its current turn. */
export interface NativeRunIdentity extends SessionRunContext {
  readonly traceUserId: string
  readonly requestId?: string
  readonly traceUserIdSource?: 'explicit' | 'account-hour' | 'hour-only'
  /** Append a manual Web turn to its root Session's trace without changing its own delivery identity. */
  readonly traceScope?: 'session'
  readonly benchmark?: string
  readonly datasetVersion?: string
  readonly datasetSha256?: string
  readonly runUser?: string
  readonly harness?: string
  readonly evaluationId?: string
  readonly caseId?: string
}

type DeliveryIdentity = NativeRunIdentity & Pick<NativeMonitorRunIntent, 'previousRunId'>

/** Runtime dependencies of the registered Session sender. */
export interface AutoEvalMonitorOptions {
  /** Storage facet that opens one dedicated KV unit for each run's outbox. */
  readonly kv: KvFacet
  /** Optional KV unit whose `runs` records retain delivery bindings and terminal checkpoints for startup recovery. */
  readonly deliveryIndex?: KvUnit
  /** Storage and batch limits applied when opening each run's outbox. */
  readonly limits: MonitorOutboxLimits
  /** Caps pending writes, the registration prefix and retained recovery statuses before capture queues more records. */
  readonly pendingHandoffs: number
  /** Native-only runs whose records must not enter the external evaluation queue. */
  readonly excludedBenchmarks?: readonly string[]
  /** Maximum UTF-8 bytes of one compaction summary adapter request captured for delivery; unset disables capture. */
  readonly summaryRequestBytes?: number
  /** Maximum UTF-8 bytes for explicitly enabled, reviewed business evidence per run. Omit to disable. */
  readonly observationEvidenceBytes?: number
  /** Requires separate permission for query and missing-topic text. */
  readonly observationRecallText?: boolean
  /** Permit export of reviewed native correlation fields. */
  readonly telemetryAttributes?: boolean
  /** Permit relative file names from verified workspace summaries. */
  readonly workspacePaths?: boolean
  /** Exact endpoint digests mapped to public labels. */
  readonly executionAliases?: {
    /** Lowercase SHA-256 hex digest of the exact endpoint string. */
    digest: string
    /** Receiver-approved public name, never the address or authentication material. */
    label: string
  }[]
  /** Maximum on-disk Session bytes opened during automatic startup recovery. */
  readonly maxStartupRecoverySessionBytes?: number
  /** Opt-in automatic send and receipt confirmation settings; unset leaves delivery to explicit callers. */
  readonly automaticDelivery?: {
    /** Maximum send attempts per batch, receipt lookups per confirmation pass, and recovery send attempts before waiting to retry. */
    readonly maxAttempts: number
    /** Delay between attempts; a failed automatic batch or recovery retry waits for the longer of this and `attemptTimeoutMs`. */
    readonly retryDelayMs: number
    /** Local batch preparation deadline. Defaults to one attempt per shard plus one for the cursor. */
    readonly localTimeoutMs?: number
    /** Encode an immutable batch before starting the transport clock. Completed runs use their own encoder. */
    readonly prepare?: (
      entries: readonly MonitorEnvelope[], signal: AbortSignal, finishing: boolean,
    ) => Promise<(signal: AbortSignal) => Promise<unknown>>
    /** Maximum time to collect a partial history batch before reading it back. Zero or absent disables waiting. */
    readonly replayReadDelayMs?: number
    /** Independent deadline for encoding, sending, and each receipt lookup. */
    readonly attemptTimeoutMs: number
    /** Reads one receipt query for the accepted position; unset skips closure confirmation. */
    readonly lookup?: (query: NativeReceiptQuery, signal: AbortSignal) => Promise<unknown>
  }
  /** Sends one ordered batch to the sink and returns its durable intake receipt. */
  readonly send: (entries: readonly MonitorEnvelope[], signal: AbortSignal) => Promise<unknown>
}

/** Query parameters accepted by the AutoEval receipt endpoint. */
export type NativeReceiptQuery = {
  /** Last delivery position accepted by the receiver that the receipt query confirms. */
  readonly through: number
} & (
  | {
    /** Run identity for an ordinary run receipt query. */
    readonly run_id: string
  }
  | {
    /** Evaluation identity for a case-scoped receipt query. */
    readonly evaluation_id: string
    /** Case identity paired with `evaluation_id` for a case-scoped receipt query. */
    readonly case_id: string
  }
)

type TerminalStatus = 'succeeded' | 'failed' | 'cancelled'

function turnStatus(kind: SessionEvent<'turn/end'>['data']['reason']['kind']): TerminalStatus {
  return kind === 'completed' ? 'succeeded' : kind === 'aborted' ? 'cancelled' : 'failed'
}

class RecoveryCapacityError extends Error {}

const observationKinds = new Set([
  'memory_access', 'index_commit', 'memory_comparison', 'memory_relation', 'memory_order',
  'memory_retrieval', 'memory_fusion', 'memory_coverage', 'memory_select', 'work_judgement',
  'history_selection', 'memory_budget_choice', 'memory_evidence_group', 'request_delivery',
  'jev_dispatch', 'jev_query', 'jev_selection', 'jev_batch',
])

// Check nested references before review and again when reopening a terminal checkpoint.
function localEvidence(value: unknown, root: string, depth = 0): boolean {
  if (depth > 32) return false
  if (!value || typeof value !== 'object') return true
  return Object.entries(value).every(([key, child]) => {
    if (key === 'sessionId' || key === 'recordSessionId') return child === root
    return !/^(?:credentials|authorization|cookie|secret|apiKey|password|userPartition|projectGrant|sharedGrant|taskGrant|sessionSeq|sourceSessionSeq|sourceSessionId|parentNodeId|nodeId|endpoint|cwd|rawText|accessToken|refreshToken)$/iu.test(key.replaceAll(/[-_]/gu, ''))
      && localEvidence(child, root, depth + 1)
  })
}

type EvidencePanel = { input?: object; output?: object; metadata?: object }
interface TerminalDelivery {
  readonly evidence?: readonly string[]
  readonly status: TerminalStatus
  readonly time: number
}

type SummaryRequestHandoff = (
  compactionId: string, append: () => SessionEvent<'compaction/summary'>,
) => SessionEvent<'compaction/summary'>

interface SummaryDispatch {
  readonly provider: string
  readonly model: string
  readonly messages: readonly unknown[]
  readonly tools?: readonly unknown[]
  readonly system?: string
  readonly maxTokens?: number
}

interface ActiveRun {
  evidence?: { rows: { json: string; current?: () => boolean; boundary?: number }[]; bytes: number }
  readonly identity: DeliveryIdentity
  deliveryHeld?: true
  readonly root: string
  readonly replay?: true
  /** Only the source positions need to survive a crash; the Session owns the payloads. */
  replayPrefix?: { through: number; history: number[] }
  readonly firstSeq: number
  readonly childStarts: Map<string, number>
  readonly outbox: DurableMonitorOutbox
  readonly unit: KvUnit
  withdraw?: () => void
  writes: Promise<void>
  /** Writes handed over and not yet settled. */
  pending: number
  /** Records accepted for this run and waiting for a write slot. */
  queue: (QueuedRecord | RootRange)[]
  /** Whether a scheduled drain is already queued on the microtask queue. */
  draining: boolean
  /** One non-sliding read deadline for the first queued replay range. */
  replayReadTimer?: ReturnType<typeof setTimeout>
  error: Error | undefined
  messageBound?: true
  /** Monotonic start of terminal handling for live runs with timing enabled. Never used to date an event. */
  finishStarted?: number
  /** Covers the final root range even after the turn releases its Session binding. */
  finalFlush?: Promise<boolean>
  unwatch?: () => void
  pump?: Promise<void>
  /** One abortable cooldown between bounded retry windows; it never owns a Session. */
  cooldown?: Promise<void>
  ended: boolean
}

/** Release the live Session without closing the delivery queue that outlives it. */
function detachSession(run: ActiveRun): void {
  clearTimeout(run.replayReadTimer)
  delete run.replayReadTimer
  const { unwatch, withdraw } = run
  delete run.unwatch
  delete run.withdraw
  try {
    unwatch?.()
  } finally {
    withdraw?.()
  }
}

/** The original root log owns the payloads. A pending interval retains no message bodies. */
interface RootRange {
  seq: number
  through: number
  history: Set<number>
  capturedAt?: number
  readDue?: number
}

interface RangeTiming {
  flushMs: number
  readMs: number
  projectMs: number
  persistMs: number
  capacityMs: number
}

/** One accepted record waiting for a write slot, with everything its write needs. */
interface QueuedRecord {
  readonly source: string
  readonly seq: number
  readonly firstSeq: number
  readonly type: string
  readonly record: SessionTelemetryRecord
  /** Only available during the synchronous compaction callback. */
  readonly summary?: { view: Record<string, unknown>; evidence: boolean }
}

/** A Session backend that accepts only records from registered native runs. */
export default class AutoEvalMonitorBackend extends SessionTelemetryBackend {
  static inject = ['sessions']
  readonly sharing = 'full'
  private readonly registry: SessionRunContextRegistry
  private readonly coordinator: SessionTelemetryCoordinator
  private readonly runs = new Map<string, ActiveRun>()
  private readonly summaryHandoffs = new Map<string, {
    runId: string
    compactionId: string
    request: Record<string, unknown>
  }>()
  private readonly recoveredStatuses = new Map<string, {
    root: string
    finalEnqueued: boolean
    status: ReturnType<DurableMonitorOutbox['status']>
  }>()
  private readonly owners = new Set<Session>()
  private readonly reservedIds = new Set<string>()
  private readonly excludedRuns = new Set<string>()
  private closed = false
  private readonly stopping = new AbortController()
  private recoveryTask: Promise<void> | undefined

  constructor(private readonly host: Context, private readonly options: AutoEvalMonitorOptions) {
    super(host)
    const ctx = host
    const automatic = options.automaticDelivery
    if (automatic !== undefined && (
      !Number.isSafeInteger(automatic.maxAttempts) || automatic.maxAttempts < 1
      || !Number.isSafeInteger(automatic.retryDelayMs) || automatic.retryDelayMs < 0 || automatic.retryDelayMs > 0x7fffffff
      || (automatic.replayReadDelayMs !== undefined && (!Number.isSafeInteger(automatic.replayReadDelayMs)
        || automatic.replayReadDelayMs < 0 || automatic.replayReadDelayMs > 0x7fffffff))
      || (automatic.localTimeoutMs !== undefined && (!Number.isSafeInteger(automatic.localTimeoutMs)
        || automatic.localTimeoutMs < 1 || automatic.localTimeoutMs > 0x7fffffff))
      || !Number.isSafeInteger(automatic.attemptTimeoutMs) || automatic.attemptTimeoutMs < 1 || automatic.attemptTimeoutMs > 0x7fffffff
    )) throw new TypeError('invalid automatic monitor delivery limits')
    if (!Number.isSafeInteger(options.pendingHandoffs) || options.pendingHandoffs < 1) {
      throw new TypeError('monitor pending handoffs must be positive')
    }
    const evidenceBytes = options.observationEvidenceBytes
    if (evidenceBytes !== undefined && (!Number.isSafeInteger(evidenceBytes) || evidenceBytes < 1)) {
      throw new TypeError('observationEvidenceBytes must be a positive integer')
    }
    const summaryRequestBytes = options.summaryRequestBytes
    if (summaryRequestBytes !== undefined && (!Number.isSafeInteger(summaryRequestBytes) || summaryRequestBytes < 1)) {
      throw new TypeError('summary request capture limit must be a positive integer')
    }
    if (options.excludedBenchmarks?.some(value => typeof value !== 'string' || value.trim() === '')) {
      throw new TypeError('excluded monitor benchmarks must be nonempty strings')
    }
    const registered = ctx.get('sessionRunContext')
    this.registry = registered ?? new SessionRunContextRegistry()
    if (registered === undefined) ctx.provide('sessionRunContext', this.registry)
    ctx.provide('sessionNativeMonitor', this)
    this.coordinator = new SessionTelemetryCoordinator(ctx, this, { includeHistory: true })
    ctx.effect(() => installRequestDispatchRecorder(ctx, (session) => {
      const identity = this.registry.of(session)
      return identity !== undefined && this.runs.get(identity.runId)?.identity.traceScope === 'session'
    }))
  }

  /**
   * Persist the start marker, then bind one root Session to the producer's run.
   * @param session - root Session before delivery.
   * @param identity - real run and user grouping supplied by its producer.
   */
  async begin(session: Session, identity: NativeRunIdentity): Promise<void> {
    await this.openRun(session, identity)
  }

  private async openRun(session: Session, identity: NativeRunIdentity, replay?: true, messageId?: string): Promise<void> {
    if (identity.benchmark !== undefined && this.options.excludedBenchmarks?.includes(identity.benchmark)) {
      this.excludedRuns.add(identity.runId)
      return
    }
    this.assertOpen()
    if (this.owners.has(session) || this.reservedIds.has(identity.runId) || this.registry.of(session) !== undefined) {
      throw new Error('native monitor run already assigned')
    }
    if (!identity.runId.trim() || !identity.traceUserId.trim()
      || Array.from(identity.traceUserId).length > 256 || /[\u0000-\u001f\u007f]/.test(identity.traceUserId)
      || (identity.evaluationId === undefined) !== (identity.caseId === undefined)
      || (identity.traceScope !== undefined && (identity.triggerKind !== 'manual' || identity.evaluationId !== undefined || replay))
      || identity.evaluationId?.trim() === '' || identity.caseId?.trim() === '') throw new TypeError('invalid native monitor identity')
    this.owners.add(session)
    this.reservedIds.add(identity.runId)
    let unit: KvUnit | undefined
    let outbox: DurableMonitorOutbox | undefined
    let registration: ActiveRun | undefined
    try {
      const intent = await persistRunIntent(this.host, session, identity,
        identity.traceScope === 'session' ? runId => this.hasPriorWebDelivery(String(session.id), runId) : undefined)
      const registered: DeliveryIdentity = { ...identity,
        ...(intent.data.previousRunId === undefined ? {} : { previousRunId: intent.data.previousRunId }),
      }
      unit = await this.openUnit(identity.runId)
      outbox = await DurableMonitorOutbox.open(unit, identity.runId, this.options.limits)
      const root = String(session.id)
      await outbox.enqueue(this.lifecycle(registered, root, 0, false, 'run/start', {
        triggerKind: identity.triggerKind, deployment: this.runtimeDeploymentFacts(session),
      }))
      this.assertOpen()
      const firstSeq = Number(intent.seq) + 1
      const preludeCount = Number(session.seq) - firstSeq
      if (preludeCount > this.options.pendingHandoffs) {
        throw new Error('native monitor registration prefix exceeds the handoff limit')
      }
      const withdraw = this.registry.assign(session, registered)
      const run: ActiveRun = {
        identity: registered, root, ...(replay ? { replay } : {}), firstSeq, childStarts: new Map(), outbox,
        ...(replay && this.options.deliveryIndex && this.options.automaticDelivery
          ? { replayPrefix: { through: firstSeq + preludeCount - 1, history: [] } } : {}),
        ...(registered.traceScope === 'session' ? { deliveryHeld: true } : {}),
        unit, withdraw: () => { withdraw(); this.owners.delete(session) },
        writes: Promise.resolve(), pending: preludeCount, queue: [], draining: false,
        error: undefined, ended: false,
      }
      registration = run
      this.runs.set(identity.runId, run)
      if (preludeCount > 0) {
        this.coordinator.skipQueuedPrefix(session, SessionSeq(firstSeq + preludeCount - 1))
        const prelude = this.enqueueRegistrationPrefix(session, run, preludeCount).catch((error: unknown) => {
          run.error ??= error instanceof Error ? error : new Error(String(error))
        }).finally(() => {
          run.pending -= preludeCount
          // Records that arrived while the registration prefix held the slots
          // are waited on this run; release them now that the prefix settled.
          if (run.queue.length > 0) this.scheduleDrain(run)
        })
        run.writes = prelude
        await prelude
      }
      if (run.error !== undefined) throw run.error
      if (messageId !== undefined) {
        await this.options.deliveryIndex?.putRecord('runs', this.deliveryKey(identity.runId), {
          runId: identity.runId, root, binding: { messageId, firstSeq },
        })
      }
      delete run.deliveryHeld
      this.requestDrain(identity.runId)
    } catch (error: unknown) {
      if (registration !== undefined) {
        detachSession(registration)
        this.runs.delete(identity.runId)
        await registration.writes
      }
      try {
        await outbox?.markDegraded()
      } finally {
        this.owners.delete(session)
        this.reservedIds.delete(identity.runId)
        await unit?.close()
      }
      throw error
    }
  }

  private async hasPriorWebDelivery(root: string, runId: string): Promise<boolean> {
    const entry = await this.options.deliveryIndex?.getRecord('runs', this.deliveryKey(runId))
    if (entry !== undefined && entry !== null) {
      if (typeof entry !== 'object' || !('runId' in entry) || entry.runId !== runId
        || !('root' in entry) || entry.root !== root || (!('binding' in entry) && !('terminal' in entry))) {
        throw new Error('native Web monitor delivery checkpoint does not match the prior intent')
      }
      return true
    }
    const live = this.runs.get(runId)
    if (live !== undefined) return !live.deliveryHeld && live.root === root
    // After closure the delivery index drops its binding; the outbox still proves the terminal.
    // An intent with neither a binding nor a complete or accepted outbox did not register a delivery.
    const unit = await this.openUnit(runId)
    try {
      const outbox = await DurableMonitorOutbox.open(unit, runId, this.options.limits)
      return outbox.hasFinalEvent() || outbox.status().acceptedThrough > 0
    } finally {
      await unit.close()
    }
  }

  private async enqueueRegistrationPrefix(session: Session, run: ActiveRun, count: number): Promise<void> {
    const persistence = this.host.get('sessionPersistence')
    if (persistence === undefined || !await this.host.sessions.flush(session)) {
      throw new Error('native monitor registration prefix could not be made durable')
    }
    await using reader = await persistence.open(session.id, 'read')
    const { events } = await reader.read(SessionSeq(run.firstSeq), count)
    if (events.length !== count) throw new Error('native monitor registration prefix has a gap')
    for (const [index, event] of events.entries()) {
      const record = this.coordinator.projectEvent(session, event)
      if (event.seq !== run.firstSeq + index || record.channel !== 'ledger'
        || record.attributes['monitor.run_id'] !== run.identity.runId || record.attributes['session.id'] !== run.root
        || record.attributes['event.seq'] !== event.seq || record.attributes['event.type'] !== event.type) {
        throw new Error('native monitor registration prefix cannot be verified')
      }
      await run.outbox.enqueue(await this.ledgerReport(run.identity, run.root, run.root,
        event.seq, run.firstSeq, event.type, record))
    }
  }

  /** Refuse only fresh monitored replays when an earlier run needs the sender to free space. */
  assertReplayCapacity(): void {
    if (!this.options.automaticDelivery || !this.options.deliveryIndex) return
    const { maxItems, maxBytes } = this.options.limits
    for (const run of this.runs.values()) {
      const { pending, queuedBytes } = run.outbox.status()
      if ((maxItems !== undefined && pending >= maxItems) || queuedBytes >= maxBytes) {
        throw new Error('native monitor has no delivery capacity for another replay')
      }
    }
  }

  /**
   * Open monitoring before replay writes its sources, without binding a terminal turn.
   * @param session - live root Session retained by the replay writer.
   * @param identity - original monitoring identity.
   */
  async beginReplay(session: Session, identity: NativeRunIdentity): Promise<void> {
    if (!this.runs.has(identity.runId)) await this.openRun(session, identity, true)
    if (this.excludedRuns.has(identity.runId)) return
    this.unboundRun(session, identity, true)
  }

  /**
   * Refuse a current query when its original live replay capture cannot be reused.
   * @param root - root Session named by the current query.
   * @param identity - unchanged monitoring identity supplied by the caller.
   */
  assertReplayRunAvailable(root: string, identity: NativeRunIdentity): void {
    this.replayRun(root, identity)
  }

  /**
   * Reattach to a complete replay queue while Agent setup holds the root write claim.
   * @param session - unpublished root Session under exclusive write ownership.
   * @param identity - caller's original monitoring identity.
   * @param events - contiguous persisted prefix observed under that claim.
   * @param firstSource - first historical event requiring queue coverage.
   * @param isHistorySource - identifies original replay events within the verified prefix.
   * @returns cleanup owned by the recovered Agent scope.
   */
  async resumeReplay(
    session: Session, identity: NativeRunIdentity, events: readonly SessionEvent[], firstSource: number,
    isHistorySource: (event: SessionEvent) => boolean,
  ): Promise<() => void> {
    this.assertOpen()
    if (this.reservedIds.has(identity.runId) || this.owners.has(session) || this.registry.of(session) !== undefined) {
      throw new Error('native monitor replay run already assigned')
    }
    this.reservedIds.add(identity.runId)
    let unit: KvUnit | undefined
    let withdraw: (() => void) | undefined
    try {
      const intent = await readRunIntent(this.host, session.id, identity.runId)
      this.assertIdentity(intent, identity)
      const opened = await this.openUnit(identity.runId)
      unit = opened
      const outbox = await DurableMonitorOutbox.open(opened, identity.runId, this.options.limits)
      const root = String(session.id)
      const through = events.at(-1)?.seq
      const registrationEvent = events.find(event => event.type === 'monitor/run-intent' && event.data.runId === identity.runId)
      if (through === undefined || registrationEvent === undefined || registrationEvent.seq >= firstSource) {
        throw new Error('native monitor cannot establish the original Session prefix')
      }
      const { firstSeq, throughSeq } = outbox.replayRecoveryCursor(root, through, firstSource, Number(registrationEvent.seq) + 1)
      this.assertOpen()
      const registration = { ...identity }
      const detach = this.registry.assign(session, registration)
      withdraw = detach
      const deferred = this.options.deliveryIndex && this.options.automaticDelivery && outbox.hasRootOnlySources(root)
        ? { through: Number(through), history: [] as number[] } : undefined
      for (let seq = throughSeq + 1; seq <= through; seq += 1) {
        this.assertOpen()
        const event = events[seq]
        if (event === undefined || Number(event.seq) !== seq) throw new Error('native monitor replay source has a gap')
        const historical = isHistorySource(event)
        const record = this.coordinator.projectEvent(session, event, historical)
        if (record.channel !== 'ledger' || record.attributes['monitor.run_id'] !== identity.runId
          || record.attributes['session.id'] !== root || record.attributes['event.seq'] !== seq
          || record.attributes['monitor.root_session_id'] !== root || record.attributes['event.type'] !== event.type
          || record.attributes['monitor.trigger_kind'] !== identity.triggerKind
          || record.attributes['monitor.source_phase'] !== (historical ? 'history_replay' : undefined)) {
          throw new Error('native monitor replay source cannot be recovered after redaction')
        }
        if (deferred) {
          if (historical) deferred.history.push(seq)
        } else await outbox.enqueue(await this.ledgerReport(registration, root, root, seq, firstSeq, event.type, record))
      }
      if (!deferred) outbox.replayContinuation(root, through, firstSource)
      this.assertOpen()
      this.coordinator.skipQueuedPrefix(session, through)
      this.owners.add(session)
      const run: ActiveRun = {
        identity: registration, root, replay: true, firstSeq, childStarts: new Map(), outbox, unit: opened,
        withdraw: () => { detach(); this.owners.delete(session) },
        writes: Promise.resolve(), pending: 0, queue: [], draining: false, error: undefined, ended: false,
      }
      if (deferred) {
        run.replayPrefix = deferred
        if (throughSeq < through) {
          run.queue.push({ seq: throughSeq + 1, through, history: new Set(deferred.history) })
          this.scheduleDrain(run)
        }
      }
      this.runs.set(identity.runId, run)
      return () => {
        if (this.runs.get(identity.runId) !== run || run.ended) return
        detachSession(run)
        // Keep the delivery handle until backend shutdown; the run may still have pending events.
      }
    } catch (error: unknown) {
      withdraw?.()
      this.reservedIds.delete(identity.runId)
      await unit?.close()
      throw error
    }
  }

  private assertIdentity(previous: NativeRunIdentity, identity: NativeRunIdentity): void {
    if (previous.triggerKind !== identity.triggerKind || previous.traceUserId !== identity.traceUserId
      || previous.evaluationId !== identity.evaluationId || previous.caseId !== identity.caseId
      || previous.requestId !== identity.requestId || previous.traceUserIdSource !== identity.traceUserIdSource
      || previous.traceScope !== identity.traceScope
      || previous.benchmark !== identity.benchmark || previous.datasetVersion !== identity.datasetVersion
      || previous.datasetSha256 !== identity.datasetSha256 || previous.runUser !== identity.runUser
      || previous.harness !== identity.harness) {
      throw new Error('native monitor identity does not match the replay run')
    }
  }

  private replayRun(root: string, identity: NativeRunIdentity): ActiveRun {
    this.assertOpen()
    const run = this.runs.get(identity.runId)
    if (run?.replay !== true || run.root !== root || run.ended || run.messageBound === true || run.error !== undefined) {
      throw new Error('native monitor replay run is not available for binding')
    }
    this.assertIdentity(run.identity, identity)
    return run
  }

  private unboundRun(session: Session, identity: NativeRunIdentity, replay?: true): ActiveRun {
    const run = replay ? this.replayRun(String(session.id), identity) : this.runs.get(identity.runId)
    if (run === undefined || run.ended || run.messageBound === true || this.registry.of(session) !== run.identity) {
      throw new Error('native monitor run is not available for binding')
    }
    return run
  }

  /**
   * Bind a producer message to its actual terminal turn, rather than inbox acceptance.
   * @param session - root Session before the producer delivers the message.
   * @param identity - producer-owned monitoring identity.
   * @param messageId - the message that will be delivered to this Session.
   */
  async trackTurn(session: Session, identity: NativeRunIdentity, messageId: string): Promise<void> {
    await this.openRun(session, identity, undefined, messageId)
    this.bindTurn(session, identity, messageId)
  }

  /**
   * Attach the current question to an already-open replay run.
   * @param session - the same live root Session that replayed history.
   * @param identity - the unchanged monitoring identity.
   * @param messageId - identity of the current question, not a historical message.
   */
  async bindReplayTurn(session: Session, identity: NativeRunIdentity, messageId: string): Promise<void> {
    const run = this.unboundRun(session, identity, true)
    const prefix = run.replayPrefix
    if (prefix) {
      const through = Number(session.seq) - 1
      if (prefix.through !== through || !await this.host.sessions.flush(session)) {
        throw new Error('native monitor requires a contiguous durable replay before binding')
      }
    } else await run.writes
    this.unboundRun(session, identity, true)
    await run.outbox.claimReplayPrompt()
    const binding = { messageId, firstSeq: run.firstSeq, ...(prefix ? { replay: prefix } : {}) }
    const key = this.deliveryKey(identity.runId)
    const entry = { runId: identity.runId, root: run.root, binding }
    await this.options.deliveryIndex?.putRecord('runs', key, entry)
    if (prefix && !isDeepStrictEqual(await this.options.deliveryIndex?.getRecord('runs', key), entry)) {
      throw new Error('native monitor replay binding failed its durable readback')
    }
    delete run.replayPrefix
    this.bindTurn(session, identity, messageId, true)
    if (run.queue.length) this.scheduleDrain(run)
  }

  private bindTurn(session: Session, identity: NativeRunIdentity, messageId: string, replay?: true): void {
    const run = this.unboundRun(session, identity, replay)
    run.messageBound = true
    let current: number | undefined
    let owned: number | undefined
    run.unwatch = this.host.on('session/event', (source, event) => {
      if (source !== session || run.ended) return
      if (event.type === 'turn/start') current = event.data.turn
      if (event.type === 'turn/pre-step' && event.data.claimedMessageIds.some(id => String(id) === messageId)) owned = event.data.turn
      if (event.type === 'user/message' && String(event.data.id) === messageId) owned = current
      if (event.type !== 'turn/end' || event.data.turn !== owned) return
      const status = turnStatus(event.data.reason.kind)
      const stop = run.unwatch
      delete run.unwatch
      stop?.()
      void Promise.resolve().then(() => this.finish(identity.runId, status)).catch((error: unknown) => {
        this.host.logger.warn(`native monitor could not record the terminal turn: ${String(error)}`)
      })
    })
  }

  /**
   * Reopen the persisted send queue without claiming a live Session or replaying work.
   * @param root - root Session containing the original run intent.
   * @param runId - exact original run identity.
   * @param completedOnly - leave active replays available to their original admission path.
   */
  async recoverDelivery(root: SessionId, runId: string, completedOnly = false): Promise<void> {
    this.assertOpen()
    if (this.reservedIds.has(runId)) throw new Error('native monitor run already assigned')
    this.reservedIds.add(runId)
    let unit: KvUnit | undefined
    try {
      const identity = await readRunIntent(this.host, root, runId)
      unit = await this.openUnit(runId)
      const outbox = await DurableMonitorOutbox.open(unit, runId, this.options.limits)
      const state = outbox.status()
      if (state.pending === 0 && state.acceptedThrough === 0) throw new Error('native monitor intent has no durable send queue')
      if (!outbox.hasFinalEvent()) {
        const terminal = await this.recoverTerminalDelivery(root, identity, outbox)
        if (terminal !== undefined) {
          const end = this.terminalEnvelope(identity, root, terminal)
          await this.enqueueRecovered(outbox, [end])
        } else if (completedOnly) {
          await unit.close()
          this.reservedIds.delete(runId)
          return
        }
      }
      this.assertOpen()
      this.runs.set(runId, { identity, root, firstSeq: 0, childStarts: new Map(), outbox, unit,
        withdraw: () => {}, writes: Promise.resolve(), pending: 0, queue: [], draining: false, error: undefined, ended: true,
      })
      this.requestDrain(runId)
    } catch (error: unknown) {
      this.reservedIds.delete(runId)
      await unit?.close()
      throw error
    }
  }

  private async recoverTerminalDelivery(
    root: SessionId, identity: DeliveryIdentity, outbox: DurableMonitorOutbox,
  ): Promise<TerminalDelivery | undefined> {
    const runId = identity.runId
    const entry = await this.options.deliveryIndex?.getRecord('runs', this.deliveryKey(runId))
    if (typeof entry !== 'object' || entry === null || (!('terminal' in entry) && !('binding' in entry))) return undefined
    if (!('root' in entry) || entry.root !== root || !('runId' in entry) || entry.runId !== runId) {
      throw new Error('native monitor terminal delivery checkpoint is invalid')
    }
    if (!('terminal' in entry)) {
      const binding = 'binding' in entry ? entry.binding : undefined
      if (typeof binding !== 'object' || binding === null || !('messageId' in binding) || typeof binding.messageId !== 'string'
        || !binding.messageId || !('firstSeq' in binding) || typeof binding.firstSeq !== 'number'
        || !Number.isSafeInteger(binding.firstSeq) || binding.firstSeq < 1) {
        throw new Error('native monitor source binding checkpoint is invalid')
      }
      const cursor = outbox.sourceRange(root)
      if (cursor !== undefined && cursor.firstSeq !== binding.firstSeq) return undefined
      const replay = 'replay' in binding ? binding.replay : undefined
      let through = binding.firstSeq - 1
      const history = new Set<number>()
      if (replay !== undefined) {
        if (typeof replay !== 'object' || !replay || !('through' in replay) || typeof replay.through !== 'number'
          || !Number.isSafeInteger(replay.through) || replay.through < through
          || !('history' in replay) || !Array.isArray(replay.history)) throw new Error('invalid monitor replay checkpoint')
        for (const seq of replay.history) {
          if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= through || seq > replay.through) {
            throw new Error('invalid monitor replay source position')
          }
          history.add(seq)
          through = seq
        }
        through = replay.through
      }
      return this.recoverBoundTurn(root, identity, binding.messageId, binding.firstSeq,
        cursor?.throughSeq ?? binding.firstSeq - 1, outbox, through, history)
    }
    const terminal = entry.terminal
    if (typeof terminal !== 'object' || terminal === null
      || !('status' in terminal) || (terminal.status !== 'succeeded' && terminal.status !== 'failed' && terminal.status !== 'cancelled')
      || !('time' in terminal) || typeof terminal.time !== 'number' || !Number.isSafeInteger(terminal.time) || terminal.time < 0) {
      throw new Error('native monitor terminal delivery checkpoint is invalid')
    }
    const evidence = 'evidence' in terminal && Array.isArray(terminal.evidence)
      && terminal.evidence.every(row => typeof row === 'string') ? terminal.evidence : undefined
    return { status: terminal.status, time: terminal.time, ...(evidence ? { evidence } : {}) }
  }

  private async recoverBoundTurn(
    root: SessionId, identity: DeliveryIdentity, messageId: string, firstSeq: number, queuedThrough: number, outbox: DurableMonitorOutbox,
    replayThrough: number, history: ReadonlySet<number>,
  ): Promise<TerminalDelivery | undefined> {
    const persistence = this.host.get('sessionPersistence')
    if (persistence === undefined) return undefined
    await using reader = await persistence.open(root, 'read')
    const intent = (await reader.read(SessionSeq(firstSeq - 1), 1)).events[0]
    if (reader.header.id !== root || firstSeq <= reader.inheritedEventCount
      || intent?.type !== 'monitor/run-intent' || intent.seq !== firstSeq - 1
      || intent.data.runId !== identity.runId || intent.data.rootSessionId !== root) return undefined
    const turn = await this.findBoundTurnEnd(reader, messageId, firstSeq, Math.max(replayThrough, queuedThrough))
    if (turn === undefined) return undefined
    const { end, hasChildActivity } = turn
    if (end.seq > queuedThrough) {
      if (hasChildActivity || !outbox.hasRootOnlySources(root)) return undefined
      try {
        await this.enqueueRecoveredRootSuffix(reader, identity, firstSeq, queuedThrough + 1, end.seq, outbox, history)
      } catch (error: unknown) {
        await outbox.markDegraded()
        throw error
      }
    }
    return { status: turnStatus(end.data.reason.kind), time: end.time }
  }

  private async findBoundTurnEnd(
    reader: SessionHandle, messageId: string, firstSeq: number, queuedThrough: number,
  ): Promise<{ end: SessionEvent<'turn/end'>; hasChildActivity: boolean } | undefined> {
    let current: number | undefined
    let owned: number | undefined
    let hasChildActivity = false
    for (let offset = firstSeq; !this.closed;) {
      const { events } = await reader.read(SessionSeq(offset), 256)
      if (events.length === 0) return undefined
      for (const event of events) {
        if (event.seq !== offset || event.type === 'monitor/run-intent') return undefined
        offset += 1
        if (event.type.startsWith('subagent/')) hasChildActivity = true
        if (event.type === 'turn/start') current = event.data.turn
        if (event.type === 'turn/pre-step' && event.data.turn === current
          && event.data.claimedMessageIds.some(id => String(id) === messageId)) owned = current
        if (event.type === 'user/message' && String(event.data.id) === messageId) owned = current
        if (event.type !== 'turn/end') continue
        if (event.data.turn === owned && event.data.turn === current) {
          if (event.seq < queuedThrough || event.data.reason.kind === 'interrupted' || event.data.reason.kind === 'forked') return undefined
          return { end: event, hasChildActivity }
        }
        if (event.seq > queuedThrough) return undefined
        current = undefined
      }
    }
    return undefined
  }

  private async enqueueRecoveredRootSuffix(
    reader: SessionHandle, identity: DeliveryIdentity, firstSeq: number, nextSeq: number, endSeq: SessionSeq, outbox: DurableMonitorOutbox,
    history: ReadonlySet<number>, live?: ActiveRun, timing?: RangeTiming,
  ): Promise<void> {
    const root = String(reader.header.id)
    const count = Math.min(this.options.pendingHandoffs, this.options.limits.batchItems)
    for (let offset = nextSeq; offset <= endSeq;) {
      this.assertOpen()
      const batch: MonitorSourceEnvelope[] = []
      const reading = timing ? performance.now() : 0
      const { events } = await reader.read(SessionSeq(offset), Math.min(count, endSeq - offset + 1))
      const projecting = timing ? performance.now() : 0
      if (timing) timing.readMs += projecting - reading
      if (events.length === 0) throw new Error('native monitor recovery source has a gap')
      try {
        for (const event of events) {
          this.assertOpen()
          if (event.seq !== offset || event.seq > endSeq || event.type === 'monitor/run-intent') {
            throw new Error('native monitor recovery source changed during enqueue')
          }
          const historical = history.has(offset)
          const record = this.coordinator.projectRecoveredRootEvent(reader, event, identity, historical)
          if (record.channel !== 'ledger' || record.attributes['monitor.run_id'] !== identity.runId
            || record.attributes['session.id'] !== root || record.attributes['monitor.root_session_id'] !== root
            || record.attributes['monitor.trigger_kind'] !== identity.triggerKind || record.attributes['event.seq'] !== event.seq
            || record.attributes['event.type'] !== event.type
            || record.attributes['monitor.source_phase'] !== (historical ? 'history_replay' : undefined)) {
            throw new Error('native monitor recovery source cannot be verified after redaction')
          }
          const report = await this.ledgerReport(identity, root, root, event.seq, firstSeq, event.type, record)
          batch.push(report)
          offset += 1
        }
      } catch (error) {
        // The verified prefix belongs to recovery even if the next projection was rejected.
        if (!live && batch.length && !this.closed) await this.enqueueRecovered(outbox, batch)
        throw error
      }
      if (timing) timing.projectMs += performance.now() - projecting
      if (live) await this.enqueueLive(live, batch, timing)
      else await this.enqueueRecovered(outbox, batch)
    }
  }

  /**
   * Forward a historical source append with its transient capture phase.
   * @param session - owner of the original historical event.
   * @param append - one synchronous native append.
   * @returns its result.
   */
  withReplaySource<T>(session: Session, append: () => T): T {
    return this.registry.withReplaySource(session, append)
  }

  /**
   * Snapshot a bounded adapter request for one successful summary commit.
   * @param session - the Session registered to the monitored run.
   * @param input - fields at the actual adapter dispatch boundary.
   * @returns a synchronous handoff, or undefined when the request cannot be captured.
   */
  captureSummaryRequest(session: Session, input: SummaryDispatch): SummaryRequestHandoff | undefined {
    const budget = this.options.summaryRequestBytes
    const registered = this.registry.of(session)
    const run = registered === undefined ? undefined : this.runs.get(registered.runId)
    if (budget === undefined || run === undefined || run.ended || this.closed) return undefined
    // Count before encoding each value; the final check includes JSON escaping and punctuation.
    const maximum = Math.min(budget, this.options.limits.maxBytes)
    let remaining = maximum
    let encoded: string
    try {
      // Only model-facing fields are eligible, not adapter options such as signals or credentials.
      encoded = JSON.stringify({ provider: input.provider, model: input.model, messages: input.messages,
        ...(input.tools === undefined ? {} : { tools: input.tools }),
        ...(input.system === undefined ? {} : { system: input.system }),
        ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }) }, (key, value: unknown) => {
        remaining -= 1 + Buffer.byteLength(key) + (typeof value === 'string' ? Buffer.byteLength(value) : 0)
        if (remaining < 0) throw new RangeError('summary request capture limit reached')
        return value
      })
    } catch {
      return undefined
    }
    if (Buffer.byteLength(encoded) > maximum) return undefined
    const request = JSON.parse(encoded) as Record<string, unknown>
    const source = String(session.id)
    return (compactionId, append) => {
      if (this.closed || run.ended || this.registry.of(session) !== registered || this.summaryHandoffs.has(source)) return append()
      this.summaryHandoffs.set(source, { runId: run.identity.runId, compactionId, request })
      try { return append() } finally { this.summaryHandoffs.delete(source) }
    }
  }

  private summaryRequestFor(record: SessionTelemetryRecord, runId: string, source: string, seq: number) {
    const pending = this.summaryHandoffs.get(source)
    const body = record.body
    if (pending?.runId !== runId || typeof body !== 'object' || body === null
      || !('compactionId' in body) || body.compactionId !== pending.compactionId
      || !('llmStreamCall' in body) || body.llmStreamCall !== true) return undefined
    const view = { ...pending.request, version: 1, sessionId: source, compactionId: pending.compactionId, settlementSeq: seq }
    try {
      const proposal: SessionTelemetryRecord = {
        ...record,
        attributes: { ...record.attributes, 'monitor.evidence_kind': 'compaction-request' },
        body: structuredClone(view),
      }
      const approved = this.host.waterfall('session-telemetry/record', proposal, () => proposal)
      return approved.channel === 'ledger' && approved.attributes['session.id'] === source
        && approved.attributes['monitor.run_id'] === runId && approved.attributes['event.seq'] === seq
        && isDeepStrictEqual(approved.body, view)
        ? { view, evidence: approved.attributes['monitor.evidence_kind'] === 'compaction-request' } : undefined
    } catch {
      // A failed or transformed observation cannot certify the exact request.
      return undefined
    }
  }

  /**
   * Buffer an exact, immutable evidence panel for the active root without changing its log.
   * @param session - Owner of the current operation.
   * @param kind - Registered observation section.
   * @param build - Produce only facts cleared for telemetry.
   * @param current - Recheck the originating ticket at handoff.
   */
  captureObservationEvidence(
    session: Session, kind: string, build: (allowRecallText?: boolean) => EvidencePanel | undefined,
    current?: () => boolean,
  ): void {
    const limit = this.options.observationEvidenceBytes
    if (!limit || this.closed || !observationKinds.has(kind)) return
    const identity = this.registry.of(session)
    const run = identity && this.runs.get(identity.runId)
    if (!run || run.ended || run.identity !== identity || session.id !== run.root || run.error) return
    try {
      if (current && !current()) return
      const panel = build(this.options.observationRecallText === true && !!current
        && (kind === 'memory_retrieval' || kind === 'memory_coverage'))
      if (!panel || (!panel.input && !panel.output)) return
      const body = { ...panel, kind }
      if (!localEvidence(body, run.root)) return
      const proposal: SessionTelemetryRecord = {
        channel: 'ops', severity: 'info', time: Date.now(), body: structuredClone(body),
        attributes: { 'session.id': run.root, 'monitor.run_id': run.identity.runId, 'telemetry.op': 'observation-evidence' },
      }
      const checked = this.host.waterfall('session-telemetry/record', proposal, () => proposal)
      if (checked.channel !== 'ops' || checked.attributes['session.id'] !== run.root
        || checked.attributes['monitor.run_id'] !== run.identity.runId || !isDeepStrictEqual(checked.body, body)) return
      const json = JSON.stringify(checked.body)
      const evidence = run.evidence ??= { rows: [], bytes: 2 }
      const bytes = Buffer.byteLength(json) + (evidence.rows.length ? 1 : 0)
      if (bytes + evidence.bytes > limit) return
      evidence.rows.push({ json, ...(current ? { current } : {}) })
      evidence.bytes += bytes
    } catch {
      // Missing or rejected evidence cannot prevent normal delivery.
    }
  }

  private terminalEnvelope(identity: DeliveryIdentity, root: string, terminal: TerminalDelivery): MonitorSourceEnvelope {
    const end = this.lifecycle(identity, root, 1, true, 'run/end', { status: terminal.status }, terminal.time)
    return this.withEvidence(end, terminal.evidence)
  }

  private withEvidence(end: MonitorSourceEnvelope, evidence?: readonly string[]): MonitorSourceEnvelope {
    const limit = this.options.observationEvidenceBytes
    if (!evidence?.length || !limit) return end
    const json = '[' + evidence.join(',') + ']'
    if (Buffer.byteLength(json) > limit) return end
    const rows: unknown = JSON.parse(json)
    if (!Array.isArray(rows) || rows.some(row => !row || !observationKinds.has(row.kind))) return end
    const approved = rows.filter(row => localEvidence(row, end.root_session_id as string)
      && (this.options.observationRecallText === true || !(row.input?.query !== undefined || row.output?.missing !== undefined)))
    if (!approved.length) return end
    const result = { ...end, observation_evidence: approved }
    const bytes = Buffer.byteLength(JSON.stringify([{ ...result, delivery_seq: Number.MAX_SAFE_INTEGER }]))
    const limits = this.options.limits
    return bytes <= Math.min(limits.maxBytes, limits.batchBytes ?? Infinity) ? result : end
  }

  emit(record: SessionTelemetryRecord): void {
    const runId = record.attributes['monitor.run_id']
    const run = typeof runId === 'string' ? this.runs.get(runId) : undefined
    if (this.closed || record.channel !== 'ledger' || run === undefined || run.ended || run.error !== undefined) return
    const source = record.attributes['session.id']
    const seq = record.attributes['event.seq']
    const type = record.attributes['event.type']
    const parent = record.attributes['session.parent_id']
    if (typeof source !== 'string' || typeof seq !== 'number' || typeof type !== 'string'
      || record.attributes['monitor.trigger_kind'] !== run.identity.triggerKind
      || record.attributes['monitor.root_session_id'] !== run.root
      || (source !== run.root && typeof parent !== 'string')) return
    const firstSeq = source === run.root ? run.firstSeq : run.childStarts.get(source) ?? seq
    if (seq < firstSeq) return
    if (source !== run.root) run.childStarts.set(source, firstSeq)
    if (run.evidence && source === run.root && (type === 'step/end' || type === 'turn/end')
      && record.attributes['monitor.source_phase'] !== 'history_replay') {
      // Pin before asynchronous range reads so a later step cannot enter this batch.
      for (const row of run.evidence.rows) row.boundary ??= seq
    }
    const prefix = run.replayPrefix
    if (prefix && !run.messageBound) {
      if (source !== run.root || seq !== prefix.through + 1) {
        run.error = new Error('native monitor replay prefix is not contiguous')
        return
      }
      prefix.through = seq
      if (record.attributes['monitor.source_phase'] === 'history_replay') prefix.history.push(seq)
    }
    if ((run.replay || run.messageBound) && this.options.deliveryIndex && this.options.automaticDelivery
      && source === run.root && type !== 'compaction/summary') {
      const last = run.queue.at(-1)
      let range: RootRange
      if (last && 'through' in last && last.through + 1 === seq) {
        range = last
        range.through = seq
      } else {
        range = { seq, through: seq, history: new Set() }
        if (process.env.DSH_HISTORY_DIAGNOSTICS === '1') range.capturedAt = performance.now()
        const wait = this.options.automaticDelivery.replayReadDelayMs
        if (prefix && wait) range.readDue = performance.now() + wait
        run.queue.push(range)
      }
      if (record.attributes['monitor.source_phase'] === 'history_replay') range.history.add(seq)
      this.scheduleDrain(run)
      return
    }
    const summary = type === 'compaction/summary' ? this.summaryRequestFor(record, run.identity.runId, source, seq) : undefined
    const queued: QueuedRecord = { source, seq, firstSeq, type, record, ...(summary ? { summary } : {}) }
    // Below the budget the write starts here, exactly as before: capture stays
    // synchronous, so a caller observes the same ordering it always did.
    if (run.pending < this.options.pendingHandoffs && run.queue.length === 0) {
      this.startWrite(run, queued)
      return
    }
    // At the budget this record waits for a slot instead of ending the run. The
    // budget bounds writes in flight; it never bounds how much history a run may
    // hand over, so an exhausted budget must not become a permanent failure.
    run.queue.push(queued)
    this.scheduleDrain(run)
  }

  /**
   * Append one record to the run's write chain and release its slot afterwards.
   * @param run - registered run receiving this record.
   * @param next - accepted record with everything its write needs.
   */
  private startWrite(run: ActiveRun, next: QueuedRecord | RootRange): void {
    run.pending += 1
    run.writes = run.writes.then(async () => {
      if (run.error !== undefined) return
      if ('through' in next) return this.writeRootRange(run, next)
      const event = await this.ledgerReport(
        run.identity, run.root, next.source, next.seq, next.firstSeq, next.type, next.record, next.summary?.evidence,
      )
      await this.enqueueLive(run, next.summary === undefined ? event : { ...event, summary_request_view: next.summary.view })
    }).catch((error: unknown) => {
      run.error ??= error instanceof Error ? error : new Error(String(error))
    }).finally(() => {
      run.pending -= 1
      if (run.queue.length > 0) this.scheduleDrain(run)
    })
  }

  /**
   * Hand queued records to the write chain while slots remain.
   * @param run - registered run receiving this run's records.
   */
  private drainQueue(run: ActiveRun): void {
    run.draining = false
    if (this.closed || run.error !== undefined) {
      run.queue.length = 0
      return
    }
    while (run.queue.length > 0 && run.pending < this.options.pendingHandoffs) {
      const first = run.queue[0]
      if (first && 'through' in first) {
        if (run.pending) break
        // Only an unbound replay can wait. A second queue entry is an ordering barrier.
        if (!run.ended && run.replayPrefix && run.queue.length === 1 && first.readDue !== undefined
          && first.through - first.seq + 1 < Math.min(this.options.pendingHandoffs, this.options.limits.batchItems)) {
          const remaining = first.readDue - performance.now()
          if (remaining > 0) {
            run.replayReadTimer ??= setTimeout(() => {
              delete run.replayReadTimer
              this.scheduleDrain(run)
            }, Math.ceil(remaining))
            break
          }
        }
        clearTimeout(run.replayReadTimer)
        delete run.replayReadTimer
      }
      const next = run.queue.shift()
      if (next) this.startWrite(run, next)
    }
  }

  private async writeRootRange(run: ActiveRun, range: RootRange): Promise<void> {
    const id = SessionId(run.root)
    const capture = range.capturedAt
    const started = capture === undefined ? 0 : performance.now()
    const timing = capture === undefined ? undefined : { flushMs: 0, readMs: 0, projectMs: 0, persistMs: 0, capacityMs: 0 }
    let committed = false
    try {
      const live = this.host.sessions.get(id)
      const flush = run.finalFlush ?? (live && this.registry.of(live) === run.identity ? this.host.sessions.flush(live) : undefined)
      if (flush && !await flush) throw new Error('native monitor root flush is unavailable')
      const opening = timing ? performance.now() : 0
      if (timing) timing.flushMs = opening - started
      const persistence = this.host.get('sessionPersistence')
      if (!persistence) throw new Error('native monitor replay lost its source log')
      await using reader = await persistence.open(id, 'read')
      if (reader.header.id !== run.root) throw new Error('native monitor replay root changed')
      if (timing) timing.readMs = performance.now() - opening
      await this.enqueueRecoveredRootSuffix(reader, run.identity, run.firstSeq, range.seq,
        SessionSeq(range.through), run.outbox, range.history, run, timing)
      committed = true
    } finally {
      if (timing && capture !== undefined) process.stderr.write(`DSH_HISTORY_DIAG_MONITOR ${JSON.stringify({
        run: this.deliveryKey(run.identity.runId), first: range.seq, through: range.through, count: range.through - range.seq + 1,
        committed, queueMs: started - capture, ...timing, elapsedMs: performance.now() - capture,
      })}\n`)
    }
  }

  /**
   * Run one drain pass after the current synchronous capture settles.
   * @param run - registered run whose queue should advance.
   */
  private scheduleDrain(run: ActiveRun): void {
    if (run.draining || this.closed) return
    run.draining = true
    queueMicrotask(() => { this.drainQueue(run) })
  }

  /**
   * Persist the independent business outcome after all registered ledger events.
   * @param runId - run assigned before delivery.
   * @param status - the producer's terminal business status.
   */
  async finish(runId: string, status: TerminalStatus): Promise<void> {
    if (this.excludedRuns.has(runId)) return
    const run = this.runs.get(runId)
    if (run === undefined || run.ended) throw new Error('native monitor run is not open')
    // Stop capture before waiting for capacity. Already accepted records belong to the run, not the Session.
    run.ended = true
    const started = process.env.DSH_HISTORY_DIAGNOSTICS === '1' ? performance.now() : undefined
    if (started !== undefined) run.finishStarted = started
    const backlog = started === undefined ? undefined : run.outbox.status().pending
    if ((run.messageBound || run.replayPrefix) && this.options.deliveryIndex && this.options.automaticDelivery) {
      const live = this.host.sessions.get(SessionId(run.root))
      if (live && this.registry.of(live) === run.identity) run.finalFlush = this.host.sessions.flush(live)
    }
    detachSession(run)
    if (run.finalFlush && !await run.finalFlush) throw new Error('native monitor could not persist the terminal turn')
    const flushed = started === undefined ? 0 : performance.now()
    while ((run.queue.length > 0 || run.pending > 0) && run.error === undefined) {
      this.drainQueue(run)
      const settled = run.writes
      await settled
      if (run.queue.length === 0 && run.pending === 0) break
    }
    await run.writes
    if (run.error !== undefined) throw run.error
    const drained = started === undefined ? 0 : performance.now()
    const evidence = run.evidence?.rows.flatMap(({ json, current }) => {
      try { return !current || current() ? [json] : [] } catch { return [] }
    })
    delete run.evidence
    const terminal = { status, time: Date.now(), ...(evidence?.length ? { evidence } : {}) }
    await this.options.deliveryIndex?.putRecord('runs', this.deliveryKey(runId), { runId, root: run.root, terminal })
    await this.enqueueLive(run, this.terminalEnvelope(run.identity, run.root, terminal))
    if (started !== undefined) process.stderr.write(`DSH_HISTORY_DIAG_MONITOR_END ${JSON.stringify({
      run: this.deliveryKey(runId), phase: 'queued', backlog, flushMs: flushed - started, drainMs: drained - flushed,
      elapsedMs: performance.now() - started,
    })}\n`)
  }

  /** Only a registered automatic sender can drain earlier shards without re-entering the writer. */
  private async enqueueLive(run: ActiveRun, event: MonitorSourceEnvelope | MonitorSourceEnvelope[], timing?: RangeTiming): Promise<void> {
    const runId = run.identity.runId
    const started = timing ? performance.now() : 0
    let waited = 0
    const relieve = this.options.automaticDelivery === undefined || run.deliveryHeld ? undefined : async () => {
      this.assertOpen()
      if (this.runs.get(runId) !== run) throw new Error('native monitor lost delivery ownership')
      const waiting = timing ? performance.now() : 0
      this.requestDrain(runId)
      try { await (run.cooldown ?? run.pump) } finally {
        if (timing) waited += performance.now() - waiting
      }
      this.assertOpen()
    }
    try {
      if (Array.isArray(event)) await run.outbox.enqueueBatch(event, relieve)
      else await run.outbox.enqueue(event, relieve)
    } finally {
      if (timing) {
        timing.capacityMs += waited
        timing.persistMs += performance.now() - started - waited
      }
    }
    this.requestDrain(runId)
  }

  /**
   * Attempt one durable batch after asynchronous capture has settled.
   * @param runId - exact registered run.
   * @param signal - cancellation owned by the sender.
   * @returns whether the sink durably accepted the batch.
   */
  async deliverNext(runId: string, signal: AbortSignal): Promise<boolean> {
    if (this.excludedRuns.has(runId)) return false
    const run = this.runs.get(runId)
    if (run === undefined || this.closed || run.deliveryHeld) throw new Error('native monitor run is unavailable')
    await run.writes
    return run.outbox.deliverNext(this.options.send, signal)
  }

  /**
   * Read the persisted delivery state without running or resending anything.
   * @param runId - the producer's registered run.
   * @returns the known delivery state, or undefined when this backend does not own the run.
   */
  status(runId: string): ReturnType<DurableMonitorOutbox['status']> | undefined {
    return this.runs.get(runId)?.outbox.status() ?? this.recoveredStatuses.get(runId)?.status
  }

  /**
   * Read a run only when its root matches the caller's Session.
   * @param sessionId - required root Session identity.
   * @param runId - exact registered run identity.
   * @returns known delivery state, or undefined for an unrelated run.
   */
  statusForSession(sessionId: string, runId: string): ReturnType<DurableMonitorOutbox['status']> | undefined {
    const run = this.runs.get(runId)
    if (run !== undefined) return run.root === sessionId ? run.outbox.status() : undefined
    const recovered = this.recoveredStatuses.get(runId)
    return recovered?.root === sessionId ? recovered.status : undefined
  }

  /**
   * Read the local queue without initiating delivery or a remote receipt lookup.
   * @param sessionId - authorized root Session.
   * @param runId - registered run selected by the Hub page.
   * @returns The current or recovered queue position, including its durable terminal flag.
   */
  deliveryForSession(sessionId: string, runId: string) {
    const status = this.statusForSession(sessionId, runId)
    if (!status) return undefined
    const finalEnqueued = this.runs.get(runId)?.outbox.hasFinalEvent() ?? this.recoveredStatuses.get(runId)?.finalEnqueued
    if (finalEnqueued === undefined) return undefined
    const { phase, traceId, acceptedThrough, storedThrough } = status
    return { phase, traceId, acceptedThrough, storedThrough, finalEnqueued }
  }

  /**
   * Query storage or closure for the latest accepted prefix.
   * @param runId - exact run to query.
   * @param lookup - approved receiver for one immutable query.
   * @param signal - cancellation passed to the query.
   * @returns whether the receiver supplied a usable confirmation.
   */
  async confirmReceipt(
    runId: string, lookup: (query: NativeReceiptQuery, signal: AbortSignal) => Promise<unknown>, signal: AbortSignal,
  ): Promise<boolean> {
    const run = this.runs.get(runId)
    if (run === undefined || this.closed) throw new Error('native monitor run is unavailable')
    const { acceptedThrough, phase } = run.outbox.status()
    if (acceptedThrough === 0 || phase === 'closed') return false
    const { evaluationId, caseId } = run.identity
    const query: NativeReceiptQuery = evaluationId !== undefined && caseId !== undefined
      ? { evaluation_id: evaluationId, case_id: caseId, through: acceptedThrough }
      : { run_id: runId, through: acceptedThrough }
    signal.throwIfAborted()
    const response = await lookup(query, signal)
    const confirmed = await run.outbox.confirmReceipt({ runId, through: acceptedThrough }, response)
    if (confirmed && run.outbox.status().phase === 'closed') {
      if (run.finishStarted !== undefined) {
        process.stderr.write(`DSH_HISTORY_DIAG_MONITOR_END ${JSON.stringify({
          run: this.deliveryKey(runId), phase: 'closed', through: acceptedThrough, elapsedMs: performance.now() - run.finishStarted,
        })}\n`)
        delete run.finishStarted
      }
      await this.options.deliveryIndex?.deleteRecord('runs', this.deliveryKey(runId))
    }
    return confirmed
  }

  async shutdown(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.stopping.abort()
    await this.recoveryTask
    for (const run of this.runs.values()) {
      detachSession(run)
      await run.writes
      await run.pump
      await run.cooldown
      await run.unit.close()
    }
    this.runs.clear()
  }

  /** Start one bounded recovery pass over completed runs whose delivery is still outstanding. */
  restorePendingDelivery(): void {
    const index = this.options.deliveryIndex
    if (index === undefined || this.recoveryTask !== undefined || this.closed) return
    this.recoveryTask = this.restoreIndexedDelivery(index).catch((error: unknown) => {
      if (!this.closed) this.host.logger.warn('could not read the native monitor recovery index',
        error instanceof Error ? error.name : 'Error')
    })
  }

  private isClosed(): boolean {
    return this.closed
  }

  private async restoreIndexedDelivery(index: KvUnit): Promise<void> {
    let keys = await index.listRecordKeys('runs')
    const options = this.options.automaticDelivery
    while (!this.isClosed() && keys.length > 0) {
      keys = await this.restoreDeliveryPass(index, keys)
      if (!options || !keys.length || this.isClosed()) return
      await delay(Math.max(options.attemptTimeoutMs, options.retryDelayMs), undefined, { signal: this.stopping.signal })
    }
  }

  private async restoreDeliveryPass(index: KvUnit, keys: readonly string[]): Promise<string[]> {
    const deferred: string[] = []
    for (const key of keys) {
      if (this.isClosed()) break
      try {
        const entry = await index.getRecord('runs', key)
        if (typeof entry !== 'object' || entry === null || !('root' in entry) || typeof entry.root !== 'string'
          || !('runId' in entry) || typeof entry.runId !== 'string' || this.deliveryKey(entry.runId) !== key) {
          throw new Error('native monitor recovery entry does not match its key')
        }
        if (this.reservedIds.has(entry.runId)) continue
        const root = SessionId(entry.root)
        const maxBytes = this.options.maxStartupRecoverySessionBytes
        if (maxBytes !== undefined) {
          const size = (await this.host.get('sessionPersistence')?.stat(root))?.sizeBytes
          if (this.isClosed()) break
          if (size === undefined || size > maxBytes) {
            this.host.logger.warn('native monitor deferred startup delivery recovery for a Session with unavailable or oversized log',
              entry.runId, size, maxBytes)
            continue
          }
        }
        await this.recoverDelivery(root, entry.runId, true)
        const run = this.runs.get(entry.runId)
        await run?.pump
        if (run !== undefined && run.pump === undefined && run.cooldown === undefined && this.runs.get(entry.runId) === run) {
          const status = run.outbox.status()
          if (status.phase === 'closed') await index.deleteRecord('runs', key)
          this.recoveredStatuses.set(entry.runId, { root: entry.root, status, finalEnqueued: run.outbox.hasFinalEvent() })
          if (this.recoveredStatuses.size > this.options.pendingHandoffs) {
            const oldest = this.recoveredStatuses.keys().next().value
            if (oldest !== undefined) this.recoveredStatuses.delete(oldest)
          }
          await run.unit.close()
          this.runs.delete(entry.runId)
          this.reservedIds.delete(entry.runId)
        }
      } catch (error: unknown) {
        if (this.isClosed()) break
        if (error instanceof RecoveryCapacityError) deferred.push(key)
        this.host.logger.warn('could not resume a native monitor delivery', error instanceof Error ? error.name : 'Error')
      }
    }
    return deferred
  }

  private requestDrain(runId: string): void {
    const run = this.runs.get(runId)
    const options = this.options.automaticDelivery
    if (this.closed || options === undefined || run === undefined || run.pump !== undefined
      || run.cooldown !== undefined || run.deliveryHeld) return
    run.pump = this.drainAutomatically(run, options).catch((error: unknown) => {
      if (!this.stopping.signal.aborted) {
        this.retryLater(run, options)
        this.host.logger.warn('native monitor automatic delivery deferred', error instanceof Error ? error.name : 'Error')
      }
    }).finally(() => {
      delete run.pump
      if (run.outbox.status().pending > 0) this.requestDrain(runId)
    })
  }

  /** A failed lane must not hold up the startup scan of other durable deliveries. */
  private retryLater(run: ActiveRun, options: NonNullable<AutoEvalMonitorOptions['automaticDelivery']>): void {
    if (this.closed || run.cooldown !== undefined) return
    const wait = Math.max(options.attemptTimeoutMs, options.retryDelayMs)
    run.cooldown = delay(wait, undefined, { signal: this.stopping.signal }).then(() => {
      delete run.cooldown
      if (this.runs.get(run.identity.runId) === run) this.requestDrain(run.identity.runId)
    }, () => { delete run.cooldown })
  }

  private shouldBackOff(outbox: DurableMonitorOutbox): boolean {
    const status = outbox.status().deliveryFailure?.httpStatus
    return status !== undefined && (status === 503 || (status >= 400 && status < 500))
  }

  /** Recovery owns the queue exclusively until it can publish the run. Only an approved prefix may drain. */
  private async enqueueRecovered(outbox: DurableMonitorOutbox, batch: readonly MonitorSourceEnvelope[]): Promise<void> {
    const options = this.options.automaticDelivery
    await outbox.enqueueBatch(batch, options === undefined ? undefined : async () => {
      for (let attempt = 0; attempt < options.maxAttempts; attempt++) {
        this.assertOpen()
        if (attempt > 0) await delay(options.retryDelayMs, undefined, { signal: this.stopping.signal })
        if (await this.sendAutomaticBatch(outbox, options, true)) return
        if (this.shouldBackOff(outbox)) break
      }
      throw new RecoveryCapacityError('native monitor recovery is waiting for durable acceptance')
    })
  }

  private sendAutomaticBatch(
    outbox: DurableMonitorOutbox, options: NonNullable<AutoEvalMonitorOptions['automaticDelivery']>, finishing: boolean,
  ): Promise<boolean> {
    const { prepare, attemptTimeoutMs } = options
    const localMs = options.localTimeoutMs ?? Math.min(0x7fffffff, attemptTimeoutMs * (this.options.limits.batchItems + 1))
    const deadline = (ms: number) => AbortSignal.any([this.stopping.signal, AbortSignal.timeout(ms)])
    return outbox.deliverNext(async (batch, local) => {
      local.throwIfAborted()
      let send = (signal: AbortSignal) => this.options.send(batch, signal)
      if (prepare) {
        const encoding = deadline(attemptTimeoutMs)
        send = await this.untilAborted(() => prepare(batch, encoding, finishing), encoding)
      }
      const transport = deadline(attemptTimeoutMs)
      return this.untilAborted(() => send(transport), transport)
    }, deadline(localMs))
  }

  private async drainAutomatically(run: ActiveRun, options: NonNullable<AutoEvalMonitorOptions['automaticDelivery']>): Promise<void> {
    const stop = this.stopping.signal
    let failures = 0
    while (!stop.aborted && run.outbox.status().pending > 0) {
      if (await this.sendAutomaticBatch(run.outbox, options, run.ended)) {
        failures = 0
        continue
      }
      if (++failures >= options.maxAttempts || this.shouldBackOff(run.outbox)) {
        this.retryLater(run, options)
        return
      }
      await delay(options.retryDelayMs, undefined, { signal: stop })
    }
    const through = run.outbox.finalAcceptedPosition()
    const lookup = options.lookup
    if (through === undefined || lookup === undefined || run.outbox.status().phase === 'closed') return
    for (let attempt = 0; attempt < options.maxAttempts && !stop.aborted; attempt += 1) {
      const signal = AbortSignal.any([stop, AbortSignal.timeout(options.attemptTimeoutMs)])
      try {
        await this.confirmReceipt(run.identity.runId, (query, active) => this.untilAborted(() => lookup(query, active), active), signal)
        if (run.outbox.status().phase === 'closed') return
      } catch (error: unknown) {
        // A failed query is not new evidence about delivery.
        void error
      }
      if (attempt + 1 < options.maxAttempts) await delay(options.retryDelayMs, undefined, { signal: stop })
    }
    if (!stop.aborted) {
      await run.outbox.markClosureDegraded(through)
      if (run.outbox.status().phase !== 'closed') this.retryLater(run, options)
    }
  }

  private async untilAborted<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted()
    let cancel: () => void = () => {}
    try {
      return await Promise.race([
        new Promise<never>((_resolve, reject) => {
          cancel = () => { reject(signal.reason instanceof Error ? signal.reason : new Error('native monitor send cancelled')) }
          signal.addEventListener('abort', cancel, { once: true })
        }),
        work(),
      ])
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  private deliveryKey(runId: string): string {
    return createHash('sha256').update(runId).digest('hex')
  }

  private openUnit(runId: string): Promise<KvUnit> {
    const name = `monitor_${this.deliveryKey(runId)}`
    return this.options.kv.open({ name, version: 1, tables: ['events'], hasGlobal: true, layout: 'per-record' })
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('native monitor is closed')
  }

  private async ledgerReport(
    identity: DeliveryIdentity, root: string, source: string, seq: number, firstSeq: number, type: string, record: SessionTelemetryRecord,
    summaryEvidence = false,
  ): Promise<MonitorSourceEnvelope> {
    const parent = record.attributes['session.parent_id']
    const attributes: Record<string, string | number> = {}
    if (this.options.telemetryAttributes === true) {
      for (const key of ['session.id', 'session.parent_id', 'monitor.run_id', 'monitor.trigger_kind', 'monitor.root_session_id']) {
        const value = record.attributes[key]
        if (typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,255}$/u.test(value)) attributes[key] = value
      }
      for (const key of ['session.format_version', 'session.seed_length', 'event.seq']) {
        const value = record.attributes[key]
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) attributes[key] = value
      }
      if (record.attributes['event.type'] === type && type.length <= 256 && /^[\w.-]+(?:\/[\w.-]+)*$/u.test(type)) {
        attributes['event.type'] = type
      }
      if (record.attributes['monitor.source_phase'] === 'history_replay') attributes['monitor.source_phase'] = 'history_replay'
      if (summaryEvidence) attributes['monitor.evidence_kind'] = 'compaction-request'
    }
    const envelope = { ...this.envelope(identity, root), source_session_id: source, first_seq: firstSeq,
      ...(this.options.telemetryAttributes === true ? { telemetry_attributes: attributes } : {}),
      ...(typeof parent === 'string' ? { parent_session_id: parent } : {}),
      ...(record.attributes['monitor.source_phase'] === 'history_replay' ? { source_phase: 'history_replay' } : {}),
      seq, final: false, event: { ...record.ledgerEnvelope, type, seq, time: record.time,
        data: reviewedLedgerBody(this.host, this.options, source, seq, type, record.body, (body) => {
          try {
            const proposed = { ...record, attributes: { ...record.attributes }, body: structuredClone(body) }
            const reviewed = this.host.waterfall('session-telemetry/record', proposed, () => proposed)
            return reviewed.channel === 'ledger' && isDeepStrictEqual(reviewed.attributes, record.attributes)
              && isDeepStrictEqual(reviewed.body, body)
          } catch { return false }
        }) },
    }
    if (source === root && (type === 'step/end' || type === 'turn/end')) {
      const run = this.runs.get(identity.runId)
      if (run?.evidence && run.identity === identity) {
        const rows = run.evidence.rows.filter(row => row.boundary === seq)
        const approved = rows.flatMap(({ json, current }) => {
          try { return !current || current() ? [json] : [] } catch { return [] }
        })
        const result = this.withEvidence(envelope, approved)
        if (result !== envelope || !approved.length) run.evidence.rows = run.evidence.rows.filter(row => row.boundary !== seq)
        return result
      }
    }
    if (type !== 'llm/dispatch-settled') return envelope
    const body = record.body
    const unverified = { ...envelope, request_view_status: 'unverified' }
    if (typeof body !== 'object' || body === null || !('sessionId' in body) || body.sessionId !== source
      || !('dispatchSeq' in body) || typeof body.dispatchSeq !== 'number' || !Number.isSafeInteger(body.dispatchSeq)
      || body.dispatchSeq < 0 || !('settlementSeq' in body) || typeof body.settlementSeq !== 'number') return unverified
    try {
      const view = await buildRequestView(this.ctx, { sessionId: SessionId(source), dispatchSeq: SessionSeq(body.dispatchSeq) })
      if (view.settlementSeq !== body.settlementSeq) return unverified
      return { ...envelope, request_view: view }
    } catch (error: unknown) {
      this.ctx.logger.warn(`native monitor could not verify the request view at seq ${String(seq)}`,
        error instanceof Error ? error.name : 'Error')
      return unverified
    }
  }

  private runtimeDeploymentFacts(session: Session) {
    const boot = this.host.get('runtimeFacts') as {
      readonly instanceId: string
      artifactIdentity(): { sourceCommit: string; artifactDigest: string; worktreeState: 'clean' | 'dirty' | 'unknown' }
    } | undefined
    const memory = this.host.get('continuumMemory') as {
      state(): { enabled: boolean; mode: string }
      runtimeConfiguration?(): object
    } | undefined
    const agents = this.host.get('agents') as {
      get(id: SessionId): { session: Session; options: { provider: string; model: string; maxTokens?: number } } | undefined
    } | undefined
    const owner = agents?.get(session.id)
    const route = owner?.session === session ? owner.options : undefined
    const state = memory?.state()
    const memoryConfiguration = memory?.runtimeConfiguration?.()
    return {
      ...(boot === undefined ? {} : { instanceId: boot.instanceId }),
      ...(boot?.artifactIdentity() ?? { sourceCommit: 'unverified', artifactDigest: 'unverified', worktreeState: 'unknown' }),
      ...(memoryConfiguration === undefined ? {} : { runtimeConfiguration: { version: 1, memory: memoryConfiguration } }),
      ...(route === undefined ? {} : { initializedRoute: {
        provider: route.provider, model: route.model,
        ...(route.maxTokens === undefined ? {} : { outputBudget: route.maxTokens }),
      } }),
      historyMode: state?.enabled === true && state.mode === 'active' ? 'continuum-active' : 'native',
    }
  }

  private envelope(identity: DeliveryIdentity, root: string) {
    return {
      protocol_version: '2.0', run_id: identity.runId, root_session_id: root,
      trace_user_id: identity.traceUserId, trigger_kind: identity.triggerKind,
      ...(identity.requestId === undefined ? {} : { request_id: identity.requestId }),
      ...(identity.traceUserIdSource === undefined ? {} : { trace_user_id_source: identity.traceUserIdSource }),
      ...(identity.traceScope === undefined ? {} : { trace_scope: identity.traceScope }),
      ...(identity.previousRunId === undefined ? {} : { previous_run_id: identity.previousRunId }),
      ...(identity.benchmark === undefined ? {} : { benchmark: identity.benchmark }),
      ...(identity.datasetVersion === undefined ? {} : { dataset_version: identity.datasetVersion }),
      ...(identity.datasetSha256 === undefined ? {} : { dataset_sha256: identity.datasetSha256 }),
      ...(identity.runUser === undefined ? {} : { run_user: identity.runUser }),
      ...(identity.harness === undefined ? {} : { harness: identity.harness }),
      trace_kind: identity.evaluationId === undefined ? 'run' : 'evaluation_case',
      ...(identity.evaluationId === undefined ? {} : { evaluation_id: identity.evaluationId, case_id: identity.caseId }),
    }
  }

  private lifecycle(
    identity: DeliveryIdentity, root: string, seq: number, final: boolean, type: string, data: object, time = Date.now(),
  ): MonitorSourceEnvelope {
    return { ...this.envelope(identity, root), source_session_id: `${root}:service`, first_seq: 0, seq, final,
      event: { type, seq, time, data },
    }
  }
}
