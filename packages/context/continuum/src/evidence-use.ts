/** Bind optional reading aids to original messages without creating new evidence or issuing model requests. */
import { isDeepStrictEqual } from 'node:util'
import { createUserMessage, type Message, type ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { WorkPlan } from './request-history.ts'
import type { WorkSettings } from './work-context.ts'
import { knownThrough, verifiedStatementDate } from './conflict-cutoff.ts'
import { arithmeticPremises } from './coverage.ts'
import { evidenceTerms, searchSubject, sourceGroup } from './evidence-recall.ts'
import { indexedBody, memorySearchTerms } from './memory-index.ts'
import { userIntervals } from './personal-context.ts'
import { localReadbacks, memorySources, messageText } from './memory-sources.ts'
import { relativeCalendar } from './reference-directory.ts'
import type { MemoryRecord } from './records.ts'
import { renderMemoryWorkingSet, type MemoryCandidate } from './retrieval.ts'
import { answeredByResult, type EvidenceCondition } from './evidence-group.ts'
import type { ContinuumMemorySelection, MemoryAnnotation, MemoryTarget } from './context.ts'

type SourceVersion = Pick<MemoryRecord, 'id' | 'revision' | 'scope' | 'sourceRefs'>

/** These are the kept excerpts, not the retrieval pool or the original list of proposals. */
export interface EvidenceBatch {
  readonly rows: readonly MemoryCandidate[]
  readonly links: readonly MemoryAnnotation[]
  readonly targets: readonly MemoryTarget[]
  readonly collections?: NonNullable<ContinuumMemorySelection['evaluation']>['collections']
  readonly conditions?: readonly EvidenceCondition[]
  readonly corrections?: readonly { from: SourceVersion; to: SourceVersion; kind: 'correction' | 'update' | 'unresolved' }[]
  readonly related?: readonly { row: MemoryCandidate; receipt: string }[]
}

const coverageHints = new Map([
  ['range-incomplete', 'search range incomplete; verify scope before claiming a total or absence'],
  ['delivery-incomplete', 'some selected sources are missing from this view'],
  ['classification-incomplete', 'source roles partly unverified; check the original evidence'],
  ['context-incomplete', 'some surrounding context was omitted; check attribution'],
])

/** Normalize only the groups already accepted by the selector, including receipts predating optional group metadata.
 * @param facts - Per-goal evidence at the handoff, not the candidate pool.
 * @param joints - Confirmed, complete witness sets from the original decision.
 * @returns The advisory inputs shared by the initial page and its continuation grants.
 */
export function evidenceJudgement(facts: Omit<EvidenceBatch, 'rows'>, joints: readonly MemoryAnnotation[]) {
  const links = facts.links.filter(item => !item.group && (relations.has(item.kind) || (!item.ids.length && coverageHints.has(item.kind))))
  for (const { group, ids, target } of joints) {
    if (ids.length < 2 || new Set(ids).size !== ids.length) continue
    for (const point of group?.goals ?? [target]) {
      const goal = facts.targets[point]
      if (goal && !goal.incomplete) links.push({ target: point, kind: 'joint', ids })
    }
  }
  return { ...facts, links }
}

/** The original automatic recall must still be present, byte-for-byte. */
export interface EvidenceSelection extends EvidenceBatch {
  readonly message: UserMessage
}

/** Search results require both an exact native return and a current read grant. */
export interface EvidenceGrant {
  readonly selection?: EvidenceBatch | undefined
  readonly result?: string | undefined
  readonly current: () => boolean
}

const summary = 'Evidence references'

/** Preserve the original round when its historical dispatch also included a transient reference map.
 * @param rounds - Settled native message identities, including previous advisories.
 * @param surface - Session messages before work notices are hidden.
 * @returns The same round boundaries and original membership, even after disabling the feature.
 */
export function evidenceRounds(rounds: readonly (readonly string[])[], surface: readonly Message[]) {
  const notes = new Set<string>(surface.flatMap(m => m.source.kind === 'continuum-work' && m.source.summary === summary ? [m.id] : []))
  return notes.size ? rounds.map(ids => ids.filter(id => !notes.has(id))) : rounds
}

const purposes = new Set(['time', 'current', 'exact', 'collection', 'compare', 'preference', 'interaction', 'fact', 'quote'])
const single = new Set(['direct', 'supplement', 'condition', 'counter', 'background'])
const relations = new Set([...single, 'premise', 'requires', 'effective', 'interval', 'split', 'tendency',
  'compare', 'matches', 'dispute', 'includes', 'add', 'average', 'response', 'same'])

/** An excerpt boundary can bisect a number or a word. Never complete it from hidden text. */
function calendarHints(text: string, date: string, start: number, end: number, length: number) {
  const positions = new Map<string, string[]>()
  let cursor = 0
  for (const { token, value, kind } of relativeCalendar(text, Date.parse(date.slice(0, 10)))) {
    let at = text.indexOf(token, cursor)
    while (at >= 0 && /\w/u.test(token[0] ?? '') && (/\w/u.test(text[at - 1] ?? '') || /\w/u.test(text[at + token.length] ?? ''))) {
      at = text.indexOf(token, at + 1)
    }
    if (at < 0) continue
    cursor = at + token.length
    if ((start > 0 && !at) || (end < length && cursor === text.length)) continue
    const key = `${token}=${value}`
    const places = positions.get(key) ?? []
    places.push(`[${start + at},${start + cursor})${kind === 'day' ? '' : ` (${kind})`}`)
    positions.set(key, places)
  }
  return positions.size ? '; ' + [...positions].map(([key, spans]) => `${key} at ${spans.join(', ')}`).join('; ') : ''
}

const qualifiers = new Set(['plan', 'condition', 'hypothesis', 'estimate', 'negation', 'question', 'prior mention',
  'repeat mention', 'possible new occurrence', 'resource change', 'suggestion'])

/** Localize navigation cues only. The index intentionally keeps the whole sentence for retrieval. */
function qualifications(record: MemoryRecord, text: string) {
  // Substitute one code unit at each clause break so offsets still point into the original.
  const body = text.replace(/[;；]|[,，](?=\s*(?:[a-z]|\p{Script=Han}))|\s(?=(?:and|but) (?:I|we|should|could|am|would)\b)/giu, '\n')
    .replace(/\babout(?=\s+(?:the|my|our|your|whether|how|what|which)\b)/giu, '     ')
  const local = body === record.content ? record : { ...record, content: body }
  return userIntervals(local).flatMap((span) => {
    const labels = span.labels.filter(label => qualifiers.has(label))
    return labels.length ? [{ start: span.start, end: span.end, labels }] : []
  })
}

/** Reference the visible line or clause, not the hidden part of the record or an inferred event. */
function structure(record: MemoryRecord, text: string, start: number) {
  const parts: string[] = []
  for (const match of text.matchAll(/^(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|\|).+$/gmu)) {
    if (match.index === 0 && start > 0) continue
    const label = match[0].startsWith('#') ? 'heading' : match[0].startsWith('|') ? 'table row' : 'item'
    const offset = start + match.index
    parts.push(`${label} [${offset},${offset + match[0].length})`)
  }
  for (const span of qualifications(record, text)) {
    parts.push(`${span.labels.join('/')} [${span.start + start},${span.end + start})`)
  }
  return parts.length ? `; check ${parts.join(', ')}` : ''
}

/** Identify explicit sides of a duration question, not an event identity or a date of occurrence. */
function intervalTerms(query: string) {
  if (!/\b(?:how long|how (?:many|much) (?:days?|weeks?|months?|years?|time)|interval|elapsed)\b|相隔|多久|多少天/iu.test(query)) return
  const between = /\bbetween (.+?) and (.+)|\bfrom (.+?) (?:to|until) (.+)|从(.+?)到(.+)/iu.exec(query)
  const relative = /\b(after|before) (.+?) (?:did|was|were|have|had|has|will) (.+)/iu.exec(query)
  const parts = between ? between.slice(1).filter(Boolean) : relative ? relative.slice(2)
    : query.split(/\b(?:before|until|when)\b|与|和/iu)
  if (relative?.[1]?.toLowerCase() === 'before') parts.reverse()
  if (parts.length !== 2) return
  const [a, b] = parts.map((part) => {
    const words = new Set(evidenceTerms(part))
    return memorySearchTerms(part).filter(t => words.has(t) && /\p{L}/u.test(t)
      && !/^(?:days?|ago|many|much|time|long|first|last|elapsed)$/u.test(t))
  })
  if (!a || !b) return
  const sides = [a.filter(t => !b.includes(t)), b.filter(t => !a.includes(t))]
  return sides.every(side => side.length >= 2) ? sides : undefined
}

/** Compare calendar ranges, not event membership. Use only the date explicitly attached to this request. */
function requestWindow(input: string) {
  const period = /\b(?:past (?:one |a )?|last (?:one |1 ))(month|week)\b|过去一(个?月|周)/iu.exec(searchSubject(input))
  if (!period) return
  const raw = /^(?:current (?:date|time)|当前日期|当前时间)\s*[:：]\s*(\d{4}[-/]\d{2}[-/]\d{2})(?=\s|$)/iu.exec(input)?.[1]
  const end = raw && knownThrough(`as of ${raw}`)
  if (!end) return 'Check the rolling window against the source calendar range; partial overlap does not establish an event date.'
  const month = /month|月/iu.test(period[0])
  const from = new Date(end)
  if (month) {
    const day = from.getUTCDate()
    from.setUTCDate(0)
    from.setUTCDate(Math.min(day, from.getUTCDate()))
  } else from.setUTCDate(from.getUTCDate() - 7)
  return { start: from.toISOString().slice(0, 10), end, unit: month ? 'month' : 'week' }
}

/** Only identify shared words from the request. No inferred entity, event, or precedence is asserted. */
function chronology(input: Message | undefined, compareDates: boolean) {
  const raw = input ? messageText(input.content) : ''
  const query = searchSubject(raw)
  const window = requestWindow(raw)
  const ranges = new Set<string>()
  const advice = /\b(?:recommend(?:ations?)?|suggest(?:ions?)?|advice|tips)\b|推荐|建议|我该|如何/iu.test(query)
    || /\b(?:should|how (?:can|do)) (?:I|we)\b/iu.test(query)
  const resources = new Set<string>()
  const terms = new Set(evidenceTerms(query))
  const anchors = memorySearchTerms(query).filter(t => terms.has(t) && /\p{L}/u.test(t))
  const buckets = new Map<string, Map<number, { date: string; label: string }>>()
  const endpoints = compareDates ? intervalTerms(query)?.map(terms => ({ terms,
    sources: new Map<number, { day: string; label: string }>() })) : undefined
  return {
    resources,
    index(record: MemoryRecord, text: string, label: string, date: string | undefined) {
      const event = record.sourceRefs[0].eventSeq
      const words = new Set(memorySearchTerms(searchSubject(text)))
      const common = anchors.filter(term => words.has(term))
      if (!common.length) return false
      if (advice && userIntervals(text === record.content ? record : { ...record, content: text }).some(span =>
        span.labels.includes('speaker reference') && span.labels.some(kind => ['current context', 'stable preference', 'use'].includes(kind)))) {
        resources.add(label)
      }
      if (!date) return resources.has(label)
      if (window && text === record.content) {
        for (const hint of relativeCalendar(text, Date.parse(date.slice(0, 10)))) {
          if (!hint.kind.startsWith('calendar ')) continue
          if (typeof window === 'string') ranges.add(window)
          else {
            const [lo, hi] = hint.value.split('..')
            if (!lo || !hi) continue
            const relation = hi < window.start || lo > window.end ? 'is outside'
              : lo >= window.start && hi <= window.end ? 'falls within' : 'overlaps only in part with'
            ranges.add(`${label}: ${hint.value} ${relation} the rolling ${window.unit} ${window.start}..${window.end}; check event dates and inclusivity.`)
          }
        }
      }
      if (endpoints && text === record.content && common.length >= 2) {
        const located = eventDay(record, text, date)
        if (located) {
          const local = new Set(memorySearchTerms(located.sentence))
          for (const side of endpoints) {
            if (side.terms.filter(t => local.has(t)).length >= 2 && !side.sources.has(event)) {
              side.sources.set(event, { day: located.day, label })
            }
          }
        }
      }
      if (common.length >= 2) {
        const term = JSON.stringify(common)
        const group = buckets.get(term) ?? new Map<number, { date: string; label: string }>()
        if (!group.has(event)) group.set(event, { date, label })
        buckets.set(term, group)
      }
      return true
    },
    lines() {
      const result = new Set(ranges)
      if (resources.size) result.add(`Check prior use, preference or constraints in ${[...resources].join(', ')} against the current request.`)
      const [start, end] = endpoints?.map(({ sources }) => sources.size === 1 ? sources.values().next().value : undefined) ?? []
      if (start && end && start.label !== end.label) {
        const check = intervalCheck(start.day, end.day)
        if (check) result.add(`Possible date pair ${start.label} → ${end.label} by request terms; verify both events${check}.`)
      }
      for (const group of buckets.values()) {
        const sorted = [...group.values()].sort((a, b) => a.date.localeCompare(b.date))
        if (sorted.length < 2 || sorted.some((item, i) => {
          const prior = sorted[i - 1]
          return prior && item.date.slice(0, 10) === prior.date.slice(0, 10)
            && (item.date === prior.date || item.date.length === 10 || prior.date.length === 10)
        })) continue
        result.add(`Shared request terms, statement order: ${sorted.map(s => s.label).join(' → ')}; verify identity, scope and precision before preferring a later report.`)
      }
      return result
    },
  }
}

interface Quote {
  row: MemoryCandidate
  label: string
  role: 'user' | 'assistant'
  date?: string | undefined
}

interface Delivery {
  scope: string
  receipt: string
  batch: EvidenceBatch
  refs: Map<string, Quote>
}

function sameQuote(a: MemoryCandidate, b: MemoryCandidate) {
  return a.id === b.id && a.excerptStart === b.excerptStart && a.excerptEnd === b.excerptEnd && a.excerpt === b.excerpt
    && a.sourceLength === b.sourceLength && isDeepStrictEqual(a.record, b.record)
}

/** Link by the selected excerpt key, never by a similar quote or an unqualified record ID. */
function recallReferences(session: Session, events: readonly SessionEvent[], recall: EvidenceBatch, body: string,
  index: string, remaining: number, origins: Map<string, string>, clocks: Map<number, string>,
  priorDates: ReadonlySet<number>, receipt?: number) {
  const lines: string[] = []
  const skipped = { addsContext: false, lines: [], refs: new Map<string, Quote>() }
  const conversations = new Map<string, { position: number; event: number; label: string }[]>()
  let addsContext = false
  const additions = new Map<string, string>()
  let offset = 0
  const refs = new Map<string, Quote>()
  const rows = recall.rows
  if (!rows.length || rows.length > remaining) return skipped
  for (const [i, row] of rows.entries()) {
    const { record, excerpt, excerptStart: start, excerptEnd: end } = row
    const ref = record.sourceRefs[0]
    if (ref.sessionId !== session.id || record.sourceRefs.length !== 1 || record.status !== 'active') continue
    const event = events[ref.eventSeq]
    const original = event?.type === 'user/message' && event.data.source.kind === 'user' ? event.data
      : event?.type === 'assistant/message' && !event.data.interrupted ? event.data.message : undefined
    if (!event || !original || original.content.some(b => b.type !== 'text')) continue
    if (!isDeepStrictEqual(session.deriveEventMessage(event), original) || refs.has(row.id)) return skipped
    if (record.sourceTimes?.some(t => t.role && t.role !== original.role)) continue
    const text = messageText(original.content)
    if (start < 0 || end <= start || end > text.length || text.slice(start, end) !== excerpt
      || (row.sourceLength === undefined ? record.content !== text : original.role !== 'assistant' || row.sourceLength !== text.length)) continue
    // Reuse the producer's canonical header, including revision, coordinate system and truncation.
    const rendered = renderMemoryWorkingSet('', [row]).text
    const header = rendered.slice(rendered.indexOf('\n') + 1, -excerpt.length)
    const at = body.indexOf(header, offset)
    if (at < 0 || (at && body[at - 1] !== '\n')) return skipped
    const after = at + header.length
    const begin = body.startsWith(excerpt, after) ? after : body.indexOf('\n', after) + 1
    if (begin < after || !body.startsWith(excerpt, begin)) return skipped
    offset = begin + excerpt.length
    const date = verifiedStatementDate(record, ref)
    const cut = start > 0 || end < text.length
    const label = `${index}.${i + 1}`
    const source = `${ref.eventSeq}:${record.revision}`
    const identity = `${source}:${start}:${end}`
    const same = origins.get(identity) ?? additions.get(identity)
    refs.set(row.id, { row, label: same ?? label, role: original.role, date })
    if (date) {
      const previous = clocks.get(ref.eventSeq)
      if (previous && previous !== date) return undefined
      clocks.set(ref.eventSeq, date)
    }
    if (same) {
      addsContext = true
      lines.push(`${label} repeats ${same}.`)
      continue
    }
    additions.set(identity, label)
    const first = origins.get(source) ?? additions.get(source)
    if (!first) additions.set(source, label)
    const conversation = sourceGroup(record, original.role)
    const time = record.sourceTimes?.[0]
    if (conversation && time && !first) {
      const members = conversations.get(conversation) ?? []
      members.push({ position: time.rawMessageIndex, event: ref.eventSeq, label })
      conversations.set(conversation, members)
    }
    const calendar = date && !priorDates.has(ref.eventSeq) ? calendarHints(excerpt, date, start, end, text.length) : ''
    const context = original.role === 'user' ? structure(record, excerpt, start) : ''
    const presented = body.slice(after, begin)
    const role = original.role === 'user' ? 'User statement;' : 'Assistant statement;'
    if (cut || calendar || first || !presented.startsWith(role) || (date && !presented.includes(date.replace('T', ' ')))) addsContext = true
    lines.push(`${label} ${original.role} #${ref.eventSeq} v${record.revision} [${start},${end})${cut ? ' partial' : ''}`
      + (first ? ` same source as ${first}` : '') + (date ? ` stated ${date}` : '') + calendar + context)
  }
  for (const members of conversations.values()) {
    if (members.length < 2) continue
    members.sort((a, b) => a.position - b.position)
    if (members.some((m, i) => {
      const prior = members[i - 1]
      return prior && (m.position === prior.position || m.event <= prior.event)
    })) continue
    lines.push(`Same conversation, in source order: ${members.map(m => m.label).join(', ')}.`)
    addsContext = true
  }
  if (!lines.length) return skipped
  for (const [key, label] of additions) origins.set(key, label)
  return { addsContext, refs, lines: [
    (receipt === undefined ? `Recall ${index}` : `Tool result ${index.slice(1)}, event #${receipt} (${index})`)
      + ' (excerpt order, UTF-16; statement time is not event time):', ...lines,
  ] }
}

type Relation = { kind: string; quotes: Quote[] }

/** A statement clock anchors relative expressions; it is never itself an event date. */
function eventDay(record: MemoryRecord, text: string, date: string | undefined) {
  const body = text === record.content ? indexedBody(record) : text
  const literals = [...body.matchAll(/\b\d{4}[-/]\d{2}[-/]\d{2}\b/gu)]
  const relative = relativeCalendar(body, date ? Date.parse(date.slice(0, 10)) : 0)
  if (literals.length + relative.length !== 1) return
  const [literal] = literals
  const [offset] = relative
  const day = literal ? knownThrough(`as of ${literal[0]}`) : date && offset?.kind === 'day' ? offset.value : undefined
  if (!day) return
  const at = literal?.index ?? body.indexOf(offset?.token ?? '')
  const sentence = [...body.matchAll(/[^。！？!?\n]+?(?:[。！？!?]+|\.(?=\s|$)|(?=\n|$))/gu)]
    .find(m => m.index <= at && at < m.index + m[0].length)
  if (!sentence || /(?:^|\n)\s*(?:(?:session|current|local) )?(?:date|time|timestamp)\s*:/iu.test(sentence[0])) return
  if (uncertain(record, sentence[0])) return
  return { day, sentence: sentence[0] }
}

function uncertain(record: MemoryRecord, text: string) {
  return /[~≈<>≤≥]|\b(?:at least|at most|up to|more than|less than|estimated?)\b|至少|不超过|至多/iu.test(text)
    || /\b(?:maybe|possibly|planned|could|may|want to)\b|可能/iu.test(text)
    || qualifications(record, text).some(span => span.labels.some(kind =>
      ['plan', 'condition', 'hypothesis', 'estimate', 'negation', 'question', 'suggestion'].includes(kind)))
}

function intervalCheck(start: string, end: string) {
  const days = (Date.parse(end) - Date.parse(start)) / 86_400_000
  return days < 0 ? '' : `; if these are the endpoints: ${start} → ${end}, ${days} calendar days, excluding the start`
}

// A single terminal quantity has an unambiguous unit. Never strip a range, rate or extra operand.
function amount({ row }: Quote) {
  const text = indexedBody(row.record).trim()
  if (uncertain(row.record, text) || /\b(?:per|each|between|from)\b|每|介于/iu.test(text)) return
  const match = /^(?:[^\d$€£¥￥%\n!?。！？;]+?\s+)?([$€£¥￥]?)\s*(-?)(\d+)(?:\.(\d+))?(?:\s*([\p{L}]+))?[.。]?$/u.exec(text)
  if (!match || !match[3] || (match[1] && match[5])) return
  const [, currency, sign, whole, fraction = '', unit] = match
  if (!currency && !unit && !/^-?\d+(?:\.\d+)?$/u.test(text)) return
  if (!Number.isSafeInteger(Number(whole + fraction))) return
  return { currency, sign, whole, fraction, unit }
}

/** Only unambiguous operands from separate, intact user sources qualify. */
function calculation({ kind, quotes }: Relation, goal: string) {
  const [a, b] = quotes
  if (!a || !b || quotes.length !== 2 || a.row.record.sourceRefs[0].eventSeq === b.row.record.sourceRefs[0].eventSeq
    || quotes.some(q => q.role !== 'user' || q.row.excerptStart !== 0 || q.row.excerpt !== q.row.record.content)) return ''
  const left = a.row.excerpt
  const right = b.row.excerpt
  if (kind === 'interval') {
    const start = eventDay(a.row.record, left, a.date)
    const end = eventDay(b.row.record, right, b.date)
    return start && end ? intervalCheck(start.day, end.day) : ''
  }
  if (!['add', 'split', 'average', 'compare'].includes(kind)) return ''
  const x = amount(a)
  const y = amount(b)
  if (!x || !y || x.currency !== y.currency || x.unit !== y.unit) return ''
  let scale = Math.max(x.fraction.length, y.fraction.length)
  const integer = (m: typeof x) => BigInt(`${m.sign}${m.whole}${m.fraction.padEnd(scale, '0')}`)
  let n = integer(x) + (kind === 'split' ? -integer(y) : integer(y))
  let direction = ''
  if (kind === 'compare') {
    const plan = arithmeticPremises(goal)
    if (plan?.kind !== 'remainder') return ''
    const one = plan.inspect(left)
    const two = plan.inspect(right)
    if (one.result || two.result || one.left === one.right || two.left === two.right || one.left === two.left) return ''
    const [target, current] = one.right ? [a, b] : [b, a]
    direction = `; shortfall ${target.label} minus ${current.label}`
    n = one.right ? integer(x) - integer(y) : integer(y) - integer(x)
    if (n < 0n) return ''
  }
  if (kind === 'average') {
    n *= 5n
    scale++
  }
  const digits = (n < 0n ? -n : n).toString().padStart(scale + 1, '0')
  const result = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/\.?0+$/u, '') : digits
  return `${direction}; if applicable: ${n < 0n ? '-' : ''}${x.currency}${result}${x.unit ? ` ${x.unit}` : ''}`
}

function relationText(link: Relation) {
  const names = link.quotes.map(q => q.label)
  const [a, b] = names
  switch (link.kind) {
    case 'joint': return `read together: ${names.join(' + ')} (not separate proofs)`
    case 'direct': return `${a} possible direct support`
    case 'condition': return `${a} limits scope`
    case 'counter': return `${a} challenges a premise`
    case 'supplement': return `${a} partial support`
    case 'background': return `${a} context only`
    case 'effective': return `${b} may supersede ${a}`
    case 'requires': return `${a} requires ${b}`
    case 'premise': return `${b} may supply a premise for ${a}`
    case 'matches': return `${b} may satisfy a condition of ${a}`
    case 'response': return `${b} responds to ${a}; check for actual agreement`
    case 'dispute': return `${a} vs ${b}: unresolved; keep both in scope`
    case 'tendency': return `${a} + ${b}: tentative preference, not a requirement`
    case 'same': return `${a} and ${b} may denote one counting unit`
    case 'includes': return `${a} may already include ${b}`
    case 'compare': return `compare ${b} against ${a} on the same basis`
    case 'interval': return `interval ${a} to ${b}`
    case 'split': return `remainder ${a} minus ${b}`
    case 'average': return `average ${a} and ${b} only for comparable observations`
    case 'add': return `combine ${a} and ${b} only if independent and in scope`
    default: return ''
  }
}

function incompatible(links: Relation[]) {
  const kinds = new Set(links.map(link => link.kind))
  const has = (...names: string[]) => names.some(name => kinds.has(name))
  return (has('effective') && has('dispute', 'add', 'average', 'split'))
    || (has('add', 'average') && has('same', 'includes', 'split', 'dispute'))
    || (has('direct') && has('counter', 'background'))
    || links.some(link => ['effective', 'includes', 'split', 'interval'].includes(link.kind)
      && links.some(other => other.kind === link.kind && other.quotes[0]?.label === link.quotes[1]?.label))
}

function versionKey(row: SourceVersion) {
  return JSON.stringify([row.id, row.revision, row.scope, row.sourceRefs])
}

/** An earlier comparison is scoped to the whole record. Never transfer it to a clipped fragment. */
function revisionReferences(deliveries: Delivery[], other: Map<string, string>) {
  const visible = new Map(other)
  for (const delivery of deliveries) for (const { row, label } of delivery.refs.values()) {
    if (!row.excerptStart && row.excerpt === row.record.content) visible.set(versionKey(row.record), label)
  }
  const notes = new Set<string>()
  for (const { batch } of deliveries) for (const { from, to, kind } of batch.corrections ?? []) {
    const older = visible.get(versionKey(from))
    const newer = visible.get(versionKey(to))
    if (!older || !newer || older === newer || from.scope !== to.scope) continue
    if (kind === 'unresolved') notes.add(`${older} vs ${newer}: unresolved; verify the scope of both.`)
    else notes.add(`Stored comparison, possible ${kind}: ${older} → ${newer}; check applicability, not just recency.`)
  }
  return notes
}

/** Goal numbers are local to a judgement. Match complete goals and exact sources, never bare ordinals. */
function goalReferences(deliveries: Delivery[], input: Message | undefined, limit: number) {
  const goals = new Map<string, {
    name: string
    text: string
    hints: Set<string>
    sets: Map<string, Relation[]>
    pending: Set<string>
    conditions: { condition: EvidenceCondition; bases: Quote[][] }[]
  }>()
  const query = input ? messageText(input.content) : ''
  const nameOf = (goal: MemoryTarget, target: number, scope: string) => {
    const text = goal.text.trim()
    const start = query.indexOf(text)
    const location = text && start >= 0 && query.lastIndexOf(text) === start ? ` request[${start},${start + text.length})` : ''
    const roles = goal.purposes.filter(p => purposes.has(p) && !goal.inferredPurposes?.includes(p))
    return `${scope} goal ${target + 1}${location}${roles.length ? ` (${roles.join(', ')})` : ''}`
  }
  for (const { batch, refs, scope } of deliveries) {
    const targetOf = (target: number) => {
      const goal = batch.targets[target]
      if (!goal || goal.incomplete || !goal.text.trim()) return
      const key = JSON.stringify([target, goal.text, goal.purposes, goal.inferredPurposes])
      if (!goals.has(key)) goals.set(key, { name: nameOf(goal, target, scope), text: goal.text, hints: new Set(), sets: new Map(),
        pending: new Set(), conditions: [] })
      return goals.get(key)
    }
    for (const { target, kind, ids } of batch.links) {
      const warning = !ids.length && coverageHints.get(kind)
      if (warning) { targetOf(target)?.hints.add(warning); continue }
      const group = kind === 'joint'
      if (!relations.has(kind) && !group) continue
      const item = targetOf(target)
      if (!item || !ids.length) continue
      const quotes = ids.flatMap(id => refs.get(id) ?? [])
      if (quotes.length !== ids.length) {
        if (kind === 'requires' && ids[0] && refs.has(ids[0])) item.hints.add(`${refs.get(ids[0])?.label}: prerequisite not verified here`)
        continue
      }
      if (new Set(quotes.map(q => q.label)).size !== ids.length) continue
      if (group ? ids.length < 2 : ids.length !== (single.has(kind) ? 1 : 2)) continue
      const key = JSON.stringify(quotes.map(q => q.label).sort())
      const set = item.sets.get(key) ?? []
      set.push({ kind: group ? 'joint' : kind, quotes })
      item.sets.set(key, set)
    }
    for (const membership of batch.collections ?? []) {
      const item = targetOf(membership.target)
      if (!item) continue
      const used = [...batch.links, ...batch.conditions ?? []].filter(r => r.target === membership.target).flatMap(r => r.ids)
      for (const id of [...membership.pending, ...used.filter(id => !membership.matched.includes(id))]) {
        const quote = refs.get(id)
        if (quote) item.pending.add(quote.label)
      }
    }
    for (const condition of batch.conditions ?? []) {
      const bases = (condition.bases ?? condition.ids.map(id => [id])).flatMap((base) => {
        const quotes = base.flatMap(id => refs.get(id) ?? [])
        return base.length && quotes.length === base.length ? [quotes] : []
      })
      targetOf(condition.target)?.conditions.push({ condition, bases })
    }
  }
  const lines: string[] = []
  for (const { name, text, sets, hints, pending, conditions } of goals.values()) {
    if (pending.size) hints.add(`${[...pending].join(', ')}: membership unconfirmed; check before counting`)
    const alerts = new Set<string>()
    const contested = new Set<string>()
    for (const set of sets.values()) {
      if (incompatible(set)) alerts.add(`incompatible hints for ${set[0]?.quotes.map(q => q.label).join(', ')}; check originals`)
      if (incompatible(set) || set.some(link => ['dispute', 'counter'].includes(link.kind))) {
        for (const q of set[0]?.quotes ?? []) contested.add(q.label)
      }
    }
    const eligible = (q: Quote) => q.role === 'user' && !pending.has(q.label) && !contested.has(q.label)
    const noteRole = (q: Quote) => {
      if (q.role === 'assistant') hints.add(`${q.label}: assistant context, not independent evidence of user actions or obligations`)
    }
    const verified: EvidenceCondition[] = []
    const gaps = new Map<string, EvidenceCondition>()
    const operands = new Map<string, Map<string, Quote>>()
    const denied = new Set<string>()
    for (const { condition, bases } of conditions) {
      for (const base of bases) base.forEach(noteRole)
      const complete = bases.filter(base => base.every(eligible))
      if (condition.supplied && !complete.length) {
        hints.add(`${condition.name}: request premise only; check the exact actor, role, place and event before treating it as history`)
      }
      if (condition.state === 'unknown' || condition.state === 'incomplete' || !complete.length) {
        gaps.set(condition.name, condition)
        continue
      }
      verified.push(condition)
      const labels = new Set(complete.map(base => base.map(q => q.label).join(' + ')))
      if (condition.supplied) labels.add('request premise (check scope)')
      const negative = condition.state === 'negative'
      hints.add(`${condition.name}: ${[...labels].join(', ')}${negative ? ' (explicit denial; check scope)' : ''}`)
      const choices = operands.get(condition.name) ?? new Map<string, Quote>()
      for (const q of complete.flat()) {
        if (negative) denied.add(q.label)
        else choices.set(q.label, q)
      }
      operands.set(condition.name, choices)
    }
    for (const condition of verified) gaps.delete(condition.name)
    const missing = [...gaps.values()].filter(gap => !answeredByResult(gap, verified))
    if (missing.length) hints.add(`unverified here: ${missing.map(gap => gap.name).join(', ')}`)
    const usable = (q: Quote) => eligible(q) && !denied.has(q.label)
    const independent = [...sets.values()].every(set => set.every(link => single.has(link.kind) || link.kind === 'joint'))
    const plan = operands.size >= 2 && independent ? arithmeticPremises(text) : undefined
    if (plan?.kind === 'remainder' && !operands.has('reported result')) {
      const inputs = [plan.left, plan.right].flatMap((role) => {
        const choices = operands.get(role)
        return choices?.size === 1 ? [...choices.values()] : []
      })
      if (inputs.length === 2 && inputs.every(usable)) {
        const check = calculation({ kind: 'compare', quotes: inputs }, text)
        if (check) hints.add(check.slice(2))
      }
    }
    for (const set of sets.values()) {
      if (incompatible(set)) continue
      for (const link of set) {
        link.quotes.forEach(noteRole)
        if (['add', 'average', 'split', 'interval', 'direct', 'supplement'].includes(link.kind) && !link.quotes.every(usable)) continue
        if (link.quotes.some(q => contested.has(q.label)) && !['counter', 'dispute', 'condition', 'requires'].includes(link.kind)) continue
        const detail = relationText(link)
        if (detail) hints.add(detail + (link.quotes.every(usable) ? calculation(link, text) : ''))
      }
    }
    if (alerts.size || hints.size) lines.push(`${name} — check: ${[...alerts, ...hints].slice(0, limit).join('; ')}`)
  }
  return lines
}

/** The pre-step read supplies dates; projection must confirm that every cited record is still readable. */
export interface EvidenceClocks {
  readonly corpus: readonly MemoryRecord[]
  readonly current: (records: readonly MemoryRecord[]) => boolean
}

/** A proposal is not evidence of dispatch. Only native messages in the final view may qualify it. */
export interface EvidenceNotice {
  readonly note: UserMessage
  readonly matches: (view: readonly Message[]) => boolean
}

/** Compare explicit response fields only. A tool can report status, not establish actual state or authority. */
function operationScope(args: string, result: string) {
  const object = (text: string): Record<string, unknown> => {
    if (!text.trimStart().startsWith('{')) return {}
    try {
      const data: unknown = JSON.parse(text)
      if (data && typeof data === 'object' && !Array.isArray(data)) return Object.fromEntries(Object.entries(data))
    } catch (_error) {
      // A free-text receipt provides no structured state to compare.
      return {}
    }
    return {}
  }
  const sent = object(args)
  const returned = object(result)
  const details: string[] = []
  if (typeof returned.status === 'string') {
    const status = returned.status.toLowerCase()
    if (['accepted', 'queued', 'pending', 'running'].includes(status)) details.push(`reports ${status}, completion unconfirmed`)
    if (['completed', 'succeeded', 'failed', 'cancelled'].includes(status)) details.push(`reports ${status}`)
  }
  if (returned.truncated === true || returned.partial === true || returned.hasMore === true) details.push('partial result')
  for (const key of ['target', 'path', 'instance', 'environment', 'version', 'revision']) {
    const a = sent[key]
    const b = returned[key]
    const literal = (value: unknown) => typeof value === 'string' ? !!value.trim() : Number.isSafeInteger(value)
    if (literal(a) && literal(b) && typeof a === typeof b) details.push(`${key} ${a === b ? 'matches' : 'differs from'} request`)
  }
  return details
}

/** Prepare references without copying arguments, tool output or model-generated interpretations.
 * @param session - Current session, never a source selected by the tool payload.
 * @param view - The ordinary projected messages, without the proposed notice.
 * @param events - Immutable prefix that produced the view.
 * @param groups - Complete, native call groups already verified by request history.
 * @param settings - Existing per-step limits; no additional selection budget.
 * @param work - Current work judgement, if still live.
 * @param clocks - Statement dates from the existing authorized read, never the storage timestamp.
 * @param recalls - Current grants for previously or newly selected excerpts.
 * @param lookups - Authorizations keyed by the original search invocation, including continuation pages.
 * @returns A bounded native notice, or nothing when there is no verified context to add.
 */
export function evidenceNotice(session: Session, view: readonly Message[], events: readonly SessionEvent[],
  groups: readonly { messages: readonly Message[]; step: number; lookup: boolean }[],
  settings: Pick<WorkSettings, 'maxRefs' | 'maxBytes'>, work?: WorkPlan, clocks?: EvidenceClocks,
  recalls?: ReadonlyMap<string, { selection?: EvidenceSelection | undefined; current: () => boolean }>,
  lookups?: ReadonlyMap<ToolCallId, EvidenceGrant>): EvidenceNotice | undefined {
  const lines = new Set<string>()
  const material = (messages: readonly Message[]) => messages.filter(m => m.role !== 'system' && m.role !== 'developer')
  const original = material(view)
  if (new Set(original.map(m => m.id)).size !== original.length) return undefined
  const results = view.filter(m => m.role === 'tool')
  const grants: (() => boolean)[] = []
  const deliveries: Delivery[] = []
  const origins = new Map<string, string>()
  const seen = new Map<number, string>()
  let addsContext = false
  const dated = view.find(m => m.source.kind === 'continuum-work' && m.source.summary === 'Source dates')
  const priorDates = new Set([...(dated ? messageText(dated.content) : '').matchAll(/^User event #(\d+)(?= |:)/gmu)].map(m => Number(m[1])))
  let refCount = 0
  const memory = view.filter(m => m.source.kind === 'continuum-memory')
  for (const [i, message] of memory.entries()) {
    const grant = recalls?.get(message.id)
    if (!grant?.selection || !isDeepStrictEqual(grant.selection.message, message) || !grant.current()) continue
    if (message.source.kind !== 'continuum-memory'
      || !isDeepStrictEqual(message.source.recordIds, grant.selection.rows.map(row => row.record.id))) continue
    const refs = recallReferences(session, events, grant.selection, messageText(message.content), String(i + 1),
      settings.maxRefs - refCount, origins, seen, priorDates)
    if (!refs) return undefined
    if (!refs.lines.length) continue
    refCount += refs.refs.size
    deliveries.push({ scope: `Recall ${i + 1}`, receipt: `recall:${message.id}`, batch: grant.selection, refs: refs.refs })
    grants.push(grant.current)
    addsContext ||= refs.addsContext
    for (const line of refs.lines) lines.add(line)
  }
  const positions = new Map<string, number>(results.map((m, i) => [m.id, i + 1]))
  const votes = !work?.shadow && work?.current() ? work.evidence : undefined
  const allowed = new Set(['result', 'condition', 'counter', 'requirement', 'finding', 'gap', 'risk', 'needsUpdate', 'repeat'])
  const labels = new Map<string, readonly string[]>()
  const plans = new Map(work?.groups.map(g => [JSON.stringify(g.ids), g]))
  for (const vote of votes ? [...work?.historyVotes ?? [], votes] : []) {
    if (vote.phase !== 'settled' || vote.labels?.length !== vote.groups.length) continue
    const keys = vote.groups.map(ids => JSON.stringify(ids))
    if (new Set(keys).size !== keys.length) continue
    const tags = vote.labels
    keys.forEach((key, i) => { if (plans.has(key)) labels.set(key, tags[i] ?? []) })
  }
  // A result is bound to the exact invocation, not another call with the same name or output.
  const pairs = new Map<string, SessionEvent<'tool/result'>>()
  if (positions.size) for (const event of events) if (event.type === 'tool/result' && positions.has(event.data.message.id)) {
    pairs.set(event.data.message.id, event)
  }
  for (const group of groups) {
    if (!group.lookup || !lookups) continue
    for (const m of group.messages) {
      if (m.role !== 'tool' || m.isError) continue
      const grant = lookups.get(m.toolCallId)
      const event = pairs.get(m.id)
      const position = positions.get(m.id)
      if (!position || !event || !isDeepStrictEqual(event.data.message, m) || !grant?.selection || !grant.current()
        || m.content.length !== 1 || m.content[0]?.type !== 'text' || m.content[0].text !== grant.result) continue
      const refs = recallReferences(session, events, grant.selection, grant.result, `S${position}`,
        settings.maxRefs - refCount, origins, seen, priorDates, event.seq)
      if (!refs) return undefined
      if (!refs.lines.length) continue
      refCount += refs.refs.size
      deliveries.push({ scope: `Search ${position}`, receipt: `call:${m.toolCallId}`, batch: grant.selection, refs: refs.refs })
      grants.push(grant.current)
      addsContext = true
      for (const line of refs.lines) lines.add(line)
    }
  }
  const recallLines = lines.size
  let reviewAction = false
  for (const group of groups) {
    if (group.lookup) continue
    const key = JSON.stringify(group.messages.map(m => m.id))
    const plan = votes ? plans.get(key) : undefined
    const tags = labels.get(key)
    const calls = group.messages[0]?.content.filter(b => b.type === 'tool-call') ?? []
    for (const m of group.messages) {
      if (m.role !== 'tool' || refCount >= settings.maxRefs) continue
      const event = pairs.get(m.id)
      const call = calls.find(b => b.id === m.toolCallId)
      if (!call || !event || !isDeepStrictEqual(event.data.message, m)) continue
      const failed = m.isError || plan?.failed
      const missing = plan?.requires?.some(id => !view.some(message => message.id === id))
      const hints = tags?.includes('exclude') || missing ? [] : tags?.filter(tag => allowed.has(tag) && (!failed || tag !== 'result'))
      const status = failed ? 'failed attempt' : 'returned; not proof of the intended effect'
      const details = !failed && m.content.length === 1 && m.content[0]?.type === 'text' ? operationScope(call.arguments, m.content[0].text) : []
      if (missing) details.push('prerequisite unavailable')
      if (plan?.uncertain) details.push('coverage uncertain')
      if (plan?.taskRole && ['change', 'check', 'delivery', 'workspace', 'difference'].includes(plan.taskRole)) {
        details.push(`operation: ${plan.taskRole}`)
      }
      if (details.length || hints?.length) reviewAction = true
      refCount++
      lines.add(`Tool result ${positions.get(m.id)}: step ${group.step}, event #${event.seq}, ${status}.`
        + (details.length ? ` ${details.join('; ')}.` : '') + (hints?.length ? ` Group hints: ${hints.join(', ')}.` : ''))
    }
  }
  const sources: MemoryRecord[] = []
  const humans = view.filter(m => m.source.kind === 'user')
  const input = humans.at(-1)
  const compareDates = deliveries.every(({ batch }) => !batch.collections?.length && !batch.corrections?.length
    && !batch.links.some(link => ['interval', 'dispute', 'counter', 'same', 'effective', 'requires'].includes(link.kind)))
  const timeline = chronology(input, compareDates)
  for (const { refs } of deliveries) for (const { row, date, label, role } of refs.values()) {
    if (role === 'user') timeline.index(row.record, row.excerpt, label, date)
  }
  const verified = new Set<string>(groups.filter(g => g.lookup).flatMap(g => g.messages.map(m => m.id)))
  const readbacks = clocks && input ? localReadbacks(session, view, input.id, settings.maxRefs, 'dates') : undefined
  const byReceipt = new Map(deliveries.map(item => [item.receipt, new Map(item.refs)]))
  const bound = new Map<string, Quote>()
  const binding = (row: MemoryCandidate, receipt: string): Quote | undefined => {
    if (!receipt.startsWith('message:')) {
      const quote = byReceipt.get(receipt)?.get(row.id)
      return quote && sameQuote(quote.row, row) ? quote : undefined
    }
    if (!clocks || !input || refCount >= settings.maxRefs) return
    const { record, excerptStart: start, excerptEnd: end } = row
    const ref = record.sourceRefs[0]
    const event = events[ref.eventSeq]
    const message = view.find(m => `message:${m.id}` === receipt)
    if (record.status !== 'active' || record.sourceRefs.length !== 1 || ref.sessionId !== session.id
      || event?.type !== 'user/message' || event.data.source.kind !== 'user' || event.data.id === input.id || !message
      || !isDeepStrictEqual(session.deriveEventMessage(event), event.data) || messageText(event.data.content) !== record.content
      || start < 0 || end <= start || end > record.content.length || record.content.slice(start, end) !== row.excerpt) return
    const read = readbacks?.get(ref.eventSeq)
    const human = humans.findIndex(m => m.id === message.id)
    const tool = positions.get(message.id)
    if (human >= 0 ? !isDeepStrictEqual(message, event.data) : (!tool || !verified.has(message.id)
      || read?.messageId !== message.id || !read.visible || read.visible.start > start || read.visible.end < end)) return
    const key = `${receipt}:${ref.eventSeq}`
    const prior = bound.get(key)
    if (prior) return sameQuote(row, prior.row) ? prior : undefined
    if (!clocks.corpus.some(entry => entry === record || isDeepStrictEqual(entry, record))) return
    const label = human >= 0 ? `U${human + 1}` : `T${tool}.${ref.eventSeq}`
    const date = verifiedStatementDate(record, ref)
    if (date && seen.has(ref.eventSeq) && seen.get(ref.eventSeq) !== date) return
    if (date) seen.set(ref.eventSeq, date)
    const quote: Quote = { row, label, date, role: 'user' }
    bound.set(key, quote)
    refCount++
    sources.push(record)
    timeline.index(record, row.excerpt, label, date)
    const location = human >= 0 ? `User message ${human + 1}` : `Tool result ${tool}, user quote`
    const calendar = date && !priorDates.has(ref.eventSeq) ? calendarHints(row.excerpt, date, start, end, record.content.length) : ''
    lines.add(`${label} ${location}: event #${ref.eventSeq} v${record.revision} [${start},${end})${date ? ` stated ${date}` : ''}`
      + calendar + structure(record, row.excerpt, start))
    return quote
  }
  for (const { batch, refs } of deliveries) {
    const used = new Set([...batch.links.flatMap(link => link.ids), ...batch.conditions?.flatMap(c => c.ids) ?? []])
    const ambiguous = new Set<string>()
    for (const { row, receipt } of batch.related ?? []) {
      if (!used.has(row.id) || ambiguous.has(row.id)) continue
      const quote = binding(row, receipt)
      const old = refs.get(row.id)
      if (old && !sameQuote(old.row, row)) {
        refs.delete(row.id)
        ambiguous.add(row.id)
      } else if (quote && !old) refs.set(row.id, quote)
    }
  }
  const goalLines = goalReferences(deliveries, input, settings.maxRefs)
  if (goalLines.length) addsContext = true
  for (const line of goalLines) lines.add(line)
  const existingClocks = new Map<string, string>()
  const otherVersions = new Map<string, string>()
  const relevantVersions = new Set(deliveries.flatMap(({ batch }) => batch.corrections?.flatMap(c =>
    [versionKey(c.from), versionKey(c.to)]) ?? []))
  if (clocks && input && refCount < settings.maxRefs) {
    const users = memorySources(session).users
    const direct = new Map(humans.slice(0, -1).map((m, i) => [m.id, { message: m, index: i + 1 }]))
    for (const record of clocks.corpus) {
      if (refCount >= settings.maxRefs) break
      const ref = record.sourceRefs[0]
      if (record.status !== 'active' || ref.sessionId !== session.id || !sourceGroup(record)) continue
      const event = users.get(ref.eventSeq)
      if (!event || event.data.source.kind !== 'user' || event.data.id === input.id) continue
      const user = direct.get(event.data.id)
      const read = readbacks?.get(ref.eventSeq)
      const tool = read && verified.has(read.messageId) ? positions.get(read.messageId) : undefined
      if (!user && !tool) continue
      if ((user && !isDeepStrictEqual(user.message, event.data)) || !isDeepStrictEqual(session.deriveEventMessage(event), event.data)
        || messageText(event.data.content) !== record.content) continue
      const date = verifiedStatementDate(record, ref)
      if (!date) continue
      const previous = seen.get(ref.eventSeq)
      if (previous && previous !== date) return undefined
      seen.set(ref.eventSeq, date)
      const span = user ? { start: 0, end: record.content.length } : read?.visible
      if (!span) continue
      const { start, end } = span
      const text = record.content.slice(start, end)
      if (!text || bound.has(`message:${user?.message.id ?? read?.messageId}:${ref.eventSeq}`)) continue
      const label = user ? `User message ${user.index}` : `Tool result ${tool}, user quote [${start},${end})`
      const source = `${ref.eventSeq}:${record.revision}`
      const same = origins.get(`${source}:${start}:${end}`)
      const first = origins.get(source)
      if (first) addsContext = true
      const key = user ? `U${user.index}` : `T${tool}.${ref.eventSeq}`
      const related = timeline.index(record, text, key, date)
      const linked = start === 0 && end === record.content.length && relevantVersions.has(versionKey(record))
      if (!first && !related && !linked) continue
      if (linked) otherVersions.set(versionKey(record), key)
      const dates = priorDates.has(ref.eventSeq) ? '' : calendarHints(text, date, start, end, record.content.length)
      const context = user ? '' : structure(record, text, start)
      const detail = same ? `repeats ${same}` : `stated ${date} (zone unknown)${dates}${first ? `; same source as ${first}` : ''}`
      const line = `${key} ${label}: event #${ref.eventSeq}, ${detail}${same ? '' : context}.`
      if (!first && !context && !dates && (priorDates.has(ref.eventSeq) || /^Session Date:/iu.test(text))) existingClocks.set(key, line)
      if (!lines.has(line)) refCount++
      lines.add(line)
      sources.push(record)
    }
  }
  const order = new Set([...timeline.lines(), ...revisionReferences(deliveries, otherVersions)])
  const mentioned = new Set([...order].flatMap(line => line.match(/\b[UT]\d+(?:\.\d+)?\b/gu) ?? []))
  for (const [key, line] of existingClocks) if (!mentioned.has(key)) lines.delete(line)
  for (const line of order) {
    lines.add(line)
    addsContext = true
  }
  if (!addsContext && recallLines) for (const line of [...lines].slice(0, recallLines)) lines.delete(line)
  if (!lines.size || (sources.length && !clocks?.current(sources))) return undefined
  const guide = []
  if (goalLines.length || order.size) {
    guide.push('Lead with the best-supported conclusion. Label reasonable inferences and keep estimates approximate.'
      + ' Resolve only gaps that could change the answer. Missing evidence is not proof of absence.')
    if (deliveries.some(d => d.batch.targets.some(t => t.purposes.includes('collection')))) {
      guide.push('Check distinct members and scope, not just the expected count. A subtotal is not a complete result.')
    }
  }
  if (order.size || deliveries.some(d => d.batch.links.some(link => link.kind === 'effective'))) {
    guide.push('For current state use the latest applicable value for the same subject and attribute, including indirect updates. '
      + 'For a past date use the value then in force. A later report alone does not establish a new event or correction.')
  }
  if (reviewAction || timeline.resources.size || deliveries.some(d => d.batch.targets.some(t => t.purposes.includes('preference')))) {
    guide.push('Use applicable prior resources or preferences; verify access and applicability before acting.'
      + ' A suggestion is not consent or a completed action.')
  }
  const text = ['Evidence references only. Check conditions before combining sources. Distinguish reports, assumptions and inferences.'
    + ' Repeated quotes are not independent evidence.', ...lines, ...guide].join('\n')
  if (Buffer.byteLength(text) > settings.maxBytes) return undefined
  const note = createUserMessage({ source: { kind: 'continuum-work', form: 'notice', summary },
    content: [{ type: 'text', text }] })
  const current = clocks?.current
  // A pre-step listener can insert a workspace instruction after preparation. Only accept an
  // extra native instruction from this step; every original message must still match in order.
  const preparedThrough = session.seq
  return { note, matches: (actual) => {
    const final = material(actual)
    if (final.length > original.length) {
      // oxlint-disable-next-line typescript/no-deprecated -- Check the committed instruction, never its source tag alone.
      const appended = session.snapshotEvents().slice(Number(preparedThrough))
      const instructions = appended.flatMap(event => event.type === 'user/message'
        && String(event.data.source.kind) === 'agent-instructions' ? [event.data] : [])
      const extra = new Set(instructions.map(m => m.id))
      if (!instructions.length || new Set(final.map(m => m.id)).size !== final.length
        || !isDeepStrictEqual(final.filter(m => extra.has(m.id)), instructions)
        || !isDeepStrictEqual(final.filter(m => !extra.has(m.id)), original)) return false
    } else if (!isDeepStrictEqual(final, original)) return false
    return grants.every(check => check()) && (!votes || work?.current() === true) && (!sources.length || current?.(sources) === true)
  } }
}
