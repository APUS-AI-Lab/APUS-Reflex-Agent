/** The Session owns one chronological chain. A step is an update, never a new turn. */
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { memorySourceText } from './persistence.ts'
import { applyConfirmation, applyProposal, assignment, emptySummary, type Assignment, type Confirmation, type Summary, type WorkPosition } from './work-memory.ts'
import type { WorkJournal } from './work-persistence.ts'
import { integrateWork, type TaskOverview } from './work-integration.ts'

export interface TurnMemorySettings {
  readonly mode: 'off' | 'shadow' | 'active'
  readonly recentTurnCount: number
  readonly root: string
  readonly matchTasks?: boolean
  readonly summary?: import('./work-summary.ts').SummaryLimits | undefined
  readonly merge?: import('./work-summary.ts').SummaryLimits | undefined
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
  readingSources?: { index: number; events: number[] }[] | undefined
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
  private readonly operations = new Map<string, string>()
  private replay = false
  private summaryCalls = 0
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
  private observations: { source: 'reply' | 'tool'; seq: number; text: string }[] = []

  /** Detach only this completed step's user-visible content. Never persist source copies or reasoning.
   * @param maxCalls - Total auxiliary allowance for the current turn.
   * @returns A checked update position and inputs, or nothing for an empty/already processed step.
   */
  claimSummary(maxCalls: number) {
    const turn = this.turns.at(-1)
    if (!turn || !this.ready || turn.status !== 'active' || this.summaryCalls >= maxCalls) return
    this.ready = false
    const observations = this.observations.splice(0)
    if (!observations.length || !turn.summary.requirements.length) return
    this.summaryCalls++
    return { position: { turn: turn.turn, step: turn.steps, version: turn.version },
      summary: structuredClone(turn.summary), observations }
  }

  constructor(readonly sessionId: SessionId, readonly journal: WorkJournal, readonly recentTurnCount: number) {
    if (!Number.isSafeInteger(recentTurnCount) || recentTurnCount < 1) throw new RangeError('Expected a positive turn count')
    this.turns = journal.read()
  }

  /** @returns A detached view; mutating a reader's copy cannot alter a sealed turn. */
  snapshot(): WorkChainView {
    return integrateWork(this.sessionId, this.turns, this.recentTurnCount, this.journal.fusions(), this.journal.directives())
  }

  private commit(next: TurnMemory, directive?: Assignment['directive']): void {
    this.journal.save(next, directive)
    if (this.turns.at(-1)?.turn === next.turn) this.turns.pop()
    this.turns.push(next)
  }

  /** Only a current response may amend mutable fields. A retry cannot advance a revision twice.
   * @param position - Observed turn, step and revision when the work was requested.
   * @param delta - Model suggestion, not a trusted user instruction or execution receipt.
   * @param events - Host-supplied observation positions for this summary batch.
   * @returns The accepted revision, unchanged if no fields changed.
   */
  propose(position: WorkPosition, delta: unknown, events: number[] = []): number {
    const previousSources = this.turns.at(-1)?.readingSources ?? []
    const separate = events.some(seq => !previousSources.some(row => row.events.includes(seq)))
    return this.update(position, previous => applyProposal(previous, delta, separate), events)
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

  private update(position: WorkPosition, apply: (value: Summary) => Summary, events: number[] = []): number {
    const turn = this.turns.at(-1)
    if (!turn || turn.status !== 'active') throw new Error('Work turn is sealed')
    if (turn.turn !== position.turn || turn.steps !== position.step || turn.version !== position.version) {
      throw new Error('Stale work proposal')
    }
    const summary = apply(turn.summary)
    if (summary === turn.summary) return turn.version
    const start = turn.summary.interpretations.length
    const additions = summary.interpretations.slice(start).map((_, i) => ({ index: start + i, events: [...new Set(events)] }))
    this.commit({ ...turn, summary, version: turn.version + 1, updatedAt: Date.now(),
      ...(additions.length ? { readingSources: [...turn.readingSources ?? [], ...additions] } : {}) })
    return turn.version + 1
  }

  /** Advance from native boundaries, including zero-step and abnormal endings.
   * @param event - Committed event in this Session, not an inherited prefix.
   * @param binding - Trusted scope for the initial human input only.
   */
  observe(event: SessionEvent, binding?: Assignment): void {
    const type: string = event.type
    if (type === 'debug/history-replay-intent') this.replay = true
    if (type === 'debug/history-replay') this.replay = false
    if (this.replay) return
    const current = this.turns.at(-1)
    if (event.type === 'turn/start') {
      if (current && event.data.turn <= current.turn) return
      if (current?.status === 'active') this.commit({ ...current, status: 'interrupted', version: current.version + 1 })
      this.commit({ turn: event.data.turn, taskId: `turn-${event.data.turn}`, relatedTaskIds: [], status: 'active', steps: 0, version: 1,
        createdAt: event.time, updatedAt: event.time, summary: emptySummary() })
      this.operations.clear()
      this.summaryCalls = 0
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
      this.ready = true
      return
    } else if (event.type === 'assistant/message' && event.data.turn === turn.turn && !event.data.interrupted) {
      for (const block of event.data.message.content) {
        if (block.type === 'tool-call') this.operations.set(block.id, block.name)
        if (block.type === 'text') this.observations.push({ source: 'reply', seq: event.seq, text: block.text })
      }
      return
    } else if (event.type === 'tool/result' && event.data.turn === turn.turn && event.surfaceOp === 'append') {
      const result = event.data.message
      const operation = this.operations.get(result.toolCallId)
      if (!operation) return
      this.operations.delete(result.toolCallId)
      for (const block of result.content) {
        if (block.type === 'text') this.observations.push({ source: 'tool', seq: event.seq, text: block.text })
      }
      const outcome = result.isError ? 'failed' : 'returned; outcome not yet verified'
      local.receipts = [...local.receipts, `Step ${event.data.step}: ${operation} ${outcome} (event ${event.seq}).`]
    } else if (event.type === 'turn/end' && event.data.turn === turn.turn) {
      turn.status = event.data.reason.kind
      this.operations.clear()
      this.observations = []
    } else return
    this.commit(turn)
  }
}
