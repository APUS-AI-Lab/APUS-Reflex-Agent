import type { MemoryId, MemoryRecord } from './records.ts'
import { memoryPublication } from './sharing.ts'

/** Result of a complete or bounded derived-index rebuild. */
export interface MemoryIndexRebuildResult {
  /** Number of records represented by the index after this operation. */
  readonly indexedRecords: number
  /** Number of queued records that still need indexing. */
  readonly pendingRecords: number
}

/** One record snapshot a bounded rebuild actually applied, with its version. */
export interface MemoryIndexAppliedRecord {
  readonly recordId: MemoryId
  readonly revision: number
  /**
   * The search terms this version actually put in the index.
   *
   * The version and id say which snapshot was applied; only the terms say what
   * can be found through it. They are the index's own output — a reader
   * re-tokenizing the record text would be guessing at a different result.
   */
  readonly terms: readonly string[]
}

/**
 * Disposable deterministic inverted index for Continuum records.
 *
 * The Session log and MemoryRecordStore remain authoritative. This index is
 * an optional optimization and may be discarded and rebuilt at any time.
 */
export class MemoryRecordIndex {
  private postings = new Map<string, Set<MemoryId>>()
  private indexed = new Map<MemoryId, MemoryRecord>()
  private pending = new Map<MemoryId, MemoryRecord>()

  /**
   * Replace the index from an authoritative record projection.
   * @param records - complete current record projection.
   * @returns counts describing the rebuilt derived state.
   */
  rebuild(records: readonly MemoryRecord[]): MemoryIndexRebuildResult {
    const postings = new Map<string, Set<MemoryId>>()
    const indexed = new Map<MemoryId, MemoryRecord>()
    for (const record of records) {
      indexed.set(record.id, record)
      addRecord(postings, record)
    }
    this.postings = postings
    this.indexed = indexed
    this.pending.clear()
    return this.result()
  }

  /**
   * Queue a newer record snapshot for a bounded rebuild.
   * @param record - authoritative record snapshot to apply later.
   */
  enqueue(record: MemoryRecord): void {
    this.pending.set(record.id, record)
  }

  /**
   * Apply at most `limit` queued snapshots, making backlog progress explicit.
   * @param limit - positive safe integer work budget.
   * @returns counts after applying the bounded batch.
   */
  rebuildPending(limit: number): MemoryIndexRebuildResult {
    return this.rebuildPendingWithApplied(limit).result
  }

  /**
   * Apply at most `limit` queued snapshots and report exactly which versions were applied.
   *
   * The reported count alone cannot say which queued version reached the index: with a backlog the loop may drain an
   * older snapshot than the one just enqueued, so the applied list is the only per-version evidence.
   * @param limit - positive safe integer work budget.
   * @returns the counts after applying the batch and the records actually applied, in drain order.
   */
  rebuildPendingWithApplied(
    limit: number,
  ): { readonly result: MemoryIndexRebuildResult; readonly applied: readonly MemoryIndexAppliedRecord[] } {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('limit must be a positive safe integer')
    const applied: MemoryIndexAppliedRecord[] = []
    for (const [id, record] of this.pending) {
      this.removeIndexed(id)
      this.indexed.set(id, record)
      addRecord(this.postings, record)
      this.pending.delete(id)
      applied.push(Object.freeze({
        recordId: id, revision: record.revision, terms: memorySearchTerms(recordSearchText(record)),
      }))
      if (applied.length >= limit) break
    }
    return { result: this.result(), applied: Object.freeze(applied) }
  }

  /** Search terms one record version contributes to the index.
   * @param record - record snapshot to tokenize.
   * @returns the normalized terms this snapshot adds.
   */
  static termsOf(record: MemoryRecord): readonly string[] {
    return memorySearchTerms(recordSearchText(record))
  }

  /** Check candidate membership without admitting a queued or superseded source revision.
   * @param record - Exact source snapshot from the authorized read.
   * @returns True if the index holds the active revision and no replacement is pending.
   */
  containsRevision(record: MemoryRecord): boolean {
    const row = this.indexed.get(record.id)
    return !this.pending.has(record.id) && row?.status === 'active' && row.revision === record.revision
      && row.scope === record.scope && row.content === record.content
  }

  /** Number of snapshots waiting for a bounded rebuild.
   * @returns Pending snapshot count.
   */
  pendingCount(): number {
    return this.pending.size
  }

  /** Number of snapshots represented by the current derived index.
   * @returns Indexed snapshot count.
   */
  indexedCount(): number {
    return this.indexed.size
  }

  /**
   * Return IDs whose indexed tokens contain any supplied term as a substring.
   * @param terms - normalized search terms.
   * @returns stable IDs; missing terms produce an empty result.
   */
  idsForTerms(terms: readonly string[]): readonly MemoryId[] {
    const ids = new Set<MemoryId>()
    for (const [token, postings] of this.postings) {
      if (!terms.some(term => token.includes(term))) continue
      for (const id of postings) ids.add(id)
    }
    return Object.freeze([...ids].sort())
  }

  private removeIndexed(id: MemoryId): void {
    const previous = this.indexed.get(id)
    if (previous === undefined) return
    for (const term of memorySearchTerms(recordSearchText(previous))) {
      const ids = this.postings.get(term)
      ids?.delete(id)
      if (ids?.size === 0) this.postings.delete(term)
    }
    this.indexed.delete(id)
  }

  private result(): MemoryIndexRebuildResult {
    return Object.freeze({ indexedRecords: this.indexed.size, pendingRecords: this.pending.size })
  }
}

/** Normalize lexical search fields independently of the host locale.
 * @param value - Text to tokenize.
 * @returns Unique normalized search terms.
 */
export function memorySearchTerms(value: string): readonly string[] {
  return [...new Set(value.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(term => term.length > 1))]
}

/** Mask a verified imported heading without changing the offsets of subsequent terms.
 * @param record - Original statement and its host-supplied source metadata.
 * @returns Text for lexical scoring only. The session and displayed source remain verbatim.
 */
export function indexedBody(record: MemoryRecord): string {
  const source = record.sourceTimes?.[0]
  if (record.sourceRefs.length !== 1 || record.sourceTimes?.length !== 1 || !source?.statementTime
    || source.source.sessionId !== record.sourceRefs[0].sessionId || source.source.eventSeq !== record.sourceRefs[0].eventSeq) {
    return record.content
  }
  const heading =
    /^(?:(?:current|session|local)\s+)?(?:time|date|timestamp|时间|日期)\s*[:：]\s*([^\n]+)\r?\n(?:(?:location|地点)\s*[:：][^\n]*\n)?/iu
      .exec(record.content)
  return heading && heading[1]?.trim() === source.statementTime.raw
    ? ' '.repeat(heading[0].length) + record.content.slice(heading[0].length) : record.content
}

/** Use identical searchable fields for index postings and the direct read. Authorization keys are never search terms.
 * @param record - Source-backed memory record.
 * @returns Body only for classified records and the legacy fields for unclassified scopes.
 */
export function recordSearchText(record: MemoryRecord): string {
  const body = indexedBody(record)
  return memoryPublication(record) ? body : `${record.kind} ${record.scope} ${body}`
}

function addRecord(postings: Map<string, Set<MemoryId>>, record: MemoryRecord): void {
  for (const term of memorySearchTerms(recordSearchText(record))) {
    const ids = postings.get(term) ?? new Set<MemoryId>()
    ids.add(record.id)
    postings.set(term, ids)
  }
}
