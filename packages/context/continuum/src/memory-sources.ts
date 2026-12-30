/** Session facts needed to verify memory records and their original messages. */
import { deriveEventMessage, SessionLogOffset, type Session, type SessionEvent, type SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import { foldMemoryRecordEvents, type MemoryIndexEntry } from './persistence.ts'
import { MemoryRecordStore } from './records.ts'
import { projectHistory, type HistoryMount } from './history-snapshot.ts'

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
  readonly positions = new Map<SessionSeq, { time: number; opened?: Step; message: Message }>()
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
    if (message && isIndexableSourceEvent(event)) {
      this.positions.set(event.seq, { message, time: event.time, ...(this.opened && { opened: this.opened }) })
    }
    // Older index-only records need the original human text during restoration.
    if (event.type === 'continuum/memory-index' || event.type === 'continuum/memory-record'
      || (event.type === 'user/message' && event.data.source.kind === 'user')) this.changes.push(event)
    this.next++
  }

  restore(id: SessionId, classify?: (entry: MemoryIndexEntry) => void, mount?: HistoryMount): MemoryRecordStore {
    const events = mount ? projectHistory(this.changes, mount, id) : this.changes
    return foldMemoryRecordEvents(events, new MemoryRecordStore(), undefined, id, classify)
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

export function messageText(content: readonly ContentBlock[]): string {
  return content.filter((block): block is ContentBlock & { type: 'text' } => block.type === 'text')
    .map(block => block.text).join('\n').trim()
}

type VerifiedReadback = {
  messageId: string
  text: string
  span?: { start: number; end: number }
  visible?: { start: number; end: number }
}
export type VerifiedReadbacks = ReadonlyMap<SessionSeq, VerifiedReadback>

/** A lookup may prioritize a source, never supply record text or read authority.
 * @param session - The session containing both the original statement and the tool call.
 * @param messages - Visible history, in message order.
 * @param messageId - Current user input that initiated the lookup.
 * @param limit - Maximum distinct sources.
 * @param purpose - Only date annotation accepts a partial read page, checked against its exact range.
 * @returns Source-backed matches with their actual result message IDs.
 */
export function localReadbacks(session: Session, messages: readonly Message[], messageId: string, limit: number,
  purpose: 'recall' | 'dates' = 'recall'): VerifiedReadbacks {
  const result = new Map<SessionSeq, VerifiedReadback>()
  const start = messages.findLastIndex(message => message.role === 'user' && message.source.kind === 'user')
  if (start < 0 || messages[start]?.id !== messageId) return result
  const users = memorySources(session).users
  const results = new Map<string, { output: string; messageId: string }>()
  for (let i = messages.length - 1; i > start && result.size < limit; i--) {
    const message = messages[i]
    if (message?.role === 'tool' && !message.isError) {
      results.set(message.toolCallId, { output: messageText(message.content), messageId: message.id })
    } else if (message?.role === 'assistant') {
      for (const call of message.content) {
        if (result.size >= limit) break
        if (call.type !== 'tool-call' || (call.name !== 'history_search' && call.name !== 'history_read')) continue
        const resultMessage = results.get(call.id)
        if (!resultMessage?.output) continue
        const { output, messageId: resultId } = resultMessage
        let args: unknown
        try { args = JSON.parse(call.arguments) } catch { continue }
        if (!args || typeof args !== 'object' || ('session_id' in args && args.session_id !== session.id)) continue
        if ('checkpoint' in args) continue
        if (call.name === 'history_search') {
          const query = 'query' in args && typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
          for (const match of output.matchAll(/^- event #(\d+) offset (\d+): …(.+)…$/gmu)) {
            const seq = Number(match[1])
            const offset = Number(match[2])
            const snippet = match[3]
            if (!Number.isSafeInteger(seq) || seq >= session.seq || !Number.isSafeInteger(offset) || !snippet) continue
            const event = users.get(SessionSeq(seq))
            if (event === undefined || event.data.source.kind !== 'user'
              || event.data.content.some(block => block.type !== 'text')) continue
            // The search tool measures UTF-16 offsets before collapsing whitespace, including the role prefix.
            const source = event.data.content.flatMap(block => block.type === 'text' && block.text ? [block.text] : []).join('\n')
            const prefix = `#${seq} User: `
            const rendered = prefix + source
            if (!source || !rendered.slice(offset).replace(/\s+/gu, ' ').startsWith(snippet)) continue
            if (result.has(event.seq)) continue
            if (query) {
              const folded = rendered.toLowerCase()
              const start = folded.indexOf(query, Math.max(offset, prefix.length))
              if (folded.length !== rendered.length || start < 0
                || !snippet.startsWith(rendered.slice(offset, start + query.length).replace(/\s+/gu, ' '))) continue
              const anchor = start - prefix.length - (source.length - source.trimStart().length)
              if (anchor < 0 || anchor + query.length > source.trim().length) continue
              const trim = prefix.length + source.length - source.trimStart().length
              const span = { start: anchor, end: anchor + query.length }
              // With collapsed whitespace only the verified match is guaranteed to have been shown verbatim.
              const visible = rendered.startsWith(snippet, offset)
                ? { start: Math.max(0, offset - trim), end: Math.min(source.trim().length, offset + snippet.length - trim) }
                : span
              result.set(event.seq, { messageId: resultId, text: messageText(event.data.content), span, visible })
            } else if ('event' in args && args.event === seq && offset === 0 && snippet === rendered.replace(/\s+/gu, ' ')) {
              result.set(event.seq, { messageId: resultId, text: messageText(event.data.content) })
            }
            if (result.size === limit) break
          }
        } else {
          const seq = 'event' in args ? args.event : undefined
          if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || seq >= session.seq) continue
          const event = users.get(SessionSeq(seq))
          if (event === undefined || event.data.source.kind !== 'user') continue
          const source = messageText(event.data.content)
          if (!source || result.has(event.seq)) continue
          if (purpose === 'dates') {
            if (event.data.content.some(block => block.type !== 'text')) continue
            const body = event.data.content.flatMap(block => block.type === 'text' && block.text ? [block.text] : []).join('\n')
            const prefix = `#${seq} User: `
            const rendered = prefix + body
            const offset = 'offset' in args ? args.offset : 0
            const header = /^Source event #\d+, characters \d+–(\d+) of \d+:\n\n/u.exec(output)
            const end = Number(header?.[1])
            if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
              || !Number.isSafeInteger(end) || end > rendered.length || end <= offset) continue
            const footer = end < rendered.length ? `[continue with history_read event ${seq} offset ${end}]` : '[end of source event]'
            const expected = `Source event #${seq}, characters ${offset}–${end} of ${rendered.length}:\n\n`
              + `${rendered.slice(offset, end)}\n\n${footer}`
            if (output !== expected) continue
            const trim = prefix.length + body.length - body.trimStart().length
            const visible = { start: Math.max(0, offset - trim), end: Math.min(source.length, end - trim) }
            if (visible.start < visible.end) result.set(event.seq, { messageId: resultId, text: source, visible })
          } else if (output.startsWith(`Source event #${seq}, characters 0–`)
            && output.slice(output.indexOf('\n\n') + 2).startsWith(`#${seq} User: ${source}\n\n[end of source event]`)) {
            result.set(event.seq, { messageId: resultId, text: source })
          }
        }
      }
      results.clear()
    }
  }
  return result
}
