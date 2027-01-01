import type { MemorySelectionCandidate, MemorySelectionRequest } from './index.ts'
import {
  arithmeticPremises, durationSpan, evidenceTerms, memorySearchTerms, personalLead, profileTopics, type MemoryId,
} from '@deepseek-ai/dsh-continuum'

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

function premiseOf(query: string, advice: boolean) {
  const plan = arithmeticPremises(query)
  const nominate = personalLead(query, advice)
  if (!nominate && plan?.kind !== 'age') return undefined
  return (row: MemorySelectionCandidate) => {
    if (row.role !== 'user') return undefined
    const text = row.excerpt.split('\nassistant: ')[0] ?? ''
    const ages = plan?.kind === 'age' ? plan.inspect(text) : undefined
    return ages?.left ? plan?.left : ages?.right ? plan?.right : nominate?.(text)
  }
}

function messageSource(row: MemorySelectionCandidate) {
  if (row.messageKey) return `message:${row.messageKey}`
  if (row.origin) return `origin:${JSON.stringify([row.origin.group, row.origin.position])}`
  return row.sourceIdentity ? `source:${row.sourceIdentity}` : `id:${row.id}`
}

/** Nominate unjudged originals only after the primary votes have settled.
 * @param order - Entire authorized ranking, including the unjudged tail.
 * @param end - Exclusive end of the first pass.
 * @param input - Goals, previously delivered sources and confirmed conditions.
 * @param ballots - Individual votes already settled for this request.
 * @param categories - Source-verified nominations independent of lexical ranking.
 * @param limit - Shared maximum for premise and category nominations.
 * @returns Distinct additional rows, never a decision to retain them.
 */
export function supplementaryBallots(order: readonly MemorySelectionCandidate[], end: number, input: MemorySelectionRequest,
  ballots: ReadonlyMap<string, { choice: string }>, categories: ReadonlySet<string>, limit: number) {
  const head = order.slice(0, end)
  const visible = [...input.earlier?.candidates ?? [], ...input.visibleContext ?? []]
  const seen = new Set([...head, ...visible].map(messageSource))
  const tail = order.slice(end).filter(row => row.revision && row.sourceIdentity && !seen.has(messageSource(row)))
  const extra = new Set<MemorySelectionCandidate>()
  const offer = (row: MemorySelectionCandidate) => {
    const key = messageSource(row)
    if (seen.has(key)) return
    seen.add(key)
    extra.add(row)
  }
  for (const [target, goal] of (input.earlier?.targets ?? input.targets ?? []).entries()) {
    const cue = premiseOf(goal.text, goal.purposes.includes('preference') || evidenceKind(goal.text) === 'preference')
    if (!cue) continue
    const covered = new Set(input.needs?.filter(item => item.target === target
      && (item.state === 'supported' || item.state === 'negative')).map(item => item.name))
    const plan = arithmeticPremises(goal.text)
    if (plan?.kind === 'age') {
      const given = plan.inspect(goal.text, true)
      if (given.left) covered.add(plan.left)
      if (given.right) covered.add(plan.right)
      if (covered.has('reported result')) continue
    }
    for (const row of [...visible, ...head.filter(item => ballots.get(item.id)?.choice === 'keep'), ...extra]) {
      const key = cue(row)
      if (key) covered.add(key)
    }
    for (const row of tail) {
      if (extra.size >= limit) return extra
      const key = cue(row)
      if (!key || covered.has(key) || seen.has(messageSource(row))) continue
      covered.add(key)
      offer(row)
    }
  }
  for (const row of tail) {
    if (extra.size >= limit) break
    if (categories.has(row.id)) offer(row)
  }
  return extra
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
  // Keep the first page and explicit links intact. An indirect input gets one turn, never an automatic vote.
  const nominate = premiseOf(query, evidenceKind(query) === 'preference')
  if (promoted.size < width && nominate) {
    const seen = new Set<string>()
    for (const [index, row] of rows.entries()) {
      if (promoted.size >= width) break
      const key = nominate(row)
      if (!key || seen.has(key)) continue
      seen.add(key)
      if (index >= width) promoted.add(row)
    }
  }
  const tail = rows.slice(width).filter(row => !promoted.has(row))
  return [...lead, ...promoted, ...orderScoringPool(tail, query, width)]
}

/** Keep 28 scheduled positions and prefer four distinct user messages within the same retrieval tier.
 * @param order - Existing judgement order, with category-only additions last.
 * @param primaryCount - Number of candidates that are not category-only additions.
 * @returns The full order and the end of its distinct-source reserve. Remaining excerpts stay unjudged.
 */
export function orderUserReserve(order: readonly MemorySelectionCandidate[], primaryCount: number) {
  if (order.length <= 28) return { scheduled: order, rankEnd: order.length }
  const head = order.slice(0, 28)
  const seen = new Set(head.map(messageSource))
  const reserve = new Set<MemorySelectionCandidate>()
  const tail = order.slice(28)
  for (const tier of [tail.slice(0, Math.max(0, primaryCount - 28)), tail.slice(Math.max(0, primaryCount - 28))]) {
    for (const userOnly of [true, false]) for (const row of tier) {
      if (reserve.size === 4) break
      if (userOnly && row.role !== 'user') continue
      const key = messageSource(row)
      if (seen.has(key)) continue
      seen.add(key)
      reserve.add(row)
    }
  }
  return { scheduled: [...head, ...reserve, ...tail.filter(row => !reserve.has(row))], rankEnd: head.length + reserve.size }
}

// Grammatical overlap cannot establish an event, a shared subject or an unresolved condition.
const framing = new Set(('a an and are as at be been but by can could did do does for from had has have he her here him his how '
  + 'if in into is it its just me my of on or our she should so that the their them there they this to was we were what when where '
  + 'which who whose will with would you your user assistant tool question answer date time current session').split(' '))

function anchorsOf(text: string): Set<string> {
  const body = text.replace(/^user: /u, '').split('\nassistant: ')[0] ?? ''
  return new Set([...topicTerms(body)].filter(term => !framing.has(term)))
}

// A named location or an explicit identifier needs no inferred neighbour unless a separate relation is present.
function selfContained(query: string, text: string): boolean {
  if (/\b(?:not|never|unless|except|instead|maybe|perhaps|if|before|after)\b|[?？]|没有|如果|除外/iu.test(text)) return false
  if (/\bwhere\b|哪[里家儿]|何处/iu.test(query) && /\b(?:at|in|from)\s+(?:the )?[A-Z][\p{L}\d-]+|在[^，。？]{2,20}[店馆场]/u.test(text)) return true
  return /\b(?:number|code|serial|identifier)\b|编号|序列号/iu.test(query)
    && /(?:\b(?:number|code|serial|identifier)\b|编号|序列号)\s*(?:is|was|:|是|为)?\s*#?[\p{L}-]*\d/iu.test(text)
}

/** Find the most specific user event and its adjoining user statements in the same verified segment.
 * @param rows - Current authorized evidence, not prior answers or unselected search results.
 * @param query - Factual request for a missing identity or location.
 * @returns Original row positions in conversation order; proximity alone never selects evidence.
 */
export function attributionContext(rows: readonly Pick<MemorySelectionCandidate, 'role' | 'excerpt' | 'origin'>[], query: string): number[] {
  if (!/\b(?:where|who|which|whose|what (?:place|location|person|name))\b|哪[里儿家个间座位]|谁|何处/iu.test(query)) return []
  const terms = [...anchorsOf(query)].filter(word => (word.length >= 4 || /^\d+$/u.test(word))
    && !/^(?:what|where|which|whose|when|that|this|from|have|with|were|does|about|some|there|your|they|their)$/u.test(word))
  const positions = new Map<string, Map<number, number>>()
  let best = 0
  let anchor: MemorySelectionCandidate['origin']
  for (const [i, row] of rows.entries()) {
    if (!row.origin || row.role !== 'user') continue
    const { group, position } = row.origin
    const segment = positions.get(group) ?? new Map<number, number>()
    positions.set(group, segment)
    const words = anchorsOf(row.excerpt)
    const score = terms.filter(term => words.has(term)).length
    if (!segment.has(position)) segment.set(position, i)
    if (score > best) {
      best = score
      anchor = row.origin
      segment.set(position, i)
    }
  }
  if (!anchor) return []
  const segment = positions.get(anchor.group)
  const at = anchor.position
  const center = rows[segment?.get(at) ?? -1]
  if (center && selfContained(query, center.excerpt)) return []
  const group = [segment?.get(at - 1) ?? segment?.get(at - 2), segment?.get(at), segment?.get(at + 1) ?? segment?.get(at + 2)]
    .filter((index): index is number => index !== undefined)
  return group.length > 1 ? group : []
}

type JointSource = Pick<MemorySelectionCandidate, 'excerpt' | 'origin' | 'pointRanks' | 'linked' | 'facets' | 'references' | 'role'> & { id?: string }

const generalCue = new RegExp(
  String.raw`^(?:many|much|time|times|ago|last|past|next|weeks?|months?|years?|days?|tips|advice|ideas?|good|great|think|looking|`
  + String.raw`about|some|more|tell|been|feeling|lately|making|make|question|answer|order|earliest|latest|`
  + String.raw`items?|two|three|four|five|six)$`, 'iu',
)
/** Pair an explicit update with a related record or an asserted duration with its adjacent event.
 * @param rows - Eligible user quotes with source positions and directory links when known.
 * @param query - The current goal, including its requested activity or object.
 * @returns Candidate pairs for separate individual and joint judgements, never a decision to keep them.
 */
export function contextPairs(rows: readonly JointSource[], query: string): [number, number][] {
  const pairs: [number, number][] = []
  const lead = personalLead(query, false)
  if (lead) {
    const changes = new Set(rows.flatMap((row, i) => row.role === 'user'
      && lead(row.excerpt.split('\nassistant: ')[0] ?? '')?.startsWith('replacement:') ? [i] : []))
    const ids = new Map(rows.flatMap((row, i) => row.id && row.role === 'user' ? [[row.id, i] as const] : []))
    const seen = new Set<string>()
    for (const [i, row] of rows.entries()) if (row.role === 'user') for (const ref of row.references ?? []) {
      const j = ids.get(ref.id)
      if (ref.kind !== 'update' || j === undefined || i === j || !(changes.has(i) || changes.has(j))) continue
      const key = `${Math.min(i, j)}:${Math.max(i, j)}`
      if (!seen.has(key)) pairs.push([i, j])
      seen.add(key)
    }
  }
  if (evidenceKind(query) !== 'duration') return pairs
  const topics = [...anchorsOf(query)].filter(term => term.length >= 3 && !generalCue.test(term))
  if (!topics.length) return pairs
  const events = new Map<string, number>()
  const durations: number[] = []
  for (const [i, row] of rows.entries()) {
    if (row.role !== 'user' || !row.origin) continue
    const text = row.excerpt.split('\nassistant: ')[0] ?? ''
    if (durationSpan(text)) durations.push(i)
    else {
      const words = anchorsOf(text)
      if (topics.some(term => words.has(term))) events.set(JSON.stringify([row.origin.group, row.origin.position]), i)
    }
  }
  for (const i of durations) {
    const row = rows[i]
    if (!row?.origin) continue
    const { group, position } = row.origin
    const j = events.get(JSON.stringify([group, position - 1])) ?? events.get(JSON.stringify([group, position - 2]))
    const anchor = j === undefined ? undefined : rows[j]
    if (!anchor || j === undefined) continue
    const shared = anchorsOf(anchor.excerpt)
    const detail = row.excerpt.split('\nassistant: ')[0] ?? ''
    if (/\b(?:it|that|this|we|our|with my)\b|这次|那次|我们|当时/iu.test(detail)
      && ([...anchorsOf(detail)].some(term => term.length >= 3 && !generalCue.test(term) && shared.has(term))
        || /^(?:it|that|this) (?:lasted|took)\b|^(?:这次|那次)/iu.test(detail))) pairs.push([j, i])
  }
  return pairs
}

const activity = new RegExp(
  String.raw`\b(?:attended|visited|participated|took|joined|tried|made|used|paid|spent|bought|received|got|acquired|`
  + String.raw`saw|went|came back from|returned from|learned|remember)\b|参加|去过|买了|收到`, 'iu',
)
const occurrence = /\b(?:today|yesterday|last|ago|this (?:week|month)|\w+day)\b|昨天|今天|上周|上个月/iu

// Use one representative per subject or thread, not a product of all matching records.
function contextualOffers(rows: readonly Pick<JointSource, 'role' | 'origin' | 'excerpt'>[], query: string,
  add: (indices: number[], priority: number) => void) {
  const kind = evidenceKind(query)
  const personal = kind === 'preference' || /\b(?:good idea|would you|should I)\b|适合我|我应该/iu.test(query)
  const attribution = /\b(?:whom|who|whose)\b|谁/iu.test(query)
    && /\b(?:gave|give|given|received|receive|sent|send|gifted|got|acquired)\b|送给|收到|给我/iu.test(query)
  const events = kind === 'time' || /\b(?:ago|earliest|latest|order|past|last)\b|先后|之前|过去/iu.test(query)
  if (!personal && !events && !attribution && kind !== 'spending') return
  const content = (text: string) => new Set(evidenceTerms(text).filter(word => !framing.has(word) && !generalCue.test(word)
    && (word.length >= 3 || /\p{Script=Han}/u.test(word)) && /\p{L}/u.test(word)))
  // Stem variants support matching a noun in the sources, but do not create extra query topics.
  const compounds = new Set([...topicTerms(query)].filter(word => word.includes('-')).flatMap(word => word.split('-'))
    .filter(word => word.length >= 3 && !generalCue.test(word) && !framing.has(word) && /\p{L}/u.test(word)))
  const goals = new Set([...topicTerms(query), ...compounds].filter(term => term.length >= 3 && !generalCue.test(term)
    && !framing.has(term) && !activity.test(term) && /\p{L}/u.test(term)).map(term => term.replace(/ies$/u, 'y').replace(/s$/u, '')))
  const domains = new Set(profileTopics(query))
  const subjects = new Map<string, number>()
  const recommendations = new Map<string, { ids: number[]; score: number }>()
  const offer = (a: number, b: number, score: number) => {
    const ids = [a, b].sort((x, y) => x - y)
    const key = ids.join(':')
    if ((recommendations.get(key)?.score ?? 0) < score) recommendations.set(key, { ids, score })
  }
  const segments = new Map<string, Map<string, number>>()
  const values = rows.map((row, i) => {
    if (row.role !== 'user') return undefined
    const words = content(row.excerpt)
    const matches = [...new Set([...words].map(term => term.replace(/ies$/u, 'y').replace(/s$/u, ''))
      .filter(word => goals.has(word)))]
    const related = domains.size > 0 && profileTopics(row.excerpt).some(key => domains.has(key))
    const money = /\p{Sc}\s*\d|\d\s*(?:dollars?|euros?|元)/iu.test(row.excerpt)
    const acted = activity.test(row.excerpt) || (kind === 'count' && matches.some(word => /ed$/u.test(word)))
    const timed = occurrence.test(row.excerpt)
    const dated = /\b(?:today|yesterday|this (?:week|month)|\d+ (?:days?|weeks?|months?) ago)\b|今天|昨天/iu.test(row.excerpt)
    const giver = attribution && /\b(?:got|received|acquired|sent|given)\b[^.!?\n]{0,85}\b(?:from|by)\b|送给我/iu.test(row.excerpt)
    return { i, row, words, matches, related, money, acted, timed, dated, giver }
  })
  for (const item of values) {
    if (!item) continue
    const { i, row, words, matches, related, money, acted, timed, dated, giver } = item
    const group = row.origin?.group
    if (group !== undefined) {
      const local = segments.get(group) ?? new Map<string, number>()
      segments.set(group, local)
      const counts = new Map<number, number>()
      for (const word of words) {
        const peer = local.get(word)
        if (peer !== undefined) counts.set(peer, (counts.get(peer) ?? 0) + 1)
        local.set(word, i)
      }
      for (const [j, common] of counts) {
        const peer = values[j]
        if (!peer || common < 2 || row.origin?.position === peer.row.origin?.position || row.excerpt === peer.row.excerpt) continue
        const sameTopic = related && peer.related || matches.some(word => peer.matches.includes(word))
        if (giver || peer.giver) offer(i, j, 10)
        else if (personal && sameTopic && (related || matches.length + peer.matches.length >= 3)) {
          const shared = matches.filter(word => peer.matches.includes(word)).length
          offer(i, j, (related ? 8 : 3) + Math.min(3, common) + shared * 2)
        } else if (events && (acted || peer.acted) && (timed || peer.timed) && (matches.length || peer.matches.length)) {
          offer(i, j, Math.min(4, common) + Number(acted && peer.acted) + Number(related && peer.related))
        }
      }
    }
    if (!acted && !timed && !money) continue
    for (const term of matches) {
      if (term.length < 3 || activity.test(term) || occurrence.test(term)) continue
      const previous = subjects.get(term)
      const peer = previous === undefined ? undefined : values[previous]
      if (peer && peer.row.excerpt !== row.excerpt && (!group || group !== peer.row.origin?.group
        || row.origin.position !== peer.row.origin.position)) {
        if (kind === 'spending' && money && peer.money && acted && peer.acted) offer(peer.i, i, 10)
        else if (events && (acted || peer.acted) && (timed || peer.timed || kind === 'time')) {
          const specific = compounds.has(term) && peer.acted && acted && timed && peer.timed
          offer(peer.i, i, specific ? 8 : 2 + Number(peer.acted && acted) + 2 * Number(dated) + 2 * Number(peer.dated))
        }
      }
      if (!peer || (kind === 'spending' && money && !peer.money) || (acted && (!peer.acted || (dated && !peer.dated)))) {
        subjects.set(term, i)
      }
    }
  }
  for (const { ids, score } of recommendations.values()) add(ids, score >= 7 ? 6 : score >= 5 ? 4 : 0)
}

/** Nominate bounded neighbourhoods and cross-topic joins; only a settled joint vote can select them.
 * @param rows - Eligible quotes in ballot order, with local origin and relationship hints.
 * @param query - The original goal, not a proposed answer.
 * @param limit - Maximum distinct combinations this ballot can afford.
 * @param limits - Host limits for a single proposal, applied before competition for a ballot.
 * @returns Sets of row positions, not selected memory IDs.
 */
export function jointCandidates(rows: readonly JointSource[],
  query: string, limit: number, limits?: { groupMembers?: number | undefined; groupBytes?: number | undefined }): number[][] {
  if (limit < 1 || rows.length < 2) return []
  const groups = new Map<string, { ids: number[]; priority: number; coverage: number; bytes: number }>()
  const topics = anchorsOf(query)
  const terms = rows.map(row => anchorsOf(row.excerpt))
  const sizes = rows.map(row => Buffer.byteLength(row.excerpt))
  const complete = rows.map(row => selfContained(query, row.excerpt.split('\nassistant: ')[0] ?? ''))
  const add = (indices: number[], priority = 0) => {
    const ids = [...new Set(indices)].sort((a, b) => a - b)
    if (ids.length < 2 || ids.length > (limits?.groupMembers ?? Infinity)) return
    if (priority <= 1 && ids.some(i => complete[i])) return
    const bytes = ids.reduce((n, i) => n + (sizes[i] ?? 0), 0)
    if (bytes > (limits?.groupBytes ?? Infinity)) return
    const key = ids.join(':')
    if ((groups.get(key)?.priority ?? -1) >= priority) return
    const coverage = new Set(ids.flatMap(i => [...terms[i] ?? []].filter(term => topics.has(term)))).size
    groups.set(key, { ids, priority, coverage, bytes })
  }
  // Reserve the strongest shared conversation before weaker cross-record hints exhaust the allowance.
  // Only the user side can anchor a location or identity; an assistant's reply may refer to another event.
  const speakerRows = rows.map((row): JointSource => ({
    ...row, role: row.role ?? (/^(?:assistant|tool):/u.test(row.excerpt) ? 'assistant' : 'user'),
    excerpt: row.excerpt.replace(/^user: /u, '').split('\nassistant: ')[0] ?? '' }))
  add(attributionContext(speakerRows, query), 5)
  for (const pair of contextPairs(speakerRows, query)) add(pair, 6)
  contextualOffers(speakerRows, query, add)
  const questions = new Map<string, number>()
  for (const [i, row] of rows.entries()) if (row.origin && row.role === 'user') {
    questions.set(JSON.stringify([row.origin.group, row.origin.position]), i)
  }
  for (const [i, row] of rows.entries()) if (row.origin && row.role === 'assistant') {
    const parent = questions.get(JSON.stringify([row.origin.group, row.origin.position - 1]))
    if (parent !== undefined && [...topics].some(word => terms[i]?.has(word) || terms[parent]?.has(word))) add([parent, i], 5)
  }
  const linked = new Map(rows.flatMap((row, i) => row.id ? [[row.id, i] as const] : []))
  for (const [i, row] of rows.entries()) for (const link of row.linked ?? []) {
    const j = linked.get(link.id)
    if (j !== undefined) add([i, j], 5)
  }
  const qualification = /\b(?:unless|if|only|instead|correction|tentative|actually|except|requires?)\b|[%％]|只有|除非|更正|改为/iu
  const bySegment = new Map<string, Map<number, number>>()
  const mentioned = new Map<string, number>()
  const overlaps = new Map<number, Set<number>>()
  const points = new Map<number, number>()
  const anchors = rows.map(({ origin, pointRanks }, i) => {
    if (origin) {
      const segment = bySegment.get(origin.group) ?? new Map<number, number>()
      if (!segment.has(origin.position)) segment.set(origin.position, i)
      bySegment.set(origin.group, segment)
    }
    for (const { point, rank } of pointRanks ?? []) if (point > 0 && (rank === 1 || !points.has(point))) points.set(point, i)
    return { i, score: [...terms[i] ?? []].filter(t => topics.has(t)).length }
  }).filter(a => a.score).sort((a, b) => b.score - a.score)
  const operands = arithmeticPremises(query)
  if (operands) {
    const facts = speakerRows.map(row => row.role === 'user' ? operands.inspect(row.excerpt) : undefined)
    if (operands.kind === 'age') {
      // A person's age and a residence duration need not share a single search term.
      const first = new Map<'left' | 'right', number>()
      for (const [i, fact] of facts.entries()) {
        if (!fact || fact.result || fact.left === fact.right) continue
        const role = fact.left ? 'left' : 'right'
        if (!first.has(role)) first.set(role, i)
      }
      for (const [i, fact] of facts.entries()) {
        if (!fact || fact.result || fact.left === fact.right) continue
        const peer = first.get(fact.left ? 'right' : 'left')
        if (peer !== undefined) add([i, peer], 6)
      }
    }
    if (operands.kind === 'proportional') {
      // A separate restriction can link the purchase topic to the program that sets the rate.
      const purchases = new Map<string, number>()
      const rates = new Map<string, number>()
      for (const { i } of anchors) {
        const fact = facts[i]
        if (!fact?.left || fact.result) continue
        for (const term of terms[i] ?? []) if (topics.has(term) && term.length >= 3 && !purchases.has(term)) purchases.set(term, i)
      }
      for (const [i, fact] of facts.entries()) {
        if (!fact?.right || fact.result) continue
        for (const term of terms[i] ?? []) if (term.length >= 3 && !rates.has(term)) rates.set(term, i)
      }
      for (const [i, row] of speakerRows.entries()) {
        if (!facts[i] || facts[i].result || !operands.scope.test(row.excerpt)) continue
        let amount: number | undefined
        let rate: number | undefined
        for (const term of terms[i] ?? []) {
          amount ??= purchases.get(term)
          rate ??= rates.get(term)
        }
        if (amount !== undefined && rate !== undefined && amount !== rate) add([amount, rate, i], 7)
      }
    }
    if (facts.some(fact => fact?.perUnit)) {
      // One linear pass per role. Do not enumerate every product of prices, counts and rates.
      const variants = new Map<string, { price?: number; count?: number; rates: number[] }>()
      for (const { i } of anchors) {
        const fact = facts[i]
        if (!fact || fact.result) continue
        for (const term of terms[i] ?? []) {
          if (!topics.has(term) || term.length < 3) continue
          const parts = variants.get(term) ?? { rates: [] as number[] }
          if (fact.perUnit) parts.price ??= i
          if (fact.quantity) parts.count ??= i
          if (fact.right && parts.rates.length < 2) parts.rates.push(i)
          variants.set(term, parts)
        }
      }
      for (const { price, count, rates } of variants.values()) {
        if (price === undefined || count === undefined || !rates.length) continue
        add([price, count, ...rates], 8)
        for (const rate of rates) add([price, count, rate], 7)
      }
    }
    // Pair distinct roles on the same topic; neither the cue nor the pairing authorizes delivery.
    for (const role of ['left', 'right'] as const) {
      const peers = new Map<string, number>()
      for (const [i, fact] of facts.entries()) {
        if (!fact?.[role] || fact.result) continue
        for (const term of terms[i] ?? []) if (term.length >= 3 && !peers.has(term)) peers.set(term, i)
      }
      for (const { i } of anchors) {
        const fact = facts[i]
        if (!fact || fact[role] || fact.result || !(fact.left || fact.right)) continue
        for (const term of terms[i] ?? []) {
          const peer = peers.get(term)
          if (peer !== undefined && peer !== i) add([i, peer], 6)
        }
      }
    }
  }
  // A hyphenated measure and its plural can denote the same unit on distinct objects, not the same event.
  if (/\b(?:both|two|combined|total|altogether|sum|difference|compare)\b|两个|合计|总共|相差/iu.test(query)) {
    const units = new Set([...topics].map(word => word.replace(/s$/u, '')))
    const measured = new Map<string, number>()
    for (const [i, row] of speakerRows.entries()) {
      if (row.role !== 'user') continue
      for (const match of row.excerpt.matchAll(/\b\d+(?:[.,]\d+)*[\s-]+([a-z]{3,})\b|\d+\s*([页件本张份辆个])/giu)) {
        const unit = (match[1] ?? match[2] ?? '').toLowerCase().replace(/s$/u, '')
        if (!units.has(unit) || /^(?:year|month|week|day|ago|and|the|for|with|from|more|out)$/u.test(unit)) continue
        const peer = measured.get(unit)
        if (peer === undefined) measured.set(unit, i)
        else if (peer !== i && speakerRows[peer]?.excerpt !== row.excerpt) add([peer, i], 6)
      }
    }
  }
  // Prioritize shared subject terms with a changed value or a qualifying condition, not identical wording alone.
  const modifiers = new Map<string, number>()
  for (const [i, row] of rows.entries()) {
    if (!row.facets?.some(span => span.labels.some(label => ['change', 'correction', 'rate', 'resource change',
      'condition', 'repeat mention', 'dated event', 'relative time'].includes(label)))) continue
    for (const term of terms[i] ?? []) if (term.length >= 3 && !modifiers.has(term)) modifiers.set(term, i)
  }
  for (const { i } of anchors) for (const term of terms[i] ?? []) {
    const j = modifiers.get(term)
    if (j !== undefined && j !== i) add([i, j], 2)
  }
  for (const { i } of anchors) for (const peer of rows[i]?.references ?? []) {
    const j = linked.get(peer.id)
    if (j !== undefined && peer.kind !== 'supplement') add([i, j], 4)
  }
  const asksIdentity = /\b(?:where|who|whose|which|what (?:place|location|person|name))\b|哪[里儿家个间座位]|谁|何处/iu.test(query)
  const alternatives: number[][] = []
  const neighbourhoods: number[][] = []
  for (const { i } of anchors) {
    const origin = rows[i]?.origin
    const specific = rows[i]?.pointRanks?.some(route => route.point > 0)
    if (!origin || (!asksIdentity && !specific) || complete[i]) continue
    const at = origin.position
    const segment = bySegment.get(origin.group)
    const before = segment?.get(at - 1) ?? segment?.get(at - 2)
    const after = segment?.get(at + 1) ?? segment?.get(at + 2)
    if (segment && before !== undefined && after !== undefined) {
      add([before, i, after], 1)
      const extra = segment.get(at + 2 * (after === segment.get(at + 1) ? 1 : 2))
        ?? segment.get(at - 2 * (before === segment.get(at - 1) ? 1 : 2))
      if (extra !== undefined) neighbourhoods.push([before, i, after, extra])
    }
    for (const peer of [before, after]) if (peer !== undefined) alternatives.push([i, peer])
  }
  add([...points.values()], 4)
  for (const window of neighbourhoods) add(window, 1)
  for (const pair of alternatives) add(pair)
  const relevant = new Set(anchors.map(a => a.i))
  for (const [i, words] of terms.entries()) for (const word of words) {
    if (word.length < 3 || /^\d+$/u.test(word)) continue
    if (/^(?:bought|purchased|paid|visited|went|made|received|using|used|recently|yesterday|today|really|noticed|got)$/iu
      .test(word)) continue
    const other = mentioned.get(word)
    if (other !== undefined) {
      const prior = overlaps.get(i) ?? new Set<number>()
      const qualified = prior.has(other) && (qualification.test(rows[i]?.excerpt ?? '') || qualification.test(rows[other]?.excerpt ?? ''))
      // Two shared anchors plus a qualification can resolve a paraphrased question with no lexical query hit.
      if ((relevant.has(i) && relevant.has(other)) || qualified) add([other, i])
      prior.add(other)
      overlaps.set(i, prior)
    }
    if (other === undefined || relevant.has(i)) mentioned.set(word, i)
  }
  return [...groups.values()].sort((a, b) => b.priority - a.priority || b.coverage - a.coverage || a.bytes - b.bytes)
    .slice(0, limit).map(group => group.ids)
}

/** A joint vote requires an additional contribution from each member, not mere proximity. */
export const jointRule = 'The listed sources together help resolve the request and each adds needed evidence, such as a referent, '
  + 'time, resource, condition, correction or counterexample. Related context can help without stating the answer. '
  + 'Reject accidental proximity, different events, incompatible subjects, redundant members and uncertain links.'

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
