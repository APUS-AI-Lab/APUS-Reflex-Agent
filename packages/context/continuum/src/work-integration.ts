/** The oldest prefix is organized by goal and field. Equal words are not proof of equal events. */
import type { TurnMemory, WorkChainView } from './work-chain.ts'
import { summarySchema, type ScopedDirective, type Summary } from './work-memory.ts'
import type { SessionId } from '@deepseek-ai/dsh-session'

import { z } from 'zod'

interface SourceSlot { turn: number; item: number }
const fields = ['facts', 'conclusions', 'achievements', 'lessons'] as const
export const fusionSchema = z.object({ taskId: z.string().min(1), field: z.enum(fields), text: z.string().trim().min(1),
  sources: z.array(z.object({ turn: z.number().int().positive(), item: z.number().int().nonnegative() }).strict()).min(2),
}).strict()
export type Fusion = z.infer<typeof fusionSchema>
export type VerifyFusion = (input: { taskId: string; field: string; text: string; sources: readonly IntegratedItem[] }) => boolean

/** Keep the source ledger intact. Only merge equally scoped items certified by an independent reader.
 * @param task - Owner of the earlier prefix.
 * @param maxBytes - Upper bound on the submitted original text.
 * @returns A same-field opportunity, or no reason to spend another model request.
 */
export function fusionInput(task: TaskOverview, maxBytes: number) {
  const used = new Set(task.fusions.flatMap(row => row.sources.map(s => `${row.field}:${s.turn}:${s.item}`)))
  for (const field of fields) {
    const sources: IntegratedItem[] = []
    let left = maxBytes
    for (const row of task.integrated) {
      if (row.field !== field || row.sources.some(s => used.has(`${row.field}:${s.turn}:${s.item}`))) continue
      const cost = Buffer.byteLength(JSON.stringify(row))
      if (cost > left) continue
      sources.push(row)
      left -= cost
    }
    if (sources.length > 1) return { taskId: task.taskId, field, sources }
  }
}

/** @param input - Exact group supplied to the model, not a selection of its own making.
 * @param result - Untrusted phrasing with all source positions in their original order.
 * @param verify - Host check for preserved actors, qualifications, event counts and meaning.
 * @returns A display alias only. The original wording is always independently readable.
 */
export function verifiedFusion(input: NonNullable<ReturnType<typeof fusionInput>>, result: unknown,
  verify: VerifyFusion): Fusion | undefined {
  const parsed = z.object({ text: z.string().trim().min(1), members: z.array(z.number().int()) }).strict().safeParse(result)
  if (!parsed.success) return
  const { text, members } = parsed.data
  if (members.length !== input.sources.length || !members.every((n, i) => i === n)) return
  const numbers = (s: string) => (s.match(/[+-]?\d+(?:[.,]\d+)*%?/gu) ?? []).sort().join('|')
  if (numbers(input.sources.map(row => row.text).join(' ')) !== numbers(text)) return
  if (!Object.is(verify(structuredClone({ ...input, text })), true)) return
  return { taskId: input.taskId, field: input.field, text, sources: input.sources.flatMap(row => row.sources) }
}
export interface IntegratedItem {
  field: keyof Summary
  text: string
  sources: SourceSlot[]
}

export interface TaskOverview {
  taskId: string
  firstTurn: number
  latestTurn: number
  lastTurnStatus: TurnMemory['status']
  originalObjectives: string[]
  currentObjectives: string[]
  decisions: string[]
  status: NonNullable<ScopedDirective['change']['status']>
  changes: ScopedDirective[]
  constraints: string[]
  acceptance: string[]
  achievements: string[]
  conclusions: string[]
  pending: string[]
  blockers: string[]
  nextActions: string[]
  /** Per-turn summary coverage, not a judgement that the task has enough evidence. */
  coverage: {
    turn: number
    attempts: number
    reviewed: number[]
    pending: number[]
    repeats: number[]
    readings: NonNullable<TurnMemory['readingSources']>
  }[]
  earlierTurns: number[]
  integrated: IntegratedItem[]
  fusions: Fusion[]
}

/** Derive one consistent header and suffix from confirmed local revisions. The journal is never pruned.
 * @param sessionId - Owner of the chain, not a shared task domain.
 * @param turns - One accepted revision per native turn in ascending order.
 * @param recent - Count of untouched turns, including an open one.
 * @param fusions - Verified presentations, never a replacement for original source slots.
 * @param directives - Explicit grants and scope changes, separate from turn-local text.
 * @returns A detached list. The original slot of every integrated statement stays recoverable.
 */
export function integrateWork(sessionId: SessionId, turns: readonly TurnMemory[], recent: number, fusions: readonly Fusion[] = [],
  directives: readonly ScopedDirective[] = []): WorkChainView {
  const groups = new Map<string, TurnMemory[]>()
  const split = Math.max(0, turns.length - recent)
  const boundary = turns[split]?.turn ?? Infinity
  for (const turn of turns) {
    const rows = groups.get(turn.taskId) ?? []
    rows.push(turn)
    groups.set(turn.taskId, rows)
  }
  const tasks: TaskOverview[] = []
  for (const [taskId, rows] of groups) {
    const first = rows[0]
    const last = rows.at(-1)
    if (!first || !last) continue
    const earlierTurns: number[] = []
    const grouped = new Map<string, IntegratedItem>()
    for (const row of rows) {
      if (row.turn >= boundary) break
      earlierTurns.push(row.turn)
      for (const field of summarySchema.keyof().options) {
        for (const [item, text] of row.summary[field].entries()) {
          const key = JSON.stringify([field, text])
          const value = grouped.get(key) ?? { field, text, sources: new Array<SourceSlot>() }
          value.sources.push({ turn: row.turn, item })
          grouped.set(key, value)
        }
      }
    }
    const changes = directives.filter(row => row.taskId === taskId)
    const scope = changes.reduce<Partial<ScopedDirective['change']>>((prior, row) => ({ ...prior, ...row.change }), {})
    tasks.push({ taskId, firstTurn: first.turn, latestTurn: last.turn, lastTurnStatus: last.status,
      originalObjectives: first.summary.objectives, currentObjectives: scope.currentObjectives ?? first.summary.objectives,
      decisions: changes.flatMap(row => row.change.decisions ?? []), changes, status: scope.status ?? 'active',
      constraints: scope.taskConstraints ?? [], acceptance: scope.acceptance ?? [],
      achievements: rows.flatMap(row => row.summary.achievements), conclusions: rows.flatMap(row => row.summary.conclusions),
      pending: last.summary.pending, blockers: last.summary.blockers, nextActions: last.summary.nextActions,
      coverage: rows.filter(row => row.notePolicy === 2).map(row => ({ turn: row.turn, attempts: row.summaryAttempts ?? 0,
        reviewed: row.reviewedObservations ?? [], pending: row.pendingObservations ?? [],
        repeats: row.repeatedObservations ?? [], readings: row.readingSources ?? [] })),
      earlierTurns, integrated: [...grouped.values()],
      fusions: fusions.filter(row => row.taskId === taskId && row.sources.every(s => earlierTurns.includes(s.turn))) })
  }
  const latest = turns.at(-1)
  const sessionConstraints = directives.findLast(row => row.change.sessionConstraints !== undefined)?.change.sessionConstraints ?? []
  return structuredClone([{ sessionId, currentTurn: latest?.turn ?? 0, currentTaskId: latest?.taskId, sessionConstraints, tasks },
    ...turns.slice(split)])
}
