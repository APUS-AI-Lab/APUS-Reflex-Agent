import { describe, expect, it } from 'vitest'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { memorySources } from '../src/memory-sources.ts'
import {
  appendMemoryIndexEvent,
  appendMemoryRecordEvent,
  appendMemoryWriteCandidatesEvent,
  appendMemoryWriteResultEvent,
} from '../src/persistence.ts'
import { MemoryId, type MemoryRecord } from '../src/records.ts'
import { appendReusedReplayEvidence } from '../src/replay-reuse.ts'

const oldId = SessionId('old-replay')
const newId = SessionId('new-replay')
const oldScope = 'continuum-v1:context:session:old'
const newScope = 'continuum-v1:context:session:new'
const warn = (message: string) => { throw new Error(message) }

function sourceFixture(complete = true) {
  const session = Session.create(oldId)
  const user = session.append('user/message', createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text: 'The deployment is on Friday.' }],
  }), { surfaceOp: 'append' })
  const id = MemoryId(`${String(oldId)}:${String(user.seq)}`)
  const triggerRef = { sessionId: oldId, eventSeq: user.seq, eventType: 'user/message' }
  const candidate = {
    candidateId: String(id), sourceRefs: [{ sessionId: oldId, eventSeq: user.seq }],
    normalization: {
      textBlocksOnly: true as const, joinSeparator: '\n' as const, trim: true as const,
      sourceChars: 27, candidateChars: 27, truncated: false as const,
    },
    targetRecordId: String(id),
  }
  appendMemoryWriteCandidatesEvent(session, {
    version: 1, writeId: 'old-write', origin: 'user-message', status: 'candidates_ready', triggerRef,
    window: { kind: 'user-message', messageSeq: user.seq }, candidates: [candidate], exclusions: [],
    coverage: { sourceWindowComplete: complete, candidateListComplete: true, missingEvidence: [] },
  }, warn)
  const record: MemoryRecord = {
    id, revision: 1, kind: 'fact', scope: oldScope, content: 'The deployment is on Friday.',
    sourceRefs: [{ sessionId: oldId, eventSeq: user.seq }], status: 'active',
  }
  const recordEvent = appendMemoryRecordEvent(session, 'create', record, undefined, {
    writeId: 'old-write', origin: 'user-message', attemptId: 'old-attempt',
  })
  const indexEvent = appendMemoryIndexEvent(session, {
    id, scope: oldScope, source: { sessionId: oldId, eventSeq: user.seq },
    revision: 1, taxonomy: { version: 'taxonomy-v1', sha256: '1'.repeat(64) }, tags: ['schedule'],
  }, { source: 'user-message', tagSource: 'reflex' }, {
    writeId: 'old-write', origin: 'user-message', attemptId: 'old-attempt',
  })
  const rebuilt = session.append('continuum/memory-index-rebuilt', {
    scope: 'bounded', indexedRecords: 1, pendingRecords: 0, consumed: 1,
    appliedRecords: [{ recordId: id, revision: 1 }], startedAt: 1, endedAt: 2,
  })
  appendMemoryWriteResultEvent(session, {
    version: 1, writeId: 'old-write', origin: 'user-message', triggerRef,
    candidateResults: [{
      candidateId: String(id), status: 'record_accepted', attemptId: 'old-attempt',
      record: { recordId: String(id), revision: 1 },
    }],
    attemptResults: [{
      attemptId: 'old-attempt', proposedRecordId: String(id), candidateId: String(id), origin: 'user-message',
      storeStatus: 'created', appendStatus: 'accepted', indexStatus: 'observed', l1Status: 'added',
      recordEventRef: { sessionId: oldId, seq: recordEvent.seq },
    }],
    recordEventRefs: [{ sessionId: oldId, seq: recordEvent.seq }],
    indexEventRefs: [
      { sessionId: oldId, seq: indexEvent.seq, kind: 'l1' },
      { sessionId: oldId, seq: rebuilt.seq, kind: 'lexical' },
    ],
    partialFailures: [], missingEvidence: [],
  }, warn)
  return { session, user, recordEvent, indexEvent, rebuilt }
}

function rebind(complete = true) {
  const old = sourceFixture(complete)
  const target = Session.create(newId)
  const user = target.append('user/message', createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text: 'The deployment is on Friday.' }],
  }), { surfaceOp: 'append' })
  // oxlint-disable-next-line typescript/no-deprecated -- The fixture supplies the exact old native prefix.
  const sourceEvents = old.session.snapshotEvents()
  const counts = appendReusedReplayEvidence({
    session: target, sourceSessionId: oldId, sourceEvents,
    sourceSeqs: [[old.user.seq, user.seq]], baseScope: 'workspace', hybrid: true,
    place: record => ({ ...record, scope: newScope }), warn,
  })
  return { old, target, user, sourceEvents, counts }
}

describe('settled replay evidence rebinding', () => {
  it('uses current source identities and scopes without copying old index confirmations', () => {
    const { target, user, counts } = rebind()
    expect(counts).toEqual({ writes: 1, records: 1, classifications: 1, candidateResults: 1 })
    const classifications: unknown[] = []
    const store = memorySources(target).restore(newId, (entry) => { classifications.push(entry) })
    const current = store.get(MemoryId(`${String(newId)}:${String(user.seq)}`))
    expect(current).toMatchObject({ scope: newScope, revision: 1, status: 'active' })
    expect(current?.sourceRefs).toEqual([{ sessionId: newId, eventSeq: user.seq }])
    expect(classifications).toHaveLength(1)
    // oxlint-disable-next-line typescript/no-deprecated -- Inspect the actual new native events and their references.
    const events = target.snapshotEvents()
    expect(events.some(event => event.type === 'continuum/memory-index-rebuilt')).toBe(false)
    const result = events.find(event => event.type === 'continuum/memory-write-result')
    expect(result?.type).toBe('continuum/memory-write-result')
    if (result?.type !== 'continuum/memory-write-result') return
    expect(result.data.writeId).not.toBe('old-write')
    expect(result.data.indexEventRefs).toHaveLength(1)
    expect(result.data.indexEventRefs[0]?.kind).toBe('l1')
    const actualIndex = events.find(event => event.type === 'continuum/memory-index')
    expect(actualIndex?.type).toBe('continuum/memory-index')
    if (actualIndex?.type === 'continuum/memory-index') {
      expect(result.data.indexEventRefs).toEqual([{ sessionId: newId, seq: actualIndex.seq, kind: 'l1' }])
    }
    expect(result.data.attemptResults[0]?.indexStatus).toBe('queued')
    const record = events.find(event => event.type === 'continuum/memory-record')
    expect(record?.type).toBe('continuum/memory-record')
    if (record?.type === 'continuum/memory-record') {
      expect(result.data.recordEventRefs).toEqual([{ sessionId: newId, seq: record.seq }])
    }
  })

  it('rejects incomplete coverage before appending a new admission', () => {
    expect(() => rebind(false)).toThrow('complete user or execution coverage')
  })

  it('rejects a source reference outside the verified old-to-new mapping', () => {
    const old = sourceFixture()
    const target = Session.create(newId)
    // oxlint-disable-next-line typescript/no-deprecated -- Supply the old prefix without its required sequence mapping.
    const sourceEvents = old.session.snapshotEvents()
    expect(() => appendReusedReplayEvidence({
      session: target, sourceSessionId: oldId, sourceEvents, sourceSeqs: [], baseScope: 'workspace', hybrid: true,
      place: record => record, warn,
    })).toThrow('outside the verified prefix')
  })
})
