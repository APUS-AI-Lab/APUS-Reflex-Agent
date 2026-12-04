import { describe, expect, it } from 'vitest'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import {
  buildHistorySeed,
  importContinuumHistory,
  type StandardHistoryMessage,
} from '../src/history.ts'

const history: StandardHistoryMessage[] = [
  { role: 'user', content: 'My brother is 28.' },
  { role: 'assistant', content: 'I will remember that.' },
  { role: 'user', content: 'How old is my brother?' },
]

function textOf(session: Session): string {
  return session.deriveMessages().flatMap(message => message.content)
    .map(block => block.type === 'text' ? block.text : '').join('\n')
}

describe('standard history import', () => {
  it('seeds the native control path with the same roles and order', () => {
    const session = Session.create(SessionId('control-history'), buildHistorySeed(history))
    expect(session.deriveMessages().map(message => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(textOf(session)).toContain('My brother is 28.')
    expect(textOf(session)).toContain('How old is my brother?')
  })

  it('writes real source-backed records and removes raw history from the current surface', () => {
    const session = Session.create(SessionId('memory-history'), buildHistorySeed(history))
    const records: { content: string; sourceRefs: readonly { eventSeq: unknown }[] }[] = []
    const ids = importContinuumHistory(session, history, (record) => {
      records.push(record)
      return record.id
    })

    expect(ids).toHaveLength(3)
    expect(records.map(record => record.content)).toEqual([
      'user: My brother is 28.',
      'assistant: I will remember that.',
      'user: How old is my brother?',
    ])
    for (const record of records) {
      expect(record.sourceRefs).toHaveLength(1)
      expect(session.eventAt(record.sourceRefs[0]!.eventSeq as never)).toBeDefined()
    }
    expect(textOf(session)).not.toContain('My brother is 28.')
    expect(textOf(session)).toContain('历史已导入 Continuum')
  })

  it('rejects unsupported roles before writing any memory', () => {
    const session = Session.create(SessionId('invalid-history'))
    let writes = 0
    expect(() => importContinuumHistory(session, [
      { role: 'system', content: 'not a user/assistant history message' },
    ] as unknown as StandardHistoryMessage[], () => {
      writes += 1
      return 'unused'
    })).toThrow(/role/)
    expect(writes).toBe(0)
  })

  it('keeps an empty historical message in order without creating a memory record', () => {
    const withEmpty = [
      { role: 'user' as const, content: 'Session Date: 2023/05/20\nhello' },
      { role: 'assistant' as const, content: '' },
      { role: 'user' as const, content: 'How are you?' },
    ]
    const session = Session.create(SessionId('empty-history'), buildHistorySeed(withEmpty))
    const records: { content: string }[] = []
    const ids = importContinuumHistory(session, withEmpty, (record) => {
      records.push(record)
      return record.id
    })
    expect(ids).toHaveLength(2)
    expect(records.map(record => record.content)).toEqual([
      'user: Session Date: 2023/05/20\nhello', 'user: How are you?',
    ])
  })

  it('refuses to hide history when the record was written but its index was not confirmed', () => {
    const session = Session.create(SessionId('unindexed-history'), buildHistorySeed(history))
    expect(() => importContinuumHistory(
      session,
      history,
      record => ({ record, indexStatus: 'unverifiable' }),
      record => (record as { indexStatus: string }).indexStatus === 'observed',
    )).toThrow(/index/)
    expect(textOf(session)).toContain('My brother is 28.')
  })
})
