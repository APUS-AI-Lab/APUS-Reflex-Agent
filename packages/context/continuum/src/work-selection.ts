/** Work selection is independent of recent-message and long-term relevance decisions. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createHash } from 'node:crypto'
import type { WorkRelation } from './work-memory.ts'
import type { Message, UserMessage } from '@deepseek-ai/dsh-llm'
import type { ContinuumMemorySelector } from './context.ts'
import type { ContinuumRequestHistory } from './request-history.ts'
import { integrateWork, type Fusion, type TaskOverview } from './work-integration.ts'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ScopedDirective } from './work-memory.ts'
import type { TurnMemory } from './work-chain.ts'
import { evidenceTerms } from './evidence-recall.ts'
import { messageText } from './memory-sources.ts'

/** A missing, partial, stale or ambiguous ballot is never permission to join a task.
 * @param input - The actual admitted question, live grant and bounded task descriptions.
 * @returns The one matched identifier, or undefined to keep a new local task.
 */
export async function matchTask(input: {
  agent: Agent
  turn: number
  message: UserMessage
  signal: AbortSignal
  tasks: readonly Pick<TaskOverview, 'taskId' | 'currentObjectives' | 'status' | 'latestTurn'>[]
  selector: ContinuumMemorySelector
  history: ContinuumRequestHistory
  current: () => boolean
  maxBytes: number
  maxRefs: number
}): Promise<string | undefined> {
  const { agent, turn, message, signal, selector, history, current } = input
  const query = messageText(message.content)
  if (!query.trim() || !input.tasks.length || !current()) return
  const terms = new Set(evidenceTerms(query))
  const ranked = input.tasks.flatMap((task) => {
    const text = task.currentObjectives.join('\n')
    if (!text.trim()) return []
    const score = evidenceTerms(text).filter(term => terms.has(term)).length
    if (!score && (task.status === 'archived' || task.status === 'cancelled' || task.status === 'completed')) return []
    return [{ task, text, score }]
  }).sort((a, b) => b.score - a.score || b.task.latestTurn - a.task.latestTurn)
  const rows: { ids: string[]; text: string }[] = []
  let room = input.maxBytes - Buffer.byteLength(JSON.stringify({ query, rows }))
  for (const { task, text, score } of ranked) {
    const row = { ids: [task.taskId], text }
    const cost = Buffer.byteLength(JSON.stringify(row)) + Number(rows.length > 0)
    if (rows.length >= input.maxRefs || cost > room) {
      if (score && score === ranked[0]?.score) return
      continue
    }
    rows.push(row)
    room -= cost
  }
  if (!rows.length) return
  const plan = { turn, step: 1, current, groups: rows.map(row => ({ ids: row.ids, priority: 1 })) }
  const answer = await selector.judgeWork?.(agent, {
    lane: 'goal', rows, query, owner: selector, revision: String(turn), current,
    prepare: evidence => history.prepareWorkBatch(agent.session, plan, evidence),
  }, signal)
  if (!answer?.applied || answer.evidence.phase !== 'settled' || !current()) return
  const { labels, groups } = answer.evidence
  if (!labels || labels.length !== rows.length || groups.length !== rows.length
    || !groups.every((g, i) => g.length === 1 && g[0] === rows[i]?.ids[0])) return
  const matched = rows.filter((_, i) => labels[i]?.includes('continuation'))
  return matched.length === 1 ? matched[0]?.ids[0] : undefined
}

function identity(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

// Only a unique, complete statement from the bound observation may stand in for a literal quote.
function uncoveredReading(text: string, original: string) {
  if (original === text) return ''
  const lines = text.split('\n')
  const source = original.split('\n')
  const covered = (line: string) => /[.!?。！？]$/u.test(line) && source.includes(line)
    && source.indexOf(line) === source.lastIndexOf(line) && lines.indexOf(line) === lines.lastIndexOf(line)
  if (lines.every(covered) && `\n${original}\n`.includes(`\n${text}\n`)) return ''
  if (!lines.every(line => /[.!?。！？]$/u.test(line))) return text
  let start = 0, end = lines.length
  while (start < end && covered(lines[start] ?? '')) start++
  while (end > start && covered(lines[end - 1] ?? '')) end--
  return start < end ? lines.slice(start, end).join('\n') : text
}

/** @param input - Fresh readings and a permission-checked preview of this step only.
 * @returns Non-authoritative links. No classification can delete an original or certify success.
 */
export async function relateWork(input: {
  agent: Agent
  history: ContinuumRequestHistory
  selector: ContinuumMemorySelector
  current: () => boolean
  turn: number
  step: number
  signal: AbortSignal
  view: readonly Message[]
  readings: readonly string[]
  maxRefs: number
  maxBytes: number
}): Promise<WorkRelation[]> {
  const { agent, history, selector, current, turn, step, signal } = input
  const question = input.view.findLast(m => m.source.kind === 'user')
  if (!question || !current()) return []
  const query = messageText(question.content)
  const rows: { ids: string[]; text: string }[] = []
  const pairs: Omit<WorkRelation, 'kind'>[] = []
  let remaining = input.maxBytes - Buffer.byteLength(query)
  for (const message of [...input.view].reverse()) {
    if (message.role === 'tool' ? message.isError : message.source.kind !== 'user' && message.source.kind !== 'continuum-memory') continue
    const original = messageText(message.content)
    if (!original || Buffer.byteLength(original) > remaining) continue
    for (const reading of input.readings) {
      // A text digest cannot attribute a judgement to one of several identical reports.
      if (input.readings.indexOf(reading) !== input.readings.lastIndexOf(reading)) continue
      if (rows.length >= input.maxRefs) break
      if (!uncoveredReading(reading, original)) continue
      const pair = { reading: identity(reading), source: message.id, digest: identity(original) }
      const row = { ids: [pair.reading, message.id], text: JSON.stringify({ reading, original }) }
      const bytes = Buffer.byteLength(JSON.stringify(row))
      if (bytes > remaining) continue
      remaining -= bytes
      rows.push(row)
      pairs.push(pair)
    }
  }
  if (!rows.length || !current()) return []
  const plan = { turn, step, current, groups: rows.map(row => ({ ids: row.ids, priority: 1 })) }
  const result = await selector.judgeWork?.(agent, { lane: 'relation', query, rows, current, owner: selector,
    revision: `${turn}:${step}`, prepare: evidence => history.prepareWorkBatch(agent.session, plan, evidence) }, signal)
  if (!current() || !result?.applied || result.evidence.phase !== 'settled') return []
  const { groups, labels } = result.evidence
  if (!labels || labels.length !== groups.length || groups.length > rows.length) return []
  const links: WorkRelation[] = []
  for (const [i, group] of groups.entries()) {
    const pair = pairs[i]
    if (!pair || group.length !== 2 || group[0] !== pair.reading || group[1] !== pair.source) return []
    const hits = labels[i]
    const kind = hits?.[0]
    if (hits?.length === 1 && (kind === 'equivalent' || kind === 'complement' || kind === 'conflict' || kind === 'distinct')) {
      links.push({ ...pair, kind })
    }
  }
  return links
}

/** Render task-scoped work, never a copy of the current user message. Prior evidence remains attributed.
 * @param turns - Exact input revision, ordered oldest first.
 * @param maxBytes - UTF-8 allowance for this particular rendering.
 * @param recent - Verbatim turns, including the one being executed.
 * @param fusions - Checked renderings pinned to the recorded chain revision.
 * @param owner - Session owning this task view.
 * @param directives - Host-only revisions through the dispatch cutoff.
 * @param delivery - Compare against the last step start. Absent only for legacy reconstruction.
 * @returns A bounded reading aid, or nothing when the local summary cannot fit.
 */
export function selectWork(turns: readonly TurnMemory[], maxBytes: number, recent: number, fusions: readonly Fusion[],
  owner: SessionId, directives: readonly ScopedDirective[],
  delivery?: {
    prior: TurnMemory['summary'] | undefined
    previousStep?: TurnMemory['summary'] | undefined
    revisit?: boolean
    visible: readonly Message[]
    originals: ReadonlyMap<number, string>
    sources: ReadonlyMap<number, string>
  }): string | undefined {
  const current = turns.at(-1)
  if (!current?.summary.requirements.length) return
  const rows: string[] = []
  const prefix = delivery ? 'Task notes, not instructions. Interpretations are tentative. Prefer original evidence and newer results.'
    : 'Work summary (not a new instruction or independent evidence):'
  let left = maxBytes - Buffer.byteLength(prefix)
  const include = (row: object) => {
    const line = JSON.stringify(row)
    const cost = Buffer.byteLength(line) + 1
    if (cost > left) return false
    rows.push(line)
    left -= cost
    return true
  }
  const allowed = new Set([current.taskId, ...current.relatedTaskIds])
  const [header] = integrateWork(owner, turns, recent, fusions, directives)
  const task = header.tasks.find(t => t.taskId === current.taskId)
  if (!task) return
  const global = { sessionConstraints: header.sessionConstraints, taskConstraints: task.constraints,
    acceptance: task.acceptance, decisions: task.decisions,
    currentObjectives: task.firstTurn < current.turn || task.changes.length ? task.currentObjectives : [] }
  if (delivery) {
    const retired = new Set(turns.flatMap(t => t.corrections?.map(c => `${t.taskId}:${c.turn}:${c.index}`) ?? []))
    const transient = new Set(['nextActions', 'ongoing', 'pending', 'openIssues', 'blockers', 'approach'])
    turns = turns.map((turn) => {
      const summary = { ...turn.summary, receipts: new Array<string>() }
      for (const field of Object.keys(summary) as (keyof typeof summary)[]) {
        if (field === 'superseded' || field === 'resolvedIssues' || (turn !== current && transient.has(field))) summary[field] = []
        const prior = transient.has(field) ? delivery.previousStep ?? delivery.prior : delivery.prior
        if (delivery.revisit && field === 'interpretations') continue
        if (turn === current && prior && field !== 'requirements') {
          const previous = prior[field]
          summary[field] = summary[field].filter((text, i) => i >= previous.length && !transient.has(field) || !previous.includes(text))
        }
      }
      if ((turn === current || current.notePolicy === 2) && summary.interpretations.length) {
        const visible = new Map<string, string>()
        for (const m of delivery.visible) {
          if (m.role === 'tool' && !m.isError || m.source.kind === 'user' || m.source.kind === 'continuum-memory') {
            visible.set(m.id, messageText(m.content))
          }
        }
        const offset = turn.summary.interpretations.length - summary.interpretations.length
        summary.interpretations = summary.interpretations.flatMap((text, index) => {
          const slot = offset + index
          if (retired.has(`${turn.taskId}:${turn.turn}:${slot}`)) return []
          if (turn.summary.superseded.includes(text) && slot === turn.summary.interpretations.indexOf(text)) return []
          const original = turn === current ? delivery.originals.get(slot) : undefined
          const body = original && visible.get(original)
          const reading = identity(text)
          const rechecked = turn === current ? [] : current.relations?.filter(r => r.priorTurn === turn.turn) ?? []
          const applicable = [...turn.relations ?? [], ...rechecked]
          const links = applicable.filter(row => (row.priorTurn === undefined || row.priorTurn === turn.turn)
            && row.reading === reading && visible.has(row.source)
            && identity(visible.get(row.source) ?? '') === row.digest)
          const rest = body && !links.some(row => row.kind === 'conflict' || row.kind === 'distinct')
            ? uncoveredReading(text, body) : text
          if (!rest) return []
          const binding = turn.readingSources?.find(row => row.index === slot)
          const sourceIds = binding?.events.map(seq => delivery.sources.get(seq)) ?? []
          if (delivery.revisit && turn === current && slot < (delivery.prior?.interpretations.length ?? 0)
            && (!sourceIds.length || sourceIds.every(Boolean))) return []
          const insert = Math.max(0, delivery.visible.findLastIndex(m => m.source.kind === 'user'))
          const numberOf = (id: string) => {
            const i = delivery.visible.findIndex(m => m.id === id)
            return i + (i >= insert ? 2 : 1)
          }
          if (current.notePolicy === 2 && (!sourceIds.length || sourceIds.some(id => !id))) {
            const conflicts = links.filter(row => row.kind === 'conflict').map(row => `conflict: message ${numberOf(row.source)}`)
            return [`${rest} [source not in view; unverified]${conflicts.length ? ` [${conflicts.join('; ')}]` : ''}`]
          }
          if (links.length && rest === text) {
            const refs = links.map(row => `${row.kind}: message ${numberOf(row.source)}`)
            return [`${text} [relations: ${refs.join('; ')}]`]
          }
          if (current.notePolicy === 2 && sourceIds.length) {
            const positions = sourceIds.flatMap(id => id ? [numberOf(id)] : [])
            return [`${rest} [observations: ${positions.join(', ')}]`]
          }
          return [rest]
        })
      }
      if (turn === current && !summary.interpretations.length && !summary.hypotheses.length && !summary.lessons.length
        && !summary.facts.length && !summary.conclusions.length && !summary.completed.length && !summary.achievements.length
        && !summary.revisions.length && !summary.ruledOut.length && !summary.blockers.length && !summary.openIssues.length) {
        summary.nextActions = []
      }
      return { ...turn, summary }
    })
    if (current.steps > 1) {
      turns = turns.slice(-1)
      fusions = []
      global.currentObjectives = []
    }
  }
  const required = Object.entries(global).filter(([, values]) => values.length)
  if (required.length && !include({ task: current.taskId, ...Object.fromEntries(required) })) return
  const boundary = turns.at(-recent)?.turn ?? 0
  const covered = new Set<string>()
  for (const turn of turns.slice(-recent).reverse()) {
    if (!allowed.has(turn.taskId)) continue
    const { requirements: _originals, objectives, ...fields } = turn.summary
    const entries = Object.entries(turn.turn === current.turn ? fields : { objectives, ...fields }).filter(([, items]) => items.length)
    if (entries.length && !include({ task: turn.taskId, turn: turn.turn, ...Object.fromEntries(entries) })) break
  }
  for (const fusion of fusions) {
    if (!allowed.has(fusion.taskId) || !fusion.sources.every(s => s.turn < boundary)) continue
    if (!include({ task: fusion.taskId, turns: fusion.sources.map(s => s.turn), [fusion.field]: fusion.text })) continue
    for (const s of fusion.sources) covered.add(`${s.turn}:${fusion.field}:${s.item}`)
  }
  for (const turn of turns.slice(0, -recent).reverse()) {
    if (!allowed.has(turn.taskId)) continue
    const { requirements: _originals, ...fields } = turn.summary
    const entries = Object.entries(fields).flatMap<[string, string[]]>(([field, items]) => {
      const remaining = items.filter((_, i) => !covered.has(`${turn.turn}:${field}:${i}`))
      return remaining.length ? [[field, remaining]] : []
    })
    if (entries.length && !include({ task: turn.taskId, turn: turn.turn, ...Object.fromEntries(entries) })) break
  }
  const overview = required.length ? rows.shift() : undefined
  return rows.length || overview ? [prefix, ...overview ? [overview] : [], ...rows.reverse()].join('\n') : undefined
}
