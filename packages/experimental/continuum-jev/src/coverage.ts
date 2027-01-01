import type { ContinuumMemorySelector } from '@deepseek-ai/dsh-continuum'
import { evidenceKind, topicTerms } from './evidence-selection.ts'

type Assess = NonNullable<ContinuumMemorySelector['assessCoverage']>
type Evidence = Parameters<Assess>[1][number]

// Keep identity and relation words; a shared question frame alone is not an answer.
const framing = new Set(`a an and as are at be been before between by can could date did do does for from had has have how i in is it
me my of on or our please should that the this to was were what when where which who why with would you your name question answer
recommend suggest suggested recommended tell remind remember previously mentioned give suggestions advice many much originally
initially currently now`.split(/\s+/u))
const hypothetical = /\b(?:might|may buy|could|consider(?:ing)?|plan(?:ning| to)|would|estimate|possibly|if)\b|考虑|打算|计划|预计/iu
const intent = /\b(?:want|intend|wish|hope) to\b/iu
const denied = /\b(?:not|never|avoid|cannot|dislike)\b|n['’]t\b|没有|避免|不要|从未/iu

function attribute(item: Evidence, personal: boolean, preference: boolean, history: boolean) {
  const all = topicTerms(item.excerpt)
  if (item.role === 'assistant') return {
    words: all,
    direct: history || !personal,
    note: 'Historical assistant statement, not confirmation of a user action.',
  }
  if (item.role !== 'user') return { words: all, direct: !personal && !history, note: '' }
  const parts = clauses(item.excerpt)
  const planned = (part: string) => hypothetical.test(part) || intent.test(part) || /\b(?:will|shall|going to)\b|将要/iu.test(part)
  const negative = parts.some(part => denied.test(part))
  const proposed = parts.some(planned)
  if (preference) return {
    words: all,
    direct: true,
    note: negative ? 'Check the stated exclusion before recommending.'
      : proposed ? 'Use a planned change as a recommendation constraint, not as completed ownership.'
        : 'Apply the stated constraint to the recommendation.',
  }
  const facts = parts.filter(part => !planned(part) && !denied.test(part))
  const words = topicTerms(facts.join(' '))
  const mixed = facts.length > 0 && facts.length < parts.length
  const note = mixed ? 'Separate stated facts from plans or negations in other clauses.'
    : proposed ? 'Possible or planned, not necessarily completed.' : negative ? 'Check the scope of the negation.' : ''
  return { words, direct: !history && facts.length > 0, note }
}

function subjects(text: string): string[] {
  return [...topicTerms(text)].filter(term => !framing.has(term))
}

function body(text: string): string {
  return text.replace(/^\s*(?:current|session) date:[^\n]*\n/iu, '').replace(/^question:\s*/iu, '').replace(/\s*answer:\s*$/iu, '').trim()
}

// Require a naming relation in the subject's own clause, not a name elsewhere in the record.
function checkName(subject: string, evidence: readonly Evidence[]): ReturnType<Assess> {
  const names = new Set<string>()
  const supporting = new Set<string>()
  const target = subject.toLowerCase().trim()
  const blocked: string[] = []
  for (const item of evidence) {
    if (item.role !== 'user') continue
    let other = false
    for (const claim of clauses(item.excerpt.toLowerCase())) {
      if (denied.test(claim) || hypothetical.test(claim) || intent.test(claim)) continue
      const pair = /^(?:my|our) (.+?)(?:['’]s name is| is (?:named|called)) ([\p{L}\p{M}'’-]+(?: [\p{L}\p{M}'’-]+)*)$/u.exec(claim)
      if (pair?.[1] === target && pair[2]) {
        names.add(pair[2])
        supporting.add(item.id)
      } else if (pair?.[1] && !pair[1].split(' ').includes(target.split(' ').at(-1) ?? target)) other = true
    }
    if (other && !supporting.has(item.id)) blocked.push(item.id)
  }
  const order = [...new Set([...supporting, ...evidence.map(item => item.id)])]
  const notes = new Map<string, string>()
  if (names.size !== 1 && order[0]) notes.set(order[0], names.size > 1
    ? 'The names conflict. Verify the subject and effective time before choosing a name.'
    : 'The requested name is not established by these excerpts alone.')
  return { order, notes, missing: names.size === 1 ? [] : subjects(target), ...(blocked.length ? { blocked } : {}) }
}

// A date on its own, or a place in a neighbouring statement, cannot establish a duration at that place.
const residence = /\b(?:liv(?:e|ed|ing)|resid(?:e|ed|ing)|mov(?:e|ed|ing)|apartment|flat|house|home|studio|residence)\b|住|搬家/iu
const months = /\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\b/iu
const timeUnit = /\b(?:\d{4}|since|days?|weeks?|months?|years?|today|yesterday)\b|[年月日周天]/iu
const resident = /\b([\p{L}]+)(?:['’](?:ve|m|re))? (?:have |has |had |been |just |recently )*(?:liv|resid|mov|rent)/iu
const namedPlace = /\b(in|at|near|to) (\p{Lu}[\p{L}'’-]*(?: \p{Lu}[\p{L}'’-]*){0,4})(?!\p{L})/gu
const localResidence = /我在([\p{Script=Han}]{2,10}?)(?:的(?:公寓|房子|家)|居住|住)/u

function clauses(text: string): string[] {
  return body(text).split(/[.!?;。！？；\n]+|,\s+|\s+(?:but|whereas|while|and (?=(?:I|we|they|he|she|my|our)\b))\s+|，|但是|不过/iu)
    .map(part => part.trim()).filter(Boolean)
}

function residenceDuration(question: string, evidence: readonly Evidence[]): ReturnType<Assess> | undefined {
  if (!residence.test(question) || !/\bhow (?:long|many (?:days|weeks|months|years))\b|多久|多少[年月天]/iu.test(question)) return undefined
  const subject = /\b(?:have|did|do|was|has) (I|we|[A-Z][\p{L}'’-]*)\b/u.exec(question)?.[1]
  const requested = /\b(in|at|near) (\p{Lu}[\p{L}'’-]*(?: \p{Lu}[\p{L}'’-]*){0,4})[?.!]*$/u.exec(question)
  const place = requested?.[2] ?? localResidence.exec(question)?.[1]
  if (!place || (!subject && !question.includes('我')) || months.test(place) || timeUnit.test(place)) return undefined
  const target = place.toLowerCase()
  const supporting = new Set<string>()
  const blocked: string[] = []
  const notes = new Map<string, string>()
  for (const item of evidence) {
    const facts = clauses(item.excerpt).filter(clause => residence.test(clause) && (timeUnit.test(clause) || months.test(clause)))
    if (!facts.length) continue
    const matches = facts.some((fact) => {
      if (item.role !== 'user' || hypothetical.test(fact) || denied.test(fact) || intent.test(fact)) return false
      if (!subject) return (localResidence.exec(fact)?.[1] ?? /我住在([\p{Script=Han}]{2,10}?)了/u.exec(fact)?.[1]) === target
      const actor = resident.exec(fact)?.[1]?.toLowerCase()
      const owns = /^(?:I|we)$/iu.test(subject)
        ? actor === 'i' || actor === 'we' || /\b(?:my|our) (?:recent )?move\b/iu.test(fact)
        : actor === subject.toLowerCase()
      const locations = [...fact.matchAll(namedPlace)].filter(match => match[2] && !months.test(match[2]))
      const [location] = locations
      return owns && locations.length === 1 && location?.[2]?.toLowerCase() === target
        && (location[1] === 'near') === (requested?.[1] === 'near')
    })
    if (matches) supporting.add(item.id)
    else blocked.push(item.id)
  }
  const order = [...new Set([...supporting, ...evidence.map(item => item.id)])]
  const advice = supporting.size ? undefined
    : 'No stated time here is linked to both the requested resident and location. Do not infer a duration from a different move.'
  return { order, notes, missing: supporting.size ? [] : [target], ...(blocked.length ? { blocked } : {}), ...(advice ? { advice } : {}) }
}

// Day arithmetic deliberately ignores clock and timezone; verify the day instead of accepting date rollover.
const dayMs = 86_400_000
/** Parse a local calendar day, rejecting impossible dates rather than rolling them forward.
 * @param text - ISO day, optionally followed by a statement time.
 * @returns UTC midnight used for calendar comparisons, not a claimed time zone.
 */
export function day(text: string | undefined): number | undefined {
  const iso = text?.match(/^\d{4}[-/]\d{2}[-/]\d{2}(?=$|[ T])/u)?.[0].replaceAll('/', '-')
  if (!iso) return undefined
  const value = Date.parse(`${iso}T00:00:00Z`)
  return Number.isFinite(value) && new Date(value).toISOString().startsWith(iso) ? value : undefined
}

function elapsed(query: string, evidence: readonly Evidence[]): ReturnType<Assess> | undefined {
  const task = /^how many days (?:have |had )?(?:passed )?since (i|we) (.+?)\??$/iu.exec(body(query))
  const subject = task?.[2]?.toLowerCase()
  if (!task?.[1] || !subject) return undefined
  const asked = day(/^current date:\s*(.+)/imu.exec(query)?.[1])
  const order = evidence.map(item => item.id)
  const notes = new Map<string, string>()
  const events = new Map<number, string>()
  let ambiguous = false
  for (const item of evidence) {
    if (item.role !== 'user') continue
    const source = day(item.date)
    for (const sentence of body(item.excerpt).toLowerCase().split(/[.!?\n]/u)) {
      const prefix = `${task[1].toLowerCase()} ${subject} `
      if (!sentence.trim().startsWith(prefix)) continue
      const time = sentence.trim().slice(prefix.length)
      const absolute = day(time.replace(/^on /u, ''))
      const daysAgo = /^(\d+) days? ago$/u.exec(time)?.[1]
      const offset = daysAgo ? Number(daysAgo) : time === 'today' ? 0 : time === 'yesterday' ? 1 : undefined
      const date = absolute ?? (offset !== undefined && source !== undefined ? source - dayMs * offset : undefined)
      if (asked === undefined || date === undefined || date > asked || date < 0 || (source !== undefined && source > asked)) {
        ambiguous = true
      } else events.set(date, item.id)
    }
  }
  if (asked !== undefined && !ambiguous && events.size === 1) {
    const event = events.entries().next()
    if (event.done) return undefined
    const [date, id] = event.value
    const iso = (value: number) => new Date(value).toISOString().slice(0, 10)
    notes.set(id, `Event date: ${iso(date)}; question date: ${iso(asked)}. Check the interval before answering.`)
    return { order: [id, ...order.filter(key => key !== id)], missing: [], notes }
  }
  if (order[0]) notes.set(order[0], 'The excerpts do not identify a unique event date before the question.')
  return { order, missing: [subject], notes }
}

// A price on one side supports a comparison, but cannot supply the amount on the other side.
function savingsGap(question: string, evidence: readonly Evidence[], uncovered: Set<string>): string | undefined {
  const money = /(?:\p{Sc}\s*\d|\d\s*(?:dollars?|euros?|pounds?|USD|EUR|GBP)\b)/iu
  if (money.test(question) || /\b(?:estimate|roughly|approximately|assume|typical|ballpark)\b/iu.test(question)) return undefined
  const comparison = /^how much(?: money)? (?:do|did|will|would|can|could) (?:i|we) save by /iu
  if (!comparison.test(question)) return undefined
  const match = /^(.+?) (?:instead of|rather than|versus) (.+?)\??$/iu.exec(question.replace(comparison, ''))
  if (!match?.[1] || !match[2]) return undefined
  const option = (text: string) => text.toLowerCase().replace(/^(?:taking|using|choosing|buying|switching to) /u, '')
    .replace(/^(?:a|an|the|my|our) /u, '').split(/\s+(?:from|to|for|on|at|in)\s+/u)[0]?.trim()
  const first = option(match[1])
  const second = option(match[2])
  if (!first || !second || first === second || ![first, second].every(v => /^[\p{L}-]+(?: [\p{L}-]+){0,3}$/u.test(v))) return undefined
  const priced = evidence.flatMap(item => item.role === 'user' ? clauses(item.excerpt.toLowerCase()) : [])
    .filter(part => money.test(part) && !denied.test(part))
  const missing = [first, second].filter(side => !priced.some((part) => {
    const words = ` ${part.replace(/[^\p{L}-]+/gu, ' ')} `
    return words.includes(` ${side} `) && !words.includes(` ${side === first ? second : first} `)
  }))
  if (!missing.length) return undefined
  for (const side of missing) uncovered.add(side)
  const target = missing.length === 2 ? 'both options' : missing[0] === first ? 'the first option' : 'the second option'
  return `Check the price for ${target}. These excerpts do not establish it for the user. `
    + 'If only a general estimate from an earlier assistant is available, state that the savings cannot be determined and name the missing price.'
}

// Bind stated prices to explicitly named items. The answering model performs the arithmetic.
function itemTotal(query: string, evidence: readonly Evidence[]): ReturnType<Assess> | undefined {
  const list =
    /^(?:how much did (?:i|we) (?:spend|pay)(?: in total)? (?:on|for)|what (?:was|is) the total cost of) (.+?)\??$/iu.exec(query)?.[1]
  if (!list || !/\band\b/iu.test(list)) return undefined
  const items = list.toLowerCase().split(/,\s*(?:and\s+)?|\s+and\s+/u).map(part => part.replace(/^(?:a|an|the|my) /u, '').trim())
  if (new Set(items).size !== items.length || items.some(part => !part)) return undefined
  const values = new Map<string, { id: string; currency: string; amount: string; product: string }>()
  const uncertain = new Set<string>()
  const seen = new Set<string>()
  for (const item of evidence) {
    if (item.role !== 'user') continue
    const text = body(item.excerpt).toLowerCase()
    const signature = JSON.stringify([text, item.date])
    if (seen.has(signature)) continue
    seen.add(signature)
    for (const sentence of text.split(/(?:[.!]\s+|\n+)/u)) {
      const price = /^(?:i|we) (?:paid|spent) ([$£€])(\d+(?:\.\d{1,2})?) (?:for|on) (?:a |an |the |my )?(.+?)\.?$/u.exec(sentence.trim())
      const [, currency, amount, product] = price ?? []
      if (!currency || !amount || !product || !items.includes(product)) {
        if (/[$£€]/u.test(sentence)) for (const key of items) if (sentence.includes(key)) uncertain.add(key)
        continue
      }
      if (values.has(product)) uncertain.add(product)
      values.set(product, { id: item.id, currency, amount, product })
    }
  }
  const currencies = new Set([...values.values()].map(value => value.currency))
  const missing = items.filter(key => !values.has(key) || uncertain.has(key) || currencies.size !== 1)
  const prices = items.flatMap(key => values.get(key) ?? [])
  const order = [...new Set([...prices.map(price => price.id), ...evidence.map(item => item.id)])]
  const notes = new Map<string, string>()
  const first = order[0]
  if (first) {
    const currency = prices[0]?.currency
    if (missing.length || !currency) notes.set(first, 'The excerpts do not establish a separate price in the same currency for each item.')
    else {
      const items = prices.map(price => `${price.product}: ${price.currency}${price.amount}`)
      notes.set(first, `Listed purchases: ${items.join('; ')}.`)
    }
  }
  return { order, notes, missing }
}

// A repeated clause can occur inside two longer excerpts. Keep both sources: matching words
// are a reason to check identity, not proof that two separate charges are the same event.
function spendingNotes(evidence: readonly Evidence[], notes: Map<string, string>): void {
  const mentions = new Map<string, string>()
  for (const item of evidence) {
    if (item.role !== 'user') continue
    const text = body(item.excerpt).toLowerCase()
    const warnings: string[] = []
    if (/\b(?:refund(?:ed)?|reimbursed|returned|correction|cancelled)\b|退款|退货|报销|更正/iu.test(text)) {
      warnings.push('Match the correction or refund to its original charge before calculating the requested amount.')
    }
    for (const clause of text.split(/[.!?。！？;；\n]+(?=\s|$)/u)) {
      const action = clause.match(/\b(?:got|bought|spent|paid|purchased|ordered|replaced)\b.+|(?:支付了|买了|花了).+/u)?.[0]
      if (!action || !/(?:\p{Sc}\s*\d|\d\s*(?:元|dollars?|euros?|pounds?))/u.test(action)) continue
      const key = action.trim().replace(/\s+/gu, ' ')
      const prior = mentions.get(key)
      if (prior && prior !== item.id) {
        warnings.push('Repeated description: count the same purchase only once. Check dates and separate transactions.')
        break
      }
      mentions.set(key, item.id)
    }
    if (warnings.length) notes.set(item.id, [notes.get(item.id), ...warnings].filter(Boolean).join(' '))
  }
}

/**
 * Assess only the supplied excerpts. A lookup hint describes a gap here, not absence from the source history.
 * @param query - Original user question, optionally preceded by a current date.
 * @param evidence - Distinct records authorized and selected by the caller.
 * @returns An ordering of existing IDs, short search hints and annotations tied to these exact excerpts.
 */
export const assessCoverage: Assess = (query, evidence) => {
  const question = body(query)
  const calculation = residenceDuration(question, evidence) ?? elapsed(query, evidence) ?? itemTotal(question, evidence)
  if (calculation) return calculation
  const named = /\bname of (?:my|our) (.+?)\??$/iu.exec(question)?.[1]
  if (named) return checkName(named, evidence)
  const needs = subjects(question)
  const uncovered = new Set(needs)
  const notes = new Map<string, string>()
  const order: string[] = []
  const history = /\b(?:you (?:said|mentioned|suggested|recommended|provided|wrote)|did you|your (?:answer|list|response))\b/iu.test(query)
    || /你(?:说过|推荐过|提到)/u.test(query)
  const kind = evidenceKind(question)
  const preference = !history && kind === 'preference'
  const personal = preference || /\b(?:I|me|my|we|our)\b|我/iu.test(query)
  const initial = /\b(?:originally|initially|at first)\b|最初|起初/iu.test(question)
  const latest = /\b(?:now|currently|latest|current)\b|现在|目前|最新/iu.test(question)
  const counting = kind === 'count' || kind === 'spending' || /\b(?:in total|altogether)\b|总共|合计/iu.test(question)
  const pool = evidence.map(item => ({ item, ...attribute(item, personal, preference, history) }))
  // Prefer an explicit event date, not the upload order. Keep contradictory versions for comparison.
  if (initial !== latest) {
    const direction = initial ? 1 : -1
    const eventDay = (row: typeof pool[number]) => {
      const stated = body(row.item.excerpt).match(/\b\d{4}[-/]\d{2}[-/]\d{2}\b/gu)
      return stated ? (stated.length === 1 ? day(stated[0]) : undefined) : day(row.item.date)
    }
    if (pool.every(row => eventDay(row) !== undefined)) pool.sort((a, b) => direction * ((eventDay(a) ?? 0) - (eventDay(b) ?? 0)))
  }
  while (pool.length) {
    const gain = (row: typeof pool[number]) => row.direct ? needs.filter(term => uncovered.has(term) && row.words.has(term)).length : 0
    const best = pool.reduce((a, b) => gain(b) > gain(a) ? b : a)
    pool.splice(pool.indexOf(best), 1)
    order.push(best.item.id)
    if (best.note) notes.set(best.item.id, best.note)
    if (best.direct) for (const term of best.words) uncovered.delete(term)
  }
  if (kind === 'spending') spendingNotes(evidence, notes)
  let advice = history ? undefined : savingsGap(question, evidence, uncovered)
  if (kind === 'count' && !history) {
    const seen = new Set<string>()
    const repeated = new Set<string>()
    for (const item of evidence) {
      if (item.role !== 'user') continue
      const signature = JSON.stringify([item.date, body(item.excerpt).replace(/\s+/gu, ' ').toLowerCase()])
      if (seen.has(signature)) {
        repeated.add(item.id)
        notes.set(item.id, 'Repeated wording. Verify event identity before adding this mention to the count.')
      }
      seen.add(signature)
    }
    order.sort((a, b) => Number(repeated.has(a)) - Number(repeated.has(b)))
    if (seen.size) {
      advice = 'Give the supported count and its scope. If an inclusion is ambiguous, give conditional counts and state the assumption.'
    }
  }
  const first = order[0]
  if (counting) for (const need of needs) uncovered.add(need)
  if (first) {
    const caution = kind === 'spending' ? 'Count distinct purchases, not mentions. Verify the period and adjustments before summing.'
      : counting ? 'Check distinct events, duplicates and cumulative values; the excerpt count is not a total.'
        : uncovered.size ? 'A requested detail is not established by these excerpts alone.' : ''
    const version = initial !== latest
      ? `Compare ${initial ? 'initial' : 'current'} facts; statement dates need not match effective dates.` : ''
    const note = [notes.get(first), caution, version].filter(Boolean).join(' ')
    if (note) notes.set(first, note)
  }
  return { order, missing: [...uncovered], notes, ...(preference ? { preference: true } : {}), ...(advice ? { advice } : {}) }
}
