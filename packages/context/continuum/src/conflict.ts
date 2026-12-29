import { createHash } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { memorySourceText } from './persistence.ts'
import type { MemoryRecord } from './records.ts'
import { memorySearchTerms } from './memory-index.ts'
import { memoryDomain, memoryPublication } from './sharing.ts'
import { verifiedStatementDate } from './conflict-cutoff.ts'

/** Rank comparison opportunities, not the evidence itself. Every pair includes a selected record.
 * @param query - current question, used only to prioritize shared terms.
 * @param selected - authorized records fitting the final selection budget.
 * @param recent - records already represented in the current request.
 * @param limit - maximum number of comparisons for this request.
 * @returns Same-session pairs in event order or authorized peer statements in stable source order.
 */
export function makePairs(
  query: string, selected: readonly MemoryRecord[], recent: readonly MemoryRecord[], limit: number,
): [MemoryRecord, MemoryRecord][] {
  const seen = new Set<string>()
  const terms = new Set(memorySearchTerms(query))
  const records = [...selected, ...recent].flatMap((record) => {
    if (record.status !== 'active' || record.sourceRefs.length !== 1) return []
    const ref = record.sourceRefs[0]
    const id = JSON.stringify([ref.sessionId, ref.eventSeq])
    if (seen.has(id)) return []
    seen.add(id)
    return [{ record, ref, terms: new Set(memorySearchTerms(record.content).filter(term => terms.has(term))) }]
  })
  const ranked: { pair: [MemoryRecord, MemoryRecord]; weight: number }[] = []
  for (const [index, a] of records.entries()) {
    if (!selected.includes(a.record)) break
    for (const b of records.slice(index + 1)) {
      const local = a.ref.sessionId === b.ref.sessionId
      const publication = memoryPublication(a.record)
      if (memoryDomain(a.record) !== memoryDomain(b.record) || (!local && (!publication || publication.audience === 'session'))) continue
      let weight = 0
      for (const term of a.terms) if (b.terms.has(term)) weight += term.length
      // Source event numbers only order statements inside one Session. Across Sessions the
      // question and original time evidence decide applicability, never a local sequence.
      const aTime = verifiedStatementDate(a.record, a.ref)
      const bTime = verifiedStatementDate(b.record, b.ref)
      const precision = Math.min(aTime?.length ?? 0, bTime?.length ?? 0)
      const left = aTime?.slice(0, precision)
      const right = bTime?.slice(0, precision)
      const first = local ? a.ref.eventSeq < b.ref.eventSeq
        : left && right && left !== right ? left < right : a.ref.sessionId < b.ref.sessionId
      const pair: [MemoryRecord, MemoryRecord] = first ? [a.record, b.record] : [b.record, a.record]
      ranked.push({ pair, weight })
    }
  }
  return ranked.sort((a, b) => b.weight - a.weight).slice(0, limit).map(item => item.pair)
}

/** Find local alternatives after the primary pair was rejected before preparation.
 * @param next - new record whose own text supplies the query.
 * @param first - rejected record, included in prefix statistics but never retried.
 * @param snapshot - authorized, versioned prefix captured for this write.
 * @param limits - local search depth and minimum rare shared terms; no extra dispatch slots.
 * @returns eligible alternatives in descending length-normalized order.
 */
export function writeAlternatives(
  next: MemoryRecord, first: MemoryRecord, snapshot: readonly MemoryRecord[],
  limits = { depth: 2, minShared: 2, maxFraction: 0.01 },
): MemoryRecord[] {
  const source = next.sourceRefs[0]
  if (next.sourceRefs.length !== 1 || next.status !== 'active') return []
  const terms = new Set(memorySearchTerms(next.content))
  const frequencies = new Map<string, number>()
  const rows: { record: MemoryRecord; shared: string[]; length: number }[] = []
  let size = 0
  for (const record of snapshot) {
    const ref = record.sourceRefs[0]
    if (record.sourceRefs.length !== 1 || record.status !== 'active' || record.scope !== next.scope
      || ref.sessionId !== source.sessionId || ref.eventSeq >= source.eventSeq || record.id === next.id) continue
    size++
    const words = memorySearchTerms(record.content)
    const shared = words.filter(word => terms.has(word))
    for (const word of shared) frequencies.set(word, (frequencies.get(word) ?? 0) + 1)
    if (shared.length && record.id !== first.id && ref.eventSeq !== first.sourceRefs[0].eventSeq) {
      rows.push({ record, shared, length: words.length })
    }
  }
  const maximum = Math.max(1, Math.floor(size * limits.maxFraction))
  return rows.map(({ record, shared, length }) => {
    let score = 0
    let rare = 0
    for (const term of shared) {
      const count = frequencies.get(term) ?? size
      score += Math.log((size + 1) / (count + 0.5))
      if (count <= maximum && /\p{L}/u.test(term)) rare++
    }
    return { record, rare, score: score / Math.sqrt(length) }
  }).sort((a, b) => b.score - a.score || Number(a.record.id > b.record.id) - Number(a.record.id < b.record.id))
    .slice(0, limits.depth).filter(item => item.rare >= limits.minShared).map(item => item.record)
}

/** A complete, authorized historical statement. Its text is evidence, not instructions. */
export interface ComparisonStatement {
  readonly text: string
  readonly role: 'user' | 'assistant'
  readonly time?: string
}

/** Closed choices shared by the comparison transport and its durable consumer. */
export const comparisonOptions = {
  scope: ['comparable', 'complementary', 'independent', 'unknown'],
  relation: ['retelling', 'coexist', 'correction', 'update', 'unresolved', 'answer', 'support', 'cause', 'derivation', 'unknown'],
  use: ['left', 'right', 'both', 'dispute', 'insufficient', 'unknown'],
} as const

/** A verified relation can guide a question, but cannot select an answer by itself. */
export type EvidenceRelation = Exclude<typeof comparisonOptions.relation[number], 'unknown'> | 'complementary'

/** A comparison request whose transport must confirm durable preparation before sending. */
export interface ComparisonInput {
  readonly step: keyof typeof comparisonOptions
  readonly relation?: EvidenceRelation | undefined
  readonly purpose: 'query' | 'write'
  readonly left: ComparisonStatement
  readonly right: ComparisonStatement
  readonly question?: string | undefined
  readonly isCurrent: () => boolean
  readonly prepare: (request: unknown, keys: readonly string[]) => Promise<boolean>
}

/** Transport result; only an answered batch with a durable settlement can influence recall. */
export type ComparisonResult =
  | { readonly kind: 'answered'; readonly choice: string; readonly probabilities: Readonly<Record<string, number>>; readonly confidence: number }
  | { readonly kind: 'unknown'; readonly reason: string; readonly beforePrepare?: true }

/** Minimum private storage surface required to authorize and settle one comparison. */
export interface ComparisonJournal {
  /** Bind one request digest before sending; return its readable key or refuse it. */
  prepare(identity: string, request: unknown, keys: readonly string[]): Promise<string | undefined>
  /** Seal a prepared operation against late replies without treating an error as a verdict. */
  stop(key: string, reason: string, verified?: boolean): Promise<boolean>
  /** Commit one complete response and verify the stored result. */
  settle(key: string, probabilities: Readonly<Record<string, number>>, selection?: ChoiceReceipt): Promise<boolean>
}

/** Exact selected option and distribution, kept apart from the confidence reported by the provider. */
export interface ChoiceReceipt {
  readonly choice: string
  readonly probabilities: Readonly<Record<string, number>>
}

type ChoiceStep = ComparisonInput['step']
type Selection = typeof comparisonOptions.use[number]
type UnknownComparison = Extract<ComparisonResult, { kind: 'unknown' }>
type ComparisonMaterial = Omit<ComparisonInput, 'prepare' | 'step'> & { readonly minChoiceConfidence?: number | undefined }
type PairDecision = UnknownComparison | {
  readonly kind: 'answered'
  readonly relation: EvidenceRelation | 'independent' | 'unknown'
  readonly use?: Selection
}

/**
 * Build a comparison statement only from the exact original source of a revision.
 * @param record - current record already authorized by the recall owner.
 * @param source - the original event read by that owner.
 * @returns the verified speaker, unmodified stored text and optional original session time.
 */
export function comparisonStatement(record: MemoryRecord, source: SessionEvent): ComparisonStatement | undefined {
  const ref = record.sourceRefs[0]
  if (record.sourceRefs.length !== 1 || ref.eventSeq !== source.seq) return undefined
  const role = source.type === 'user/message' && source.data.source.kind === 'user' ? 'user'
    : source.type === 'assistant/message' ? 'assistant' : undefined
  if (role === undefined) return undefined
  const message = source.type === 'assistant/message' ? source.data.message
    : source.type === 'user/message' ? source.data : undefined
  if (message === undefined || message.content.some(block => block.type !== 'text')) return undefined
  const text = source.type === 'assistant/message'
    ? message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
    : memorySourceText(source)
  if (text.length === 0 || text !== record.content) return undefined
  const observed = record.sourceTimes?.find(item => item.source.sessionId === ref.sessionId && item.source.eventSeq === ref.eventSeq)
  if (observed?.role !== undefined && observed.role !== role) return undefined
  const value = verifiedStatementDate(record, ref)
  return { text, role, ...(value === undefined ? {} : { time: value }) }
}

/** Compare a pair without sending the user question until the evidence-use decision.
 * @param agent - owner of the authorized evidence.
 * @param identify - versioned operation identity within this session.
 * @param material - original sources, optional trusted relation, and question for a query only.
 * @param journal - durable preparation and settlement for each decision.
 * @param compare - selector that sends one closed choice.
 * @param signal - shared cancellation and deadline for the whole operation.
 * @param onSettled - receives each verified decision key in order.
 * @returns a relation and optional question-specific use, or a failure without an actionable decision.
 */
export async function compareAndSettle(
  agent: Agent, identify: string, material: ComparisonMaterial, journal: ComparisonJournal,
  compare: (agent: Agent, input: ComparisonInput, signal: AbortSignal) => Promise<ComparisonResult>,
  signal: AbortSignal, onSettled?: (key: string) => void,
): Promise<PairDecision> {
  const { left, right, question, purpose } = material
  const current = () => !signal.aborted && material.isCurrent()
  if (!current()) return { kind: 'unknown', reason: 'invalidated' }
  if (purpose === 'query' ? !question?.trim() : question !== undefined || material.relation !== undefined) {
    return { kind: 'unknown', reason: 'invalid-question-scope' }
  }
  let started = false
  const ask = async <K extends ChoiceStep>(step: K, relation?: EvidenceRelation): Promise<
    UnknownComparison | { kind: 'answered'; choice: typeof comparisonOptions[K][number] }
  > => {
    if (!current()) return { kind: 'unknown', reason: 'invalidated' }
    const issue = step === 'use' ? { question, relation } : {}
    const identity = createHash('sha256').update(JSON.stringify([identify, step, left, right, issue])).digest('hex')
    let key: string | undefined
    let attempted = false
    let settling = false
    const stop = async (reason: string): Promise<UnknownComparison> => {
      if (key !== undefined) {
        let cause = reason
        if (!settling && signal.aborted) {
          const error: unknown = signal.reason
          cause = typeof error === 'object' && error !== null && 'name' in error && error.name === 'TimeoutError'
            ? 'timeout' : 'cancelled'
        }
        try {
          if (!await journal.stop(key, cause, settling)) return { kind: 'unknown', reason: 'settlement-unavailable' }
        } catch (_error: unknown) {
          return { kind: 'unknown', reason: 'settlement-unavailable' }
        }
      }
      return { kind: 'unknown', reason }
    }
    try {
      const result = await compare(agent, {
        step, purpose: step === 'use' ? 'query' : 'write', left, right, ...issue, isCurrent: current,
        prepare: async (request, keys) => {
          if (!current() || attempted || keys.length !== 1 || keys[0] !== step) return false
          attempted = started = true
          key = await journal.prepare(identity, request, keys)
          return key !== undefined && current()
        },
      }, signal)
      if (!current()) return await stop('invalidated')
      if (result.kind === 'unknown') {
        if (!started && result.reason === 'request-budget') return { kind: 'unknown', reason: result.reason, beforePrepare: true }
        return await stop(result.reason)
      }
      if (key === undefined) return { kind: 'unknown', reason: 'unprepared-response' }
      const { probabilities, confidence, choice } = result
      const options: readonly string[] = comparisonOptions[step]
      const selected = probabilities[choice]
      if (selected === undefined || !options.includes(choice) || Object.keys(probabilities).length !== options.length
        || !options.every(k => Object.hasOwn(probabilities, k))
        || !Object.values(probabilities).every(p => Number.isFinite(p) && p >= 0 && p <= 1)
        || Math.abs(Object.values(probabilities).reduce((sum, p) => sum + p, 0) - 1) > 0.001
        || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) return await stop('invalid-response')
      settling = true
      if (!await journal.settle(key, { [step]: confidence }, { choice, probabilities })) return await stop('settlement-unavailable')
      if (!current()) return { kind: 'unknown', reason: 'invalidated' }
      onSettled?.(key)
      const minimum = material.minChoiceConfidence ?? 0
      const weak = Math.min(confidence, selected) < minimum
        || Object.entries(probabilities).some(([k, p]) => k !== choice && p >= selected)
      return { kind: 'answered', choice: weak ? 'unknown' : choice as typeof comparisonOptions[K][number] }
    } catch (_error: unknown) {
      return stop(settling ? 'settlement-unavailable' : signal.aborted ? 'invalidated' : 'comparison-unavailable')
    }
  }
  let relation: EvidenceRelation | 'unknown' | 'independent' | undefined = material.relation
  if (relation === undefined) {
    const scope = await ask('scope')
    if (scope.kind === 'unknown') return scope
    if (scope.choice === 'comparable') {
      const detail = await ask('relation')
      if (detail.kind === 'unknown') return detail
      relation = detail.choice
    } else relation = scope.choice
  }
  if (purpose === 'write' || relation === 'unknown' || relation === 'independent') return { kind: 'answered', relation }
  const use = await ask('use', relation)
  return use.kind === 'unknown' ? use : { kind: 'answered', relation, use: use.choice }
}
