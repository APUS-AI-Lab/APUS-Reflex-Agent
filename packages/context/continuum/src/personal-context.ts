/** Find previously stated needs and resources without changing the lexical score or relevance threshold. */
import { evidenceMatches, evidenceTerms, searchSubject } from './evidence-recall.ts'
import type { MemoryFacet } from './persistence.ts'
import type { MemoryRecord } from './records.ts'
import { indexedBody, memorySearchTerms } from './memory-index.ts'

// These are local associations, not classification labels or proof of relevance. They may nominate
// an existing constraint for judgement, never generate an answer or grant access to another source.
const associations = [
  /\b(?:batter(?:y|ies)|charg(?:e[ds]?|ers?|ing)|recharg\w*|power banks?|power supply|power adapters?)\b|电池|续航|充电|移动电源/iu,
  /\b(?:cinema|movies?|films?|shows?|series|streaming|documentar(?:y|ies)|comed(?:y|ies|ian)|sitcoms?|drama)\b|电影|影视|剧集|纪录片|喜剧|综艺/iu,
  /\b(?:accommodation|lodging|hotels?|resorts?|hostels?|guesthouses?|inns?)\b|住宿|酒店|旅馆|民宿/iu,
  /\b(?:baking|bake|desserts?|pastry|cookies?|cakes?|biscuits?|sugar|flour|dough)\b|烘焙|甜品|蛋糕|饼干|面粉|砂糖/iu,
  /\b(?:beverages?|drinks?|cocktails?|bartending|mixology|mocktails?)\b|饮品|饮料|调酒|鸡尾酒/iu,
  /\b(?:furniture|furnishing|bedrooms?|wardrobes?|dressers?|shelves|desks?|cabinets?|sofas?)\b|家具|卧室|衣柜|书架|桌子|沙发/iu,
  /\b(?:workouts?|exercis\w*|gym|fitness|training|running|jogging|cycling|swimming)\b|运动|训练|健身|跑步|游泳/iu,
  /\b(?:storage|backup|backups|drives?|disks?|servers?|nas|files?|cloud)\b|云盘|存储|备份|硬盘/iu,
  /\b(?:cooking|recipes?|kitchen|cookers?|pots?|pans?|meal prep|ovens?)\b|烹饪|做饭|厨具|烤箱/iu,
  /\b(?:diet|allerg\w*|meals?|ingredients?|nutrition)\b|饮食|过敏|食材|营养/iu,
  /\b(?:photography|cameras?|lenses|tripods?|flashguns?)\b|摄影|相机|镜头|三脚架/iu,
]
/** Local domain keys for an authorized quote or query. A shared topic can only nominate a source.
 * @param text - One original clause without any synthesized content.
 * @returns Matching topic positions local to this version of the directory.
 */
export function profileTopics(text: string): number[] {
  return associations.flatMap((pattern, index) => pattern.test(text) ? [index] : [])
}

const filler = /^(?:any|some|like|something|need|looking|tips?|advice|recommend\w*|suggest\w*|thinking|lately|having|tonight|one|other)$/iu
const experience = /\b(?:i|we)(?:['’]ve| have)? (?:already |recently |been )*(?:tried|made|bought|own|use|using|attended|experiment\w*)\b/iu
const preference = /\b(?:i|we) (?:also |really )?(?:like|love|prefer|avoid|hate|dislike)\b|\b(?:my|our) favou?rite\b|偏好|喜欢|不爱|避免/iu
const constraint = /\b(?:as an? (?:aspiring )?|my (?:new|own|current) |i(?:['’]m| am) (?:planning|considering)|allergic to)\b/iu
const personalNeed = /我(?:的|有|想|打算|计划|用)|过敏/u
const thirdParty = new RegExp(
  String.raw`\b(?:my|our)\s+(?:(?:older|younger|best|close|new|former)\s+)?(?:friends?|family|sisters?|brothers?|`
  + String.raw`partners?|parents?|children|child|team|sons?|daughters?|wives|wife|husbands?|spouses?|boss|co-?workers?|`
  + String.raw`colleagues?|cousins?|aunts?|uncles?|dad|mom|mum|mothers?|fathers?|neighbou?rs?|kids?|grandparents?|`
  + String.raw`grandma|grandpa)\b|我(?:们)?的?(?:朋友|同事|父母|父亲|母亲|孩子|儿子|女儿|姐姐|哥哥|妹妹|弟弟|丈夫|妻子|伴侣|邻居|同学)`,
  'iu',
)
const habit = /\b(?:i|we) (?:regularly|usually|often|always|repeatedly|consistently)\b|我(?:经常|通常|总是|习惯)/iu
const resource = new RegExp(
  String.raw`\b(?:i|we)(?:['’]ve| have)? (?:already |recently |been )*(?:keep|kept|rely on|struggle with|`
  + String.raw`stopped using|gave up|switched to|installed|purchased|use[ds]?|have been using)\b|我(?:常用|习惯用|在用|不再用|放弃了|`
  + String.raw`买过|换成)`,
  'iu',
)
const hypothetical = /\b(?:if|suppose|imagine|hypothetically|would)\b|假如|如果|假设/iu

const disposal = /\b(?:donated|disposed of|got rid of|traded in)\b|送走|捐掉|处理掉/iu
const study = /\b(?:education|schooling|studies|studying)\b|教育|学业|读书/iu
const period = /\b(?:years?|months?|duration|how long|how much time)\b|年|月|多久|时长/iu

/** Identify a request to total separate periods of study.
 * @param query - The current question without any inferred periods.
 * @returns Whether the duration needs an account of the individual stages.
 */
export function studyPeriods(query: string): boolean {
  return study.test(query) && period.test(query)
}

/** Nominate one user lead per distinct missing input. A possessive question is a lead, not proof of ownership.
 * @param query - Active retrieval goal.
 * @param advice - Whether an available resource could personalize the answer.
 * @returns A key for scheduling a user quote, or no key when it does not supply a cue.
 */
export function personalLead(query: string, advice: boolean) {
  const topics = new Set(advice ? profileTopics(query) : [])
  const studying = studyPeriods(query)
  const changes = /\b(?:replace[ds]?|replacements?|upgraded?|switched|gave away|disposed of)\b|换掉|换过|更换|替换|淘汰/iu.test(query)
  if (!topics.size && !studying && !changes) return undefined
  return (excerpt: string) => {
    for (const line of searchSubject(excerpt).split(/(?<=[.!?。！？])\s*|\n/gu)) {
      if (thirdParty.test(line) || hypothetical.test(line) || !/\b(?:I|my|we|our)\b|我/iu.test(line)
        || /\b(?:might|maybe|plan to|intend to|want to|will|never|not)\b|打算|如果|从未/iu.test(line)) continue
      if (topics.size && (resource.test(line) || experience.test(line) || /\b(?:my|our) (?:new|own|current) |我的/iu.test(line))) {
        const topic = profileTopics(line).find(key => topics.has(key))
        if (topic !== undefined) return `resource:${topic}`
      }
      if (/[?？]$/u.test(line)) continue
      if (studying && /\b(?:graduated|attended|completed|studied|earned|received|obtained|spent)\b|修完|毕业|读了|就读/iu.test(line)) {
        const stage = /\b(?:school|college|university|diploma|degree|certificate|program|postgraduate)\b|毕业|学位|学历|大学|中学/iu.exec(line)
        if (stage) return `study:${stage[0].toLowerCase()}`
      }
      if (changes && (disposal.test(line) || /\b(?:replaced|switched|upgraded|gave away)\b|换掉|换成/iu.test(line))) {
        return `replacement:${line.toLowerCase()}`
      }
    }
    return undefined
  }
}

function firstHand(text: string): boolean {
  return !thirdParty.test(text) && !hypothetical.test(text) && !/[?？]$/u.test(text)
}


/** Build a local topic matcher once per recommendation. Only callers with an authorized user source may use it.
 * @param query - Current question, including any date header.
 * @returns A cue for the source excerpt and a check for hits on conversational wording alone.
 */
export function personalContext(query: string) {
  const body = searchSubject(query)
  const words = evidenceTerms(body)
  const terms = new Set(words.filter(word => word.length >= 3 && !filler.test(word)))
  const topics = associations.filter(topic => topic.test(body))
  const genericOnly = (record: MemoryRecord) => {
    if (!topics.length || topics.some(topic => topic.test(record.content))) return false
    const hits = evidenceMatches(record, words)
    return hits.length > 0 && hits.every(word => filler.test(word))
  }
  const match = (record: MemoryRecord) => {
    const text = searchSubject(record.content)
    const direct = memorySearchTerms(text).filter(word => terms.has(word))
    const related = topics.map(topic => topic.exec(record.content)).find(match => match !== null)
    if (!direct.length && !related) return undefined
    const statements = text.split(/(?<=[.!?。！？])\s*|\n/gu).filter(firstHand)
    const intent = Number(statements.some(part => experience.test(part) || resource.test(part)))
      + Number(statements.some(part => preference.test(part) || habit.test(part)))
      + Number(statements.some(part => constraint.test(part) || personalNeed.test(part)))
    if (!intent) return undefined
    // Match offsets refer to the unmodified record, including any date header and multiword phrases.
    const span = related ? { start: related.index, end: related.index + related[0].length } : undefined
    return { priority: intent + Math.min(direct.length, 2), span, anchor: direct[0] }
  }
  return { match, genericOnly }
}


// Cache only offsets and navigation cues on the immutable revision. No access grant or profile text is cached.
export interface OriginalInterval extends MemoryFacet {
  /** Earliest same-sentence source needed to recover an omitted subject or a qualifier. */
  readonly contextStart?: number
}
const intervals = new WeakMap<MemoryRecord, readonly OriginalInterval[]>()
export const attribute = new RegExp(
  String.raw`\b(?:age|size|price|weight|length|width|height|count|cost|status|location|amount|balance|duration|`
  + String.raw`distance)\b|年龄|价格|数量|时长|身高|体重|长度|宽度|高度|距离`,
  'iu',
)
const relativeTime = new RegExp(
  String.raw`\b(?:yesterday|today|tomorrow|\d+ (?:days?|weeks?|months?) ago|(?:last|this|next) (?:week|month|year)|`
  + String.raw`last (?:mon|tues|wednes|thurs|fri|satur|sun)day)\b|昨天|今天|明天|[上下本](?:周|个?月)|\d+(?:天|周|个月)前`,
  'iu',
)
const statementCues: readonly [string, RegExp][] = [
  ['relative time', relativeTime],
  ['dated event', /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b|\d{1,2}月\d{1,2}日/u],
  ['attribute', attribute],
  ['age', /\b(?:age|turned|years? old)\b|\d+岁|年龄/iu],
  ['duration', /\d+\s*(?:years?|months?|weeks?|days?|hours?|minutes?)\b|\d+\s*(?:年|个月|周|天|小时|分钟)/iu],
  ['location', /\b(?:live[ds]? in|moved to|based in|located at)\b|在.{1,12}(?:住|生活|工作)|搬到|定居/iu],
  ['total', /\b(?:overall|total|altogether|including|in all)\b|合计|总计|一共/iu],
  ['purchase', /\b(?:bought|purchased|ordered)\b|买[了过]|购买|下单/iu],
  ['use', /\b(?:using|use[ds]?|installed)\b|使用|用过|安装/iu],
  ['repair', /\b(?:repaired|fixed|restored)\b|修理|修好|维修/iu],
  ['transfer', /\b(?:gifted|gave|donated|lent)\b|赠送|送给|捐赠/iu],
  ['money', /[$€£¥￥]\s*\d|\d\s*(?:元|美元|dollars?\b)/iu],
  ['suggestion', /\b(?:should|recommend|suggest|could try)\b|建议|推荐/iu],
  ['hypothesis', hypothetical],
  ['subject mention', /\b(?:he|she|they|his|her|their)\b|\p{Lu}\p{Ll}{2,}|[他她它]们?/u],
  ['quantity', /\p{N}/u], ['rate', /[%％]|\bper\b|每[件人次]/iu],
  ['estimate', /\b(?:almost|nearly|about|around|roughly|approximately|close to)\b|大约|将近|接近/iu],
  ['negation', /\b(?:no|not|never|without)\b|n['’]t\b|并未|没有|从未/iu],
  ['condition', /\b(?:if|unless|only|except|requires?)\b|如果|只有|除非|仅限/iu],
  ['plan', /\b(?:plan(?:ning)?|intend|will|might|hope to|going to|tomorrow)\b|['’]ll\b|打算|计划|准备|明天/iu],
  ['change', /\b(?:now|instead|actually|changed|previously|replaced|updated|no longer)\b|现在|改为|不再|更正/iu],
  ['resource change', new RegExp(String.raw`\b(?:sold|lost|returned|replaced|gave away|stopped using|gave up|switched to)\b|`
    + `卖掉|丢失|退掉|换掉|不再用|${disposal.source}`, 'iu')],
  ['repeat mention', /\b(?:the same|that same|previously mentioned|mentioned earlier)\b|同一次|先前提到/iu],
  ['possible new occurrence', /\b(?:again|another|once more)\b|又一次|另一次|再次/iu],
]

/** Index literal ranges of a confirmed human source. A cue can propose a quote, never prove its meaning.
 * @param record - Already authorized user record from the current revision.
 * @returns Half-open UTF-16 ranges; reloading a record rebuilds its derived entries.
 */
export function userIntervals(record: MemoryRecord): readonly OriginalInterval[] {
  const cached = intervals.get(record)
  if (cached) return cached
  const spans: OriginalInterval[] = []
  for (const part of indexedBody(record).matchAll(/[^。！？!?\n]+?(?:[。！？!?]+|\.(?=\s|$)|(?=\n|$))/gu)) {
    const sentence = part[0].trim()
    if (!sentence) continue
    const offset = part.index + part[0].indexOf(sentence)
    // Keep questions, negations, numerical separators and conditionals intact. A dependent clause retains its antecedent.
    const introductoryRole = /^as an?\s+[^,，;；]+[,，]\s*(?:I|we)\b|^作为[^，,；;]+[，,]\s*我/iu.test(sentence)
    const preserve = introductoryRole || /[?？]$/u.test(sentence) || statementCues.some(([kind, cue]) =>
      ['condition', 'negation', 'plan', 'hypothesis'].includes(kind) && cue.test(sentence))
    const parts = preserve ? [sentence] : sentence.split(/[，；;]|,\s+(?=(?:I|[A-Z][a-z]+|my|we|and|then)\b)/u)
    let cursor = 0
    let ancestor = offset
    for (const piece of parts) {
      const text = parts.length > 1 ? piece.trim().replace(/[。！!.]$/u, '') : piece.trim()
      if (!text) continue
      const start = offset + sentence.indexOf(text, cursor)
      cursor = start - offset + text.length
      const labels = statementCues.flatMap(([label, rule]) => rule.test(text) ? [label] : [])
      const other = thirdParty.test(text)
      const self = !other && firstHand(text) && /\b(?:I|we|my|our)\b|我/iu.test(text)
      if (other || self || /^[A-Z][a-z]+\s+(?:is|was|has|owns|bought|sold)\b/u.test(text)) ancestor = start
      if (/[?？]$/u.test(text)) {
        labels.push('question')
        if (!other && !hypothetical.test(text)
          && /\b(?:remember|recall|mentioned)\b[^?]*\b(?:I|we|my|our)\b|记得[^？]*我/iu.test(text)) labels.push('prior mention')
      } else if (other) labels.push('other subject')
      else if (self) {
        labels.push('speaker reference')
        if (preference.test(text) || habit.test(text) || /\ballergic to\b|过敏/iu.test(text)) labels.push('stable preference')
        if (experience.test(text) || resource.test(text) || constraint.test(text) || personalNeed.test(text)
          || labels.some(label => ['change', 'resource change', 'plan', 'location'].includes(label))) labels.push('current context')
      }
      if (labels.length) spans.push({ start, end: start + text.length, labels,
        ...(ancestor < start ? { contextStart: ancestor } : {}) })
    }
  }
  intervals.set(record, spans)
  return spans
}

// The weak key is a range of one immutable revision. No posting list crosses a read ticket.
const topics = new WeakMap<MemoryFacet, ReadonlySet<string>>()

/** Find an indirect condition by a shared original term, not an inferred answer.
 * @param record - Authorized human statement.
 * @param range - Offset pair in that record.
 * @param anchors - Query and direct-source terms within the same readable scope.
 * @returns Number of distinct literal links; not a selection score.
 */
export function rangeLinks(record: MemoryRecord, range: MemoryFacet, anchors: ReadonlySet<string>): number {
  let words = topics.get(range)
  if (!words) {
    words = new Set(evidenceTerms(record.content.slice(range.start, range.end)))
    topics.set(range, words)
  }
  let hits = 0
  for (const term of words) if (anchors.has(term) && !filler.test(term) && /\p{L}/u.test(term)
    && (term.length >= 3 || /\p{Script=Han}/u.test(term))) hits++
  return hits
}
