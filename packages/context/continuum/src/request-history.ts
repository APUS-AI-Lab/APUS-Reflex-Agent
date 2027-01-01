import { bindEvidenceGroup, minimumWitnesses } from './evidence-group.ts'
import { captureObservationEvidence } from './observation-evidence.ts'
import { clearDeliveryEvidence, deliveryEvidence, deliveryInput, deliveryOutput } from './request-delivery.ts'
import { evidenceNotice, evidenceRounds, type EvidenceBatch, type EvidenceClocks, type EvidenceNotice,
  type EvidenceSelection } from './evidence-use.ts'
import { isDeepStrictEqual } from 'node:util'
import type { WorkGroup, WorkSettings } from './work-context.ts'
import type { HistoryChoice } from './evidence-group.ts'
import type { WorkJudgement } from './persistence.ts'
import { localReadbacks, memorySources } from './memory-sources.ts'
import { observeAssistantSources } from './source-excerpt.ts'
import { historyDisabled, RecentRounds } from './round-history.ts'
import type { Context } from '@deepseek-ai/cordis'
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import type { AssistantMessage, GenerateOptions, Message, ToolCallId } from '@deepseek-ai/dsh-llm'
import { canonicalHeader, RequestHistory, type Session, type SessionEvent, type SessionSeq } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-goal'
import type TokenMeter from '@deepseek-ai/dsh-token-meter'
import { estimateMessage, estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate'
import type { ContinuumMemorySwitchDecision } from './policy.ts'

/** Identify task snapshots across the merge-extensible message-source package boundary. */
function hasTaskSection(message: Message, protectFrame = false): boolean {
  const source: { readonly kind: string; readonly sections?: unknown } = message.source
  if (source.kind !== 'runtime-context' || !Array.isArray(source.sections)) return false
  return source.sections.some((section: unknown) => typeof section === 'object' && section !== null
    && 'name' in section && (section.name === 'continuum:task' || (protectFrame && section.name === 'system3:task-frame')))
}

function toolCallIds(message: AssistantMessage): ToolCallId[] {
  return message.content.flatMap(block => block.type === 'tool-call' ? [block.id] : [])
}

/** Check one assistant message and the contiguous results that follow it. */
function isCompleteToolGroup(group: readonly Message[]): boolean {
  const [assistant, ...results] = group
  if (assistant?.role !== 'assistant') return false
  const calls = toolCallIds(assistant)
  const unanswered = new Set(calls)
  return calls.length === results.length && unanswered.size === calls.length
    && results.every(result => result.role === 'tool' && unanswered.delete(result.toolCallId))
}

// Collapse copies only as whole protocol units. A conflicting ID is not a second grant.
function uniqueInputs(messages: readonly Message[]): readonly Message[] {
  const seen = new Map<string, readonly Message[]>()
  const calls = new Map<ToolCallId, readonly Message[]>()
  const ambiguous = new Set<Message>()
  const result: Message[] = []
  for (let i = 0; i < messages.length;) {
    const first = messages[i]
    if (!first) throw new Error('Missing request message')
    const ids = first.role === 'assistant' ? toolCallIds(first) : []
    const unit = messages.slice(i, i + 1 + ids.length)
    if (ids.length && !isCompleteToolGroup(unit)) {
      // Do not join receipts across a gap or abandon unrelated identity checks.
      i++
      while (messages[i]?.role === 'tool') i++
      continue
    }
    i += unit.length
    const prior = seen.get(first.id)
    if (prior && isDeepStrictEqual(prior, unit)) continue
    if (unit.some(m => seen.has(m.id)) || new Set(unit.map(m => m.id)).size !== unit.length) {
      throw new Error('Conflicting message or tool identities in request history')
    }
    for (const id of ids) {
      const previous = calls.get(id)
      if (previous) for (const m of [...previous, ...unit]) ambiguous.add(m)
      calls.set(id, unit)
    }
    for (const m of unit) seen.set(m.id, unit)
    result.push(...unit)
  }
  if (ambiguous.size) return result.filter(m => !ambiguous.has(m))
  return result.length === messages.length ? messages : result
}

interface RecallGrant {
  readonly coverage?: Pick<EvidenceSelection, 'message' | 'rows'> | undefined
  readonly selection?: EvidenceSelection | undefined
  readonly required: readonly string[]
  readonly current: () => boolean
  readonly premises: readonly string[]
}

interface LookupGrant {
  readonly selection?: EvidenceBatch | undefined
  readonly users: readonly string[]
  readonly premises: readonly string[]
  readonly current: () => boolean
  readonly calls: readonly ToolCallId[]
  readonly recall?: string | undefined
  readonly result?: string | undefined
  readonly qualifies: readonly { call?: ToolCallId; recall?: string; included: boolean }[]
}

/** Remove incomplete groups and propagate missing prerequisites in either direction. */
function checkLookupGroups(messages: readonly Message[], grants: ReadonlyMap<ToolCallId, LookupGrant>,
  recent: Set<string>, mandatory: Set<string>, originals: ReadonlySet<string>) {
  const groups = new Map<ToolCallId, readonly Message[]>()
  for (const [index, call] of messages.entries()) {
    if (call.role !== 'assistant' || !recent.has(call.id)) continue
    const ids = toolCallIds(call)
    if (!ids.some(id => grants.has(id))) continue
    const group = messages.slice(index, index + 1 + ids.length)
    const intact = isCompleteToolGroup(group) && group.every((result) => {
      if (!recent.has(result.id)) return false
      if (result.role !== 'tool' || result.isError) return true
      const expected = grants.get(result.toolCallId)?.result
      return expected === undefined || (result.content.length === 1 && result.content[0]?.type === 'text'
        && result.content[0].text === expected)
    })
    for (const member of group) {
      if (!intact) recent.delete(member.id)
      else if (member.role === 'tool' && !member.isError && grants.has(member.toolCallId)) groups.set(member.toolCallId, group)
    }
  }
  const remove = (id: ToolCallId) => {
    for (const member of groups.get(id) ?? []) {
      recent.delete(member.id)
      if (member.role === 'tool') groups.delete(member.toolCallId)
    }
  }
  // No iteration adds a message. A cycle survives only if all its original quotes fit.
  let size: number
  do {
    size = groups.size + mandatory.size
    for (const [id, grant] of grants) {
      if ((grant.recall && !mandatory.has(grant.recall)) || grant.calls.some(key => !groups.has(key))
        || grant.users.some(key => !originals.has(key) || (!mandatory.has(key) && !recent.has(key)))) remove(id)
      for (const dependent of grant.qualifies) {
        if (dependent.included && groups.has(id)) continue
        if (dependent.call) remove(dependent.call)
        if (dependent.recall) mandatory.delete(dependent.recall)
      }
    }
  } while (groups.size + mandatory.size < size)
}

function isLookup(name: string): boolean {
  return name === 'history_read' || name === 'history_search' || name === 'memory_search'
}

/** Earlier lookups must stand alone. Never elevate a side effect or a failed sibling as evidence. */
function lookupEvidence(group: readonly Message[]): boolean {
  const [assistant, ...results] = group
  return assistant?.role === 'assistant'
    && assistant.content.every(block => block.type !== 'tool-call' || isLookup(block.name))
    && results.every(result => result.role === 'tool' && !result.isError
      && result.content.some(block => block.type === 'text' && block.text.trim()))
}

/** Only identical, successful, read-only history calls can replace one another as an entire pair.
 * @param group - One native assistant call followed by its paired result.
 * @returns A stable content key, or nothing for incomplete or non-lookup operations.
 */
export function historyPairKey(group: readonly Message[]): string | undefined {
  const [assistant, result] = group
  if (group.length !== 2 || assistant?.role !== 'assistant' || assistant.content.length !== 1
    || result?.role !== 'tool' || result.isError || !result.content.every(block => block.type === 'text')) return undefined
  const call = assistant.content[0]
  if (call?.type !== 'tool-call' || call.id !== result.toolCallId || !isLookup(call.name)) return undefined
  return JSON.stringify([call.name, call.arguments, result.content])
}

/** Price an assembled request when the optional meter service is absent. */
function estimateRequestWithoutMeter(request: GenerateOptions): number {
  const header = canonicalHeader({
    config: { provider: request.provider, model: request.model },
    ...request.tools !== undefined ? { tools: request.tools } : {},
  })
  return estimateToolsTokens(header)
    + request.messages.reduce((total, message) => total + estimateMessage(message), 0)
}

/** A single step's precomputed group order and live source authorization. */
export interface WorkPlan {
  readonly longTaskEvidence?: boolean
  readonly turn: number
  readonly step: number
  readonly groups: readonly WorkGroup[]
  readonly current: () => boolean
  readonly evidence?: WorkJudgement
  readonly historyVotes?: readonly WorkJudgement[]
  readonly notice?: string
  /** Optional source clocks are usable only beside the unchanged messages that supplied their dates. */
  readonly dates?: { note: Message; sources: readonly Message[]; current: () => boolean }
  readonly shadow?: boolean
  /** Relative to the configured default, not the preceding step. */
  readonly budgetChoice?: 'decrease' | 'default' | 'increase' | undefined
}

/** A tie-breaker for competing groups, not evidence that two commands had the same effect.
 * Only previously authorized, complete groups can show that output lines were already available.
 */
function repeatedOutput(messages: readonly Message[], work: WorkPlan, prices: ReadonlyMap<string, number>): boolean {
  const latest = work.groups[0]
  if (!latest || latest.ids.length < 2) return false
  const byId = new Map<string, Message>(messages.map(message => [message.id, message]))
  const missing = new Set<string>()
  for (const id of latest.ids.slice(1)) {
    const result = byId.get(id)
    if (result?.role !== 'tool' || result.isError) return false
    for (const block of result.content) {
      if (block.type !== 'text' || /\bexit code:\s*[1-9]/iu.test(block.text)) return false
      for (const line of block.text.split('\n')) if (line.trim()) missing.add(line)
    }
  }
  if (!missing.size) return false
  for (const group of work.groups.slice(1)) {
    if (!prices.has(JSON.stringify(group.ids))) continue
    for (const id of group.ids.slice(1)) {
      const prior = byId.get(id)
      if (prior?.role !== 'tool' || prior.isError) continue
      for (const block of prior.content) {
        if (block.type !== 'text') continue
        for (const line of block.text.split('\n')) missing.delete(line)
        if (!missing.size) return true
      }
    }
  }
  return false
}

/** Select complete authorized messages, retaining their original order. */
export class ContinuumRequestHistory extends RequestHistory {
  private readonly work = new WeakMap<Session, WorkPlan>()
  private readonly recentPlans = new WeakMap<Session, WorkPlan>()

  /** Bind the independently judged history window for final projection.
   * @param session - Owner of the current step.
   * @param plan - History candidates and their own votes, or undefined to clear the previous step.
   */
  bindRecent(session: Session, plan?: WorkPlan): void {
    if (plan) this.recentPlans.set(session, plan)
    else this.recentPlans.delete(session)
  }
  private readonly rounds = new WeakMap<Session, RecentRounds>()
  private readonly pendingView = new WeakMap<Session, {
    observe: (dispatchSeq: SessionSeq) => void
    seq: number
    turn: number
    step: number
    receipts: Set<string>
    choices: readonly HistoryChoice[]
    toolIds: ReadonlySet<string>
    input?: string | undefined
  }>()
  private readonly dispatched = new WeakMap<Session, {
    receipts: Set<string>
    choices: readonly HistoryChoice[]
    toolIds: ReadonlySet<string>
    turn: number
    input?: string | undefined
  }>()

  /** @param session - Reader of the prior dispatch.
   * @param visible - Messages still present in the independently selected history.
   * @returns Only exact, authorized excerpts whose original carrier survived.
   */
  retainedRecallRows(session: Session, visible: ReadonlyMap<string, Message>) {
    const rows: { id: string; row: import('./retrieval.ts').MemoryCandidate }[] = []
    const grants = this.historicalRecalls.get(session)
    const rounds = this.rounds.get(session)
    if (!grants || !rounds || !this.config.historyAllowed?.()) return rows
    for (const [id, message] of visible) {
      if (message.source.kind !== 'continuum-memory' || !rounds.owns(id)) continue
      const grant = grants.get(id)
      const prior = grant?.coverage
      if (!prior || !isDeepStrictEqual(message, prior.message) || !grant.current()) continue
      for (const row of prior.rows) if (message.source.recordIds.includes(row.record.id)) rows.push({ id, row })
    }
    return rows
  }

  /** Bind coverage to an intact receipt in this very view. Never deduplicate facts by wording.
   * @param session - Current reader and original dispatch owner.
   * @param visible - Final history preview after the independent history judgement.
   * @param candidate - New authorized interval, not merely its record ID.
   * @returns The retained message carrying the entire interval, or undefined for a new quote.
   */
  coveringRecall(session: Session, visible: ReadonlyMap<string, Message>, candidate: import('./retrieval.ts').MemoryCandidate) {
    if (!candidate.excerpt) return
    for (const { id, row } of this.retainedRecallRows(session, visible)) {
      if (row.record.id === candidate.record.id && row.record.revision === candidate.record.revision
        && row.sourceLength === candidate.sourceLength && row.record.kind === candidate.record.kind
        && isDeepStrictEqual(row.record.sourceTimes, candidate.record.sourceTimes)
        && isDeepStrictEqual(row.record.supersedes, candidate.record.supersedes)
        && isDeepStrictEqual(row.record.attachmentDerivations, candidate.record.attachmentDerivations)
        && row.record.scope === candidate.record.scope && isDeepStrictEqual(row.record.sourceRefs, candidate.record.sourceRefs)
        && row.excerptStart <= candidate.excerptStart && row.excerptEnd >= candidate.excerptEnd
        && row.excerpt.slice(candidate.excerptStart - row.excerptStart, candidate.excerptEnd - row.excerptStart)
          === candidate.excerpt) return id
    }
  }

  /**
   * Verify that the initiating recall or tool result crossed the current turn's dispatch boundary.
   * @param session - Exact session that owns the frozen selection.
   * @param receipt - Native recall or tool call identity, qualified by kind.
   * @returns False after a restart or when only a preview or an unbound projection exists.
   */
  delivered(session: Session, receipt: string): boolean { return this.dispatched.get(session)?.receipts.has(receipt) === true }

  /** Recover the joint selections that reached the last request, never a preview or a discarded candidate.
   * @param session - Owner of the actual dispatch.
   * @returns Native source receipts only. The reader must recheck each original and its scope.
   */
  deliveredGroups(session: Session): readonly (readonly string[])[] {
    return this.deliveredChoices(session).map(choice => [...new Set(choice.receipts.flat())])
  }

  /** Read the original ballot and actually dispatched witnesses, without granting access to their text.
   * @param session - Session containing the matching projection and dispatch.
   * @returns Confirmed history decisions, or an empty list after revocation or turn end.
   */
  deliveredChoices(session: Session): readonly HistoryChoice[] {
    return this.config.historyAllowed?.() ? this.dispatched.get(session)?.choices ?? [] : []
  }

  /** Map recent tool output to the exact visible intervals of original user events.
   * @param session - Session that submitted the request.
   * @param input - Original user message of this task.
   * @param turn - Active turn, never a previous request with the same text.
   * @param limit - Maximum number of distinct sources to expose.
   * @returns Coordinates and receipts, not a new grant or a copy of the full text.
   */
  deliveredReadbacks(session: Session, input: string, turn: number, limit: number) {
    const result = new Map<SessionSeq, { messageId: string; receipt: string; start: number; end: number }>()
    const view = this.dispatched.get(session)
    if (!view?.toolIds.size || view.turn !== turn || view.input !== input || !this.config.historyAllowed?.()) return result
    const messages = session.deriveMessages()
    const start = messages.findLastIndex(m => m.source.kind === 'user')
    const original = messages[start]
    if (!original || original.id !== input) return result
    // oxlint-disable-next-line typescript/no-deprecated -- Same native event check as the final tool projection.
    const events = session.snapshotEvents()
    const users = memorySources(session).users
    for (const { messages: group } of this.nativeToolGroups(session, messages, events, start, turn).reverse()) {
      const assistant = group[0]
      if (!assistant) continue
      for (const tool of group.slice(1)) {
        if (tool.role !== 'tool' || !view.toolIds.has(tool.id) || !view.receipts.has(`call:${tool.toolCallId}`)) continue
        const seen = localReadbacks(session, [original, assistant, tool], input, limit - result.size)
        for (const [seq, row] of seen) {
          const source = users.get(seq)
          if (!source || !isDeepStrictEqual(session.deriveEventMessage(source), source.data) || result.has(seq)) continue
          const span = row.visible ?? { start: 0, end: row.text.length }
          if (span.end > span.start) result.set(seq, { messageId: tool.id, receipt: `call:${tool.toolCallId}`, ...span })
        }
        if (result.size >= limit) return result
      }
    }
    return result
  }

  /**
   * Keep automatic retrieval separate from Jev's recent-round choices.
   * @param session - Owner of the original message.
   * @param id - Native identity of a human source, never a quoted text match.
   * @returns Whether the source belongs to one of the last fifty completed rounds.
   */
  recentSource(session: Session, id: string): boolean { return this.rounds.get(session)?.includes(id) === true }
  private readonly historicalRecalls = new WeakMap<Session, Map<string, RecallGrant>>()

  /** Bind an immutable selection to one step. Neither comparison nor dispatch repeats its decisions.
   * @param session - Owner of the authorized message groups.
   * @param plan - Current references and a live permission check, or undefined to discard a previous selection.
   */
  bindWork(session: Session, plan?: WorkPlan): void {
    if (plan) this.work.set(session, plan)
    else this.work.delete(session)
  }
  private readonly meter: TokenMeter | undefined
  private readonly lookupGrants = new WeakMap<Session, Map<ToolCallId, LookupGrant>>()
  private readonly limits = new WeakMap<Session, { turn: number; step: number; allowed: ReadonlySet<number>; recall?: string }>()
  private readonly dependencies = new WeakMap<Session, {
    id: string
    required: readonly string[]
    turn?: number
    step?: number
    isCurrent?: () => boolean
  }>()

  /** Recheck the actual lookup grant before projecting the tool result and its matching call.
   * @param session - Owning session.
   * @param callId - Original memory search invocation.
   * @param current - Live read and version check; a restored session has no implicit grant.
   * @param calls - Earlier calls whose successful results must accompany this quote.
   * @param recall - Earlier automatic recall required by this result, if any.
   * @param result - Exact authorized tool output, when known.
   * @param qualifies - Earlier quotes that now require this result and whether it still includes their premise.
   * @param premises - Authorized first-hand record IDs in this specific returned text, not in the search pool.
   * @param users - User statements required for interpreting the complete returned group.
   * @param selection - Already authorized, rendered excerpts and the judgement for this exact page.
   */
  guardLookup(session: Session, callId: ToolCallId, current: () => boolean,
    calls: readonly ToolCallId[] = [], recall?: string, result?: string, qualifies: LookupGrant['qualifies'] = [],
    premises: readonly string[] = [], users: readonly string[] = [], selection?: EvidenceBatch): void {
    const checks = this.lookupGrants.get(session) ?? new Map<ToolCallId, LookupGrant>()
    const goal = () => this.ctx.get('sessionProjections')?.stateOf(session, 'goal')?.current?.goal
    const owner = goal()
    checks.set(callId, {
      users: [...users], calls: [...calls], recall, result, qualifies: [...qualifies], premises: [...premises],
      selection: this.config.evidenceUse ? selection : undefined,
      current: () => {
        const active = goal()
        return owner?.id === active?.id && owner?.revision === active?.revision && current()
      },
    })
    this.lookupGrants.set(session, checks)
  }

  /** Restrict this step to the pre-authorized historical source positions.
   * @param session - actual native Session.
   * @param turn - request turn.
   * @param step - request step within the turn.
   * @param allowed - event positions from the authorized prefix before ranking.
   * @param recall - only the new, bounded recall can enter the restricted view.
   */
  restrictHistory(session: Session, turn: number, step: number, allowed: ReadonlySet<number>, recall?: string): void {
    this.limits.set(session, { turn, step, allowed, ...(recall === undefined ? {} : { recall }) })
  }

  /** Forget a previous attempt's authority before another pre-step can return an empty or failed result.
   * @param session - native Session of the new attempt.
   */
  clearRecall(session: Session): void {
    this.dependencies.delete(session)
  }

  /** Require retained, human-authored sources for this recall only.
   * @param session - native session owning the recall and its evidence.
   * @param messageId - exact ID of the new recall message.
   * @param requiredIds - original statements which must survive projection together.
   * @param position - Owning step and independent authorization checks for retrieval and historical reuse.
   */
  guardRecall(session: Session, messageId: string, requiredIds: readonly string[],
    position?: {
      turn: number
      step: number
      isCurrent?: () => boolean
      historical?: () => boolean
      premises?: readonly string[]
      selection?: EvidenceSelection | undefined
      coverage?: RecallGrant['coverage']
    }): void {
    const { historical, selection, coverage, premises = [], ...scope } = position ?? {}
    const required = [...new Set(requiredIds)]
    this.dependencies.set(session, { id: messageId, required, ...scope })
    if (historical && this.config.evidencePlan?.mode === 'active') {
      const history = this.historicalRecalls.get(session) ?? new Map<string, RecallGrant>()
      const owner = this.ctx.get('sessionProjections')?.stateOf(session, 'goal')?.current?.goal
      const kept = this.config.evidenceUse ? selection : undefined
      history.set(messageId, { required, coverage, selection: kept, premises: [...premises], current: () => {
        const latest = this.ctx.get('sessionProjections')?.stateOf(session, 'goal')?.current?.goal
        return latest?.id === owner?.id && latest?.revision === owner?.revision && historical()
      } })
      this.historicalRecalls.set(session, history)
    }
  }

  constructor(
    ctx: Context,
    private readonly memory: { state(): ContinuumMemorySwitchDecision },
    private readonly config: {
      readonly workInput?: (session: Session, turn: number, step: number, saved?: unknown, visible?: readonly Message[]) =>
      ReturnType<import('./work-persistence.ts').WorkJournal['input']>
      readonly answerNotice?: ((session: Session, turn: number, step: number) => string | undefined) | undefined
      readonly historyRetainTokens?: number
      readonly historyRetainRange?: WorkSettings['historyRetainRange']
      readonly evidenceRecall?: boolean | undefined
      readonly evidenceUse?: boolean | undefined
      readonly evidencePlan?: {
        readonly mode?: 'off' | 'shadow' | 'active'
        readonly verifyPremises?: boolean | undefined
        readonly groupedEvidence?: boolean | undefined
      } | undefined
      readonly historyAllowed?: () => boolean
      readonly historyGeneration?: (session: Session) => (() => boolean) | undefined
      readonly evidenceCoverageMode?: 'off' | 'shadow' | 'active' | undefined
      readonly conflict?: { readonly queryMode?: 'off' | 'shadow' | 'active'; readonly writeMode?: 'off' | 'shadow' | 'active' } | undefined
    },
  ) {
    const range = config.historyRetainRange
    const base = config.historyRetainTokens
    if (range && (![range.min, range.max].every(value => Number.isSafeInteger(value) && value > 0)
      || range.min > range.max || (base !== undefined && (!Number.isSafeInteger(base) || range.min > base || base > range.max)))) {
      throw new RangeError('Expected positive integer tokens: historyRetainRange.min <= historyRetainTokens <= historyRetainRange.max')
    }
    super(ctx)
    this.meter = ctx.get('tokenMeter')
    ctx.on('session/event', (session, event) => {
      const view = this.pendingView.get(session)
      if (view && Object.is(event.type, 'llm/dispatch')) {
        const data: unknown = event.data
        if (typeof data === 'object' && data && 'sessionId' in data && data.sessionId === session.id
          && 'prefixEnd' in data && data.prefixEnd === view.seq && 'turn' in data && data.turn === view.turn
          && 'step' in data && data.step === view.step) {
          const { observe, ...confirmed } = view
          this.dispatched.set(session, confirmed)
          observe(event.seq)
        }
        this.pendingView.delete(session)
      }
      if (event.type === 'turn/end') {
        clearDeliveryEvidence(session)
        this.pendingView.delete(session)
        this.dispatched.delete(session)
        this.lookupGrants.delete(session)
        this.dependencies.delete(session)
        this.historicalRecalls.delete(session)
        this.work.delete(session)
        this.recentPlans.delete(session)
      }
    })
  }

  /** Reconstruct the original selection, never a new judgement or a copy in dialogue history.
   * @param session - Live Session or the exact detached prefix at dispatch.
   * @param prefix - Log-only projection sequence recorded by the dispatcher.
   * @returns The verified message sequence, including the versioned task view.
   */
  restoreWorkInput(session: Session, prefix: SessionSeq): Message[] {
    // oxlint-disable-next-line typescript/no-deprecated -- Validate the exact dispatch prefix, not the current live turn.
    const event = session.snapshotEvents()[prefix]
    if (event?.type !== 'continuum/history-projection' || !event.data.workInput) throw new Error('Work reference missing')
    const { turn, step, workInput, retainedMessageIds: ids, retainedCount } = event.data
    const keep = new Set(ids.filter(id => id !== `work-${workInput.digest}`))
    const result = session.deriveMessages().filter(m => keep.has(m.id))
    const input = this.config.workInput?.(session, turn, step, workInput, result)
    const index = input ? ids.indexOf(input.message.id) : -1
    if (!input || index < 0) throw new Error('Cannot authorize the recorded work view')
    result.splice(index, 0, input.message)
    if (result.length !== retainedCount || !isDeepStrictEqual(result.map(m => m.id), ids)) {
      throw new Error('Work view does not match the recorded projection')
    }
    return result
  }

  /**
   * Tell the recall filter whether a new recall would displace the previous one.
   * @returns True when active memory limits the request to the latest recall.
   */
  replacesPriorRecall(): boolean {
    const state = this.memory.state()
    return state.enabled && state.mode === 'active'
  }

  override allowsSummaryCompaction(_session: Session): boolean {
    return !this.replacesPriorRecall()
  }

  /**
   * Block one active request that a known window cannot hold. The projection event already recorded `capacityStatus:
   * 'unknown'` when the route supplied no window; a known window is checked here before dispatch.
   * @param request - exact messages, tools, route and output reservation being dispatched.
   * @param contextWindow - adapter-owned combined input/output capacity, when known.
   */
  override assertRequestFits(request: GenerateOptions, contextWindow: number | undefined): void {
    const state = this.memory.state()
    if (!state.enabled || state.mode !== 'active') return
    if (this.config.evidencePlan?.mode === 'active') {
      if (!Number.isSafeInteger(contextWindow) || !contextWindow || contextWindow < 1) {
        throw new Error('Continuum evidence delivery requires a known model capacity before dispatch')
      }
      if (!Number.isSafeInteger(request.maxTokens) || !request.maxTokens || request.maxTokens < 1) {
        throw new Error('Continuum evidence delivery requires an explicit output reservation before dispatch')
      }
    }
    if (contextWindow === undefined) return
    const inputTokens = this.meter?.measureRequest(request) ?? estimateRequestWithoutMeter(request)
    const outputTokens = request.maxTokens ?? 0
    const totalTokens = inputTokens + outputTokens
    if (totalTokens <= contextWindow) return
    throw new LlmError(
      `Continuum active request needs ${totalTokens} tokens (${inputTokens} input + ${outputTokens} output), `
      + `exceeding the ${contextWindow}-token context window before dispatch`,
      CONTEXT_WINDOW_EXCEEDED_CODE,
    )
  }

  /** Capture the exact pre-dispatch view before requesting a semantic decision.
   * @param session - Source session.
   * @param plan - Candidate view, not a final dispatch.
   * @param evidence - Prepared request identity and source bindings.
   * @returns Its actual projection event, or undefined if invalidated.
   */
  prepareWorkBatch(session: Session, plan: WorkPlan, evidence: WorkJudgement): SessionEvent<'continuum/history-projection'> | undefined {
    if (!plan.current()) return undefined
    let prepared: SessionEvent<'continuum/history-projection'> | undefined
    const previous = this.work.get(session)
    this.bindWork(session, { ...plan, evidence })
    try {
      this.project(session, session.deriveMessages(), plan, (event) => { prepared = event })
      return prepared
    } finally { this.bindWork(session, previous) }
  }

  /** Try the same selection as dispatch without appending a projection or advancing source observations.
   * @param session - Session whose current grants must authorize this view.
   * @param messages - Original messages available at this position.
   * @param position - Turn and step being prepared.
   * @param pending - Accepted input not yet appended to the Session. Only human input is mandatory.
   * @param evidenceOnly - Exclude optional work when identifying sources already covered by the other lanes.
   * @returns A provisional view; dispatch always checks the current grants again.
   */
  preview(
    session: Session, messages: readonly Message[], position: { turn: number; step: number }, pending: readonly Message[] = [],
    evidenceOnly = false,
  ): Message[] {
    const known = new Set(messages.map(message => message.id))
    const next = pending.filter(message => !known.has(message.id))
    return this.select(session, next.length ? [...messages, ...next] : messages, position, false, undefined, next,
      evidenceOnly ? 'evidence' : 'delivery')
  }

  override project(
    session: Session,
    messages: readonly Message[],
    position: { readonly turn: number; readonly step: number },
    capture?: (event: SessionEvent<'continuum/history-projection'>) => void,
  ): Message[] {
    return this.select(session, messages, position, true, capture)
  }

  /** Only an active request-history owner can retain optional evidence inputs. */
  get collectsEvidence() { return this.config.evidenceUse === true && this.config.evidencePlan?.mode === 'active' }

  private readonly references = new WeakMap<WorkPlan, EvidenceNotice>()

  /** Stage a non-human message through the existing pre-step commit. Preview never reserves space.
   * @param session - Live owner of the plan.
   * @param position - Current turn and step.
   * @param input - Human request to which all references belong.
   * @param pending - Already selected messages, including any pending recall.
   * @param settings - Current bounded reference and byte allowances.
   * @param clocks - Already authorized statement metadata, with a live grant check.
   * @returns The optional notice to record, not a delivery receipt.
   */
  prepareEvidence(session: Session, position: { turn: number; step: number }, input: string,
    pending: readonly Message[], settings: WorkSettings, clocks?: EvidenceClocks) {
    const plan = this.recentPlans.get(session)
    if (!this.config.evidenceUse || this.config.evidencePlan?.mode !== 'active' || !plan || plan.shadow
      || plan.turn !== position.turn || plan.step !== position.step) return
    this.references.delete(plan)
    try {
      if (!plan.current() || !this.config.historyAllowed?.()) return
      const native = session.deriveMessages()
      const known = new Set(native.map(m => m.id))
      const next = pending.filter(m => !known.has(m.id))
      let candidate: EvidenceNotice | undefined
      this.select(session, [...native, ...next], position, false, undefined, next, 'delivery', (view, events) => {
        const start = view.findLastIndex(m => m.source.kind === 'user')
        if (view[start]?.id !== input) return
        const groups = this.nativeToolGroups(session, view, events, start, position.turn, true)
        candidate = evidenceNotice(session, view, events, groups, settings, this.work.get(session), clocks,
          this.historicalRecalls.get(session), this.lookupGrants.get(session))
      })
      if (!candidate || !plan.current() || !this.config.historyAllowed()) return
      this.references.set(plan, candidate)
      return candidate.note
    } catch (_error) {
      // Only optional preparation is discarded. The normal projection and commit still report their own errors.
      return undefined
    }
  }

  private withEvidence(session: Session, surface: readonly Message[], view: Message[], plan: WorkPlan, remaining: number) {
    const candidate = this.references.get(plan)
    if (!candidate || remaining <= 0) return view
    try {
      const header = session.requestHeader()
      const window = session.requestContext()?.contextWindow
      const reserve = header?.config.maxTokens
      const [note, duplicate] = surface.filter(m => m.id === candidate.note.id)
      if (!header || !window || !Number.isSafeInteger(window) || !reserve || reserve < 1 || !Number.isSafeInteger(reserve)
        || !note || duplicate || !isDeepStrictEqual(note, candidate.note) || !candidate.matches(view)
        || (this.meter?.estimateMessage(note) ?? estimateMessage(note)) > remaining) return view
      const keep = new Set(view.map(m => m.id))
      const next = surface.filter(m => m === note || keep.has(m.id))
      if (next.length !== view.length + 1 || !view.every((m, i) => m === next[i])) return view
      const request = { ...header.config, messages: next, toolHistory: session.toolHistory(),
        ...(header.tools ? { tools: header.tools } : {}) }
      const size = this.meter?.measureRequest(request) ?? estimateRequestWithoutMeter(request)
      if (Number.isSafeInteger(size) && size > 0 && size + reserve <= window && plan.current() && this.config.historyAllowed?.()) {
        return next
      }
    } catch (_error) {
      // Admission of the original request is still checked by assertRequestFits.
      return view
    }
    return view
  }

  private nativeToolGroups(session: Session, messages: readonly Message[], events: readonly SessionEvent[], inputIndex: number,
    turn: number, includeWork = false) {
    const checks = this.lookupGrants.get(session)
    const groups: { messages: Message[]; step: number; lookup: boolean }[] = []
    const native = new Map<string, SessionEvent<'assistant/message' | 'tool/result'>>()
    const calls = new Map<ToolCallId, SessionEvent<'tool/call'>['data']>()
    for (const event of events) {
      if (event.type === 'tool/call' && event.data.turn === turn) calls.set(event.data.callId, event.data)
      if ((event.type === 'assistant/message' || event.type === 'tool/result') && event.data.turn === turn) {
        native.set(event.data.message.id, event)
      }
    }
    for (let start = inputIndex + 1; start < messages.length; start++) {
      const call = messages[start]
      if (call?.role !== 'assistant') continue
      const prior = native.get(call.id)
      if (prior?.type !== 'assistant/message' || !isDeepStrictEqual(call, prior.data.message)) continue
      const ids = toolCallIds(call)
      const lookup = call.content.some(block => block.type === 'tool-call' && isLookup(block.name))
      if (!ids.length || (!lookup && !includeWork) || prior.data.interrupted || !call.content.every((block) => {
        if (block.type !== 'tool-call') return block.type === 'text' || block.type === 'reasoning'
        if (block.name === 'memory_search') return checks?.get(block.id)?.current() === true
        const original = calls.get(block.id)
        // Mixed batches cannot promote a history tool as an ordinary workspace operation.
        const eligible = lookup ? isLookup(block.name) && this.config.historyAllowed?.() === true
          : block.name !== 'search_shared_history' && block.name !== 'reflex_memory'
        return eligible && original?.step === prior.data.step && original.name === block.name && original.arguments === block.arguments
      })) continue
      const group = messages.slice(start, start + 1 + ids.length)
      if (!isCompleteToolGroup(group) || (lookup && !lookupEvidence(group))) continue
      if (group.slice(1).every((message) => {
        const original = native.get(message.id)
        if (message.role !== 'tool') return false
        const expected = checks?.get(message.toolCallId)?.result
        if (expected !== undefined && (message.content.length !== 1 || message.content[0]?.type !== 'text'
          || message.content[0].text !== expected)) return false
        if (original?.type !== 'tool/result' || original.data.step !== prior.data.step) return false
        // A recorded omission changes visible text, not the call identity. Never restore the hidden original.
        const visible = session.deriveEventMessage(original)
        return visible?.role === 'tool' && visible.toolCallId === original.data.message.toolCallId
          && visible.isError === original.data.message.isError && isDeepStrictEqual(message, visible)
      })) {
        groups.push({ messages: group, step: prior.data.step, lookup })
      }
      start += group.length - 1
    }
    return groups
  }

  /** Offer previously dispatched evidence only after its five mandatory rounds.
   * @param session - Owner of the dispatch history and temporary read grants.
   * @param messages - Current native message surface, never an earlier rendered prompt.
   * @param position - Step preparing a work judgement.
   * @param settings - Active work limits for task premises, independent of recent-round nominations.
   * @returns Intact groups from the current question, newest first, with live read checks.
   */
  olderEvidence(session: Session, messages: readonly Message[], position: { turn: number; step: number },
    settings?: WorkSettings): WorkGroup[] {
    if (this.config.evidencePlan?.mode !== 'active' || (!this.config.evidencePlan.groupedEvidence && position.step <= 6) || !this.config.historyAllowed?.()) return []
    const input = messages.findLastIndex(row => row.source.kind === 'user' && row.role === 'user')
    if (input < 0) return []
    // oxlint-disable-next-line typescript/no-deprecated
    const events = session.snapshotEvents()
    const tracker = this.rounds.get(session) ?? new RecentRounds(this.config.evidencePlan.groupedEvidence)
    this.rounds.set(session, tracker)
    const rounds = evidenceRounds(tracker.read(session.id, events, session.inheritedEventCount), messages)
    if (rounds.length <= 5) return []
    const surface = new Map<string, Message>(messages.map(row => [row.id, row]))
    const replay: WorkGroup[] = []
    if (this.config.evidencePlan.groupedEvidence) for (const round of rounds.slice(0, -5).reverse()) {
      const ids = round.filter(id => surface.get(id)?.role !== 'system')
      if (!ids.length || !tracker.intact(session, events, surface, ids)) continue
      const imported = tracker.isImported(ids[0] ?? '')
      if (!imported && (!ids.some(id => surface.get(id)?.source.kind === 'user')
        || !ids.every(id => surface.get(id)?.content.every(block => block.type === 'text')))) continue
      replay.push({ ids, priority: 1, replayRound: true, readEvidence: () => this.config.historyAllowed?.() === true })
    }
    if (position.step <= 6 || input < 0) return replay
    const optional = new Set(rounds.slice(0, -5).flat())
    const groups: WorkGroup[] = []
    const history = this.historicalRecalls.get(session)
    const active = settings?.mode === 'active' && (settings.longTaskEvidence || this.config.evidencePlan.verifyPremises)
    const mandatory = new Set(rounds.slice(-5).flat())
    let remaining = active ? settings.maxRefs : 0
    const claimed = new Set<string>()
    const claim = (keys: readonly string[], time: number) => {
      if (!active || time < Date.now() - settings.maxAgeMs) return false
      const fresh = [...new Set(keys)].filter(key => !claimed.has(key))
      if (!fresh.length || fresh.length > remaining) return false
      for (const key of fresh) claimed.add(key)
      remaining -= fresh.length
      return true
    }
    for (const row of messages.slice(input + 1).reverse()) {
      if (row.source.kind !== 'continuum-memory' || !this.rounds.get(session)?.owns(row.id)) continue
      const grant = history?.get(row.id)
      if (!grant?.current() || grant.required.some(id => !messages.some(m => m.id === id && (m.source.kind === 'user' || m.role === 'tool')))) continue
      const original = events.findLast(event => event.type === 'user/message' && event.data.id === row.id)
      if (original?.type === 'user/message' && isDeepStrictEqual(original.data, row)) {
        const keys = grant.premises.filter(key => row.source.kind === 'continuum-memory' && row.source.recordIds.includes(key))
        const task = claim(keys, original.time)
        if (mandatory.has(row.id) || (!optional.has(row.id) && !task)) continue
        groups.push({ ids: [row.id], priority: 1, readEvidence: grant.current,
          ...(task ? { taskEvidence: true, taskRole: 'premise' } : {}) })
      }
    }
    const checks = this.lookupGrants.get(session)
    const lookups: WorkGroup[] = []
    for (const { messages: group } of this.nativeToolGroups(session, messages, events, input, position.turn).reverse()) {
      const inWindow = group.slice(1).every(row => optional.has(row.id))
      if (!inWindow && (!active || !this.config.evidencePlan.groupedEvidence
        || !group.every(row => tracker.owns(row.id) && !mandatory.has(row.id)))) continue
      const grants = group.flatMap(row => row.role === 'tool' ? checks?.get(row.toolCallId) ?? [] : [])
      const question = messages[input]
      const source = active && events.findLast(e => e.type === 'assistant/message' && e.data.message.id === group[0]?.id)
      const premises: string[] = []
      const originals: SessionEvent<'user/message'>[] = []
      let confirmed = 0
      if (source && question && group[0]) for (const tool of group.slice(1)) {
        if (tool.role !== 'tool') break
        const grant = checks?.get(tool.toolCallId)
        if (grant?.result && grant.premises.length) {
          premises.push(...grant.premises)
        } else if (!grant && this.config.evidencePlan.groupedEvidence) {
          const read = localReadbacks(session, [question, group[0], tool], question.id, settings.maxRefs)
          if (!read.size) break
          for (const seq of read.keys()) {
            const event = events[seq]
            if (event?.type !== 'user/message' || event.seq >= source.seq) continue
            originals.push(event)
            premises.push(`source:${event.seq}`)
          }
          if (![...read.keys()].every(seq => originals.some(event => event.seq === seq))) break
        } else break
        confirmed++
      }
      const current = () => this.config.historyAllowed?.() === true && grants.every(grant => grant.current())
        && originals.every(event => isDeepStrictEqual(event.data, session.deriveEventMessage(event))
          && isDeepStrictEqual(event.data, surface.get(event.data.id)))
      const task = source && current() && confirmed === group.length - 1
        && grants.every(g => g.result && g.premises.length) && claim([...new Set(premises)], source.time)
      if (!inWindow && !task) continue
      const ids: string[] = group.map(row => row.id)
      if (this.config.evidencePlan.groupedEvidence && inWindow) {
        // A plain response to this exact lookup can travel with it, never with a different tool or hidden reasoning.
        const round = rounds.find(row => group.slice(1).every(tool => row.includes(tool.id)))
        const answer = surface.get(round?.at(-1) ?? '')
        if (round && answer?.role === 'assistant' && answer.content.every(block => block.type === 'text')
          && tracker.intact(session, events, surface, [answer.id])) ids.push(answer.id)
      }
      lookups.push({ ids, priority: 1,
        ...(task ? { taskEvidence: true, taskRole: 'premise' } : {}), readEvidence: current })
    }
    const sources = [...lookups, ...groups]
    if (!this.config.evidencePlan.groupedEvidence) return sources
    return [...sources.map(group => group.taskEvidence ? { ...group, jointEvidence: true } : group), ...replay]
  }

  /** Admit only intact current-task additions. Existing evidence and its cost have already been settled. */
  private addWork(session: Session, surface: readonly Message[], core: Message[], eligible: Message[], plan: WorkPlan,
    groups: readonly WorkGroup[], remaining: number): Message[] {
    const present = new Set<string>(core.map(m => m.id))
    const offered = new Map<string, Message>(eligible.map(m => [m.id, m]))
    const header = session.requestHeader()
    const capacity = session.requestContext()?.contextWindow
    const input = surface.findLastIndex(m => m.source.kind === 'user')
    if (input < 0 || !plan.current()) return core
    // oxlint-disable-next-line typescript/no-deprecated -- Validate task origins against this session, never a cached quote.
    const events = session.snapshotEvents()
    const native = this.nativeToolGroups(session, surface, events, input, plan.turn, true)
    const tools = new Set(native.filter(group => !group.lookup).map(group => JSON.stringify(group.messages.map(m => m.id))))
    const statements = new Set<string>()
    for (const event of events) {
      if (event.type !== 'assistant/message' || event.data.turn !== plan.turn || event.data.interrupted) continue
      const message = event.data.message
      if (message.content.every(b => b.type === 'text') && isDeepStrictEqual(session.deriveEventMessage(event), offered.get(message.id))) {
        statements.add(message.id)
      }
    }
    let result = core
    for (const group of groups.toSorted((a, b) => a.priority - b.priority)) {
      const [id] = group.ids
      if (!id || group.ids.some(key => present.has(key) || !offered.has(key)) || group.requires?.some(key => !present.has(key))) continue
      if (group.ids.length > 1 ? !tools.has(JSON.stringify(group.ids)) : id !== plan.notice && !statements.has(id)) continue
      const addition = group.ids.flatMap(key => offered.get(key) ?? [])
      const cost = addition.reduce((sum, m) => sum + (this.meter?.estimateMessage(m) ?? estimateMessage(m)), 0)
      if (cost > remaining) continue
      const ids = new Set([...present, ...group.ids])
      const next = surface.filter(m => ids.has(m.id))
      if (next.length !== ids.size) continue
      if (header && capacity !== undefined && header.config.maxTokens !== undefined) {
        const request = { ...header.config, messages: next, toolHistory: session.toolHistory(),
          ...(header.tools ? { tools: header.tools } : {}) }
        if ((this.meter?.measureRequest(request) ?? estimateRequestWithoutMeter(request)) + header.config.maxTokens > capacity) continue
      }
      for (const key of group.ids) present.add(key)
      remaining -= cost
      result = next
    }
    return plan.current() && this.config.historyAllowed?.() !== false ? result : core
  }

  private select(
    session: Session,
    messages: readonly Message[],
    position: { readonly turn: number; readonly step: number },
    record: boolean,
    capture?: (event: SessionEvent<'continuum/history-projection'>) => void,
    pending: readonly Message[] = [],
    pass: 'delivery' | 'evidence' | 'work' = 'delivery',
    inspect?: (view: readonly Message[], events: readonly SessionEvent[]) => void,
  ): Message[] {
    const state = this.memory.state()
    if (state.enabled && state.mode === 'active') messages = uniqueInputs(messages)
    const nativeSurface = messages
    const plan = this.work.get(session)
    const active = state.enabled && state.mode === 'active' && plan?.turn === position.turn && plan.step === position.step
      && plan.current() ? plan : undefined
    const separate = this.recentPlans.get(session)
    const independent = separate?.turn === position.turn && separate.step === position.step
    // A legacy caller binds one joint plan. Independent callers settle history before pricing any task additions.
    const live = !independent || pass === 'work' ? active : undefined
    const recentPlan = independent ? state.enabled && state.mode === 'active' && separate.current() ? separate : undefined : live
    const answerNotice = this.config.answerNotice?.(session, position.turn, position.step)
    const dates = independent ? separate.dates : live?.dates
    messages = messages.filter(message => message.source.kind !== 'continuum-work'
      || live?.notice === message.id || answerNotice === message.id || dates?.note.id === message.id)
    const checks = this.lookupGrants.get(session)
    const revoked = new Set<ToolCallId>()
    // Only one unambiguous failure may be shown without a successful lookup's read grant.
    const results = new Map<ToolCallId, 'failure' | 'success' | 'ambiguous'>()
    for (const message of messages) {
      if (message.role !== 'tool') continue
      const id = message.toolCallId
      results.set(id, results.has(id) ? 'ambiguous' : message.isError ? 'failure' : 'success')
    }
    const latestQuestion = messages.findLastIndex(message => message.role === 'user' && message.source.kind === 'user')
    const currentInput = messages[latestQuestion]
    for (const [index, message] of messages.entries()) {
      if (message.role !== 'assistant') continue
      if (message.content.some(block => block.type === 'tool-call' && block.name === 'memory_search' && results.get(block.id) !== 'failure'
        && (results.get(block.id) !== 'success' || index < latestQuestion || !state.enabled || state.mode !== 'active'
          || !checks?.get(block.id)?.current()))) {
        for (const id of toolCallIds(message)) revoked.add(id)
      }
    }
    if (revoked.size) messages = messages.filter(message => message.role === 'tool' ? !revoked.has(message.toolCallId)
      : message.role !== 'assistant' || !toolCallIds(message).some(id => revoked.has(id)))
    if (!state.enabled || state.mode !== 'active') {
      return this.config.evidenceRecall ? messages.filter(message => message.source.kind !== 'continuum-memory') : [...messages]
    }
    // Existing Session event-read migration is deferred; this view only reads committed source events.
    // oxlint-disable-next-line typescript/no-deprecated
    const events = session.snapshotEvents()
    if (record && this.config.evidenceCoverageMode === 'active') observeAssistantSources(session, events)
    const limit = this.limits.get(session)
    const restricted = limit?.turn === position.turn && limit.step === position.step ? limit : undefined
    const permitted = new Set<string>()
    let currentTurnStart = -1
    const mandatory = new Set<string>()
    for (const event of events) {
      if (restricted?.allowed.has(Number(event.seq))) {
        if (event.type === 'user/message' && event.data.source.kind === 'user') permitted.add(String(event.data.id))
        if (event.type === 'assistant/message') permitted.add(String(event.data.message.id))
      }
      if (event.type === 'turn/start') {
        currentTurnStart = Number(event.seq)
        mandatory.clear()
        continue
      }
      if (Number(event.seq) <= currentTurnStart || event.type !== 'user/message') continue
      if (event.data.source.kind === 'user') mandatory.add(String(event.data.id))
    }
    for (const message of pending) {
      if (message.role === 'user' && message.source.kind === 'user') mandatory.add(message.id)
    }
    const currentGoal = this.ctx.get('sessionProjections')?.stateOf(session, 'goal')?.current?.goal
    let latestRecall: string | undefined
    let latestRuntimeContext: Message | undefined
    for (const message of messages) {
      if (message.role === 'system' || message.role === 'developer'
        || (message.source.kind === 'continuum-work' && message.id === answerNotice)) mandatory.add(String(message.id))
      const sourceKind: string = message.source.kind
      if (sourceKind === 'runtime-context') latestRuntimeContext = message
      if (message.source.kind === 'continuum-memory') latestRecall = String(message.id)
      if (currentGoal !== undefined && message.source.kind === 'goal'
        && message.source.goalId === currentGoal.id && message.source.revision === currentGoal.revision) {
        mandatory.add(String(message.id))
      }
    }
    const protectFrame = (independent || !!live && !live.shadow) && !restricted
    if (latestRuntimeContext !== undefined && hasTaskSection(latestRuntimeContext, protectFrame)) {
      mandatory.add(String(latestRuntimeContext.id))
    }
    const inputIndex = currentInput ? messages.indexOf(currentInput) : -1
    const historyAllowed = this.config.evidencePlan?.mode === 'active' && !restricted && this.config.historyAllowed?.() !== false
      && !historyDisabled(currentInput?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') ?? '')
    const recentIds = new Set<string>()
    const selectedTools = new Set<string>()
    const historical = new Map<string, readonly string[]>()
    const combinations: string[][] = []
    const bases: { choice: Omit<HistoryChoice, 'receipts'>; slots: readonly (readonly string[])[] }[] = []
    const dependentOnly = new Set<string>()
    // Price the mandatory request once. Neither an old profile nor a work vote can impose a second window.
    const allowance = () => {
      const window = session.requestContext()?.contextWindow
      if (window === undefined) return Number.MAX_SAFE_INTEGER
      const header = session.requestHeader()
      const required = messages.filter(m => mandatory.has(m.id) || recentIds.has(m.id) || m.id === latestRecall)
      if (!header) return Math.max(0, window - required.reduce((total, m) =>
        total + (this.meter?.estimateMessage(m) ?? estimateMessage(m)), 0))
      const request = { ...header.config, messages: required, toolHistory: session.toolHistory(),
        ...(header.tools ? { tools: header.tools } : {}) }
      const used = this.meter?.measureRequest(request) ?? estimateRequestWithoutMeter(request)
      return Math.max(0, window - (header.config.maxTokens ?? 0) - used)
    }
    let optionalTokens = 0
    const tracker = this.config.evidencePlan?.mode === 'active' ? this.rounds.get(session) ?? new RecentRounds(this.config.evidencePlan.groupedEvidence) : undefined
    if (tracker) {
      this.rounds.set(session, tracker)
      const rounds = evidenceRounds(tracker.read(session.id, events, session.inheritedEventCount), nativeSurface)

      const evidence = historyAllowed && !recentPlan?.shadow ? recentPlan?.evidence : undefined
      const surface = new Map<string, Message>(messages.map(message => [message.id, message]))
      const nominated = new Set<string>()
      if (historyAllowed) for (const round of rounds.slice(-5)) {
        if (round.some(id => tracker.isImported(id)) && !tracker.intact(session, events, surface, round)) continue
        for (const id of round) recentIds.add(id)
      }
      optionalTokens = allowance()
      const ballots = historyAllowed && !recentPlan?.shadow
        ? [...recentPlan?.historyVotes ?? [], ...evidence?.phase === 'settled' ? [evidence] : []] : []
      for (const decision of ballots) {
        if (decision.phase !== 'settled' || decision.labels?.length !== decision.groups.length) continue
        const optional = rounds.slice(0, -5).map(round => round.filter(id => surface.get(id)?.role !== 'system'))
        const ballot = new Map(recentPlan?.groups.filter(g => g.replayRound || g.jointEvidence).map(g => [JSON.stringify(g.ids), g]))
        for (const row of ballot.values()) for (const id of row.ids) nominated.add(id)
        const take = (indices: number[]) => {
          const needed = new Set<string>()
          const members: string[] = []
          for (const index of indices) {
            const ids = decision.groups[index]
            const group = ids && ballot.get(JSON.stringify(ids))
            if (!ids || !group?.readEvidence?.()) return
            if (group.replayRound) {
              if (!optional.some(round => isDeepStrictEqual(round, ids)) || !tracker.intact(session, events, surface, ids)) return
            } else if (!ids.every(id => tracker.owns(id) && surface.has(id))) return
            for (const id of ids) {
              members.push(id)
              if (!recentIds.has(id)) needed.add(id)
            }
          }
          let cost = 0
          for (const id of needed) {
            const message = surface.get(id)
            if (!message) return
            cost += this.meter?.estimateMessage(message) ?? estimateMessage(message)
          }
          if (cost > optionalTokens) return
          optionalTokens -= cost
          if (indices.length > 1) combinations.push(members)
          else for (const id of members) dependentOnly.delete(id)
          for (const id of needed) {
            recentIds.add(id)
            if (indices.length > 1) dependentOnly.add(id)
          }
        }
        const labels = decision.labels
        for (const [i, tags] of labels.entries()) for (const tag of tags) {
          if (!/^(?:joint|basis_\d+_\d+_\d+|either_\d+_\d+|pairs_\d+_\d+_\d+_\d+):\d+(?::\d+)+$/u.test(tag)) continue
          const [form, ...keys] = tag.split(':')
          const indices = keys.map(Number)
          if (!form || indices[0] !== i || !indices.every(j => labels[j]?.includes(tag))) continue
          const group = bindEvidenceGroup(keys, decision.requestDigest, [], form === 'joint' ? 'keep' : form, 1)
          if (!group) continue
          const chosen = minimumWitnesses(group, (key) => {
            if (labels[Number(key)]?.includes('exclude')) return Infinity
            const ids = decision.groups[Number(key)]
            const item = ids && ballot.get(JSON.stringify(ids))
            if (!ids || !item?.readEvidence?.()) return Infinity
            if (item.replayRound && (!optional.some(row => isDeepStrictEqual(row, ids))
              || !tracker.intact(session, events, surface, ids))) return Infinity
            let tokens = 0
            for (const id of ids) {
              const m = surface.get(id)
              if (!m || !tracker.owns(id)) return Infinity
              if (!recentIds.has(id)) tokens += this.meter?.estimateMessage(m) ?? estimateMessage(m)
            }
            return tokens
          })
          if (!chosen.length) continue
          const before = combinations.length
          take(chosen.map(Number))
          if (combinations.length > before) {
            const selected = keys.flatMap((key, slot) => chosen.includes(key) ? [slot] : [])
            bases.push({ choice: { version: decision.requestDigest, rule: decision.ruleVersion, ballot: group.ballot,
              confidence: decision.strengths?.[tag], selected },
            slots: keys.map(key => chosen.includes(key) ? decision.groups[Number(key)] ?? [] : []) })
          }
        }
        for (const [i, tags] of labels.entries()) if (tags.includes('finding') && !tags.includes('exclude')) take([i])
      }
      if (historyAllowed && !recentPlan?.shadow) for (const group of recentPlan?.groups ?? []) {
        if (group.replayRound) continue
        const task = (recentPlan?.longTaskEvidence || this.config.evidencePlan.verifyPremises)
          && group.taskEvidence && group.taskRole === 'premise'
        if (!group.readEvidence?.() || (!task && (!group.retainEvidence || !ballots.length))) continue
        const originals = group.ids.map(id => surface.get(id))
        if (!originals.every((m): m is Message => !!m && (task ? tracker.owns(m.id) : tracker.includes(m.id)))) continue
        const cost = originals.reduce((sum, m) => sum + (recentIds.has(m.id) ? 0 : this.meter?.estimateMessage(m) ?? estimateMessage(m)), 0)
        if (cost > optionalTokens) continue
        optionalTokens -= cost
        for (const id of group.ids) {
          recentIds.add(id)
          dependentOnly.delete(id)
        }
      }
      if (evidence?.phase === 'settled' && evidence.labels?.length === evidence.groups.length) {
        const selected = new Set<string>()
        for (const [i, group] of evidence.groups.entries()) {
          if (evidence.labels[i]?.some(label => ['counter', 'condition', 'gap', 'requirement', 'result', 'finding'].includes(label))) {
            if (group.length > 1) selectedTools.add(JSON.stringify(group))
            for (const id of group) selected.add(id)
          }
        }
        for (const round of rounds.slice(0, -5).reverse()) {
          if (round.some(id => nominated.has(id)) || !round.some(id => selected.has(id))) continue
          const originals = round.map(id => surface.get(id))
          if (!originals.every((m): m is Message => !!m && (m.source.kind === 'user'
            || (m.role === 'assistant' && m.content.every(block => block.type === 'text'))))) continue
          const cost = originals.reduce((sum, m) => sum + (this.meter?.estimateMessage(m) ?? estimateMessage(m)), 0)
          if (cost > optionalTokens) continue
          optionalTokens -= cost
          for (const id of round) recentIds.add(id)
        }
      }
    } else optionalTokens = allowance()
    const interpretations = new Map<string, readonly string[]>()
    if (historyAllowed && !recentPlan?.shadow && tracker) {
      const surface = new Map<string, Message>(messages.map(m => [m.id, m]))
      for (const group of recentPlan?.groups ?? []) {
        const last = group.ids.at(-1)
        if (!group.readEvidence || group.replayRound || !last || group.ids.length < 3 || !recentIds.has(last)
          || surface.get(last)?.role !== 'assistant') continue
        if (!tracker.intact(session, events, surface, [last])) recentIds.delete(last)
        else interpretations.set(last, group.ids.slice(0, -1))
      }
    }
    const taskStatements = new Set<string>()
    if (historyAllowed) {
      const native = new Map<string, Message>()
      if (live?.longTaskEvidence && !live.shadow && inputIndex >= 0) {
        for (const group of live.groups) {
          const id = group.ids[0]
          if (id && group.taskEvidence && group.ids.length === 1 && !group.readEvidence && tracker?.owns(id)) taskStatements.add(id)
        }
      }
      for (const event of events) {
        const message = event.type === 'user/message' && (event.data.source.kind === 'user' || event.data.source.kind === 'continuum-memory')
          ? event.data : event.type === 'assistant/message' && event.data.message.content.every(block => block.type === 'text')
            ? event.data.message : undefined
        if (!message) continue
        if (recentIds.has(message.id) || (taskStatements.has(message.id) && event.type === 'assistant/message'
          && event.data.turn === position.turn && !event.data.interrupted
          && isDeepStrictEqual(session.deriveEventMessage(event), message))) {
          native.set(message.id, message)
        }
      }
      const grants = this.historicalRecalls.get(session)
      for (const [index, message] of messages.entries()) {
        if (!isDeepStrictEqual(message, native.get(message.id))) {
          taskStatements.delete(message.id)
          continue
        }
        if (!recentIds.has(message.id)) {
          if (index <= inputIndex || message.role !== 'assistant') taskStatements.delete(message.id)
          continue // Compete for the optional work allowance, never a mandatory round.
        }
        if (message.source.kind === 'continuum-memory') {
          const grant = grants?.get(message.id)
          if (index <= inputIndex || !grant?.current()) continue
          historical.set(message.id, grant.required)
        }
        mandatory.add(message.id)
      }
    }
    // Revalidating the last recall does not make an inherited quote new again.
    if (latestRecall !== undefined && (restricted ? restricted.recall === latestRecall : !tracker?.owns(latestRecall))) {
      mandatory.add(latestRecall)
    }

    const protectedTools = new Set<string>()
    const olderTools = new Set<string>()
    const taskTools = new Set<string>()
    const includeWork = historyAllowed && position.step > 1 && inputIndex >= 0 && !!live && !live.shadow
    if (historyAllowed && position.step > 1) {
      for (const item of live?.groups ?? []) {
        // The last settlement describes only its own batch. Earlier labels still need this step's live plan.
        if (includeWork && live.longTaskEvidence && item.taskEvidence && !item.readEvidence) {
          taskTools.add(JSON.stringify(item.ids))
        }
        if (item.priority < 0 || (live?.longTaskEvidence && item.retainEvidence && !item.readEvidence)) {
          selectedTools.add(JSON.stringify(item.ids))
        }
      }
      const nativeGroups = this.nativeToolGroups(session, messages, events, inputIndex, position.turn, independent || includeWork)
      for (const { messages: group, step, lookup } of nativeGroups) {
        const call = group[0]
        if (!call) continue
        if (lookup) {
          if (step !== position.step - 1 && !group.slice(1).some(row => recentIds.has(row.id))) continue
        } else if (!recentIds.has(call.id)) {
          // Older work must still compete for space. A newer result can invalidate the original nomination.
          const key = JSON.stringify(group.map(row => row.id))
          if ((tracker?.includes(call.id) && selectedTools.has(key)) || (tracker?.owns(call.id) && taskTools.has(key))) {
            olderTools.add(call.id)
          }
          continue
        }
        // Tool results arrive after settlement. Age the complete group by its originating reply.
        for (const message of group) protectedTools.add(message.id)
      }
    }
    const recent = new Set(protectedTools)
    const lookups = new Set<string>()
    const currentReads = new Set<string>()
    const optionalReads: { group: readonly Message[]; cost: number }[] = []
    let reclaimable = 0
    let hasLatest = false
    let pastTail = false
    const lastInput = this.config.evidenceRecall
      ? messages.findLastIndex(message => message.role === 'user' && message.source.kind === 'user' && mandatory.has(String(message.id))) : -1
    const work = !restricted && !live?.shadow ? live : undefined
    const prices = new Map<string, number>()
    const nativeTail = new Set<string>()
    const failures = new Set<string>()
    // Track the original recent window separately. Host messages never enter the work classifier.
    let nativeRemaining = optionalTokens
    let remaining = optionalTokens
    const dependency = this.dependencies.get(session)
    const guarded = !!tracker || this.config.evidenceRecall || this.config.conflict?.queryMode === 'active' || this.config.conflict?.writeMode === 'active'
    if (guarded && latestRecall !== undefined && !historical.has(latestRecall) && (dependency?.id !== latestRecall
      || dependency.turn !== position.turn || dependency.step !== position.step
      || dependency.isCurrent?.() === false)) mandatory.delete(latestRecall)
    if (guarded && latestRecall !== undefined && mandatory.has(latestRecall)) {
      const original = events.findLast(event => event.type === 'user/message' && event.data.id === latestRecall)
      const delivered = messages.filter(message => message.id === latestRecall)
      if (delivered.length !== 1 || (original?.type === 'user/message'
        && (!isDeepStrictEqual(original.data.content, delivered[0]?.content)
          || !isDeepStrictEqual(original.data.source, delivered[0]?.source)))) mandatory.delete(latestRecall)
    }
    for (let end = messages.length; end > 0;) {
      if (pastTail && end <= lastInput + 1) break
      let start = end - 1
      const message = messages[start]
      if (message === undefined) {
        end = start
        continue
      }
      if (message.role === 'tool') {
        while (start > 0 && messages[start - 1]?.role === 'tool') start -= 1
        const previous = messages[start - 1]
        if (previous?.role === 'assistant' && toolCallIds(previous).length > 0) start -= 1
      }
      const group = messages.slice(start, end)
      end = start
      if (message.id === dates?.note.id) continue
      if (restricted && !group.every(member => permitted.has(String(member.id)))) continue
      if (tracker && !restricted && !historyAllowed && (inputIndex < 0 || start < inputIndex)) continue
      if (!restricted && tracker && group.some(member => tracker.owns(member.id) && !recentIds.has(member.id))
        && !olderTools.has(group[0]?.id ?? '') && !taskStatements.has(message.id)
        && !group.some(member => protectedTools.has(member.id))) continue
      if (message.role === 'tool') {
        // Dropping a broken group preserves the order and IDs of every surviving message.
        const first = group[0]
        if (!first || !isCompleteToolGroup(group) || protectedTools.has(first.id)) continue
        // A rejected native work group must not re-enter via the optional tail under its original IDs.
        if (includeWork && tracker?.owns(first.id) && !olderTools.has(first.id) && first.role === 'assistant'
          && !first.content.some(block => block.type === 'tool-call' && isLookup(block.name))) continue
        if (tracker && lookupEvidence(group)) continue
        if (lastInput !== -1 && start > lastInput) {
          const key = historyPairKey(group)
          if (key !== undefined) {
            if (lookups.has(key)) continue
            lookups.add(key)
          }
          if (!restricted && lookupEvidence(group)) currentReads.add(first.id)
        }
      } else {
        if (message.role === 'assistant' && toolCallIds(message).length > 0) continue
        if (mandatory.has(String(message.id))) continue
        // A stale goal, older recall, or superseded task snapshot never returns through the recent tail.
        if (message.source.kind === 'goal' || message.source.kind === 'continuum-memory' || hasTaskSection(message)) continue
      }
      if (pastTail && !currentReads.has(group[0]?.id ?? '')) continue
      const cost = group.reduce((total, member) => total + (this.meter?.estimateMessage(member) ?? estimateMessage(member)), 0)
      if (work) {
        if (message.source.kind !== 'continuum-work') nativeRemaining -= cost
        if (message.role === 'user' && message.source.kind !== 'user' && message.source.kind !== 'continuum-work') {
          // Keep the host's existing delivery window, not every historical snapshot or reminder.
          const kind: string = message.source.kind
          if (nativeRemaining >= 0 && (kind !== 'runtime-context' || message === latestRuntimeContext)) {
            recent.add(String(message.id))
            remaining -= cost
          }
          continue
        }
        const first = group[0]
        if (first && nativeRemaining >= 0) {
          nativeTail.add(first.id)
          if (group.some(member => member.role === 'tool' && (member.isError || member.content.some(block =>
            block.type === 'text' && /\bexit (?:code|status):?\s*-?[1-9]/iu.test(block.text))))) failures.add(first.id)
        }
        prices.set(JSON.stringify(group.map(member => member.id)), cost)
        continue
      }
      if (cost > remaining) {
        if (restricted || lastInput < 0 || start <= lastInput) break
        // Beyond a gap only complete, still-readable evidence for the current question may return.
        pastTail = true
        if (!currentReads.has(group[0]?.id ?? '') || cost > remaining + reclaimable) continue
        // Reclaim the oldest optional observations first, only if the entire lookup fits.
        while (cost > remaining) {
          const displaced = optionalReads.pop()
          if (!displaced) break
          for (const member of displaced.group) recent.delete(member.id)
          remaining += displaced.cost
          reclaimable -= displaced.cost
        }
      }
      if (!restricted && lastInput >= 0 && start > lastInput && message.role === 'tool') {
        const first = group[0]
        if (hasLatest && first?.role === 'assistant' && first.content.every(block => block.type === 'tool-call' && block.name === 'read')
          && group.slice(1).every(result => result.role === 'tool' && !result.isError)) {
          optionalReads.push({ group, cost })
          reclaimable += cost
        }
        hasLatest = true
      }
      for (const member of group) recent.add(String(member.id))
      remaining -= cost
    }
    if (work) {
      // The live group membership must still match the one whose meaning was assessed.
      const groups = new Map(work.groups.map(group => [group.ids[0], group]))
      const priority = (group: WorkGroup) => !group.repeatedLookup && currentReads.has(group.ids[0] ?? '')
        ? Math.min(group.priority, 1) : group.priority
      const ranked = work.groups.toSorted((a, b) => priority(a) - priority(b))
      const latest = work.groups[0]
      const receipt = ranked[0]
      // Compare only when the two intact groups compete. New observations and errors take precedence.
      if (latest && receipt && latest !== receipt && receipt.priority < 0 && latest.priority === 0
        && (prices.get(JSON.stringify(latest.ids)) ?? 0) + (prices.get(JSON.stringify(receipt.ids)) ?? 0) > remaining
        && !repeatedOutput(messages, work, prices)) {
        ranked.splice(ranked.indexOf(latest), 1)
        ranked.unshift(latest)
      }
      // Keep the existing error context ahead of optional lookups. A latest result still goes first.
      const protectedGroup = (item: WorkGroup) => item === latest || failures.has(item.ids[0] ?? '')
      const candidates = failures.size ? ranked.toSorted((a, b) => Number(protectedGroup(b)) - Number(protectedGroup(a))) : ranked
      let hasFeedback = false
      let hasRelated = false
      for (const group of candidates) {
        // Observation keys already exclude superseded copies. Distinct stable results can coexist.
        const nominated = (group.related && !hasRelated) || group.recurring
        if (hasFeedback && priority(group) >= 2 && !nominated && !nativeTail.has(group.ids[0] ?? '')) continue
        const pending = [group]
        const add = new Set<string>()
        let cost = 0
        while (pending.length) {
          const item = pending.pop()
          if (!item) break
          const first = item.ids[0]
          if (!first || add.has(first) || recent.has(first)) continue
          cost += prices.get(JSON.stringify(item.ids)) ?? Infinity
          if (cost > remaining) break
          for (const id of item.ids) add.add(id)
          for (const id of item.requires ?? []) {
            if (mandatory.has(id)) continue
            const other = groups.get(id)
            if (other) pending.push(other)
            else cost = Infinity
          }
        }
        if (cost > remaining) continue
        for (const id of add) recent.add(id)
        if (group.ids.length > 1 && add.size) hasFeedback = true
        if (group.related && add.size) hasRelated = true
        remaining -= cost
      }
    }
    if (historical.size || (latestRecall !== undefined && dependency?.id === latestRecall)) {
      const retained = new Set<string>()
      for (const message of messages) {
        if (!mandatory.has(message.id) && !recent.has(message.id)) continue
        if (message.source.kind === 'user' || historical.has(message.id)
          || message.role === 'assistant' || (message.role === 'tool' && !message.isError)) {
          retained.add(message.id)
        }
      }
      for (const id of protectedTools) if (recent.has(id)) retained.add(id)
      for (const [id, required] of historical) if (!required.every(ref => retained.has(ref))) mandatory.delete(id)
      if (latestRecall !== undefined && dependency?.id === latestRecall && !dependency.required.every(id => retained.has(id))) {
        mandatory.delete(latestRecall)
      }
    }
    if (tracker && !restricted && !historyAllowed && latestRecall) mandatory.delete(latestRecall)
    const originals = new Set<string>(protectedTools)
    if (checks && [...checks.values()].some(grant => grant.users.length)) {
      const surface = new Map<string, Message>(messages.map(m => [m.id, m]))
      for (const event of events) if (event.type === 'user/message' && event.data.source.kind === 'user'
        && isDeepStrictEqual(event.data, surface.get(event.data.id)) && isDeepStrictEqual(event.data, session.deriveEventMessage(event))) {
        originals.add(event.data.id)
      }
    }
    // A late revocation or lost prerequisite can break more than one overlapping set. Never revive a dropped source.
    for (;;) {
      if (checks?.size) checkLookupGroups(messages, checks, recent, mandatory, originals)
      for (const [answer, sources] of interpretations) {
        if (!sources.every(id => recent.has(id))) mandatory.delete(answer)
      }
      const present = (id: string) => mandatory.has(id) || recent.has(id)
      const intact = new Set(combinations.filter(ids => ids.every(present)).flat())
      const before = mandatory.size + recent.size
      for (const id of dependentOnly) if (!intact.has(id)) {
        mandatory.delete(id)
        recent.delete(id)
      }
      for (const [id, required] of historical) if (!required.every(present)) mandatory.delete(id)
      if (latestRecall && dependency?.id === latestRecall && !dependency.required.every(present)) mandatory.delete(latestRecall)
      if (mandatory.size + recent.size === before) break
    }
    if (work?.notice && work.groups.find(row => row.ids[0] === work.notice)?.requires?.some(id => !mandatory.has(id) && !recent.has(id))) {
      recent.delete(work.notice)
    }
    // Spend only unclaimed space. A date hint must never evict the source, an existing round or a tool result.
    if (dates && (independent || work) && historyAllowed && dates.current()) {
      const byId = new Map<string, Message>(messages.map(row => [row.id, row]))
      const cost = this.meter?.estimateMessage(dates.note) ?? estimateMessage(dates.note)
      if (cost <= remaining && isDeepStrictEqual(byId.get(dates.note.id), dates.note)
        && dates.sources.every(row => (mandatory.has(row.id) || recent.has(row.id)) && isDeepStrictEqual(byId.get(row.id), row))) {
        recent.add(dates.note.id)
        remaining -= cost
      }
    }
    let view = messages.filter(message => mandatory.has(String(message.id)) || recent.has(String(message.id)))
    if (independent && pass === 'delivery' && historyAllowed && active && !active.shadow && !capture && remaining > 0) {
      const present = new Set<string>(view.map(m => m.id))
      const additions = active.groups.filter(group => !group.readEvidence && group.ids.some(id => !present.has(id)))
      if (additions.length) {
        // Reuse the native work selector for eligibility only. It cannot replace a history or recall decision.
        const offered = this.select(session, nativeSurface, position, false, undefined, pending, 'work')
        view = this.addWork(session, nativeSurface, view, offered, active, additions, remaining)
        if (record) for (const m of view) {
          if (!present.has(m.id)) remaining -= this.meter?.estimateMessage(m) ?? estimateMessage(m)
        }
      }
    }
    const duplicate = active?.notice && active.groups.find(g => g.ids[0] === active.notice)?.coveredBy
    if (duplicate && view.some(m => m.id === duplicate)) view = view.filter(m => m.id !== active?.notice)
    if (!record) {
      if (historyAllowed) inspect?.(view, events)
      return view
    }
    const retained = view.length
    if (this.config.evidenceUse && independent && recentPlan && historyAllowed && !capture && pass === 'delivery') {
      view = this.withEvidence(session, nativeSurface, view, recentPlan, remaining)
      const added = view[retained]
      if (added) remaining -= this.meter?.estimateMessage(added) ?? estimateMessage(added)
    }
    // The route's window is the one this dispatch just recorded; absent means the fit check cannot run.
    const capacityStatus = session.requestContext()?.contextWindow === undefined ? 'unknown' as const : undefined
    const input = !capture && historyAllowed && pass === 'delivery' && this.config.workInput
      ? this.config.workInput(session, position.turn, position.step, undefined, view) : undefined
    let workInput: typeof input
    if (input) {
      const header = session.requestHeader()
      const window = session.requestContext()?.contextWindow
      const cost = this.meter?.estimateMessage(input.message) ?? estimateMessage(input.message)
      if (cost <= remaining && header && window && header.config.maxTokens) {
        const next = [...view]
        const question = next.findLastIndex(m => m.source.kind === 'user')
        next.splice(Math.max(0, question), 0, input.message)
        const request = { ...header.config, messages: next, toolHistory: session.toolHistory(),
          ...(header.tools ? { tools: header.tools } : {}) }
        const size = this.meter?.measureRequest(request) ?? estimateRequestWithoutMeter(request)
        if (size > 0 && size + header.config.maxTokens <= window) {
          view = next
          workInput = input
        }
      }
    }
    const ballot = !restricted && (active?.evidence ?? recentPlan?.evidence)
    const recorded = session.append('continuum/history-projection', {
      ...(workInput ? { workInput: workInput.ref } : {}),
      version: 1,
      turn: position.turn,
      step: position.step,
      ...(ballot ? { work: {
        phase: ballot.phase, ruleVersion: ballot.ruleVersion, requestDigest: ballot.requestDigest, groups: ballot.groups,
        ...(ballot.labels ? { labels: ballot.labels } : {}),
        ...(ballot.preparedSeq !== undefined ? { preparedSeq: ballot.preparedSeq } : {}),
      } } : {}),
      retainedMessageIds: view.map(message => String(message.id)),
      retainedCount: view.length,
      omittedCount: messages.length - retained,
      historyRetainTokens: 0,
      ...(capacityStatus === undefined ? {} : { capacityStatus }),
    })
    if (this.config.evidencePlan?.mode === 'active' && !capture) {
      const sources = new Map<string, string>()
      for (const message of view) {
        if (this.config.evidencePlan.groupedEvidence && message.source.kind === 'user') sources.set(message.id, `user:${message.id}`)
        if (message.source.kind === 'continuum-memory') sources.set(message.id, `recall:${message.id}`)
        if (message.role === 'tool' && !message.isError) sources.set(message.id, `call:${message.toolCallId}`)
      }
      const present = new Set<string>(view.map(message => message.id))
      const choices = bases.flatMap(({ slots, choice }) => {
        if (!slots.every(slot => slot.every(id => present.has(id)))) return []
        const receipts = slots.map(slot => Object.freeze([...new Set(slot.flatMap(id => sources.get(id) ?? []))]))
        if (!choice.selected.every(i => receipts[i]?.length)) return []
        return [Object.freeze({ ...choice, selected: Object.freeze(choice.selected), receipts: Object.freeze(receipts) })]
      })
      const receipts = new Set(sources.values())
      const binding = deliveryEvidence(session)
      let generation: (() => boolean) | undefined
      try {
        if (historyAllowed) generation = this.config.historyGeneration?.(session)
      } catch (_error) {
        // Failure to establish observation authority cannot change the projected request.
      }
      const current = () => !!generation && generation() && this.config.historyAllowed?.() === true
      const observe = (dispatchSeq: SessionSeq) => {
        if (!generation) return
        const metadata = { dispatchSeq, turn: recorded.data.turn, step: recorded.data.step, prefixEnd: recorded.seq }
        if (independent && recentPlan) {
          const valid = () => current() && recentPlan.current()
          captureObservationEvidence(this.ctx, session, 'history_selection', () => valid() ? {
            metadata: { ...metadata, lane: 'recent', phase: 'dispatched',
              requestDigest: recentPlan.evidence?.requestDigest, preparedSeq: recentPlan.evidence?.preparedSeq },
            output: { retainedMessageIds: recorded.data.retainedMessageIds, historyRetainTokens: 0 },
          } : undefined, valid)
        }
        const grants: (() => boolean)[] = []
        const valid = () => current() && (!binding || binding.current()) && grants.every(check => check())
        captureObservationEvidence(this.ctx, session, 'request_delivery', () => {
          if (!valid()) return
          const index = currentInput ? view.indexOf(currentInput) : -1
          const groups = index < 0 ? [] : this.nativeToolGroups(session, view, events, index, recorded.data.turn)
          const input = currentInput && deliveryInput(session, currentInput, groups, events, checks)
          const verified = new Set<string>()
          for (const group of groups) for (const message of group.messages) {
            if (message.role !== 'tool') continue
            const grant = checks?.get(message.toolCallId)
            if (grant) {
              if (grant.result === undefined) continue
              grants.push(grant.current)
            } else if (!input?.deliveredRefs.some(ref => ref.messageId === message.id && ref.callId === message.toolCallId)) continue
            verified.add(`call:${message.toolCallId}`)
          }
          for (const message of view) {
            if (message.source.kind === 'user' && receipts.has(`user:${message.id}`)) verified.add(`user:${message.id}`)
            if (message.source.kind !== 'continuum-memory') continue
            const grant = this.historicalRecalls.get(session)?.get(message.id)
            const check = grant?.current ?? (dependency?.id === message.id ? dependency.isCurrent : undefined)
            if (!check) continue
            grants.push(check)
            verified.add(`recall:${message.id}`)
          }
          if (!valid()) return
          const output = deliveryOutput(binding, verified)
          if (input || output) return { metadata, ...(input && { input }), ...(output && { output }) }
        }, valid)
      }
      this.pendingView.set(session, { seq: recorded.seq, turn: position.turn, step: position.step, observe,
        input: currentInput?.id, toolIds: new Set(view.flatMap(m => m.role === 'tool' && !m.isError ? [m.id] : [])),
        receipts, choices: Object.freeze(choices) })
    }
    if (recorded.data.work) capture?.(recorded)
    return view
  }
}
