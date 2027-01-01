/** Disposable postings for literal source ranges. Links propose questions, never establish facts or grants. */
import { verifiedStatementDate, knownThrough } from './conflict-cutoff.ts'
import { evidenceTerms, searchSubject, sourceGroup } from './evidence-recall.ts'
import { attribute, profileTopics, userIntervals, type OriginalInterval } from './personal-context.ts'
import type { MemoryFacet } from './persistence.ts'
import type { MemoryCandidate } from './retrieval.ts'
import type { MemoryRecord } from './records.ts'

export type ReferenceKind = 'update' | 'supplement' | 'conflict' | 'repeat' | 'condition' | 'outcome'
  | 'subject' | 'attribute' | 'sequence' | 'inference' | 'response' | 'component'
export interface ReferenceHint {
  readonly id: string
  readonly kind: ReferenceKind
}
interface Entry {
  record: MemoryRecord
  span: OriginalInterval
  subject: string
  words: string[]
  objects: Set<string>
  attributes: Set<string>
  dates: string[]
  profile?: 'stable' | 'dynamic'
  statement?: string | undefined
  effective?: string | undefined
  through?: string | undefined
  quantity?: string | undefined
}

const counts: Readonly<Record<string, number>> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12,
}
const relative = new RegExp(
  String.raw`\b(?:yesterday|today|tomorrow|last (?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:last|this) (?:week|`
  + String.raw`month))\b|(?<![\d.,-])(?<!\b(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\s+(?:and\s+)?)`
  + String.raw`\b(\d{1,5}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve) `
  + String.raw`(?:days?|weeks?|months?) ago\b|昨天|今天|明天|上个?月|本月|上周|本周|`
  + String.raw`(?<![\d.,一二两三四五六七八九十百千-])(\d{1,5}|十一|十二|[一二两三四五六七八九十])(?:天|周|星期|个月)前`,
  'giu',
)
const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']

/** Resolve only the literal date phrases in one statement, relative to its own verified clock.
 * @param text - Quoted text, not the retrieval question unless calculating question hints.
 * @param base - UTC midnight representing the source's local calendar day, not the import time.
 * @returns Literal phrases and their dates or explicitly qualified calendar ranges.
 */
export function relativeCalendar(text: string, base: number) {
  const hints: { token: string; value: string; kind: string }[] = []
  const date = (days: number) => new Date(base + days * 86_400_000).toISOString().slice(0, 10)
  for (const [token, english, chinese] of text.matchAll(relative)) {
    const amount = (english ?? chinese)?.toLowerCase()
    const n = amount ? counts[amount] ?? Number(amount) : Number(/^(?:last|上)/iu.test(token))
    if (/month|月/iu.test(token)) {
      const at = new Date(base)
      at.setUTCMonth(at.getUTCMonth() - n, 1)
      const start = at.toISOString().slice(0, 10)
      at.setUTCMonth(at.getUTCMonth() + 1, 0)
      hints.push({ token, value: `${start}..${at.toISOString().slice(0, 10)}`, kind: 'calendar month' })
    } else if (/^(?:last week|this week|上周|本周)$/iu.test(token)) {
      const offset = -((new Date(base).getUTCDay() + 6) % 7) - n * 7
      hints.push({ token, value: `${date(offset)}..${date(offset + 6)}`, kind: 'calendar week (Mon–Sun)' })
    } else if (/^last /iu.test(token)) {
      const weekday = weekdays.indexOf(token.slice(5).toLowerCase())
      const days = (new Date(base).getUTCDay() + 7 - weekday) % 7 || 7
      hints.push({ token, value: date(-days), kind: 'previous weekday' })
    } else {
      const delta = /yesterday|昨天/iu.test(token) ? -1 : /tomorrow|明天/iu.test(token) ? 1 : -n * (/week|周|星期/iu.test(token) ? 7 : 1)
      hints.push({ token, value: date(delta), kind: 'day' })
    }
  }
  return hints
}
const calendar = /\b\d{4}[-/]\d{2}[-/]\d{2}\b/gu
const background = new Set(('my our has had was have his her the this their now just yesterday today tomorrow '
  + 'really usually also that which for')
  .split(' '))
const attributes = new RegExp(attribute.source, 'giu')
const descriptors = new RegExp(
  String.raw`^(?:red|blue|black|white|green|old|new|own|use|used|have|carry|bought|sold|lost|returned|replaced|gave|`
  + String.raw`away|now|also|again|another|same|went|mentioned|really|instead|changed|updated|actually|previously|`
  + String.raw`longer|since|last|week|month|year|days?|hours?|minutes?)$`,
  'iu',
)
const disposal = /\b(?:sold|lost|returned|replaced|gave away|no longer)\b|卖掉|丢失|退掉|换掉|不再/iu
const units: Record<string, [string, number]> = {
  km: ['m', 1000], cm: ['m', 0.01], m: ['m', 1], kg: ['g', 1000], g: ['g', 1],
  hours: ['min', 60], hour: ['min', 60], minutes: ['min', 1], minute: ['min', 1], '%': ['%', 1],
  小时: ['min', 60], 分钟: ['min', 1], 公里: ['m', 1000], 米: ['m', 1], 千克: ['g', 1000], 克: ['g', 1],
}

function days(text: string, statement?: string): string[] {
  const dates = new Set<string>()
  for (const [literal] of text.matchAll(calendar)) {
    const day = knownThrough(`as of ${literal}`)
    if (day) dates.add(day)
  }
  if (statement) for (const hint of relativeCalendar(text, Date.parse(statement.slice(0, 10)))) {
    if (hint.kind === 'day') dates.add(hint.value)
  }
  return [...dates]
}

function describe(record: MemoryRecord, range: OriginalInterval): Entry {
  const text = record.content.slice(range.start, range.end)
  const statement = verifiedStatementDate(record, record.sourceRefs[0])
  const labels = new Set(range.labels)
  const self = labels.has('speaker reference')
  const named = /\b([A-Z][a-z]+)\s+(?:now |currently |previously )?(?:is|was|has|owns|bought|sold|paid|used|moved|lives)\b/u
  const subject = self ? 'self' : named.exec(text)?.[1] ?? ''
  const dates = days(text, statement)
  const uncertain = ['plan', 'question', 'negation', 'condition'].some(label => labels.has(label))
  const periods = statement && !uncertain ? relativeCalendar(text, Date.parse(statement.slice(0, 10)))
    .filter(hint => hint.kind !== 'day') : []
  for (const hint of periods) labels.add(`${hint.kind} ${hint.value}`)
  const end = /(?:\buntil|\bthrough|有效至|截至)\s*(\d{4}[-/]\d{2}[-/]\d{2})/iu.exec(text)?.[1]
  const through = end && knownThrough(`as of ${end}`)
  if (through) labels.add(`effective until ${through}`)
  const marker = /(?:\beffective(?: from| on)?|\bstarting|自|从)\s*(\d{4}[-/]\d{2}[-/]\d{2}|today|tomorrow|yesterday|[昨今明]天)/iu
  const effectiveText = marker.exec(text)?.[1]
  const effective = effectiveText && days(effectiveText, statement)[0]
  if (effective) labels.add(`effective from ${effective}`)
  else if (!through && dates.length === 1 && !periods.length && !uncertain) labels.add(`event day ${dates[0]}`)
  const amounts = [...text.matchAll(/(?<![\d,.-])(\d+(?:\.\d+)?)\s*(km\b|cm\b|kg\b|m\b|g\b|hours?\b|minutes?\b|%|小时|分钟|公里|米|千克|克)/giu)]
  const amount = amounts.length === 1 ? amounts[0] : undefined
  const unit = units[(amount?.[2] ?? '').toLowerCase()]
  const value = amount && unit ? Number(amount[1]) * unit[1] : NaN
  const quantity = unit && Number.isFinite(value) ? `${value} ${unit[0]}` : undefined
  if (quantity) labels.add(`unit comparison ${quantity}`)
  // Only tag unambiguous magnitudes. Dates, ranges and clock components are not separate quantities.
  const literal = text.replace(calendar, ' ').replace(/\b\d{1,2}:\d{2}\b/gu, ' ')
  const numbers = [...literal.matchAll(/(?<![\d,.-])(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\d,]|\.\d|[-/])/gu)]
  const magnitude = numbers[0]?.[0].replaceAll(',', '')
  if (numbers.length === 1 && magnitude && !/\d\s*(?:-|–|to|至)\s*\d/iu.test(literal)) {
    labels.add(`${labels.has('estimate') ? 'estimated' : 'stated'} number ${magnitude}`)
  }
  const words = evidenceTerms(text).filter(word => word.length > 2 && /\p{L}/u.test(word) && !background.has(word))
  for (const [run] of text.matchAll(/\p{Script=Han}{2,}/gu)) {
    const chars = Array.from(run)
    for (let i = 1; i < chars.length; i++) words.push(`${chars[i - 1]}${chars[i]}`)
  }
  const properties = new Set(text.toLowerCase().match(attributes) ?? [])
  const objects = new Set(words.filter(word => !properties.has(word) && !descriptors.test(word)))
  for (const kind of ['age', 'location', 'duration', 'money']) if (labels.has(kind)) properties.add(kind)
  const counted = /\d\s+([a-z]{3,})\b/iu.exec(literal)?.[1]?.toLowerCase()
  if (counted && !descriptors.test(counted)) properties.add(`count:${counted}`)
  const entry: Entry = { record, subject, words, dates, statement, effective, through: through || undefined,
    quantity, objects, attributes: properties,
    span: { ...range, labels: [...labels] } }
  if (self && !labels.has('condition')) {
    if (labels.has('stable preference')) entry.profile = 'stable'
    else if (labels.has('current context') || labels.has('resource change')) entry.profile = 'dynamic'
  }
  return entry
}

function exchange(record: MemoryRecord) {
  const group = sourceGroup(record)
  return group && `exchange:${JSON.stringify([record.scope, group])}`
}

const conversationFiller = /^(?:many|time|times|days?|other|like|think|could|want|looking|need|help|tell|more|good|tips|advice|some|any)$/iu

function keys(item: Entry) {
  const segment = exchange(item.record)
  const topics = item.profile ? profileTopics(item.record.content.slice(item.span.start, item.span.end)) : []
  const qualifier = item.span.labels.some(label => ['change', 'resource change', 'rate', 'condition'].includes(label))
  return [...(segment ? [segment] : []), ...topics.map(topic => `profile-topic:${topic}`),
    ...(qualifier ? item.words.map(word => `qualifier:${word}`) : []),
    ...item.words.map(word => `term:${word}`), ...item.dates.map(date => `day:${date}`),
    ...[...item.attributes].map(attribute => `property:${attribute}`),
    ...(item.effective && item.through && item.effective <= item.through ? ['validity'] : []),
    ...(item.statement ? [`statement:${item.statement.slice(0, 10)}`] : []),
    ...(item.effective ? [`effective:${item.effective}`] : []), ...(item.subject ? [`subject:${item.subject}`] : []),
    ...(item.quantity ? [`value:${item.quantity}`] : []), ...(item.profile ? [`profile:${item.profile}`] : []),
    ...item.span.labels.map(label => `cue:${label}`)]
}

function relation(a: Entry, b: Entry): ReferenceKind | undefined {
  if (a.record.scope !== b.record.scope || a.record.id === b.record.id) return undefined
  const labels = new Set([...a.span.labels, ...b.span.labels])
  if (labels.has('question') || labels.has('other subject')) return undefined
  if (a.subject && b.subject && a.subject !== b.subject) return undefined
  if (labels.has('rate') || labels.has('condition')) return 'condition'
  if (a.subject && a.subject === b.subject && labels.has('age') && labels.has('location')) return 'inference'
  if (!a.subject || a.subject !== b.subject) return undefined
  if (!a.objects.size || !b.objects.size || ![...a.objects].some(word => b.objects.has(word))) return undefined
  const sameAttribute = [...a.attributes].some(attr => b.attributes.has(attr))
  if (a.attributes.size && b.attributes.size && !sameAttribute) return undefined
  if (a.span.labels.includes('plan') !== b.span.labels.includes('plan')) return 'outcome'
  if (labels.has('plan') || labels.has('negation') || labels.has('possible new occurrence')) return 'supplement'
  const separateDays = a.dates.length && b.dates.length && !a.dates.some(day => b.dates.includes(day))
  if (labels.has('repeat mention') && !separateDays) return 'repeat'
  if (labels.has('resource change') || labels.has('change') || a.effective || b.effective) return 'update'
  if (!separateDays && sameAttribute && !labels.has('estimate') && a.quantity && b.quantity && a.quantity !== b.quantity
    && a.quantity.split(' ')[1] === b.quantity.split(' ')[1]) return 'conflict'
  return 'supplement'
}

/** One reader's bounded navigation view. A new snapshot removes missing or replaced revisions before adding ranges. */
export class ReferenceDirectory {
  private readonly entries = new Map<MemoryRecord, Entry[]>()
  private readonly postings = new Map<string, Set<Entry>>()

  /** Replace the readable set; never transfer a prior grant to a new reader.
   * @param records - Current authorized user sources only.
   */
  sync(records: readonly MemoryRecord[]): void {
    const visible = new Set(records.filter(r => r.status === 'active' && r.kind === 'fact' && r.sourceRefs.length === 1))
    for (const [record, removed] of this.entries) if (!visible.has(record)) {
      this.entries.delete(record)
      for (const item of removed) for (const key of keys(item)) {
        const list = this.postings.get(key)
        list?.delete(item)
        if (!list?.size) this.postings.delete(key)
      }
    }
    for (const record of visible) if (!this.entries.has(record)) {
      const entries = userIntervals(record).map(span => describe(record, span))
      this.entries.set(record, entries)
      for (const item of entries) for (const key of keys(item)) {
        const list = this.postings.get(key) ?? new Set<Entry>()
        list.add(item)
        this.postings.set(key, list)
      }
    }
  }

  /** Look up original ranges without granting access to their contents.
   * @param record - Exact readable revision.
   * @returns Statements of this revision, with derived calendar anchors.
   */
  ranges(record: MemoryRecord): MemoryFacet[] {
    return this.entries.get(record)?.map(item => item.span) ?? []
  }

  /** Present deterministic anchors only when the complete original range survived selection.
   * @param row - Final quoted range, not the whole candidate record.
   * @returns Local calendar and unit cues and at most one unambiguous event day.
   */
  anchors(row: MemoryCandidate) {
    const items = (this.entries.get(row.record) ?? []).filter(item =>
      (item.span.contextStart ?? item.span.start) >= row.excerptStart && item.span.end <= row.excerptEnd
      && row.excerpt.includes(row.record.content.slice(item.span.start, item.span.end)))
    const cues = new Set<string>()
    const eventDays = new Set<string>()
    for (const { span } of items) {
      const labels = new Set(span.labels)
      if (labels.has('question') || labels.has('plan') || labels.has('negation')) continue
      for (const label of labels) {
        if (label.startsWith('event day ')) eventDays.add(label.slice(-10))
        if (/^(?:effective |event day |calendar |previous weekday )/u.test(label)) cues.add(label)
        if (label.startsWith('estimated number ')) cues.add('approximate value, not an exact report')
        if (label.startsWith('unit comparison ')) cues.add(`${labels.has('estimate') ? 'approximate ' : ''}${label}`)
      }
    }
    const day = eventDays.size === 1 ? [...eventDays][0] : undefined
    return { day, note: cues.size ? `Check against the quotation: ${[...cues].join('; ')}.` : '' }
  }

  /** Collect a limited set of possible peers for Jev. Lexical overlap does not settle the relationship.
   * @param record - Source already admitted to this read.
   * @param start - First visible UTF-16 offset.
   * @param end - Exclusive end of the excerpt.
   * @param limit - Maximum peers per source.
   * @returns Links and cues scoped to visible ranges.
   */
  describe(record: MemoryRecord, start: number, end: number, limit: number) {
    const links = new Map<string, Set<ReferenceKind>>()
    const ranges: MemoryFacet[] = []
    for (const item of this.entries.get(record) ?? []) {
      if ((item.span.contextStart ?? item.span.start) < start || item.span.end > end) continue
      const labels = new Set(item.span.labels)
      const visited = new Set<Entry>()
      let scans = limit * Math.max(1, item.words.length)
      const terms = item.words.toSorted((a, b) => (this.postings.get(`term:${a}`)?.size ?? 0)
        - (this.postings.get(`term:${b}`)?.size ?? 0))
      for (const prefix of ['qualifier', 'term']) for (const word of terms) {
        if (links.size >= limit) break
        for (const peer of this.postings.get(`${prefix}:${word}`) ?? []) {
          if (links.size >= limit || scans-- <= 0) break
          if (visited.has(peer)) continue
          visited.add(peer)
          const kind = relation(item, peer)
          if (!kind) continue
          const kinds = links.get(peer.record.id) ?? new Set<ReferenceKind>()
          kinds.add(kind)
          if (item.subject && item.subject !== 'self' && item.subject === peer.subject) kinds.add('subject')
          if ([...item.attributes].some(attr => peer.attributes.has(attr))) kinds.add('attribute')
          const day = item.dates[0]
          const otherDay = peer.dates[0]
          if (item.dates.length === 1 && peer.dates.length === 1 && day && otherDay && day !== otherDay
            && labels.has(`event day ${day}`) && peer.span.labels.includes(`event day ${otherDay}`)) kinds.add('sequence')
          if (labels.has('quantity') && peer.span.labels.includes('quantity') && labels.has('total') !== peer.span.labels.includes('total')) {
            kinds.add('component')
          }
          links.set(peer.record.id, kinds)
          if (kind === 'update' && peer.profile === 'dynamic' && peer.statement && item.statement && peer.statement > item.statement
            && disposal.test(peer.record.content.slice(peer.span.start, peer.span.end))) labels.add('check later resource change')
        }
      }
      ranges.push({ ...item.span, labels: [...labels] })
    }
    return { ranges, references: [...links].flatMap(([id, kinds]) => [...kinds].map(kind => ({ id, kind }))) }
  }

  /** Select indexed spans matching this goal, with time and profile postings separate from lexical terms.
   * @param query - Original question.
   * @param cues - Requested classifications.
   * @param anchors - Authorized related words for each scope.
   * @param limit - Host ceiling on distinct nominated ranges.
   * @param depth - Number of posting hops, including the initial question.
   * @returns Locations only; the caller still checks the index snapshot before use.
   */
  search(query: string, cues: ReadonlySet<string>, anchors: ReadonlyMap<string, Set<string>>, limit: number, depth = 1) {
    const found = new Set<Entry>()
    const terms = new Set(evidenceTerms(query))
    const add = (key: string, scope?: string) => {
      for (const item of this.postings.get(key) ?? []) {
        if (found.size >= limit) break
        if ((!scope || scope === item.record.scope) && !item.span.labels.includes('question')) found.add(item)
      }
    }
    const temporal = new Set<Entry>()
    const subject = searchSubject(query)
    const header = /^\s*(?:current (?:date|time)|当前日期|当前时间)\s*[:：]\s*(\d{4}[-/]\d{2}[-/]\d{2})\b/iu.exec(query)?.[1]
    const clock = header && knownThrough(`as of ${header}`)
    for (const date of days(subject, clock || undefined)) {
      add(`day:${date}`)
      add(`effective:${date}`)
      for (const row of found) temporal.add(row)
      for (const row of this.postings.get('validity') ?? []) {
        if (found.size >= limit) break
        if (row.effective && row.through && row.effective <= date && date <= row.through
          && !row.span.labels.some(label => ['question', 'hypothesis', 'negation', 'plan'].includes(label))) {
          found.add(row)
          temporal.add(row)
        }
      }
    }
    const personal = cues.has('stable preference') || cues.has('current context')
    const resources = new Set<Entry>()
    if (personal) for (const topic of profileTopics(query)) {
      for (const item of this.postings.get(`profile-topic:${topic}`) ?? []) {
        if (resources.size >= limit) break
        resources.add(item)
      }
    }
    const matches = new Map<Entry, number>()
    // A frequent word must not create an unbounded intermediate result. Rarer terms get first access to the scan.
    const lists = [...terms].flatMap(term => this.postings.get(`term:${term}`) ?? []).sort((a, b) => a.size - b.size)
    for (const list of lists) {
      let remaining = limit
      for (const item of list) {
        if (remaining-- <= 0) break
        if (!item.span.labels.includes('question') || (!personal && item.span.labels.includes('prior mention'))) {
          matches.set(item, (matches.get(item) ?? 0) + 1)
        }
      }
    }
    for (const item of resources) matches.set(item, (matches.get(item) ?? 0) + 1)
    const requested = (item: Entry) => Number(item.span.labels.some(label => cues.has(label)))
    for (const [item] of [...matches].sort(([a, x], [b, y]) => y - x
      || Number(resources.has(b)) - Number(resources.has(a)) || requested(b) - requested(a))) {
      if (found.size >= limit) break
      found.add(item)
    }
    const indirect = new Set<Entry>()
    const continuations = new Map<Entry, number>()
    // A different sentence in a hit can supply the link to a follow-up. Never promote a question to a statement.
    if (depth > 1 && found.size < limit) {
      const seen = new Set([...found].map(item => item.record))
      const seeds = new Map<string, Set<string>>()
      for (const record of seen) {
        const segment = exchange(record)
        if (!segment) continue
        const words = seeds.get(segment) ?? new Set<string>()
        for (const part of this.entries.get(record) ?? []) for (const word of part.objects) {
          if (!conversationFiller.test(word) && (word.length >= 4 || /\p{Script=Han}/u.test(word))) words.add(word)
        }
        if (words.size) seeds.set(segment, words)
      }
      let visits = limit * depth
      const related = new Map<MemoryRecord, { part: Entry; score: number; seed: number }>()
      let seedRank = 0
      for (const [segment, words] of seeds) {
        seedRank++
        if (visits <= 0) break
        for (const part of this.postings.get(segment) ?? []) {
          if (visits-- <= 0) break
          if (seen.has(part.record)) continue
          const shared = [...part.objects].filter(word => words.has(word))
          const score = shared.length + Number(shared.some(word => terms.has(word)))
          if (score > (related.get(part.record)?.score ?? 0)) related.set(part.record, { part, score, seed: seedRank })
        }
      }
      for (const { part, seed } of [...related.values()].sort((a, b) => b.score - a.score)) {
        if (found.size >= limit) break
        found.add(part)
        indirect.add(part)
        continuations.set(part, seed)
      }
    }
    for (const [scope, words] of anchors) for (const word of words) if (!terms.has(word)) add(`term:${word}`, scope)
    let expansions = limit * depth
    let frontier = [...found].filter(item => !indirect.has(item))
    for (let hop = 1; hop < depth && frontier.length && found.size < limit; hop++) {
      const next: Entry[] = []
      for (const item of frontier) for (const word of item.words) {
        if (found.size >= limit) break
        for (const peer of this.postings.get(`term:${word}`) ?? []) {
          if (found.size >= limit || expansions-- <= 0) break
          if (found.has(peer) || !relation(item, peer)) continue
          found.add(peer)
          indirect.add(peer)
          next.push(peer)
        }
      }
      frontier = next
    }
    if (cues.has('stable preference')) add('profile:stable')
    if (cues.has('current context')) add('profile:dynamic')
    for (const cue of cues) add(`cue:${cue}`)
    return [...found].map(item => ({ record: item.record,
      span: item.span.contextStart === undefined ? item.span : { ...item.span, start: item.span.contextStart },
      continuation: continuations.get(item),
      indirect: temporal.has(item) || indirect.has(item) || resources.has(item) || item.span.contextStart !== undefined }))
  }
}
