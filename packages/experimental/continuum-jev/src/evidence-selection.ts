import type { MemorySelectionCandidate } from './index.ts'
import { memorySearchTerms, type MemoryId } from '@deepseek-ai/dsh-continuum'

/** A single excerpt need not answer all parts of a compound question. */
export const contributionRules = {
  spending: 'For a total, one completed purchase with an amount for the requested category counts as partial evidence. '
    + 'It need not give the total.',
  count: 'Evidence of one distinct occurrence or a stated count within the requested scope is enough. '
    + 'Keep a reported event even within a plan or question. A mere mention is not an event.',
  time: 'An event date, relative time or ordering of one relevant event helps establish the requested timeline.',
  duration: 'A stated elapsed time is direct evidence of duration even if the topic changes. A start or end of the activity also helps.',
  measurement: 'The source reports a measurement or observed rate for the requested activity. '
    + 'A proposed target in the same passage does not invalidate the actual measurement.',
  change: 'An earlier or later value, correction or effective date for the requested subject helps establish the change.',
  compare: 'A fact about one side of the comparison on a requested dimension is enough. Keep each value tied to its subject.',
  preference: 'A user preference, experience, existing resource, constraint or future plan would personalize the advice. '
    + 'A preference may carry over to a new occasion or destination.',
  fact: 'A statement gives the requested subject’s attribute or a fact needed to identify it, even as background to another request.',
} as const

/** A time unit or an explicit temporal relation distinguishes an interval from a physical length. */
export function asksForInterval(text: string): boolean {
  return /\bhow (?:many (?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)|long (?:ago|until|before|after|since))\b/iu.test(text)
    || /多久|(?:多少|几)个?(?:小时|分钟|秒|天|周|月|年)/iu.test(text)
}

/** Select a judgement rule from the question alone, never from candidate text.
 * @param query - Bounded user question.
 * @returns The contribution a single record can make to the answer.
 */
export function evidenceKind(query: string): keyof typeof contributionRules {
  const q = query.replace(/^\s*current date:[^\n]*\n/iu, '').replace(/^question:\s*/iu, '').trim()
  if (/\b(?:compare|versus|vs|difference between|more than|less than)\b|对比|比较|相比|哪(?:个|种)更/iu.test(q)) return 'compare'
  const pastAdvice = /\b(?:did you|you (?:recommended|suggested|advised)|advice you gave)\b/iu.test(q)
    || /你.{0,8}(?:建议过|推荐过)|(?:上次|之前|以前).{0,8}(?:建议|推荐)/u.test(q)
  const advice = /\b(?:recommend(?:ations?)?|suggest(?:ions?)?|advice|tips|should I)\b|推荐|建议|有什么办法|如何选择/iu
  const target = /\b(?:budget|target|goal|aim for|how much should I|how many should I)\b|目标|预算/iu
  const quantity = /\b(?:how many|how often|number of|count of)\b|多少次|几次|多少个|几个/iu.test(q)
  if (advice.test(q) && !quantity && !target.test(q) && !pastAdvice) return 'preference'
  const interval = asksForInterval(q)
  if (interval && /\b(?:ago|since|before|after|until)\b|[钟时秒天周月年][前后]/iu.test(q)) return 'time'
  if (/^(?:when\b|in what order\b)|\b(?:chronological|happened first)\b|先后|哪天|什么时候|何时|顺序/iu.test(q)) return 'time'
  if (/\b(?:average[ds]?|averaging)\b|平均|日均|周均|月均/iu.test(q)
    && !/\b(?:should|would|will|target|goal|aim|plan|budget|estimate)\b|目标|计划|预算|建议|应该/iu.test(q)) return 'measurement'
  if (interval || /\b(?:how long (?:have|has|had|did|do|does|will)|how much time|duration)\b|多少时间/iu.test(q)) return 'duration'
  if (/\b(?:should|would|budget|plan to|will|might|estimate)\b|预计|打算|计划|预算/iu.test(q)) return 'fact'
  if (quantity) return 'count'
  const money = /\b(?:spent|spend|paid|pay|expenses?|purchases?|costs?|spending)\b|花费|支出|开销|花了|支付|费用/iu
  const amount = /\b(?:how much|total|altogether|sum|combined)\b|合计|总共|一共|多少(?:钱|元)|总额/iu
  if (money.test(q) && amount.test(q)) return 'spending'
  if (/\b(?:change[ds]?|updated?|latest|originally|previously|used to|changed from)\b|变化|改成|更新|原来|目前|最新/iu.test(q)) return 'change'
  return 'fact'
}

interface ScoredExcerpt {
  readonly id: MemoryId
  readonly excerpt: string
  readonly relevance: number
}

function termsOf(text: string): Set<string> {
  // Single digits carry facts even when they are too short for the lexical index.
  return new Set([...memorySearchTerms(text), ...(text.match(/\p{N}+(?:[.,]\p{N}+)*/gu) ?? [])])
}

/**
 * Extract distinct topic terms from a query or record while ignoring a leading source date header.
 * @param text - A query or a record with an optional date header.
 * @returns Distinct words and numbers from the body, excluding the header.
 */
export function topicTerms(text: string): Set<string> {
  // A source header is not evidence of the topic. Keep numbers and dates stated in the body.
  const body = text.replace(/^\s*(?:(?:session|current|local)\s+)?(?:date|time|timestamp|当前日期|当前时间)\s*[:：]\s*\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ \t]+\(\p{L}+\))?(?:[ T]\d{1,2}:\d{2}(?::\d{2})?Z?)?[ \t]*\r?\n/iu, '')
  return termsOf(body)
}

// Ignore conversational framing and equivalent payment wording. Preserve the order of
// subjects, values, units, dates, qualifiers and negations; do not merge occurrences.
function claimText(text: string): string {
  return text.trim()
    .replace(/^(?:(?:as (?:i|we) (?:already |previously )?(?:said|mentioned|noted|explained)|by the way|just to recap|to repeat)\s*[:,，]\s*|(?:顺便说一下|正如我之前提到的|再说一遍)[，,:：]\s*)/iu, '')
    .replace(/\s+/gu, ' ').replace(/[.!。！]+$/u, '')
    .replace(/\bspent (\p{Sc}\s*\d[\d.,]*) on /gu, 'paid $1 for ')
}

/** Delay restatements until other evidence has had a chance to be scored. Preserve the
 * original candidates, including deferred occurrences, for binding and audit.
 * @param pool - Authorized, category-filtered records in source ranking order.
 * @param query - Bounded query whose missing topics can use vacated slots.
 * @param limit - Number of candidates that can be scored in this batch.
 * @returns The distinct prefix, complementary replacements and then the deferred candidates.
 */
export function orderScoringPool<T extends { readonly label: string; readonly excerpt: string }>(
  pool: readonly T[], query: string, limit: number,
): T[] {
  const first: T[] = []
  const restated: T[] = []
  const copies: T[] = []
  const excerpts = new Set<string>()
  const claims = new Set<string>()
  let retained = 0
  for (const [index, item] of pool.entries()) {
    const key = JSON.stringify([item.label, claimText(item.excerpt)])
    if (excerpts.has(item.excerpt)) copies.push(item)
    else if (claims.has(key)) restated.push(item)
    else {
      first.push(item)
      if (index < limit) retained++
    }
    excerpts.add(item.excerpt)
    claims.add(key)
  }
  if (retained === limit) return [...first, ...restated, ...copies]

  // Allocate only vacated positions. Distinct top hits stay in their original order.
  const missing = topicTerms(query)
  const offered = first.slice(0, retained)
  for (const item of offered) for (const term of topicTerms(item.excerpt)) missing.delete(term)
  const remainder: T[] = []
  for (const item of first.slice(retained)) {
    const before = missing.size
    if (offered.length < limit && before > 0) {
      for (const term of topicTerms(item.excerpt)) missing.delete(term)
    }
    if (missing.size < before) offered.push(item)
    else remainder.push(item)
  }
  return [...offered, ...remainder, ...restated, ...copies]
}

/**
 * Preserve the leading page and move a bounded number of complementary quotes ahead of its tail.
 * @param rows - Unique authorized candidates in their original ranking order.
 * @param terms - Topic terms already extracted for peer selection, indexed by original position.
 * @param query - Active retrieval goals without inactive alternatives.
 * @param width - Existing provider page capacity, not an additional allowance.
 * @returns A permutation for judgement only. The original order still resolves tied keeps.
 */
export function orderEvidencePages(
  rows: readonly MemorySelectionCandidate[], terms: readonly Set<string>[], query: string, width: number,
): readonly MemorySelectionCandidate[] {
  if (rows.length <= width) return rows
  const lead = rows.slice(0, width)
  const linked = new Set(lead.flatMap(row => row.linked?.map(link => link.id) ?? []))
  const anchors = new Set<string>(lead.map(row => row.id))
  const missing = topicTerms(query)
  for (let i = 0; i < width; i++) for (const term of terms[i] ?? []) missing.delete(term)
  const promoted = new Set<MemorySelectionCandidate>()
  const routes = new Map<number, { rank: number; row: MemorySelectionCandidate }[]>()
  for (let i = width; i < rows.length && promoted.size < width; i++) {
    const row = rows[i]
    if (!row) continue
    const before = missing.size
    for (const term of terms[i] ?? []) if (term.length >= 3 || /[^\p{Script=Latin}]/u.test(term)) missing.delete(term)
    if (missing.size < before || linked.has(row.id) || row.linked?.some(link => anchors.has(link.id))) {
      promoted.add(row)
      continue
    }
    for (const { point, rank } of row.pointRanks ?? []) {
      const list = routes.get(point) ?? []
      list.push({ rank, row })
      routes.set(point, list)
    }
  }
  // One shared overview may match every point. Let each route nominate its next distinct source.
  for (const [, list] of [...routes].sort(([a], [b]) => a - b)) {
    if (promoted.size === width) break
    const next = list.sort((a, b) => a.rank - b.rank).find(item => !promoted.has(item.row))
    if (next) promoted.add(next.row)
  }
  const tail = rows.slice(width).filter(row => !promoted.has(row))
  return [...lead, ...promoted, ...orderScoringPool(tail, query, width)]
}

/** Combine specialist nominations before the existing keep/drop vote, never as additional votes.
 * @param rows - Authorized candidates from the same snapshot, in the original scoring order.
 * @param purposes - Active goals from the direction decision.
 * @param peers - Existing contextual quotes, indexed by original row position.
 */
export function addExpertPeers(rows: readonly MemorySelectionCandidate[], purposes: ReadonlySet<string>, peers: Map<number, number[]>) {
  const timeline = purposes.has('time')
  const premise = purposes.has('compare') || purposes.has('collection')
  if (!timeline && !premise) return
  // A continuation can have no query words. Use source order, not retrieval order, and never join different segments.
  const segments = new Map<string, Map<number, number>>()
  for (const [index, row] of rows.entries()) {
    if (!row.origin || row.role !== 'user') continue
    const { group, position } = row.origin
    const positions = segments.get(group) ?? new Map<number, number>()
    if (!positions.has(position)) positions.set(position, index)
    segments.set(group, positions)
  }
  for (const [index, row] of rows.entries()) {
    if (!row.origin || row.role !== 'user') continue
    const neighbours = segments.get(row.origin.group)
    const list = peers.get(index)
    if (!list) continue
    for (const delta of [-1, 1, -2, 2]) {
      const other = neighbours?.get(row.origin.position + delta)
      if (other === undefined) continue
      if (!list.includes(other)) list.push(other)
      break
    }
  }
  // Point zero represents the entire question, not a relationship between two facts.
  const routes = new Map<number, { index: number; rank: number; date?: string | undefined }[]>()
  for (const [index, row] of rows.entries()) {
    if (row.role !== 'user') continue
    for (const { point, rank } of row.pointRanks ?? []) {
      if (point <= 0) continue
      const route = routes.get(point) ?? []
      route.push({ index, rank, date: row.date })
      routes.set(point, route)
    }
  }
  const dated = new Set<number>()
  const paired = new Set<number>()
  for (const route of routes.values()) {
    if (route.length < 2) continue
    const ranked = route.toSorted((a, b) => a.rank - b.rank)
    const times = timeline ? route.filter(row => row.date).sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '')) : []
    for (const row of route) {
      const list = peers.get(row.index)
      if (!list) continue
      const offer = (index: number | undefined, used: Set<number>) => {
        if (index === undefined || index === row.index || used.has(row.index)) return
        used.add(row.index)
        if (!list.includes(index)) list.push(index)
      }
      if (premise) offer(ranked[0]?.index === row.index ? ranked[1]?.index : ranked[0]?.index, paired)
      if (row.date && times[0]?.date !== times.at(-1)?.date) {
        offer(row.date === times.at(-1)?.date ? times[0]?.index : times.at(-1)?.index, dated)
      }
    }
  }
}

/**
 * Allocate scarce positions among already qualified excerpts, without merging their source records.
 * @param query - the same bounded question used to score the excerpts.
 * @param ranked - distinct, authorized candidates in descending relevance order.
 * @param limit - the existing cap on selected records.
 * @returns the most relevant record first, then evidence that covers different parts of the question.
 */
export function selectComplementaryEvidence(query: string, ranked: readonly ScoredExcerpt[], limit: number): MemoryId[] {
  if (ranked.length <= limit) return ranked.map(item => item.id)
  const uncovered = termsOf(query)
  const remaining = ranked.map(item => ({ ...item, terms: termsOf(item.excerpt), overlap: 0 }))
  const selected: MemoryId[] = []
  while (selected.length < limit && remaining.length > 0) {
    let best = 0
    let bestScore = -1
    for (const [index, candidate] of remaining.entries()) {
      let gain = 0
      if (selected.length > 0) {
        for (const term of uncovered) if (candidate.terms.has(term)) gain += 1
      }
      const score = candidate.relevance * (1 + gain - candidate.overlap)
      if (score > bestScore) {
        best = index
        bestScore = score
      }
    }
    const next = remaining.splice(best, 1)[0]
    if (next === undefined) break
    selected.push(next.id)
    for (const term of next.terms) uncovered.delete(term)
    for (const candidate of remaining) {
      let common = 0
      for (const term of candidate.terms) if (next.terms.has(term)) common += 1
      const union = candidate.terms.size + next.terms.size - common
      if (union > 0) candidate.overlap = Math.max(candidate.overlap, common / union)
    }
  }
  return selected
}
