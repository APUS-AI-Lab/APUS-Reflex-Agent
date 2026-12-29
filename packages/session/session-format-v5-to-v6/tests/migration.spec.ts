import { describe, expect, it } from 'vitest'
import { SessionFormatEventCollector } from '@deepseek-ai/dsh-session-format'
import type { SessionFormatEvent, SessionFormatHeader } from '@deepseek-ai/dsh-session-format'
import { releasedV5SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v4-to-v5'
import { assertReleasedV6Header, releasedV6SessionFormatCodec, restoreReleasedV6Artifact, sessionFormatV5ToV6 } from '../src/index.ts'

const header: SessionFormatHeader = { version: 5, id: 'identity', createdAt: 1, isSeeded: false, delegationDepth: 0 }
const fact: SessionFormatEvent = { type: 'feedback/record', seq: 0, time: 2, data: { text: 'retained' } }
const seed: SessionFormatEvent = { type: 'session/end-seed', seq: 1, time: 3, data: { inherited: true } }
const memoryIndex: SessionFormatEvent = { type: 'continuum/memory-index', seq: 1, time: 3,
  data: { admission: { source: 'user-message', tagSource: 'reflex' }, entry: { id: 'a', scope: 's', source: { eventSeq: 0, sessionId: 's' }, tags: [] }, operation: 'add' } }
const recallFacts: SessionFormatEvent = { type: 'continuum/recall-facts', seq: 1, time: 3,
  data: { retrievalPolicy: { candidatePool: 'hybrid', routeId: 'exact', index: 'semantic' } } }

function stage(sourceHeader = header, sourceInheritedEventCount?: number) {
  return sessionFormatV5ToV6.createStage({
    sourceHeader, targetHeader: sessionFormatV5ToV6.migrateHeader(sourceHeader),
    sourceInheritedEventCount, sourceKind: 'decoded',
  })
}

function migrate(events: readonly SessionFormatEvent[], sourceHeader = header, cut?: number) {
  const current = stage(sourceHeader, cut)
  const output = new SessionFormatEventCollector()
  for (const event of events) current.transformEvent(event, output)
  return { events: output.values, cut: current.finish(output) }
}

describe('V5 to V6 header promotion', () => {
  it('changes only the header version and retains events, payloads, and coordinates', () => {
    const rows = [fact, memoryIndex, recallFacts]
    const before = JSON.stringify({ header, rows })
    expect(sessionFormatV5ToV6.migrateHeader(header)).toEqual({ ...header, version: 6 })
    expect(migrate(rows)).toEqual({ events: rows, cut: 0 })
    expect(migrate(rows).events[0]).toBe(fact)
    expect(migrate(rows).events[1]).toBe(memoryIndex)
    expect(migrate(rows).events[2]).toBe(recallFacts)
    expect(JSON.stringify({ header, rows })).toBe(before)
    expect(stage().headerInheritedEventCount).toBe(0)
    expect(migrate([])).toEqual({ events: [], cut: 0 })
  })

  it('preserves compact runs without expanding them', () => {
    const current = stage()
    const output = new SessionFormatEventCollector()
    const run = { runType: 'identity', eventCount: 1, firstSeq: 0, *expand() { yield fact } }
    current.transformRun(run, output)
    expect(current.finish(output)).toBe(0)
    expect(output.values).toEqual([fact])
  })

  it('keeps two concurrent stages independent', () => {
    const inherited = stage({ ...header, isSeeded: true, parentSession: 'ancestor' }, 1)
    const local = stage()
    const a = new SessionFormatEventCollector()
    const b = new SessionFormatEventCollector()
    inherited.transformEvent(fact, a)
    local.transformEvent(fact, b)
    expect(inherited.finish(a)).toBe(1)
    expect(local.finish(b)).toBe(0)
  })

  it('derives a seeded inherited cut from the last inherited end-seed marker', () => {
    const unknown = stage({ ...header, isSeeded: true }, undefined)
    const output = new SessionFormatEventCollector()
    unknown.transformEvent(fact, output)
    unknown.transformEvent(seed, output)
    expect(unknown.finish(output)).toBe(1)
    const missing = stage({ ...header, isSeeded: true }, undefined)
    const empty = new SessionFormatEventCollector()
    missing.transformEvent(fact, empty)
    expect(() => missing.finish(empty)).toThrow('inherited event count')
  })

  it('refuses an unseeded artifact that carries an inherited end-seed marker', () => {
    const current = stage()
    const output = new SessionFormatEventCollector()
    expect(() => { current.transformEvent(seed, output) }).toThrow('unseeded format v5')
  })

  it('refuses a supplied source cut that disagrees with the marker-derived cut', () => {
    expect(() => migrate([fact, seed], { ...header, isSeeded: true }, 0)).toThrow('disagrees')
  })

  it('restores the same artifact deterministically when repeated', () => {
    const artifact = { header: { ...header, version: 6 }, inheritedEventCount: 0, events: [fact] }
    const known = new Set(['feedback/record'])
    expect(restoreReleasedV6Artifact(artifact, known)).toBe(artifact)
    expect(restoreReleasedV6Artifact(artifact, known)).toBe(artifact)
  })

  it('keeps the released V5 codec and validation available for the source generation', () => {
    expect(releasedV5SessionFormatCodec.version).toBe(5)
    expect(releasedV5SessionFormatCodec.decodeHeader({ type: 'session', ...header })).toEqual(header)
  })
})

describe('V6 physical framing', () => {
  it('reuses released V5 framing and round trips native V6 rows', () => {
    expect(releasedV6SessionFormatCodec.version).toBe(6)
    const physical = releasedV6SessionFormatCodec.encodeHeader({ ...header, version: 6 }, 0)
    expect(physical).toEqual({ type: 'session', ...header, version: 6 })
    expect(releasedV6SessionFormatCodec.decodeHeader(physical)).toEqual({ ...header, version: 6 })
    const decoder = releasedV6SessionFormatCodec.createDecoder(physical, 'strict')
    const output = new SessionFormatEventCollector()
    decoder.decodeRow(releasedV6SessionFormatCodec.encodeEvent(fact), output)
    expect(decoder.finish(output)).toBe(0)
    expect(output.values).toEqual([fact])
    expect(releasedV5SessionFormatCodec.encodeEvent(fact)).toEqual(releasedV6SessionFormatCodec.encodeEvent(fact))
  })

  it('rejects mismatched versions on both the logical header and the physical record', () => {
    expect(() => { assertReleasedV6Header({ ...header, version: 5 }) }).toThrow('v6 header')
    expect(() => releasedV6SessionFormatCodec.decodeHeader({ type: 'session', ...header, version: 5 })).toThrow('v6 physical')
    expect(() => releasedV6SessionFormatCodec.createDecoder({ ...header, version: 5 }, 'strict')).toThrow('v6 physical')
  })

  it('rejects an unexpected logical header field', () => {
    expect(() => { assertReleasedV6Header({ ...header, version: 6, extra: true }) }).toThrow('unexpected field extra')
  })
})

describe('V6 restoration', () => {
  const types = new Set(['feedback/record', 'session/end-seed', 'continuum/memory-index', 'continuum/recall-facts'])

  it('accepts the V6 multi-route recall payload shape unchanged', () => {
    const artifact = { header: { ...header, version: 6 }, inheritedEventCount: 0, events: [fact, recallFacts] }
    expect(restoreReleasedV6Artifact(artifact, types)).toBe(artifact)
  })

  it('refuses unknown required events and sparse coordinates while keeping ignorable payloads opaque', () => {
    const artifact = { header: { ...header, version: 6 }, inheritedEventCount: 0, events: [fact] }
    expect(() => restoreReleasedV6Artifact({ ...artifact, events: [{ ...fact, type: 'external/required' }] }, types)).toThrow('unknown event type')
    const opaque = { ...fact, type: 'external/ignorable', ignorable: true as const }
    expect(restoreReleasedV6Artifact({ ...artifact, events: [opaque] }, types).events).toEqual([opaque])
    expect(() => restoreReleasedV6Artifact({ ...artifact, events: [{ ...fact, seq: 2 }] }, types)).toThrow('dense')
  })

  it('enforces the inherited cut against the last inherited end-seed marker', () => {
    const seeded = { ...header, version: 6, isSeeded: true, parentSession: 'ancestor' }
    const artifact = { header: seeded, inheritedEventCount: 1, events: [{ ...fact, seq: 0 }, seed] }
    expect(restoreReleasedV6Artifact(artifact, types)).toBe(artifact)
    expect(() => restoreReleasedV6Artifact({ ...artifact, inheritedEventCount: 0 }, types)).toThrow('marker')
    expect(() => restoreReleasedV6Artifact({ header: { ...header, version: 6 }, inheritedEventCount: 0, events: [{ ...fact, seq: 0 }, { ...seed, seq: 1 }] }, types)).toThrow('inherited end-seed')
  })

  it('applies current-generation delivery ownership to V6 markers', () => {
    const delivery = (version: number, sessionId: string): SessionFormatEvent => ({
      type: 'session-log-deepseek/delivery-accepted', seq: 1, time: 3,
      data: { sessionId, throughSeq: 0, sessionFormatVersion: version },
    })
    const artifact = { header: { ...header, version: 6 }, inheritedEventCount: 0, events: [fact, delivery(6, header.id)] }
    const known = new Set([...types, 'session-log-deepseek/delivery-accepted'])
    expect(restoreReleasedV6Artifact(artifact, known)).toBe(artifact)
    expect(() => restoreReleasedV6Artifact({ ...artifact, events: [fact, delivery(6, 'foreign')] }, known)).toThrow('wrong Session')
    expect(restoreReleasedV6Artifact({ ...artifact, events: [fact, delivery(5, 'foreign')] }, known).events).toHaveLength(2)
  })
})
