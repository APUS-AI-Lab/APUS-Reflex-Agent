/**
 * Deterministic transcript rendering of the conversation span one compaction checkpoint replaced.
 *
 * @module @deepseek-ai/dsh-tool-history-recall/transcript
 */

import type { ContentBlock, FileBlock, ImageBlock } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage, type SessionEvent, type SessionSeq } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-compaction'

/** Attachment reference and marker position in a rendered original message. */
export interface TranscriptAttachment {
  readonly offset: number
  readonly seq: number
  readonly index: number
  readonly block: FileBlock | ImageBlock
}

type CollectAttachment = (attachment: TranscriptAttachment) => void

/** One compaction checkpoint found in a session log. */
export interface Checkpoint {
  /** Seq of the `compaction/summary` event; the model-facing checkpoint id. */
  readonly id: SessionSeq
  /** First and last shadowed surface seq. */
  readonly start: SessionSeq
  readonly end: SessionSeq
  /** Surface nodes the checkpoint replaced, in surface order. */
  readonly shadowedSeqs: readonly SessionSeq[]
}

/**
 * List every committed checkpoint in log order.
 * @param events - complete contiguous session log.
 * @returns checkpoints keyed by their summary seq.
 */
export function listCheckpoints(events: readonly SessionEvent[]): Checkpoint[] {
  const checkpoints: Checkpoint[] = []
  for (const event of events) {
    if (event.type !== 'compaction/summary') continue
    checkpoints.push({
      id: event.seq,
      start: event.data.shadowedRange.start,
      end: event.data.shadowedRange.end,
      shadowedSeqs: event.data.shadowedSeqs,
    })
  }
  return checkpoints
}

/**
 * Render the replaced span as the conversation the model once saw. Reasoning blocks are omitted; a replaced
 * earlier checkpoint renders with its own footer so older spans stay reachable through it.
 * @param events - complete contiguous session log.
 * @param checkpoint - checkpoint whose shadowed span is rendered.
 * @param collect - receives attachment positions without reading the originals.
 * @returns the transcript text; identical for identical logs.
 */
export function renderCheckpoint(events: readonly SessionEvent[], checkpoint: Checkpoint, collect?: CollectAttachment): string {
  const parts: string[] = []
  let length = 0
  for (const seq of checkpoint.shadowedSeqs) {
    const separator = parts.length === 0 ? 0 : 2
    const part = renderSourceEvent(events, seq, collect, length + separator)
    if (part === undefined) continue
    parts.push(part)
    length += separator + part.length
  }
  return parts.join('\n\n')
}

/**
 * Render one original message independently of compaction.
 * @param events - complete session log.
 * @param seq - exact source event sequence.
 * @param collect - receives attachment positions without reading the originals.
 * @param start - offset of the message in its containing transcript.
 * @returns the original message transcript, or undefined if the event is not readable here.
 */
export function renderSourceEvent(
  events: readonly SessionEvent[], seq: number, collect?: CollectAttachment, start = 0,
): string | undefined {
  const event = events[seq]
  if (event === undefined || Number(event.seq) !== seq) return undefined
  const message = deriveEventMessage(event)
  if (message === null || message.role === 'system' || message.role === 'developer') return undefined
  const label = message.role === 'user' ? 'User:' : message.role === 'assistant' ? 'Assistant:'
    : message.isError === true ? 'Tool result (error):' : 'Tool result:'
  const prefix = `#${String(seq)} ${label} `
  const parts: string[] = []
  let offset = start + prefix.length
  for (const [index, block] of message.content.entries()) {
    const text = renderBlock(block)
    if (text.length === 0) continue
    if (parts.length > 0) offset += 1
    if (block.type === 'image' || block.type === 'file') collect?.({ offset, seq, index: index + 1, block })
    parts.push(text)
    offset += text.length
  }
  return prefix + parts.join('\n')
}

function renderBlock(block: ContentBlock): string {
  switch (block.type) {
    case 'text':
      return block.text
    case 'reasoning':
      return ''
    case 'tool-call':
      return `[tool call ${block.name}] ${block.arguments}`
    case 'image':
      return '[image]'
    case 'file':
      return '[file]'
    default:
      // Merge-extensible block union: unknown blocks render as their tag.
      return `[${block.type}]`
  }
}
