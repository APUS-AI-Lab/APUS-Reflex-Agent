import { assistantQuestionSeq, recoverAssistantExcerpt, canReadAssistantExcerpt, admittedSpeaker } from './source-excerpt.ts'
import { personalContext } from './personal-context.ts'
import { verifiedStatementDate } from './conflict-cutoff.ts'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ContinuumMemoryContextConfig, ContinuumMemorySelector, MemoryAnnotation, MemoryTarget } from './context.ts'
import type { MemoryId, MemoryRecord } from './records.ts'
import { durationPeer, evidenceMatches, evidenceSpan, evidenceTerms, rankEvidence } from './evidence-recall.ts'
import {
  budgetMemoryWorkingSetWithDrops, rankedMemoryCandidate, type MemoryBudgetOutcome, type MemoryCandidate,
} from './retrieval.ts'

type Assess = NonNullable<ContinuumMemorySelector['assessCoverage']>

/** Evaluate only attributed relations whose endpoints survived the actual byte selection.
 * @param targets - Goals of the decision, not labels from an unrelated lookup.
 * @param annotations - Settled roles and relations; absence of a label is not a negative fact.
 * @param shown - Excerpts remaining after selection and dependency checks.
 * @returns Bounded guidance for the main model, never an inferred answer.
 */
export function evidenceChecks(targets: readonly MemoryTarget[], annotations: readonly MemoryAnnotation[],
  shown: readonly MemoryCandidate[]): string[] {
  const visible = new Set<string>(shown.map(row => row.id))
  const byGoal = Map.groupBy(annotations, entry => entry.target)
  const notes = new Set<string>()
  for (const [i, goal] of targets.entries()) {
    const rows = (byGoal.get(i) ?? []).filter(row => row.ids.length && new Set(row.ids).size === row.ids.length
      && row.ids.every(id => visible.has(id)))
    const contested = new Set(rows.flatMap(row => row.kind === 'counter' || row.kind === 'dispute' ? row.ids : []))
    // An intact path needs every premise. An independent path does not inherit a different source's dispute.
    const has = (kind: string, size = 1) => rows.some(row => row.kind === kind && row.ids.length === size
      && row.ids.every(id => !contested.has(id)))
    const warn = (text: string) => notes.add(`Goal ${i + 1}: ${text}`)
    if (goal.incomplete) warn('Review the full request for omitted constraints before concluding.')
    if (contested.size) warn('Check conflicting sources and their scope; do not assume the latest mention is a correction.')
    if (goal.purposes.includes('compare') && !has('compare', 2) && !has('split', 2) && !has('direct')) {
      warn('Check the baseline or denominator, subject, time window and units before calculating.')
    }
    if (goal.purposes.includes('time') && !has('interval', 2) && !has('effective', 2) && !has('direct')) {
      warn('Check event dates against their own sources; the question date is not necessarily an endpoint.')
    }
    if (goal.purposes.includes('preference')) {
      warn('Use only applicable first-hand constraints that change the advice. Separate plans, prior attempts and other speakers’ suggestions.')
    }
    if (goal.purposes.includes('collection')) {
      warn('Check the counting unit, scope, exclusions and duplicates. Distinguish a complete source from a partial list.')
    }
    if (has('condition') || has('supplement')) {
      if (!has('direct') && !has('compare', 2) && !has('interval', 2) && !has('split', 2)) {
        warn('Verify the missing premise or another independent source before relying on partial evidence.')
      }
    }
  }
  return [...notes]
}

/** Suggest verification, never an inferred fact. The caller spends only spare space after delivering evidence.
 * @param targets - The original goals, even when a follow-up asks about just one detail.
 * @returns One applicable check per purpose, independent of the number of quoted sources.
 */
export function answerChecks(targets: readonly MemoryTarget[]): string[] {
  const purposes = new Set(targets.flatMap(target => target.purposes))
  const checks: string[] = []
  if (purposes.has('collection')) {
    checks.push('Look for missing members under other names or activities. Count distinct events only for event counts. '
      + 'Separate personal contributions from group totals and pending actions from completed ones.')
  }
  if (purposes.has('time')) {
    checks.push('For intervals, identify both endpoints in the question. Resolve relative dates from their own messages. '
      + 'Use today only if the question is relative to now. A deadline does not establish when an action occurred.')
  }
  if (purposes.has('preference')) {
    checks.push('Use the person’s existing resources, experience and preferences to choose and explain relevant options. '
      + 'Do not ask again for known details or assume a prior suggestion was adopted.')
  }
  if (purposes.has('fact')) {
    checks.push('Match the requested role and period. If only a different role or period is documented, identify the gap.')
  }
  return checks
}

/** Keep the speaker and statement time separate from the event described in the text.
 * @param candidate - An authorized excerpt and its source revision.
 * @param session - Active coverage may also verify live admissions against the current session.
 * @returns A quote with attribution only when a single matching source exists.
 */
export function evidenceOf(candidate: MemoryCandidate, session?: Session): Parameters<Assess>[1][number] {
  const { id, record, excerpt } = candidate
  const ref = record.sourceRefs.length === 1 ? record.sourceRefs[0] : undefined
  const time = record.sourceTimes?.length === 1 ? record.sourceTimes[0] : undefined
  const source = ref && time && ref.sessionId === time.source.sessionId && ref.eventSeq === time.source.eventSeq ? time : undefined
  const date = source ? verifiedStatementDate(record, source.source) : undefined
  const role = admittedSpeaker(record, session)
  return { id, excerpt, ...(role ? { role } : {}), ...(date ? { date } : {}) }
}

/** Only a permutation of the original, already qualified candidates is admissible. */
function arrange(pool: readonly MemoryCandidate[], order: readonly string[]): readonly MemoryCandidate[] {
  const positions = new Map(order.map((id, index) => [id, index]))
  return pool.toSorted((a, b) => (positions.get(a.id) ?? order.length) - (positions.get(b.id) ?? order.length))
}

/** Local checks run inside one pre-step. No additional provider request or new read authority is created. */
export class EvidencePass {
  private readonly active: boolean
  private readonly limit: number
  private readonly quotes = new Map<string, MemoryCandidate | undefined>()
  private supplemented = false
  private missing: readonly string[] = []
  private readonly nominated: string[] = []

  constructor(
    private readonly session: Session,
    private readonly query: string,
    private readonly config: ContinuumMemoryContextConfig,
    private readonly assess: Assess,
  ) {
    this.active = config.evidenceCoverageMode === 'active'
    this.limit = config.maxRerankCandidates ?? config.maxCandidates
  }

  /**
   * Build metadata for the existing recall trace. Shadow mode never alters the submitted messages.
   * @returns The configured mode, missing topics, nominated ids, source reads, and recovered excerpt ranges.
   */
  report(): {
    mode: 'off' | 'shadow' | 'active' | undefined
    missing: readonly string[]
    nominated: string[]
    sourceReads: number
    recovered: { id: MemoryId; revision: number; from: number; to: number }[]
  } {
    return {
      mode: this.config.evidenceCoverageMode, missing: this.missing, nominated: this.nominated,
      sourceReads: this.quotes.size, recovered: [...this.quotes.values()].flatMap(item => item ? [{
        id: item.id, revision: item.record.revision, from: item.excerptStart, to: item.excerptEnd,
      }] : []),
    }
  }

  /**
   * Also handle a positive direct draft when an empty classification skips fusion.
   * @param item - Candidate whose original assistant excerpt may be recovered when active.
   * @returns The candidate with its recovered excerpt when readable, otherwise the supplied candidate.
   */
  restore(item: MemoryCandidate): MemoryCandidate {
    if (!this.active || !canReadAssistantExcerpt(this.session, item.record)) return item
    if (!this.quotes.has(item.id)) {
      if (this.quotes.size >= (this.config.maxSourceReads ?? 4)) return item
      this.quotes.set(item.id, recoverAssistantExcerpt(this.session, item.record, this.query, this.config.maxExcerptBytes))
    }
    const quote = this.quotes.get(item.id)
    return quote && quote.record.revision === item.record.revision && quote.record.scope === item.record.scope
      ? { ...item, ...quote, record: item.record, score: item.score } : item
  }

  /**
   * Offer missing facts for the normal, bounded relevance judgement. No nomination is a selection.
   * @param pool - Already qualified candidates in ranking order.
   * @param available - Authorized active records eligible for local supplement checks.
   * @param classified - Whether category classification already ran for this question.
   * @returns Candidates in the order offered to the bounded relevance judgement.
   */
  prepare(pool: readonly MemoryCandidate[], available: readonly MemoryRecord[], classified = false): readonly MemoryCandidate[] {
    const initial = pool.slice(0, this.limit).map(item => this.restore(item))
    const check = this.assess(this.query, initial.map(item => evidenceOf(item, this.active ? this.session : undefined)))
    this.missing = check.missing
    if (!this.active) return pool
    const ranked = arrange(initial, check.order)
    const personalContextForQuery = check.preference ? personalContext(this.query) : undefined
    const matchPersonal = personalContextForQuery?.match
    const lookup = !matchPersonal && (
      /\b(?:your (?:answer|list|recommendations?)|you (?:said|wrote|gave|suggested|recommended))\b/iu.test(this.query)
      || /\bdid you (?:say|write|give|list|suggest|recommend|mention|provide)\b/iu.test(this.query)
      || /\b\d+(?:st|nd|rd|th) (?:item|entry)\b|你(?:写|说|列|推荐)|第\d+项/iu.test(this.query)
    )
    if (this.supplemented || (!check.missing.length && !matchPersonal && !lookup) || (this.config.maxEvidencePasses ?? 2) < 2) return ranked
    this.supplemented = true
    const seen = new Set(initial.map(item => item.id))
    const terms = evidenceTerms(check.missing.join(' '))
    const questions = new Map(initial.flatMap((item) => {
      const [ref] = item.record.sourceRefs
      return item.record.sourceRefs.length === 1 && ref.sessionId === this.session.id ? [[ref.eventSeq, item] as const] : []
    }))
    const seeds = ranked.map(item => item.record)
    const hits = available.flatMap((record) => {
      if (seen.has(record.id) || record.status !== 'active' || record.sourceRefs.length !== 1
        || record.sourceRefs[0].sessionId !== this.session.id) return []
      const matchedTerms = evidenceMatches(record, terms)
      const personal = matchPersonal && admittedSpeaker(record, this.session) === 'user' ? matchPersonal(record) : undefined
      const duration = lookup ? undefined : durationPeer(this.query, seeds, record)
      const question = assistantQuestionSeq(this.session, record)
      const request = question === undefined ? undefined : questions.get(question)
      const reply = request !== undefined
      const inspect = lookup && canReadAssistantExcerpt(this.session, record)
      return duration || personal || matchedTerms.length || classified || reply || inspect
        ? [{ record, matchedTerms, score: matchedTerms.length, reply, request, inspect, personal, duration }] : []
    })
    // A verified answer can take its own question's slot only when the user is looking up a prior reply.
    const kept = [...ranked]
    const vacancies = this.limit - ranked.length
    const replaceable = lookup ? [] : ranked.filter(item => admittedSpeaker(item.record, this.session) === 'assistant')
    const generic = personalContextForQuery ? ranked.filter(item => item.score > 0
      && admittedSpeaker(item.record, this.session) === 'user' && personalContextForQuery.genericOnly(item.record)) : []
    const weak = hits.some(hit => hit.duration) ? ranked.filter(item => !evidenceMatches(item.record,
      evidenceTerms(this.query).filter(word => !/^(?:days?|hours?|minutes?|weeks?|total|many|much|spend|spent)$/u.test(word))).length
      && !/\d/u.test(item.excerpt)) : []
    const capacity = lookup ? hits.filter(hit => hit.reply).length : replaceable.length + generic.length + weak.length
    const slots = Math.min(this.config.maxSourceReads ?? 4, vacancies + capacity)
    const ordered = rankEvidence(hits, this.query).sort((a, b) => Number(!!b.duration) - Number(!!a.duration)
      || Number(!!b.personal?.span) - Number(!!a.personal?.span)
      || (b.personal?.priority ?? 0) - (a.personal?.priority ?? 0)
      || (lookup ? Number(b.reply) - Number(a.reply) || Number(b.inspect) - Number(a.inspect) : 0))
    const groups = new Set<number>()
    const preferred = ordered.filter(({ record, matchedTerms, reply }) => {
      const segment = record.sourceTimes?.[0]?.sourceSessionIndex
      if (segment === undefined || matchedTerms.length || reply) return true
      if (groups.has(segment)) return false
      groups.add(segment)
      return true
    })
    for (const hit of preferred) {
      if (this.nominated.length >= slots) break
      const anchor = hit.personal?.anchor
      const span = hit.duration ?? hit.personal?.span ?? evidenceSpan(anchor ? { ...hit, anchor } : hit)
      const candidate = rankedMemoryCandidate(hit.record, 0, this.config.maxExcerptBytes, span)
      if (!candidate) continue
      const excerpt = this.restore(candidate)
      if (hit.inspect && !classified && !hit.reply && !hit.matchedTerms.length && excerpt.sourceLength === undefined) continue
      if (kept.length === this.limit) {
        if (!lookup && ((!hit.matchedTerms.length && !hit.personal && !hit.duration) || admittedSpeaker(excerpt.record, this.session) !== 'user')) continue
        const displaced = lookup ? hit.request
          : replaceable.pop() ?? (hit.duration ? weak.pop() : hit.personal?.span ? generic.pop() : undefined)
        if (!displaced || !kept.includes(displaced)) continue
        kept.splice(kept.indexOf(displaced), 1)
      }
      kept.push(excerpt)
      this.nominated.push(candidate.id)
    }
    return kept
  }

  /**
   * Reassess exactly what fits, without letting commentary displace evidence.
   * @param candidates - Candidates selected for the final model request.
   * @param labels - Optional one-line presentation metadata keyed by record id.
   * @param available - Bytes left after mandatory coverage warnings.
   * @returns The byte-bounded recall and any candidates the budget excluded.
   */
  render(candidates: readonly MemoryCandidate[], labels?: ReadonlyMap<MemoryId, string>,
    available = this.config.maxTotalBytes): MemoryBudgetOutcome {
    const bounded = budgetMemoryWorkingSetWithDrops(this.query, candidates, available, labels)
    const kept = bounded.workingSet.candidates
    const final = this.assess(this.query, kept.map(item => evidenceOf(item, this.active ? this.session : undefined)))
    this.missing = final.missing
    if (!this.active) return bounded
    const presentation = new Map(labels)
    for (const item of kept) {
      const note = final.notes.get(item.id)
      const advice = item === kept[0] ? final.advice : undefined
      const warning = final.blocked?.includes(item.id) ? 'Attribution unconfirmed. Check the subject before using this value.' : undefined
      if (warning || note || advice) presentation.set(item.id, [labels?.get(item.id), warning, note, advice].filter(Boolean).join(' '))
    }
    const { workingSet } = budgetMemoryWorkingSetWithDrops(this.query, kept, available, presentation)
    return { workingSet, dropped: bounded.dropped }
  }
}
