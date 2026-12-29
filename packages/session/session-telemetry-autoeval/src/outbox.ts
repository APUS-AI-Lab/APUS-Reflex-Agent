/** One run's durable event queue; the caller owns its single KV unit and the send schedule. */
import { isDeepStrictEqual } from 'node:util'
import type { KvUnit } from '@deepseek-ai/dsh-storage'

/** Existing AutoEval source identity and JSON event fields. */
export interface MonitorSourceEnvelope extends Readonly<Record<string, unknown>> {
  /** Registered run that owns the queued source event. */
  readonly run_id: string
  /** `'session'` when a manual Web turn appends to its root Session trace; omitted for ordinary runs. */
  readonly trace_scope?: 'session'
  /** Preceding registered Web delivery on the same Session; `null` for the first ordered run, omitted outside Web session traces. */
  readonly previous_run_id?: string | null
  /** Session whose event produced this record, or `<root>:service` for run lifecycle records. */
  readonly source_session_id: string
  /** Source event sequence within `source_session_id`; 0 for `run/start` and 1 for `run/end` lifecycle records. */
  readonly seq: number
  /** First source sequence this run covers for `source_session_id`; 0 for `<root>:service` lifecycle records. */
  readonly first_seq: number
  /** Whether this is the run's terminal record and no later source event may follow it. */
  readonly final: boolean
}

/** A source event followed by its stable run-wide delivery sequence. */
export interface MonitorEnvelope extends MonitorSourceEnvelope {
  /** Stable 1-based position of this event in the run's durable delivery queue. */
  readonly delivery_seq: number
}

/** Queue limits apply to stored events; batch limits include the encoded JSON array. */
export interface MonitorOutboxLimits {
  /** Maximum UTF-8 bytes of queued events retained in the outbox, counted as the sum of each event's encoded JSON. */
  readonly maxBytes: number
  /** Maximum number of events in one send batch. */
  readonly batchItems: number
  /** Maximum UTF-8 bytes per JSON batch, including brackets and separators. */
  readonly batchBytes?: number
  /** Use the storage backend's ordered group write when available. */
  readonly orderedBatchWrites?: boolean
  /** Normal queue capacity. Without a reserve, a full queue waits for space when a sender is available. */
  readonly maxItems?: number
  /** Extra local slots for an unconfirmed batch or recovery. The byte limit still applies. */
  readonly reserveItems?: number
}

/** Latest acknowledgement of the exact ordered batch. HTTP success alone is insufficient. */
function accepted(response: unknown, count: number): boolean {
  return typeof response === 'object' && response !== null
    && 'status' in response && response.status === 'accepted'
    && 'durable' in response && response.durable === true
    && 'count' in response && response.count === count
}

interface DeliveryFailure {
  readonly kind: 'http' | 'timeout' | 'transport' | 'receipt'
  readonly httpStatus?: number
  readonly batchItems: number
  readonly batchBytes: number
  readonly attempts: number
}

type Phase = 'queued' | 'delivering' | 'accepted' | 'stored' | 'closed' | 'degraded'
interface State {
  readonly version: 1 | 2
  readonly runId: string
  readonly acceptedThrough: number
  readonly storedThrough?: number
  readonly traceId?: string
  readonly inFlightCount: number
  readonly sources: readonly { readonly id: string; readonly seq: number; readonly firstSeq?: number; readonly deliverySeq?: number }[]
  readonly replayPromptClaimed?: true
  /** Legacy inline queue, retained only while a version-1 snapshot is read. */
  readonly pending: readonly MonitorEnvelope[]
  /** Version-2 queue layout: one `events` record per delivery sequence. */
  readonly eventCount?: number
  readonly queuedBytes?: number
  readonly finalEnqueued: boolean
  readonly phase: Phase
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Encoded UTF-8 size of one queued event, the unit the queue byte limit counts. */
function bytes(event: MonitorEnvelope): number {
  return Buffer.byteLength(JSON.stringify(event))
}

/** A stored summary can omit its optional view, but two supplied views must agree. */
function sameSource(prior: MonitorSourceEnvelope, incoming: MonitorSourceEnvelope): boolean {
  const { summary_request_view: priorView, ...priorBase } = prior
  const { summary_request_view: incomingView, ...incomingBase } = incoming
  return isDeepStrictEqual(priorBase, incomingBase)
    && (priorView === undefined || incomingView === undefined || isDeepStrictEqual(priorView, incomingView))
}

/** The version-2 global snapshot: cursors and counters, never queued event bodies. */
function globalSnapshot(state: State): Record<string, unknown> {
  return {
    version: 2, runId: state.runId, acceptedThrough: state.acceptedThrough,
    ...(state.storedThrough === undefined ? {} : { storedThrough: state.storedThrough }),
    ...(state.traceId === undefined ? {} : { traceId: state.traceId }),
    inFlightCount: state.inFlightCount, sources: state.sources, pending: [],
    eventCount: state.eventCount ?? 0, queuedBytes: state.queuedBytes ?? 0,
    finalEnqueued: state.finalEnqueued, phase: state.phase,
    ...(state.replayPromptClaimed === true ? { replayPromptClaimed: true } : {}),
  }
}

/** Delivery sequence encoded by the only shard key shape this outbox writes. */
const SHARD_KEY_RE = /^[1-9][0-9]*$/

/**
 * Materialize a version-1 inline queue into shards, read every shard back,
 * and only then commit the version-2 cursor. A failure leaves the legacy
 * snapshot untouched, so the next open migrates again instead of trusting a
 * partially written tree or falling back to `loadAll()`.
 * @param unit - the run's exclusive unit.
 * @param state - the validated version-1 snapshot.
 * @returns the version-2 state with its committed cursor.
 */
async function migrateLegacy(unit: KvUnit, state: State): Promise<State> {
  const queuedBytes = state.pending.reduce((sum, event) => sum + bytes(event), 0)
  for (const [index, event] of state.pending.entries()) {
    await unit.putRecord('events', String(state.acceptedThrough + index + 1), event)
  }
  for (const [index, event] of state.pending.entries()) {
    const stored = await unit.getRecord('events', String(state.acceptedThrough + index + 1))
    if (!isDeepStrictEqual(stored, event)) throw new Error('monitor outbox legacy migration did not read back its shard')
  }
  const migrated: State = { ...state, version: 2, pending: [], eventCount: state.pending.length, queuedBytes }
  await unit.setGlobal(globalSnapshot(migrated))
  return migrated
}

/**
 * Adopt shards a crash left without a cursor commit and clear shards an
 * earlier cursor commit already covers. Only contiguous shards whose run and
 * source identities verify are claimed; a shard outside the accepted range
 * or beyond the first gap is a conflict that marks the queue degraded rather
 * than being silently dropped.
 * @param unit - the run's exclusive unit.
 * @param state - the committed version-2 state.
 * @returns the state after orphan cleanup and contiguous claiming.
 */
async function claimShards(unit: KvUnit, state: State): Promise<State> {
  const sequences: number[] = []
  for (const key of await unit.listRecordKeys('events')) {
    const sequence = Number(key)
    if (!SHARD_KEY_RE.test(key) || !integer(sequence)) await degrade(unit, state)
    sequences.push(sequence)
  }
  sequences.sort((left, right) => left - right)
  const queued = state.eventCount ?? 0
  const expected = state.acceptedThrough + queued + 1
  const sources = [...state.sources]
  let next = state.acceptedThrough + 1
  let queuedBytes = 0
  let finalEnqueued = state.finalEnqueued
  for (const sequence of sequences) {
    const stored = await unit.getRecord('events', String(sequence))
    if (!envelope(stored, state.runId) || stored.delivery_seq !== sequence) return degrade(unit, state)
    if (sequence <= state.acceptedThrough) {
      await unit.deleteRecord('events', String(sequence))
      continue
    }
    if (sequence !== next) return degrade(unit, state)
    next += 1
    const event = { ...stored, delivery_seq: sequence }
    queuedBytes += bytes(event)
    if (sequence < expected) continue
    const prior = sources.find(source => source.id === event.source_session_id)
    if (finalEnqueued || (prior === undefined ? event.seq !== event.first_seq
      : event.seq !== prior.seq + 1 || (prior.firstSeq !== undefined && prior.firstSeq !== event.first_seq))) {
      return degrade(unit, state)
    }
    if (prior !== undefined) sources.splice(sources.indexOf(prior), 1)
    sources.push({ id: event.source_session_id, seq: event.seq, deliverySeq: sequence,
      firstSeq: prior?.firstSeq ?? event.first_seq })
    finalEnqueued = event.final
  }
  if (next < expected) return degrade(unit, state)
  const claimed: State = { ...state, sources, eventCount: next - state.acceptedThrough - 1, queuedBytes, finalEnqueued }
  await commitState(unit, claimed)
  return claimed
}

/** Persist the degraded phase before rejecting a conflicting shard. */
async function degrade(unit: KvUnit, state: State): Promise<never> {
  await unit.setGlobal(globalSnapshot({ ...state, phase: 'degraded' }))
  throw new Error('monitor outbox shard conflicts with its committed queue')
}

/** Commit one state outside the instance write chain. */
async function commitState(unit: KvUnit, state: State): Promise<void> {
  await unit.setGlobal(globalSnapshot(state))
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function envelope(value: unknown, runId: string): value is MonitorSourceEnvelope {
  const body = object(value)
  return body !== undefined && body.run_id === runId
    && typeof body.source_session_id === 'string' && body.source_session_id.length > 0
    && integer(body.seq) && integer(body.first_seq) && body.first_seq <= body.seq && typeof body.final === 'boolean'
}

function readState(value: unknown, runId: string): State {
  if (value === null) return { version: 2, runId, acceptedThrough: 0, inFlightCount: 0, sources: [], pending: [], eventCount: 0, queuedBytes: 0, finalEnqueued: false, phase: 'queued' }
  const raw = object(value)
  const invalid = (): never => { throw new Error('invalid monitor outbox snapshot') }
  if (raw === undefined) return invalid()
  const queuedCount = raw.version === 2 ? raw.eventCount : Array.isArray(raw.pending) ? raw.pending.length : undefined
  if ((raw.version !== 1 && raw.version !== 2) || raw.runId !== runId || !integer(raw.acceptedThrough)
    || (raw.replayPromptClaimed !== undefined && raw.replayPromptClaimed !== true)
    || !Array.isArray(raw.sources) || !Array.isArray(raw.pending) || typeof raw.finalEnqueued !== 'boolean'
    || !integer(raw.inFlightCount) || !integer(queuedCount) || raw.inFlightCount > queuedCount
    || (raw.phase !== 'queued' && raw.phase !== 'delivering' && raw.phase !== 'accepted'
      && raw.phase !== 'degraded' && raw.phase !== 'stored' && raw.phase !== 'closed')) return invalid()
  const acceptedThrough = raw.acceptedThrough
  const storedThrough = raw.storedThrough
  const traceId = raw.traceId
  if ((storedThrough === undefined) !== (traceId === undefined)
    || (storedThrough !== undefined && (!integer(storedThrough) || storedThrough === 0 || storedThrough > acceptedThrough))
    || (traceId !== undefined && (typeof traceId !== 'string' || !traceId.trim()))
    || (raw.phase === 'stored' && storedThrough === undefined)
    || (raw.phase === 'closed' && (storedThrough === undefined || storedThrough !== acceptedThrough
      || !raw.finalEnqueued || (raw.version === 1 ? raw.pending.length !== 0 : raw.eventCount !== 0)))) return invalid()
  const sources: State['sources'][number][] = []
  for (const source of raw.sources as unknown[]) {
    const item = object(source)
    if (item === undefined || typeof item.id !== 'string' || !item.id || !integer(item.seq)
      || sources.some(existing => existing.id === item.id)) return invalid()
    const firstSeq = item.firstSeq
    if (firstSeq !== undefined && (!integer(firstSeq) || firstSeq > item.seq)) return invalid()
    const deliverySeq = item.deliverySeq
    if (deliverySeq !== undefined && (!integer(deliverySeq) || deliverySeq === 0)) return invalid()
    sources.push({ id: item.id, seq: item.seq, ...(firstSeq === undefined ? {} : { firstSeq }),
      ...(deliverySeq === undefined ? {} : { deliverySeq }) })
  }
  const pending: MonitorEnvelope[] = []
  for (const [index, body] of (raw.pending as unknown[]).entries()) {
    if (!envelope(body, runId) || body.delivery_seq !== acceptedThrough + index + 1
      || !sources.some(source => source.id === body.source_session_id && source.seq >= body.seq)
      || (body.final && (!raw.finalEnqueued || index + 1 !== raw.pending.length))) return invalid()
    pending.push({ ...body, delivery_seq: acceptedThrough + index + 1 })
  }
  if (raw.version === 2) {
    if (raw.pending.length !== 0 || !integer(raw.eventCount) || raw.inFlightCount > raw.eventCount
      || (raw.queuedBytes !== undefined && !integer(raw.queuedBytes))) return invalid()
  }
  const eventCount = raw.version === 2 ? raw.eventCount as number : undefined
  const queuedBytes = raw.version === 2 && raw.queuedBytes !== undefined ? raw.queuedBytes as number : undefined
  return {
    version: raw.version, runId, acceptedThrough, inFlightCount: raw.inFlightCount, sources, pending,
    finalEnqueued: raw.finalEnqueued, phase: raw.phase,
    ...(eventCount === undefined ? {} : { eventCount }),
    ...(queuedBytes === undefined ? {} : { queuedBytes }),
    ...(raw.replayPromptClaimed === true ? { replayPromptClaimed: true as const } : {}),
    ...(storedThrough === undefined || traceId === undefined ? {} : { storedThrough, traceId }),
  }
}

/** Durable handoff and retry for one run; does not resolve Hub storage or closure. */
export class DurableMonitorOutbox {
  private updates: Promise<void> = Promise.resolve()
  private appends: Promise<void> = Promise.resolve()
  private sending: Promise<boolean> | undefined
  private deliveryFailure: DeliveryFailure | undefined

  private constructor(private readonly unit: KvUnit, private readonly limits: MonitorOutboxLimits, private state: State) {}

  /**
   * Restore one run from a dedicated unit with a global slot.
   * @param unit - the caller's exclusive handle for this run.
   * @param runId - immutable run identity.
   * @param limits - positive limits for queued bytes and batch length.
   * @returns the reconstructed queue, retaining uncertain batches.
   */
  static async open(unit: KvUnit, runId: string, limits: MonitorOutboxLimits): Promise<DurableMonitorOutbox> {
    if (!runId.trim() || !integer(limits.maxBytes) || limits.maxBytes < 1 || !integer(limits.batchItems) || limits.batchItems < 1
      || (limits.batchBytes !== undefined && (!integer(limits.batchBytes) || limits.batchBytes < 1))
      || (limits.maxItems !== undefined && (!integer(limits.maxItems) || limits.maxItems < 1))
      || (limits.reserveItems !== undefined && (!integer(limits.reserveItems) || limits.maxItems === undefined
        || !Number.isSafeInteger(limits.maxItems + limits.reserveItems)))) {
      throw new TypeError('invalid monitor outbox identity or limits')
    }
    const global = await unit.getGlobal()
    const read = readState(global, runId)
    let state = read.version === 1 ? await migrateLegacy(unit, read) : read
    state = await claimShards(unit, state)
    return new DurableMonitorOutbox(unit, { ...limits }, state)
  }

  /**
   * Read persisted delivery progress. Acceptance alone does not establish Hub storage or closure.
   * @returns Phase, accepted position, pending events, queued bytes and any stored position and trace identity.
   */
  status(): {
    phase: 'queued' | 'delivering' | 'accepted' | 'stored' | 'closed' | 'degraded'
    acceptedThrough: number
    pending: number
    queuedBytes: number
    deliveryFailure?: DeliveryFailure
    storedThrough?: number
    traceId?: string | undefined
  } {
    const { phase, acceptedThrough, pending, eventCount, queuedBytes, storedThrough, traceId } = this.state
    return { phase, acceptedThrough, pending: Math.max(pending.length, eventCount ?? 0), queuedBytes: queuedBytes ?? 0,
      ...(this.deliveryFailure === undefined ? {} : { deliveryFailure: { ...this.deliveryFailure } }),
      ...(storedThrough === undefined ? {} : { storedThrough, traceId }),
    }
  }

  /**
   * Store an event before it becomes eligible for delivery.
   * @param source - native event envelope; the queue assigns delivery sequence.
   * @param relieve - a serial writer may await delivery outside the update lock when earlier shards occupy the budget.
   * @returns whether this call persisted a new event rather than repeating a known one.
   */
  async enqueue(source: MonitorSourceEnvelope, relieve?: () => Promise<void>): Promise<boolean> {
    const event: unknown = JSON.parse(JSON.stringify(source))
    for (;;) {
      const persisted = await this.tryEnqueue(event, relieve !== undefined)
      if (persisted !== undefined) return persisted
      if (relieve === undefined) throw new Error('monitor outbox has no capacity handler')
      await relieve()
    }
  }

  /**
   * Commit a contiguous group of source shards with one durable cursor update.
   * @param sources - captured events in delivery order, bounded by the configured batch size.
   * @param relieve - releases capacity outside the update lock when the next event cannot fit.
   */
  async enqueueBatch(sources: readonly MonitorSourceEnvelope[], relieve?: () => Promise<void>): Promise<void> {
    if (!sources.length || sources.length > this.limits.batchItems) throw new Error('invalid monitor write batch size')
    const events = sources.map((source): unknown => JSON.parse(JSON.stringify(source)))
    let offset = 0
    while (offset < events.length) {
      const start = offset
      await this.append(async () => {
        const initial = this.state
        const shards = new Map<number, MonitorEnvelope>()
        let state = initial
        while (offset < events.length) {
          const next = await this.stageShard(state, events[offset], relieve !== undefined, shards)
          if (next === undefined) break
          state = next
          offset++
        }
        if (state !== initial) await this.publishTail(initial, state, shards)
      })
      if (start === offset) {
        if (!relieve) throw new Error('monitor outbox has no capacity handler')
        await relieve()
      }
    }
  }

  private tryEnqueue(event: unknown, canWait: boolean): Promise<boolean | undefined> {
    return this.append(async () => {
      const initial = this.state
      const shards = new Map<number, MonitorEnvelope>()
      const next = await this.stageShard(initial, event, canWait, shards)
      if (next === undefined) return undefined
      if (next === initial) return false
      await this.publishTail(initial, next, shards)
      return true
    })
  }

  /** One producer stages contiguous shards. Only cursor commits serialize with the sender. */
  private append<T>(operation: () => Promise<T>): Promise<T> {
    const done = this.appends.then(operation)
    this.appends = done.then(() => undefined, () => undefined)
    return done
  }

  /** Check a bounded group of orphans or written shards. No read outlives the writer, even on failure. */
  private async checkShards(shards: readonly MonitorEnvelope[], allowMissing: boolean): Promise<MonitorEnvelope[]> {
    const reads = await Promise.allSettled(shards.map(async event => ({
      event, stored: await this.unit.getRecord('events', String(event.delivery_seq)),
    })))
    const missing: MonitorEnvelope[] = []
    for (const read of reads) {
      if (read.status === 'rejected') throw read.reason
      const { event, stored } = read.value
      if (allowMissing && stored === undefined) missing.push(event)
      else if (!isDeepStrictEqual(stored, event)) {
        await this.markDegraded()
        throw new Error('monitor outbox shard conflicts with pending enqueue')
      }
    }
    return missing
  }

  /** Atomic puts stay ordered so a crash leaves a contiguous prefix. Cursor updates preserve concurrent acknowledgements. */
  private async publishTail(initial: State, staged: State, shards: ReadonlyMap<number, MonitorEnvelope>): Promise<void> {
    const missing = await this.checkShards([...shards.values()], true)
    if (this.limits.orderedBatchWrites && this.unit.putRecordsOrdered && missing.length > 1) {
      await this.unit.putRecordsOrdered('events', missing.map(value => ({ key: String(value.delivery_seq), value })))
    } else {
      for (const event of missing) await this.unit.putRecord('events', String(event.delivery_seq), event)
    }
    if (missing.length) await this.checkShards(missing, false)
    return this.update(async () => {
      const current = this.state
      await this.commit({ ...current, sources: staged.sources, finalEnqueued: staged.finalEnqueued,
        eventCount: (current.eventCount ?? 0) + (staged.eventCount ?? 0) - (initial.eventCount ?? 0),
        queuedBytes: (current.queuedBytes ?? 0) + (staged.queuedBytes ?? 0) - (initial.queuedBytes ?? 0),
        phase: current.inFlightCount > 0 ? current.phase : 'queued',
      })
    })
  }

  /** Assign positions within one append without exposing staged records to the sender. A full queue returns undefined. */
  private async stageShard(
    state: State, event: unknown, canWait: boolean, shards: Map<number, MonitorEnvelope>,
  ): Promise<State | undefined> {
    if (!envelope(event, state.runId) || 'delivery_seq' in event) throw new Error('invalid monitor event identity')
    const seen = state.sources.find(cursor => cursor.id === event.source_session_id)
    if (seen !== undefined && event.seq <= seen.seq) {
      // Committed delivery removes the payload. Only the queued suffix can prove equality.
      const tail = seen.deliverySeq ?? state.acceptedThrough + (state.eventCount ?? 0)
      const lower = state.acceptedThrough + 1
      const start = seen.seq === event.seq && seen.deliverySeq !== undefined ? Math.max(lower, tail) : lower
      for (let position = start; position <= tail; position += 1) {
        const stored = shards.get(position) ?? await this.unit.getRecord('events', String(position))
        if (position <= this.state.acceptedThrough) continue
        if (!envelope(stored, state.runId) || stored.delivery_seq !== position) {
          await this.markDegraded()
          throw new Error('monitor outbox queue records do not cover its delivery cursor')
        }
        if (stored.source_session_id !== event.source_session_id || stored.seq !== event.seq) continue
        const { delivery_seq: _, ...prior } = stored as MonitorEnvelope
        if (!sameSource(prior, event)) {
          await this.markDegraded()
          throw new Error('monitor source sequence conflicts with queued payload')
        }
        break
      }
      return state
    }
    if (state.finalEnqueued) throw new Error('monitor outbox already contains the final event')
    if (event.seq !== (seen === undefined ? event.first_seq : seen.seq + 1)) throw new Error('monitor source sequence has a gap')
    const delivery_seq = state.acceptedThrough + Math.max(state.pending.length, state.eventCount ?? 0) + 1
    let queued = { ...event, delivery_seq }
    const queuedCount = Math.max(state.pending.length, state.eventCount ?? 0) + 1
    const tooMany = this.limits.maxItems !== undefined && queuedCount > this.limits.maxItems
    const itemLimit = (this.limits.batchBytes ?? Infinity) - 2 // Array brackets.
    const occupied = state.queuedBytes ?? 0
    let size = bytes(queued)
    if ((size > itemLimit || size + (canWait ? 0 : occupied) > this.limits.maxBytes) && 'summary_request_view' in queued) {
      const { summary_request_view: _, ...base } = queued
      queued = base
      size = bytes(queued)
    }
    if (size > itemLimit) {
      await this.markDegraded()
      throw new Error('monitor event exceeds the batch limit')
    }
    const queuedBytes = occupied + size
    const reserve = this.limits.reserveItems ?? 0
    // A persisted in-flight batch may have reached the receiver. Keep it intact while accepting the local tail.
    const useReserve = reserve > 0 && (!canWait || state.inFlightCount > 0 || state.phase === 'degraded')
    const full = tooMany && (!useReserve || queuedCount > (this.limits.maxItems ?? 0) + reserve)
    if (canWait && queuedCount > 1 && size <= this.limits.maxBytes && (queuedBytes > this.limits.maxBytes || full)) return undefined
    if (queuedBytes > this.limits.maxBytes) {
      await this.markDegraded()
      throw new Error('monitor outbox byte limit reached')
    }
    if (full) {
      await this.markDegraded()
      throw new Error('monitor outbox item limit reached')
    }
    const sources = [...state.sources.filter(cursor => cursor.id !== event.source_session_id),
      { id: event.source_session_id, seq: event.seq, deliverySeq: delivery_seq,
        ...(seen === undefined ? { firstSeq: event.first_seq } : seen.firstSeq === undefined ? {} : { firstSeq: seen.firstSeq }),
      }]
    shards.set(delivery_seq, queued)
    return { ...state, sources, finalEnqueued: event.final,
      eventCount: (state.eventCount ?? 0) + 1, queuedBytes,
      phase: state.inFlightCount > 0 ? state.phase : 'queued',
    }
  }

  /**
   * Send at most one persisted batch. Concurrent callers share the same attempt.
   * @param send - sink for one ordered batch; it returns its durable intake receipt.
   * @param signal - cancellation passed to the sink.
   * @returns true only when the durable acknowledgement advanced the cursor.
   */
  deliverNext(send: (batch: readonly MonitorEnvelope[], signal: AbortSignal) => Promise<unknown>, signal: AbortSignal): Promise<boolean> {
    if (this.sending !== undefined) return this.sending
    const task = this.deliver(send, signal).finally(() => { this.sending = undefined })
    this.sending = task
    return task
  }

  private async deliver(
    send: (batch: readonly MonitorEnvelope[], signal: AbortSignal) => Promise<unknown>, signal: AbortSignal,
  ): Promise<boolean> {
    // Only the single sender can remove the committed prefix. Writers may append a tail during reads.
    if (!this.state.eventCount) await this.appends
    signal.throwIfAborted()
    const snapshot = this.state
    const start = snapshot.acceptedThrough + 1
    const count = snapshot.inFlightCount || Math.min(this.limits.batchItems, snapshot.eventCount ?? 0)
    if (count > this.limits.batchItems) {
      await this.markDegraded()
      throw new Error('monitor outbox cannot resend within the configured batch limit')
    }
    const batch: MonitorEnvelope[] = []
    let encoded = 2 // Array brackets; each event after the first adds a comma.
    const reads = await Promise.allSettled(Array.from({ length: count }, (_, i) => this.unit.getRecord('events', String(start + i))))
    for (const read of reads) {
      if (read.status === 'rejected') throw read.reason
      const stored = read.value
      if (!envelope(stored, snapshot.runId) || stored.delivery_seq !== start + batch.length) {
        throw new Error('monitor outbox queue records do not cover its delivery cursor')
      }
      const event = { ...stored, delivery_seq: start + batch.length }
      if (this.limits.batchBytes !== undefined) encoded += bytes(event) + (batch.length ? 1 : 0)
      if (encoded > (this.limits.batchBytes ?? Infinity)) {
        if (snapshot.inFlightCount === 0 && batch.length > 0) break
        await this.markDegraded()
        throw new Error('monitor outbox cannot resend within the configured batch limit')
      }
      batch.push(event)
    }
    if (batch.length === 0) return false
    await this.update(async () => {
      signal.throwIfAborted()
      await this.commit({ ...this.state, phase: 'delivering', inFlightCount: batch.length })
    })
    let acknowledged = false
    let kind: DeliveryFailure['kind'] = 'receipt'
    let httpStatus: number | undefined
    try {
      acknowledged = accepted(await send(structuredClone(batch), signal), batch.length)
    } catch (error: unknown) {
      // Error messages, bodies and headers can contain private data. Only retain a bounded HTTP status.
      const status = error instanceof Error && 'httpStatus' in error ? error.httpStatus : undefined
      if (integer(status) && status >= 100 && status <= 599) {
        kind = 'http'
        httpStatus = status
      } else {
        kind = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'transport'
      }
    }
    return this.update(async () => {
      const state = this.state
      if (!acknowledged) {
        await this.commit({ ...state, phase: 'degraded' })
        this.deliveryFailure = {
          kind, ...(httpStatus === undefined ? {} : { httpStatus }), attempts: (this.deliveryFailure?.attempts ?? 0) + 1,
          batchItems: batch.length, batchBytes: Buffer.byteLength(JSON.stringify(batch)),
        }
        return false
      }
      // Commit the accepted cursor before removing shards: a crash after the
      // commit leaves spent shards, which the next open clears; the reverse
      // order would lose acknowledged events.
      await this.commit({ ...state, acceptedThrough: state.acceptedThrough + batch.length,
        eventCount: (state.eventCount ?? 0) - batch.length,
        queuedBytes: Math.max(0, (state.queuedBytes ?? 0) - batch.reduce((sum, event) => sum + bytes(event), 0)),
        phase: 'accepted', inFlightCount: 0 })
      this.deliveryFailure = undefined
      if (this.limits.orderedBatchWrites && this.unit.putRecordsOrdered && batch.length > 1) {
        // The durable cursor covers the whole batch. Drain all independent removals before releasing the sender.
        const deleted = await Promise.allSettled(batch.map(async event => this.unit.deleteRecord('events', String(event.delivery_seq))))
        for (const result of deleted) if (result.status === 'rejected') throw result.reason
      } else {
        for (const event of batch) await this.unit.deleteRecord('events', String(event.delivery_seq))
      }
      return true
    })
  }

  /**
   * Prove that the original replay is fully queued and has not claimed a current prompt.
   * @param root - original root Session.
   * @param through - last persisted event before opening the Session for append.
   * @param firstSource - first original historical event that must be covered.
   * @returns the original first sequence for that source.
   */
  replayContinuation(root: string, through: number, firstSource: number): number {
    const cursor = this.replayRecoveryCursor(root, through, firstSource)
    if (cursor.throughSeq !== through) throw new Error('native monitor replay queue does not cover the original Session prefix')
    return cursor.firstSeq
  }

  /**
   * Find the durable contiguous root prefix without claiming a prompt.
   * @param root - original root Session.
   * @param through - last event verified by the Session writer.
   * @param firstSource - first historical event that must be covered.
   * @param unqueuedStart - start proved by the monitor intent when no root event was queued.
   * @returns the original first sequence and the last already committed source event.
   */
  replayRecoveryCursor(root: string, through: number, firstSource: number, unqueuedStart?: number): {
    firstSeq: number
    throughSeq: number
  } {
    const source = this.state.sources.find(entry => entry.id === root)
    const service = this.state.sources.find(entry => entry.id === `${root}:service`)
    if (this.state.replayPromptClaimed || this.state.finalEnqueued || service?.seq !== 0) {
      throw new Error('native monitor replay run already claimed its current prompt or ended')
    }
    const firstSeq = source === undefined ? unqueuedStart : source.firstSeq
    if (firstSeq === undefined || firstSeq > firstSource || (source !== undefined && source.seq > through)) {
      throw new Error('native monitor replay queue does not cover the original Session prefix')
    }
    return { firstSeq, throughSeq: source?.seq ?? firstSeq - 1 }
  }

  /** Persist the one-time claim before the current prompt can be submitted to the Agent. */
  claimReplayPrompt(): Promise<void> {
    return this.update(async () => {
      if (this.state.replayPromptClaimed || this.state.finalEnqueued) throw new Error('native monitor replay run already claimed its current prompt or ended')
      await this.commit({ ...this.state, replayPromptClaimed: true })
    })
  }

  /** Preserve every queued record while marking its capture or delivery incomplete. */
  markDegraded(): Promise<void> {
    return this.update(async () => { await this.commit({ ...this.state, phase: 'degraded' }) })
  }

  /**
   * Read the contiguous source range already covered by this queue, including acknowledged events.
   * @param source - original Session whose source positions are being proved.
   * @returns the persisted cursor, or undefined when no event from this source was queued.
   */
  sourceRange(source: string): { firstSeq: number | undefined; throughSeq: number } | undefined {
    const cursor = this.state.sources.find(entry => entry.id === source)
    return cursor === undefined ? undefined : { firstSeq: cursor.firstSeq, throughSeq: cursor.seq }
  }

  /**
   * Check that the queue has a start record and no source outside the given root.
   * @param root - run's original root Session.
   * @returns whether recovery can safely append only root events to the original run.
   */
  hasRootOnlySources(root: string): boolean {
    const service = `${root}:service`
    return this.state.sources.some(entry => entry.id === service && entry.firstSeq === 0 && entry.seq === 0)
      && this.state.sources.every(entry => entry.id === root || entry.id === service)
  }

  /**
   * Report whether the original terminal event has been accepted into the queue, whether it is still queued or already delivered.
   * @returns whether the final event has been enqueued.
   */
  hasFinalEvent(): boolean {
    return this.state.finalEnqueued
  }

  /**
   * Read the final delivery position after the complete final batch was durably accepted.
   * @returns the accepted position once the final event is enqueued and no queued event remains, or undefined otherwise.
   */
  finalAcceptedPosition(): number | undefined {
    const state = this.state
    const queued = Math.max(state.pending.length, state.eventCount ?? 0)
    return state.finalEnqueued && queued === 0 && state.acceptedThrough > 0 ? state.acceptedThrough : undefined
  }

  /**
   * Preserve the confirmed position while marking an unconfirmed closure degraded.
   * @param through - the final accepted position whose receipt could not be confirmed.
   */
  markClosureDegraded(through: number): Promise<void> {
    return this.update(async () => {
      if (this.state.phase !== 'closed' && this.finalAcceptedPosition() === through) {
        await this.commit({ ...this.state, phase: 'degraded' })
      }
    })
  }

  /**
   * Confirm the Hub receipt for one accepted prefix without resending its events.
   * @param query - the run identity and exact position sent to the approved receiver.
   * @param response - the receiver's reply to that query.
   * @returns true only when the response confirms storage or closure for that prefix.
   */
  confirmReceipt(query: { readonly runId: string; readonly through: number }, response: unknown): Promise<boolean> {
    const body = object(response)
    return this.update(async () => {
      const state = this.state
      if (query.runId !== state.runId || !integer(query.through) || query.through === 0
        || query.through > state.acceptedThrough || query.through < (state.storedThrough ?? 0)
        || body === undefined || body.through !== query.through || typeof body.trace_id !== 'string' || !body.trace_id.trim()
        || (body.run_id !== undefined && body.run_id !== query.runId)
        || (state.traceId !== undefined && body.trace_id !== state.traceId)
        || (body.state !== 'stored' && body.state !== 'closed')) return false
      if (body.state === 'closed'
        && (!state.finalEnqueued || Math.max(state.pending.length, state.eventCount ?? 0) > 0
          || query.through !== state.acceptedThrough)) return false
      if (state.phase !== 'closed') {
        await this.commit({ ...state, phase: body.state, storedThrough: query.through, traceId: body.trace_id })
      }
      return true
    })
  }

  private update<T>(operation: () => Promise<T>): Promise<T> {
    const done = this.updates.then(operation)
    this.updates = done.then(() => undefined, () => undefined)
    return done
  }

  private async commit(state: State): Promise<void> {
    await this.unit.setGlobal(globalSnapshot(state))
    this.state = state
  }
}
