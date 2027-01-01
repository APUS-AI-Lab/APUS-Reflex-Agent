/** Session-owned work references. Only live, authorized messages supply their contents. */
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { createUserMessage, type Message, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { RecallBudgetKey, RecallBudgets } from './context.ts'
import { executionRecordContent, MAX_EXECUTION_RECORD_CHARS } from './source-excerpt.ts'
import { historyQuote } from './retrieval.ts'
import { evidenceTerms } from './evidence-recall.ts'
import { LookupProgress } from './lookup-budget.ts'
import type { WorkJudgement } from './persistence.ts'
import type { WorkPlan } from './request-history.ts'

export interface WorkSettings {
  readonly mode: 'off' | 'shadow' | 'active'
  readonly maxRefs: number
  readonly maxBytes: number
  readonly maxAgeMs: number
  readonly advice: boolean
  /** Track current task evidence independently of the recent inference window. */
  readonly longTaskEvidence?: boolean | undefined
  /** Session-local turn summaries, separate from the transient execution selector. */
  readonly turnMemory?: import('./work-chain.ts').TurnMemorySettings | undefined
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
  maxGroupMembers: [2, 4, 16], maxGroupBytes: [512, 8192, 32768], maxLinkDepth: [1, 2, 4],
  maxPointQuestions: [8, 16, 16], maxScanRefs: [32, 200, 512], maxRankRows: [32, 512, 1024], maxDeliveryRows: [4, 128, 200],
  maxEvidenceGroups: [1, 8, 16], maxSourceReads: [2, 4, 16], maxQueryPairs: [1, 4, 16], maxHistoryLookupSteps: [4, 12, 24],
  memorySearchLimit: [4, 12, 24], maxStalledLookups: [1, 3, 5], maxRefs: [32, 128, 512], maxBytes: [4096, 16384, 65536],
} as const satisfies Record<RecallBudgetKey, readonly [number, number, number]>

/** Validate and freeze the optional allowances before installing any work or lookup consumers.
 * @param settings - Profile work selection, with either the complete preset or an explicit subset.
 * @param independent - An active evidence plan owns its recall allowances even without task work.
 * @returns Only active allowances. Unlisted dimensions keep their original fixed settings.
 */
export function resolveRecallBudgets(settings?: WorkSettings, independent = false): RecallBudgets | undefined {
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
  return (independent || settings?.mode === 'active') && Object.keys(ranges).length ? Object.freeze(ranges) : undefined
}

const workRef = z.object({
  id: z.string(), time: z.number(), turn: z.number(), step: z.number(),
  target: z.string().optional(), action: z.string().optional(), uncertain: z.boolean().optional(),
})
const taskEntry = z.object({ role: z.string(), refs: z.array(workRef) })
const workSchema = z.object({
  refs: z.array(workRef),
  invalidated: z.array(z.object({ id: z.string(), reason: z.string(), seq: z.number() })).optional(),
  chain: z.array(taskEntry).optional(),
  advised: z.boolean().optional(),
  pendingNotice: z.object({
    id: z.string(), prefix: z.number().optional(), step: z.number().optional(), sent: z.boolean().optional(),
  }).optional(),
  turn: z.number(),
})
type WorkState = z.infer<typeof workSchema>
type WorkRef = z.infer<typeof workRef>
type TaskEntry = z.infer<typeof taskEntry>

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap { continuumWork: WorkState }
}

// A scoped diff is an observation of one path. Test commands may depend on other files.
function operation(call: { name: string; arguments: string }) {
  const item = observation(call.name, call.arguments)
  const target = (file: string) => createHash('sha256').update(posix.normalize(file)).digest('hex')
  if (item.file) return { target: target(item.file),
    ...(call.name === 'write' || call.name === 'edit' ? { action: 'change' } : {}) }
  if (call.name === 'edit' || call.name === 'write') return { action: 'change', uncertain: true }
  if (item.transition) return { action: 'workspace' }
  const cmd = item.key?.startsWith('command:') ? item.key.slice('command:'.length) : undefined
  if (!cmd) return {}
  const file = /^git\s+diff\s+--\s+([\w./-]+)$/u.exec(cmd)?.[1]
  if (file) return { action: 'difference', target: target(file) }
  // Classify intent only. Shell control flow, redirection and pipelines may hide failures.
  const parts = cmd.split(/[;&|\n]+/u).map(part => part.trim())
  const uncertain = /[;&|`$<>\n]/u.test(cmd)
  if (parts.some(part => /^(?:apply_patch|patch|tee|sed\s+-i)\b/u.test(part)) || /\bwrite_(?:text|bytes)\s*\(/u.test(cmd)) {
    return { action: 'change', uncertain: true }
  }
  if (parts.some(part => /^git\s+(?:-C\s+\S+\s+)?commit\b/u.test(part))) return { action: 'delivery', uncertain }
  if (parts.some(part => /^(?:pytest|vitest|jest|(?:go|cargo|npm|pnpm|make)\s+test|python3?\s+-m\s+(?:pytest|unittest))\b/u.test(part))) {
    return { action: 'check', uncertain }
  }
  if (parts.some(part => /^git\s+(?:-C\s+\S+\s+)?(?:diff|status)\b/u.test(part))) return { action: 'difference', uncertain }
  if (/(?:^|\s)>{1,2}\s*(?![>&\s]|\/dev\/null)\S/u.test(cmd)) return { action: 'change', uncertain: true }
  return {}
}

const useful = ['counter', 'condition', 'gap', 'requirement', 'result', 'finding']

// Only preserve an existing operation and its receipt. A vote cannot establish success or revive a retired group.
function preservesAttempt(role: string | undefined, tags: readonly string[]): boolean {
  return (role === 'change' || role === 'check' || role === 'delivery') && tags.every(tag => tag === 'verified')
}

// Session events remain authoritative. Bound the live view by references, never by cutting a group in half.
function boundedChain(entries: TaskEntry[], limit: number) {
  const keep: TaskEntry[] = []
  for (const entry of entries.toSorted((a, b) => (b.refs[0]?.step ?? 0) - (a.refs[0]?.step ?? 0))) {
    if (entry.refs.length > limit) continue
    keep.push(entry)
    limit -= entry.refs.length
  }
  return keep
}

/** Fold only committed source references, including restored prefixes; never replay a tool or a judgement.
 * @param settings - Limits for one Session's materialized view.
 * @returns Host-only projection with no client payload.
 */
export function workProjection(settings: WorkSettings): ProjectionDefinition<'continuumWork'> {
  const enabled = settings.mode === 'active' && settings.longTaskEvidence
  const projection: ProjectionDefinition<'continuumWork'> = { key: 'continuumWork', stateSchema: workSchema, stateVersion: enabled ? 4 : 1,
    init: () => ({ refs: [], turn: 0 }),
    apply(state, event) {
      if (event.type === 'turn/start') return { refs: state.refs, turn: event.data.turn }
      if (enabled && event.type === 'user/message' && event.data.source.kind === 'continuum-work'
        && event.data.source.summary === 'Task progress check') return { ...state, pendingNotice: { id: event.data.id } }
      const pending = state.pendingNotice
      if (enabled && pending && Object.is(event.type, 'llm/dispatch')) {
        const dispatch = event.data as { prefixEnd?: number; turn?: number; step?: number }
        if (pending.prefix !== undefined && dispatch.prefixEnd === pending.prefix && dispatch.turn === state.turn
          && dispatch.step === pending.step) return { ...state, pendingNotice: undefined, advised: pending.sent }
      }
      if (enabled && pending && event.type === 'assistant/message' && !event.data.interrupted) {
        // Without a dispatch recorder the committed reply still identifies its request prefix.
        const delivered = pending.prefix === undefined || (event.data.prefixEnd === pending.prefix && pending.sent)
        state = { ...state, pendingNotice: undefined, advised: delivered }
      }
      if (enabled && event.type === 'goal/change') return { refs: [], turn: state.turn }
      if (enabled && event.type === 'continuum/history-projection' && event.data.turn === state.turn) {
        if (pending) state = { ...state, pendingNotice: { id: pending.id, prefix: event.seq,
          step: event.data.step, sent: event.data.retainedMessageIds.includes(pending.id) } }
        const work = event.data.work
        if (work?.phase !== 'settled' || work.labels?.length !== work.groups.length) return state
        const chain = new Map((state.chain ?? []).map(entry => [entry.refs[0]?.id, entry]))
        const known = new Map([...state.refs, ...[...chain.values()].flatMap(entry => entry.refs)].map(ref => [ref.id, ref]))
        for (const [i, ids] of work.groups.entries()) {
          const labels: readonly string[] = work.labels[i] ?? []
          const group = ids.flatMap(id => known.get(id) ?? [])
          const first = group[0]
          if (!first?.step || group.length !== ids.length || group.some(ref => ref.turn !== state.turn || ref.step !== first.step)) continue
          const prior = chain.get(first.id)
          if (prior && (prior.refs.length !== ids.length || prior.refs.some((ref, j) => ref.id !== ids[j]))) continue
          if (prior && ids.length > 1 && preservesAttempt(first.action, labels)) continue
          chain.delete(first.id)
          const role = useful.find(label => labels.includes(label))
          if (!role || labels.includes('needsUpdate') || labels.includes('risk')) continue
          chain.set(first.id, { role: first.action ?? role, refs: group })
        }
        return { ...state, chain: boundedChain([...chain.values()], settings.maxRefs) }
      }
      let id: string
      let step = 0
      if (event.type === 'user/message' && event.data.source.kind === 'user') id = event.data.id
      else if (event.type === 'assistant/message' && !event.data.interrupted || event.type === 'tool/result') {
        id = event.data.message.id
        step = event.data.step
      } else return state
      const ref: WorkRef = { id, time: event.time, turn: state.turn, step }
      let refs = [...state.refs, ref].slice(-settings.maxRefs)
      if (!enabled) return { turn: state.turn, refs }
      if (event.type === 'user/message') return { turn: state.turn, refs: [ref] }
      let chain = state.chain ?? []
      if (event.type === 'assistant/message') {
        const calls = event.data.message.content.filter(block => block.type === 'tool-call')
        const actions = calls.map(operation)
        if (actions.some(row => row.action === 'workspace')) return { refs: [ref], turn: state.turn }
        if (calls.length === 1) Object.assign(ref, actions[0])
        else {
          const action = ['change', 'delivery', 'check', 'difference'].find(kind => actions.some(row => row.action === kind))
          if (action) { ref.action = action; ref.uncertain = true }
        }
        if (ref.action) {
          const change = ref.action === 'change' || ref.action === 'delivery'
          const stale = (prior: WorkRef, role = prior.action) => {
            if (prior.step >= step || prior.turn !== state.turn) return false
            if (ref.target && prior.target && ref.target !== prior.target) return false
            return role === ref.action || (change && (prior.target !== undefined
              || ['check', 'difference', 'delivery', 'result', 'finding'].includes(role ?? '')))
          }
          // Forget superseded nominations in both views; a cached judgement cannot put them back.
          const removed = new Set(chain.flatMap(entry => entry.refs[0] && stale(entry.refs[0], entry.role)
            ? entry.refs.map(row => row.id) : []))
          refs = refs.filter(row => !removed.has(row.id) && !stale(row))
          chain = chain.filter(entry => !entry.refs.some(row => removed.has(row.id)))
          if (calls.length < settings.maxRefs) chain = boundedChain([{ role: ref.action, refs: [ref] }, ...chain], settings.maxRefs)
        }
      } else {
        const active = chain.find(entry => entry.refs[0]?.step === step && entry.refs[0].action)
        if (active) chain = boundedChain(chain.map(entry => entry === active
          ? { ...entry, refs: [...entry.refs, ref] } : entry), settings.maxRefs)
      }
      return { turn: state.turn, refs, chain, advised: (!ref.action || ref.action === 'difference') && state.advised }
    },
  }
  if (!enabled) return projection
  return { ...projection, apply(state, event) {
    const next = projection.apply(state, event)
    if (next === state) return state
    const held = (value: WorkState) => new Set([...value.refs, ...value.chain?.flatMap(item => item.refs) ?? []].map(row => row.id))
    const visible = held(next)
    const invalidated = (state.invalidated ?? []).filter(row => !visible.has(row.id))
    const reason = event.type === 'goal/change' ? 'goal-change' : event.type === 'user/message' ? 'new-user-message'
      : event.type === 'turn/start' ? 'new-turn' : event.type === 'continuum/history-projection' ? 'judgement'
        : event.type === 'assistant/message' && event.data.message.content.some(block => block.type === 'tool-call'
          && operation(block).action === 'workspace') ? 'workspace-change' : undefined
    const capacity = new Set(state.refs.slice(0, Math.max(0, state.refs.length + 1 - settings.maxRefs)).map(row => row.id))
    for (const id of held(state)) if (!visible.has(id)) {
      invalidated.push({ id, seq: event.seq, reason: reason ?? (capacity.has(id) ? 'reference-limit' : 'superseded') })
    }
    return invalidated.length ? { ...next, invalidated: invalidated.slice(-settings.maxRefs) } : next
  } }
}

export interface WorkGroup {
  readonly ids: readonly string[]
  readonly priority: number
  readonly related?: boolean
  readonly recurring?: boolean
  readonly repeatedRead?: boolean
  readonly currentAttempt?: boolean
  readonly failed?: boolean
  readonly repeatedLookup?: boolean
  readonly resultCandidate?: boolean
  readonly replayRound?: boolean
  readonly jointEvidence?: boolean
  readonly readEvidence?: () => boolean
  readonly taskEvidence?: boolean
  readonly taskRole?: string
  readonly sourceStep?: number
  readonly coveredBy?: string
  readonly uncertain?: boolean
  readonly target?: string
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
  const extend = settings.mode === 'active' && settings.longTaskEvidence === true
  const anchors = new Map<string, string>()
  if (extend && state.turn === position.turn) for (const { role, refs: group } of state.chain ?? []) {
    if ((group.length < 2 && !useful.includes(role)) || group.some(row => row.turn !== position.turn || row.time < earliest)) continue
    anchors.set(JSON.stringify(group.map(row => row.id)), role)
    for (const row of group) refs.set(row.id, row)
  }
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
      if (extend && ref.action === 'change') latestLookup.clear()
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
    const change = extend && ref.action === 'change'
    const stale = observations.some(({ key, file, window }) => (!change && key !== undefined && observed.has(key))
      || (file !== undefined && (workspaceChanged || (!change && (replaced.has(file) || (!window && touched.has(file)))))))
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
    const excerpted = extend && feedback.some(row => row.content.some(block =>
      block.type === 'text' && block.text.length > MAX_EXECUTION_RECORD_CHARS))
    const uncertain = extend && (ref.uncertain || excerpted)
    const failed = extend && feedback.some(row => row.isError || row.content.some(block => block.type === 'text'
      && /\[(?:exit code: [1-9]\d*\]|timed out |killed by signal:)/iu.test(block.text)))
    const resultCandidate = usable && !uncertain && observations.every(item => !item.masked)
    const receipt = !latestReceipt && usable && calls.some((call, index) => {
      if (call.name === 'write' || call.name === 'edit') return true
      const item = observations[index]
      if (!item?.transition) return false
      // Later shell commands can hide the exit status. Only elevate evidence tied to this target.
      return paired[index]?.content.some(block => block.type === 'text' && block.text.trim()
        && (!item.masked || (item.target && block.text.split(/[^\w./-]+/u).includes(item.target))))
    })
    if (receipt) latestReceipt = true
    groups.push({ ids, priority: receipt ? -1 : groups.length === 0 ? 0 : 2, related, resultCandidate,
      ...(extend && ref.turn === position.turn ? { sourceStep: ref.step } : {}),
      ...(failed ? { failed: true } : {}), ...(uncertain ? { uncertain: true } : {}), ...(ref.target ? { target: ref.target } : {}) })
  }
  const progress = new LookupProgress()
  const repeats = new Set<string>()
  for (const { id, tool, result } of lookups.reverse()) {
    const before = progress.count
    if (progress.observe(tool, result)) followUps.add(id)
    else if (progress.count !== before) repeats.add(id)
  }
  return { ...position, current, ...(extend ? { longTaskEvidence: true } : {}), groups: groups.map((group) => {
    if (extend && group.ids[0] && stable.has(group.ids[0]) && group.resultCandidate && !state.advised) {
      group = { ...group, repeatedRead: true }
    }
    const taskRole = extend && anchors.get(JSON.stringify(group.ids))
    if (taskRole) {
      const currentAttempt = !state.advised && state.refs.some(ref => ref.id === group.ids[0] && ref.step === position.step - 1)
      return { ...group, taskRole, taskEvidence: true, currentAttempt, priority: Math.min(1, group.priority) }
    }
    const id = group.ids[0]
    if (!id || group.priority !== 2) return group
    if (repeats.has(id)) return { ...group, repeatedLookup: true }
    if (followUps.has(id)) return { ...group, priority: 1 }
    return group.resultCandidate && stable.has(id) ? { ...group, recurring: true } : group
  }) }
}

/** Keep every member or skip the group. Long task receipts may use marked excerpts.
 * Exclude reasoning and unverified lookups from work classification.
 * @param plan - Eligible original groups.
 * @param messages - Current message surface.
 * @param maxBytes - Combined UTF-8 candidate limit.
 * @param query - Active user question, used to locate original passages for the decision.
 * @returns Complete bounded quotes with their original identifiers.
 */
export function workRows(plan: WorkPlan, messages: readonly Message[], maxBytes: number, query = '') {
  const terms = [...evidenceTerms(query)].sort((a, b) => b.length - a.length)
  const byId = new Map<string, Message>(messages.map(message => [message.id, message]))
  const rows: { ids: readonly string[]; text: string; replayRound?: boolean; jointEvidence?: boolean }[] = []
  const imported = plan.groups.filter(group => group.replayRound)
  const reserved = Math.floor(maxBytes * imported.length / Math.max(1, plan.groups.length))
  const historyRows: typeof rows = []
  const weights = imported.map(group => group.ids.map((id) => {
    const m = byId.get(id)
    return m?.role === 'user' ? 2 : 1
  }))
  let slots = weights.flat().reduce<number>((total, w) => total + w, 0)
  let left = reserved
  for (const [index, group] of imported.entries()) {
    if (!group.readEvidence?.()) continue
    const lines: string[] = []
    for (const [member, id] of group.ids.entries()) {
      const message = byId.get(id)
      if (!message || (message.role !== 'user' && message.role !== 'assistant')) break
      const value = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(' ')
      const weight = weights[index]?.[member] ?? 1
      const width = Math.floor(left * weight / Math.max(1, slots)) - 1
      slots -= weight
      const prefix = `${message.role}: `
      const text = historyQuote(value, terms, width - prefix.length)
      // A legitimate empty native message still belongs to the round. Never substitute for clipped nonempty text.
      if (!text.trim() && (value.trim() || width < prefix.length)) break
      lines.push(prefix + text)
      left -= prefix.length + Buffer.byteLength(text) + 1
    }
    if (lines.length !== group.ids.length) continue
    const text = lines.join('\n')
    historyRows.push({ ids: group.ids, text, replayRound: true })
    maxBytes -= Buffer.byteLength(text)
  }
  for (const group of plan.groups) {
    if (group.replayRound) continue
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
        if (block.type === 'text') parts.push(plan.longTaskEvidence && message.role === 'tool' && !group.readEvidence
          ? executionRecordContent(block.text) : block.text)
        if (block.type === 'tool-call') {
          const lookup = ['memory_search', 'history_search', 'history_read', 'search_shared_history', 'reflex_memory'].includes(block.name)
          if (ids.has(block.id) || (lookup && !group.readEvidence)) skip = true
          ids.add(block.id)
          const intent = plan.longTaskEvidence && !lookup ? operation(block).action : undefined
          parts.push(intent ? `${block.name} (${intent} attempt; verify the outcome separately)` : block.name)
        }
      }
      quotes.push(`${message.role}: ${parts.join(' ')}`)
    }
    if (skip || ids.size) continue
    const text = quotes.join('\n')
    const bytes = Buffer.byteLength(text)
    if (bytes > maxBytes) continue
    rows.push({ ids: group.ids, text, ...(group.jointEvidence ? { jointEvidence: true } : {}) })
    maxBytes -= bytes
  }
  return [...rows, ...historyRows]
}

/** Offer a check at an observed failure, a post-change inspection or a repeated observation without requiring a new vote.
 * @param plan - Current authorized task evidence in descending source order.
 * @param pending - Newly admitted advice for this step, not the historical reminder tail.
 * @returns A notice that must fit with both the observation and the operation, or no intervention.
 */
export function taskProgress(plan: WorkPlan, pending: readonly UserMessage[] = []): { plan: WorkPlan; notice: UserMessage } | undefined {
  if (!plan.longTaskEvidence || plan.shadow || !plan.current()) return undefined
  const latest = plan.groups.find(group => !group.readEvidence)
  if (!latest?.ids[0] || (!latest.repeatedRead && !latest.currentAttempt)) return undefined
  const actions = plan.groups.filter(group => group.taskEvidence && ['change', 'difference', 'check', 'delivery'].includes(group.taskRole ?? ''))
  const previous = actions.filter(group => group !== latest && (!latest.target || !group.target || group.target === latest.target))
  const last = previous.find(group => latest.target && group.target === latest.target) ?? previous[0]
  let next: string
  const requires = [latest.ids[0]]
  if (latest.currentAttempt && latest.failed && ['check', 'delivery', 'change'].includes(latest.taskRole ?? '')) {
    next = 'The latest operation includes a failed attempt. Isolate its cause and check what actually changed before retrying.'
  } else if (latest.currentAttempt && latest.taskRole === 'difference' && !latest.failed && last?.taskRole === 'change') {
    next = 'Compare this inspection with the change attempt. If the intended difference is present, select a focused verification of it.'
    if (!last.ids[0]) return undefined
    requires.push(last.ids[0])
  } else if (latest.repeatedRead && last?.ids[0]) {
    const check = last.failed ? 'Inspect the last failed attempt and isolate its cause before repeating it.'
      : last.taskRole === 'delivery' ? 'Check the delivery receipt against the requested outcome. Do not infer success from an attempt.'
        : last.taskRole === 'check' ? 'Compare the verification attempt with the remaining requirements and identify any untested change.'
          : 'Check the change attempt against the current difference, then verify the affected behavior or identify the missing prerequisite.'
    next = `The same observation returned unchanged text. ${check}`
    requires.push(last.ids[0])
  } else return undefined
  const notice = createUserMessage({ source: { kind: 'continuum-work', form: 'notice', summary: 'Task progress check' },
    content: [{ type: 'text', text: next }] })
  const duplicate = latest.currentAttempt && latest.failed && latest.ids.length === 2 && latest.sourceStep === plan.step - 1
    ? pending.find(m => String(m.source.kind) === 'system3-supervision' && 'rule' in m.source && m.source.rule === 'repeated-error') : undefined
  const reminder = { ids: [notice.id], priority: 1, requires, ...(duplicate ? { coveredBy: duplicate.id } : {}) }
  return { plan: { ...plan, notice: notice.id, groups: [...plan.groups, reminder] }, notice }
}

/** Reuse an independent history finding only for a complete group still offered by this step.
 * @param plan - Current authorized history window.
 * @param evidence - Original settled ballot, possibly containing obsolete task groups.
 * @param rows - Exact message groups eligible for the present judgement.
 * @returns A history plan without treating a partial cache hit as a newly settled request.
 */
export function reuseHistoryAnswers(plan: WorkPlan, evidence: WorkJudgement, rows: readonly Pick<WorkGroup, 'ids'>[]): WorkPlan {
  const labels = evidence.labels
  if (evidence.phase !== 'settled' || labels?.length !== evidence.groups.length || !plan.current()) return plan
  const keys = evidence.groups.map(ids => JSON.stringify(ids))
  if (new Set(keys).size !== keys.length) return plan
  const offered = new Set(rows.map(row => JSON.stringify(row.ids)))
  const eligible = new Set(plan.groups.filter(group => group.readEvidence?.()).map(group => JSON.stringify(group.ids)))
  const keep = (_: unknown, i: number) => offered.has(keys[i] ?? '') && eligible.has(keys[i] ?? '')
  const groups = evidence.groups.filter(keep)
  if (groups.length === keys.length) return applyWorkAnswers(plan, evidence, false).plan
  // Never renumber a joint judgement or transfer a correction to a different anchor.
  if (!groups.length || labels.some(row => row.some(tag => tag.includes(':') || tag === 'needsUpdate'))) return plan
  const partial = { ...evidence, groups, labels: labels.filter(keep) }
  const { evidence: applied, ...updated } = applyWorkAnswers(plan, partial, false).plan
  if (applied !== partial) return plan
  return { ...updated, historyVotes: [...updated.historyVotes ?? [], partial] }
}

/** Apply only exact bindings. Advice never substitutes for the cited messages.
 * @param plan - Local selection.
 * @param evidence - Classified sources and their labels.
 * @param advice - Whether to surface decision-specific gaps.
 * @returns Updated priorities and an optional source-dependent notice.
 */
export function applyWorkAnswers(plan: WorkPlan, evidence: WorkJudgement, advice: boolean): { plan: WorkPlan; notice?: UserMessage } {
  const labels = evidence.labels
  if (!labels || labels.length !== evidence.groups.length) return { plan }
  const byGroup = new Map(evidence.groups.map((ids, i) => [JSON.stringify(ids), labels[i]]))
  const matches = plan.groups.filter(g => byGroup.has(JSON.stringify(g.ids)))
  if (byGroup.size !== labels.length || matches.length !== labels.length) return { plan }
  // A later work receipt must not erase an independent settled window of history.
  if ((plan.evidence || plan.historyVotes?.length) && plan.evidence !== evidence
    && plan.groups.some(g => g.replayRound || g.jointEvidence)) {
    const historyVotes = [...plan.historyVotes ?? [], ...plan.evidence ? [plan.evidence] : []].flatMap((previous) => {
      if (previous.phase !== 'settled' || previous.labels?.length !== previous.groups.length) return []
      // Preserve the ballot's positions. A joint vote still needs its tag on every member at projection time.
      const masked = previous.groups.map(ids => byGroup.has(JSON.stringify(ids)))
      if (!masked.some(Boolean)) return [previous]
      const labels = previous.labels.map((tags, i) => masked[i] ? [] : tags)
      return labels.some(tags => tags.length) ? [{ ...previous, labels }] : []
    })
    plan = { ...plan, historyVotes }
  }
  const gaps = new Set<string>()
  const sources: string[] = []
  const groups = plan.groups.map((group) => {
    const tags = byGroup.get(JSON.stringify(group.ids))
    if (!tags) return group
    const at = group.sourceStep ? `At step ${group.sourceStep}${group.failed ? ' (failed attempt)' : ''}: ` : ''
    for (const label of tags) {
      if (label === 'counter') gaps.add(at + 'Compare the returned evidence with the assumption it challenges.')
      if (label === 'gap') gaps.add(at + (group.failed ? 'Identify the failure before retrying. Do not count this attempt as a pass.'
        : 'Compare the result with the requested behavior. Verify what the result does not establish.'))
      if (label === 'repeat') gaps.add(at + 'Use the previous result unless the input or target has changed.')
      if (label === 'risk') gaps.add(at + 'Recheck the current target and authorization before acting.')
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
    const retainEvidence = tags.some(t => useful.includes(t))
    const ordinary = plan.longTaskEvidence && evidence.phase === 'settled' && group.ids.length > 1
    const protectedAttempt = ordinary && !group.readEvidence && preservesAttempt(group.taskRole, tags)
    return { ...group, priority: rank, ...(group.readEvidence || ordinary ? { retainEvidence } : {}),
      ...(group.taskEvidence && !protectedAttempt && (!retainEvidence || correction || tags.includes('risk') || tags.includes('needsUpdate'))
        ? { taskEvidence: false } : {}),
      ...(correction ? { requires: [...group.requires ?? [], correction] } : {}) }
  })
  if (!advice || !gaps.size) return { plan: { ...plan, groups, evidence } }
  if (plan.longTaskEvidence && labels.some(row => row.includes('repeat'))) {
    const action = groups.find(group => group.taskEvidence && group.taskRole === 'change')?.ids[0]
    if (action && !groups.some(group => group.taskEvidence && ['check', 'delivery'].includes(group.taskRole ?? ''))) {
      gaps.add('Before investigating again, verify the current change or identify the specific missing prerequisite.')
      sources.push(action)
    }
  }
  const notice = createUserMessage({ source: { kind: 'continuum-work', form: 'notice', summary: 'Work evidence to check' },
    content: [{ type: 'text', text: [...gaps].join(' ') }] })
  const reminder = { ids: [notice.id], priority: 1, requires: sources }
  return { plan: { ...plan, evidence, notice: notice.id, groups: [...groups, reminder] }, notice }
}
