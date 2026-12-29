/** Map an explicit recall intent to unioned metadata candidate conditions. */
import type { MetadataCandidateGroup } from './bm25-types.ts'
import type { MemoryWriteOrigin } from './persistence.ts'
import type { MemorySourceRef } from './records.ts'

/** Inputs the current turn supplies; none of them is inferred from the query text. */
export interface MetadataRequestContext {
  /** Current turn time in Unix milliseconds; bounds every time-based condition. */
  readonly now: number
  /** Look-back for a plain "recent" query; omitted means only the upper bound is applied. */
  readonly recentWindowMs?: number
  /** Per-route candidate capacity. */
  readonly maxPool: number
  readonly currentSessionId: MemorySourceRef['sessionId']
  readonly rootSessionId?: MemorySourceRef['sessionId']
  readonly turn?: number
  readonly step?: number
  readonly partition?: string
}

/** One recognized condition; each entry covers exactly one metadata field group. */
export interface MetadataRequest {
  /** Unioned groups. Empty when the query states no recognizable condition. */
  readonly groups: readonly MetadataCandidateGroup[]
  /** Capacity for a `recentBy` group, from `maxPool`. */
  readonly recentLimit: number
  /** Stable intent labels that produced a group. */
  readonly recognized: readonly string[]
  /** Expressions that looked like a condition but could not be resolved; never used to exclude. */
  readonly unrecognized: readonly string[]
}

const KIND_DECISION = /决定|决策/
const KIND_TASK = /任务|未完成事项|待办/
const PREVIOUS_TURN = /刚才那一轮|刚才那轮|上一轮/
const PREVIOUS_STEP = /上一个步骤|上一步骤|上一步/
const RECENT = /近期|最近/
const RECENT_IN_SESSION = /最近.{0,3}(轮|步|条|事件)/
const USER_MESSAGE = /用户原话|用户说|原话/
const EXECUTION = /执行结果|工具输出|执行记忆|跑出来/
const COMPACTION = /压缩摘要|压缩|摘要/
const EXPLICIT = /显式记忆|显式|手动记下/
const ROOT_SESSION = /根任务|根会话|root session/i
const CURRENT_SESSION = /当前会话|本会话|这个会话/
const ISO_TOKEN = /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?/g

/**
 * Translate one query into metadata candidate conditions.
 *
 * Every recognized condition is its own group, so the caller unions them and never
 * intersects or negatively filters. Unresolvable expressions are reported, not guessed.
 * @param query - the current recall query.
 * @param context - current turn identity and time; no value is derived from the query.
 * @returns Unioned groups, the bounded-recent capacity and recognition facts.
 */
export function metadataRequest(query: string, context: MetadataRequestContext): MetadataRequest {
  assertContext(context)
  const groups: MetadataCandidateGroup[] = []
  const recognized: string[] = []
  const unrecognized: string[] = []
  const add = (label: string, group: MetadataCandidateGroup): void => {
    if (groups.some(existing => sameGroup(existing, group))) return
    groups.push(group)
    recognized.push(label)
  }

  if (KIND_DECISION.test(query)) add('kind:decision', { kinds: ['decision'] })
  if (KIND_TASK.test(query)) add('kind:task', { kinds: ['task'] })

  if (PREVIOUS_TURN.test(query)) {
    if (context.turn !== undefined && context.turn >= 1) {
      add('previous-turn', { sessionId: context.currentSessionId, turn: context.turn - 1 })
    } else unrecognized.push('previous-turn')
  }
  if (PREVIOUS_STEP.test(query)) {
    if (context.step !== undefined && context.step >= 1) {
      add('previous-step', { sessionId: context.currentSessionId, step: context.step - 1 })
    } else unrecognized.push('previous-step')
  }

  if (RECENT.test(query)) {
    if (RECENT_IN_SESSION.test(query)) {
      add('recent-session', { sessionId: context.currentSessionId, recentBy: 'eventSeq' })
    } else {
      add('recent', { recentBy: 'time' })
    }
  }

  if (CURRENT_SESSION.test(query)) add('current-session', { sessionId: context.currentSessionId })
  if (ROOT_SESSION.test(query)) {
    if (context.rootSessionId !== undefined) add('root-session', { rootSessionId: context.rootSessionId })
    else unrecognized.push('root-session')
  }

  const origins: readonly [RegExp, MemoryWriteOrigin, string][] = [
    [USER_MESSAGE, 'user-message', 'origin:user-message'],
    [EXECUTION, 'execution', 'origin:execution'],
    [COMPACTION, 'compaction', 'origin:compaction'],
    [EXPLICIT, 'explicit', 'origin:explicit'],
  ]
  for (const [pattern, origin, label] of origins) {
    if (pattern.test(query)) add(label, { origins: [origin] })
  }

  if (context.recentWindowMs !== undefined && groups.some(group => group.recentBy === 'time')) {
    add('recent-window', {
      recentBy: 'time',
      timeFrom: context.now - context.recentWindowMs,
      timeTo: context.now,
    })
  }

  const times = parseTimes(query)
  if (times.parsed.length === 1) add('time-range', times.parsed[0] as MetadataCandidateGroup)
  else if (times.parsed.length > 1) {
    add('time-range', {
      timeFrom: Math.min(...times.parsed.map(range => range.timeFrom as number)),
      timeTo: Math.max(...times.parsed.map(range => range.timeTo as number)),
    })
  }
  unrecognized.push(...times.unrecognized)

  return Object.freeze({
    groups: Object.freeze(groups),
    recentLimit: context.maxPool,
    recognized: Object.freeze(recognized),
    unrecognized: Object.freeze(unrecognized),
  })
}

/**
 * Parse explicit ISO dates and offset-bearing timestamps.
 * A date-only token covers its UTC day; an explicit offset is kept verbatim.
 * A timestamp without an offset, or an impossible date, is reported unparsed.
 */
function parseTimes(query: string): { readonly parsed: readonly MetadataCandidateGroup[]; readonly unrecognized: readonly string[] } {
  const parsed: MetadataCandidateGroup[] = []
  const unrecognized: string[] = []
  for (const raw of query.match(ISO_TOKEN) ?? []) {
    const value = raw.trim()
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
    if (dateOnly !== null) {
      const year = Number(dateOnly[1]); const month = Number(dateOnly[2]); const day = Number(dateOnly[3])
      const from = Date.UTC(year, month - 1, day)
      const check = new Date(from)
      if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
        unrecognized.push(value); continue
      }
      parsed.push({ timeFrom: from, timeTo: from + 86_400_000 - 1 })
      continue
    }
    if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) { unrecognized.push(value); continue }
    const instant = Date.parse(value)
    if (!Number.isFinite(instant)) { unrecognized.push(value); continue }
    parsed.push({ timeFrom: instant, timeTo: instant })
  }
  return { parsed, unrecognized }
}

function sameGroup(left: MetadataCandidateGroup, right: MetadataCandidateGroup): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function assertContext(context: MetadataRequestContext): void {
  if (!Number.isFinite(context.now)) throw new TypeError('now must be a finite Unix millisecond time')
  if (context.recentWindowMs !== undefined
    && (!Number.isSafeInteger(context.recentWindowMs) || context.recentWindowMs < 1)) {
    throw new TypeError('recentWindowMs must be a positive safe integer')
  }
  if (!Number.isSafeInteger(context.maxPool) || context.maxPool < 1) throw new TypeError('maxPool must be a positive safe integer')
}
