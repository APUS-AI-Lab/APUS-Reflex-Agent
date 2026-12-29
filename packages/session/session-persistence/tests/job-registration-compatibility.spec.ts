import { describe, expect, it, vi } from 'vitest'
import { SESSION_FORMAT_VERSION, Session, SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { validateStoredEvents } from '../src/index.ts'

vi.mock('@deepseek-ai/dsh-session', async (importOriginal) => {
  const current = await importOriginal<typeof import('@deepseek-ai/dsh-session')>()
  return {
    ...current,
    KNOWN_SESSION_EVENT_TYPES: new Set(
      [...current.KNOWN_SESSION_EVENT_TYPES].filter(type => type !== 'job/registered'),
    ),
  }
})

const registration = {
  type: 'job/registered',
  seq: SessionSeq(0),
  time: 1,
  data: { jobId: 'fixture-1', owner: 'older-reader', kind: 'fixture', label: 'Prepare a report' },
} as const

const sessionId = SessionId('older-reader')
const header = { id: sessionId, version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false } as const

describe('replaying job receipt without its event definition', () => {
  it('retains a marked registration without adding a model message', () => {
    const event = { ...registration, ignorable: true } as SessionEvent
    const session = Session.create(sessionId, validateStoredEvents(header, [event]))
    expect(session.eventAt(SessionSeq(0))).toEqual(event)
    expect(session.deriveMessages()).toEqual([])
  })

  it('does not silently skip an unmarked registration', () => {
    const event = { ...registration } as SessionEvent
    expect(() => validateStoredEvents(header, [event])).toThrow(/unknown to this harness/)
  })
})
