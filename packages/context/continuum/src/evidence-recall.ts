/** Rank already-authorized source records without rewriting the text sent to the selector. */
import { indexedBody, memorySearchTerms } from './memory-index.ts'
import type { MemoryRecord } from './records.ts'
import { memoryDomain } from './sharing.ts'
import { knownThrough, verifiedStatementDate } from './conflict-cutoff.ts'

const functionWords = new Set(`about after am an and are as at be been before by can did do does for from had has have how
  in is it me my of on or please should that the this to was were what when where which who why with would you your`.split(/\s+/u))

/** A timestamp in a heading supplies context, not subject matter. Dates inside the question remain searchable.
 * @param query - Original question, including any current-time heading.
 * @returns Text used only for search; the model still receives the original question.
 */
export function searchSubject(query: string): string {
  const body = query
    .replace(/^\s*(?:(?:current|session|local)\s+)?(?:date|time|timestamp|当前时间|当前日期)\s*[:：]\s*\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ \t]+\(\p{L}+\))?(?:[ T]\d{1,2}:\d{2}(?::\d{2})?Z?)?[ \t]*\r?\n/iu, '')
    .replace(/^[ \t]*(?:question|answer|问题|回答|答案)[ \t]*[:：][ \t]*/gimu, '').trim()
  return body || query
}

/** Exact and constituent terms used for both the postings lookup and the source check.
 * @param query - Unmodified search query.
 * @returns Deduplicated terms, preserving the original token before its components.
 */
export function evidenceTerms(query: string): readonly string[] {
  const body = searchSubject(query)
  const terms = memorySearchTerms(body)
  const verbs = new Set([...body.toLowerCase().matchAll(/\b(?:i|we|you|they|he|she|did|will|to|can|or|and)\s+(?=([a-z]+)\b)/gu)]
    .map(match => match[1]))
  const subjects = terms.filter(term => !functionWords.has(term))
  const variants = new Set<string>()
  for (const term of subjects.length ? subjects : terms) {
    variants.add(term)
    for (const word of term.split('-')) {
      if (word.length <= 1 || functionWords.has(word)) continue
      variants.add(word)
      if (/^[a-z]{3,}ies$/u.test(word)) variants.add(`${word.slice(0, -3)}y`)
      else if (/^[a-z]{3,}[^s]s$/u.test(word)) variants.add(word.slice(0, -1))
      if (verbs.has(word) && /^[a-z]{4,}$/u.test(word) && !/(?:ed|ing|s)$/u.test(word)) {
        variants.add(word.endsWith('e') ? `${word}d` : `${word}ed`)
        variants.add(`${word.replace(/e$/u, '')}ing`)
      }
      if (/^[a-z]{3,}(?:ed|ing)$/u.test(word)) {
        const root = word.replace(/(?:ed|ing)$/u, '')
        variants.add(root)
        variants.add(`${root}e`)
        if (/(.)\1$/u.test(root)) variants.add(root.slice(0, -1))
      }
    }
  }
  for (const phrase of body.match(/[A-Z][a-z]+(?:[ \t]+[A-Z][a-z]+)+/gu) ?? []) {
    const initials = phrase.split(/\s+/u).filter(word => !functionWords.has(word.toLowerCase()))
      .map(word => word.charAt(0)).join('').toLowerCase()
    if (initials.length > 1) variants.add(initials)
  }
  return [...variants]
}

/** Match whole Latin words and hyphen components; retain unsegmented substring search for non-Latin text.
 * @param record - Authorized active source record.
 * @param terms - Search subject and its lexical variants.
 * @returns Exact words eligible to anchor a source excerpt.
 */
export function evidenceMatches(record: MemoryRecord, terms: readonly string[]): readonly string[] {
  return matchesText(indexedBody(record).toLowerCase(), terms)
}

function matchesText(haystack: string, terms: readonly string[]): readonly string[] {
  const tokens = new Set(memorySearchTerms(haystack).flatMap(token => [token, ...token.split('-')]))
  const direct = new Set(terms.filter(term => tokens.has(term) || (/[^\p{Script=Latin}\d_-]/u.test(term) && haystack.includes(term))))
  return terms.filter(term => direct.has(term) || (/^[a-z]{3,}[a-rt-z]$/u.test(term)
    && tokens.has(`${term}s`) && !direct.has(`${term}s`)))
}

/** A direct term match or a same-segment candidate with an independent source cue. */
export interface EvidenceHit {
  readonly record: MemoryRecord
  readonly matchedTerms: readonly string[]
  readonly score: number
  readonly anchor?: string
}

/** Find a literal token in the source, preserving original UTF-16 offsets for both retrieval modes.
 * @param hit - Query terms or the independent source cue for this record.
 * @returns The first hit in the sentence matching the most distinct terms, or no span for metadata alone.
 */
export function evidenceSpan(hit: EvidenceHit): { start: number; end: number } | undefined {
  const terms = hit.anchor ? [hit.anchor] : hit.matchedTerms
  if (!terms.length) return undefined
  const found = new Set<string>()
  let best: { start: number; end: number } | undefined
  let first: typeof best
  let score = 0
  for (const token of indexedBody(hit.record).matchAll(/[\p{L}\p{N}_-]+|[.!?。！？\r\n]/gu)) {
    if (/^[.!?。！？\r\n]$/u.test(token[0])) {
      found.clear()
      first = undefined
      continue
    }
    const value = token[0].toLowerCase()
    const parts = value.split('-')
    for (const term of terms) {
      if (found.has(term)) continue
      if (value === term || parts.includes(term) || (/^[a-z]{3,}[a-rt-z]$/u.test(term) && parts.includes(`${term}s`))) {
        first ??= { start: token.index, end: token.index + token[0].length }
      } else if (/[^\p{Script=Latin}\d_-]/u.test(term) && value.includes(term)) {
        const offset = value.length === token[0].length ? value.indexOf(term) : 0
        first ??= { start: token.index + offset, end: token.index + offset + term.length }
      } else continue
      found.add(term)
      if (found.size > score) {
        best = first
        score = found.size
        if (score === terms.length) return best
      }
    }
  }
  return best
}

/** Bind a quote to one verified conversation segment, not a relevance judgement.
 * @param record - Authorized original with a single matching time reference.
 * @param role - Required original speaker.
 * @returns Local grouping key, or undefined for an unbound source.
 */
export function sourceGroup(record: MemoryRecord, role: 'user' | 'assistant' = 'user'): string | undefined {
  const ref = record.sourceRefs[0]
  const [entry] = record.sourceTimes ?? []
  if (record.kind !== 'fact' || record.sourceRefs.length !== 1 || record.sourceTimes?.length !== 1
    || entry?.role !== role || entry.source.sessionId !== ref.sessionId || entry.source.eventSeq !== ref.eventSeq) return undefined
  return JSON.stringify([memoryDomain(record), ref.sessionId, entry.sourceSessionIndex])
}

/** Nominate adjacent parts of a matched exchange, never infer endorsement or lexical relevance.
 * @param hits - Direct matches from the authorized snapshot, before expanding neighbours.
 * @param records - Independently readable records in the same session.
 * @returns Additional candidates only; all must still resolve against the live index and pass selection.
 */
export function exchangePeers(hits: readonly EvidenceHit[], records: readonly MemoryRecord[]): EvidenceHit[] {
  const adjacent = new Set<string>()
  const direct = new Set(hits.map(hit => hit.record.id))
  const position = (record: MemoryRecord, offset: number, role: 'user' | 'assistant') => {
    const time = record.sourceTimes?.[0]
    if (!time?.role) return undefined
    const group = sourceGroup(record, time.role)
    if (!group) return undefined
    return JSON.stringify([group, time.messageIndex + offset, time.rawMessageIndex + offset, role])
  }
  for (const { record, matchedTerms } of hits) {
    const role = record.sourceTimes?.[0]?.role
    if (!role || !matchedTerms.some(word => !generic.test(word) && !countContext.test(word))) continue
    const paired = role === 'user' ? position(record, 1, 'assistant') : position(record, -1, 'user')
    if (paired) adjacent.add(paired)
  }
  const peers: EvidenceHit[] = []
  for (const record of records) {
    const role = record.sourceTimes?.[0]?.role
    if (!role || record.status !== 'active' || direct.has(record.id)) continue
    const key = position(record, 0, role)
    if (!key) continue
    if (!adjacent.has(key)) {
      // A correction or anaphoric follow-up can omit every noun from the preceding turn.
      if (role !== 'user' || !adjacent.has(position(record, -1, 'assistant') ?? '')
        || !/\b(?:it|that|those|these|instead|actually|correction)\b|(?:那个|这个|它|改为|更正)/iu.test(indexedBody(record))) continue
    }
    peers.push({ record, matchedTerms: [], score: 0 })
  }
  return peers
}

/** Offer a related user statement only when source metadata and a separate textual cue link it to a hit.
 * @param ranked - Ordered direct subject matches.
 * @param records - Active sources already authorized and indexed for this query.
 * @param terms - Query terms, excluded from the independent cue check.
 * @param limit - Existing candidate capacity.
 * @param query - Original query, to distinguish a count from an individual lookup.
 * @returns Same-segment evidence for the selector. No query-term hits are invented.
 */
export function withSourcePeers(
  ranked: readonly EvidenceHit[], records: readonly MemoryRecord[], terms: readonly string[], limit: number, query?: string,
): EvidenceHit[] {
  const groups = new Map<string, { rank: number; words: Set<string>; position: number }>()
  const excludedWords = new Set([...functionWords, ...terms])
  const cues = (record: MemoryRecord) => memorySearchTerms(searchSubject(record.content))
    .filter(word => word.length > 2 && !excludedWords.has(word) && /\p{L}/u.test(word))
  for (const [rank, hit] of ranked.slice(0, limit).entries()) {
    const group = sourceGroup(hit.record)
    if (group === undefined || groups.has(group)) continue
    const position = hit.record.sourceTimes?.[0]?.messageIndex
    if (position !== undefined) groups.set(group, { rank, words: new Set(cues(hit.record)), position })
  }
  if (groups.size === 0 || limit === 1) return [...ranked]
  const direct = new Set(ranked.map(row => row.record.id))
  const peers = records.flatMap((record) => {
    if (direct.has(record.id) || record.status !== 'active') return []
    const group = sourceGroup(record)
    const seed = group === undefined ? undefined : groups.get(group)
    const position = record.sourceTimes?.[0]?.messageIndex
    if (!seed || position === undefined || position === seed.position) return []
    const common = cues(record).filter(word => seed.words.has(word))
    if (!common.length) return []
    return [{ seed, distance: Math.abs(position - seed.position), common, record }]
  }).sort((a, b) => a.seed.rank - b.seed.rank || b.common.length - a.common.length || a.distance - b.distance)
  const selected = new Map<number, EvidenceHit>()
  for (const peer of peers) {
    const anchor = peer.common[0]
    if (anchor && !selected.has(peer.seed.rank)) selected.set(peer.seed.rank, {
      record: peer.record, matchedTerms: [], score: 0, anchor,
    })
  }
  // When several direct records may contribute to a total, do not spend alternating
  // positions on indirect context. Keep the latter available for the remaining slots.
  if (query && countQuestion.test(searchSubject(query))) {
    return [...ranked, ...selected.values()]
  }
  return ranked.flatMap((hit, i) => {
    const peer = selected.get(i)
    return peer ? [hit, peer] : [hit]
  })
}

const moneyQuestion = /\b(?:expenses?|spent|spend|paid|price|costs?|money|budget|purchase amount)\b|费用|支出|金额|花了多少钱|花费/iu
const moneyValue = /(?:[$€£¥￥]\s*\d|\d[\d.,]*\s*(?:dollars?|yuan|euros?|pounds?|[美欧日]?元|块钱))/iu
const realized = /\b(?:spent|paid|bought|purchased|ordered|cost(?:s)?|charged|received|was|were|total(?:ed)?)\b|买了|实付|支付|花了|付款|消费/iu
const proposed = new RegExp(
  String.raw`\b(?:considering|planning|plans? to|would|may buy|might|thinking of|next (?:week|month|year)|` +
  String.raw`estimate)\b|打算|计划|拟购买|预计|考虑购买`,
  'iu',
)
const topicReference = new RegExp(
  String.raw`\b(?:i|we)\s+(?:recently |also |just )?(?:went to|used|bought|attended|tried|visited)\s+(?:one|it|` +
  String.raw`them)\b|我(?:也|刚刚)?(?:去过|参加过|使用过)其中`,
  'iu',
)
const quantityStatement = new RegExp(
  String.raw`\b(?:i|we)\s+(?:already\s+)?(?:have|own|found|got|keep|have got)\b[^.!?]{0,48}\b\d+\b|我(?:有|买了|` +
  String.raw`找到)[一二三四五六七八九十\d]+`,
  'iu',
)
const elapsedQuestion = new RegExp(
  String.raw`\b(?:how long|how many (?:hours?|minutes?|days?|weeks?)|duration|time (?:spent|did))\b|多久|` +
  String.raw`多少(?:个)?(?:小时|分钟|天|周)|多长时间`,
  'iu',
)

const durationValue = new RegExp(
  String.raw`(?:\b(?:\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|half|several)[\s-]*(?:minutes?|` +
  String.raw`hours?|weeks?|months?|days?|years?)\b(?!\s+(?:ago|before|earlier)\b)|[一二三四五六七八九十\d]+个?(?:小时|分钟|星期|月|周|` +
  String.raw`天))`,
  'iu',
)
const unsupported = /\b(?:not|never|didn['’]t|wasn['’]t|haven['’]t)\b|[?？]|并未|没(?:有)?(?:买|付|花)/iu
const generic = new RegExp(
  String.raw`^(?:much|many|total|last|past|this|since|year|month|week|day|start|related|spend|spent|paid|bought|` +
  String.raw`costs?|money|expenses?|budget|price|hours?|minutes?|days?|weeks?|months?|years?|long|time)$`,
  'u',
)

/** Locate an asserted duration without letting a later question cancel the statement.
 * @param text - A single authorized original or excerpt.
 * @returns The duration's exact range, or undefined for plans, questions and negation.
 */
export function durationSpan(text: string) {
  for (const clause of text.matchAll(/[^.!?。！？\n]+[.!?。！？]?/gu)) {
    const span = durationValue.exec(clause[0])
    if (!span || proposed.test(clause[0]) || unsupported.test(clause[0])) continue
    const start = clause.index + span.index
    return { start, end: start + span[0].length }
  }
  return undefined
}

/** Find an explicit duration in the next human statement from the same verified conversation.
 * @param query - User's duration question, without inferred subjects.
 * @param seeds - Current authorized direct matches.
 * @param record - Authorized indexed alternative; never used to manufacture a lexical score.
 * @returns A linked excerpt position for reranking, not a claim that the duration belongs to a specific subject.
 */
export function durationPeer(query: string, seeds: readonly MemoryRecord[], record: MemoryRecord) {
  const group = sourceGroup(record)
  const position = record.sourceTimes?.[0]?.messageIndex
  if (!group || position === undefined || !elapsedQuestion.test(searchSubject(query))) return undefined
  const span = durationSpan(record.content)
  if (!span) return undefined
  const terms = evidenceTerms(query).filter(term => !generic.test(term))
  if (!terms.length) return undefined
  const related = seeds.some((seed) => {
    const earlier = seed.sourceTimes?.[0]?.messageIndex
    return earlier !== undefined && earlier < position && position - earlier <= 2 && sourceGroup(seed) === group
      && evidenceMatches(seed, terms).length > 0 && !durationValue.test(seed.content)
  })
  return related ? span : undefined
}

function durationEvidence(hit: EvidenceHit): number {
  const subjects = hit.matchedTerms.filter(word => !generic.test(word))
  if (!subjects.length) return 0
  let previousSubject = false
  for (const sentence of searchSubject(hit.record.content).split(/(?:[.!?]\s+|[。！？\n])/u)) {
    const direct = matchesText(sentence.toLowerCase(), subjects).length > 0
    const continuation = previousSubject && /^(?:it|that|this|i spent|i stayed|we spent|we stayed)\b|^(?:这次|期间|一共)/iu.test(sentence.trim())
    const factual = !proposed.test(sentence) && !unsupported.test(sentence)
    if (factual && (direct || continuation) && durationValue.test(sentence)) return 1
    previousSubject = direct
  }
  return 0
}

// A price alone does not establish a purchase. Use amounts only to prioritize evidence for the selector.
function amountEvidence(hit: EvidenceHit, financial: boolean, merchantQuery: boolean): number {
  if (!financial) return 0
  const body = searchSubject(hit.record.content)
  if (!moneyValue.test(body)) return 0
  const subjects = hit.matchedTerms.filter(word => !generic.test(word))
  if (!subjects.length) return 0
  let weight = 0
  let previousSubject = false
  for (const sentence of body.split(/(?:[.!?]\s+|[。！？\n])/u)) {
    const direct = matchesText(sentence.toLowerCase(), subjects).length > 0
    const refersBack = previousSubject && /^(?:it|they|that|these|those|this)\b|^(?:它|这笔|这些)/iu.test(sentence.trim())
    const tentative = proposed.test(sentence) || unsupported.test(sentence)
    previousSubject = direct && !tentative
    const merchant = merchantQuery
      && /\b(?:ordered from|shopped at|bought from|purchased from|paid at|spent .+ at)\b|下单于|购自|购买于/iu.test(sentence)
    if ((!direct && !refersBack && !merchant) || tentative || !moneyValue.test(sentence)) continue
    weight = Math.max(weight, realized.test(sentence) ? 2 : 1)
  }
  return weight
}

const countQuestion = /\b(?:how many|number of|total|average|combined|altogether)\b|多少|几次|合计|总共|平均/iu
const countContext = new RegExp(
  String.raw`^(?:many|total|different|type|types|number|something|anything|few|recently|recent|currently|ago|this|` +
  String.raw`that|week|month|year|last|past|today|yesterday|times?|how|average|combined|altogether)$`,
  'u',
)
const pastAction = new RegExp(
  String.raw`\b(?:[a-z]{3,}ed|went|bought|made|took|had|got|seen|saw|did|spent|paid|was|were|won|gave|began|built|` +
  String.raw`read|ran|sent|flew|drove|ate|born)\b|已经|了|曾经|过|收到|参加|完成`,
  'iu',
)

/** Prefer reported events and distinct conversations among independently verified category matches.
 * @param records - Eligible originals not already offered by another route.
 * @param represented - Conversation identifiers already in the primary pool.
 * @returns Nomination order only. A classification never supplies a relevance vote.
 */
export function categoryLeads(records: readonly MemoryRecord[], represented: ReadonlySet<string>): MemoryRecord[] {
  const seen = new Set(represented)
  const distinct: MemoryRecord[] = []
  const repeated: MemoryRecord[] = []
  const events: MemoryRecord[] = []
  const others: MemoryRecord[] = []
  for (const record of records) {
    const reported = searchSubject(record.content).split(/(?<=[.!?。！？])\s*|\n/u)
      .some(part => pastAction.test(part) && !unsupported.test(part) && !proposed.test(part) && /\b(?:I|we|my|our)\b|我/u.test(part))
    if (reported) events.push(record)
    else others.push(record)
  }
  for (const record of [...events, ...others]) {
    const group = sourceGroup(record, record.sourceTimes?.[0]?.role)
    if (group && seen.has(group)) repeated.push(record)
    else distinct.push(record)
    if (group) seen.add(group)
  }
  return [...distinct, ...repeated]
}

/** Supplement a time-bounded collection with first-hand reports tied to their own day.
 * @param query - Original question, including its calendar header.
 * @returns A clause locator for new nominations only. Never filter a normal hit by its statement date.
 */
export function datedEventCue(query: string) {
  const day = /^(?:current (?:date|time)|当前日期|当前时间)\s*[:：]\s*(\d{4}[-/]\d{2}[-/]\d{2})/iu.exec(query)?.[1]
  const anchor = day && knownThrough(`as of ${day}`)
  const period = /\b(past|last|previous) (week|month|year)\b|过去一([周月年])|上(周|个月|月)/iu.exec(searchSubject(query))
  if (!anchor || !period) return undefined
  const rolling = period[1]?.toLowerCase() === 'past' || !!period[3]
  const unit = period[2]?.toLowerCase() ?? period[3] ?? period[4]
  const end = new Date(`${anchor}T00:00:00Z`)
  const week = unit === 'week' || unit === '周'
  const year = unit === 'year' || unit === '年'
  if (!rolling) {
    if (week) end.setUTCDate(end.getUTCDate() - (end.getUTCDay() + 6) % 7)
    else end.setUTCMonth(year ? 0 : end.getUTCMonth(), 1)
  }
  const start = new Date(end)
  if (week) start.setUTCDate(start.getUTCDate() - 7)
  else {
    const month = start.getUTCMonth() - (year ? 12 : 1)
    start.setUTCMonth(month + 1, 0)
    start.setUTCDate(Math.min(end.getUTCDate(), start.getUTCDate()))
  }
  const from = start.toISOString().slice(0, 10)
  const until = end.toISOString().slice(0, 10)
  return (record: MemoryRecord) => {
    if (!sourceGroup(record)) return undefined
    const date = verifiedStatementDate(record, record.sourceRefs[0])?.slice(0, 10)
    if (!date || date < from || date > until || (!rolling && date === until)) return undefined
    for (const part of record.content.matchAll(/[^.!?。！？\n]+[.!?。！？]?/gu)) {
      if (proposed.test(part[0]) || unsupported.test(part[0]) || !pastAction.test(part[0])) continue
      const cue = /\b(?:today|just)\b|今天|刚刚/iu.exec(part[0])
      if (cue && /\b(?:I|we)\b|我/iu.test(part[0])) return { start: part.index, end: part.index + part[0].length }
    }
    return undefined
  }
}

// Reward a stated event in its own clause. A question or a plan may still provide context,
// but must not occupy every slot before evidence from another conversation can be read.
function eventEvidence(hit: EvidenceHit): number {
  const subjects = hit.matchedTerms.filter(word => !countContext.test(word) && !generic.test(word))
  if (!subjects.length) return 0
  let quality = 0
  let followsTopic = false
  for (const sentence of searchSubject(hit.record.content).split(/(?<=[.!?。！？])\s*|\n/u)) {
    const direct = matchesText(sentence.toLowerCase(), subjects).length > 0
    const attached = followsTopic && topicReference.test(sentence)
    followsTopic = direct
    if (unsupported.test(sentence) || (!direct && !attached)) continue
    const past = pastAction.test(sentence.replace(/\b(?:interested|excited|supposed|related|recommended)\b/giu, ''))
    if (!past && proposed.test(sentence)) continue
    const personal = /\b(?:i|we|my|our|me|us)\b|我|本人/iu.test(sentence)
    const quantity = quantityStatement.test(sentence)
    quality = Math.max(quality, quantity ? 4 : past && personal ? 3 : past ? 2 : personal ? 1 : 0)
  }
  return quality
}

/** Rank distinctive subject terms first. A second mention never displaces a distinct observation of the same strength.
 * @param hits - Authorized active records and their actual term matches.
 * @param query - Original query; literal subject matches precede weaker variants in a tie.
 * @returns The same hits, with duplicates deferred rather than deleted.
 */
export function rankEvidence<T extends EvidenceHit>(hits: readonly T[], query: string): T[] {
  const exact = new Set(memorySearchTerms(searchSubject(query)))
  const frequency = new Map<string, number>()
  for (const hit of hits) {
    for (const term of hit.matchedTerms) frequency.set(term, (frequency.get(term) ?? 0) + 1)
  }
  const body = searchSubject(query)
  const financial = moneyQuestion.test(body)
  const elapsed = elapsedQuestion.test(body)
  const merchantQuery = /\b(?:store|shop|merchant|retailer|vendor|supplier)\b|店铺|商户|商家|商店|供应商/iu.test(searchSubject(query))
  const counting = countQuestion.test(body) && !financial && !elapsed
    && !/\b(?:need to|still need|should|do i have to|plan to|want to)\b|待办|还要|还需|计划/iu.test(body)
  const ranked = hits.map(hit => ({
    event: counting ? eventEvidence(hit) : 0,
    hit,
    amount: amountEvidence(hit, financial && !elapsed, merchantQuery),
    duration: elapsed ? durationEvidence(hit) : 0,
    weight: hit.matchedTerms.reduce((sum, term) => sum + Math.log1p(hits.length / (frequency.get(term) ?? 1)), 0),
    direct: hit.matchedTerms.filter(term => exact.has(term)).length,
    firsthand: Number(sourceGroup(hit.record) !== undefined),
  })).sort((a, b) => b.amount - a.amount || b.duration - a.duration || b.event - a.event
    || b.weight - a.weight || b.direct - a.direct || b.hit.score - a.hit.score || b.firsthand - a.firsthand
    || Number(a.hit.record.id > b.hit.record.id) - Number(a.hit.record.id < b.hit.record.id))
  const groups = new Set<string>()
  const sameGroup: T[] = []
  let level = -1
  const seen = new Set<string>()
  const distinct: T[] = []
  const repeated: T[] = []
  for (const { hit, event } of ranked) {
    const { scope, kind, content, sourceTimes } = hit.record
    const signature = JSON.stringify([scope, kind, content, sourceTimes?.map(source => [source.role, source.statementTime])])
    if (event !== level) {
      // Diversify evidence of equal quality, not at the cost of a stronger fact.
      distinct.push(...sameGroup)
      sameGroup.length = 0
      groups.clear()
      level = event
    }
    const group = event > 0 ? sourceGroup(hit.record) : undefined
    if (seen.has(signature)) repeated.push(hit)
    else if (group !== undefined && groups.has(group)) sameGroup.push(hit)
    else distinct.push(hit)
    if (group !== undefined) groups.add(group)
    seen.add(signature)
  }
  return [...distinct, ...sameGroup, ...repeated]
}
