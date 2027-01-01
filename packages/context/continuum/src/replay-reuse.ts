/** Rebind settled replay admissions to a new Session without repeating their Jev judgements. */
import { createHash } from 'node:crypto'
import { SessionSeq, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import {
  appendMemoryIndexEvent,
  appendMemoryRecordEvent,
  appendMemoryWriteCandidatesEvent,
  appendMemoryWriteResultEvent,
  type MemoryRecordRefFact,
  type MemoryWriteOrigin,
  type MemoryWriteTriggerRef,
  type MemoryWriteWindowFact,
} from './persistence.ts'
import { MemoryId, type MemoryRecord, type MemorySourceRef, type NewMemoryRecord } from './records.ts'
import { memoryPublication, type MemoryPublication } from './sharing.ts'

/** Session-local facts and authorization needed to rebind one verified source prefix. */
export interface ReusedReplayEvidenceInput {
  readonly session: Session
  readonly sourceSessionId: SessionId
  /** Only events between the old replay intent and its successful receipt. */
  readonly sourceEvents: readonly SessionEvent[]
  /** Old and new native source sequences in their verified message order. */
  readonly sourceSeqs: readonly (readonly [SessionSeq, SessionSeq])[]
  /** Trusted base namespace, not a previously derived authorization scope. */
  readonly baseScope: string
  readonly hybrid: boolean
  readonly place: (
    record: NewMemoryRecord,
    origin: MemoryWriteOrigin,
    publication?: MemoryPublication,
  ) => NewMemoryRecord
  readonly warn: (message: string) => void
}

/** Counts appended for this reuse operation, excluding any old index confirmations. */
export interface ReusedReplayEvidenceCounts {
  readonly writes: number
  readonly records: number
  readonly classifications: number
  readonly candidateResults: number
}

/**
 * Append current write and classification facts while deliberately omitting old lexical queue/applied receipts.
 * The caller must subsequently run the ordinary replay admission and index reconciliation before prompting.
 */
export function appendReusedReplayEvidence(input: ReusedReplayEvidenceInput): ReusedReplayEvidenceCounts {
  const { session, sourceSessionId, sourceEvents, sourceSeqs, baseScope, hybrid, place, warn } = input
  if (!baseScope) throw new TypeError('reused replay requires a trusted base namespace')
  if (session.id === sourceSessionId) throw new TypeError('reused history requires an independent target Session')
  const sequences = new Map<number, SessionSeq>()
  const userSequences = new Set<number>()
  for (const [before, after] of sourceSeqs) {
    if (sequences.has(Number(before))) throw new TypeError('duplicate reused source sequence')
    sequences.set(Number(before), after)
  }
  for (const event of sourceEvents) {
    if (event.type === 'user/message' && event.data.source.kind === 'user') userSequences.add(Number(event.seq))
  }
  const seq = (before: SessionSeq): SessionSeq => {
    const after = sequences.get(Number(before))
    if (after === undefined) throw new TypeError(`reused source event ${String(before)} is outside the verified prefix`)
    return after
  }
  const ref = (before: MemorySourceRef): MemorySourceRef => {
    if (before.sessionId !== sourceSessionId) throw new TypeError('reused memory source belongs to another Session')
    return { sessionId: session.id, eventSeq: seq(before.eventSeq) }
  }
  const digest = (kind: string, value: string): string => createHash('sha256')
    .update(JSON.stringify([String(session.id), kind, value])).digest('hex')
  const recordId = (before: string): MemoryId => {
    const prefix = `${String(sourceSessionId)}:`
    if (before.startsWith(prefix)) {
      const suffix = before.slice(prefix.length)
      const oldSeq = Number(suffix)
      if (String(oldSeq) === suffix && Number.isSafeInteger(oldSeq) && userSequences.has(oldSeq)) {
        return MemoryId(`${String(session.id)}:${String(seq(SessionSeq(oldSeq)))}`)
      }
    }
    return MemoryId(digest('record', before))
  }
  const writeId = (before: string): string => digest('write', before)
  const attemptId = (before: string): string => digest('attempt', before)
  const trigger = (before: MemoryWriteTriggerRef): MemoryWriteTriggerRef => {
    if (before.sessionId !== sourceSessionId) throw new TypeError('reused write trigger belongs to another Session')
    return { sessionId: session.id, eventSeq: seq(before.eventSeq), eventType: before.eventType }
  }
  const window = (before: MemoryWriteWindowFact): MemoryWriteWindowFact => {
    if (before.kind === 'user-message') return { kind: before.kind, messageSeq: seq(before.messageSeq) }
    if (before.kind === 'execution') {
      return { kind: before.kind, stepStartSeq: seq(before.stepStartSeq), stepEndSeq: seq(before.stepEndSeq) }
    }
    throw new TypeError('compaction evidence is not a native message replay admission')
  }
  const records = new Map<string, MemoryRecord>()
  const recordEvents = new Map<number, SessionSeq>()
  const classificationEvents = new Map<number, SessionSeq>()
  const counts = { writes: 0, records: 0, classifications: 0, candidateResults: 0 }

  for (const event of sourceEvents) {
    if (event.type === 'continuum/memory-write-candidates') {
      const before = event.data
      if ((before.origin !== 'user-message' && before.origin !== 'execution')
        || !before.coverage.sourceWindowComplete || !before.coverage.candidateListComplete
        || before.coverage.missingEvidence.length > 0 || (before.unexaminedSourceRefs?.length ?? 0) > 0) {
        throw new TypeError('reused admission must have complete user or execution coverage')
      }
      const appended = appendMemoryWriteCandidatesEvent(session, {
        ...before,
        writeId: writeId(before.writeId),
        ...(before.triggerRef === undefined ? {} : { triggerRef: trigger(before.triggerRef) }),
        ...(before.window === undefined ? {} : { window: window(before.window) }),
        candidates: before.candidates.map(candidate => ({
          ...candidate,
          candidateId: String(recordId(candidate.candidateId)),
          sourceRefs: candidate.sourceRefs.map(ref),
          ...(candidate.targetRecordId === undefined ? {} : { targetRecordId: String(recordId(candidate.targetRecordId)) }),
        })),
        exclusions: before.exclusions.map(exclusion => ({ ...exclusion, sourceRefs: exclusion.sourceRefs.map(ref) })),
        unexaminedSourceRefs: [],
      }, warn)
      if (appended === undefined) throw new Error('reused write candidates could not be appended')
      counts.writes += 1
      continue
    }
    if (event.type === 'continuum/memory-record') {
      const before = event.data
      if (before.operation !== 'create' || before.record.revision !== 1 || before.record.status !== 'active'
        || before.record.supersedes !== undefined || before.writeId === undefined || before.origin === undefined
        || before.attemptId === undefined) {
        throw new TypeError('only settled active record creates can be rebound')
      }
      const old = before.record
      const mappedSources = old.sourceRefs.map(ref)
      const [firstSource, ...remainingSources] = mappedSources
      if (firstSource === undefined) throw new TypeError('reused record has no source')
      const sourceRefs: NewMemoryRecord['sourceRefs'] = [firstSource, ...remainingSources]
      const draft: NewMemoryRecord = {
        id: recordId(old.id), kind: old.kind, scope: baseScope, content: old.content,
        sourceRefs,
        ...(old.attachmentDerivations === undefined ? {} : {
          attachmentDerivations: old.attachmentDerivations.map(item => ({ ...item, source: ref(item.source) })),
        }),
        ...(old.sourceTimes === undefined ? {} : {
          sourceTimes: old.sourceTimes.map(item => ({ ...item, source: ref(item.source) })),
        }),
      }
      const placed = place(draft, before.origin, memoryPublication(old))
      const current: MemoryRecord = { ...placed, revision: 1, status: 'active' }
      const appended = appendMemoryRecordEvent(session, 'create', current, undefined, {
        writeId: writeId(before.writeId), origin: before.origin, attemptId: attemptId(before.attemptId),
      })
      records.set(old.id, current)
      recordEvents.set(Number(event.seq), appended.seq)
      counts.records += 1
      continue
    }
    if (event.type === 'continuum/memory-index') {
      const before = event.data
      if (before.writeId === undefined || before.origin === undefined) {
        throw new TypeError('reused classification lacks its settled write identity')
      }
      const record = records.get(before.entry.id)
      if (record === undefined) throw new TypeError('reused classification precedes its current record')
      const appended = appendMemoryIndexEvent(session, {
        ...before.entry, id: record.id, scope: record.scope, source: ref(before.entry.source),
      }, before.admission, {
        writeId: writeId(before.writeId), origin: before.origin,
        ...(before.attemptId === undefined ? {} : { attemptId: attemptId(before.attemptId) }),
      })
      classificationEvents.set(Number(event.seq), appended.seq)
      counts.classifications += 1
      continue
    }
    if (event.type !== 'continuum/memory-write-result') continue
    const before = event.data
    const { nativeWriteDecisionRef: _oldDecision, ...settled } = before
    if (before.partialFailures.length > 0 || before.missingEvidence.length > 0) {
      throw new TypeError('reused write result is not fully settled')
    }
    const recordRef = (value: MemoryRecordRefFact): MemoryRecordRefFact => ({
      ...value,
      recordId: String(recordId(value.recordId)),
      ...(value.recordSessionId === undefined ? {} : { recordSessionId: String(session.id) }),
      ...(value.recordEventSeq === undefined ? {} : {
        recordEventSeq: recordEvents.get(Number(value.recordEventSeq)) ?? (() => {
          throw new TypeError('reused record result reference is missing')
        })(),
      }),
    })
    const appended = appendMemoryWriteResultEvent(session, {
      ...settled,
      writeId: writeId(before.writeId),
      ...(before.triggerRef === undefined ? {} : { triggerRef: trigger(before.triggerRef) }),
      candidateResults: before.candidateResults.map(result => ({
        ...result,
        candidateId: String(recordId(result.candidateId)),
        ...(result.record === undefined ? {} : { record: recordRef(result.record) }),
        ...(result.attemptId === undefined ? {} : { attemptId: attemptId(result.attemptId) }),
      })),
      attemptResults: before.attemptResults.map(result => ({
        ...result,
        proposedRecordId: String(recordId(result.proposedRecordId)),
        ...(result.candidateId === undefined ? {} : { candidateId: String(recordId(result.candidateId)) }),
        attemptId: attemptId(result.attemptId),
        indexStatus: result.appendStatus === 'accepted' ? (hybrid ? 'queued' : 'observed') : result.indexStatus,
        ...(result.recordEventRef === undefined ? {} : {
          recordEventRef: {
            sessionId: session.id,
            seq: recordEvents.get(Number(result.recordEventRef.seq)) ?? (() => {
              throw new TypeError('reused attempt record reference is missing')
            })(),
          },
        }),
      })),
      recordEventRefs: before.recordEventRefs.map(item => ({
        sessionId: session.id,
        seq: recordEvents.get(Number(item.seq)) ?? (() => {
          throw new TypeError('reused result record event is missing')
        })(),
      })),
      indexEventRefs: before.indexEventRefs.filter(item => item.kind === 'l1').map(item => ({
        sessionId: session.id,
        seq: classificationEvents.get(Number(item.seq)) ?? (() => {
          throw new TypeError('reused result classification event is missing')
        })(),
        kind: item.kind,
      })),
    }, warn)
    if (appended === undefined) throw new Error('reused write result could not be appended')
    counts.candidateResults += before.candidateResults.length
  }
  return counts
}
