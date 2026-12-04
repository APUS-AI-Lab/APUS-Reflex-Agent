/** Standard role/content history admission for native and Continuum-backed runs. */
import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { NewMemoryRecord } from '@deepseek-ai/dsh-continuum'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** The Benchmark-neutral message shape accepted by the history boundary. */
export interface StandardHistoryMessage {
  readonly role: 'user' | 'assistant'
  readonly content: string
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Native-surface notice after source-backed history was admitted to Continuum. */
    'continuum-history-import': { kind: 'continuum-history-import'; form: 'notice'; summary: string }
  }
}

function validate(messages: readonly StandardHistoryMessage[]): void {
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') throw new TypeError('history role must be user or assistant')
    // LongMemEval contains empty historical turns. They stay in order on the
    // native path and are skipped by memory admission; only content type is checked.
    if (typeof message.content !== 'string') throw new TypeError('history content must be a string')
  }
}

/** Build a valid native Session seed without producing model responses. */
export function buildHistorySeed(messages: readonly StandardHistoryMessage[]): readonly SessionEvent[] {
  validate(messages)
  const draft = Session.create(SessionId('history-import-draft'))
  if (messages.length === 0) return []
  draft.append('turn/start', { turn: 1 })
  draft.append('step/start', { turn: 1, step: 1 })
  for (const message of messages) {
    const content = [{ type: 'text' as const, text: message.content }]
    if (message.role === 'user') {
      draft.append('user/message', createUserMessage({ content, source: { kind: 'user' } }), { surfaceOp: 'append' })
    } else {
      draft.append('assistant/message', {
        turn: 1, step: 1, stream: [],
        message: createAssistantMessage({ content, source: { provider: 'imported-history', model: 'unknown' } }),
      }, { surfaceOp: 'append' })
    }
  }
  draft.append('step/end', { turn: 1, step: 1 })
  draft.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return draft.snapshotEvents()
}

function eventText(event: SessionEvent): string {
  if (event.type === 'user/message') return event.data.content.map(block => block.type === 'text' ? block.text : '').join('\n')
  if (event.type === 'assistant/message') return event.data.message.content.map(block => block.type === 'text' ? block.text : '').join('\n')
  return ''
}

/**
 * Write each message to Continuum through its real service, then replace only the
 * current model surface. Source events stay in the durable Session for replay.
 */
export function importContinuumHistory(
  session: Session,
  messages: readonly StandardHistoryMessage[],
  write: (record: NewMemoryRecord) => unknown,
  indexed: (written: unknown) => boolean = () => true,
): string[] {
  validate(messages)
  if (messages.length === 0) return []
  const sources = session.snapshotEvents().filter(event => event.type === 'user/message' || event.type === 'assistant/message')
  if (sources.length !== messages.length) throw new Error('history seed does not match the messages being imported')
  for (const [index, source] of sources.entries()) {
    const expected = messages[index]
    if (expected === undefined) throw new Error('history seed has more messages than the import')
    if (eventText(source) !== expected.content) throw new Error('history source content differs from the imported message')
  }
  const ids: string[] = []
  for (const [index, message] of messages.entries()) {
    const source = sources[index]
    if (source === undefined) throw new Error('history seed is missing a source message')
    // An empty historical turn is real history for the native path but carries no
    // fact worth admitting; it stays in order and is not hidden from the surface.
    if (message.content.trim() === '') continue
    const id = brandString<NewMemoryRecord['id']>(randomUUID())
    const written = write({
      id, kind: 'fact', scope: 'workspace', content: `${message.role}: ${message.content}`,
      sourceRefs: [{ sessionId: session.id, eventSeq: source.seq }],
    })
    // The record can be stored while its derived index never observed it. The
    // surface is replaced only after every record is retrievable; otherwise the
    // model would lose the source text without a recall path.
    if (!indexed(written)) throw new Error('memory record was written but its index was not confirmed')
    ids.push(String(id))
  }
  const marker = createUserMessage({
    content: [{ type: 'text', text: '历史已导入 Continuum；请通过记忆召回使用相关事实。' }],
    source: {
      kind: 'continuum-history-import', form: 'notice',
      summary: `已导入 ${messages.length} 条历史消息，原始历史由 Continuum 召回。`,
    },
  })
  const first = sources[0]
  const last = sources[sources.length - 1]
  if (first === undefined || last === undefined) throw new Error('history seed has no source messages')
  session.append('user/message', marker, {
    surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: last.seq },
    sourceEventSeqs: sources.map(event => event.seq),
  })
  return ids
}
