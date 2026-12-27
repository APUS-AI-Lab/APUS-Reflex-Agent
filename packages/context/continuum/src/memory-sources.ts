/** Session facts needed to verify memory records and their original messages. */
import { deriveEventMessage, SessionLogOffset, type Session, type SessionEvent, type SessionId, type SessionSeq } from '@deepseek-ai/dsh-session'
import { foldMemoryRecordEvents, type MemoryIndexEntry } from './persistence.ts'
import { MemoryRecordStore } from './records.ts'

/** Only original human, model and tool messages can support a hybrid record.
 * @param event - Committed or restored source event.
 * @returns Whether the original message may identify an indexed fact.
 */
export function isIndexableSourceEvent(event: SessionEvent): boolean {
  if (event.type === 'user/message') return event.data.source.kind === 'user'
  if (event.type === 'assistant/message') return event.data.interrupted !== true && Object.is(event.data.message.source.kind, 'model')
  if (event.type === 'tool/result') return Object.is(event.data.message.source.kind, 'tool')
  return false
}

interface Step {
  readonly turn: number
  readonly step: number
}

class MemorySources {
  private readonly changes: SessionEvent[] = []
  private opened: Step | undefined
  readonly readable = new Set<number>()
  readonly users = new Map<SessionSeq, SessionEvent<'user/message'>>()
  readonly positions = new Map<SessionSeq, { time: number; opened?: Step }>()
  replay = false
  next = 0

  observe(event: SessionEvent): void {
    if (event.seq !== this.next) return
    if (event.type.startsWith('debug/history-replay')) this.replay = true
    if (event.type === 'step/start') this.opened = { turn: event.data.turn, step: event.data.step }
    if (event.type === 'step/end') this.opened = undefined
    if (event.type === 'user/message') this.users.set(event.seq, event)
    const message = deriveEventMessage(event)
    if (message && message.role !== 'system' && message.role !== 'developer') this.readable.add(event.seq)
    if (isIndexableSourceEvent(event)) {
      this.positions.set(event.seq, { time: event.time, ...(this.opened && { opened: this.opened }) })
    }
    // Older index-only records need the original human text during restoration.
    if (event.type === 'continuum/memory-index' || event.type === 'continuum/memory-record'
      || (event.type === 'user/message' && event.data.source.kind === 'user')) this.changes.push(event)
    this.next++
  }

  restore(id: SessionId, classify?: (entry: MemoryIndexEntry) => void): MemoryRecordStore {
    return foldMemoryRecordEvents(this.changes, new MemoryRecordStore(), undefined, id, classify)
  }
}

const projections = new WeakMap<Session, MemorySources>()

/** Advance an initialized projection after a committed append.
 * @param session - Owner of the appended event.
 * @param event - Event delivered by the Session after commit.
 */
export function observeMemorySource(session: Session, event: SessionEvent): void {
  const state = projections.get(session)
  if (state && session.containsEvent(event)) state.observe(event)
}

/** Restore memory facts for seeds and appends made while the Session had no observer.
 * @param session - Session whose original messages support the records.
 * @returns The Session's memory facts, without unrelated log entries.
 */
export function memorySources(session: Session): MemorySources {
  let state = projections.get(session)
  if (!state) {
    state = new MemorySources()
    projections.set(session, state)
  }
  if (state.next < session.seq) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const events = session.snapshotEvents(SessionLogOffset(state.next))
    for (const event of events) state.observe(event)
  }
  return state
}
