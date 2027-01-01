import { expect, it } from 'vitest'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { MemoryId, MemoryRecordStore } from '../src/records.ts'
import { appendMemoryRecordEvent } from '../src/persistence.ts'
import { executionRecordContent, observeAssistantSources, recoverAssistantExcerpt } from '../src/source-excerpt.ts'

function admission(middle: string) {
  const session = Session.create(SessionId('owner'))
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const original = `Names and themes:\n${'🌿'.repeat(850)}\n${middle}\n${'🌿'.repeat(820)}`
  const assistant = session.append('assistant/message', {
    turn: 1, step: 1, stream: [],
    message: createAssistantMessage({ content: [{ type: 'text', text: ` ${original} ` }], source: { provider: 'fixture', model: 'history' } }),
  }, { surfaceOp: 'append' })
  const end = session.append('step/end', { turn: 1, step: 1 })
  const record = new MemoryRecordStore().create({
    id: MemoryId(`${session.id}:execution:${end.seq}:${assistant.seq}`), kind: 'fact', scope: 'workspace',
    sourceRefs: [{ sessionId: session.id, eventSeq: assistant.seq }], content: executionRecordContent(original),
  })
  appendMemoryRecordEvent(session, 'create', record, undefined, { origin: 'execution', writeId: 'write' })
  return { session, record, original }
}

it('recovers a numbered entry from the middle without rewriting the admitted record', () => {
  const { session, record, original } = admission('12. Silver pine\n13. Tropical garden')
  observeAssistantSources(session, session.snapshotEvents())
  const match = recoverAssistantExcerpt(session, record, 'What was the 12th theme?', 64)
  expect(match?.sourceLength).toBe(original.length)
  expect(match?.excerpt).toContain('12. Silver pine')
  expect(match?.record).toBe(record)
  expect(match?.excerpt).toBe(original.slice(match?.excerptStart, match?.excerptEnd))
  expect(record.content).not.toContain('Silver pine')
  expect(Buffer.byteLength(match?.excerpt ?? '')).toBeLessThanOrEqual(64)
})

it('uses a specific sentence inside a long paragraph, not the title or a repeated name', () => {
  const { session, record } = admission('In the garden the eastern gate is red. The garden gate to the west is blue.')
  observeAssistantSources(session, session.snapshotEvents())
  const match = recoverAssistantExcerpt(session, record, 'What color is the garden gate to the west?', 50)
  expect(match?.excerpt).toContain('The garden gate to the west is blue.')
  expect(recoverAssistantExcerpt(session, record, 'Do you remember my laptop?', 120)).toBeUndefined()
})

it('keeps a table header with the requested row or declines a partial quote', () => {
  const table = '| Team | Morning | Evening |\n| --- | --- | --- |\n| Alpha | Lyn | Tao |\n| Beta | Kit | Lou |'
  const { session, record } = admission(table)
  observeAssistantSources(session, session.snapshotEvents())
  const query = 'Which shift was Kit scheduled for on team Beta?'
  expect(recoverAssistantExcerpt(session, record, query, 110)?.excerpt).toContain(table)
  expect(recoverAssistantExcerpt(session, record, query, 32)).toBeUndefined()
})

it('does not recover before the creating write, for another session or after withdrawal', () => {
  const { session, record } = admission('12. Silver pine')
  const query = 'What was the 12th entry?'
  const events = session.snapshotEvents()
  observeAssistantSources(session, events.slice(0, -1))
  expect(recoverAssistantExcerpt(session, record, query, 100)).toBeUndefined()
  observeAssistantSources(session, events)
  expect(recoverAssistantExcerpt(session, record, query, 100)?.excerpt).toContain('Silver pine')
  expect(recoverAssistantExcerpt(session, { ...record, revision: 2 }, query, 100)).toBeUndefined()
  expect(recoverAssistantExcerpt(Session.create(session.id), record, query, 100)).toBeUndefined()
  appendMemoryRecordEvent(session, 'deactivate', { ...record, status: 'deactivated', revision: 2 }, record)
  observeAssistantSources(session, session.snapshotEvents())
  expect(recoverAssistantExcerpt(session, record, query, 100)).toBeUndefined()
})
