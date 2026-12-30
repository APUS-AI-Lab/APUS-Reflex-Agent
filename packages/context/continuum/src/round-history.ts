import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'

/**
 * Detect an explicit instruction to answer without prior history.
 * @param text - Current user input, not a retrieved passage.
 * @returns Whether the request forbids historical lookup and optional historical evidence.
 */
export function historyDisabled(text: string): boolean {
  return /(?:不要|禁止|不允许|请勿|不得)(?:使用|参考|查询|读取|检索|调用)(?:任何|我的|之前的)?(?:历史|记忆|以往对话)|仅(?:依据|根据|使用)本轮/iu.test(text)
    || /\b(?:do not|don't|never) (?:use|consult|read|search|access) (?:my |any |the )?(?:history|memory|past conversations)\b/iu.test(text)
}

interface DispatchFact {
  readonly type: string
  readonly seq: number
  readonly data: unknown
}

function fact(event: DispatchFact | undefined, type: string, sessionId: SessionId): Record<string, unknown> | undefined {
  const data = event?.data
  return event?.type === type && data !== null && typeof data === 'object' && 'sessionId' in data && data.sessionId === sessionId
    ? { ...data } : undefined
}

/** Find the most recent settled work delivery in this turn. A preview is not delivery.
 * @param session - Exact owner of the dispatch and response.
 * @param events - Committed prefix available for this request.
 * @param turn - Active user turn.
 * @param step - Exclusive upper bound, also used during reconstruction.
 * @returns The last confirmed work revision, if any.
 */
export function deliveredWorkRevision(session: Session, events: readonly SessionEvent[], turn: number, step: number) {
  for (let i = events.length - 1; i >= session.inheritedEventCount; i--) {
    const event = events[i]
    if (event?.type === 'turn/start' && event.data.turn === turn) break
    const settled = fact(event, 'llm/dispatch-settled', session.id)
    if (!settled || !offset(settled.dispatchSeq) || !offset(settled.settlementSeq)
      || settled.dispatchSeq >= settled.settlementSeq || settled.settlementSeq >= i) continue
    const call = fact(events[settled.dispatchSeq], 'llm/dispatch', session.id)
    const reply = events[settled.settlementSeq]
    if (!call || !offset(call.prefixEnd) || call.prefixEnd >= settled.dispatchSeq || call.turn !== turn
      || reply?.type !== 'assistant/message' || reply.data.interrupted || !reply.data.message.content.length
      || reply.data.prefixEnd !== call.prefixEnd || reply.data.turn !== turn || reply.data.step !== call.step
      || reply.data.step >= step) continue
    const projection = events[call.prefixEnd]
    if (projection?.type !== 'continuum/history-projection') continue
    const { workInput, retainedMessageIds, retainedCount, work } = projection.data
    if (workInput && projection.data.turn === turn && projection.data.step === call.step && work?.phase !== 'prepared'
      && retainedCount === retainedMessageIds.length && new Set(retainedMessageIds).size === retainedCount
      && retainedMessageIds.includes(`work-${workInput.digest}`)) return workInput.revision
  }
}

function snapshotReceipt(event: DispatchFact | undefined) {
  if (event?.type !== 'debug/history-replay') return
  const { receipt } = event.data as { receipt?: { sessionId?: SessionId; snapshotId?: string; canPrompt?: boolean } }
  if (receipt?.sessionId && receipt.canPrompt === true && receipt.snapshotId && /^[a-f0-9]{64}$/u.test(receipt.snapshotId)) {
    return { sessionId: receipt.sessionId, snapshotId: receipt.snapshotId }
  }
}

function offset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

// The SDK owns these events. Read only a matching, durable replay; a progress checkpoint is not a receipt.
interface Replay {
  id: string | undefined
  fingerprint: string
  count: number
  messages: number
  turns: number
  tail: string[][]
  open?: string[] | undefined
  valid: boolean
  step?: 'open' | 'closed' | undefined
  system?: boolean
  checkpoints: Map<number, { turn: number; messages: number }>
}

/** Identify completed inference rounds without renewing inherited input or re-recording dispatches. */
export class RecentRounds {
  private cursor = 0
  private readonly unconfirmed = new Set<number>()
  private readonly seen = new Set<string>()
  private readonly rounds: string[][] = []

  constructor(private readonly includeReplay = false) {}

  private replay: Replay | undefined
  private readonly imported = new Set<string>()
  private readonly positions = new Map<string, number>()

  /** Is this an imported message rather than current work?
   * @param id - Native message ID.
   * @returns True even when the original is now outside the window.
   */
  isImported(id: string): boolean { return this.imported.has(id) }

  /** Only a complete, still-visible native turn is eligible for transmission.
   * @param session - Owner of the current derived surface.
   * @param events - Authoritative log prefix.
   * @param surface - Messages offered to this particular request.
   * @param round - Ordered source references from the window.
   * @returns False on an omitted, changed or substituted member.
   */
  intact(session: Session, events: readonly SessionEvent[], surface: ReadonlyMap<string, Message>, round: readonly string[]): boolean {
    return round.every((id) => {
      const seq = this.positions.get(id)
      const event = seq === undefined ? undefined : events[seq]
      const original = event?.type === 'user/message' ? event.data : event?.type === 'assistant/message' ? event.data.message : undefined
      return !!event && !!original && original.id === id && isDeepStrictEqual(original, surface.get(id))
        && isDeepStrictEqual(original, session.deriveEventMessage(event))
    })
  }

  private observeReplay(event: SessionEvent, sessionId: SessionId): void {
    const type: string = event.type
    if (type === 'debug/history-replay-intent') {
      const { version, replayId, fingerprint, messageCount } = event.data as {
        version?: number
        replayId?: string
        fingerprint?: string
        messageCount?: number
      }
      if (replayId && fingerprint && offset(messageCount)) {
        this.replay = { id: replayId, fingerprint, count: messageCount, messages: 0, turns: 0, tail: [],
          valid: version === 1 && !this.replay, checkpoints: new Map() }
      }
      return
    }
    const pending = this.replay
    if (!pending) return
    if (type === 'session/end-seed' && pending.id === undefined) {
      if (pending.valid && !pending.open) this.rounds.push(...pending.tail)
      this.replay = undefined
      return
    }
    if (type === 'debug/history-replay-progress') {
      const progress = event.data as { replayId?: string; throughSeq?: number; closedTurn?: number; nextMessageIndex?: number }
      const checkpoint = offset(progress.throughSeq) && pending.checkpoints.get(progress.throughSeq)
      if (!checkpoint || progress.replayId !== pending.id || checkpoint.turn !== progress.closedTurn
        || checkpoint.messages !== progress.nextMessageIndex) pending.valid = false
      return
    }
    if (type === 'debug/history-replay') {
      const { version, replayId, fingerprint, receipt } = event.data as {
        replayId?: string
        fingerprint?: string
        version?: number
        receipt?: Record<string, unknown>
      }
      if (receipt?.canPrompt !== true) return
      this.replay = undefined
      if (version !== 1 || !pending.valid || pending.open || replayId !== pending.id || fingerprint !== pending.fingerprint
        || receipt.sessionId !== sessionId || receipt.replayId !== replayId || receipt.sourcePersistence !== 'durable'
        || receipt.failedCandidates !== 0 || receipt.uncoveredSources !== 0 || pending.count !== pending.messages
        || receipt.replayedMessages !== pending.messages || receipt.replayedTurns !== pending.turns
        || !(receipt.historyMode === 'continuum-active' && receipt.indexPersistence === 'durable'
          || receipt.historyMode === 'native' && receipt.indexPersistence === 'not-applicable')) return
      this.rounds.push(...pending.tail)
      this.rounds.splice(0, Math.max(0, this.rounds.length - 50))
      return
    }
    if (event.type === 'turn/start') {
      if (pending.open || event.data.turn !== pending.turns + 1) pending.valid = false
      pending.open = []
      pending.step = undefined
    } else if (event.type === 'step/start' || event.type === 'step/end') {
      const start = event.type === 'step/start'
      if (!pending.open || event.data.turn !== pending.turns + 1 || event.data.step !== 1
        || pending.step !== (start ? undefined : 'open')) pending.valid = false
      pending.step = start ? 'open' : 'closed'
    } else if (event.type === 'system/message') {
      if (pending.system || pending.step !== 'open' || pending.messages || event.data.turn !== 1 || event.data.step !== 1) pending.valid = false
      pending.system = true
    } else if (event.type === 'turn/end') {
      if (pending.step !== 'closed') pending.valid = false
      if (!pending.open?.length || event.data.turn !== pending.turns + 1 || event.data.reason.kind !== 'completed') pending.valid = false
      if (pending.open) pending.tail.push(pending.open)
      if (pending.tail.length > 50) pending.tail.shift()
      pending.open = undefined
      pending.turns++
      pending.checkpoints.set(event.seq, { turn: pending.turns, messages: pending.messages })
    } else if (event.type === 'assistant/message' || (event.type === 'user/message' && event.data.source.kind === 'user')) {
      const id = event.type === 'user/message' ? event.data.id : event.data.message.id
      const expected = pending.id === undefined ? id
        : createHash('sha256').update(JSON.stringify([pending.id, event.type, pending.messages])).digest('hex')
      if (!pending.system || pending.step !== 'open') pending.valid = false
      if (!pending.open || id !== expected || this.seen.has(id) || (event.type === 'user/message' && pending.open.length > 0)
        || (event.type === 'assistant/message' && (event.data.interrupted || event.data.prefixEnd !== undefined
          || event.data.step !== 1 || event.data.turn !== pending.turns + 1
          || event.data.message.source.provider !== 'imported-history'))) pending.valid = false
      pending.messages++
      this.imported.add(id)
      this.seen.add(id)
      pending.open?.push(id)
    }
  }

  /**
   * Check whether a message already belongs to a completed round, including a round older than the window.
   * @param id - Native message identity.
   * @returns Whether ordinary tail selection must defer to round selection.
   */
  owns(id: string): boolean { return this.seen.has(id) }

  /**
   * Test membership independently of this step's delivery decision.
   * @param id - A local source message identity.
   * @returns Whether a recent round, selected or not, owns this original.
   */
  includes(id: string): boolean { return this.rounds.some(round => round.includes(id)) }

  /**
   * Fold newly available dispatch settlements and their exact request projections.
   * @param sessionId - Owner of the dispatch records; an inherited fork prefix is not a local dispatch.
   * @param events - Complete committed native prefix, indexed by event sequence.
   * @param inherited - Event count inherited from a different session, not local dispatches.
   * @returns The input introduced by each observed round and its output, oldest first.
   * @throws When a completed projected reply cannot be verified against the actual dispatch.
   */
  read(sessionId: SessionId, events: readonly SessionEvent[], inherited = 0): readonly (readonly string[])[] {
    // Creation-only SDK seeds have a closed native prefix instead of a replay receipt. Never promote a fork or a live log.
    if (this.includeReplay && !this.cursor && !inherited && events[0]?.type === 'turn/start') {
      const end = events.findIndex(event => event.type === 'session/end-seed')
      if (end > 0 && events.slice(0, end).every(event => event.type === 'turn/start' || event.type === 'turn/end'
        || event.type === 'step/start' || event.type === 'step/end' || event.type === 'system/message'
        || (event.type === 'user/message' && event.data.source.kind === 'user')
        || (event.type === 'assistant/message' && event.data.message.source.provider === 'imported-history'))) {
        this.replay = { id: undefined, fingerprint: '', count: 0, messages: 0, turns: 0, tail: [], valid: true, checkpoints: new Map() }
      }
    }
    // An SDK snapshot preserves the source replay's message IDs. Never count a parent's live dispatch as a child round.
    if (this.includeReplay && !this.cursor && inherited > 0) {
      const source = snapshotReceipt(events[inherited - 1])
      const local = source && events.slice(inherited).find(event => snapshotReceipt(event)?.sessionId === sessionId)
      if (source && local && snapshotReceipt(local)?.snapshotId === source.snapshotId) {
        for (const event of events.slice(0, inherited)) {
          if (event.type === 'user/message' && event.data.source.kind === 'user') this.positions.set(event.data.id, event.seq)
          if (event.type === 'assistant/message' && !event.data.interrupted) this.positions.set(event.data.message.id, event.seq)
          this.observeReplay(event, source.sessionId)
        }
      }
    }
    for (let i = Math.max(inherited, this.cursor); i < events.length; i++) {
      const entry = events[i]
      if (entry?.type === 'user/message' && entry.data.source.kind === 'user') this.positions.set(entry.data.id, entry.seq)
      if (entry?.type === 'assistant/message' && !entry.data.interrupted) this.positions.set(entry.data.message.id, entry.seq)
      if (this.includeReplay && entry) this.observeReplay(entry, sessionId)
      if (entry?.type === 'assistant/message' && entry.data.prefixEnd !== undefined && !entry.data.interrupted
        && entry.data.message.content.length && events[entry.data.prefixEnd]?.type === 'continuum/history-projection') {
        this.unconfirmed.add(i)
      }
      const settlement = fact(entry, 'llm/dispatch-settled', sessionId)
      if (!settlement || !offset(settlement.dispatchSeq) || !offset(settlement.settlementSeq)
        || settlement.dispatchSeq >= settlement.settlementSeq || settlement.settlementSeq >= i) continue
      const dispatch = fact(events[settlement.dispatchSeq], 'llm/dispatch', sessionId)
      const answer = events[settlement.settlementSeq]
      if (!dispatch || !offset(dispatch.prefixEnd) || dispatch.prefixEnd >= settlement.dispatchSeq
        || answer?.type !== 'assistant/message' || answer.data.interrupted || !answer.data.message.content.length
        || answer.data.prefixEnd !== dispatch.prefixEnd
        || dispatch.turn !== answer.data.turn || dispatch.step !== answer.data.step) continue
      for (let n = dispatch.prefixEnd; n >= 0; n--) {
        const event = events[n]
        if (event?.type === 'step/start') break
        if (event?.type !== 'continuum/history-projection' || event.data.turn !== dispatch.turn || event.data.step !== dispatch.step) continue
        const ids = event.data.retainedMessageIds
        if (event.data.work?.phase === 'prepared' || event.data.retainedCount !== ids.length
          || new Set(ids).size !== ids.length || this.seen.has(answer.data.message.id)) break
        this.unconfirmed.delete(settlement.settlementSeq)
        // The detached note can precede the question. Older dispatches put it last.
        const ref = event.data.workInput
        const native = ref ? ids.filter(id => id !== `work-${ref.digest}`) : ids
        const introduced = native.filter(id => !this.seen.has(id))
        introduced.push(answer.data.message.id)
        for (const id of introduced) this.seen.add(id)
        this.rounds.push(introduced)
        if (this.rounds.length > 50) this.rounds.shift()
        break
      }
    }
    this.cursor = events.length
    if (this.unconfirmed.size) throw new Error('Cannot confirm the dispatch of a prior projected reply; check the session recorder')
    return this.rounds
  }
}
