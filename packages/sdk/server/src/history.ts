/** Standard role/content history replay for the native Session surface. */
import { createHash } from 'node:crypto'
import { createAssistantMessage, createSystemMessage, createUserMessage, freezeMessage, MessageId, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type {
  SessionHistoryContentBlock, SessionHistoryStatementTime, SessionHistoryTimeline, SessionHistoryTimelineSegment,
} from '@deepseek-ai/dsh-sdk-protocol'
import { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** The Benchmark-neutral message shape accepted by the history boundary. */
export interface StandardHistoryMessage {
  readonly role: 'user' | 'assistant'
  readonly content: string | readonly SessionHistoryContentBlock[]
}

/**
 * Validate optional session ranges and their binding to an unchanged message list.
 * @param value - untrusted JSON-RPC metadata, or undefined for legacy history.
 * @param messages - normalized role/content messages used by the existing replay writer.
 * @returns the canonical timeline with its verified digests, or undefined for legacy history.
 */
export function parseHistoryTimeline(
  value: unknown,
  messages: readonly StandardHistoryMessage[],
): SessionHistoryTimeline | undefined {
  if (value === undefined) return undefined
  const timeline = validateHistoryTimeline(value)
  if (timeline.messageCount !== messages.length) throw new TypeError('history timeline belongs to different messages')
  const actualHistorySha = createHash('sha256').update(canonicalJson(
    messages.map(({ role, content }) => ({ role, content })),
  )).digest('hex')
  if (timeline.historySha256 !== actualHistorySha) {
    throw new TypeError('history timeline belongs to different messages')
  }
  return timeline
}

/**
 * Validate one stored timeline against the source messages recovered from a native Session log.
 * Recovered user and assistant content uses durable text blocks; match either that form or its plain-text source form.
 * @param value - stored timeline metadata from the replay intent.
 * @param messages - role/content messages recovered from the persisted replay source events.
 * @returns the canonical verified timeline.
 */
export function parseStoredHistoryTimeline(
  value: unknown,
  messages: readonly { role: StandardHistoryMessage['role']; content: readonly ContentBlock[] }[],
): SessionHistoryTimeline {
  const timeline = validateHistoryTimeline(value)
  if (timeline.messageCount !== messages.length) throw new TypeError('history timeline belongs to different messages')
  const digest = (items: readonly { role: StandardHistoryMessage['role']; content: string | readonly ContentBlock[] }[]) => createHash('sha256').update(canonicalJson(
    items.map(({ role, content }) => ({ role, content })),
  )).digest('hex')
  const textSources = messages.map(({ role, content }) => ({
    role,
    content: content.length === 1 && content[0]?.type === 'text' ? content[0].text : content,
  }))
  if (timeline.historySha256 !== digest(messages) && timeline.historySha256 !== digest(textSources)) {
    throw new TypeError('history timeline belongs to different messages')
  }
  return timeline
}

function validateHistoryTimeline(value: unknown): SessionHistoryTimeline {
  const root = timelineRecord(value, ['version', 'basis', 'source', 'messageCount', 'historySha256', 'segments', 'sha256'])
  if (root.version !== 1 || root.basis !== 'session' || typeof root.source !== 'string' || root.source.length === 0
    || !Array.isArray(root.segments)) throw new TypeError('invalid history timeline')
  const messageCount = timelineInteger(root.messageCount)
  const historySha256 = timelineText(root.historySha256)
  if (!/^[0-9a-f]{64}$/.test(historySha256)) throw new TypeError('invalid history timeline digest')
  const segments: SessionHistoryTimelineSegment[] = []
  let nextMessage = 0
  for (const [sessionIndex, input] of root.segments.entries()) {
    const segment = timelineRecord(input, [
      'start', 'end', 'sourceSessionIndex', 'rawMessageCount', 'omittedMessageIndices', 'statementTime',
    ])
    const start = timelineInteger(segment.start)
    const end = timelineInteger(segment.end)
    const rawMessageCount = timelineInteger(segment.rawMessageCount)
    if (start !== nextMessage || end < start || end > messageCount
      || segment.sourceSessionIndex !== sessionIndex || !Array.isArray(segment.omittedMessageIndices)) {
      throw new TypeError('invalid history timeline range')
    }
    const omittedMessageIndices = segment.omittedMessageIndices.map(timelineInteger)
    if (omittedMessageIndices.some((item, index) => {
      const previous = omittedMessageIndices[index - 1]
      return item >= rawMessageCount || (previous !== undefined && item <= previous)
    })
      || rawMessageCount - omittedMessageIndices.length !== end - start) {
      throw new TypeError('invalid history timeline source positions')
    }
    segments.push({
      start, end, sourceSessionIndex: sessionIndex, rawMessageCount, omittedMessageIndices,
      statementTime: parseStatementTime(segment.statementTime),
    })
    nextMessage = end
  }
  if (nextMessage !== messageCount) throw new TypeError('history timeline does not cover every message')
  const sha256 = timelineText(root.sha256)
  const unsigned = {
    version: 1 as const, basis: 'session' as const, source: root.source, messageCount,
    historySha256, segments,
  }
  if (!/^[0-9a-f]{64}$/.test(sha256)
    || sha256 !== createHash('sha256').update(canonicalJson(unsigned)).digest('hex')) {
    throw new TypeError('history timeline digest mismatch')
  }
  return { ...unsigned, sha256 }
}

/** Encode history data for comparisons that must ignore object key order.
 * @param value - JSON-compatible data to encode.
 * @returns deterministic JSON text.
 */
export function canonicalHistoryJson(value: unknown): string {
  return canonicalJson(value)
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
  }
  const encoded: unknown = JSON.stringify(value)
  if (typeof encoded !== 'string') throw new TypeError('history timeline is not JSON serializable')
  return encoded
}

function timelineRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('invalid history timeline')
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== keys.length || keys.some(key => !Object.hasOwn(record, key))) {
    throw new TypeError('invalid history timeline fields')
  }
  return record
}

function timelineInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new TypeError('invalid history timeline number')
  return value
}

function timelineText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('invalid history timeline text')
  return value
}

function parseStatementTime(value: unknown): SessionHistoryStatementTime | null {
  if (value === null) return null
  const record = timelineRecord(value, ['raw', 'precision', 'granularity', 'zone', ...(typeof value === 'object' && 'value' in value ? ['value'] : [])])
  const raw = timelineText(record.raw)
  if (record.granularity !== 'session' || record.zone !== 'unspecified'
    || (record.precision !== 'minute' && record.precision !== 'day' && record.precision !== 'unknown')) {
    throw new TypeError('invalid history statement time')
  }
  if (record.precision === 'unknown') {
    if (record.value !== undefined) throw new TypeError('unknown history time cannot have a normalized value')
    return { raw, precision: 'unknown', granularity: 'session', zone: 'unspecified' }
  }
  const normalized = timelineText(record.value)
  const pattern = record.precision === 'minute' ? /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/ : /^\d{4}-\d{2}-\d{2}$/
  if (!pattern.test(normalized)) throw new TypeError('invalid normalized history time')
  const year = Number(normalized.slice(0, 4))
  const month = Number(normalized.slice(5, 7))
  const day = Number(normalized.slice(8, 10))
  const calendar = new Date(Date.UTC(year, month - 1, day))
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day
    || (record.precision === 'minute' && (Number(normalized.slice(11, 13)) > 23 || Number(normalized.slice(14, 16)) > 59))) {
    throw new TypeError('invalid normalized history time')
  }
  const date = normalized.slice(0, 10).replaceAll('-', '/')
  const rawMatch = /^(\d{4})[/-](\d{2})[/-](\d{2})(?: \([A-Za-z]+\))?(?: (\d{2}):(\d{2}))?$/.exec(raw)
  if (rawMatch === null || `${rawMatch[1]}/${rawMatch[2]}/${rawMatch[3]}` !== date
    || (record.precision === 'minute'
      && (rawMatch[4] !== normalized.slice(11, 13) || rawMatch[5] !== normalized.slice(14, 16)))
    || (record.precision === 'day' && rawMatch[4] !== undefined)) {
    throw new TypeError('history statement time disagrees with its precision')
  }
  return { value: normalized, raw, precision: record.precision, granularity: 'session', zone: 'unspecified' }
}

type SourceEntry =
  | { type: 'turn/start' | 'step/start' | 'system/message' | 'step/end' | 'turn/end'; turn: number; index: number }
  | { type: 'user/message' | 'assistant/message'; turn: number; index: number; content: SessionHistoryContentBlock[] }

function validateSourceMessage(message: StandardHistoryMessage): void {
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- JSON-RPC history is a runtime wire input.
  if (message.role !== 'user' && message.role !== 'assistant') throw new TypeError('history role must be user or assistant')
  if (typeof message.content !== 'string' && !Array.isArray(message.content)) {
    throw new TypeError('history content must be a string or durable content blocks')
  }
}

function* sourceEntries(messages: readonly StandardHistoryMessage[]): Generator<SourceEntry> {
  let turn = 0
  let open = false
  for (const [index, message] of messages.entries()) {
    validateSourceMessage(message)
    if (open && message.role === 'user') {
      yield { type: 'step/end', turn, index }
      yield { type: 'turn/end', turn, index }
      open = false
    }
    if (!open) {
      turn += 1
      open = true
      yield { type: 'turn/start', turn, index }
      yield { type: 'step/start', turn, index }
      if (turn === 1) yield { type: 'system/message', turn, index }
    }
    const content = typeof message.content === 'string'
      ? [{ type: 'text' as const, text: message.content }]
      : Array.from(message.content)
    yield { type: `${message.role}/message`, turn, index, content }
  }
  if (open) {
    yield { type: 'step/end', turn, index: messages.length }
    yield { type: 'turn/end', turn, index: messages.length }
  }
}

function historyMessageId(replayId: string, entry: Pick<SourceEntry, 'type' | 'index'>) {
  return MessageId(createHash('sha256').update(JSON.stringify([replayId, entry.type, entry.index])).digest('hex'))
}

function appendSource(session: Session, entry: SourceEntry, replayId?: string): SessionEvent {
  const { turn } = entry
  const marker = { surfaceOp: 'append' as const }
  const id = replayId === undefined ? undefined : historyMessageId(replayId, entry)
  switch (entry.type) {
    case 'turn/start': return session.append('turn/start', { turn })
    case 'step/start': return session.append('step/start', { turn, step: 1 })
    case 'system/message': {
      const message = createSystemMessage('')
      return session.append(entry.type, { turn, step: 1, message: id === undefined ? message : freezeMessage({ ...message, id }) }, marker)
    }
    case 'user/message': {
      const message = createUserMessage({ content: entry.content, source: { kind: 'user' } })
      return session.append(entry.type, id === undefined ? message : freezeMessage({ ...message, id }), marker)
    }
    case 'assistant/message': {
      const message = createAssistantMessage({ content: entry.content, source: { provider: 'imported-history', model: 'unknown' } })
      return session.append(entry.type, {
        turn, step: 1, stream: [], message: id === undefined ? message : freezeMessage({ ...message, id }),
      }, marker)
    }
    case 'step/end': return session.append(entry.type, { turn, step: 1 })
    case 'turn/end': return session.append(entry.type, { turn, reason: { kind: 'completed' } })
  }
}

/**
 * Identify a native source event that the replay writer can produce.
 * @param event - a persisted or just published Session event.
 * @returns whether the event can carry replay-owned source history.
 */
export function isReplaySource(event: SessionEvent): boolean {
  return event.type === 'turn/start' || event.type === 'step/start' || event.type === 'system/message'
    || (event.type === 'user/message' && event.data.source.kind === 'user')
    || event.type === 'assistant/message' || event.type === 'step/end' || event.type === 'turn/end'
}

function matchesSource(event: SessionEvent, entry: SourceEntry, replayId: string): boolean {
  if (event.type !== entry.type) return false
  if (event.type === 'user/message') {
    return entry.type === 'user/message' && event.data.id === historyMessageId(replayId, entry)
      && event.data.source.kind === 'user' && JSON.stringify(event.data.content) === JSON.stringify(entry.content)
  }
  if (event.type === 'assistant/message') {
    return entry.type === 'assistant/message' && event.data.turn === entry.turn && event.data.step === 1
      && event.data.message.id === historyMessageId(replayId, entry)
      && JSON.stringify(event.data.message.content) === JSON.stringify(entry.content)
  }
  if (event.type === 'system/message') {
    return event.data.turn === entry.turn && event.data.step === 1 && event.data.message.id === historyMessageId(replayId, entry)
  }
  if (event.type === 'step/start' || event.type === 'step/end') return event.data.turn === entry.turn && event.data.step === 1
  if (event.type === 'turn/end') return event.data.turn === entry.turn && event.data.reason.kind === 'completed'
  return event.data.turn === entry.turn
}

type ReplaySourceTime = {
  sourceSessionIndex: number
  messageIndex: number
  rawMessageIndex: number
  role: StandardHistoryMessage['role']
  statementTime: SessionHistoryStatementTime | null
}

/** Map committed replay sources to their original input positions and session time.
 * @param replayId - identity used by the history writer to generate message IDs.
 * @param messages - the accepted ordered replay input.
 * @param timeline - the verified time table bound to those messages.
 * @returns an observer for source events and a lookup by native event sequence.
 */
export function historySourceTimes(replayId: string, messages: readonly StandardHistoryMessage[], timeline: SessionHistoryTimeline): {
  observe(event: SessionEvent): void
  readonly lookup: (seq: SessionSeq) => ReplaySourceTime | undefined
} {
  const byId = new Map<string, ReplaySourceTime>()
  const bySeq = new Map<SessionSeq, ReplaySourceTime>()
  for (const segment of timeline.segments) {
    let messageIndex = segment.start
    let omitted = 0
    for (let rawMessageIndex = 0; rawMessageIndex < segment.rawMessageCount; rawMessageIndex++) {
      if (segment.omittedMessageIndices[omitted] === rawMessageIndex) {
        omitted++
        continue
      }
      const message = messages[messageIndex]
      if (message === undefined) throw new TypeError('history timeline source message is missing')
      const id = historyMessageId(replayId, { type: `${message.role}/message`, index: messageIndex })
      byId.set(id, {
        sourceSessionIndex: segment.sourceSessionIndex, messageIndex, rawMessageIndex, role: message.role,
        statementTime: segment.statementTime,
      })
      messageIndex++
    }
  }
  return {
    observe(event: SessionEvent): void {
      const id = event.type === 'assistant/message' ? event.data.message.id
        : event.type === 'user/message' && event.data.source.kind === 'user' ? event.data.id : undefined
      const time = id === undefined ? undefined : byId.get(id)
      if (time !== undefined) bySeq.set(event.seq, time)
    },
    lookup: (seq: SessionSeq) => bySeq.get(seq),
  }
}

type ReplayPoint = [index: number, throughSeq: SessionSeq, turn: number]
type IndexRecheck = () => Promise<boolean>
type RollingAdmission = (write: () => Promise<void>, slots: number) => Promise<{ indexed: Promise<void | false | IndexRecheck> }>

/** Append a replay's missing historical source events without delivering messages to an Agent or model. */
export class HistoryReplayWriter {
  constructor(private readonly replayId: string, private readonly messages: readonly StandardHistoryMessage[]) {}

  /**
   * Check that the stored source events are an exact prefix of the accepted input.
   * @param events - durable events after the matching intent.
   * @returns the count of persisted source events.
   */
  verifyPrefix(events: readonly SessionEvent[]): number {
    const entries = sourceEntries(this.messages)
    let count = 0
    for (const event of events) {
      if (!isReplaySource(event)) continue
      const entry = entries.next()
      if (entry.done || !matchesSource(event, entry.value, this.replayId)) {
        throw new Error(`replayId "${this.replayId}" conflicts with stored history at seq ${String(event.seq)}`)
      }
      count += 1
    }
    return count
  }

  /**
   * Materialize a verified prefix in a new Session without re-running turn admission or flushing per turn.
   * @param session - fresh target held by the settled-reuse owner.
   * @param capture - optional monitor and source-time binding for each native append.
   */
  copySettledSources(session: Session, capture?: (append: () => SessionEvent) => SessionEvent): void {
    for (const entry of sourceEntries(this.messages)) {
      const append = () => appendSource(session, entry, this.replayId)
      if (capture) capture(append)
      else append()
    }
  }

  /**
   * Append only the unseen suffix, settling every newly completed turn before recording progress.
   * @param session - the held native Session writer.
   * @param events - durable events after the matching intent.
   * @param checkpoint - persists source and settled facts, then writes and flushes progress.
   * @param settleTurn - optional pressure check for a turn without progress. Receives the persisted turn-end seq for a closed turn;
   * `false` stops replay before recording success.
   * @param captureSource - optional synchronous wrapper for an original source append.
   * @param admitTurn - admits newly appended turns before their durable progress checkpoints.
   * @param window - optional per-request budget for user and assistant judgements across whole turns.
   * @param overlapBytes - maximum source bytes awaiting confirmation on a fresh replay.
   * @param rolling - synchronous source publication, then separate judgement and ordered index settlement.
   * @param slots - independent per-session judgement capacity, without the transport batch multiplier.
   */
  async write(
    session: Session,
    events: readonly SessionEvent[],
    checkpoint: (index: number, throughSeq: SessionSeq, turn: number, group?: { first: boolean; last: boolean }) => Promise<void>,
    settleTurn?: (turn: number, nextMessageIndex: number, stepEndSeq: SessionSeq, closedThroughSeq?: SessionSeq) => Promise<boolean>,
    captureSource?: (append: () => SessionEvent) => SessionEvent,
    admitTurn?: (write: () => Promise<void>, afterSeq?: SessionSeq, next?: () => Promise<void>) => Promise<void>,
    window?: number,
    overlapBytes = 0,
    rolling?: RollingAdmission,
    slots = window,
  ): Promise<void> {
    const publish = (entry: SourceEntry) => {
      const append = () => appendSource(session, entry, this.replayId)
      return captureSource === undefined ? append() : captureSource(append)
    }
    // Never call from within an admission: a progress flush may await that same admission.
    const confirm = async (points: ReplayPoint[]) => {
      for (const [index, point] of points.entries()) {
        if (points.length === 1) await checkpoint(...point)
        else await checkpoint(...point, { first: index === 0, last: index === points.length - 1 })
      }
    }
    if (rolling && !events.length && !settleTurn && slots !== undefined && slots > 1 && overlapBytes > 0) {
      const active = new Set<Promise<void>>()
      const pending: { done: Promise<void>; state: { point?: ReplayPoint } }[] = []
      const diagnostics = process.env.DSH_HISTORY_DIAGNOSTICS === '1'
      let confirmedTurn = 0
      let gap: { after: number; recheck: IndexRecheck } | true | undefined
      let occupied = 0
      let bytes = 0
      let count = 0
      let failure: { error: unknown } | undefined
      let ordered = Promise.resolve()
      let turn: SourceEntry[] = []
      const fail = (error: unknown) => { failure ??= { error } }
      const stopOnError = () => { if (failure) throw failure.error }
      const ceiling = 2 * (window ?? slots)
      try {
        for (const entry of sourceEntries(this.messages)) {
          turn.push(entry)
          if (entry.type !== 'turn/end') continue
          const rows = turn
          turn = []
          const records = rows.filter(row => 'content' in row).length
          const weight = Number(rows.some(row => row.type === 'user/message')) + Number(rows.some(row => row.type === 'assistant/message'))
          const size = Buffer.byteLength(JSON.stringify(rows))
          if (records > ceiling || size > overlapBytes) throw new RangeError('Replay turn exceeds the configured admission window')
          const queuedAt = diagnostics ? performance.now() : 0
          while (count + records > ceiling || bytes + size > overlapBytes) {
            const next = pending[0]
            if (next === undefined) throw new Error('Replay capacity wait has no pending operation')
            await next.done
            stopOnError()
          }
          const capacityAt = diagnostics ? performance.now() : 0
          while (occupied + weight > slots) {
            await Promise.race(active)
            stopOnError()
          }
          stopOnError()
          let throughSeq: SessionSeq | undefined
          bytes += size
          count += records
          occupied += weight
          const began = diagnostics ? performance.now() : 0
          const state: { point?: ReplayPoint } = {}
          let judgedAt = 0
          let indexedAt = 0
          const admission = rolling(() => {
            for (const row of rows) throughSeq = publish(row).seq
            return Promise.resolve()
          }, weight)
          const judged = admission.then(() => {
            if (throughSeq === undefined) throw new Error('replay turn was not appended')
            if (diagnostics) judgedAt = performance.now()
          }).catch(fail).finally(() => {
            occupied -= weight
            active.delete(judged)
          })
          active.add(judged)
          const indexed = admission.then(async (result) => {
            const outcome = await result.indexed
            if (diagnostics) indexedAt = performance.now()
            if (outcome === undefined && throughSeq !== undefined) state.point = [entry.index, throughSeq, entry.turn]
            return outcome
          }).catch(fail)
          ordered = ordered.then(async () => {
            const result = await indexed
            stopOnError()
            // Retain only the first gap. A second failure requires full reconciliation.
            if (result === false || typeof result === 'function') {
              gap = !gap && result ? { after: entry.index + ceiling, recheck: result } : true
              return
            }
            if (gap === true) return
            if (gap) {
              if (entry.index < gap.after) return
              const pendingGap = gap
              gap = true
              if (!await pendingGap.recheck()) return
              stopOnError()
              gap = undefined
            }
            if (throughSeq === undefined) throw new Error('replay turn was not appended')
            const orderedAt = diagnostics ? performance.now() : 0
            let checkpointTurns = 0
            if (entry.turn > confirmedTurn) {
              // Only the head can advance progress. Never wait for a later index to fill a batch:
              // that index may need the capacity released by this very checkpoint.
              const points: ReplayPoint[] = [[entry.index, throughSeq, entry.turn]]
              for (let i = 1; i < pending.length; i++) {
                const next = pending[i]?.state.point
                if (!next) break
                points.push(next)
              }
              await confirm(points)
              confirmedTurn = entry.turn + points.length - 1
              checkpointTurns = points.length
            }
            if (diagnostics) process.stderr.write(`DSH_HISTORY_DIAG_ROLLING ${JSON.stringify({
              turn: entry.turn, bytes, count, occupied, elapsedMs: performance.now() - began,
              capacityWaitMs: capacityAt - queuedAt, slotWaitMs: began - capacityAt,
              admissionMs: judgedAt - began, indexWaitMs: indexedAt - judgedAt, orderedWaitMs: orderedAt - indexedAt,
              checkpointTurns, checkpointMs: checkpointTurns ? performance.now() - orderedAt : 0,
            })}\n`)
          }).catch(fail).finally(() => { count -= records; bytes -= size; void pending.shift() })
          pending.push({ done: ordered, state })
        }
      } finally {
        await ordered
      }
      stopOnError()
      return
    }
    let alreadyStored = this.verifyPrefix(events)
    const storedTurnEnds = events.filter(event => event.type === 'turn/end')
    const storedStepEnds = events.filter(event => event.type === 'step/end')
    const progress = new Map<SessionSeq, { closedTurn: number; nextMessageIndex: number }>()
    for (const event of events) {
      if (event.type === 'debug/history-replay-progress' && event.data.replayId === this.replayId
        && event.data.pressureOutcome !== 'failed') progress.set(event.data.throughSeq, event.data)
    }
    if (admitTurn !== undefined && settleTurn === undefined && (window !== undefined || events.length === 0)) {
      const stored = events.filter(isReplaySource)
      let position = 0
      const batch: SourceEntry[] = []
      const turn: SourceEntry[] = []
      let cost = 0
      const canPair = window !== undefined && window > 1 && overlapBytes > 0 && events.length === 0
      let held: SourceEntry[] | undefined
      let heldBytes = 0
      const commit = async (entries: SourceEntry[], next?: SourceEntry[]) => {
        const first = stored[position]
        const points: ReplayPoint[] = []
        const append = (rows: SourceEntry[]) => () => {
          for (const entry of rows) {
            const event = stored[position++] ?? publish(entry)
            if (entry.type === 'turn/end') points.push([entry.index, event.seq, entry.turn])
          }
          return Promise.resolve()
        }
        await admitTurn(append(entries), first === undefined ? undefined : SessionSeq(Number(first.seq) - 1),
          next === undefined ? undefined : append(next))
        if (!points.length || points.at(-1)?.[0] !== (next ?? entries).at(-1)?.index) {
          throw new Error('replay turn was not appended')
        }
        await confirm(points)
      }
      const flush = async () => {
        if (!batch.length) return
        const rows = batch.splice(0)
        cost = 0
        if (!canPair) return commit(rows)
        const bytes = Buffer.byteLength(JSON.stringify(rows), 'utf8')
        if (held) {
          const prior = held
          held = undefined
          if (heldBytes + bytes <= overlapBytes) return commit(prior, rows)
          await commit(prior)
        }
        if (bytes >= overlapBytes) return commit(rows)
        held = rows
        heldBytes = bytes
      }
      for (const entry of sourceEntries(this.messages)) {
        turn.push(entry)
        if (entry.type !== 'turn/end') continue
        const end = storedTurnEnds[entry.turn - 1]
        const saved = end === undefined ? undefined : progress.get(end.seq)
        if (saved?.closedTurn === entry.turn && saved.nextMessageIndex === entry.index) {
          if (batch.length || position + turn.length > alreadyStored) throw new Error('replay progress is not a contiguous prefix')
          position += turn.length
        } else {
          // A turn is indivisible. Continuum enforces the precise limit even for a one-slot request.
          cost += Number(turn.some(item => item.type === 'user/message')) + Number(turn.some(item => item.type === 'assistant/message'))
          for (const item of turn) batch.push(item)
          if (window === undefined || cost >= window) await flush()
        }
        turn.length = 0
      }
      await flush()
      if (held) await commit(held)
      return
    }
    let closedTurns = 0
    let stepEndSeq: SessionSeq | undefined
    for (const entry of sourceEntries(this.messages)) {
      const stored = alreadyStored > 0
      if (stored) alreadyStored -= 1
      if (entry.type === 'turn/end') {
        const closedThroughSeq = stored ? storedTurnEnds[closedTurns]?.seq : undefined
        const settled = closedThroughSeq === undefined ? undefined : progress.get(closedThroughSeq)
        if (settled?.closedTurn === entry.turn && settled.nextMessageIndex === entry.index) {
          closedTurns += 1
          continue
        }
        if (settleTurn !== undefined) {
          if (stepEndSeq === undefined) throw new Error('replay turn/end has no matching step/end')
          if (!await settleTurn(entry.turn, entry.index, stepEndSeq, closedThroughSeq)) return
        }
      }
      const appended = stored ? undefined : publish(entry)
      if (entry.type === 'step/end') stepEndSeq = appended?.seq ?? storedStepEnds[closedTurns]?.seq
      if (entry.type !== 'turn/end') continue
      const throughSeq = appended?.seq ?? storedTurnEnds[closedTurns]?.seq
      closedTurns += 1
      if (throughSeq === undefined) throw new Error('replay turn/end has no source event')
      await checkpoint(entry.index, throughSeq, entry.turn)
    }
  }
}

/**
 * Build native per-turn history for the creation-only compatibility RPC.
 * @param messages - ordered historical user and assistant messages.
 * @returns constructor-seed events, without invoking adapters or tools.
 */
export function buildHistorySeed(messages: readonly StandardHistoryMessage[]): readonly SessionEvent[] {
  const draft = Session.create(SessionId('history-import-draft'))
  for (const entry of sourceEntries(messages)) appendSource(draft, entry)
  // oxlint-disable-next-line typescript/no-deprecated -- The constructor seed is the existing Session.create input.
  return draft.snapshotEvents()
}
