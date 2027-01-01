import { answeredByResult, type EvidenceCondition } from './evidence-group.ts'
import { assistantQuestionSeq, recoverAssistantExcerpt, canReadAssistantExcerpt, admittedSpeaker } from './source-excerpt.ts'
import { personalContext, studyPeriods } from './personal-context.ts'
import { verifiedStatementDate } from './conflict-cutoff.ts'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ContinuumMemoryContextConfig, ContinuumMemorySelector, MemoryAnnotation, MemoryTarget } from './context.ts'
import type { MemoryId, MemoryRecord } from './records.ts'
import { durationPeer, evidenceMatches, evidenceSpan, evidenceTerms, rankEvidence, searchSubject } from './evidence-recall.ts'
import {
  budgetMemoryWorkingSetWithDrops, rankedMemoryCandidate, renderMemoryWorkingSet, type MemoryBudgetOutcome, type MemoryCandidate,
} from './retrieval.ts'

type Assess = NonNullable<ContinuumMemorySelector['assessCoverage']>

// A comparative goal can ask for an ordering rather than a remainder. Do not invent an operand.
const remainder = new RegExp(
  String.raw`\b(?:shortfall|remaining|how (?:much|many) more|still need|remainder|`
  + String.raw`how (?:much|many) (?:\w+ ){0,4}do (?:I|we) need to (?:earn|collect|accumulate|save|gain))\b|还差|还需|剩余`, 'iu',
)

const proportional = /\b(?:cash\s*back|rebate|commission|discount|tip|sales tax|interest|percentage of)\b|返现|佣金|折扣|利息|小费/iu
const rate = /\d+(?:[.,]\d+)?\s*(?:[%％]|percent\b)|百分之\d+/giu
const baseAmount = /[$€£¥]\s*\d|\d\s*(?:dollars?|euros?|pounds?|元)\b|(?:\b(?:spent|paid|purchase of|bill of)|花了|消费)\s*\d/iu
const proceeds = /(?:earned|received|got|saved|paid)\s+[$€£]?\d[\d.,]*\s+(?:in\s+)?(?:cash\s*back|commission|interest|tax|tip|rebate)\b/iu
const stated = /(?:cash\s*back|commission|rebate|interest|discount|tip|返现|佣金|利息)\s*(?:amount )?(?:is |was |of |为)?[$€£¥]?\d/iu
const target = new RegExp(
  String.raw`(?:\b(?:target|goal|quota|reach|towards?|out of|need (?:a )?total of|requires? (?:a )?total of)\b|目标|达到)`
  + String.raw`[^\d\n.]{0,28}\d[\d,.]*|\d[\d.,]*\s*(?:\w+ )?(?:target|goal|quota)\b`, 'iu',
)
const current = /(?:\b(?:have|earned|already|currently|balance|saved|collected|accumulated|total|now)\b|已有|目前|已获得)[^\d\n.]{0,22}\d/iu

/** Locate complementary operands, not the result of an operation or the truth of a quote.
 * @param query - Original task, including any operands supplied in the question.
 * @returns An operand check for supported arithmetic requests, otherwise no extra check.
 */
export function arithmeticPremises(query: string) {
  const subject = searchSubject(query)
  if (proportional.test(subject) && /\b(?:how much|amount|calculate|total)\b|多少|计算|总额/iu.test(subject)) {
    return { kind: 'proportional' as const, left: 'eligible amount', right: 'applicable rate', scope: scopeLimit, inspect(text: string) {
      const plain = text.replace(rate, '')
      return { left: baseAmount.test(plain), right: !!text.match(rate), result: proceeds.test(plain) || stated.test(plain),
        perUnit: price.test(plain) && baseAmount.test(plain), quantity: quantity.test(plain) }
    } }
  }
  if (remainder.test(subject)) {
    return { kind: 'remainder' as const, left: 'current amount', right: 'target amount', inspect(text: string) {
      const plain = text.replace(/\b\d{1,4}[-/]\d{1,2}(?:[-/]\d{1,4})?\b/gu, '')
      return { left: current.test(plain.replace(target, '')), right: target.test(plain), perUnit: false, quantity: false,
        result: /\d[\d.,]*\s*(?:\w+ )?(?:remaining|short|left|more)\b|(?:still need|还差|剩余)\s*\d/iu.test(plain) }
    } }
  }
  if (age.test(subject) && /\b(?:me|my|I)\b|我/iu.test(subject)) {
    const moving = /\b(?:moved?|relocated?|settled?)\b|搬|定居/iu.test(subject)
    const birth = /\b(?:born|birth)\b|出生/iu.test(subject)
    if (!moving && !birth && !/\b(?:difference|older|younger)\b|相差|年龄差/iu.test(subject)) return undefined
    const names = [...subject.matchAll(/\b[A-Z][a-z]+\b/gu)].filter(m => m.index > 0).map(m => m[0])
    const named = (line: string) => !names.length || line.split(/[^\p{L}]+/u).some(word => names.includes(word))
    return { kind: 'age' as const, left: moving ? 'age' : 'first person’s age',
      right: moving ? 'move date or duration' : 'other person’s age',
      inspect(text: string, fromRequest = false) {
        const clauses = searchSubject(text).split(/(?<=[。！？!?])|(?<=\.)\s+|\n/gu)
        let left = false
        let right = false
        let result = false
        let previous = ''
        for (const sentence of clauses) {
          // A later independent intention cannot negate a stated age. A preceding condition still governs its whole sentence.
          const line = sentence.split(laterIntention)[0] ?? ''
          if (planned.test(line) || negative.test(line) || (!fromRequest && /[?？]$/u.test(line))) {
            previous = sentence
            continue
          }
          const mine = personalAge.test(line)
          left ||= mine
          if (moving) {
            right ||= moveTime.test(line)
            result ||= mine && /\bwhen I (?:moved|relocated|settled)\b|搬家时|定居时/iu.test(line)
          } else {
            const pronoun = /\b(?:he|she|they)(?:['’]s| is| was| turned| are)|[他她]/iu.test(line)
            const other = ageValue.test(line.replace(personalAge, ''))
            right ||= other && (named(line) || (pronoun && named(previous)))
            result ||= birth && mine && named(line) && /\bwhen .{1,50}\bborn\b|出生时/iu.test(line)
          }
          previous = line
        }
        return { left, right, result, perUnit: false, quantity: false }
      } }
  }
  return undefined
}

const planned = /\b(?:plan(?:ned|ning)?|intend|hope to|want to|will|might|tomorrow|would|if|suppose|going to)\b|['’]ll\b|计划|打算|明天|如果|准备/iu
const negative = /\b(?:never|did not|have not|no longer|none|no such)\b|n['’]t\b|没有|从未|并未|不再/iu
const temporal = /\b(?:\d{1,4}[-/]\d{1,2}(?:[-/]\d{1,4})?|yesterday|today|\d+ (?:days?|weeks?|years?) ago)\b|昨天|今天|\d+月\d+日/giu
const age = /\b(?:age|ages|older|younger|how old)\b|年龄|年纪|几岁|多大/iu
const laterIntention = /[,，;；]\s*(?=(?:(?:and|but|so) )?I\b[^,，;；]*(?:will|want to|if|hope to|plan to|would|might))/iu
const ageNumber = String.raw`(?:just |now |already )*\d{1,3}\b(?!\s*(?:days?|weeks?|months?|years? ago|%))`
const ageValue = new RegExp(
  String.raw`(?:\b(?:turned|aged?|am|is|was|now)|['’][ms])\s*(?:is )?${ageNumber}|\d{1,3}\s*(?:years? old|岁)`, 'iu',
)
const personalAge = new RegExp(
  String.raw`\b(?:I(?:['’]m| am| was| (?:just )?turned)|my age(?: is)?|mine is)\s*(?:an? (?=\d+-year-old))?${ageNumber}`
  + String.raw`|我(?:的)?(?:年龄|今年)?(?:是)?\d{1,3}岁`, 'iu',
)
const moveTime = new RegExp(
  String.raw`\bI(?:['’]ve| have)? (?:\w+ ){0,2}(?:moved|settled|relocated|lived|been living)\b[^.?!\n]*`
  + String.raw`\b(?:(?:in|since|during) (?:\w+ )?\d{4}|last year|(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|`
  + String.raw`eleven|twelve|twenty) (?:years?|months?|weeks?))\b|我[^。！？]*(?:居住|住了|定居|搬)[^。？！]*[\d一二三四五六七八九十]+(?:年|个月)`, 'iu',
)
const elapsed = /\b\d+\s+(?:days?|weeks?|months?|years?)\s+(?:apart|between|later|earlier|after|before)\b|相隔\s*\d/iu
const scopeLimit = /\b(?:only|eligible|excluding|except|unless|minimum|up to|subject to|first purchase)\b|仅限|满额|不含|首次/iu
const price = /\b(?:per (?:unit|item|piece)|unit price|each)\b|单价|每[个件]/iu
const quantity = new RegExp(
  String.raw`(?:\b(?:bought|ordered|paid for|purchased|quantity(?: of)?|count(?: of)?)|买了|购买|数量)\s*(?:\d+|`
  + String.raw`one\b|two\b|three\b|four\b|five\b|six\b|seven\b|eight\b|nine\b|ten\b)|\d+\s*(?:个|件|份)`,
  'iu',
)
const interval = /\b(?:between|before|after|earlier|later|since|until|first)\b|之间|先后|相隔|之前|之后/iu

/** Identify supporting original ranges independently for every required input, never by the number of matches. */
function conditions(goal: MemoryTarget, target: number, rows: readonly MemoryAnnotation[], shown: readonly MemoryCandidate[],
  incomplete: boolean): EvidenceCondition[] {
  const query = searchSubject(goal.text)
  const plan = arithmeticPremises(query)
  const contested = new Set(rows.flatMap(r => ['counter', 'dispute'].includes(r.kind) ? r.ids : []))
  const usable = rows.filter(row => !['background', 'undetermined', 'dispute', 'counter'].includes(row.kind)
    && row.ids.every(id => !contested.has(id)))
  const supports = new Set(usable.flatMap(row => row.ids))
  const sources = shown.filter(row => supports.has(row.id)).flatMap(row => searchSubject(row.excerpt)
    .split(/(?<=[。！？!?])|(?<=\.)\s+|\n/gu).map(text => ({ text: text.trim(), id: String(row.id) })))
  const statements = sources.filter(row => row.text && !planned.test(row.text) && !/[?？]$/u.test(row.text))
  const facts = statements.filter(row => !negative.test(row.text))
  const confirmed = (kind: string) => usable.some(row => row.kind === kind)
  const result: EvidenceCondition[] = []
  const add = (name: string, evidence: readonly { id: string }[], supplied = false, denied = false) => {
    const ids = [...new Set(evidence.map(row => row.id))]
    const state = denied ? 'negative' : supplied || ids.length ? 'supported' : incomplete ? 'incomplete' : 'unknown'
    const bases = ids.flatMap((id) => {
      const required = new Set([id])
      for (const member of required) for (const link of usable) {
        if (link.kind === 'requires' && link.ids[0] === member && link.ids[1]) required.add(link.ids[1])
      }
      const groups = usable.filter(link => link.ids.includes(id) && (link.kind.startsWith('joint_')
        || ['interval', 'compare', 'add', 'split', 'response'].includes(link.kind)))
      if (!groups.length || usable.some(link => link.kind === 'direct' && link.ids[0] === id)) return [[...required]]
      return groups.map(link => [...new Set([...required, ...link.ids])])
    })
    const distinct = [...new Map(bases.map(basis => [JSON.stringify(basis.toSorted()), basis])).values()]
    result.push({ target, name, state, supplied, ids: [...new Set(distinct.flat())],
      ...(distinct.some(group => group.length > 1) ? { bases: distinct } : {}) })
  }
  if (plan) {
    const ages = plan.kind === 'age'
    const inputs = ages ? shown.filter(row => supports.has(row.id)).map(row => ({ id: String(row.id),
      text: row.excerpt })) : facts
    const checks = inputs.map(row => ({ ...row, roles: plan.inspect(row.text) }))
    const reported = checks.filter(row => row.roles.result)
    if (reported.length) add('reported result', reported)
    else {
      const given = plan.kind === 'age' ? plan.inspect(query, true) : plan.inspect(query)
      for (const role of ['left', 'right'] as const) add(plan[role], checks.filter(row => row.roles[role]), given[role])
      if (plan.kind === 'proportional') {
        const amounts = new Set(checks.filter(row => row.roles.left).map(row => row.id))
        const restricted = checks.filter(row => plan.scope.test(row.text) && (row.roles.right || !row.roles.left))
        if (restricted.some(row => !usable.some(link => link.kind === 'matches' && link.ids[0] === row.id
          && link.ids[1] && amounts.has(link.ids[1])))) add('rule applicability', [])
      }
      if (!ages && (price.test(query) || facts.some(row => price.test(row.text)))) {
        add('unit price', facts.filter(row => price.test(row.text) && baseAmount.test(row.text)), price.test(query) && baseAmount.test(query))
        add('quantity', facts.filter(row => quantity.test(row.text)), quantity.test(query))
      }
    }
  }
  if (!plan && age.test(query)) {
    const ages = facts.filter(row => ageValue.test(row.text))
    if (/\b(?:moved?|relocated?|settled?)\b|搬|定居/iu.test(query)) {
      add('age', ages, ageValue.test(query))
      add('move date or duration', facts.filter(row => /\b(?:moved|settled|relocated|lived)\b|居住|定居|搬/iu.test(row.text)
        && /\d/u.test(row.text)))
    } else if (goal.purposes.includes('compare') || /\b(?:difference|older|younger)\b|相差|年龄差/iu.test(query)) {
      const names = [...query.matchAll(/\b[A-Z][a-z]{1,}\b/gu)].filter(m => m.index > 0).map(m => m[0])
      const mine = ages.filter(row => /\b(?:I(?:['’]m| am| was| just turned| turned)|my age|mine)\b|我(?:的)?(?:年龄|今年)/iu.test(row.text))
      const others = ages.filter(row => names.some(name => row.text.includes(name)) || (!names.length && !mine.includes(row)))
      if (/\b(?:me|my|I)\b|我/iu.test(query)) {
        add('first person’s age', mine)
        add('other person’s age', others)
      } else if (names.length >= 2) {
        for (const [index, name] of names.entries()) add(`age of person ${index + 1}`, ages.filter(row => row.text.includes(name)))
      } else if (!confirmed('compare')) add('other person’s age', ages.length >= 2 ? ages : [])
    }
  }
  if (goal.purposes.includes('time') && interval.test(query) && !goal.purposes.some(p => p === 'current' || p === 'exact')) {
    const dates = facts.filter(row => !/\b(?:the|that) same\b|同一次/iu.test(row.text))
      .flatMap(row => [...row.text.matchAll(temporal)].map(match => ({ ...row, day: match[0] })))
    const known = [...query.matchAll(temporal)].length
    const duration = facts.filter(row => elapsed.test(row.text))
    if (confirmed('interval') || duration.length) add('event interval', duration.length ? duration : facts)
    else {
      add('first event', dates.slice(0, 1), known > 0)
      add('second event', dates.slice(Math.max(0, 1 - known)), known >= 2)
    }
  }
  if (goal.purposes.includes('preference') && /\b(?:compatible|compatibility|works? with|supports?)\b|兼容|适配/iu.test(query)) {
    const device = /\b(?:I (?:use|own|have|bought)|my (?:current|existing))\b|我(?:有|用|买)|现有设备/iu
    add('existing device', facts.filter(row => device.test(row.text)), device.test(query))
    add('compatibility requirements', facts.filter(row => /\b(?:compatible|requires?|supports?|ports?|connector)\b|兼容|接口/iu.test(row.text)))
  }
  if (goal.purposes.includes('collection') && !plan) {
    const denial = statements.filter(row => negative.test(row.text))
    if (!facts.length && denial.length && confirmed('direct')) add('explicit denial', denial, false, true)
    else add('completed events and scope', confirmed('direct') || confirmed('add') ? facts : [])
  }
  if (contested.size) add('conflicting subject, role or period', [])
  if (incomplete) add('remaining sources', [])
  if (!result.length) {
    const sufficient = confirmed('direct') || confirmed('compare') || confirmed('response') || confirmed('effective')
    const name = goal.purposes.includes('compare') ? 'comparison subjects and units' : goal.purposes.includes('time')
      ? 'event or effective time' : goal.purposes.includes('preference') ? 'first-hand resources or constraints' : 'missing subject or condition'
    const denial = statements.filter(row => negative.test(row.text))
    add(name, sufficient ? statements : [], false, sufficient && !!denial.length && !facts.length)
  }
  return result
}

/** Evaluate only attributed relations whose endpoints survived the actual byte selection.
 * @param targets - Goals of the decision, not labels from an unrelated lookup.
 * @param annotations - Settled roles and relations; absence of a label is not a negative fact.
 * @param shown - Excerpts remaining after selection and dependency checks.
 * @param followUp - Optional plan for active local readback. Only delivered premises can close a gap.
 * @param grouped - Check individual operands against settled sources for this goal.
 * @param assessed - Task references for later validation against the dispatch receipt.
 * @param previous - Prior roles with current source and delivery checks already applied.
 * @returns Bounded guidance for the main model, never an inferred answer.
 */
export function evidenceChecks(targets: readonly MemoryTarget[], annotations: readonly MemoryAnnotation[],
  shown: readonly MemoryCandidate[], followUp?: string[], grouped = false, assessed?: EvidenceCondition[],
  previous: readonly EvidenceCondition[] = []): string[] {
  const visible = new Set<string>(shown.map(row => row.id))
  const byGoal = Map.groupBy(annotations, entry => entry.target)
  const notes = new Set<string>()
  const needs = new Set<string>()
  for (const [i, goal] of targets.entries()) {
    const snapshot = goal.purposes.includes('current') || goal.purposes.includes('exact')
    const rows = (byGoal.get(i) ?? []).filter(row => row.ids.length && new Set(row.ids).size === row.ids.length
      && row.ids.every(id => visible.has(id)))
    const contested = new Set(rows.flatMap(row => row.kind === 'counter' || row.kind === 'dispute' ? row.ids : []))
    // An intact path needs every premise. An independent path does not inherit a different source's dispute.
    const has = (kind: string, size = 1) => rows.some(row => row.kind === kind && row.ids.length === size
      && row.ids.every(id => !contested.has(id)))
    const warn = (text: string) => notes.add(`Goal ${i + 1}: ${text}`)
    if (grouped) {
      const partial = !!goal.incomplete || (byGoal.get(i) ?? []).some(r => !r.ids.length && r.kind.includes('incomplete'))
      const requirements = conditions(goal, i, rows, shown, partial)
      const available = contested.size ? [] : previous.filter(row => row.target === i && row.ids.every(id => visible.has(id)))
      for (const item of requirements) {
        const prior = available.find(r => r.name === item.name)
        const resolved = item.state === 'unknown' && prior && (prior.supplied || prior.ids.length) ? prior : item
        assessed?.push(resolved)
        if (answeredByResult(resolved, available)) continue
        if (resolved.state === 'unknown' || resolved.state === 'incomplete') {
          needs.add(`goal ${i + 1}: ${item.name} (${resolved.state})`)
        } else if (resolved.state === 'negative') warn('Explicit negative statement. Verify its scope; silence is not a denial.')
      }
    }
    if (followUp) {
      const bound = new Set(rows.flatMap(link => link.ids.length === 2
        && ['matches', 'requires', 'premise', 'effective'].includes(link.kind)
        && link.ids.every(other => !contested.has(other)) ? link.ids : []))
      if (rows.some(row => row.kind === 'condition' && row.ids.some(id => !bound.has(id)))) {
        needs.add('the subject, role and period of the unbound condition')
      }
      if (rows.some(row => row.kind === 'counter')) {
        warn('Resolve the contradicted premise before answering. Do not transfer a value from a different role or event.')
      }
      // The question and a single quote may already contain both inputs. Request verification, never a guessed missing value.
      const unknown = rows.filter(row => row.kind === 'undetermined' && row.ids.length === 1)
      if (goal.purposes.includes('compare') && unknown.length === 1 && !has('direct') && !has('compare', 2) && !has('split', 2)
        && shown.length === 1 && shown.some(row => row.id === unknown[0]?.ids[0] && /\p{N}/u.test(row.excerpt))) {
        needs.add(remainder.test(goal.text) ? 'the target and current amount, checking only the missing value'
          : 'both sides of the comparison, but only if either is unsupported by the request and the current source')
      }
      const partial = goal.incomplete || (byGoal.get(i) ?? []).some(entry => !entry.ids.length)
      const personal = goal.purposes.includes('preference')
      if (grouped && partial && studyPeriods(goal.text)) {
        needs.add('documented periods of study; check gaps and overlaps rather than counting every intervening year')
      }
      const attributed = rows.some(row => row.kind !== 'background' && row.kind !== 'undetermined')
      if (contested.size) needs.add('matching subject, role and effective date')
      if ((!has('direct') && (attributed || has('background') || !shown.length)) || partial || contested.size) {
        for (const purpose of goal.purposes) {
          if (purpose === 'collection' && (partial || !has('add', 2))) needs.add('other distinct members under alternative names')
          if (purpose === 'time' && !has('interval', 2) && !has('effective', 2)) {
            needs.add(snapshot ? 'the latest applicable statement for the same subject' : 'event endpoints or latest update')
          }
          if (purpose === 'compare' && !has('compare', 2) && !has('split', 2)) needs.add('baseline, unit or denominator')
          if (purpose === 'preference' && (!shown.length || partial || has('background'))) needs.add('first-hand preferences or resources')
          if (purpose === 'interaction' && !personal && !has('response', 2)) needs.add('speaker and response')
        }
        if (partial || (!personal && !attributed && !shown.length) || ((has('supplement') || has('condition'))
          && !rows.some(row => row.ids.length === 2 && has(row.kind, 2) && row.kind !== 'undetermined'))) {
          needs.add('missing premise or attribution')
        }
      }
    }
    if (goal.incomplete) warn('Review the full request for omitted constraints before concluding.')
    if (contested.size) warn('Check conflicting sources and their scope; do not assume the latest mention is a correction.')
    if (goal.purposes.includes('compare') && !has('compare', 2) && !has('split', 2) && !has('direct')) {
      warn('Check the baseline or denominator, subject, time window and units before calculating.')
    }
    if (!snapshot && goal.purposes.includes('time') && !has('interval', 2) && !has('effective', 2) && !has('direct')) {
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
  if (followUp && needs.size) followUp.push(`If still needed, use history_search for ${[...needs].join('; ')}. `
    + (grouped ? 'Missing records are not evidence of absence. ' : '')
    + 'Use history_read only with readable message IDs returned by search. Stop when supported or no new evidence appears; state unresolved gaps.')
  return [...notes]
}

/** Suggest verification, never an inferred fact. The caller spends only spare space after delivering evidence.
 * @param targets - The original goals, even when a follow-up asks about just one detail.
 * @param shown - Only quotes in this page, in the same order as rendered.
 * @param supplementalCues - Allow additional time, precision and operand hints.
 * @returns Applicable checks and a verified statement timeline, never a computed answer.
 */
export function answerChecks(targets: readonly MemoryTarget[], shown: readonly MemoryCandidate[] = [],
  supplementalCues = true): string[] {
  const purposes = new Set(targets.flatMap(target => target.purposes))
  const checks: string[] = []
  if (purposes.has('collection')) {
    checks.push('Look for missing members under other names or activities. Count distinct events only for event counts. '
      + 'Separate pending actions from completed ones.'
      + (targets.some(t => /\b(?:team|group|shared?|collective)\b|团队|集体|份额/iu.test(t.text))
        ? ' Separate personal contributions from group totals.' : ''))
  }
  if (purposes.has('current')) {
    checks.push('Use the latest applicable report for the same subject and attribute, preserving estimates as estimates. '
      + 'An older exact value is context, not a reason to discard a newer estimate. Do not claim live verification.')
  }
  if (purposes.has('exact')) {
    checks.push('Give the last confirmed value for that attribute and its date. Keep any later estimate separate.')
  }
  const timeline = targets.some(t => t.purposes.includes('time') && !t.purposes.some(k => k === 'current' || k === 'exact'))
  if (timeline && !supplementalCues) {
    checks.push('For intervals, identify both endpoints in the question. Resolve relative dates from their own messages. '
      + 'Use today only if the question is relative to now. A deadline does not establish when an action occurred.')
  } else if (purposes.has('time')) {
    if (timeline) checks.push('For intervals, identify both endpoints in the question. Resolve relative dates from their own messages. '
      + 'When one event is the reference for another, measure between them, not from today. A deadline is not an action date.')
    if (timeline && (purposes.has('compare') || targets.some(t => t.purposes.includes('time') && !t.purposes.includes('collection')))) {
      checks.push('For current state, distinguish the latest estimate from an older exact value. Keep their precision and dates separate.')
    }
    const dates = shown.flatMap((row, index) => {
      const { role, date } = evidenceOf(row)
      return role === 'user' && date ? [{ date, ordinal: index + 1 }] : []
    }).sort((a, b) => a.date.localeCompare(b.date))
    if (dates.length > 1 && dates.every((row, i) => !i || dates[i - 1]?.date.slice(0, 10) !== row.date.slice(0, 10)
      || (row.date.length === 16 && dates[i - 1]?.date.length === 16 && row.date !== dates[i - 1]?.date))) {
      checks.push('User statements by source time, not event order: ' + dates.map(row => `${row.date} (#${row.ordinal})`).join(' → '))
    }
  }
  if (supplementalCues && purposes.has('compare')) {
    const difference = targets.some(goal => goal.purposes.includes('compare') && (goal.purposes.includes('time')
      || remainder.test(goal.text)))
    checks.push((difference ? 'Only for a shortfall, use the target minus the current amount. ' : '')
      + 'Check the owner and units of each operand. '
      + 'An assistant estimate supports only a conditional estimate, not a confirmed personal amount.')
  }
  if (purposes.has('preference')) {
    checks.push('Use the person’s existing resources, experience and preferences to choose and explain relevant options. '
      + 'Do not ask again for known details or assume a prior suggestion was adopted.')
  }
  if (purposes.has('fact')) {
    checks.push(!supplementalCues
      ? 'Match the requested role and period. If only a different role or period is documented, identify the gap.'
      : 'Match the requested role and period, and bind each quantity to its object. A similar event is not the same event. '
      + 'Separate what is documented from what is missing; silence is not a denial.')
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
   * @param available - Bytes after mandatory warnings, or 'all' for all qualified evidence.
   * @returns The byte-bounded recall and any candidates the budget excluded.
   */
  render(candidates: readonly MemoryCandidate[], labels?: ReadonlyMap<MemoryId, string>,
    available: number | 'all' = this.config.maxTotalBytes): MemoryBudgetOutcome {
    const render = (items: readonly MemoryCandidate[], notes?: ReadonlyMap<MemoryId, string>): MemoryBudgetOutcome =>
      available === 'all' ? { workingSet: renderMemoryWorkingSet(this.query, items, notes), dropped: [] }
        : budgetMemoryWorkingSetWithDrops(this.query, items, available, notes)
    const bounded = render(candidates, labels)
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
    const { workingSet } = render(kept, presentation)
    return { workingSet, dropped: bounded.dropped }
  }
}
