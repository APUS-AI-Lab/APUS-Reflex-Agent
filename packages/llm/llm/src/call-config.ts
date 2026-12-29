/**
 * Conversation call configuration and freeze utilities. Provider routing,
 * model, reasoning effort, and sampling values are request-header state that
 * can affect cache reuse; request waterfalls replace them and the loop logs
 * changed snapshots instead of allowing silent per-call drift.
 * @module dsh-llm/call-config
 */

import type { GenerateOptions } from './types.ts'
import type { ReasoningEffortId } from './brand.ts'

/** Realm key of the request identities shared by every copy of this module. */
const AGENT_LOOP_REQUESTS_SYMBOL = 'dsh.llm.agent-loop-requests'

/** Realm key of the request prefix ends shared by every copy of this module. */
const AGENT_LOOP_REQUEST_PREFIX_ENDS_SYMBOL = 'dsh.llm.agent-loop-request-prefix-ends'

/**
 * Identities of request objects assembled by dsh-agent-loop.
 *
 * One process can load this module twice: the running Host resolves workspace
 * imports to `src`, while a plugin shipped as a deployment copy resolves the
 * same package to `lib`. A module-local `WeakSet` then holds the marks in one
 * copy and answers the lookup from the other, so every loop-built request
 * looks like a hand-built one and a recorder reading this predicate skips the
 * calls it was meant to observe. The table lives on the realm so both copies
 * agree on the same objects.
 */
function agentLoopRequests(): WeakSet<GenerateOptions> {
  const key = Symbol.for(AGENT_LOOP_REQUESTS_SYMBOL)
  const existing: unknown = Reflect.get(globalThis, key)
  if (existing instanceof WeakSet) return existing
  const value = new WeakSet<GenerateOptions>()
  Reflect.set(globalThis, key, value)
  return value
}

/**
 * Last committed session seq each loop-built request was derived from, keyed
 * by request identity. The table lives on the realm for the same reason as
 * {@link agentLoopRequests}: the loop marks the request in one module copy
 * while a recorder in another copy reads it at the `llm/stream` waterfall.
 */
function agentLoopRequestPrefixEnds(): WeakMap<GenerateOptions, number> {
  const key = Symbol.for(AGENT_LOOP_REQUEST_PREFIX_ENDS_SYMBOL)
  const existing: unknown = Reflect.get(globalThis, key)
  if (existing instanceof WeakMap) return existing as WeakMap<GenerateOptions, number>
  const value = new WeakMap<GenerateOptions, number>()
  Reflect.set(globalThis, key, value)
  return value
}

// TODO(call-config-shape): Revisit which fields are epoch-level for cache reuse
// and where provider-specific request options belong.
/**
 * Provider, model, reasoning effort, and sampling scalars of one conversation's
 * requests. Every field maps 1:1 onto the same-named `GenerateOptions` field;
 * the loop builds requests from the logged header rather than accepting these
 * per call.
 */
export interface LlmCallConfig {
  provider: string
  model: string
  reasoningEffort?: ReasoningEffortId
  temperature?: number
  maxTokens?: number
  stop?: string[]
}

/**
 * Effective config fields supplied by exact-model adapter resolution rather
 * than by the caller's request proposal.
 */
export interface LlmCallConfigAdapterDefaults {
  reasoningEffort?: true
  maxTokens?: true
}

/**
 * Field-wise equality over {@link LlmCallConfig} — the comparison a caller
 * runs to decide whether a proposed configuration is a real change (worth a
 * logged header snapshot) or the held one restated.
 * @param a - one configuration.
 * @param b - the other.
 * @returns whether every field (including the `stop` list, element-wise) matches.
 */
export function callConfigEquals(a: LlmCallConfig, b: LlmCallConfig): boolean {
  if (
    a.provider !== b.provider
    || a.model !== b.model
    || a.reasoningEffort !== b.reasoningEffort
    || a.temperature !== b.temperature
    || a.maxTokens !== b.maxTokens
  ) return false
  if (a.stop === undefined || b.stop === undefined) return a.stop === b.stop
  return a.stop.length === b.stop.length && a.stop.every((s, i) => s === b.stop?.[i])
}

/**
 * Mark one exact request object as assembled by dsh-agent-loop.
 * @param request - loop-owned request envelope before LLM dispatch.
 * @returns the same request object marked as created by the agent loop, whichever copy of this module made it.
 */
export function markAgentLoopRequest<T extends GenerateOptions>(request: T): T {
  agentLoopRequests().add(request)
  return request
}

/**
 * Test whether the exact request object was assembled by dsh-agent-loop.
 * The answer comes from the realm-wide table, so a copy of this module that
 * did not receive the mark still recognizes it.
 * @param request - request envelope observed at the LLM waterfall.
 * @returns whether {@link markAgentLoopRequest} recorded this object.
 */
export function isAgentLoopRequest(request: GenerateOptions): boolean {
  return agentLoopRequests().has(request)
}

/**
 * Record the last committed session event seq the loop built this request
 * from. The recorder reads it later at the `llm/stream` waterfall, after
 * middleware may have yielded and the session log may have advanced with
 * log-only events that were not part of this request.
 * @param request - loop-owned request envelope.
 * @param prefixEnd - last committed session event seq the request derives from.
 */
export function recordAgentLoopRequestPrefixEnd(request: GenerateOptions, prefixEnd: number): void {
  agentLoopRequestPrefixEnds().set(request, prefixEnd)
}

/**
 * Read the session event seq a loop-built request is recorded as derived from.
 * @param request - request envelope observed at the LLM waterfall.
 * @returns the recorded prefix end, or `undefined` for a request without one.
 */
export function agentLoopRequestPrefixEnd(request: GenerateOptions): number | undefined {
  return agentLoopRequestPrefixEnds().get(request)
}
