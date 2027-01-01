/** Source-backed record transitions; no persistence or authorization is performed here. */
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { brandString, type Branded } from '@deepseek-ai/dsh-brand'
import type { FileBlock } from '@deepseek-ai/dsh-llm'

/** Stable identifier for one derived memory record. */
export type MemoryId = Branded<'MemoryId'>

/**
 * Admit a non-empty memory identifier.
 * @param value - caller-owned identifier, unique within the store.
 * @returns the identifier with its memory brand.
 */
export function MemoryId(value: string): MemoryId {
  if (value.length === 0) throw new TypeError('memory id must not be empty')
  return brandString<MemoryId>(value)
}

/** A source event that can be opened again from the Session log. */
export interface MemorySourceRef {
  readonly sessionId: SessionId
  readonly eventSeq: SessionSeq
}

/** Lifecycle of one memory record. */
export type MemoryStatus = 'active' | 'superseded' | 'deactivated'

/** Evidence the caller supplies for text actually derived from a stored attachment. */
export interface MemoryAttachmentDerivation {
  readonly source: MemorySourceRef
  readonly attachmentId: FileBlock['attachment']['attachmentId']
  readonly mediaType: string
  readonly bytes: number
  readonly sha256: string
  readonly text: string
  readonly producer: { readonly tool: string; readonly version: string; readonly model?: string }
  /** Generation time in Unix milliseconds. */
  readonly generatedAt: number
  /** Readback evidence at generation time, not a statement about current availability. */
  readonly verification: { readonly status: 'verified' | 'missing' | 'unverified'; readonly checkedAt: number }
}

/** Statement time a source message records, as far as it can be determined. */
export interface MemoryStatementTime {
  /** Original time text taken from the source message. */
  readonly raw: string
  /** Normalized time value, when the source text supplies one. */
  readonly value?: string
  /** Smallest unit the source time resolves. */
  readonly precision: 'minute' | 'day' | 'unknown'
  /** Only the owning Session is known as the time granularity. */
  readonly granularity: 'session'
  /** Source text carries no time zone. */
  readonly zone: 'unspecified'
}

/**
 * Statement time observed for one source event, indexed by its position in the source.
 * `source` must be one of the record's `sourceRefs`; repeated sources must agree.
 */
export interface MemorySourceTime {
  readonly source: MemorySourceRef
  readonly sourceSessionIndex: number
  readonly messageIndex: number
  readonly rawMessageIndex: number
  /** Role of the committed historical message, when captured with the source time. */
  readonly role?: 'user' | 'assistant'
  readonly statementTime: MemoryStatementTime | null
}

/** Immutable fact or task record derived from one or more durable sources. */
export interface MemoryRecord {
  readonly id: MemoryId
  readonly revision: number
  readonly kind: 'fact' | 'task' | 'decision'
  readonly scope: string
  readonly content: string
  readonly sourceRefs: readonly [MemorySourceRef, ...MemorySourceRef[]]
  /** Omitted unless the caller supplies attachment-derived text and its evidence. */
  readonly attachmentDerivations?: readonly MemoryAttachmentDerivation[]
  /** Omitted unless the caller supplies per-source statement times. */
  readonly sourceTimes?: readonly MemorySourceTime[]
  readonly status: MemoryStatus
  readonly supersedes?: MemoryId
}

/** Caller-supplied record fields; lifecycle and correction links belong to the store. */
export type NewMemoryRecord = Omit<MemoryRecord, 'revision' | 'status' | 'supersedes'>

/** Errors that callers must handle instead of silently overwriting memory. */
export type MemoryRecordErrorCode = 'MEMORY_REVISION_CONFLICT' | 'MEMORY_NOT_FOUND' | 'MEMORY_INACTIVE' | 'MEMORY_SCOPE_MISMATCH'

/** Record-store failure with a stable code for product and tests. */
export class MemoryRecordError extends Error {
  /** Stable failure category independent of human-facing text. */
  readonly code: MemoryRecordErrorCode

  constructor(message: string, code: MemoryRecordErrorCode) {
    super(message)
    this.name = 'MemoryRecordError'
    this.code = code
  }
}

/**
 * Pure revisioned store used by the first Continuum slice.
 *
 * Snapshots retain retired records for inspection. Callers own source validation
 * and authorization; scope equality prevents corrections from moving records to
 * another domain but does not grant access. Operations have no I/O or callbacks.
 */
export class MemoryRecordStore {
  private readonly records = new Map<MemoryId, MemoryRecord>()

  /**
   * Create an active record at revision one; reject a previously used ID.
   * @param record - source-backed content admitted by the caller.
   * @param publish - Append the validated transition synchronously before exposing the snapshot. Throw to reject.
   * @returns the immutable created record.
   */
  create(record: NewMemoryRecord, publish?: (record: MemoryRecord) => void): MemoryRecord {
    if (this.records.has(record.id)) throw new MemoryRecordError(`memory ${record.id} already exists`, 'MEMORY_REVISION_CONFLICT')
    const created: MemoryRecord = freezeRecord({ ...record, revision: 1, status: 'active' })
    publish?.(created)
    this.records.set(created.id, created)
    return created
  }

  /**
   * Atomically retire an active record and create its same-scope successor.
   * All validation precedes mutation. The old revision increments; the new ID
   * starts at revision one. Previous snapshots remain unchanged.
   * @param id - active record to retire.
   * @param expectedRevision - version observed by the caller.
   * @param replacement - new content with a never-used ID and the same scope.
   * @param publish - Append the validated transition before retiring its predecessor.
   * @returns the immutable successor carrying its predecessor ID.
   */
  supersede(id: MemoryId, expectedRevision: number, replacement: NewMemoryRecord, publish?: (record: MemoryRecord) => void): MemoryRecord {
    const previous = this.require(id)
    this.assertRevision(previous, expectedRevision)
    this.assertActive(previous)
    if (replacement.id === id || this.records.has(replacement.id)) {
      throw new MemoryRecordError(`replacement memory ${replacement.id} already exists`, 'MEMORY_REVISION_CONFLICT')
    }
    if (previous.scope !== replacement.scope) {
      throw new MemoryRecordError('memory correction must retain its scope', 'MEMORY_SCOPE_MISMATCH')
    }
    const retired = freezeRecord({ ...previous, revision: previous.revision + 1, status: 'superseded' })
    const next: MemoryRecord = freezeRecord({ ...replacement, revision: 1, status: 'active', supersedes: id })
    publish?.(next)
    this.records.set(id, retired)
    this.records.set(next.id, next)
    return next
  }

  /**
   * Retire one active record without removing its source references.
   * @param id - record to deactivate.
   * @param expectedRevision - version observed by the caller.
   * @param publish - Append the validated transition before retiring the record.
   * @returns the immutable retired record at its next revision.
   */
  deactivate(id: MemoryId, expectedRevision: number, publish?: (record: MemoryRecord) => void): MemoryRecord {
    const previous = this.require(id)
    this.assertRevision(previous, expectedRevision)
    this.assertActive(previous)
    const next = freezeRecord({ ...previous, revision: previous.revision + 1, status: 'deactivated' })
    publish?.(next)
    this.records.set(id, next)
    return next
  }

  /**
   * Read the current record, including retired records, without granting access.
   * @param id - exact record identifier.
   * @returns an immutable record, or undefined when the ID is absent.
   */
  get(id: MemoryId): MemoryRecord | undefined {
    return this.records.get(id)
  }

  /**
   * Inspect current records, including retired ones, in insertion order.
   * @returns an immutable array unaffected by subsequent store operations.
   */
  snapshot(): readonly MemoryRecord[] {
    return Object.freeze([...this.records.values()])
  }

  private require(id: MemoryId): MemoryRecord {
    const record = this.records.get(id)
    if (record === undefined) throw new MemoryRecordError(`memory ${id} was not found`, 'MEMORY_NOT_FOUND')
    return record
  }

  private assertRevision(record: MemoryRecord, expected: number): void {
    if (!Number.isSafeInteger(expected) || expected !== record.revision) {
      throw new MemoryRecordError(`memory ${record.id} revision conflict`, 'MEMORY_REVISION_CONFLICT')
    }
  }

  private assertActive(record: MemoryRecord): void {
    if (record.status !== 'active') {
      throw new MemoryRecordError(`memory ${record.id} is ${record.status}`, 'MEMORY_INACTIVE')
    }
  }
}

function freezeRecord(record: MemoryRecord): MemoryRecord {
  const [first, ...remaining] = record.sourceRefs
  const sourceRefs: [MemorySourceRef, ...MemorySourceRef[]] = [
    Object.freeze({ ...first }), ...remaining.map(ref => Object.freeze({ ...ref })),
  ]
  const { attachmentDerivations, sourceTimes, ...fields } = record
  const times = sourceTimes === undefined ? undefined : freezeSourceTimes(sourceTimes, sourceRefs)
  const derivations = attachmentDerivations?.map((evidence) => {
    if (!sourceRefs.some(ref => ref.sessionId === evidence.source.sessionId && ref.eventSeq === evidence.source.eventSeq)) {
      throw new TypeError('attachment derivation must name one of the memory record sources')
    }
    if (evidence.text.trim().length === 0 || evidence.producer.tool.trim().length === 0
      || evidence.producer.version.trim().length === 0 || evidence.mediaType.trim().length === 0
      || !/^[0-9a-f]{64}$/.test(evidence.sha256)
      || (evidence.attachmentId.startsWith('sha256:') && evidence.attachmentId !== `sha256:${evidence.sha256}`)
      || !nonNegativeInteger(evidence.bytes) || !nonNegativeInteger(evidence.generatedAt)
      || !nonNegativeInteger(evidence.verification.checkedAt)) {
      throw new TypeError('memory attachment derivation must include text, its producer, and original attachment evidence')
    }
    return Object.freeze({
      ...evidence,
      source: Object.freeze({ ...evidence.source }),
      producer: Object.freeze({ ...evidence.producer }),
      verification: Object.freeze({ ...evidence.verification }),
    })
  })
  return Object.freeze({
    ...fields, sourceRefs: Object.freeze(sourceRefs),
    ...(derivations === undefined || derivations.length === 0 ? {} : { attachmentDerivations: Object.freeze(derivations) }),
    ...(times === undefined || times.length === 0 ? {} : { sourceTimes: Object.freeze(times) }),
  })
}

function freezeSourceTimes(
  sourceTimes: readonly MemorySourceTime[],
  sourceRefs: readonly MemorySourceRef[],
): readonly MemorySourceTime[] {
  const seen = new Map<string, MemoryStatementTime | null>()
  return sourceTimes.map((entry) => {
    const source = entry.source
    if (!sourceRefs.some(ref => ref.sessionId === source.sessionId && ref.eventSeq === source.eventSeq)) {
      throw new TypeError('source time must name one of the memory record sources')
    }
    if (!nonNegativeInteger(entry.sourceSessionIndex) || !nonNegativeInteger(entry.messageIndex)
      || !nonNegativeInteger(entry.rawMessageIndex)) {
      throw new TypeError('source time indices must be non-negative integers')
    }
    if (entry.role !== undefined && !['user', 'assistant'].includes(entry.role)) {
      throw new TypeError('source time role must be user or assistant')
    }
    const statementTime = entry.statementTime === null ? null : freezeStatementTime(entry.statementTime)
    const key = `${source.sessionId}:${String(source.eventSeq)}`
    if (seen.has(key) && !sameStatementTime(seen.get(key) ?? null, statementTime)) {
      throw new TypeError('repeated source time for one source must carry the same statement time')
    }
    seen.set(key, statementTime)
    return Object.freeze({
      source: Object.freeze({ ...source }),
      sourceSessionIndex: entry.sourceSessionIndex,
      messageIndex: entry.messageIndex,
      rawMessageIndex: entry.rawMessageIndex,
      ...(entry.role === undefined ? {} : { role: entry.role }),
      statementTime,
    })
  })
}

function freezeStatementTime(statementTime: MemoryStatementTime): MemoryStatementTime {
  if (typeof statementTime.raw !== 'string' || statementTime.raw.trim().length === 0
    || (statementTime.value !== undefined && typeof statementTime.value !== 'string')
    || !['minute', 'day', 'unknown'].includes(statementTime.precision)
    || !Object.is(statementTime.granularity, 'session') || !Object.is(statementTime.zone, 'unspecified')) {
    throw new TypeError('statement time must include raw text, a supported precision, session granularity and an unspecified zone')
  }
  const { raw, value, precision, granularity, zone } = statementTime
  return Object.freeze({
    raw, precision, granularity, zone,
    ...(value === undefined ? {} : { value }),
  })
}

function sameStatementTime(actual: MemoryStatementTime | null, expected: MemoryStatementTime | null): boolean {
  if (actual === null || expected === null) return actual === expected
  return actual.raw === expected.raw && actual.value === expected.value
    && actual.precision === expected.precision
}

function nonNegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}
