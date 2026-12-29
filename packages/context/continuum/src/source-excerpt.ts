import { isDeepStrictEqual } from 'node:util'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { verifiedStatementDate } from './conflict-cutoff.ts'
import { evidenceTerms, searchSubject } from './evidence-recall.ts'
import { memorySearchTerms } from './memory-index.ts'
import { MAX_EXECUTION_CANDIDATE_CHARS, memoryRecordPosition } from './persistence.ts'
import type { MemoryId, MemoryRecord } from './records.ts'
import { rankedMemoryCandidate, type MemoryCandidate } from './retrieval.ts'

/** UTF-16 storage limit shared by execution admission and source verification. */
export const MAX_EXECUTION_RECORD_CHARS = 2048
const EXECUTION_RECORD_OMISSION = '…[source excerpt omitted]…'

/** Keep the beginning and final result of an admitted fact; the source ref retains the complete original.
 * @param content - Execution candidate text after the admission scan's own bound.
 * @returns The exact body stored for this candidate.
 */
export function executionRecordContent(content: string): string {
  if (content.length <= MAX_EXECUTION_RECORD_CHARS) return content
  const available = MAX_EXECUTION_RECORD_CHARS - EXECUTION_RECORD_OMISSION.length
  const head = Math.ceil(available * 2 / 3)
  const tail = available - head
  const last = content.charCodeAt(head - 1)
  const headEnd = last >= 0xD800 && last <= 0xDBFF ? head - 1 : head
  let tailStart = content.length - tail
  const low = content.charCodeAt(tailStart)
  if (low >= 0xDC00 && low <= 0xDFFF) tailStart += 1
  return content.slice(0, headEnd) + EXECUTION_RECORD_OMISSION + content.slice(tailStart)
}

interface AssistantSource {
  readonly creation: SessionEvent<'continuum/memory-record'>
  readonly reply: SessionEvent<'assistant/message'>
  readonly question: SessionSeq | undefined
}

interface SourceProjection {
  through: number
  readonly admitted: Map<MemoryId, AssistantSource>
  readonly users: Map<MemoryId, SessionEvent<'continuum/memory-record'>>
}

const projections = new WeakMap<Session, SourceProjection>()

/** Project admitted user and assistant sources from the history provider's existing immutable snapshot.
 * @param session - Owning session; a fork's inherited messages are not local admissions.
 * @param events - Full snapshot supplied by the history projection, in sequence order.
 */
export function observeAssistantSources(session: Session, events: readonly SessionEvent[]): void {
  const state: SourceProjection = projections.get(session) ?? { through: 0, admitted: new Map(), users: new Map() }
  projections.set(session, state)
  for (; state.through < events.length; state.through++) {
    const creation = events[state.through]
    if (creation?.type !== 'continuum/memory-record' || !session.isOwnSeq(creation.seq)) continue
    const { record, operation, origin, previous } = creation.data
    if (previous) {
      state.admitted.delete(previous.id)
      state.users.delete(previous.id)
    }
    if (operation !== 'create') {
      state.admitted.delete(record.id)
      state.users.delete(record.id)
      continue
    }
    if (record.kind !== 'fact' || record.status !== 'active' || record.sourceRefs.length !== 1) continue
    const ref = record.sourceRefs[0]
    if (ref.sessionId !== session.id || !session.isOwnSeq(ref.eventSeq) || ref.eventSeq >= creation.seq) continue
    const reply = events[ref.eventSeq]
    if (!reply || reply.seq !== ref.eventSeq) continue
    if (origin === 'user-message' && reply.type === 'user/message' && reply.data.source.kind === 'user') {
      const text = reply.data.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
      if (text === record.content) state.users.set(record.id, creation)
      continue
    }
    if (origin !== 'execution' || reply.type !== 'assistant/message' || reply.data.interrupted) continue
    const { turn, step } = reply.data
    let question: SessionSeq | undefined
    let start = Number(reply.seq) - 1
    for (; start >= 0; start--) {
      const event = events[start]
      if (event?.type === 'user/message' && event.data.source.kind === 'user') question ??= event.seq
      if (event?.type === 'step/start' || event?.type === 'step/end' || event?.type === 'turn/end' || event?.type === 'turn/start') break
    }
    const opened = events[start]
    if (opened?.type !== 'step/start' || !session.isOwnSeq(opened.seq) || opened.data.turn !== turn || opened.data.step !== step) continue
    for (let index = Number(reply.seq) + 1; index < creation.seq; index++) {
      const event = events[index]
      if (event?.type === 'step/start' || event?.type === 'turn/end' || event?.type === 'turn/start') break
      if (event?.type !== 'step/end') continue
      if (event.data.turn === turn && event.data.step === step) state.admitted.set(record.id, { creation, reply, question })
      break
    }
  }
}

/** Bind a speaker to a single matching timeline entry or to a verified local admission.
 * @param record - The current authorized revision.
 * @param session - Current owner when live source verification is enabled.
 * @returns No speaker for ambiguous sources, explicit notes or missing admission evidence.
 */
export function admittedSpeaker(record: MemoryRecord, session?: Session): 'user' | 'assistant' | undefined {
  const ref = record.sourceRefs[0]
  if (record.sourceRefs.length !== 1) return undefined
  if (record.sourceTimes?.length) {
    const [time] = record.sourceTimes
    return time && record.sourceTimes.length === 1 && time.source.sessionId === ref.sessionId && time.source.eventSeq === ref.eventSeq
      ? time.role : undefined
  }
  if (!session || ref.sessionId !== session.id) return undefined
  const creation = projections.get(session)?.users.get(record.id)
  const position = memoryRecordPosition(record)
  if (creation && position?.recordSessionId === session.id && position.recordEventSeq === creation.seq
    && isDeepStrictEqual(creation.data.record, record)) return 'user'
  return sourceOf(session, record) ? 'assistant' : undefined
}

function sourceOf(session: Session, record: MemoryRecord): AssistantSource | undefined {
  const position = memoryRecordPosition(record)
  const source = projections.get(session)?.admitted.get(record.id)
  if (!source || position?.recordSessionId !== session.id || position.recordEventSeq !== source.creation.seq
    || !isDeepStrictEqual(source.creation.data.record, record)) return undefined
  const time = record.sourceTimes?.[0]
  if (time && (record.sourceTimes.length !== 1 || time.source.sessionId !== session.id || time.source.eventSeq !== source.reply.seq
    || (time.role !== undefined && time.role !== 'assistant')
    || (time.statementTime?.value !== undefined && !verifiedStatementDate(record, time.source)))) return undefined
  return source
}

/** Verify a category-only assistant record against the visible, completed step that admitted it.
 * @param session - Current owner of the indexed source.
 * @param record - Same-session record with a matching category and SQLite revision.
 * @returns Whether the admitted text still matches the unmodified assistant message.
 */
export function matchesAssistantSource(session: Session, record: MemoryRecord): boolean {
  const source = sourceOf(session, record)
  if (!source || !isDeepStrictEqual(session.deriveEventMessage(source.reply), source.reply.data.message)) return false
  const blocks = source.reply.data.message.content
  if (blocks.some(block => block.type !== 'text')) return false
  const text = blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
  return executionRecordContent(text.slice(0, MAX_EXECUTION_CANDIDATE_CHARS)) === record.content
}

/** Locate the preceding human question without exposing its text or granting access to it.
 * @param session - Current session.
 * @param record - An independently authorized record in the current revision.
 * @returns The last human input before the assistant reply in the same closed step, if any.
 */
export function assistantQuestionSeq(session: Session, record: MemoryRecord): SessionSeq | undefined {
  return sourceOf(session, record)?.question
}

/** Check admission before charging the step for reading the original reply.
 * @param session - Current history owner.
 * @param record - Authorized indexed record.
 * @returns Whether this is a locally admitted assistant excerpt with an omitted range.
 */
export function canReadAssistantExcerpt(session: Session, record: MemoryRecord): boolean {
  return record.content.includes(EXECUTION_RECORD_OMISSION) && sourceOf(session, record) !== undefined
}

interface Span { readonly start: number; readonly end: number }

function answerSpan(text: string, question: string): Span | undefined {
  const ordinal = /\b(\d+)(?:st|nd|rd|th)\b|(?:#|第|\bitem\s+|\bnumber\s+)(\d+)/iu.exec(question)
  const requested = ordinal?.[1] ?? ordinal?.[2]
  if (requested) {
    for (const line of text.matchAll(/^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?(\d+)[.)、．][^\n]*/gmu)) {
      if (line[1] === requested) return { start: line.index, end: line.index + line[0].length }
    }
  }
  const terms = new Set(evidenceTerms(question))
  let best: Span | undefined
  let score = 0
  for (const part of text.matchAll(/[^.!?。！？\r\n]+[.!?。！？]*/gu)) {
    const overlap = memorySearchTerms(part[0]).filter(word => terms.has(word)).length
    if (overlap > score) {
      score = overlap
      best = { start: part.index, end: part.index + part[0].length }
    }
  }
  if (!best) return undefined
  const lineStart = text.lastIndexOf('\n', best.start - 1) + 1
  const next = text.indexOf('\n', best.end)
  const end = next < 0 ? text.length : next
  if (!text.slice(lineStart, end).trimStart().startsWith('|')) return best
  let start = lineStart
  while (start > 0) {
    const prior = text.lastIndexOf('\n', start - 2) + 1
    if (!text.slice(prior, start).trimStart().startsWith('|')) break
    start = prior
  }
  return { start, end }
}

/** Resolve an exact UTF-16 range of an admitted assistant source. Never recover a rejected or unexamined suffix.
 * @param session - Current session with a populated history projection.
 * @param record - Current authorized, indexed record. The caller revalidates authority before use.
 * @param query - User question, not a proposed answer or tool-generated snippet.
 * @param maxBytes - Maximum UTF-8 excerpt length, before the final rendering budget.
 * @returns An original-source excerpt or undefined if the evidence cannot be verified or fit.
 */
export function recoverAssistantExcerpt(
  session: Session, record: MemoryRecord, query: string, maxBytes: number,
): MemoryCandidate | undefined {
  const source = sourceOf(session, record)
  if (!source || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) return undefined
  const blocks = source.reply.data.message.content
  if (blocks.some(block => block.type !== 'text')) return undefined
  const original = blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
  const examined = original.slice(0, MAX_EXECUTION_CANDIDATE_CHARS)
  if (examined.length <= MAX_EXECUTION_RECORD_CHARS || executionRecordContent(examined) !== record.content) return undefined
  const span = answerSpan(examined, searchSubject(query))
  if (!span || Buffer.byteLength(examined.slice(span.start, span.end)) > maxBytes) return undefined
  const candidate = rankedMemoryCandidate({ ...record, content: examined }, 0, maxBytes, span)
  if (!candidate || candidate.excerptStart > span.start || candidate.excerptEnd < span.end) return undefined
  return { ...candidate, record, sourceLength: original.length }
}
