import { expect, it } from 'vitest'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { historicalRecords, knownThrough } from '../src/conflict-cutoff.ts'
import { MemoryId, type MemoryRecord } from '../src/records.ts'

const owner = SessionId('source')
function record(value: string, sessionId = owner): MemoryRecord {
  const source = { sessionId, eventSeq: SessionSeq(7) }
  return { id: MemoryId('cutoff'), scope: 'workspace', status: 'active', revision: 1, kind: 'fact', content: 'Original',
    sourceRefs: [source], sourceTimes: [{ source, sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: 0,
      statementTime: { raw: value.replace('T', ' '), value, granularity: 'session', zone: 'unspecified', precision: value.length === 10 ? 'day' : 'minute' } }] }
}

it('does not infer a knowledge cutoff from the date of an event or accept a malformed cutoff', () => {
  expect(knownThrough('When did the move occur in August?')).toBeUndefined()
  expect(knownThrough('截至 2023/08/11 00:01，知道什么？')).toBe('2023-08-11T00:01')
  expect(knownThrough('As of 2024-02-29?')).toBe('2024-02-29')
  for (const text of ['by then', 'as of 2023-02-29', 'as of 2024-02-29T20:10Z', 'as of 2024-02-29 26:03', '截至 2024-01-01 00:00:00']) {
    expect(knownThrough(text)).toBeNull()
  }
})

it('requires matching original scope and sufficient time precision for every historical source', () => {
  const earlier = record('2023-08-10')
  const at = record('2023-08-11T08:30')
  const records = [earlier, at, record('2023-08-11'), record('2023-08-11T08:31'), record('2023-02-31'),
    record('2023-08-10', SessionId('another')), { ...earlier, status: 'deactivated' as const }, { ...earlier, sourceTimes: [] }]
  expect(historicalRecords(records, owner, '2023-08-11T08:30')).toEqual([earlier, at])
})
