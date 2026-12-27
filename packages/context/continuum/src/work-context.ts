/** Session-owned work references. Only live, authorized messages supply their contents. */
import { createUserMessage, type Message, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { RecallBudgetKey, RecallBudgets } from './context.ts'
import { LookupProgress } from './lookup-budget.ts'
import type { WorkEvidence } from './persistence.ts'
import type { WorkPlan } from './request-history.ts'

export interface WorkSettings {
  readonly mode: 'off' | 'shadow' | 'active'
  readonly maxRefs: number
  readonly maxBytes: number
  readonly maxAgeMs: number
  readonly advice: boolean
  /** Optional inclusive limits around the configured recent-history token allowance. */
  readonly historyRetainRange?: { readonly min: number; readonly max: number } | undefined
  /** Independent query allowances. Unlisted fields keep their configured value. */
  readonly recallBudgetRanges?: true | Readonly<Partial<Record<RecallBudgetKey, {
    readonly min: number
    readonly base?: number | undefined
    readonly max: number
  }>>> | undefined
}

const presets = {
  maxExcerptBytes: [1024, 2048, 8192], maxTotalBytes: [32768, 131072, 262144], lookupLimit: [8, 32, 128],
  maxSourceReads: [2, 4, 16], maxQueryPairs: [1, 4, 16], maxHistoryLookupSteps: [4, 12, 24],
  memorySearchLimit: [4, 12, 24], maxStalledLookups: [1, 3, 5], maxRefs: [32, 128, 512], maxBytes: [4096, 16384, 65536],
} as const satisfies Record<RecallBudgetKey, readonly [number, number, number]>

/** Validate and freeze the optional allowances before installing any work or lookup consumers.
 * @param settings - Profile work selection, with either the complete preset or an explicit subset.
 * @returns Only active allowances. Unlisted dimensions keep their original fixed settings.
 */
export function resolveRecallBudgets(settings?: WorkSettings): RecallBudgets | undefined {
  const configured = settings?.recallBudgetRanges
  if (configured === undefined) return undefined
  if (configured !== true && Object.keys(configured).some(key => !Object.hasOwn(presets, key))) {
    throw new TypeError('Unknown recall budget. Ranking and provider limits cannot be adjusted.')
  }
  const ranges: Partial<Record<RecallBudgetKey, { min: number; base: number; max: number }>> = {}
  for (const key of Object.keys(presets) as RecallBudgetKey[]) {
    const [floor, normal, ceiling] = presets[key]
    const range = configured === true ? { min: floor, base: normal, max: ceiling } : configured[key]
    if (range === undefined) continue
    const { min, base = normal, max } = range
    if (![min, base, max].every(Number.isSafeInteger) || min < floor || min > base || base > max || max > ceiling) {
      throw new RangeError(`Expected integer ${key} limits: ${floor} <= min <= base <= max <= ${ceiling}`)
    }
    ranges[key] = Object.freeze({ min, base, max })
  }
  return settings?.mode === 'active' && Object.keys(ranges).length ? Object.freeze(ranges) : undefined
}

const workSchema = z.object({
  refs: z.array(z.object({ id: z.string(), time: z.number(), turn: z.number(), step: z.number() })),
  turn: z.number(),
})
type WorkState = z.infer<typeof workSchema>

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap { continuumWork: WorkState }
}

/** Fold only committed source references, including restored prefixes; never replay a tool or a judgement.
 * @param settings - Limits for one Session's materialized view.
 * @returns Host-only projection with no client payload.
 */
export function workProjection(settings: WorkSettings): ProjectionDefinition<'continuumWork'> {
  return { key: 'continuumWork', stateSchema: workSchema, stateVersion: 1,
    init: () => ({ refs: [], turn: 0 }),
    apply(state, event) {
      if (event.type === 'turn/start') return { ...state, turn: event.data.turn }
      let id: string
      let step = 0
      if (event.type === 'user/message' && event.data.source.kind === 'user') id = event.data.id
      else if (event.type === 'assistant/message' && !event.data.interrupted || event.type === 'tool/result') {
        id = event.data.message.id
        step = event.data.step
      } else return state
      const ref = { id, time: event.time, turn: state.turn, step }
      return { turn: state.turn, refs: [...state.refs, ref].slice(-settings.maxRefs) }
    },
  }
}

export interface WorkGroup {
  readonly ids: readonly string[]
  readonly priority: number
  readonly related?: boolean
  readonly recurring?: boolean
  readonly repeatedLookup?: boolean
  readonly resultCandidate?: boolean
  readonly readEvidence?: () => boolean
  readonly retainEvidence?: boolean
  readonly requires?: readonly string[]
}

interface Observation {
  key?: string
  file?: string
  window?: boolean
  transition?: boolean
  masked?: boolean
  target?: string
  paths?: readonly string[]
}

/** Record the requested window, not a claim about how much of it was returned. */
function fileObservation(file: string, start?: number, count?: number): Observation {
  return { file, window: start !== undefined, key: JSON.stringify(['file', file, start, count]) }
}

/** Identify repeated observations and workspace transitions, never grant execution permission. */
function observation(tool: string, args: string): Observation {
  let value: unknown
  try { value = JSON.parse(args) } catch { return {} }
  if (!value || typeof value !== 'object') return {}
  if (tool === 'read' || tool === 'write' || tool === 'edit') {
    const path = 'path' in value ? value.path : undefined
    const file = 'file_path' in value ? value.file_path : path
    if (typeof file !== 'string' || !file || (path !== undefined && path !== file)) return {}
    if (tool !== 'read') return fileObservation(file)
    const offset = 'offset' in value ? value.offset : 1
    const limit = 'limit' in value ? value.limit : undefined
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 1
      || (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1))) return {}
    return fileObservation(file, offset, limit)
  }
  if (tool === 'bash' && 'command' in value && typeof value.command === 'string') {
    const command = value.command.trim()
    const read = /^(?:cat|sed[ \t]+-n[ \t]+(['"]?)(\d+)(?:,(\d+))?p\1)[ \t]+(?:--[ \t]+)?([\w./][\w./-]*)$/u.exec(command)
    if (read?.[4]) {
      if (!read[2]) return fileObservation(read[4])
      return fileObservation(read[4], Number(read[2]), Number(read[3] ?? read[2]) - Number(read[2]) + 1)
    }
    const change = /(?:^|[;&|\n])\s*git\s+(?:-C\s+\S+\s+)?(?:checkout|switch|reset|restore|rebase|merge)(?=\s|$)/u.exec(command)
    const suffix = change && command.slice(change.index + change[0].length)
    // A pipeline after && belongs to the following command, not to this operation.
    const piped = suffix !== null && (/^[^&;\n]*\|/u.test(suffix) || suffix.includes('||'))
    const masked = piped || (suffix !== null && /[;\n]/u.test(suffix))
    const target = masked && suffix && !piped
      ? /^\s+-[bBcC]\s+['"]?([\w./-]+)['"]?(?:\s|;|$)/u.exec(suffix)?.[1] : undefined
    // A matching path nominates an earlier group; it never proves the file is unchanged.
    const paths = command.match(/(?:[\w.-]+\/)+[\w.-]+|[\w-]+\.[\w-]+/gu) ?? []
    return { key: `command:${command}`, transition: !!change, paths, masked, ...(target ? { target } : {}) }
  }
  return {}
}

/** Derive eligible native groups from references that still belong to the active message surface.
 * @param state - Restored and incrementally advanced work references.
 * @param messages - Original messages after the Session's replacement rules.
 * @param settings - Per-session limits.
 * @param position - Owner of the next model call.
 * @param current - Revalidate the read before final projection.
 * @returns Candidates in newest-first order, with stale results excluded before capacity trimming.
 */
export function prepareWork(state: WorkState, messages: readonly Message[], settings: WorkSettings,
  position: { turn: number; step: number }, current: () => boolean): WorkPlan {
  const earliest = Date.now() - settings.maxAgeMs
  const refs = new Map(state.refs.slice(-settings.maxRefs).filter(row => row.time >= earliest).map(row => [row.id, row]))
  const groups: WorkGroup[] = []
  const observed = new Set<string>()
  // Only the current turn can supply a previously observed follow-up to a repeated lookup.
  const cues = new Set<string>()
  const paths = new Set<string>()
  const followUps = new Set<string>()
  const latestLookup = new Map<string, { id: string; step: number; text: string }>()
  const stable = new Set<string>()
  const lookups: { id: string; tool: string; result: Extract<Message, { role: 'tool' }> }[] = []
  let next: { step: number; id: string } | undefined
  const touched = new Set<string>()
  const replaced = new Set<string>()
  let workspaceChanged = false
  let latestReceipt = false
  let results: Extract<Message, { role: 'tool' }>[] = []
  for (let i = messages.length - 1; i >= 0 && refs.size; i--) {
    const message = messages[i]
    if (!message) continue
    const ref = refs.get(message.id)
    if (!ref) { results = []; continue }
    refs.delete(message.id)
    if (message.role === 'tool') { results.push(message); continue }
    const feedback = results.reverse()
    const ids = [message.id, ...feedback.map(result => result.id)]
    results = []
    if (message.role === 'user' && message.source.kind === 'user') {
      if (ref.turn !== position.turn) groups.push({ ids, priority: 1 })
      continue
    }
    if (message.role !== 'assistant') continue
    const calls = message.content.filter(block => block.type === 'tool-call')
    const observations = calls.map(call => observation(call.name, call.arguments))
    let related = false
    if (ref.turn === position.turn) {
      for (const [index, item] of observations.entries()) {
        const { key, transition } = item
        // Match the two most recent actual returns, not a predicted next call or any older matching text.
        const call = calls[index]
        if (key && !workspaceChanged && !transition && call && (call.name === 'read' || call.name === 'bash')) {
          const newer = latestLookup.get(key)
          const result = feedback.find(row => row.toolCallId === call.id)
          const block = result?.content.length === 1 ? result.content[0] : undefined
          if (newer) latestLookup.delete(key)
          if (block?.type === 'text' && block.text && !result?.isError) {
            if (newer && newer.step !== ref.step && newer.text === block.text) stable.add(newer.id)
            else if (!observed.has(key)) latestLookup.set(key, { id: message.id, step: ref.step, text: block.text })
          }
        }
        if (!workspaceChanged) {
          for (const path of item.file ? [item.file] : item.paths ?? []) {
            if (ref.step === position.step - 1) paths.add(path)
            else if (paths.has(path)) related = true
          }
        }
        if (!key || transition) continue
        if (ref.step === position.step - 1) cues.add(key)
        else if (cues.delete(key) && next?.step === ref.step + 1) followUps.add(next.id)
      }
      next = { step: ref.step, id: message.id }
    }
    const stale = observations.some(({ key, file, window }) => (key !== undefined && observed.has(key))
      || (file !== undefined && (workspaceChanged || replaced.has(file) || (!window && touched.has(file)))))
    for (const { key, file, window, transition } of observations) {
      if (file) {
        touched.add(file)
        if (!window) replaced.add(file)
      }
      if (key !== undefined) observed.add(key)
      if (transition) workspaceChanged = true
    }
    // An unknown relationship is not a dependency. A known replacement still wins before ranking.
    if (stale) continue
    // A transition is worth reviewing even in an unfamiliar locale. Never infer success or current state.
    // Pair by call id so another command's output cannot promote this group.
    const paired = calls.map(call => feedback.find(row => row.toolCallId === call.id))
    const usable = ref.turn === position.turn && calls.length > 0 && calls.length === feedback.length
      && paired.every(result => result && !result.isError && !result.content.some(block => block.type === 'text'
        && /\[(?:exit code: (?!0\])|timed out |killed by signal:|stopped:|still running )/iu.test(block.text)))
    if (usable && calls.length === 1 && calls[0] && paired[0]) {
      lookups.push({ id: message.id, tool: calls[0].name, result: paired[0] })
    }
    const resultCandidate = usable && observations.every(item => !item.masked)
    const receipt = !latestReceipt && usable && calls.some((call, index) => {
      if (call.name === 'write' || call.name === 'edit') return true
      const item = observations[index]
      if (!item?.transition) return false
      // Later shell commands can hide the exit status. Only elevate evidence tied to this target.
      return paired[index]?.content.some(block => block.type === 'text' && block.text.trim()
        && (!item.masked || (item.target && block.text.split(/[^\w./-]+/u).includes(item.target))))
    })
    if (receipt) latestReceipt = true
    groups.push({ ids, priority: receipt ? -1 : groups.length === 0 ? 0 : 2, related, resultCandidate })
  }
  const progress = new LookupProgress()
  const repeats = new Set<string>()
  for (const { id, tool, result } of lookups.reverse()) {
    const before = progress.count
    if (progress.observe(tool, result)) followUps.add(id)
    else if (progress.count !== before) repeats.add(id)
  }
  return { ...position, current, groups: groups.map((group) => {
    const id = group.ids[0]
    if (!id || group.priority !== 2) return group
    if (repeats.has(id)) return { ...group, repeatedLookup: true }
    if (followUps.has(id)) return { ...group, priority: 1 }
    return group.resultCandidate && stable.has(id) ? { ...group, recurring: true } : group
  }) }
}

/** Keep the whole quoted group or skip it. Exclude reasoning and unverified lookups from work classification.
 * @param plan - Eligible original groups.
 * @param messages - Current message surface.
 * @param maxBytes - Combined UTF-8 candidate limit.
 * @returns Complete bounded quotes with their original identifiers.
 */
export function workRows(plan: WorkPlan, messages: readonly Message[], maxBytes: number) {
  const byId = new Map<string, Message>(messages.map(message => [message.id, message]))
  const rows: { ids: readonly string[]; text: string }[] = []
  for (const group of plan.groups) {
    if (group.readEvidence && !group.readEvidence()) continue
    const quotes: string[] = []
    const ids = new Set<string>()
    let skip = false
    for (const id of group.ids) {
      const message = byId.get(id)
      if (!message) { skip = true; break }
      if (message.role === 'tool' && !ids.delete(message.toolCallId)) { skip = true; break }
      const parts: string[] = []
      for (const block of message.content) {
        if (block.type === 'text') parts.push(block.text)
        if (block.type === 'tool-call') {
          const lookup = ['memory_search', 'history_search', 'history_read', 'search_shared_history', 'reflex_memory'].includes(block.name)
          if (ids.has(block.id) || (lookup && !group.readEvidence)) skip = true
          ids.add(block.id)
          parts.push(block.name)
        }
      }
      quotes.push(`${message.role}: ${parts.join(' ')}`)
    }
    if (skip || ids.size) continue
    const text = quotes.join('\n')
    const bytes = Buffer.byteLength(text)
    if (bytes > maxBytes) continue
    rows.push({ ids: group.ids, text })
    maxBytes -= bytes
  }
  return rows
}

/** Apply only exact bindings. Advice never substitutes for the cited messages.
 * @param plan - Local selection.
 * @param evidence - Classified sources and their labels.
 * @param advice - Whether to surface decision-specific gaps.
 * @returns Updated priorities and an optional source-dependent notice.
 */
export function applyWorkAnswers(plan: WorkPlan, evidence: WorkEvidence, advice: boolean): { plan: WorkPlan; notice?: UserMessage } {
  const labels = evidence.labels
  if (!labels || labels.length !== evidence.groups.length) return { plan }
  const byGroup = new Map(evidence.groups.map((ids, i) => [JSON.stringify(ids), labels[i]]))
  const matches = plan.groups.filter(g => byGroup.has(JSON.stringify(g.ids)))
  if (byGroup.size !== labels.length || matches.length !== labels.length) return { plan }
  const gaps = new Set<string>()
  const sources: string[] = []
  const groups = plan.groups.map((group) => {
    const tags = byGroup.get(JSON.stringify(group.ids))
    if (!tags) return group
    for (const label of tags) {
      if (label === 'counter') gaps.add('Check the counterexample before relying on the earlier assumption.')
      if (label === 'gap') gaps.add('The result is unverified. Check the missing evidence before claiming completion.')
      if (label === 'repeat') gaps.add('Check the previous result before repeating the same operation.')
      if (label === 'risk') gaps.add('Recheck the current target and authorization before acting.')
    }
    if (group.ids[0] && tags.some(t => ['gap', 'counter', 'repeat', 'risk'].includes(t))) sources.push(group.ids[0])
    const priority = tags.some(t => ['counter', 'condition', 'gap', 'risk', 'requirement'].includes(t)) ? 0
      : tags.some(t => ['result', 'verified', 'finding', 'repeat'].includes(t)) ? 1 : group.priority
    // A correction is meaningful only with the newer group from this exact decision, not a later step's first group.
    const anchor = matches[0]
    const correction = anchor && anchor !== group && anchor.ids[0] && tags.includes('needsUpdate')
      && JSON.stringify(anchor.ids) === JSON.stringify(evidence.groups[0]) ? anchor.ids[0] : undefined
    const disputed = priority === 0 || tags.includes('needsUpdate')
    const verified = group.resultCandidate && !disputed && tags.includes('result') && tags.includes('verified')
    const rank = verified ? -1 : disputed && group.priority < 0 ? 0 : Math.min(priority, group.priority)
    const retainEvidence = tags.some(t => ['counter', 'condition', 'gap', 'requirement', 'result', 'finding'].includes(t))
    return { ...group, priority: rank, ...(group.readEvidence ? { retainEvidence } : {}),
      ...(correction ? { requires: [...group.requires ?? [], correction] } : {}) }
  })
  if (!advice || !gaps.size) return { plan: { ...plan, groups, evidence } }
  const notice = createUserMessage({ source: { kind: 'continuum-work', form: 'notice', summary: 'Work evidence to check' },
    content: [{ type: 'text', text: [...gaps].join(' ') }] })
  const reminder = { ids: [notice.id], priority: 1, requires: sources }
  return { plan: { ...plan, evidence, notice: notice.id, groups: [...groups, reminder] }, notice }
}
