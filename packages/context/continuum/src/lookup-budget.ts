/** Bound archive exploration during the first answer after a native replay. No source text is retained. */
import { createHash } from 'node:crypto'
import { memorySources } from './memory-sources.ts'
import { historyDisabled } from './round-history.ts'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, lastAssistantStreamChunk, type ToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-agent'

const contributions = new Set(['counter', 'condition', 'direct', 'matches', 'dispute', 'requires', 'effective', 'interval',
  'compare', 'includes', 'same', 'tendency', 'premise', 'supplement', 'response', 'add', 'average', 'split'])
const lookups = new Set(['history_search', 'history_read', 'reflex_memory', 'memory_search'])
const finalInstruction = 'History lookup is finished. Answer now from the available evidence. State what is known and what is missing. '
  + 'Do not infer a total from only some of its parts or treat a missing value as zero. A failed lookup does not establish absence.'

/** One goal's progress, not read authority. Fingerprints never retain tool text. */
export class LookupProgress {
  private readonly seen = new Set<string>()
  private observations = 0
  private gains = 0

  /** New classified contributions, distinct from previously unseen text. */
  get contributions(): number { return this.gains }

  /** Count parsed observations, including duplicates. Unrecognized output is not a duplicate. */
  get count(): number { return this.observations }

  private mark(source: string, text: string): void {
    const normalized = text.replace(/\s+/gu, ' ').trim()
    if (!normalized) return
    this.observations++
    this.seen.add(createHash('sha256').update(JSON.stringify([source, normalized])).digest('hex'))
  }

  /** Count new archive excerpts, but require a classified contribution for ranked memory pages.
   * @param tool - Name from the completed lookup.
   * @param result - Its original output, before supervision adds advice.
   * @param boundary - First event outside the replayed history, when applicable.
   * @returns Whether this result advances the lookup.
   */
  gained(tool: string, result: Pick<ToolResultMessage, 'content' | 'isError'>, boundary?: number): boolean {
    const before = this.contributions
    const fresh = this.observe(tool, result, boundary)
    return tool === 'memory_search' ? this.contributions > before : fresh
  }

  /** Observe original returns in call order, never interpreting an error or an empty page as absence.
   * @param tool - Name from the corresponding tool call.
   * @param result - Returned blocks from the same call.
   * @param boundary - First event outside the replayed history, when applicable.
   * @returns Whether a new source-bound observation was added.
   */
  observe(tool: string, result: Pick<ToolResultMessage, 'content' | 'isError'>, boundary = Number.MAX_SAFE_INTEGER): boolean {
    if (result.isError || !lookups.has(tool)) return false
    const before = this.seen.size
    for (const block of result.content) {
      if (block.type !== 'text') continue
      const text = block.text
      if (tool === 'history_search') {
        for (const match of text.matchAll(/^- event #(\d+) offset \d+: …(.+)…$/gmu)) {
          const seq = Number(match[1])
          if (Number.isSafeInteger(seq) && seq < boundary && match[2]) this.mark(`event:${seq}`, match[2])
        }
      } else if (tool === 'history_read') {
        const page = /^Source event #(\d+), characters (\d+)–(\d+) of (\d+):\n\n/u.exec(text)
        if (!page) continue
        const seq = Number(page[1])
        const size = Number(page[3]) - Number(page[2])
        if (Number.isSafeInteger(seq) && seq < boundary && size > 0 && Number(page[3]) <= Number(page[4])
          && text.startsWith('\n\n[', page[0].length + size)) this.mark(`event:${seq}`, text.slice(page[0].length, page[0].length + size))
      } else if (tool === 'memory_search') this.observeMemory(text)
      else this.observeFragments(text)
    }
    return this.seen.size !== before
  }

  private observeMemory(text: string): void {
    // The renderer inserts at most one presentation line before the exact UTF-16 excerpt.
    const header = /^\[memory:.+ revision:\d+ sources:(\[.*\]) (?:record-content|assistant-source)-utf16:\[(\d+),(\d+)\) omitted:\w+\]\n/gmu
    let row: RegExpExecArray | null
    while ((row = header.exec(text))) {
      const source = row[1]
      const size = Number(row[3]) - Number(row[2])
      if (!source || !Number.isSafeInteger(size) || size <= 0) continue
      let start = header.lastIndex
      const ends = (end: number) => end === text.length || text.startsWith('\n[memory:', end)
      let note = ''
      if (!ends(start + size)) {
        const newline = text.indexOf('\n', start)
        if (newline < 0 || !ends(newline + 1 + size)) continue
        note = text.slice(start, newline)
        start = newline + 1
      }
      const excerpt = text.slice(start, start + size)
      header.lastIndex = start + size
      if (!excerpt.trim()) continue
      // A new record number, page offset, or presentation rank alone cannot settle a condition.
      this.mark(source, excerpt)
      for (const label of note.matchAll(/Goal \d+: (\w+)\b/gu)) {
        if (!label[1] || !contributions.has(label[1])) continue
        const before = this.seen.size
        this.mark(`${source}:${label[0]}`, excerpt)
        if (this.seen.size !== before) this.gains++
      }
    }
  }

  private observeFragments(text: string): void {
    const restored = /^Restored (\d+:\d+) \((\d+) characters\)\.$/u.exec(text)
    if (restored?.[1] && Number(restored[2]) > 0) {
      this.mark('restored', restored[1])
      return
    }
    if (!text.startsWith('{')) return
    let result: unknown
    try {
      result = JSON.parse(text)
    } catch {
      // A truncated result does not establish another readable block.
      return
    }
    if (!result || typeof result !== 'object' || !('matches' in result) || !Array.isArray(result.matches)) return
    for (const item of result.matches as readonly unknown[]) {
      if (item && typeof item === 'object' && 'reference' in item && typeof item.reference === 'string'
        && /^\d+:\d+$/u.test(item.reference) && 'excerpt' in item && typeof item.excerpt === 'string') this.mark(`fragment:${item.reference}`, item.excerpt)
    }
  }
}

// Only specialize an unambiguous item count. A repair mentioned in a time interval or a list of other actions is not the unit.
const itemQuestion = new RegExp(
  String.raw`\b(?:how many|number of) ([\p{L}\d -]{1,80}?) `
  + String.raw`(?:(?:(?:did|have|had|has) )?(?:i|you|we|they|he|she)|were|have been) (?:have to )?([^?.!;\n]+)`, 'iu')
const nonItemUnit = /\b(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?|dollars?|euros?|pounds?|repairs?|replacements?|times?)$/iu
const changeVerb = /^(?:replace[ds]?|repair(?:ed)?|fix(?:ed)?|swapped)\b/iu

function countsChangedItems(query: string): boolean {
  const match = itemQuestion.exec(query)
  if (match) {
    const [, unit, predicate] = match
    if (!unit || !predicate || nonItemUnit.test(unit.trim())) return false
    return predicate.split(/\s*,\s*(?:(?:or|and)\s+)?|\s+(?:or|and)\s+/iu).every(action => changeVerb.test(action))
  }
  const actions = query.replace(/更换|替换|修理|维修/gu, '换修')
  return /换修(?:了|过)?(?:多少|几)(?:件|台|个|把|辆)/u.test(actions)
    && !/(?:、|或|和|以及)/u.test(actions.replace(/换修(?:(?:、|或|和|以及)换修)+/gu, '换修'))
}

class LookupWindow {
  readonly pending = new Map<string, string>()
  readonly evidence = new LookupProgress()
  readonly searches = new Map<string, string>()
  readonly emptyQueries = new Set<string>()
  rounds = 0
  misses = 0
  searched = false
  gained = false
  final = false
  delivered = false
  recallGap?: { turn: number; unavailable: boolean }
  gapNotice?: string
  countCheck = ''
  emptyStop: { turn: number; step: number; reasoning: boolean } | undefined
  recovery?: { turn: number; step: number; id: string; last: boolean }

  constructor(readonly boundary: number, readonly canRecover: boolean) {}

  observe(event: SessionEvent): void {
    if (event.type === 'assistant/message') {
      const { interrupted, message, stream } = event.data
      this.emptyStop = !interrupted && lastAssistantStreamChunk(stream, 'finish')?.reason.kind === 'stop'
        && message.content.every(block => block.type === 'reasoning' || (block.type === 'text' && !block.text.trim()))
        ? { turn: event.data.turn, step: event.data.step, reasoning: message.content.some(block => block.type === 'reasoning') } : undefined
    } else if (event.type === 'tool/call' && lookups.has(event.data.name)) {
      this.pending.set(event.data.callId, event.data.name)
    } else if (event.type === 'tool/result') {
      const message = event.data.message
      const tool = this.pending.get(message.toolCallId)
      const digest = this.searches.get(message.toolCallId)
      this.searches.delete(message.toolCallId)
      const block = message.content[0]
      if (digest && tool === 'history_search' && !message.isError && message.content.length === 1 && block?.type === 'text'
        && /^No match \(original conversation only; scanned \d+ message\(s\), matched 0\)\./u.test(block.text)) {
        this.emptyQueries.add(digest)
      }
      if (!tool) return
      this.pending.delete(message.toolCallId)
      this.searched = true
      if (this.evidence.gained(tool, message, this.boundary)) this.gained = true
    } else if (event.type === 'step/end' && this.searched) {
      this.rounds++
      this.misses = this.gained ? 0 : this.misses + 1
      this.searched = this.gained = false
    }
  }
}

/**
 * Restrict only the current replay answer. A new user input, turn end or disposal releases the restriction.
 * @param ctx - Memory plugin lifetime.
 * @param enabled - Current memory and coverage switches.
 * @param rounds - Maximum lookup-bearing model steps, not the number of individual calls.
 * @param misses - Consecutive steps without new history text or a classified memory contribution.
 * @param limits - Current per-session ceilings, not additional steps to grant.
 * @param progress - Settled lookup steps and the consecutive steps without new evidence.
 * @param planned - Allow a final direct answer after a reasoning-only recovery in active evidence mode.
 * @param canRead - Recheck local history permission before suggesting a source lookup.
 * @param supplementalCues - Add optional counting and empty-selection hints.
 * @returns The one steering message that must survive history projection for its scheduled step.
 */
export function installLookupBudget(
  ctx: Context, enabled: () => boolean, rounds: number, misses: number,
  limits?: WeakMap<Session, { readonly maxHistoryLookupSteps: number; readonly maxStalledLookups: number }>,
  progress?: WeakMap<Session, { readonly steps: number; readonly stalled: number }>,
  planned = false, canRead: () => boolean = () => false, supplementalCues = true,
): (session: Session, turn: number, step: number) => string | undefined {
  const replay = new WeakMap<Session, LookupWindow>()
  const windows = new WeakMap<Session, LookupWindow>()
  const reset = (session: Session, window?: LookupWindow) => {
    limits?.delete(session)
    if (window) {
      windows.set(session, window)
      progress?.set(session, { steps: 0, stalled: 0 })
    } else {
      windows.delete(session)
      progress?.delete(session)
    }
  }
  const exhausted = (session: Session, window: LookupWindow) => {
    const latest = limits?.get(session)
    return window.rounds >= (latest?.maxHistoryLookupSteps ?? rounds) || window.misses >= (latest?.maxStalledLookups ?? misses)
  }
  ctx.on('session/event', (session, event) => {
    const type: string = event.type
    if (type === 'debug/history-replay') {
      const { receipt } = event.data as { receipt?: { sessionId: string; canPrompt: unknown; historyMode: string } }
      replay.set(session, new LookupWindow(Number(event.seq), receipt?.sessionId === session.id
        && receipt.canPrompt === true && receipt.historyMode === 'continuum-active'))
      return
    }
    if (event.type === 'turn/start') {
      const window = replay.get(session)
      replay.delete(session)
      reset(session, window && enabled() ? window : undefined)
      return
    }
    if (event.type === 'turn/end') {
      reset(session)
      return
    }
    const window = windows.get(session)
    if (!window) return
    if (planned && window.canRecover && event.type === 'continuum/memory-recall-decision' && event.data.step === 1) {
      const { reason, turn } = event.data
      if (reason === 'unavailable' || (supplementalCues && ['empty-store', 'no-candidates', 'selection-empty'].includes(reason))) {
        window.recallGap = { turn, unavailable: reason === 'unavailable' }
      }
    }
    window.observe(event)
    if (event.type === 'step/end') progress?.set(session, { steps: window.rounds, stalled: window.misses })
  })
  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    const window = windows.get(agent.session)
    if (!window || message.source.kind !== 'user') return
    const current = new LookupWindow(window.boundary, window.canRecover)
    reset(agent.session, current)
    if (!supplementalCues || !planned || !current.canRecover || !enabled() || !canRead()) return
    const query = message.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n')
    if (historyDisabled(query)) return
    const rate = /\b(?:per|each|every|times an?) (?:hour|day|week|month|year)\b|每(?:个)?(?:小时|天|日|周|星期|月|年)/iu
    const pastCount = /\bhow many times (?:did|have|had|has|was|were)\b|\bnumber of (?:times|occasions)\b|几次|多少次|次数/iu
    const mentions = /\b(?:mentions?|mentioned|appearances?|occurrences? of the word)\b|提到|提及|出现了?几次/iu
    if (rate.test(query)) return
    if (pastCount.test(query)) {
      if (mentions.test(query)) return
      current.countCheck = 'Count distinct completed occurrences, not plans or repeated mentions. Separate events can share the same day. '
        + 'For a time window, verify each event falls inside it using explicit dates, relative dates or context. '
        + 'The statement date alone does not establish when the event happened. Give the confirmed subtotal first; '
        + 'list uncertain cases separately and state the assumption for any conditional total. '
        + 'If the total cannot be established, report insufficient evidence rather than assuming zero.'
    } else if (countsChangedItems(query)) {
      current.countCheck = 'For items repaired or replaced, count each affected item once. A replacement is one change, '
        + 'not both old and new items unless asked for physical inventory. Check whether the old item retired and the new one '
        + 'took over the same role. A gift alone neither proves nor rules this out. If uncertain, give the supported count '
        + 'and a conditional total using the same unit.'
    }
  })
  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    const window = windows.get(agent.session)
    if (!window?.canRecover || window.emptyStop?.turn !== turn || window.recovery?.last || !enabled() || signal.aborted
      || agent.inbox.nextStep.length || agent.inbox.nextTurn.length) return
    const previous = window.recovery
    if (previous && (!planned || !window.emptyStop.reasoning || window.emptyStop.step !== previous.step)) return
    const text = previous
      ? 'Give the user a brief, visible final answer now. If evidence is insufficient, state what cannot be determined. Do not call tools.'
      : 'Write the answer to the current question as plain text without calling tools.'
    const notice = createUserMessage({
      source: { kind: 'continuum-work', form: 'notice', summary: 'Missing visible answer' },
      content: [{ type: 'text', text }],
    })
    window.recovery = { turn, step: window.emptyStop.step + 1, id: notice.id, last: previous !== undefined }
    window.delivered = false
    agent.steer(notice)
  })
  ctx.on('system-prompt/assemble', async (_assembly, { agent, scope }, next) => {
    const result = await next()
    if (!agent || scope !== agent || !enabled()) return result
    const window = windows.get(agent.session)
    if (!window) return result
    const sections = window.countCheck && canRead() ? [...result.sections, {
      name: 'continuum:count-check', text: window.countCheck, interpolate: false as const,
    }] : result.sections
    if (!window.recovery && !window.final && !exhausted(agent.session, window)) {
      if (planned && window.canRecover && canRead() && window.misses > 0) {
        return { ...result, sections: [...sections, { name: 'continuum:lookup-gap', interpolate: false,
          text: 'Change the search direction only if a missing fact matters. Try the other endpoint, an earlier name or a related action. '
            + 'Read a matching original instead of repeating the same search. If no new lead exists, answer with the remaining uncertainty.' }] }
      }
      return sections === result.sections ? result : { ...result, sections }
    }
    window.final = true
    return { ...result, tools: [], sections: [...sections, {
      name: 'continuum:finish-history', text: finalInstruction, interpolate: false,
    }] }
  })
  ctx.on('tools/pre-execute', (exec, next) => {
    const session = exec.agent?.session
    if (!session) return next()
    const window = windows.get(session)
    if (!window) return next()
    // A step can lower the allowance after the tool catalogue has already been assembled.
    if (window.recovery || (enabled() && (window.final || (lookups.has(exec.name) && exhausted(session, window))))) {
      window.pending.delete(exec.callId)
      return Promise.resolve({ kind: 'deny' as const, reason: 'History lookup has ended. Answer from the evidence already available.' })
    }
    if (planned && window.canRecover && enabled() && canRead() && exec.name === 'history_search') {
      const args = exec.arguments
      if (args && typeof args === 'object' && 'query' in args && typeof args.query === 'string'
        && !('checkpoint' in args) && (!('session_id' in args) || args.session_id === session.id)) {
        const digest = createHash('sha256').update(args.query.trim().toLowerCase()).digest('hex')
        if (window.emptyQueries.has(digest)) return Promise.resolve({ kind: 'deny' as const,
          reason: 'This search already returned no matches. Try a different literal or state the gap; absence is not proven.' })
        window.searches.set(exec.callId, digest)
      }
    }
    if (planned && window.canRecover && enabled() && canRead() && exec.name === 'history_read') {
      const args = exec.arguments
      if (args && typeof args === 'object' && 'event' in args && typeof args.event === 'number'
        && !('checkpoint' in args) && (!('session_id' in args) || args.session_id === session.id)
        && !memorySources(session).readable.has(args.event)) {
        return Promise.resolve({ kind: 'deny' as const,
          reason: 'Not a readable message. Use history_search and read a returned event number, not a guessed offset.' })
      }
    }
    return next()
  })
  ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal }, next) => {
    const window = windows.get(agent.session)
    if (window?.recovery && !enabled()) return { kind: 'reject' as const, reason: 'Replay answering is no longer active.' }
    if (window?.canRecover && planned && step === 1 && !window.final && !window.recovery) {
      const decision = await next()
      const user = messages.findLast(m => m.source.kind === 'user')
      if (decision.kind !== 'enter' || signal.aborted || !user || windows.get(agent.session) !== window
        || window.recallGap?.turn !== turn || !enabled() || !canRead()
        || historyDisabled(user.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('\n'))) return decision
      const notice = createUserMessage({ source: { kind: 'continuum-work', form: 'notice', summary: 'Incomplete history' },
        content: [{ type: 'text', text: (window.recallGap.unavailable
          ? 'Automatic recall was unavailable. ' : 'No matching evidence was selected. ')
          + 'The visible history may be incomplete. '
          + 'If the answer depends on missing personal facts, use history_search and history_read in this session when permitted. '
          + 'For a total, check other names and related activities before treating a partial list as complete. '
          + 'For personal advice, check prior choices and resources. Match roles and dates to the exact question. '
          + (window.recallGap.unavailable ? 'Do not retry an unavailable service. ' : '')
          + 'Stop once the evidence suffices or searches add nothing.' }] })
      window.gapNotice = notice.id
      return { ...decision, messages: [...decision.messages, notice] }
    }
    if (!window?.final || !enabled()) return next()
    if (window.delivered) return { kind: 'reject' as const, reason: 'The final answer request returned another tool call.' }
    const decision = await next()
    if (decision.kind === 'enter') window.delivered = true
    return decision
  })
  ctx.on('agent/disposed', ({ agent }) => {
    replay.delete(agent.session)
    reset(agent.session)
  })
  return (session, turn, step) => {
    const window = windows.get(session)
    if (step === 1 && window?.recallGap?.turn === turn && enabled() && canRead()) return window.gapNotice
    const notice = window?.recovery
    return notice && notice.turn === turn && notice.step === step && enabled() ? notice.id : undefined
  }
}
