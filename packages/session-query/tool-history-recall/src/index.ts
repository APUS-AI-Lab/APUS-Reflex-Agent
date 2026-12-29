/**
 * Model-facing recall of original conversation from compaction checkpoints and source events.
 *
 * `history_read` pages through one checkpoint's original span or one source event, and `history_search` scans readable
 * messages from the current session log. Both use `ctx.sessionQuery`, so recall is a pure function of the log and its
 * output lands as ordinary tool results.
 *
 * @module @deepseek-ai/dsh-tool-history-recall
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { defineTool, type GenericCallView, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { listCheckpoints, renderCheckpoint, renderSourceEvent, type Checkpoint, type TranscriptAttachment } from './transcript.ts'

export { listCheckpoints, renderCheckpoint, renderSourceEvent } from './transcript.ts'
export type { Checkpoint } from './transcript.ts'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'tool-history-recall'

/** Capability services required by the model-facing consumer. */
export const inject = ['tools', 'systemPrompt', 'sessionQuery']

/** Deployment-owned page and result bounds. */
export interface Config {
  /** Characters returned by one `history_read` page. Defaults to 24000. */
  pageChars?: number
  /** Maximum matches returned by one `history_search` call. Defaults to 20. */
  maxMatches?: number
  /** Characters of context shown on each side of a match. Defaults to 160. */
  snippetRadius?: number
}

/** Bounds with every default applied. */
export type ResolvedConfig = Required<Config>

const DEFAULTS: ResolvedConfig = { pageChars: 24_000, maxMatches: 20, snippetRadius: 160 }

/** Schemastery config for Loader defaults and generated configuration docs; it resolves every default. */
export const Config: z<Config, ResolvedConfig> = z.object({
  pageChars: z.number().step(1).min(1000).default(DEFAULTS.pageChars),
  maxMatches: z.number().step(1).min(1).default(DEFAULTS.maxMatches),
  snippetRadius: z.number().step(1).min(0).default(DEFAULTS.snippetRadius),
})

const PROMPT_TEXT =
  'The session log preserves original conversation behind checkpoints and source-event views. Use history_read with a '
  + 'checkpoint id or an authorized source event to page through the original message, or history_search to find a literal '
  + 'string, value, path, or error across the session history; pass checkpoint to limit the search to one checkpoint. '
  + 'Read originals before relying on details omitted from a summary or the current request view.'

const TEXT_OUTPUT = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

/** Register both recall tools and their shared prompt guidance. */
export function apply(ctx: Context, resolved: ResolvedConfig): void {
  const crossSession = process.env.CONTINUUM_CROSS_SESSION_MEMORY === 'true'
  ctx.systemPrompt.section({
    name: 'tool:history-recall',
    order: ctx.systemPrompt.getSectionOrder('TOOL_HISTORY_RECALL'),
    text: PROMPT_TEXT,
  })

  ctx.tools.register(defineTool({
    name: 'history_read',
    description: 'Read original conversation one page at a time. '
      + 'Name a compaction checkpoint, or an authorized source event whether or not a checkpoint replaced it.',
    parameters: {
      session_id: { type: 'string', description: 'Optional authorized source Session; defaults to the current Session.' },
      checkpoint: { type: 'integer', description: 'Checkpoint id from a checkpoint footer.' },
      event: { type: 'integer', description: 'Source event seq to read; when a checkpoint replaced it, start at that message within the checkpoint.' },
      offset: { type: 'integer', description: 'Character offset to continue from. Omit to start at the beginning, or at the event.' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const events = await loadEvents(ctx, exec, crossSession, args.session_id)
      const checkpoint = args.checkpoint
      if (checkpoint !== undefined && args.event === undefined) {
        return readWithAttachments(ctx, exec.signal, resolved.pageChars, (chars, collect) =>
          readCheckpoint(events, checkpoint, args.offset ?? 0, chars, collect))
      }
      if (args.event === undefined || args.checkpoint !== undefined) {
        throw new HarnessError('name exactly one of checkpoint or event', 'HISTORY_RECALL_INVALID_TARGET')
      }
      const compacted = listCheckpoints(events).find(candidate => candidate.shadowedSeqs.some(seq => Number(seq) === args.event))
      if (compacted !== undefined) {
        const located = locateEvent(events, args.event)
        return readWithAttachments(ctx, exec.signal, resolved.pageChars, (chars, collect) =>
          readCheckpoint(events, located.checkpoint, args.offset ?? located.offset, chars, collect))
      }
      const sequence = args.event
      return readWithAttachments(ctx, exec.signal, resolved.pageChars, (chars, collect) =>
        readSourceEvent(events, sequence, args.offset ?? 0, chars, collect))
    },
    presentCall: (args): GenericCallView => ({
      card: 'generic',
      kind: 'read',
      title: args.checkpoint === undefined ? `Recall event #${String(args.event)}` : `Recall checkpoint c${args.checkpoint}`,
      rawInput: args,
    }),
  }))

  ctx.tools.register(defineTool({
    name: 'history_search',
    description: 'Find a literal, case-insensitive string in readable messages from the current session log. '
      + 'Without a checkpoint, search all of them; with one, search only that checkpoint\'s originals.',
    parameters: {
      session_id: { type: 'string', description: 'Optional authorized source Session; defaults to the current Session.' },
      query: { type: 'string', required: true, description: 'Exact text to find, such as an error, value, or path.' },
      checkpoint: { type: 'integer', description: 'Limit the search to one checkpoint id. Omit to search all.' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const events = await loadEvents(ctx, exec, crossSession, args.session_id)
      if (args.checkpoint !== undefined) return searchCheckpoints(events, args.query, args.checkpoint, resolved)
      const local = args.session_id === undefined || args.session_id === exec.agent?.session.id
      return searchHistory(events, args.query, resolved, local ? replayQuestionBoundary(events) : undefined)
    },
    presentCall: (args): GenericCallView => ({
      card: 'generic',
      kind: 'search',
      title: 'Search session history',
      rawInput: args.query,
    }),
  }))
}

type PageAttachment = (attachment: TranscriptAttachment) => void

async function loadEvents(
  ctx: Context,
  exec: ToolRunContext,
  crossSession: boolean,
  requestedSession?: string,
): Promise<readonly SessionEvent[]> {
  const agent = exec.agent
  if (agent === undefined) {
    throw new HarnessError('history recall requires an agent-bound caller', 'HISTORY_RECALL_NO_AGENT')
  }
  const current = agent.session
  if (requestedSession !== undefined && requestedSession.trim() === '') {
    throw new HarnessError('session_id must be a non-empty string', 'HISTORY_RECALL_INVALID_SESSION')
  }
  const target = requestedSession === undefined ? current.id : requestedSession as Session['id']
  if (target !== current.id) {
    if (!crossSession) throw new HarnessError('Cross-session history is disabled.', 'HISTORY_RECALL_UNAUTHORIZED')
    const cwd = current.header.cwd
    if (cwd === undefined) {
      throw new HarnessError('history recall target is not authorized for this workspace', 'HISTORY_RECALL_UNAUTHORIZED')
    }
    const authorized = await ctx.sessionQuery.filterSessions([
      { kind: 'id', values: [target] },
      { kind: 'cwd', values: [cwd] },
    ], exec.signal)
    if (authorized.length !== 1) {
      throw new HarnessError('history recall target is not authorized for this workspace', 'HISTORY_RECALL_UNAUTHORIZED')
    }
  }
  const snapshot = await ctx.sessionQuery.readSession(target)
  exec.signal.throwIfAborted()
  return snapshot.events
}

function findCheckpoint(checkpoints: readonly Checkpoint[], id: number): Checkpoint {
  const found = checkpoints.find(checkpoint => checkpoint.id === id)
  if (found !== undefined) return found
  const known = checkpoints.map(checkpoint => `c${checkpoint.id}`).join(', ')
  throw new HarnessError(
    `checkpoint ${id} does not exist; known checkpoints: ${known.length === 0 ? '(none)' : known}`,
    'HISTORY_RECALL_UNKNOWN_CHECKPOINT',
  )
}

/**
 * Find the checkpoint that replaced one source event and the event's position in its rendered span.
 * @param events - complete current session log.
 * @param seq - source event seq, such as a recalled memory's source.
 * @returns the checkpoint id and the character offset of the event's rendered message.
 */
export function locateEvent(events: readonly SessionEvent[], seq: number): { readonly checkpoint: number; readonly offset: number } {
  const checkpoint = listCheckpoints(events).find(candidate => candidate.shadowedSeqs.some(shadowed => shadowed === seq))
  if (checkpoint === undefined) {
    throw new HarnessError(`event #${seq} was not replaced by any checkpoint; it is still in the conversation`, 'HISTORY_RECALL_UNKNOWN_EVENT')
  }
  const offset = renderCheckpoint(events, checkpoint).indexOf(`#${seq} `)
  return { checkpoint: checkpoint.id, offset: Math.max(0, offset) }
}

/**
 * Render one page of a checkpoint's original span.
 * @param events - complete current session log.
 * @param id - checkpoint id (its `compaction/summary` seq).
 * @param offset - character offset into the rendered span.
 * @param pageChars - page size in characters.
 * @param collect - receives attachment references whose marker starts on this page.
 * @returns the page with a header and, when more remains, the next offset.
 */
export function readCheckpoint(
  events: readonly SessionEvent[], id: number, offset: number, pageChars: number, collect?: PageAttachment,
): string {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new HarnessError('offset must be a non-negative integer', 'HISTORY_RECALL_INVALID_OFFSET')
  }
  const checkpoint = findCheckpoint(listCheckpoints(events), id)
  const text = renderCheckpoint(events, checkpoint, pageAttachmentCollector(offset, pageChars, collect))
  if (offset > text.length) {
    throw new HarnessError(`offset ${offset} is past the end (${text.length} characters)`, 'HISTORY_RECALL_INVALID_OFFSET')
  }
  const end = Math.min(text.length, offset + pageChars)
  const header = `Checkpoint c${checkpoint.id} originals (events #${checkpoint.start}–#${checkpoint.end}), `
    + `characters ${offset}–${end} of ${text.length}:`
  const footer = end < text.length
    ? `[continue with history_read checkpoint ${checkpoint.id} offset ${end}]`
    : '[end of checkpoint]'
  return `${header}\n\n${text.slice(offset, end)}\n\n${footer}`
}

/**
 * Read one source event that was never replaced by a compaction checkpoint.
 * @param events - complete current session log.
 * @param seq - exact source event sequence.
 * @param offset - character offset into its rendered message.
 * @param pageChars - page size in characters.
 * @param collect - receives attachment references whose marker starts on this page.
 * @returns one bounded page with a continuation target when more remains.
 */
function readSourceEvent(
  events: readonly SessionEvent[],
  seq: number,
  offset: number,
  pageChars: number,
  collect?: PageAttachment,
): string {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new HarnessError('offset must be a non-negative integer', 'HISTORY_RECALL_INVALID_OFFSET')
  }
  const text = renderSourceEvent(events, seq, pageAttachmentCollector(offset, pageChars, collect))
  if (text === undefined) {
    throw new HarnessError(
      `event #${seq} has no readable conversation message`,
      'HISTORY_RECALL_UNKNOWN_EVENT',
    )
  }
  if (offset > text.length) {
    throw new HarnessError(`offset ${offset} is past the end (${text.length} characters)`, 'HISTORY_RECALL_INVALID_OFFSET')
  }
  const end = Math.min(text.length, offset + pageChars)
  const header = `Source event #${seq}, characters ${offset}–${end} of ${text.length}:`
  const footer = end < text.length
    ? `[continue with history_read event ${seq} offset ${end}]`
    : '[end of source event]'
  return `${header}\n\n${text.slice(offset, end)}\n\n${footer}`
}

function pageAttachmentCollector(offset: number, pageChars: number, collect: PageAttachment | undefined): PageAttachment | undefined {
  if (collect === undefined) return undefined
  return (attachment) => {
    if (attachment.offset >= offset && attachment.offset < offset + pageChars) collect(attachment)
  }
}

async function readWithAttachments(
  ctx: Context, signal: AbortSignal, pageChars: number, render: (chars: number, collect: PageAttachment) => string,
): Promise<string> {
  const refs: TranscriptAttachment[] = []
  const original = render(pageChars, ref => refs.push(ref))
  if (refs.length === 0) return original
  const textChars = Math.floor(pageChars / 2)
  refs.length = 0
  const page = render(textChars, ref => refs.push(ref))
  if (refs.length === 0) return page
  const title = 'Attachment readback on this page:'
  const lines = [title]
  const store = ctx.get('attachments')
  let left = pageChars - textChars - title.length - 64
  for (const [index, ref] of refs.entries()) {
    const label = `event #${ref.seq}, block ${ref.index} (${ref.block.type}): `
    left -= label.length + 'unsupported'.length + 1
    if (left < 0) {
      lines.push(`${refs.length - index} more references were not checked on this page.`)
      break
    }
    signal.throwIfAborted()
    let status: 'readable' | 'missing' | 'unsupported' | 'unverified' = 'unsupported'
    if (store !== undefined) {
      try {
        if (ref.block.type === 'image') await store.readImage(ref.block.attachment, signal)
        else for await (const bytes of store.readFileStream(ref.block.attachment, signal)) void bytes
        status = 'readable'
      } catch (error: unknown) {
        signal.throwIfAborted()
        if (error instanceof Error && 'code' in error && error.code === 'ATTACHMENT_NOT_FOUND') status = 'missing'
        else if (!(error instanceof Error && 'code' in error && error.code === 'ATTACHMENT_FILES_UNSUPPORTED')) status = 'unverified'
      }
    }
    signal.throwIfAborted()
    lines.push(`${label}${status}`)
  }
  return `${page}\n\n${lines.join('\n')}`
}

/**
 * Scan checkpoint originals for a literal, case-insensitive string.
 * @param events - complete current session log.
 * @param query - non-empty text to find.
 * @param only - optional checkpoint id that limits the scan.
 * @param config - match count and snippet bounds.
 * @returns matching snippets with checkpoint ids and offsets, plus coverage counts.
 */
export function searchCheckpoints(
  events: readonly SessionEvent[],
  query: string,
  only: number | undefined,
  config: Pick<ResolvedConfig, 'maxMatches' | 'snippetRadius'>,
): string {
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) {
    throw new HarnessError('query must contain non-whitespace text', 'HISTORY_RECALL_INVALID_QUERY')
  }
  const all = listCheckpoints(events)
  const scanned = only === undefined ? all : [findCheckpoint(all, only)]
  const lines: string[] = []
  let matched = 0
  let truncated = false
  for (const checkpoint of scanned) {
    const text = renderCheckpoint(events, checkpoint)
    const haystack = text.toLowerCase()
    let checkpointMatched = false
    for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) {
      if (lines.length === config.maxMatches) {
        truncated = true
        break
      }
      checkpointMatched = true
      const from = Math.max(0, at - config.snippetRadius)
      const to = Math.min(text.length, at + needle.length + config.snippetRadius)
      const snippet = text.slice(from, to).replace(/\s+/gu, ' ')
      lines.push(`- c${checkpoint.id} offset ${from}: …${snippet}…`)
    }
    if (checkpointMatched) matched += 1
    if (truncated) break
  }
  const coverage = `scanned ${scanned.length} checkpoint(s), matched ${matched}${truncated ? ', truncated' : ''}`
  if (lines.length === 0) {
    return `No match (${coverage}). The search is literal; try a shorter exact fragment, or read a plausible `
      + 'checkpoint directly with history_read.'
  }
  return `${lines.join('\n')}\n\n(${coverage}). Read more around a match with history_read at its offset.`
}

/** The first turn after an active replay searches the imported conversation, not its own question and tool calls.
 * @param events - Local log including the SDK's optional replay receipt.
 * @returns Exclusive source boundary, cleared by the first subsequent turn end.
 */
function replayQuestionBoundary(events: readonly SessionEvent[]): number | undefined {
  const last = events.findLast(event => event.type === 'turn/end' || String(event.type) === 'debug/history-replay')
  if (!last || last.type === 'turn/end') return undefined
  const data: unknown = last.data
  if (!data || typeof data !== 'object' || !('receipt' in data)) return undefined
  const receipt = data.receipt
  if (receipt && typeof receipt === 'object' && 'historyMode' in receipt && receipt.historyMode === 'continuum-active'
    && 'canPrompt' in receipt && receipt.canPrompt === true) return last.seq
  return undefined
}

/**
 * Search readable original messages, including sources no checkpoint replaced.
 * @param events - complete current session log.
 * @param query - non-empty literal text to find.
 * @param config - match count and snippet bounds.
 * @param before - When set, only original user and assistant messages preceding this event are eligible.
 * @returns matching source events with offsets and actual scan coverage.
 */
function searchHistory(
  events: readonly SessionEvent[],
  query: string,
  config: Pick<ResolvedConfig, 'maxMatches' | 'snippetRadius'>,
  before?: number,
): string {
  const needle = query.trim().toLowerCase()
  if (needle.length === 0) {
    throw new HarnessError('query must contain non-whitespace text', 'HISTORY_RECALL_INVALID_QUERY')
  }
  const lines: string[] = []
  let scanned = 0
  let matched = 0
  let truncated = false
  for (const event of events) {
    if (before !== undefined) {
      if (event.seq >= before) break
      if (event.type !== 'assistant/message' && !(event.type === 'user/message' && event.data.source.kind === 'user')) continue
    }
    const text = renderSourceEvent(events, event.seq)
    if (text === undefined) continue
    scanned += 1
    const haystack = text.toLowerCase()
    let eventMatched = false
    for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) {
      if (lines.length === config.maxMatches) {
        truncated = true
        break
      }
      eventMatched = true
      const from = Math.max(0, at - config.snippetRadius)
      const to = Math.min(text.length, at + needle.length + config.snippetRadius)
      const snippet = text.slice(from, to).replace(/\s+/gu, ' ')
      lines.push(`- event #${String(event.seq)} offset ${from}: …${snippet}…`)
    }
    if (eventMatched) matched += 1
    if (truncated) break
  }
  const scope = before === undefined ? '' : 'original conversation only; '
  const coverage = `${scope}scanned ${scanned} message(s), matched ${matched}${truncated ? ', truncated' : ''}`
  if (lines.length === 0) {
    return `No match (${coverage}). The search is literal; try a shorter exact fragment, or read a plausible `
      + 'source event directly with history_read.'
  }
  return `${lines.join('\n')}\n\n(${coverage}). Read more around a match with history_read at its offset.`
}
