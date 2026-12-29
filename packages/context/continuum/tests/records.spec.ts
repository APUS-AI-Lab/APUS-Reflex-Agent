import { describe, expect, it } from 'vitest'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import { MemoryId, MemoryRecordError, MemoryRecordStore, type MemoryAttachmentDerivation, type NewMemoryRecord } from '../src/index.ts'

const source = { sessionId: SessionId('session-1'), eventSeq: SessionSeq(4) }

function record(id: string): NewMemoryRecord {
  return { id: MemoryId(id), kind: 'fact' as const, scope: '/project', content: 'keep amount 731.25', sourceRefs: [source] }
}

describe('MemoryRecordStore', () => {
  it('creates immutable revision-one records with source references', () => {
    const store = new MemoryRecordStore()
    const created = store.create(record('invoice'))
    expect(created).toMatchObject({ revision: 1, status: 'active', sourceRefs: [source] })
    expect(Object.isFrozen(created)).toBe(true)
    expect(Object.isFrozen(created.sourceRefs)).toBe(true)
    expect(store.get(created.id)).toEqual(created)
  })

  it('freezes caller-supplied attachment evidence and retains it on the retired record', () => {
    const store = new MemoryRecordStore()
    const evidence: MemoryAttachmentDerivation = {
      source: { ...source }, attachmentId: brandString<MemoryAttachmentDerivation['attachmentId']>(`sha256:${'1'.repeat(64)}`),
      mediaType: 'image/png', bytes: 12, sha256: '1'.repeat(64), text: 'Extracted invoice total: 731.25.',
      producer: { tool: 'extractor', version: '1' }, generatedAt: 10,
      verification: { status: 'verified', checkedAt: 9 },
    }
    for (const invalid of [
      { ...evidence, source: { ...source, eventSeq: SessionSeq(99) } },
      { ...evidence, sha256: '3'.repeat(64) },
      { ...evidence, text: ' ' },
    ]) {
      expect(() => store.create({ ...record('invalid'), attachmentDerivations: [invalid] })).toThrow(TypeError)
      expect(store.get(MemoryId('invalid'))).toBeUndefined()
    }
    const original = store.create({ ...record('image'), attachmentDerivations: [evidence] })
    expect(original.attachmentDerivations).toEqual([evidence])
    expect(Object.isFrozen(original.attachmentDerivations)).toBe(true)
    const saved = original.attachmentDerivations?.[0]
    expect(Object.isFrozen(saved?.source)).toBe(true)
    expect(Object.isFrozen(saved?.producer)).toBe(true)
    expect(Object.isFrozen(saved?.verification)).toBe(true)
    expect(Reflect.set(evidence.producer, 'version', 'changed')).toBe(true)
    expect(saved?.producer.version).toBe('1')
    const corrected = store.supersede(original.id, 1, record('text-only'))
    expect(corrected).not.toHaveProperty('attachmentDerivations')
    expect(store.get(original.id)?.attachmentDerivations?.[0]?.text).toBe('Extracted invoice total: 731.25.')
  })

  it('supersedes only the revision the caller observed', () => {
    const store = new MemoryRecordStore()
    const first = store.create(record('invoice'))
    const second = store.supersede(first.id, 1, record('invoice-v2'))
    expect(second).toMatchObject({ revision: 1, status: 'active', supersedes: first.id })
    expect(store.get(first.id)).toMatchObject({ revision: 2, status: 'superseded' })
    expect(() => store.supersede(first.id, 1, record('stale'))).toThrow(
      expect.objectContaining({ code: 'MEMORY_REVISION_CONFLICT' }),
    )
  })

  it('deactivates without deleting the source-backed record', () => {
    const store = new MemoryRecordStore()
    const first = store.create(record('invoice'))
    const disabled = store.deactivate(first.id, 1)
    expect(disabled).toMatchObject({ revision: 2, status: 'deactivated' })
    expect(store.get(first.id)?.sourceRefs).toEqual([source])
    expect(() => store.deactivate(first.id, 2)).toThrow(
      expect.objectContaining({ code: 'MEMORY_INACTIVE' }),
    )
  })

  it('rejects duplicate, missing and invalid revisions with stable errors', () => {
    const store = new MemoryRecordStore()
    const first = store.create(record('invoice'))
    expect(() => store.create(record('invoice'))).toThrow(
      expect.objectContaining({ code: 'MEMORY_REVISION_CONFLICT' }),
    )
    expect(() => store.deactivate(MemoryId('missing'), 1)).toThrow(
      expect.objectContaining({ code: 'MEMORY_NOT_FOUND' }),
    )
    expect(() => store.deactivate(first.id, 0)).toThrow(MemoryRecordError)
  })

  it('detaches and freezes source objects without freezing caller inputs', () => {
    const store = new MemoryRecordStore()
    const refs: NewMemoryRecord['sourceRefs'] = [
      { ...source }, { sessionId: SessionId('second'), eventSeq: SessionSeq(7) },
    ]
    const input = { ...record('invoice'), sourceRefs: refs }
    const saved = store.create(input)
    expect(saved.sourceRefs).toEqual(refs)
    expect(Object.isFrozen(refs[0])).toBe(false)
    Reflect.set(refs[0], 'eventSeq', SessionSeq(9))
    expect(saved.sourceRefs[0].eventSeq).toBe(SessionSeq(4))
    for (const ref of saved.sourceRefs) expect(Object.isFrozen(ref)).toBe(true)
    expect(Reflect.set(saved.sourceRefs[0], 'eventSeq', SessionSeq(99))).toBe(false)
    expect(store.get(saved.id)?.sourceRefs[0].eventSeq).toBe(SessionSeq(4))
  })

  it('keeps old snapshots unchanged across correction and deactivation', () => {
    const store = new MemoryRecordStore()
    const first = store.create(record('a'))
    const before = store.snapshot()
    const next = store.supersede(first.id, first.revision, { ...record('b'), content: 'new amount 9.50' })
    store.deactivate(next.id, next.revision)
    expect(Object.isFrozen(before)).toBe(true)
    expect(before).toEqual([first])
    expect(first).toMatchObject({ status: 'active', revision: 1 })
    expect(next).toMatchObject({ status: 'active', revision: 1 })
    expect(store.snapshot().map(value => [value.id, value.status, value.revision])).toEqual([
      [first.id, 'superseded', 2], [next.id, 'deactivated', 2],
    ])
    expect(store.get(MemoryId('absent'))).toBeUndefined()
  })

  it.each(['same ID', 'existing ID', 'different scope'] as const)('rejects %s before changing either record', (kind) => {
    const store = new MemoryRecordStore()
    const previous = store.create(record('previous'))
    store.create(record('existing'))
    const before = store.snapshot()
    const replacement = kind === 'same ID'
      ? record('previous')
      : kind === 'existing ID' ? record('existing') : { ...record('new'), scope: '/another-project' }
    expect(() => store.supersede(previous.id, 1, replacement)).toThrow(
      expect.objectContaining({ code: kind === 'different scope' ? 'MEMORY_SCOPE_MISMATCH' : 'MEMORY_REVISION_CONFLICT' }),
    )
    expect(store.snapshot()).toEqual(before)
    expect(store.get(MemoryId('new'))).toBeUndefined()
  })

  it.each(['superseded', 'deactivated'] as const)('refuses new corrections to a %s record at its current revision', (status) => {
    const store = new MemoryRecordStore()
    const first = store.create(record('original'))
    if (status === 'superseded') store.supersede(first.id, 1, record('successor'))
    else store.deactivate(first.id, 1)
    const before = store.snapshot()
    expect(() => store.supersede(first.id, 2, record('unwanted'))).toThrow(
      expect.objectContaining({ code: 'MEMORY_INACTIVE' }),
    )
    expect(() => store.deactivate(first.id, 2)).toThrow(
      expect.objectContaining({ code: 'MEMORY_INACTIVE' }),
    )
    expect(store.snapshot()).toEqual(before)
  })

  it('does not reuse a retired ID and preserves the explicit correction chain', () => {
    const store = new MemoryRecordStore()
    const a = store.create(record('a'))
    const b = store.supersede(a.id, 1, record('b'))
    const c = store.supersede(b.id, 1, record('c'))
    expect(c.supersedes).toBe(b.id)
    expect(store.get(b.id)?.supersedes).toBe(a.id)
    const before = store.snapshot()
    expect(() => store.supersede(c.id, 1, record('a'))).toThrow(MemoryRecordError)
    expect(() => store.create(record('a'))).toThrow(MemoryRecordError)
    expect(store.snapshot()).toEqual(before)
  })

  it('rejects a missing predecessor without creating its replacement', () => {
    const store = new MemoryRecordStore()
    expect(() => store.supersede(MemoryId('missing'), 1, record('new'))).toThrow(
      expect.objectContaining({ code: 'MEMORY_NOT_FOUND' }),
    )
    expect(store.snapshot()).toEqual([])
  })

  it('rejects stale deactivation without changing the replacement', () => {
    const store = new MemoryRecordStore()
    const first = store.create(record('a'))
    store.supersede(first.id, 1, record('b'))
    const before = store.snapshot()
    expect(() => store.deactivate(first.id, 1)).toThrow(
      expect.objectContaining({ code: 'MEMORY_REVISION_CONFLICT' }),
    )
    expect(store.snapshot()).toEqual(before)
  })

  it('requires a nonempty identifier', () => {
    expect(() => MemoryId('')).toThrow(TypeError)
    expect(MemoryId('invoice')).toBe('invoice')
  })

  it('freezes per-source statement times and detaches them from caller inputs', () => {
    const store = new MemoryRecordStore()
    const second = { sessionId: SessionId('second'), eventSeq: SessionSeq(7) }
    const statementTime = { raw: '2026-12-18 09:30', value: '2026-12-18T09:30', precision: 'minute' as const, granularity: 'session' as const, zone: 'unspecified' as const }
    const sourceTimes = [
      { source: { ...source }, sourceSessionIndex: 0, messageIndex: 2, rawMessageIndex: 5, statementTime },
      { source: { ...second }, sourceSessionIndex: 1, messageIndex: 0, rawMessageIndex: 0, statementTime: null },
    ]
    const created = store.create({ ...record('timed'), sourceRefs: [source, second], sourceTimes })
    expect(created.sourceTimes).toEqual(sourceTimes)
    expect(Object.isFrozen(created.sourceTimes)).toBe(true)
    for (const entry of created.sourceTimes ?? []) {
      expect(Object.isFrozen(entry)).toBe(true)
      expect(Object.isFrozen(entry.source)).toBe(true)
      if (entry.statementTime !== null) expect(Object.isFrozen(entry.statementTime)).toBe(true)
    }
    expect(Object.isFrozen(statementTime)).toBe(false)
    expect(Reflect.set(statementTime, 'raw', 'changed')).toBe(true)
    expect(created.sourceTimes?.[0]?.statementTime?.raw).toBe('2026-12-18 09:30')
    expect(Reflect.set(created.sourceTimes?.[0]?.statementTime ?? {}, 'raw', 'changed')).toBe(false)

    const corrected = store.supersede(created.id, 1, { ...record('timed-v2'), sourceRefs: [source], sourceTimes: [sourceTimes[0]!] })
    expect(corrected.sourceTimes?.[0]?.statementTime?.raw).toBe('changed')
    expect(store.get(created.id)?.sourceTimes?.[0]?.statementTime?.raw).toBe('2026-12-18 09:30')
    expect(store.get(created.id)?.sourceTimes?.[1]?.statementTime).toBeNull()
    expect(store.get(created.id)?.sourceTimes).not.toBe(created.sourceTimes)
  })

  it('omits sourceTimes on records that do not supply it and accepts equal repeated source times', () => {
    const store = new MemoryRecordStore()
    const legacy = store.create(record('legacy'))
    expect(legacy).not.toHaveProperty('sourceTimes')
    const time = { raw: 'yesterday', precision: 'unknown' as const, granularity: 'session' as const, zone: 'unspecified' as const }
    const repeated = store.create({ ...record('repeated'), sourceTimes: [
      { source: { ...source }, sourceSessionIndex: 0, messageIndex: 1, rawMessageIndex: 1, statementTime: time },
      { source: { ...source }, sourceSessionIndex: 0, messageIndex: 3, rawMessageIndex: 4, statementTime: { ...time } },
    ] })
    expect(repeated.sourceTimes).toHaveLength(2)
  })

  it.each([
    ['unknown source', { source: { sessionId: SessionId('other'), eventSeq: SessionSeq(4) }, sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: 0, statementTime: null }],
    ['unknown event sequence', { source: { ...source, eventSeq: SessionSeq(99) }, sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: 0, statementTime: null }],
    ['negative session index', { source, sourceSessionIndex: -1, messageIndex: 0, rawMessageIndex: 0, statementTime: null }],
    ['fractional message index', { source, sourceSessionIndex: 0, messageIndex: 1.5, rawMessageIndex: 0, statementTime: null }],
    ['unsafe raw index', { source, sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: Number.MAX_SAFE_INTEGER + 1, statementTime: null }],
    ['unsupported precision', { source, sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: 0, statementTime: { raw: '9am', precision: 'second', granularity: 'session', zone: 'unspecified' } }],
    ['specified zone', { source, sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: 0, statementTime: { raw: '9am', precision: 'minute', granularity: 'session', zone: 'UTC' } }],
    ['message granularity', { source, sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: 0, statementTime: { raw: '9am', precision: 'minute', granularity: 'message', zone: 'unspecified' } }],
    ['blank raw text', { source, sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: 0, statementTime: { raw: '  ', precision: 'minute', granularity: 'session', zone: 'unspecified' } }],
    ['non-string value', { source, sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: 0, statementTime: { raw: '9am', value: 9, precision: 'minute', granularity: 'session', zone: 'unspecified' } }],
  ] as const)('rejects source time with %s before storing the record', (_label, entry) => {
    const store = new MemoryRecordStore()
    expect(() => store.create({ ...record('invalid'), sourceTimes: [entry as never] })).toThrow(TypeError)
    expect(store.get(MemoryId('invalid'))).toBeUndefined()
  })

  it('rejects two differing statement times for the same source', () => {
    const store = new MemoryRecordStore()
    const first = { source, sourceSessionIndex: 0, messageIndex: 1, rawMessageIndex: 1, statementTime: null }
    const second = { source: { ...source }, sourceSessionIndex: 0, messageIndex: 2, rawMessageIndex: 2, statementTime: { raw: 'today', precision: 'day' as const, granularity: 'session' as const, zone: 'unspecified' as const } }
    expect(() => store.create({ ...record('conflict'), sourceTimes: [first, second] })).toThrow(TypeError)
    expect(store.get(MemoryId('conflict'))).toBeUndefined()
  })
})
