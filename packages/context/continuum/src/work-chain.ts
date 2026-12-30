/** The Session owns one chronological chain. A step is an update, never a new turn. */
import { createHash } from 'node:crypto'
import { historyPairKey } from './request-history.ts'
import type { AssistantMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { memorySourceText } from './persistence.ts'
import { workPatch, applyConfirmation, applyProposal, assignment, emptySummary,
  type Assignment, type Confirmation, type Summary, type SummaryFailure, type WorkPosition } from './work-memory.ts'
import type { WorkJournal } from './work-persistence.ts'
import { integrateWork, type TaskOverview } from './work-integration.ts'

export interface TurnMemorySettings {
  readonly mode: 'off' | 'shadow' | 'active'
  readonly revisitAfterSteps?: number | undefined
  readonly recentTurnCount: number
  readonly root: string
  readonly matchTasks?: boolean
  readonly summary?: import('./work-summary.ts').SummaryLimits | undefined
  readonly merge?: (import('./work-summary.ts').SummaryLimits & { maxCalls: number }) | undefined
}

export interface TurnMemory {
  turn: number
  taskId: string
  relatedTaskIds: string[]
  steps: number
  version: number
  status: 'active' | SessionEvent<'turn/end'>['data']['reason']['kind']
  createdAt: number
  updatedAt: number
  summary: Summary
  repeatedObservations?: number[] | undefined
  reviewedObservations?: number[] | undefined
  pendingObservations?: number[] | undefined
  notePolicy?: 2 | undefined
  summaryAttempts?: number | undefined
  summaryFailures?: SummaryFailure[] | undefined
  readingSources?: { index: number; events: number[] }[] | undefined
  corrections?: { turn: number; index: number; replacement: number }[] | undefined
  relations?: import('./work-memory.ts').WorkRelation[] | undefined
}

export interface WorkOverview {
  sessionId: SessionId
  currentTurn: number
  currentTaskId: string | undefined
  tasks: TaskOverview[]
  sessionConstraints: string[]
}

export type WorkChainView = readonly [WorkOverview, ...TurnMemory[]]

/** Read only committed events. Imported conversations are not past work performed by this agent. */
export class WorkChain {
  private readonly turns: TurnMemory[]
  private readonly directory = new Map<string, Pick<TaskOverview, 'taskId' | 'firstTurn' | 'latestTurn' | 'currentObjectives' | 'status'>>()
  private readonly operations = new Map<string, { name: string; message: AssistantMessage; change?: string }>()
  private readonly lookups = new Set<string>()
  private replay = false
  private mergeCalls = 0

  /** @param maxCalls - Independent per-turn upper bound on proposals to merge earlier statements.
   * @returns Whether the current task may attempt another merge.
   */
  claimMerge(maxCalls: number): boolean {
    if (this.turns.at(-1)?.status !== 'active' || this.mergeCalls >= maxCalls) return false
    this.mergeCalls++
    return true
  }
  private ready = false
  private observations: number[] = []

  /** @param maxCalls - Upper bound on dispatched summaries in this turn.
   * @param stepsPerCall - Release the first allowance after step one, then one per interval.
   * @returns An uncharged snapshot for the just-closed step, including deferred evidence.
   */
  planSummary(maxCalls: number | 'unlimited', stepsPerCall?: number) {
    const turn = this.turns.at(-1)
    if (!turn || !this.ready || turn.status !== 'active'
      || (maxCalls !== 'unlimited' && (turn.summaryAttempts ?? 0) >= maxCalls)) return
    if (maxCalls !== 'unlimited' && stepsPerCall && (turn.summaryAttempts ?? 0) >= Math.ceil(turn.steps / stepsPerCall)) return
    this.ready = false
    if (!turn.pendingObservations?.length || !turn.summary.requirements.length) return
    return structuredClone(turn)
  }

  /** @param taskId - Current task, excluding linked read-only tasks.
   * @returns Earlier interpretations with a unique surviving identity, latest first.
   */
  priorReadings(taskId: string) {
    const rows = this.turns.filter(t => t.taskId === taskId)
    const retired = new Set(rows.flatMap(t => t.corrections?.map(c => `${c.turn}:${c.index}`) ?? []))
    const choices = new Map<string, { turn: number; index: number } | undefined>()
    for (const t of rows.toReversed()) for (const [index, text] of t.summary.interpretations.entries()) {
      if ((t === this.turns.at(-1) && t.status === 'active') || t.summary.superseded.includes(text) || retired.has(`${t.turn}:${index}`)) continue
      choices.set(text, choices.has(text) ? undefined : { turn: t.turn, index })
    }
    return choices
  }

  /** Reserve immediately before streaming. Never refund an uncertain provider outcome.
   * @param position - Snapshot used to select the submitted observations.
   * @param maxCalls - Per-turn ceiling, including failed streams.
   * @returns Position for the matching response, or nothing after a concurrent change.
   */
  reserveSummary(position: WorkPosition, maxCalls: number | 'unlimited'): WorkPosition | undefined {
    const turn = this.turns.at(-1)
    if (!turn || turn.status !== 'active' || turn.turn !== position.turn || turn.steps !== position.step
      || turn.version !== position.version
      || (maxCalls !== 'unlimited' && (turn.summaryAttempts ?? 0) >= maxCalls)) return
    const next = { ...turn, summaryAttempts: (turn.summaryAttempts ?? 0) + 1, version: turn.version + 1, updatedAt: Date.now() }
    this.commit(next)
    return { ...position, version: next.version }
  }

  /** Keep unsuccessful attempts pending without presenting them as completed work.
   * @param position - Exact reservation still owned by this turn.
   * @param reason - Non-sensitive terminal category.
   * @param events - Observations not reviewed by the failed call.
   */
  rejectSummary(position: WorkPosition, reason: SummaryFailure['reason'], events: number[]): void {
    const turn = this.turns.at(-1)
    if (!turn?.summaryAttempts || turn.status !== 'active' || turn.turn !== position.turn
      || turn.steps !== position.step || turn.version !== position.version) return
    const failure = { step: position.step, attempt: turn.summaryAttempts, reason, events: [...events] }
    this.commit({ ...turn, version: turn.version + 1, updatedAt: Date.now(),
      summaryFailures: [...turn.summaryFailures ?? [], failure] })
  }

  constructor(readonly sessionId: SessionId, readonly journal: WorkJournal, readonly recentTurnCount: number) {
    if (!Number.isSafeInteger(recentTurnCount) || recentTurnCount < 1) throw new RangeError('Expected a positive turn count')
    this.turns = journal.read()
    const changes = new Map(journal.directives().map(row => [row.turn, row.change]))
    for (const row of this.turns) this.indexGoal(row, changes.get(row.turn))
  }

  private indexGoal(row: TurnMemory, change?: Assignment['directive']) {
    if (!row.summary.requirements.length) return
    const previous = this.directory.get(row.taskId)
    if (previous?.latestTurn === row.turn && !change) return
    this.directory.set(row.taskId, { taskId: row.taskId, latestTurn: row.turn, firstTurn: previous?.firstTurn ?? row.turn,
      currentObjectives: change?.currentObjectives ?? previous?.currentObjectives ?? row.summary.objectives,
      status: change?.status ?? previous?.status ?? 'active' })
  }

  /** @returns Goal identities without decoding or aggregating unrelated evidence. */
  goals() {
    return structuredClone([...this.directory.values()])
  }

  /** @returns The active or last sealed local turn without integrating unrelated goals. */
  latest() { return structuredClone(this.turns.at(-1)) }

  /** @returns A detached view; mutating a reader's copy cannot alter a sealed turn. */
  snapshot(): WorkChainView {
    return integrateWork(this.sessionId, this.turns, this.recentTurnCount, this.journal.fusions(), this.journal.directives())
  }

  private commit(next: TurnMemory, directive?: Assignment['directive']): void {
    this.journal.save(next, directive)
    this.indexGoal(next, directive)
    if (this.turns.at(-1)?.turn === next.turn) this.turns.pop()
    this.turns.push(next)
  }

  /** Only a current response may amend mutable fields. A retry cannot advance a revision twice.
   * @param position - Observed turn, step and revision when the work was requested.
   * @param delta - Model suggestion, not a trusted user instruction or execution receipt.
   * @param events - Host-supplied observation positions for this summary batch.
   * @param partial - Clipped observations cannot settle the entire source.
   * @returns The accepted revision, unchanged if no fields changed.
   */
  propose(position: WorkPosition, delta: unknown, events: number[] = [], partial: readonly number[] = []): number {
    const { sources, ...patch } = workPatch.parse(delta)
    if (sources && (sources.length !== patch.interpretations?.length || sources.some(group => group.some(n => n > events.length)))) {
      throw new Error('Each reading must cite observations from this batch')
    }
    const bindings = sources?.map(group => group.flatMap(n => events.slice(n - 1, n)))
    // A batch is not an acknowledgement. Keep uncited observations available to later steps.
    const reviewed = bindings ? [...new Set(bindings.flat())] : events.length === 1 && patch.interpretations?.length ? events : []
    const latest = this.turns.at(-1)
    const previousSources = latest?.readingSources ?? []
    const corrections = []
    if (latest && patch.superseded?.length) {
      const previous = this.priorReadings(latest.taskId)
      const local = []
      for (const text of new Set(patch.superseded)) {
        if (latest.summary.interpretations.includes(text)) { local.push(text); continue }
        const target = previous.get(text)
        const replacement = patch.interpretations?.[0]
        if (!target || patch.interpretations?.length !== 1 || !replacement || replacement === text
          || latest.summary.interpretations.includes(replacement)) throw new Error('Missing unique same-task correction')
        corrections.push({ ...target, replacement: latest.summary.interpretations.length })
      }
      patch.superseded = local
    }
    const separate = events.some(seq => !previousSources.some(row => row.events.includes(seq)))
    return this.update(position, previous => applyProposal(previous, patch, separate), events, bindings,
      reviewed.filter(seq => !partial.includes(seq)), corrections)
  }

  /** @param position - Owner and observed revision supplied by the host, never the model.
   * @param findings - Verified observations and the basis for their confirmation.
   * @returns The resulting revision of this turn.
   */
  confirm(position: WorkPosition, findings: Confirmation): number {
    return this.update(position, previous => applyConfirmation(previous, findings))
  }

  /** @param position - The precise revision whose readings were compared.
   * @param relations - Host-validated bindings, not user or model edits.
   */
  relate(position: WorkPosition, relations: NonNullable<TurnMemory['relations']>): void {
    const turn = this.turns.at(-1)
    if (!relations.length || turn?.status !== 'active' || turn.turn !== position.turn || turn.steps !== position.step
      || turn.version !== position.version) return
    this.commit({ ...turn, relations, version: turn.version + 1, updatedAt: Date.now() })
  }

  private update(position: WorkPosition, apply: (value: Summary) => Summary, events: number[] = [],
    bindings?: number[][], reviewed: number[] = [], corrections: NonNullable<TurnMemory['corrections']> = []): number {
    const turn = this.turns.at(-1)
    if (!turn || turn.status !== 'active') throw new Error('Work turn is sealed')
    if (turn.turn !== position.turn || turn.steps !== position.step || turn.version !== position.version) {
      throw new Error('Stale work proposal')
    }
    const summary = apply(turn.summary)
    const pendingObservations = turn.pendingObservations?.filter(seq => !reviewed.includes(seq))
    if (summary === turn.summary && pendingObservations?.length === turn.pendingObservations?.length) return turn.version
    const start = turn.summary.interpretations.length
    const created = summary.interpretations.slice(start)
    if (bindings && bindings.length !== created.length) throw new Error('Ambiguous observation bindings')
    const additions = created.map((_, i) => ({ index: start + i, events: [...new Set(bindings?.[i] ?? events)] }))
    const reviewedObservations = reviewed.length
      ? [...new Set([...turn.reviewedObservations ?? [], ...reviewed])] : turn.reviewedObservations
    this.commit({ ...turn, summary, pendingObservations, reviewedObservations, version: turn.version + 1, updatedAt: Date.now(),
      ...(corrections.length ? { corrections: [...turn.corrections ?? [], ...corrections] } : {}),
      ...(additions.length ? { readingSources: [...turn.readingSources ?? [], ...additions] } : {}) })
    return turn.version + 1
  }

  /** Stage only a structured file mutation until the matching visible receipt commits.
   * @param call - Direct native execution, not a nested transport.
   * @param name - Registered operation.
   * @param value - Canonical host result. Never retain the file contents.
   */
  observeMutation(call: string, name: string, value: unknown) {
    const op = this.operations.get(call)
    if (!op || op.name !== name || (name !== 'edit' && name !== 'write') || !value || typeof value !== 'object'
      || !('path' in value) || typeof value.path !== 'string' || !value.path.trim()
      || !('before' in value) || !('after' in value) || typeof value.after !== 'string' || value.before === value.after) return
    if (name === 'write' && (!('operation' in value) || value.operation !== (value.before === null ? 'create' : 'update'))) return
    if (typeof value.before === 'string' || (name === 'write' && value.before === null)) op.change = value.path
  }

  /** Advance from native boundaries, including zero-step and abnormal endings.
   * @param event - Committed event in this Session, not an inherited prefix.
   * @param relations - Rechecked prior readings, scoped to this admitted message.
   * @param binding - Trusted scope for the initial human input only.
   */
  observe(event: SessionEvent, binding?: Assignment, relations?: TurnMemory['relations']): void {
    const type: string = event.type
    if (type === 'debug/history-replay-intent') this.replay = true
    if (type === 'debug/history-replay') this.replay = false
    if (this.replay) return
    const current = this.turns.at(-1)
    if (event.type === 'turn/start') {
      if (current && event.data.turn <= current.turn) return
      if (current?.status === 'active') this.commit({ ...current, status: 'interrupted', version: current.version + 1 })
      this.commit({ turn: event.data.turn, notePolicy: 2, taskId: `turn-${event.data.turn}`,
        relatedTaskIds: [], status: 'active', steps: 0, version: 1,
        createdAt: event.time, updatedAt: event.time, summary: emptySummary() })
      this.operations.clear()
      this.lookups.clear()
      this.mergeCalls = 0
      this.ready = false
      this.observations = []
      return
    }
    if (!current || current.status !== 'active') return
    const turn = { ...current, summary: { ...current.summary }, version: current.version + 1, updatedAt: event.time }
    const local = turn.summary
    if (event.type === 'user/message' && event.surfaceOp === 'append' && event.data.source.kind === 'user') {
      const text = memorySourceText(event)
      if (!text) return
      if (!local.requirements.length) {
        const { taskId, relatedTaskIds = [], directive, ...authorized } = assignment.parse(binding ?? { taskId: turn.taskId })
        turn.taskId = taskId
        if (relations?.length) turn.relations = relations
        turn.relatedTaskIds = [...new Set(relatedTaskIds.filter(id => id !== taskId && this.turns.some(t => t.taskId === id)))]
        Object.assign(local, { objectives: [text] }, authorized)
        local.requirements = [text]
        this.commit(turn, directive)
        return
      }
      local.requirements = [...local.requirements, text]
    } else if (event.type === 'step/start' && event.data.turn === turn.turn) {
      if (event.data.step <= current.steps) return
      turn.steps = event.data.step
      this.observations = []
      this.ready = false
    } else if (event.type === 'step/end' && event.data.turn === turn.turn && event.data.step === turn.steps) {
      if (!this.observations.length) return
      turn.pendingObservations = [...new Set([...turn.pendingObservations ?? [], ...this.observations])]
      this.commit(turn)
      this.ready = true
      return
    } else if (event.type === 'assistant/message' && event.data.turn === turn.turn && !event.data.interrupted) {
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call') this.operations.set(block.id, { name: block.name, message: event.data.message })
      }
      // A tool preamble describes intent, not the observation. Never summarize it in place of a missing receipt.
      const blocks = event.data.message.content
      if (!blocks.some(b => b.type === 'tool-call') && blocks.some(b => b.type === 'text')) this.observations.push(event.seq)
      return
    } else if (event.type === 'tool/result' && event.data.turn === turn.turn && event.surfaceOp === 'append') {
      const result = event.data.message
      const operation = this.operations.get(result.toolCallId)
      if (!operation) return
      this.operations.delete(result.toolCallId)
      if (!result.isError && operation.change && result.content.some(b => b.type === 'text' && b.text.includes(operation.change ?? ''))) {
        const outcome = `Updated file: ${operation.change}`
        turn.summary = applyConfirmation(local, { completed: [outcome], achievements: [outcome], basis: `File change at event ${event.seq}` })
      }
      const lookup = historyPairKey([operation.message, result])
      const key = lookup && createHash('sha256').update(lookup).digest('hex')
      if (key && this.lookups.has(key)) {
        turn.repeatedObservations = [...turn.repeatedObservations ?? [], event.seq]
      } else if (result.content.some(block => block.type === 'text')) {
        if (key) this.lookups.add(key)
        this.observations.push(event.seq)
      }
      const outcome = result.isError ? 'failed' : 'returned; outcome not yet verified'
      turn.summary.receipts = [...local.receipts, `Step ${event.data.step}: ${operation.name} ${outcome} (event ${event.seq}).`]
    } else if (event.type === 'turn/end' && event.data.turn === turn.turn) {
      turn.status = event.data.reason.kind
      this.operations.clear()
      this.lookups.clear()
      this.observations = []
    } else return
    this.commit(turn)
  }
}
