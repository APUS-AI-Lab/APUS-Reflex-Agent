/**
 * JSON-RPC methods and notifications for out-of-process harness SDKs.
 * The surrounding context owns plugins, persistence, and configured adapters.
 *
 * @module @deepseek-ai/dsh-sdk-jsonrpc-server/server
 */

import type { Context } from '@deepseek-ai/cordis'
import { isAbsolute, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent, AgentHandle, AgentSetup } from '@deepseek-ai/dsh-agent'
import { admitEncodedImages, isAttachmentError, type EncodedImageAttachment, type FileAttachmentRef, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { createUserMessage, ReasoningEffortId, type ContentBlock, type LlmRuntime } from '@deepseek-ai/dsh-llm'
import { carrierKeyOf, type Scoped } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
// Replay reads the event declarations without loading these providers.
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-continuum'
import type SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { SubagentRunEndInfo } from '@deepseek-ai/dsh-subagent'
import * as LlmDeepSeek from '@deepseek-ai/dsh-llm-deepseek-api-key'
import type {
  DebugHistoryReplayParams,
  DebugHistorySettledReuse,
  DebugHistoryReplayResult,
  DebugReplayAttachmentCounts,
  DeploymentFacts,
  InitializeParams,
  InitializeResult,
  JsonRpcTransportPeer,
  RuntimeConfigurationFacts,
  SdkSessionSettlement,
  SessionCancelParams,
  SessionCancelResult,
  SessionDispatchesParams,
  SessionDispatchesResult,
  SessionMonitorContext,
  SessionMonitorStatusResult,
  SessionEventNotification,
  SessionHistoryContentBlock,
  SessionHistoryMessage,
  SessionHistoryTimeline,
  SessionPromptParams,
  SessionPromptResult,
  SessionRequestViewParams,
  SessionRequestViewResult,
  SessionReleaseParams,
  SessionReleaseResult,
  SdkEncodedImageBlock,
  SdkRequestViewRefusal,
  SubagentFinishedNotification,
  SubagentStartedNotification,
} from '@deepseek-ai/dsh-sdk-protocol'
import { parseDebugHistoryReplayResult, SDK_NATIVE_REPLAY_PRESSURE_CAPABILITY, SDK_REQUEST_VIEW_CAPABILITY, SDK_SESSION_MONITOR_CAPABILITY, SDK_SESSION_RELEASE_CAPABILITY } from '@deepseek-ai/dsh-sdk-protocol'
import { canonicalHeader, headerEquals, openReplayTurn, SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { EpochHeader, Session, SessionEvent, SessionMessageProjection } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-user-approval'
import {
  buildRequestView,
  installRequestDispatchRecorder,
  RequestViewError,
  RequestViewUnsupportedError,
  type RequestDispatchRecorder,
} from './request-view.ts'
import { buildHistorySeed, canonicalHistoryJson, HistoryReplayWriter, historySourceTimes, isReplaySource, parseHistoryTimeline, parseStoredHistoryTimeline } from './history.ts'

/**
 * The one Continuum surface this server needs: the promise that an Agent's
 * queued observations have settled. Declared here structurally so the SDK
 * server does not take a production dependency on the memory service.
 */
interface SettledObservations {
  whenSettled(agent: Agent): Promise<void>
}

/** Diagnostic fields stored only on the replay event, never in a prompt or the RPC receipt. */
interface ReplayIndexFailure {
  readonly recordId: string
  readonly revision: number
  readonly phase: string
  readonly kind: string
  readonly inputBytes: number
  readonly outputBytes?: number
  readonly elapsedMs: number
  readonly recovered: boolean
}

/** The Continuum capability used by history admission; no production import is loaded when absent. */
interface HistoryContinuumMemory {
  supportsHistorySnapshot?(): boolean
  freezeHistorySnapshot?(agent: Agent, events: readonly SessionEvent[], prefixSha256: string): Promise<string>
  checkHistorySnapshot?(source: SessionId, prefixSha256: string, id: string): Promise<void>
  mountHistorySnapshot?(agent: Agent, source: SessionId, prefixSha256: string, id: string): Promise<void>
  replayAdmissionLimit?(): number | undefined
  replayBatchSize?(): number
  replayIndexOverlapBytes?(): number
  admitReplayWindow?(
    agent: Agent,
    scope: { readonly replayId: string; readonly afterSeq: SessionSeq; readonly concurrency: number },
    write: () => Promise<void>,
    signal: AbortSignal,
  ): Promise<{ indexed: Promise<void>; recheck?: () => Promise<boolean> }>
  admitReplayedHistory(
    agent: Agent,
    scope?: { readonly replayId: string; readonly afterSeq: SessionSeq; readonly concurrency?: number; readonly settledReuse?: true },
    write?: () => Promise<void>,
    signal?: AbortSignal,
    nextWindow?: () => Promise<void>,
  ): Promise<void>
  appendReusedReplayEvidence?(agent: Agent, input: {
    readonly sourceSessionId: SessionId
    readonly sourceEvents: readonly SessionEvent[]
    readonly sourceSeqs: readonly (readonly [SessionSeq, SessionSeq])[]
  }): { writes: number; records: number; classifications: number; candidateResults: number }
  reconcileReplayIndexes?(
    agent: Agent, events: readonly SessionEvent[], signal: AbortSignal,
  ): Promise<{ complete: boolean; changed: boolean; indexFailures?: readonly ReplayIndexFailure[] }>
  supportsReplayTurnAdmission?(): boolean
  bindReplaySourceTimes?(session: Session, lookup: ReturnType<typeof historySourceTimes>['lookup']): () => void
  state?(): { readonly enabled: boolean; readonly mode: string }
  runtimeConfiguration?(): NonNullable<RuntimeConfigurationFacts['memory']>
}

type ReplayAttachment = Extract<SessionHistoryContentBlock, { type: 'file' | 'image' }>

interface SdkNativeMonitorStatus {
  statusForSession?(sessionId: string, runId: string): Omit<SessionMonitorStatusResult, 'sessionId' | 'runId'> | undefined
}

interface SdkNativePromptMonitor {
  trackTurn(session: Session, identity: SessionMonitorContext, messageId: string): Promise<void>
  finish(runId: string, status: 'failed' | 'cancelled'): Promise<void>
}

interface SdkNativeReplayMonitor extends SdkNativePromptMonitor {
  assertReplayCapacity?(): void
  beginReplay(session: Session, identity: SessionMonitorContext): Promise<void>
  assertReplayRunAvailable(root: string, identity: SessionMonitorContext): void
  bindReplayTurn(session: Session, identity: SessionMonitorContext, messageId: string): Promise<void>
  resumeReplay(
    session: Session, identity: SessionMonitorContext, events: readonly SessionEvent[], firstSource: number,
    isHistorySource: (event: SessionEvent) => boolean,
  ): Promise<() => void>
}

function parseSdkMonitorContext(value: unknown, sessionId: string): SessionMonitorContext | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('monitorContext must be an object')
  const input = value as Record<string, unknown>
  if (input.rootSessionId !== sessionId) throw new TypeError('monitorContext rootSessionId must match the prompt Session')
  const string = (item: unknown): item is string => typeof item === 'string' && !!item.trim()
    && Array.from(item).length <= 256 && !/[\u0000-\u001f\u007f]/.test(item)
  const {
    runId, traceUserId, triggerKind, evaluationId, caseId, requestId, traceUserIdSource,
    benchmark, datasetVersion, datasetSha256, runUser, harness,
  } = input
  // Manual, schedule and condition are registered by their owning producers, not by SDK callers.
  if (input.version !== 1 || !string(runId) || !string(traceUserId) || (triggerKind !== 'sdk' && triggerKind !== 'evaluation' && triggerKind !== 'debug-replay')) {
    throw new TypeError('invalid SDK monitor identity')
  }
  if ((requestId !== undefined && !string(requestId)) || (benchmark !== undefined && !string(benchmark))
    || (datasetVersion !== undefined && !string(datasetVersion))
    || (datasetSha256 !== undefined && !string(datasetSha256)) || (runUser !== undefined && !string(runUser))
    || (harness !== undefined && !string(harness))
    || (traceUserIdSource !== undefined && traceUserIdSource !== 'explicit'
      && traceUserIdSource !== 'account-hour' && traceUserIdSource !== 'hour-only')) {
    throw new TypeError('invalid SDK monitor request or attribution')
  }
  const identity: SessionMonitorContext = { version: 1, rootSessionId: sessionId, runId, traceUserId, triggerKind,
    ...(requestId === undefined ? {} : { requestId }),
    ...(traceUserIdSource === undefined ? {} : { traceUserIdSource }),
    ...(benchmark === undefined ? {} : { benchmark }),
    ...(datasetVersion === undefined ? {} : { datasetVersion }),
    ...(datasetSha256 === undefined ? {} : { datasetSha256 }),
    ...(runUser === undefined ? {} : { runUser }),
    ...(harness === undefined ? {} : { harness }),
  }
  if (triggerKind === 'evaluation') {
    if (!string(evaluationId) || !string(caseId)) throw new TypeError('evaluation monitoring requires a real evaluationId and caseId')
    return { ...identity, evaluationId, caseId }
  }
  if (evaluationId !== undefined || caseId !== undefined) throw new TypeError('ordinary SDK monitoring cannot claim evaluation coordinates')
  return identity
}

interface RuntimeJevSelector {
  runtimeConfiguration?(): Omit<NonNullable<RuntimeConfigurationFacts['jev']>, 'enabled'>
}

interface BootRuntimeFacts {
  readonly instanceId: DeploymentFacts['instanceId']
  artifactIdentity(): Pick<DeploymentFacts, 'sourceCommit' | 'worktreeState' | 'artifactDigest'>
}

/** The Reflex switch the handshake reads; no production import is loaded when absent. */
interface RuntimeReflex {
  isEnabled?(): boolean
}

/**
 * The one compaction surface history replay uses, declared structurally:
 * servers without an automatic pressure policy replay sources without
 * compacting, and those without a route cannot claim pressure succeeded.
 */
interface ReplayCompaction {
  replayPressurePolicyIdentity?(target: { provider: string; model: string }): string
  assessPressure?(agent: Agent, signal?: AbortSignal): Promise<{
    routeKnown: boolean
    totalTokens: number
    thresholdTokens?: number
    required: boolean
    compactable: boolean
    reason?: 'route-unknown' | 'below-threshold' | 'no-safe-range' | 'summary-disabled'
  }>
  compactIfNeeded(agent: Agent, trigger: 'pressure', signal: AbortSignal): Promise<{
    compactionId: string
    endSeq: SessionSeq
  } | null>
}

/** Durable pressure evidence attached to one replayed turn's progress record. */
interface ReplayPressureProgress {
  pressureTokens?: number
  thresholdTokens?: number
  /** Pressure measured after a successful compaction; absent on other outcomes. */
  pressureAfterTokens?: number
  pressureOutcome: 'below-threshold' | 'compacted' | 'failed'
  pressureFailure?: 'route-unknown' | 'assessment-failed' | 'no-safe-range' | 'summary-disabled' | 'compaction-failed' | 'still-pressured'
  compactionId?: string
  compactionThroughSeq?: SessionSeq
}

interface SessionRecord {
  handle: AgentHandle
  cwd: string
  agentPreset: string | undefined
}

type SessionOpenParams = SessionPromptParams & { historyMessages?: SessionHistoryMessage[] }
type NativeHistoryParams = Omit<DebugHistoryReplayParams, 'replayId'>

// Only reuse a digest for the very same frozen event objects, not for another log with the same id or length.
const historyDigests = new WeakMap<SessionEvent, { events: readonly SessionEvent[]; sha256: string }>()
function historyDigest(events: readonly SessionEvent[]): string {
  const last = events.at(-1)
  const known = last && historyDigests.get(last)
  if (known && known.events.length === events.length && events.every((event, i) => event === known.events[i])) return known.sha256
  const hash = createHash('sha256')
  for (const event of events) hash.update(JSON.stringify(event)).update('\n')
  const sha256 = hash.digest('hex')
  if (last && events.every(Object.isFrozen)) historyDigests.set(last, { events: [...events], sha256 })
  return sha256
}

/** The inherited success is evidence for the base, never permission to prompt the child. */
function inheritedSnapshot(events: readonly SessionEvent[]) {
  const cut = events.findIndex(event => event.type === 'session/end-seed' && event.data.inherited === true)
  const end = events[cut - 1]
  return end?.type === 'debug/history-replay' && end.data.receipt.snapshotId ? end : undefined
}

interface ReplayFingerprint {
  readonly input: string
  readonly configuration: string
}

function encodeReplayFingerprint(identity: ReplayFingerprint): string {
  return `v2:${identity.input}:${identity.configuration}`
}

function assertReplayFingerprint(saved: string, identity: ReplayFingerprint, replayId: string): void {
  const storedInput = saved.startsWith('v2:') ? saved.split(':')[1]
    : saved.startsWith('{') ? createHash('sha256').update(saved).digest('hex') : saved
  if (storedInput !== identity.input) throw new Error(`replayId "${replayId}" was already used with different history parameters`)
  if (saved.startsWith('v2:') && saved !== encodeReplayFingerprint(identity)) {
    throw new Error(`replayId "${replayId}" was already used with a different replay configuration`)
  }
}

interface HistoryReplayRequest {
  readonly fingerprint: string
  readonly task: Promise<DebugHistoryReplayResult>
}

function sessionReleaseParams(params: Record<string, unknown> | undefined): SessionReleaseParams {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new TypeError('session/release requires a non-empty sessionId')
  }
  const force = params?.force
  if (force !== undefined && typeof force !== 'boolean') {
    throw new TypeError('session/release force must be a boolean')
  }
  return { sessionId, ...(force === undefined ? {} : { force }) }
}

/** Validate the wire params of one `session/cancel` request. */
function cancelParams(params: Record<string, unknown> | undefined): SessionCancelParams {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new TypeError('session/cancel requires a non-empty sessionId')
  }
  return { sessionId }
}

function encodedImage(block: SessionPromptParams['contentBlocks'][number]): block is SdkEncodedImageBlock {
  return block.type === 'image' && 'data' in block
}

async function durablePromptContent(ctx: Context, blocks: SessionPromptParams['contentBlocks']): Promise<ContentBlock[]> {
  const images = blocks.filter(encodedImage)
  if (images.length === 0) return blocks as ContentBlock[]
  const attachments = ctx.get('attachments')
  if (attachments === undefined) throw new Error('SDK image prompt requires an attachment store')
  const refs = await admitEncodedImages(attachments, images.map((image): EncodedImageAttachment => ({
    data: image.data,
    mediaType: image.mimeType,
  })))
  let next = 0
  return blocks.map(block => encodedImage(block)
    ? { type: 'image', attachment: refs[next++] as ImageAttachmentRef }
    : block)
}

interface ReplayPressureProgress {
  pressureTokens?: number
  thresholdTokens?: number
  /** Pressure measured after a successful compaction; absent on other outcomes. */
  pressureAfterTokens?: number
  pressureOutcome: 'below-threshold' | 'compacted' | 'failed'
  pressureFailure?: 'route-unknown' | 'assessment-failed' | 'no-safe-range' | 'summary-disabled' | 'compaction-failed' | 'still-pressured'
  compactionId?: string
  compactionThroughSeq?: SessionSeq
  pressureEvidence?: 'inferred-from-closed-turn'
}

/** Recover the delegating parent from the service-owned scoped carrier. */
function subagentParentOf(carrier: Scoped<SubagentRuntime>): Agent {
  return carrierKeyOf(carrier) as Agent
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * The Session log reached its durability barrier for an idle transition.
     * Appended only after the settlement records and the storage flush both
     * completed, so it answers "up to which seq is this session durably
     * stored" from the log itself. Log-only and informational: losing it
     * cannot change how the rest of the log is interpreted.
     */
    'session/flushed': {
      sessionId: import('@deepseek-ai/dsh-session/types').SessionId
      /** Last committed event seq the flush covered. */
      throughSeq: import('@deepseek-ai/dsh-session/types').SessionSeq
    }
    /** Accepted replay identity and immutable input summary. Log-only. */
    'debug/history-replay-intent': {
      version: 1
      replayId: string
      fingerprint: string
      messageCount: number
      monitorRunId?: string
      historyTimeline?: SessionHistoryTimeline
    }
    /** Durable source boundary after the corresponding historical turn settles. Log-only. */
    'debug/history-replay-progress': Partial<ReplayPressureProgress> & {
      version: 1
      replayId: string
      nextMessageIndex: number
      throughSeq: SessionSeq
      closedTurn: number
    }
    /** Durable debug replay identity and receipt; log-only and never model-visible. */
    'debug/history-replay': {
      version: 1
      replayId: string
      /** Canonical JSON fingerprint of the accepted replay parameters. */
      fingerprint: string
      receipt: DebugHistoryReplayResult
      indexFailures?: readonly ReplayIndexFailure[]
    }
  }
}

/** Host-owned authority for an SDK embedded in a runtime serving other callers. */
export interface EmbeddedSdkSessionScope {
  /** Whether a root Session ID is reserved for this SDK owner. */
  ownsRoot(sessionId: string): boolean
  /** Whether the ID belongs to this owner, including durable descendants. */
  canRead(sessionId: SessionId): Promise<boolean>
}

/** Deployment-specific status mapping and optional scope for an embedded SDK. */
export interface HarnessSdkJsonRpcServerOptions {
  /** Limit Session operations and notifications to this deployment-owned scope. */
  sessionScope?: EmbeddedSdkSessionScope
  /** Report max-token termination as an accepted result instead of an infrastructure error. */
  maxTokensAsSuccess?: boolean
  /**
   * Record one minimal `llm/dispatch` fact per loop-built model call and expose
   * the read-only request-view methods. Default `false`: the recorder is off,
   * so dispatch records are not written and the capability is not advertised.
   */
  recordLlmDispatch?: boolean
  /** Enable `debug/session/replay-history`; default false rejects before Session creation. */
  debugHistoryReplay?: boolean
  /** Maximum replay messages per request; default 100000. */
  debugHistoryMaxMessages?: number
  /** Maximum UTF-8 bytes of the complete replay params; default 64 MiB. */
  debugHistoryMaxBytes?: number
  /** Maximum concurrent replay operations; additional callers wait. Default 4. */
  debugHistoryMaxConcurrent?: number
  /** Default judgement window for embedded clients without a request override. Omit for per-turn admission. */
  debugHistoryCaseConcurrency?: number
  /**
   * Message projections used when rebuilding request views. Defaults to the
   * store's registered projections; a log needing a projection outside this set
   * is refused instead of flattened.
   */
  requestViewProjections?: readonly SessionMessageProjection[]
  /**
   * Approval override written into every Session this server creates or
   * resumes, before any turn can ask. Unattended backends set `'never'` so a
   * widening request is rejected immediately instead of waiting on a human
   * answerer; unset keeps the composition default (`'ask'`).
   */
  approvalPolicy?: 'ask' | 'never'
  /**
   * Upper bound, in milliseconds, on waiting for one Agent's queued facts to
   * settle and its Session log to flush. A barrier that exceeds it fails
   * explicitly instead of hanging the cancel reply or process shutdown.
   * Defaults to 30 seconds.
   */
  settlementTimeoutMs?: number
}

/** Validate the wire params of one `session/dispatches` request. */
/** Route facts a replayed history records so native pressure policy can price its window. */
function replayRouteHeader(agent: Agent): EpochHeader {
  const { provider, model, maxTokens, reasoningEffort } = agent.options
  if (!provider || !model) throw new Error('native history replay requires a provider and model for pressure compaction')
  return canonicalHeader({ config: {
    provider, model,
    ...maxTokens === undefined ? {} : { maxTokens },
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
  } })
}

/** Append the replay's route snapshot inside the historical turn that is open. */
function emitReplayRouteHeader(agent: Agent): void {
  const header = replayRouteHeader(agent)
  const current = agent.session.requestHeader()
  if (current !== undefined) {
    if (!headerEquals(current, header)) throw new Error('native history replay route differs from its stored request header')
    return
  }
  agent.session.append('request/header', { header, reason: 'resume', startsSeries: true })
}

function dispatchesParams(params: Record<string, unknown> | undefined): SessionDispatchesParams {
  const sessionId = params?.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new TypeError('session/dispatches requires a non-empty sessionId')
  }
  return { sessionId }
}

/** Validate the wire params of one `session/request-view` request. */
function requestViewParams(params: Record<string, unknown> | undefined): SessionRequestViewParams {
  const { sessionId, dispatchSeq } = params ?? {}
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new TypeError('session/request-view requires a non-empty sessionId')
  }
  if (typeof dispatchSeq !== 'number' || !Number.isSafeInteger(dispatchSeq) || dispatchSeq < 0) {
    throw new TypeError('session/request-view requires a non-negative safe-integer dispatchSeq')
  }
  return { sessionId, dispatchSeq }
}

interface DebugHistoryLimits {
  readonly maxMessages: number
  readonly maxBytes: number
  readonly maxConcurrent: number
  readonly caseConcurrency: number | undefined
}

/** Resolve and validate debug replay limits for both plugin and direct Server construction. */
function debugHistoryLimits(options: HarnessSdkJsonRpcServerOptions): DebugHistoryLimits {
  const resolved = {
    maxMessages: options.debugHistoryMaxMessages ?? 100_000,
    maxBytes: options.debugHistoryMaxBytes ?? 64 * 1024 * 1024,
    maxConcurrent: options.debugHistoryMaxConcurrent ?? 4,
  }
  for (const [name, value] of Object.entries(resolved)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive safe integer`)
  }
  return { ...resolved, caseConcurrency: replayConcurrency(options.debugHistoryCaseConcurrency) }
}

const NATIVE_HISTORY_FIELDS = new Set(['sessionId', 'historyMessages', 'historyTimeline', 'cwd', 'agentPreset'])
const DEBUG_HISTORY_FIELDS = new Set(['replayId', 'monitorContext', 'historyReplayConcurrency', 'historySnapshot', 'settledReuse', ...NATIVE_HISTORY_FIELDS])

function replayConcurrency(value: unknown): number | undefined {
  if (value === undefined) return undefined
  const limit = process.env.DSH_MAX_HISTORY_REPLAY_CONCURRENCY === '32' ? 32 : 16
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > limit) {
    throw new RangeError(`historyReplayConcurrency must be an integer from 1 to ${limit}`)
  }
  return value
}

/** Validate existing text and durable attachment blocks at the debug wire boundary. */
function debugHistoryContent(content: unknown): SessionHistoryMessage['content'] {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) throw new TypeError('debug history content must be a string or an array of durable content blocks')
  const blocks: readonly unknown[] = content
  return Array.from(blocks, (block: unknown): SessionHistoryContentBlock => {
    if (typeof block !== 'object' || block === null || Array.isArray(block)) {
      throw new TypeError('debug history content block must be an object')
    }
    const type = 'type' in block ? block.type : undefined
    if (type === 'text') {
      const text = 'text' in block ? block.text : undefined
      if (typeof text !== 'string') throw new TypeError('debug history text block requires a string')
      return { type, text }
    }
    const attachment = 'attachment' in block ? block.attachment : undefined
    if ((type !== 'image' && type !== 'file') || typeof attachment !== 'object' || attachment === null || Array.isArray(attachment)) {
      throw new TypeError('debug history accepts only text, image, and file content blocks')
    }
    const attachmentId = 'attachmentId' in attachment ? attachment.attachmentId : undefined
    const bytes = 'bytes' in attachment ? attachment.bytes : undefined
    if (typeof attachmentId !== 'string' || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
      throw new TypeError('debug history attachment reference is malformed')
    }
    if (type === 'file') {
      const name = 'name' in attachment ? attachment.name : undefined
      if (typeof name !== 'string') throw new TypeError('debug history file reference requires a name')
      return { type, attachment: attachment as FileAttachmentRef }
    }
    const mediaType = 'mediaType' in attachment ? attachment.mediaType : undefined
    const width = 'width' in attachment ? attachment.width : undefined
    const height = 'height' in attachment ? attachment.height : undefined
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(String(mediaType))
      || typeof width !== 'number' || !Number.isSafeInteger(width) || width < 1
      || typeof height !== 'number' || !Number.isSafeInteger(height) || height < 1) {
      throw new TypeError('debug history image reference is malformed')
    }
    return { type, attachment: attachment as ImageAttachmentRef }
  })
}

/** Validate and verify the complete pre-prompt source prefix at the wire boundary. */
function settledReplayReuse(value: unknown, params: Pick<DebugHistoryReplayParams, 'sessionId' | 'replayId' | 'historyMessages' | 'historyTimeline'>): DebugHistorySettledReuse | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('settledReuse must be an object')
  const input = value as Record<string, unknown>
  const sourceSessionId = input.sourceSessionId
  const sourceReplayId = input.sourceReplayId
  const sourceEvents = input.sourceEvents
  const sourceThroughSeq = input.sourceThroughSeq
  if (sourceThroughSeq !== undefined && (typeof sourceThroughSeq !== 'number' || !Number.isSafeInteger(sourceThroughSeq)
    || sourceThroughSeq < 0)) throw new TypeError('settledReuse sourceThroughSeq must be a nonnegative safe integer')
  if (sourceEvents === undefined && sourceThroughSeq === undefined) throw new TypeError('settledReuse requires a source reference')
  if (sourceEvents !== undefined && !Array.isArray(sourceEvents)) throw new TypeError('settledReuse sourceEvents must be an array')
  if (typeof sourceSessionId !== 'string' || !sourceSessionId || sourceSessionId === params.sessionId) {
    throw new TypeError('settledReuse requires an independent source Session')
  }
  if (typeof sourceReplayId !== 'string' || !sourceReplayId || sourceReplayId === params.replayId) {
    throw new TypeError('settledReuse requires an independent source replay identity')
  }
  if (sourceEvents === undefined) {
    return { sourceSessionId, sourceReplayId, sourceThroughSeq: sourceThroughSeq as number }
  }
  if (sourceEvents.length < 2) throw new TypeError('settledReuse requires a native source prefix')
  const events = sourceEvents as SessionEvent[]
  const first = events[0]
  const last = events.at(-1)
  if (sourceThroughSeq !== undefined && last?.seq !== sourceThroughSeq) {
    throw new TypeError('settledReuse sourceThroughSeq does not match the supplied receipt')
  }
  if (first?.type !== 'debug/history-replay-intent' || last?.type !== 'debug/history-replay') {
    throw new TypeError('settledReuse must start at its intent and end at its successful receipt')
  }
  for (const [index, event] of events.entries()) {
    if (index > 0 && Number(event.seq) !== Number(events[index - 1]?.seq) + 1) {
      throw new TypeError('settledReuse source prefix has a sequence gap')
    }
  }
  if (first.data.replayId !== sourceReplayId || last.data.replayId !== sourceReplayId
    || first.data.fingerprint !== last.data.fingerprint || first.data.messageCount !== params.historyMessages.length) {
    throw new TypeError('settledReuse replay identity or history count does not match')
  }
  const receipt = parseDebugHistoryReplayResult(last.data.receipt, {
    sessionId: sourceSessionId, replayId: sourceReplayId,
  })
  if (!receipt.canPrompt || receipt.sessionId !== sourceSessionId || receipt.replayId !== sourceReplayId
    || receipt.replayedMessages !== params.historyMessages.length || receipt.sourcePersistence !== 'durable'
    || receipt.indexPersistence !== 'durable' || receipt.failedCandidates !== 0 || receipt.uncoveredSources !== 0) {
    throw new TypeError('settledReuse requires a complete durable replay receipt')
  }
  const storedTimeline = first.data.historyTimeline === undefined ? undefined
    : parseHistoryTimeline(first.data.historyTimeline, params.historyMessages)
  if (storedTimeline === undefined ? params.historyTimeline !== undefined
    : params.historyTimeline === undefined || canonicalHistoryJson(storedTimeline) !== canonicalHistoryJson(params.historyTimeline)) {
    throw new TypeError('settledReuse timeline does not match the accepted messages')
  }
  new HistoryReplayWriter(sourceReplayId, params.historyMessages).verifyPrefix(events.slice(1))
  if (events.some(event => event.type === 'llm/dispatch' || event.type === 'tool/call' || event.type === 'tool/result'
    || event.type === 'agent/inbox/spliced')) {
    throw new TypeError('settledReuse cannot contain an old answer, tool result, or current-query dispatch')
  }
  return { sourceSessionId, sourceReplayId, sourceEvents: events,
    ...(sourceThroughSeq === undefined ? {} : { sourceThroughSeq }) }
}

/** Validate the wire params of one `debug/session/replay-history` request. */
function debugHistoryReplayParams(params: Record<string, unknown> | undefined): DebugHistoryReplayParams {
  const unsupported = Object.keys(params ?? {}).filter(key => !DEBUG_HISTORY_FIELDS.has(key))
  if (unsupported.length > 0) {
    throw new TypeError(`debug history replay has unsupported fields: ${unsupported.join(', ')}`)
  }
  const replayId = params?.replayId
  if (typeof replayId !== 'string' || replayId === '') {
    throw new TypeError('debug/session/replay-history requires a non-empty replayId')
  }
  const history = historyImportParams(params)
  const monitorContext = parseSdkMonitorContext(params?.monitorContext, history.sessionId)
  const historyReplayConcurrency = replayConcurrency(params?.historyReplayConcurrency)
  const replay = {
    ...history, replayId, ...(monitorContext === undefined ? {} : { monitorContext }),
    ...(historyReplayConcurrency === undefined ? {} : { historyReplayConcurrency }),
  }
  if (params?.historySnapshot !== undefined && params.historySnapshot !== true) throw new TypeError('historySnapshot must be true when specified')
  const settledReuse = settledReplayReuse(params?.settledReuse, replay)
  return { ...replay, ...(params?.historySnapshot === true ? { historySnapshot: true } : {}),
    ...(settledReuse === undefined ? {} : { settledReuse }) }
}

function historyImportParams(params: Record<string, unknown> | undefined): NativeHistoryParams {
  const sessionId = params?.sessionId
  const rawHistory = params?.historyMessages
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new TypeError('history import requires a non-empty sessionId')
  }
  if (!Array.isArray(rawHistory)) {
    throw new TypeError('history import requires a historyMessages array')
  }
  const historyMessages = rawHistory.map((message: unknown): SessionHistoryMessage => {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      throw new TypeError('debug history message must be an object')
    }
    const role = 'role' in message ? message.role : undefined
    const content = debugHistoryContent('content' in message ? message.content : undefined)
    if (role !== 'user' && role !== 'assistant') {
      throw new TypeError('debug history role must be user or assistant')
    }
    return { role, content }
  })
  const cwd = params?.cwd
  const historyTimeline = parseHistoryTimeline(params?.historyTimeline, historyMessages)
  const agentPreset = params?.agentPreset
  if (cwd !== undefined && typeof cwd !== 'string') throw new TypeError('debug history cwd must be a string')
  if (agentPreset !== undefined && typeof agentPreset !== 'string') {
    throw new TypeError('debug history agentPreset must be a string')
  }
  return {
    sessionId, historyMessages,
    ...historyTimeline === undefined ? {} : { historyTimeline },
    ...cwd === undefined ? {} : { cwd },
    ...agentPreset === undefined ? {} : { agentPreset },
  }
}

function successStatus(reason: string, options: HarnessSdkJsonRpcServerOptions): 'ok' | 'error' {
  if (reason === 'completed') return 'ok'
  return reason === 'max-tokens' && options.maxTokensAsSuccess === true ? 'ok' : 'error'
}

/**
 * SDK server over one booted harness context and transport peer. Construction
 * subscribes to session, agent, and subagent lifecycle events until shutdown;
 * reinitialization is unsupported.
 */
export class HarnessSdkJsonRpcServer {
  private cwd = process.cwd()
  private provider = 'deepseek-official'
  private model = 'deepseek-official'
  private reasoningEffort: ReturnType<typeof ReasoningEffortId> | undefined
  private maxTokens: number | undefined
  private llmFiber: { dispose(): Promise<void> } | undefined
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly historyReplays = new Map<string, HistoryReplayRequest>()
  private readonly replaySessions = new Map<string, { controller: AbortController; task: Promise<DebugHistoryReplayResult> }>()
  private readonly replayPromptGates = new Map<string, boolean>()
  private readonly replayMonitorRuns = new Map<string, string>()
  private readonly replayPromptAttachments = new Map<string, readonly ReplayAttachment[]>()
  private readonly monitoringPromptStarts = new Set<string>()
  private readonly replayLimits: DebugHistoryLimits
  private activeHistoryReplays = 0
  private readonly replayWaiters: {
    resolve: () => void
    reject: (error: Error) => void
  }[] = []
  private readonly sessionCreations = new Map<string, Promise<SessionRecord>>()
  private readonly activePrompts = new Map<string, number>()
  private readonly releasingSessions = new Set<string>()
  private readonly releaseTasks = new Set<Promise<SessionReleaseResult>>()
  /**
   * Cancellation generation per session. A prompt snapshots it on arrival and
   * re-reads it before delivery, so only work that was already in flight when
   * the cancel landed is refused; a prompt sent afterwards still runs.
   */
  private readonly cancelGenerations = new Map<string, number>()
  private readonly disposers: (() => void)[] = []
  private dispatchRecorder: RequestDispatchRecorder | undefined
  private shutdownTask: Promise<Record<string, never>> | undefined
  private shuttingDown = false
  private initialized = false

  constructor(
    private readonly ctx: Context,
    private readonly transport: JsonRpcTransportPeer,
    private readonly options: HarnessSdkJsonRpcServerOptions = {},
  ) {
    const serverOptions = this.options
    this.replayLimits = debugHistoryLimits(this.options)
    if (serverOptions.recordLlmDispatch === true) {
      this.dispatchRecorder = installRequestDispatchRecorder(ctx)
    }
    this.disposers.push(ctx.on('session/event', (session, event) => {
      if (!this.canSendSession(session)) return
      const sessionId = String(session.id)
      const payload: SessionEventNotification = {
        sessionId, event,
        ...(this.replaySessions.has(sessionId) && isReplaySource(event) ? { sourcePhase: 'history_replay' as const } : {}),
      }
      this.transport.notify('session.event', payload)
    }))
    this.disposers.push(ctx.on('agent/status', ({ agent, status }) => {
      if (!this.canSendSession(agent.session)) return
      const sessionId = String(agent.session.id)
      const epoch = this.bumpStatusEpoch(sessionId)
      // A settled idle is claimed only when some fact source can still be
      // draining: the dispatch recorder's pending settlement records or the
      // memory service's queued admissions. Without either the transition is
      // forwarded exactly as observed.
      if (status !== 'idle' || !this.hasSettlementSources()) {
        if (status !== 'idle') {
          this.idleAnnounced.delete(sessionId)
          // A drain started for the previous idle covers only the facts queued
          // then. New work owns a new pass, so a later `cancel` or idle cannot
          // be answered by the stale one.
          this.settledDrains.delete(agent)
        }
        this.transport.notify('session.status', { sessionId, status })
        return
      }
      void this.announceSettledIdle(agent, sessionId, epoch)
    }))
    this.disposers.push(ctx.on('session/created', (session) => {
      const parentSession = session.header.parentSession
      if (parentSession === undefined || this.mountedForks.has(session) || !this.canSendSession(session)) return
      const payload: SubagentStartedNotification = {
        parentSessionId: String(parentSession),
        childSessionId: String(session.id),
      }
      this.transport.notify('subagent.started', payload)
    }))
    const canSendSession = (session: Session): boolean => this.canSendSession(session)
    this.disposers.push(ctx.on('subagent/end', function (this: Scoped<SubagentRuntime>, info: SubagentRunEndInfo) {
      const parent = subagentParentOf(this)
      if (!canSendSession(parent.session)) return
      // This protocol reports only in-process child sessions. The service
      // snapshots the provider name and local flag through child disposal;
      // matching ids or parent lineage alone never establishes locality.
      if (!info.local) return
      const payload: SubagentFinishedNotification = {
        provider: info.provider,
        agentId: String(info.id),
        parentSessionId: String(parent.session.id),
        childSessionId: String(info.id),
        status: successStatus(info.stopReason, serverOptions),
        stopReason: info.stopReason,
        ...(info.lastAssistantMessage === undefined
          ? {}
          : { lastAssistantMessage: [...info.lastAssistantMessage] }),
      }
      transport.notify('subagent.finished', payload)
    }))
  }

  private assertOwnedRoot(sessionId: string): void {
    if (this.options.sessionScope !== undefined && !this.options.sessionScope.ownsRoot(sessionId)) {
      throw new Error('Session is outside SDK scope')
    }
  }

  private async assertReadableSession(sessionId: SessionId): Promise<void> {
    if (this.options.sessionScope !== undefined && !await this.options.sessionScope.canRead(sessionId)) {
      throw new Error('Session is outside SDK scope')
    }
  }

  private canSendSession(session: Session): boolean {
    const scope = this.options.sessionScope
    if (scope === undefined) return true
    const visited = new Set<SessionId>()
    let current: Session | undefined = session
    while (current !== undefined && !visited.has(current.id)) {
      visited.add(current.id)
      const parent: SessionId | undefined = current.header.parentSession
      if (this.mountedForks.has(current)) return scope.ownsRoot(String(current.id))
      if (parent === undefined) return current.header.origin !== 'subagent' && scope.ownsRoot(String(current.id))
      current = this.ctx.get('sessions')?.get(parent)
    }
    return false
  }

  /**
   * Validate and configure the SDK route, mounting the DeepSeek fallback only when unowned.
   * @param params - SDK handshake parameters.
   * @returns server identity for the handshake.
   */
  async initialize(params: InitializeParams): Promise<InitializeResult> {
    if (params.reasoningEffort !== undefined
      && (typeof params.reasoningEffort !== 'string' || params.reasoningEffort.length === 0)) {
      throw new TypeError('initialize reasoningEffort must be a non-empty string')
    }
    if (params.maxTokens !== undefined
      && (!Number.isSafeInteger(params.maxTokens) || params.maxTokens <= 0)) {
      throw new TypeError('initialize maxTokens must be a positive safe integer')
    }
    const cwd = resolve(params.cwd)
    const provider = params.provider
    const model = params.model
    const reasoningEffort = params.reasoningEffort === undefined
      ? undefined
      : ReasoningEffortId(params.reasoningEffort)
    if (!this.hasAdapterFor(provider)) {
      if (this.options.sessionScope !== undefined || provider !== 'deepseek-official') {
        throw new Error(`no adapter registered for provider "${provider}"`)
      }
      this.llmFiber = await this.ctx.plugin(LlmDeepSeek)
    }
    // Adapter presence was read from this service above; a successful fallback mount also requires it.
    const llm = this.ctx.get('llm') as LlmRuntime
    await llm.resolveCallConfig({
      provider,
      model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
      ...params.maxTokens === undefined ? {} : { maxTokens: params.maxTokens },
    })
    // A preset whose plugins fail to mount (a missing required config field,
    // an unloadable row) makes every session on it fail. The handshake is where
    // the deployment can still see that: a run that starts and then fails at
    // its first message reads as a task failure instead of a broken profile.
    await this.assertDefaultPresetUsable()
    this.cwd = cwd
    this.provider = provider
    this.model = model
    this.reasoningEffort = reasoningEffort
    this.maxTokens = params.maxTokens
    this.initialized = true
    const runtimeFeatures = this.runtimeFeatures()
    const memory = this.ctx.get('continuumMemory') as HistoryContinuumMemory | undefined
    const supportsTimeline = this.canOpenNativeHistory() || (this.options.debugHistoryReplay === true
      && (runtimeFeatures.memory ? memory?.bindReplaySourceTimes !== undefined : this.nativePressureActive()))
    const capabilities = [
      ...(this.canOpenNativeHistory() ? ['native-history/open-v1'] : []),
      ...(this.options.debugHistoryReplay === true && this.nativePressureActive()
        ? [SDK_NATIVE_REPLAY_PRESSURE_CAPABILITY] : []),
      ...(this.dispatchRecorder === undefined ? [] : [SDK_REQUEST_VIEW_CAPABILITY]),
      ...(this.canReleaseSessions() ? [SDK_SESSION_RELEASE_CAPABILITY] : []),
      ...(this.nativeMonitorMounted() ? [SDK_SESSION_MONITOR_CAPABILITY] : []),
      ...(supportsTimeline ? ['history-timeline-v1'] : []),
      ...(this.options.debugHistoryReplay && memory?.replayAdmissionLimit?.() !== undefined ? ['replay-concurrency-v1'] : []),
      ...(this.options.debugHistoryReplay && memory?.appendReusedReplayEvidence !== undefined ? ['history-reuse-v1'] : []),
      ...(this.options.debugHistoryReplay && memory?.appendReusedReplayEvidence && memory.replayAdmissionLimit?.() !== undefined
        ? ['history-seed-v1'] : []),
      ...(this.options.debugHistoryReplay && this.canForkHistory() ? ['history-snapshot-v1'] : []),
    ]
    const runtimeConfiguration = this.runtimeConfiguration(runtimeFeatures.decisions)
    const bootFacts = this.ctx.get('runtimeFacts') as BootRuntimeFacts | undefined
    const deploymentFacts: DeploymentFacts | undefined = bootFacts === undefined ? undefined : {
      version: 1,
      instanceId: bootFacts.instanceId,
      ...bootFacts.artifactIdentity(),
      historyMode: runtimeFeatures.memory ? 'continuum-active' : 'native',
      ...(runtimeConfiguration === undefined ? {} : { runtimeConfiguration }),
      initializedRoute: {
        provider, model,
        ...(params.maxTokens === undefined ? {} : { outputBudget: params.maxTokens }),
      },
    }
    return {
      serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' },
      ...(capabilities.length === 0 ? {} : { capabilities }),
      runtimeFeatures,
      ...(runtimeConfiguration === undefined ? {} : { runtimeConfiguration }),
      ...(deploymentFacts === undefined ? {} : { deploymentFacts }),
    }
  }

  private runtimeConfiguration(decisions: boolean): RuntimeConfigurationFacts | undefined {
    const memory = (this.ctx.get('continuumMemory') as HistoryContinuumMemory | undefined)?.runtimeConfiguration?.()
    const selector = (this.ctx.get('continuumMemorySelector') as RuntimeJevSelector | undefined)?.runtimeConfiguration?.()
    if (memory === undefined && selector === undefined) return undefined
    return {
      version: 1,
      ...(memory === undefined ? {} : { memory }),
      ...(selector === undefined ? {} : { jev: { ...selector, enabled: decisions } }),
    }
  }

  /**
   * Read the optional features this composition actually mounted, not what a
   * profile file appears to request. Absent services report `false` because
   * their behaviour is not present in this runtime.
   */
  private runtimeFeatures(): { readonly memory: boolean; readonly decisions: boolean } {
    const memory = (this.ctx.get('continuumMemory') as HistoryContinuumMemory | undefined)?.state?.()
    const reflex = this.ctx.get('jev') as RuntimeReflex | undefined
    return {
      memory: memory?.enabled === true && memory.mode === 'active',
      decisions: reflex?.isEnabled?.() === true,
    }
  }

  private nativeMonitorMounted(): boolean {
    const monitor = this.ctx.get('sessionNativeMonitor') as Partial<SdkNativePromptMonitor> | undefined
    return monitor?.trackTurn !== undefined && monitor.finish !== undefined
  }

  private canReleaseSessions(): boolean {
    const sessions = this.ctx.get('sessions')
    const persistence = this.ctx.get('sessionPersistence')
    const query = this.ctx.get('sessionQuery')
    return sessions !== undefined
      && typeof sessions.get === 'function'
      && typeof sessions.flush === 'function'
      && persistence !== undefined
      && typeof persistence.open === 'function'
      && query !== undefined
      && typeof query.observeSession === 'function'
  }

  /**
   * Refuse the handshake when the composition's default agent preset is broken.
   *
   * Sessions that name no preset run on this one, so a preset that cannot mount
   * would fail every run at its first message. Reporting it here keeps the
   * deployment fault at the point where it can still be corrected; a
   * composition without a preset registry is not affected, because its sessions
   * do not mount one.
   */
  private async assertDefaultPresetUsable(): Promise<void> {
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined) return
    const preset = await presets.resolve()
    if (preset.broken === undefined) return
    throw new Error(`default agent preset "${preset.id}" cannot mount: ${preset.broken}`)
  }

  /**
   * List one session's recorded model dispatches. The session may be live or
   * only durable; each record names the exact prefix its request came from.
   * @param params - target session.
   * @returns the session id and its dispatch records in commit order.
   * @throws when the recorder is off for this runtime.
   */
  async dispatches(params: SessionDispatchesParams): Promise<SessionDispatchesResult> {
    if (!this.initialized) throw new Error('SDK server is not initialized')
    if (this.options.sessionScope !== undefined) await this.assertReadableSession(SessionId(params.sessionId))
    this.assertRequestViews()
    const sessionId = SessionId(params.sessionId)
    let events: readonly SessionEvent[]
    try {
      events = await this.sessionEvents(sessionId)
    } catch (error: unknown) {
      // An unknown session is classified like the request-view path: the client
      // reads the same `data.code` instead of parsing message text.
      throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { data: refusalOf(error) })
    }
    const dispatches = events
      .flatMap(event => event.type === 'llm/dispatch' ? [event] : [])
      .map((event) => {
        const settlement = events.find((candidate): candidate is Extract<SessionEvent, { type: 'llm/dispatch-settled' }> =>
          candidate.type === 'llm/dispatch-settled'
          && candidate.data.dispatchSeq === event.seq)
        return {
          dispatchSeq: Number(event.seq),
          prefixEnd: Number(event.data.prefixEnd),
          turn: event.data.turn,
          step: event.data.step,
          ...settlement === undefined ? {} : { settlementSeq: Number(settlement.data.settlementSeq) },
        }
      })
    return { sessionId: params.sessionId, dispatches }
  }

  /**
   * Rebuild one recorded dispatch's model input from its exact committed log
   * prefix through the native Session primitives.
   * @param params - target session and dispatch record.
   * @returns the reconstructed header, messages, tools, and tool history.
   * @throws when the recorder is off, the params are invalid, the session or
   *   dispatch is unknown, or the prefix needs an unavailable projection.
   */
  async requestView(params: SessionRequestViewParams): Promise<SessionRequestViewResult> {
    if (!this.initialized) throw new Error('SDK server is not initialized')
    if (this.options.sessionScope !== undefined) await this.assertReadableSession(SessionId(params.sessionId))
    this.assertRequestViews()
    const projections = this.options.requestViewProjections
    try {
      const view = await buildRequestView(this.ctx, {
        sessionId: SessionId(params.sessionId),
        dispatchSeq: SessionSeq(params.dispatchSeq),
        ...projections === undefined ? {} : { projections },
      })
      return {
        sessionId: String(view.sessionId),
        dispatchSeq: Number(view.dispatchSeq),
        prefixEnd: Number(view.prefixEnd),
        turn: view.turn,
        step: view.step,
        header: view.header,
        messages: view.messages,
        ...view.tools === undefined ? {} : { tools: view.tools },
        toolHistory: view.toolHistory,
        ...view.settlementSeq === undefined ? {} : { settlementSeq: Number(view.settlementSeq) },
        projectionTypes: view.projectionTypes,
      }
    } catch (error: unknown) {
      throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { data: refusalOf(error) })
    }
  }

  /** Refuse read-only request views when this runtime recorded no dispatches. */
  private assertRequestViews(): void {
    if (this.dispatchRecorder === undefined) {
      throw new Error('this SDK runtime does not support read-only request views; start it with recordLlmDispatch enabled')
    }
  }

  /**
   * Read one session's complete event log for request facts. A live session is
   * flushed to its durability barrier first; a disposed one is read from
   * storage. Neither path mutates the session.
   * @param sessionId - the session to read.
   * @returns contiguous events from seq 0.
   */
  private async sessionEvents(sessionId: SessionId, propagateOpenFailure = false): Promise<readonly SessionEvent[]> {
    const sessions = this.ctx.get('sessions')
    if (sessions === undefined) throw new Error('request views require the session store')
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) throw new Error('request views require session persistence')
    const live = sessions.get(sessionId)
    if (live !== undefined) await sessions.flush(live)
    let handle
    try {
      handle = await persistence.open(sessionId, 'read')
    } catch (error: unknown) {
      if (propagateOpenFailure) throw error
      // Every open failure on this path means the recorded session cannot be
      // read at all: it is gone, or storage refused it.
      throw new RequestViewError(
        `session "${String(sessionId)}" was not found`,
        'SESSION_NOT_FOUND',
      )
    }
    try {
      const read = await handle.read(0)
      return read.events
    } finally {
      await handle.close()
    }
  }

  private assertHistoryInput(params: NativeHistoryParams, fields: ReadonlySet<string>): void {
    const unsupported = Object.keys(params).filter(key => !fields.has(key))
    if (unsupported.length > 0) {
      throw new TypeError(`debug history replay has unsupported fields: ${unsupported.join(', ')}`)
    }
    if (!params.sessionId) throw new TypeError('history import requires sessionId')
    if (params.cwd !== undefined && params.cwd !== this.cwd) {
      throw new Error('debug history replay workspace must equal the initialized cwd')
    }
    if (params.historyMessages.length > this.replayLimits.maxMessages) {
      throw new RangeError('debug history replay exceeds the message budget')
    }
    for (const message of params.historyMessages) debugHistoryContent(message.content)
    const bytes = Buffer.byteLength(JSON.stringify(params))
    if (bytes > this.replayLimits.maxBytes) {
      throw new RangeError(`debug history replay uses ${bytes} bytes, above the ${this.replayLimits.maxBytes}-byte budget`)
    }
  }

  private async claimReplaySlot(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (this.activeHistoryReplays < this.replayLimits.maxConcurrent && this.replayWaiters.length === 0) {
      this.activeHistoryReplays += 1
      return
    }
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        const index = this.replayWaiters.indexOf(waiter)
        if (index >= 0) this.replayWaiters.splice(index, 1)
        const reason: unknown = signal?.reason
        reject(reason instanceof Error ? reason : new Error('Replay aborted', { cause: reason }))
      }
      const waiter = {
        resolve: () => {
          signal?.removeEventListener('abort', abort)
          resolve()
        },
        reject: (error: Error) => {
          signal?.removeEventListener('abort', abort)
          reject(error)
        },
      }
      this.replayWaiters.push(waiter)
      signal?.addEventListener('abort', abort, { once: true })
    })
  }

  private releaseReplaySlot(): void {
    const next = this.replayWaiters.shift()
    if (next !== undefined) next.resolve()
    else this.activeHistoryReplays -= 1
  }

  /**
   * Replay recorded role/content history into a new native Session without calling a model or tool.
   * @param params - caller replay identity, target Session, and ordered source messages.
   * @returns source counts and the durability state that controls whether a current query may follow.
   */
  async replayHistory(params: DebugHistoryReplayParams): Promise<DebugHistoryReplayResult> {
    if (!this.initialized) throw new Error('SDK server is not initialized')
    this.assertOwnedRoot(params.sessionId)
    if (this.shuttingDown) throw new Error('SDK server is shutting down')
    if (this.options.debugHistoryReplay !== true) throw new Error('debug history replay is disabled')
    if (!params.replayId) throw new TypeError('debug history replay requires replayId')
    params = this.normalizeHistoryTimeline(params)
    this.assertHistoryInput(params, DEBUG_HISTORY_FIELDS)
    const reference = params.settledReuse
    if (params.historySnapshot) {
      if (!this.canForkHistory()) throw new Error('history-snapshot-v1 is unavailable')
      if (reference !== undefined) {
        if (reference.sourceEvents !== undefined || reference.sourceThroughSeq === undefined) {
          throw new TypeError('History snapshots require a durable source reference')
        }
        settledReplayReuse(reference, params)
        await this.assertReadableSession(SessionId(reference.sourceSessionId))
      }
    } else if (reference !== undefined && reference.sourceEvents === undefined) {
      const stored = await this.sessionEvents(SessionId(reference.sourceSessionId), true)
      const start = stored.findIndex(event => event.type === 'debug/history-replay-intent'
        && event.data.replayId === reference.sourceReplayId)
      const end = stored.findIndex(event => event.type === 'debug/history-replay'
        && event.seq === reference.sourceThroughSeq)
      if (start < 0 || end <= start) throw new TypeError('settledReuse source reference cannot be read from persistence')
      const sourceEvents = stored.slice(start, end + 1)
      const verified = settledReplayReuse({ ...reference, sourceEvents }, params)
      if (verified === undefined) throw new TypeError('settledReuse source reference failed verification')
      params = { ...params, settledReuse: verified }
    }
    const concurrency = replayConcurrency(params.historyReplayConcurrency)
    if (concurrency !== undefined) {
      const memory = this.ctx.get('continuumMemory') as HistoryContinuumMemory | undefined
      const limit = memory?.replayAdmissionLimit?.()
      if (!limit || concurrency > limit) throw new RangeError('historyReplayConcurrency exceeds the available admission limit')
    }
    const monitorContext = parseSdkMonitorContext(params.monitorContext, params.sessionId)
    if (monitorContext?.triggerKind === 'sdk') throw new TypeError('replay monitoring requires debug-replay or evaluation triggerKind')
    if (monitorContext !== undefined) this.replayMonitor()
    if (monitorContext !== undefined) params = { ...params, monitorContext }
    const target = { provider: this.provider, model: this.model }
    const pressure = this.nativePressureActive()
    const compaction = pressure ? this.ctx.get('compaction') as ReplayCompaction | undefined : undefined
    const replayInput = {
      sessionId: params.sessionId,
      cwd: params.cwd ?? null,
      agentPreset: params.agentPreset ?? null,
      historyMessages: params.historyMessages.map(({ role, content }) => ({ role, content })),
      ...(concurrency === undefined ? {} : { historyReplayConcurrency: concurrency }),
      ...(params.historyTimeline === undefined ? {} : { historyTimeline: params.historyTimeline }),
      ...(params.historySnapshot ? { historySnapshot: true } : {}),
      ...(params.settledReuse === undefined ? {} : { settledReuse: {
        sourceSessionId: params.settledReuse.sourceSessionId,
        sourceReplayId: params.settledReuse.sourceReplayId,
        ...(params.settledReuse.sourceThroughSeq === undefined ? {} : { sourceThroughSeq: params.settledReuse.sourceThroughSeq }),
      } }),
      ...(monitorContext === undefined ? {} : { monitorContext }),
    }
    const identity: ReplayFingerprint = {
      input: createHash('sha256').update(params.historyTimeline === undefined
        ? JSON.stringify(replayInput) : canonicalHistoryJson(replayInput)).digest('hex'),
      configuration: createHash('sha256').update(JSON.stringify({
        ...target, cwd: this.cwd, maxTokens: this.maxTokens, reasoningEffort: this.reasoningEffort,
        memory: this.runtimeFeatures().memory,
        pressure, policy: compaction?.replayPressurePolicyIdentity?.(target),
      })).digest('hex'),
    }
    const fingerprint = encodeReplayFingerprint(identity)
    const existing = this.historyReplays.get(params.replayId)
    if (existing !== undefined) {
      assertReplayFingerprint(existing.fingerprint, identity, params.replayId)
      return existing.task
    }
    if (this.replaySessions.has(params.sessionId) || (this.activePrompts.get(params.sessionId) ?? 0) > 0) {
      throw new Error(`session "${params.sessionId}" is busy with a prompt or replay`)
    }
    const controller = new AbortController()
    const task = this.performOrRecoverReplay(params, identity, controller.signal)
    this.replaySessions.set(params.sessionId, { controller, task })
    const entry = { fingerprint, task }
    this.historyReplays.set(params.replayId, entry)
    try {
      const receipt = await task
      if ((!receipt.canPrompt || params.historySnapshot) && this.historyReplays.get(params.replayId) === entry) {
        this.historyReplays.delete(params.replayId)
      }
      return receipt
    } catch (error: unknown) {
      if (this.historyReplays.get(params.replayId) === entry) this.historyReplays.delete(params.replayId)
      throw error
    } finally {
      this.replaySessions.delete(params.sessionId)
    }
  }

  private canForkHistory(): boolean {
    const memory = this.ctx.get('continuumMemory') as HistoryContinuumMemory | undefined
    return this.options.debugHistoryReplay === true && !!this.ctx.get('sessionPersistence')?.createHistoryFork
      && !!memory?.supportsHistorySnapshot?.() && !!memory.freezeHistorySnapshot
      && !!memory.mountHistorySnapshot && !!memory.checkHistorySnapshot
  }

  private async verifySnapshot(events: readonly SessionEvent[], end: SessionEvent<'debug/history-replay'>): Promise<void> {
    const memory = this.ctx.get('continuumMemory') as HistoryContinuumMemory | undefined
    const source = SessionId(end.data.receipt.sessionId)
    const receipt = parseDebugHistoryReplayResult(end.data.receipt, { sessionId: source, replayId: end.data.replayId })
    if (!this.canForkHistory() || !memory?.checkHistorySnapshot || !receipt.snapshotId || events[end.seq] !== end) {
      throw new Error('Missing or unsupported history snapshot')
    }
    await this.assertReadableSession(source)
    await memory.checkHistorySnapshot(source, historyDigest(events.slice(0, end.seq)), receipt.snapshotId)
  }

  private readonly mountedForks = new WeakSet<Session>()
  private readonly snapshotReads = new Map<SessionId, Promise<readonly SessionEvent[]>>()

  private sharedSource(source: SessionId): Promise<readonly SessionEvent[]> {
    const pending = this.snapshotReads.get(source)
    if (pending) return pending
    const read = this.sessionEvents(source, true).finally(() => this.snapshotReads.delete(source))
    this.snapshotReads.set(source, read)
    return read
  }

  private async forkHistory(params: DebugHistoryReplayParams, reference: DebugHistorySettledReuse,
    identity: ReplayFingerprint, signal: AbortSignal, existing?: readonly SessionEvent[]): Promise<DebugHistoryReplayResult> {
    await this.claimReplaySlot(signal)
    try {
      const { sessionId, replayId, agentPreset, monitorContext } = params
      const source = SessionId(reference.sourceSessionId)
      const through = reference.sourceThroughSeq
      const persistence = this.ctx.get('sessionPersistence')
      if (!persistence?.createHistoryFork || through === undefined || this.shuttingDown || this.releasingSessions.has(sessionId)) {
        throw new Error('Cannot create a history fork on this session')
      }
      signal.throwIfAborted()
      const events = await this.sharedSource(source)
      const start = events.findIndex(event => event.type === 'debug/history-replay-intent')
      const end = events[through]
      if (start < 0 || through <= start || end?.type !== 'debug/history-replay' || events.slice(0, start).some(event =>
        isReplaySource(event) || event.type === 'llm/dispatch' || event.type === 'tool/call' || event.type === 'tool/result')) {
        throw new Error('Invalid snapshot source reference')
      }
      const prefix = events.slice(start, through + 1)
      settledReplayReuse({ ...reference, sourceEvents: prefix }, params)
      if (prefix.filter(event => event.type === 'user/message' || event.type === 'assistant/message').length !== params.historyMessages.length) {
        throw new Error('Incomplete history snapshot source messages')
      }
      const { receipt: base } = end.data
      if (!base.snapshotId || !end.data.fingerprint.endsWith(`:${identity.configuration}`)) {
        throw new Error('The source has no matching sealed history snapshot')
      }
      await this.verifySnapshot(events, end)
      const fingerprint = encodeReplayFingerprint(identity)
      const cwd = params.cwd ?? this.cwd
      const attachments = await this.verifyReplayAttachments(params.historyMessages, signal)
      const receipt: DebugHistoryReplayResult = { ...parseDebugHistoryReplayResult(base, {
        sessionId: source, replayId: reference.sourceReplayId,
      }), sessionId, replayId, attachments }
      const validateChild = (stored: readonly SessionEvent[]) => {
        const inherited = inheritedSnapshot(stored)
        if (inherited?.seq !== through || inherited.data.receipt.sessionId !== source
          || inherited.data.receipt.snapshotId !== base.snapshotId || inherited.data.replayId !== reference.sourceReplayId) {
          throw new Error('History fork does not match the requested source')
        }
        const own = stored.slice(through + 1)
        const intents = own.filter(event => event.type === 'debug/history-replay-intent')
        const receipts = own.filter(event => event.type === 'debug/history-replay')
        const intent = intents[0]
        const saved = receipts[0]
        if (intents.length > 1 || receipts.length > 1 || (intent && (intent.data.fingerprint !== fingerprint
          || intent.data.replayId !== replayId || intent.data.monitorRunId !== monitorContext?.runId))
          || (saved && (!intent || saved.seq <= intent.seq || saved.data.fingerprint !== fingerprint || saved.data.replayId !== replayId
            || JSON.stringify(saved.data.receipt) !== JSON.stringify(receipt)))) {
          throw new Error('History fork already has a different replay identity or receipt')
        }
        if (!saved && own.some(event => isReplaySource(event) || event.type === 'llm/dispatch' || event.type === 'agent/inbox/spliced')) {
          throw new Error('Incomplete history fork contains live work')
        }
        return { intent, saved }
      }
      const prior = existing && validateChild(existing)
      if (prior?.saved) return { ...receipt, receiptSeq: Number(prior.saved.seq) }
      this.replayPromptGates.set(sessionId, false)
      signal.throwIfAborted()
      if (monitorContext?.triggerKind === 'evaluation') this.replayMonitor().assertReplayCapacity?.()
      if (!existing) {
        await persistence.createHistoryFork({ id: SessionId(sessionId), version: SESSION_FORMAT_VERSION, createdAt: Date.now(),
          isSeeded: true, parentSession: source, cwd, ...(agentPreset === undefined ? {} : { agentPreset }),
        }, source, SessionSeq(through), historyDigest(events.slice(0, through + 1)))
      }
      signal.throwIfAborted()
      const record = this.sessions.get(sessionId) ?? await this.resumeSession(sessionId, cwd, agentPreset, (stored) => {
        validateChild(stored)
        return true
      }, undefined, base.snapshotId)
      const agent = record.handle.agent
      signal.throwIfAborted()
      if (!prior?.intent) agent.session.append('debug/history-replay-intent', {
        version: 1, replayId, fingerprint, messageCount: params.historyMessages.length,
        ...(params.historyTimeline && { historyTimeline: params.historyTimeline }),
        ...(monitorContext && { monitorRunId: monitorContext.runId }),
      }, { ignorable: true })
      if (monitorContext) await this.replayMonitor().beginReplay(agent.session, monitorContext)
      await this.drainSettled(agent, sessionId)
      signal.throwIfAborted()
      if (!this.canForkHistory()) throw new Error('History authorization expired during the fork')
      agent.session.append('debug/history-replay', { version: 1, replayId, fingerprint, receipt })
      await this.drainSettled(agent, sessionId)
      const saved = validateChild(await this.sessionEvents(agent.session.id, true)).saved
      if (!saved) throw new Error('History fork failed its durable readback')
      signal.throwIfAborted()
      this.replayPromptGates.set(sessionId, true)
      return { ...parseDebugHistoryReplayResult(saved.data.receipt, params), receiptSeq: Number(saved.seq) }
    } finally {
      this.releaseReplaySlot()
    }
  }

  private async performOrRecoverReplay(
    params: DebugHistoryReplayParams,
    identity: ReplayFingerprint,
    signal: AbortSignal,
  ): Promise<DebugHistoryReplayResult> {
    const events = await this.readReplayEvents(SessionId(params.sessionId))
    if (params.historySnapshot && params.settledReuse) return this.forkHistory(params, params.settledReuse, identity, signal, events)
    const records = events?.filter(event => event.type === 'debug/history-replay') ?? []
    const saved = records.at(-1)
    if (saved !== undefined) {
      for (const record of records) {
        if (record.data.replayId !== params.replayId) {
          throw new Error(`replayId "${params.replayId}" was already used with different history parameters`)
        }
        assertReplayFingerprint(record.data.fingerprint, identity, params.replayId)
        if (record !== saved && record.data.receipt.canPrompt) {
          throw new Error(`session "${params.sessionId}" has multiple durable replay receipts after completion`)
        }
      }
      this.assertStoredReplayTimeline(events ?? [], params)
      const receipt = parseDebugHistoryReplayResult(saved.data.receipt, params)
      if (params.historySnapshot && receipt.canPrompt) {
        await this.verifySnapshot(events ?? [], saved)
      }
      this.replayPromptGates.set(params.sessionId, receipt.canPrompt)
      if (receipt.canPrompt) return receipt.historyMode === 'continuum-active' ? { ...receipt, receiptSeq: Number(saved.seq) } : receipt
      const recoverable = receipt.historyMode === 'continuum-active'
        ? receipt.indexPersistence === 'pending' || receipt.indexPersistence === 'unverified'
          || receipt.failedCandidates > 0 || receipt.uncoveredSources > 0 || receipt.sourcePersistence !== 'durable'
          || events?.some(event => event.type === 'continuum/memory-write-result'
            && (event.data.partialFailures.length > 0 || event.data.missingEvidence.length > 0)) === true
        : this.nativePressureActive() && events?.some(event => event.type === 'debug/history-replay-progress'
          && event.data.replayId === params.replayId && event.data.pressureOutcome === 'failed') === true
      if (!recoverable) return receipt
    }
    signal.throwIfAborted()
    return this.performReplayHistory(params, identity, signal, events)
  }

  private async readReplayEvents(sessionId: SessionId): Promise<readonly SessionEvent[] | undefined> {
    try {
      return await this.sessionEvents(sessionId, true)
    } catch (error: unknown) {
      // Only the persistence provider's missing-session error permits creation.
      if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError') return undefined
      throw error
    }
  }

  private normalizeHistoryTimeline<T extends NativeHistoryParams>(params: T): T {
    const historyTimeline = parseHistoryTimeline(params.historyTimeline, params.historyMessages)
    if (historyTimeline === undefined) return params
    return { ...params, historyTimeline }
  }

  private assertStoredReplayTimeline(events: readonly SessionEvent[], params: DebugHistoryReplayParams): void {
    const intents = events.filter(event => event.type === 'debug/history-replay-intent')
    const intent = intents[0]
    if (intent?.type !== 'debug/history-replay-intent') {
      if (params.historyTimeline !== undefined) throw new Error('stored replay is missing its history timeline')
      return
    }
    if (intent.data.historyTimeline === undefined) {
      if (params.historyTimeline !== undefined) throw new Error('stored replay is missing its history timeline')
      return
    }
    const stored = parseHistoryTimeline(intent.data.historyTimeline, params.historyMessages)
    if (params.historyTimeline === undefined || stored === undefined
      || canonicalHistoryJson(stored) !== canonicalHistoryJson(params.historyTimeline)) {
      throw new Error('stored replay history timeline does not match the accepted timeline')
    }
  }

  private replaySourceEvents(
    events: readonly SessionEvent[], params: DebugHistoryReplayParams, identity: ReplayFingerprint,
  ): readonly SessionEvent[] {
    const intents = events.filter(event => event.type === 'debug/history-replay-intent')
    const intent = intents[0]
    if (intents.length !== 1 || intent?.type !== 'debug/history-replay-intent') {
      throw new Error(`session "${params.sessionId}" already exists without an owned replay intent; use a new session`)
    }
    const savedVersion: number = intent.data.version
    const storedTimeline = intent.data.historyTimeline === undefined
      ? undefined
      : parseHistoryTimeline(intent.data.historyTimeline, params.historyMessages)
    if (savedVersion !== 1 || intent.data.replayId !== params.replayId
      || intent.data.messageCount !== params.historyMessages.length
      || (storedTimeline === undefined ? params.historyTimeline !== undefined
        : params.historyTimeline === undefined
          || canonicalHistoryJson(storedTimeline) !== canonicalHistoryJson(params.historyTimeline))) {
      throw new Error(`replayId "${params.replayId}" was already used with different history parameters`)
    }
    assertReplayFingerprint(intent.data.fingerprint, identity, params.replayId)
    return events.slice(Number(intent.seq) + 1)
  }

  private canOpenNativeHistory(): boolean {
    const memory = this.ctx.get('continuumMemory') as HistoryContinuumMemory | undefined
    const state = memory?.state?.()
    return this.options.debugHistoryReplay !== true && !(state?.enabled && state.mode === 'active')
  }

  private async openNativeHistory(params: NativeHistoryParams): Promise<{ sessionId: string }> {
    if (!this.initialized) throw new Error('SDK server is not initialized')
    this.assertOwnedRoot(params.sessionId)
    if (!this.canOpenNativeHistory()) throw new Error('native history import requires a native profile')
    params = this.normalizeHistoryTimeline(params)
    this.assertHistoryInput(params, NATIVE_HISTORY_FIELDS)
    if (params.historyMessages.length === 0) throw new TypeError('native history import requires at least one message')
    await this.claimReplaySlot()
    if (this.shuttingDown || this.releasingSessions.has(params.sessionId)) {
      this.releaseReplaySlot()
      throw new Error('native history import is unavailable during shutdown or release')
    }
    this.activePrompts.set(params.sessionId, (this.activePrompts.get(params.sessionId) ?? 0) + 1)
    try {
      await this.verifyReplayAttachments(params.historyMessages)
      const record = await this.getOrCreateSession({
        ...params, contentBlocks: [],
      })
      await this.drainSettled(record.handle.agent, params.sessionId)
      return { sessionId: params.sessionId }
    } finally {
      const remaining = (this.activePrompts.get(params.sessionId) ?? 1) - 1
      if (remaining > 0) this.activePrompts.set(params.sessionId, remaining)
      else this.activePrompts.delete(params.sessionId)
      this.releaseReplaySlot()
    }
  }

  /** Verify every referenced object through the mounted attachment provider before creating an Agent. */
  private async verifyReplayAttachments(
    messages: readonly SessionHistoryMessage[], signal?: AbortSignal,
  ): Promise<DebugReplayAttachmentCounts> {
    const blocks = messages.flatMap(message => typeof message.content === 'string' ? [] : message.content)
    return this.verifyReplayAttachmentRefs(blocks.filter(block => block.type === 'image' || block.type === 'file'), signal)
  }

  private async verifyReplayAttachmentRefs(
    blocks: readonly ReplayAttachment[], signal?: AbortSignal,
  ): Promise<DebugReplayAttachmentCounts> {
    const total = blocks.length
    if (total === 0) return { total, missing: 0, unverified: 0 }
    const attachments = this.ctx.get('attachments')
    let missing = 0
    let unverified = 0
    if (attachments === undefined) {
      unverified = total
    } else {
      for (const block of blocks) {
        signal?.throwIfAborted()
        try {
          if (block.type === 'image') await attachments.readImage(block.attachment, signal)
          else for await (const chunk of attachments.readFileStream(block.attachment, signal)) void chunk
        } catch (error: unknown) {
          signal?.throwIfAborted()
          if (isAttachmentError(error) && error.code === 'ATTACHMENT_NOT_FOUND') missing += 1
          else unverified += 1
        }
      }
    }
    const counts = { total, missing, unverified }
    if (missing > 0 || unverified > 0) {
      const message = attachments === undefined
        ? 'debug history attachment references require ctx.attachments'
        : 'debug history attachment verification failed'
      throw Object.assign(new Error(message), { data: { canPrompt: false, attachments: counts } })
    }
    return counts
  }

  private async assertReadableReplayAttachments(blocks: readonly ReplayAttachment[]): Promise<void> {
    try {
      await this.verifyReplayAttachmentRefs(blocks)
    } catch (cause: unknown) {
      throw new Error('a replay attachment is currently not readable; current query was not sent', { cause })
    }
  }

  private ensureReplayRouteHeader(agent: Agent): boolean {
    const stored = agent.session.requestHeader()
    if (stored !== undefined) {
      if (!headerEquals(stored, replayRouteHeader(agent))) {
        throw new Error('native history replay route differs from its stored request header')
      }
      return true
    }
    emitReplayRouteHeader(agent)
    return true
  }
  /** Whether memory is off and a native pressure policy is mounted for replayed history. */
  private nativePressureActive(): boolean {
    const state = (this.ctx.get('continuumMemory') as HistoryContinuumMemory | undefined)?.state?.()
    return !(state?.enabled === true && state.mode === 'active')
      && (this.ctx.get('compaction') as ReplayCompaction | undefined)?.assessPressure !== undefined
  }

  /** Recover pressure facts only from the replay prefix held under the Session write claim. */
  private recoveredReplayPressure(
    events: readonly SessionEvent[], turn: number, stepEndSeq: SessionSeq, closedThroughSeq?: SessionSeq,
  ): ReplayPressureProgress | undefined {
    const first = events[0]?.seq
    if (first === undefined) return undefined
    const stepIndex = stepEndSeq - first
    if (stepIndex < 0 || stepIndex >= events.length) return undefined
    let turnIndex = stepIndex
    while (turnIndex >= 0 && events[turnIndex]?.type !== 'turn/start') turnIndex -= 1
    const turnEvents = events.slice(turnIndex + 1, closedThroughSeq === undefined ? undefined : closedThroughSeq - first)
    const start = turnEvents.findLast(event => event.type === 'compaction/start')
    const close = turnEvents.findLast(event => event.type === 'compaction/end')
    const summary = turnEvents.findLast(event => event.type === 'compaction/summary')
    const failed = { pressureOutcome: 'failed', pressureFailure: 'compaction-failed' } as const
    if (start === undefined && close === undefined && summary === undefined) {
      if (closedThroughSeq === undefined) return undefined
      if (turnEvents.some(event => event.type === 'debug/history-replay-progress' && event.data.pressureOutcome === 'failed')) return failed
      return { pressureOutcome: 'below-threshold', pressureEvidence: 'inferred-from-closed-turn' }
    }
    if (start === undefined || close === undefined || start.seq <= stepEndSeq || close.seq <= start.seq
      || start.data.compactionId !== close.data.compactionId || start.data.trigger !== 'pressure'
      || start.data.turn !== turn || close.data.turn !== turn) return failed
    const matchingSummary = summary?.data.compactionId === start.data.compactionId ? summary : undefined
    if (close.data.error !== undefined) {
      // A failed model call without a durable summary can be retried in an open turn.
      return closedThroughSeq === undefined && summary === undefined ? undefined : failed
    }
    if (matchingSummary === undefined || matchingSummary.seq <= start.seq || matchingSummary.seq >= close.seq
      || close.data.generationAdvanced === false) return failed
    const replacement = events[matchingSummary.seq + 1 - first]
    const { shadowedRange, shadowedSeqs } = matchingSummary.data
    if (replacement?.type !== 'user/message' || replacement.data.source.kind !== 'compact-checkpoint'
      || replacement.seq >= close.seq || typeof replacement.surfaceOp !== 'object' || !Object.is(replacement.surfaceOp.op, 'replace')
      || replacement.surfaceOp.startSeq !== shadowedRange.start || replacement.surfaceOp.endSeq !== shadowedRange.end
      || shadowedSeqs[0] !== shadowedRange.start || shadowedSeqs.at(-1) !== shadowedRange.end
      || shadowedSeqs.some((seq, index) => {
        const previous = shadowedSeqs[index - 1]
        return seq < first || seq >= start.seq || (previous !== undefined && seq <= previous)
      })
      || replacement.sourceEventSeqs?.length !== shadowedSeqs.length + 2
      || replacement.sourceEventSeqs[0] !== start.seq || replacement.sourceEventSeqs[1] !== matchingSummary.seq
      || !shadowedSeqs.every((seq, index) => replacement.sourceEventSeqs?.[index + 2] === seq)
      || events.some(event => event.type === 'debug/history-replay-progress' && event.data.compactionId === close.data.compactionId)) return failed
    return { pressureOutcome: 'compacted', compactionId: close.data.compactionId, compactionThroughSeq: close.seq }
  }

  private async compactReplayedTurn(
    engine: ReplayCompaction, agent: Agent, signal: AbortSignal,
  ): Promise<ReplayPressureProgress> {
    if (!this.ensureReplayRouteHeader(agent)) return { pressureOutcome: 'failed', pressureFailure: 'route-unknown' }
    let pressure
    try {
      pressure = await engine.assessPressure?.(agent, signal)
    } catch (error) {
      signal.throwIfAborted()
      this.ctx.logger.warn('native history replay pressure assessment failed', error)
      return { pressureOutcome: 'failed', pressureFailure: 'assessment-failed' }
    }
    if (pressure === undefined || !pressure.routeKnown || pressure.thresholdTokens === undefined) {
      return { pressureOutcome: 'failed', pressureFailure: 'route-unknown' }
    }
    const counts = { pressureTokens: pressure.totalTokens, thresholdTokens: pressure.thresholdTokens }
    if (!pressure.required) return { ...counts, pressureOutcome: 'below-threshold' }
    if (!pressure.compactable) {
      const pressureFailure = pressure.reason === 'summary-disabled' ? 'summary-disabled' : 'no-safe-range'
      return { ...counts, pressureOutcome: 'failed', pressureFailure }
    }
    const generation = agent.session.surface.replaceGeneration
    try {
      const result = await engine.compactIfNeeded(agent, 'pressure', signal)
      if (result === null && agent.session.surface.replaceGeneration <= generation) {
        return { ...counts, pressureOutcome: 'failed', pressureFailure: 'compaction-failed' }
      }
      const bracket = result === null ? {} : { compactionId: result.compactionId, compactionThroughSeq: result.endSeq }
      const after = await engine.assessPressure?.(agent, signal)
      if (after === undefined || after.required || !after.routeKnown) {
        return { ...counts, ...bracket, pressureOutcome: 'failed', pressureFailure: 'still-pressured' }
      }
      // Report the measurement taken after the replacement. `counts` is the
      // pre-compaction price, so recording only that makes a working
      // compaction read as one that left pressure unchanged or higher.
      return { ...counts, ...bracket, pressureAfterTokens: after.totalTokens, pressureOutcome: 'compacted' }
    } catch (error) {
      signal.throwIfAborted()
      this.ctx.logger.warn('native history replay compaction failed', error)
      return { ...counts, pressureOutcome: 'failed', pressureFailure: 'compaction-failed' }
    }
  }

  private async performReplayHistory(
    params: DebugHistoryReplayParams,
    identity: ReplayFingerprint,
    signal: AbortSignal,
    prefix?: readonly SessionEvent[],
  ): Promise<DebugHistoryReplayResult> {
    const digest = encodeReplayFingerprint(identity)
    await this.claimReplaySlot(signal)
    if (this.shuttingDown || this.releasingSessions.has(params.sessionId)) {
      this.releaseReplaySlot()
      throw new Error(`session "${params.sessionId}" cannot accept replay during shutdown or release`)
    }
    this.activePrompts.set(params.sessionId, (this.activePrompts.get(params.sessionId) ?? 0) + 1)
    let releaseSourceTimes: (() => void) | undefined
    try {
      signal.throwIfAborted()
      const attachments = await this.verifyReplayAttachments(params.historyMessages, signal)
      signal.throwIfAborted()
      const writer = new HistoryReplayWriter(params.replayId, params.historyMessages)
      const started = process.env.DSH_HISTORY_DIAGNOSTICS === '1' ? performance.now() : undefined
      const sample = started === undefined ? undefined : (phase: string): void => {
        const { heapUsed, heapTotal, external, rss } = process.memoryUsage()
        process.stderr.write(`DSH_HISTORY_DIAG_NODE ${JSON.stringify({
          phase, elapsedMs: Math.round(performance.now() - started), historyMessages: params.historyMessages.length,
          heapUsed, heapTotal, external, rss,
        })}\n`)
      }
      sample?.('replay_start')
      const cwd = params.cwd ?? this.cwd
      const generation = this.cancelGenerationOf(params.sessionId)
      const continueReplay = () => {
        signal.throwIfAborted()
        if (this.shuttingDown || this.releasingSessions.has(params.sessionId)
          || generation !== this.cancelGenerationOf(params.sessionId)) throw new Error('debug history replay was interrupted')
      }
      let sourceEvents: readonly SessionEvent[] = []
      let record: SessionRecord
      if (prefix === undefined) {
        if (params.monitorContext?.triggerKind === 'evaluation') this.replayMonitor().assertReplayCapacity?.()
        record = await this.createSession(params.sessionId, cwd, params.agentPreset)
        continueReplay()
        record.handle.agent.session.append('debug/history-replay-intent', {
          version: 1, replayId: params.replayId, fingerprint: digest, messageCount: params.historyMessages.length,
          ...(params.historyTimeline === undefined ? {} : { historyTimeline: params.historyTimeline }),
          ...(params.monitorContext === undefined ? {} : { monitorRunId: params.monitorContext.runId }),
        }, { ignorable: true })
        this.replayPromptGates.set(params.sessionId, false)
        const intent = await this.readReplayEvents(SessionId(params.sessionId))
        if (intent === undefined) throw new Error('debug history replay intent failed its durable readback')
        sourceEvents = this.replaySourceEvents(intent, params, identity)
      } else {
        sourceEvents = this.replaySourceEvents(prefix, params, identity)
        writer.verifyPrefix(sourceEvents)
        this.replayPromptGates.set(params.sessionId, false)
        const monitorIdentity = params.monitorContext
        let capturedPrefix: readonly SessionEvent[] | undefined
        const recoverMonitor: AgentSetup | undefined = monitorIdentity === undefined ? undefined : async (agentCtx, agent) => {
          const through = capturedPrefix?.at(-1)?.seq
          if (capturedPrefix === undefined || through === undefined) throw new Error('monitored replay prefix was not checked under the write claim')
          const firstSource = sourceEvents.find(isReplaySource)?.seq ?? Number(through) + 1
          const start = sourceEvents[0]?.seq ?? Number(through) + 1
          const cleanup = await this.replayMonitor().resumeReplay(agent.session, monitorIdentity, capturedPrefix, firstSource,
            event => event.seq >= start && isReplaySource(event))
          agentCtx.effect(() => cleanup)
        }
        record = this.sessions.get(params.sessionId) ?? await this.resumeSession(params.sessionId, cwd, params.agentPreset, (events) => {
          sourceEvents = this.replaySourceEvents(events, params, identity)
          writer.verifyPrefix(sourceEvents)
          capturedPrefix = events
          return true
        }, recoverMonitor)
      }
      continueReplay()
      const memory = this.ctx.get('continuumMemory') as HistoryContinuumMemory | undefined
      const state = memory?.state?.()
      const active = state?.enabled === true && state.mode === 'active'
      const compaction = active ? undefined : this.ctx.get('compaction') as ReplayCompaction | undefined
      const agent = record.handle.agent
      const sourceTimes = active && params.historyTimeline !== undefined
        ? historySourceTimes(params.replayId, params.historyMessages, params.historyTimeline) : undefined
      if (sourceTimes !== undefined) {
        for (const event of sourceEvents) sourceTimes.observe(event)
        releaseSourceTimes = memory?.bindReplaySourceTimes?.(agent.session, sourceTimes.lookup)
      }
      if (params.monitorContext !== undefined) {
        await this.replayMonitor().beginReplay(agent.session, params.monitorContext)
        continueReplay()
      }
      const reuse = params.settledReuse
      if (reuse !== undefined && (!active || memory?.appendReusedReplayEvidence === undefined)) {
        throw new Error('settled replay reuse requires the active Continuum rebinding capability')
      }
      const pressureEnabled = compaction?.assessPressure !== undefined
      if (this.nativePressureActive() && prefix !== undefined && openReplayTurn(sourceEvents)) {
        emitReplayRouteHeader(agent)
      }
      let pressure: ReplayPressureProgress | undefined
      let failedAt: { turn: number; nextMessageIndex: number; progressSeq: SessionSeq } | undefined
      const capture = this.ctx.get('sessionNativeMonitor') as {
        withReplaySource?(session: Session, append: () => SessionEvent): SessionEvent
      } | undefined
      const monitorSource = capture?.withReplaySource?.bind(capture, agent.session)
      const captureSource = sourceTimes === undefined ? monitorSource : (append: () => SessionEvent) => {
        const event = monitorSource === undefined ? append() : monitorSource(append)
        sourceTimes.observe(event)
        return event
      }
      const capacity = memory?.replayAdmissionLimit?.()
      const window = params.historyReplayConcurrency ?? (capacity === undefined || this.replayLimits.caseConcurrency === undefined
        ? undefined : Math.min(capacity, this.replayLimits.caseConcurrency))
      if (window !== undefined && (!active || window > (capacity ?? 0))) {
        throw new Error('Replay admission is no longer available at the requested concurrency')
      }
      const requested = window === undefined ? {} : { concurrency: window }
      // A slot can cover several records only when the active provider batches them. The caller's slot count never changes.
      const collectionWindow = window === undefined ? undefined : window * (memory?.replayBatchSize?.() ?? 1)
      const canAdmitTurn = window !== undefined
        || (prefix === undefined && memory?.supportsReplayTurnAdmission?.())
      const admitTurn = active && memory && reuse === undefined && canAdmitTurn
        ? async (write: () => Promise<void>, storedAfter?: SessionSeq, next?: () => Promise<void>) => {
          continueReplay()
          const afterSeq = storedAfter ?? SessionSeq(Number(agent.session.seq) - 1)
          await memory.admitReplayedHistory(agent, { replayId: params.replayId, afterSeq, ...requested }, write, signal, next)
          continueReplay()
        } : undefined
      const overlapBytes = prefix === undefined && active && !pressureEnabled && window !== undefined && window > 1
        ? memory?.replayIndexOverlapBytes?.() ?? 0 : 0
      const windowAdmission = overlapBytes ? memory?.admitReplayWindow?.bind(memory) : undefined
      const rolling = reuse === undefined ? windowAdmission && ((write: () => Promise<void>, concurrency: number) => {
        continueReplay()
        return windowAdmission(agent, { replayId: params.replayId, afterSeq: SessionSeq(Number(agent.session.seq) - 1), concurrency },
          write, signal).then(({ indexed, recheck }) => ({ indexed: indexed.catch(() => {
          continueReplay()
          return recheck ?? false as const
        }) }))
      }) : undefined
      const checkpoint = async () => {
        if (reuse !== undefined) {
          const store = this.ctx.get('sessions')
          if (!store || !await this.withSettlementDeadline(Promise.resolve(store.flush(agent.session)), params.sessionId)) {
            throw new Error('Reused replay progress requires a durable source flush')
          }
          return
        }
        if (!rolling) return this.drainSettled(agent, params.sessionId)
        // This turn's index is confirmed; never drain unrelated later admissions here.
        const store = this.ctx.get('sessions')
        if (!store || !await this.withSettlementDeadline(Promise.resolve(store.flush(agent.session)), params.sessionId)) {
          throw new Error('Replay progress requires a durable source flush')
        }
      }
      const writeReplaySources = async (): Promise<void> => {
        await writer.write(agent.session, sourceEvents, async (nextMessageIndex, throughSeq, closedTurn, group) => {
          continueReplay()
          // The complete admission window has settled. Persist its sources before publishing any of its turn checkpoints.
          if (!group || group.first) await checkpoint()
          continueReplay()
          agent.session.append('debug/history-replay-progress', {
            version: 1, replayId: params.replayId, nextMessageIndex, throughSeq, closedTurn, ...pressure,
          }, { ignorable: true })
          pressure = undefined
          if (!group || group.last) await checkpoint()
          continueReplay()
        }, pressureEnabled ? async (turn, nextMessageIndex, stepEndSeq, closedThroughSeq) => {
          continueReplay()
          pressure = this.recoveredReplayPressure(sourceEvents, turn, stepEndSeq, closedThroughSeq)
          ?? await this.compactReplayedTurn(compaction, agent, signal)
          continueReplay()
          if (pressure.pressureOutcome !== 'failed') return true
          const progress = agent.session.append('debug/history-replay-progress', {
            version: 1, replayId: params.replayId, nextMessageIndex, throughSeq: stepEndSeq,
            closedTurn: turn - 1, ...pressure,
          }, { ignorable: true })
          failedAt = { turn, nextMessageIndex, progressSeq: progress.seq }
          return false
        } : undefined, captureSource, admitTurn, collectionWindow, overlapBytes, rolling, window)
      }
      const intent = prefix?.find(event => event.type === 'debug/history-replay-intent')
        ?? (reuse === undefined ? sourceEvents.find(event => event.type === 'debug/history-replay-intent')
          : (await this.sessionEvents(SessionId(params.sessionId), true)).find(event => event.type === 'debug/history-replay-intent'))
      if (reuse === undefined) {
        await writeReplaySources()
      } else {
        if (intent === undefined || memory === undefined) throw new Error('settled replay reuse lost its native replay boundary')
        const appendReused = memory.appendReusedReplayEvidence?.bind(memory)
        if (appendReused === undefined) throw new Error('settled replay reuse has no rebinding implementation')
        const sourceEvents = reuse.sourceEvents
        if (sourceEvents === undefined) throw new Error('settled replay reuse lost its verified source prefix')
        await memory.admitReplayedHistory(agent, {
          replayId: params.replayId, afterSeq: intent.seq, settledReuse: true, ...requested,
        }, async () => {
          if (prefix === undefined) {
            writer.copySettledSources(agent.session, captureSource)
            await checkpoint()
            continueReplay()
          } else {
            await writeReplaySources()
          }
          const current = await this.sessionEvents(SessionId(params.sessionId), true)
          const previousSources = sourceEvents.filter(isReplaySource)
          const currentSources = current.filter(isReplaySource)
          if (previousSources.length !== currentSources.length) {
            throw new Error('reused source message count differs after the native write')
          }
          const sourceSeqs = previousSources.map((event: SessionEvent, index: number) => {
            const target = currentSources[index]
            if (target === undefined) throw new Error('reused source mapping is incomplete')
            return [event.seq, target.seq] as const
          })
          appendReused(agent, {
            sourceSessionId: SessionId(reuse.sourceSessionId),
            sourceEvents,
            sourceSeqs,
          })
        }, signal)
      }
      if (failedAt !== undefined) {
        await this.drainSettled(agent, params.sessionId)
        continueReplay()
        const stored = await this.sessionEvents(agent.session.id, true)
        const recorded = stored.some(event => event.seq === failedAt?.progressSeq
          && event.type === 'debug/history-replay-progress' && event.data.pressureOutcome === 'failed')
        return {
          sessionId: params.sessionId, replayId: params.replayId, replayedMessages: failedAt.nextMessageIndex,
          replayedTurns: failedAt.turn - 1, admittedRecords: 0, deduplicatedRecords: 0, rejectedCandidates: 0,
          failedCandidates: 0, uncoveredSources: 0, sourcePersistence: recorded ? 'durable' : 'unverified',
          indexPersistence: 'not-applicable', historyMode: 'native', attachments, canPrompt: false,
        }
      }
      const repair = prefix?.some(event => event.type === 'debug/history-replay' && !event.data.receipt.canPrompt)
      if (reuse === undefined && intent !== undefined && (window === undefined || repair)) {
        await memory?.admitReplayedHistory(agent, {
          replayId: params.replayId, afterSeq: intent.seq, ...requested,
        }, undefined, signal)
      }
      await this.drainSettled(record.handle.agent, params.sessionId)
      continueReplay()
      sample?.('replay_sources_durable')
      // Reconstruct the completed replay from the stored sources and admission facts.
      let events = await this.sessionEvents(SessionId(params.sessionId), true)
      const indexes = active ? await memory?.reconcileReplayIndexes?.(agent, events, signal) : undefined
      continueReplay()
      if (indexes?.changed) {
        await this.drainSettled(agent, params.sessionId)
        continueReplay()
        events = await this.sessionEvents(SessionId(params.sessionId), true)
      }
      const { lastSource, flushed, queued, records, applied, lastIndex, latestResults, candidateWrites,
        replayedTurns, users, outputs, progress } = replayEvidence(events, params.replayId)
      const sourcePersistence = flushed !== undefined
        && (lastSource === undefined || Number(flushed.data.throughSeq) >= Number(lastSource.seq))
        ? 'durable' : 'unverified'
      const unconfirmed = [...records].filter(id => !applied.has(id))
      let indexPersistence: DebugHistoryReplayResult['indexPersistence'] = 'not-applicable'
      if (active && records.size > 0) {
        if (unconfirmed.some(id => !queued.has(id))) indexPersistence = 'unverified'
        else if (unconfirmed.length > 0 || indexes?.complete === false) indexPersistence = 'pending'
        else if (flushed !== undefined && lastIndex !== undefined
          && Number(flushed.data.throughSeq) >= Number(lastIndex.seq)) indexPersistence = 'durable'
        else indexPersistence = 'unverified'
      }
      const candidateResults = latestResults.flatMap(result => result.candidateResults)
      const failedCandidates = candidateResults.filter(result => result.status !== 'record_accepted'
        && result.status !== 'already_exists' && result.status !== 'rejected').length
      const uncoveredSourceIds = new Set(candidateWrites.flatMap(write => (write.unexaminedSourceRefs ?? [])
        .map(ref => `${String(ref.sessionId)}:${String(ref.eventSeq)}`)))
      if (active) {
        const examinedUsers = new Set(candidateWrites.flatMap(write => write.origin === 'user-message'
          && write.triggerRef !== undefined
          ? [`${String(write.triggerRef.sessionId)}:${String(write.triggerRef.eventSeq)}`] : []))
        const executionWindows = candidateWrites.flatMap((write) => {
          const window = write.window
          if (write.origin !== 'execution' || window?.kind !== 'execution' || write.triggerRef === undefined
            || String(write.triggerRef.sessionId) !== String(record.handle.agent.session.id)
            || Number(write.triggerRef.eventSeq) !== Number(window.stepEndSeq)) return []
          const complete = write.coverage.sourceWindowComplete && write.coverage.candidateListComplete
            && write.coverage.missingEvidence.length === 0
          // Explicit omissions are already in uncoveredSourceIds and cannot be erased by overlapping windows.
          if (!complete && !write.unexaminedSourceRefs?.length) return []
          return [{ start: Number(window.stepStartSeq), end: Number(window.stepEndSeq) }]
        }).sort((a, b) => a.start - b.start)
        for (const seq of users) {
          const ref = `${String(agent.session.id)}:${String(seq)}`
          if (!examinedUsers.has(ref)) uncoveredSourceIds.add(ref)
        }
        // The durable log orders sources, not their asynchronously published execution receipts.
        let through = -1
        let position = 0
        for (const seq of outputs) {
          while (position < executionWindows.length) {
            const window = executionWindows[position]
            if (window === undefined || window.start > seq) break
            through = Math.max(through, window.end)
            position++
          }
          if (seq > through) uncoveredSourceIds.add(`${String(agent.session.id)}:${String(seq)}`)
        }
      }
      const uncoveredSources = uncoveredSourceIds.size
      const settledWrites = new Set(latestResults.map(result => result.writeId))
      const incompleteWrites = candidateWrites.some(write => write.status === 'failed'
        || (write.status === 'candidates_ready' && !settledWrites.has(write.writeId))
        || !write.coverage.sourceWindowComplete
        || !write.coverage.candidateListComplete || write.coverage.missingEvidence.length > 0)
        || latestResults.some(result => result.missingEvidence.length > 0 || result.partialFailures.length > 0)
      const receipt: DebugHistoryReplayResult = {
        replayId: params.replayId,
        sessionId: params.sessionId,
        replayedMessages: params.historyMessages.length,
        replayedTurns,
        admittedRecords: candidateResults.filter(result => result.status === 'record_accepted').length,
        deduplicatedRecords: candidateResults.filter(result => result.status === 'already_exists').length,
        rejectedCandidates: candidateResults.filter(result => result.status === 'rejected').length,
        failedCandidates,
        uncoveredSources,
        sourcePersistence,
        indexPersistence,
        historyMode: active ? 'continuum-active' : 'native',
        attachments,
        canPrompt: sourcePersistence === 'durable' && indexPersistence !== 'pending' && indexPersistence !== 'unverified'
          && failedCandidates === 0 && uncoveredSources === 0 && !incompleteWrites,
      }
      // A window without a verified index blocks its entire suffix. Only a complete durable readback can bridge it.
      if (rolling && receipt.canPrompt && indexes?.complete && lastSource) {
        if (progress === undefined || progress.data.nextMessageIndex < receipt.replayedMessages) {
          record.handle.agent.session.append('debug/history-replay-progress', {
            version: 1, replayId: params.replayId, nextMessageIndex: receipt.replayedMessages,
            throughSeq: lastSource.seq, closedTurn: lastSource.data.turn,
          }, { ignorable: true })
          await checkpoint()
          continueReplay()
        }
      }
      if (params.historySnapshot && receipt.canPrompt) {
        if (!memory?.freezeHistorySnapshot || !indexes?.complete || receipt.indexPersistence !== 'durable') {
          throw new Error('A history snapshot requires a completely reconciled hybrid index')
        }
        const prefix = await this.sessionEvents(agent.session.id, true)
        const snapshotId = await memory.freezeHistorySnapshot(agent, prefix, historyDigest(prefix))
        continueReplay()
        if (agent.session.seq !== prefix.length || !this.canForkHistory()) throw new Error('History changed during snapshot publication')
        Object.assign(receipt, { snapshotId })
      }
      const priorReceipt = sourceEvents.findLast(event => event.type === 'debug/history-replay')
      if (priorReceipt === undefined || JSON.stringify(priorReceipt.data.receipt) !== JSON.stringify(receipt)) {
        record.handle.agent.session.append('debug/history-replay', {
          version: 1, replayId: params.replayId, fingerprint: digest, receipt,
          ...(indexes?.indexFailures?.length ? { indexFailures: indexes.indexFailures } : {}),
        })
        await this.drainSettled(record.handle.agent, params.sessionId)
      }
      const persisted = await this.sessionEvents(SessionId(params.sessionId))
      const saved = persisted.findLast(event => event.type === 'debug/history-replay'
        && event.data.replayId === params.replayId)
      if (saved?.type !== 'debug/history-replay' || saved.data.fingerprint !== digest
        || JSON.stringify(saved.data.receipt) !== JSON.stringify(receipt)) {
        throw new Error('debug history replay receipt failed its durable readback')
      }
      sample?.('replay_receipt_durable')
      const accepted = parseDebugHistoryReplayResult(saved.data.receipt, params)
      this.replayPromptGates.set(params.sessionId, accepted.canPrompt)
      return accepted.canPrompt && active ? { ...accepted, receiptSeq: Number(saved.seq) } : accepted
    } finally {
      releaseSourceTimes?.()
      const remaining = (this.activePrompts.get(params.sessionId) ?? 1) - 1
      if (remaining > 0) this.activePrompts.set(params.sessionId, remaining)
      else this.activePrompts.delete(params.sessionId)
      this.releaseReplaySlot()
    }
  }

  /**
   * Queue one identified current user prompt after admitting its optional ordered history.
   * @param params - target session, current user content, and history for a new session.
   * @returns the queued message identity; no storage flush is awaited.
   */
  async prompt(params: SessionPromptParams): Promise<SessionPromptResult> {
    if (!this.initialized) throw new Error('SDK server is not initialized')
    this.assertOwnedRoot(params.sessionId)
    if ('historyMessages' in params) {
      throw new TypeError('session/prompt accepts only current input; use debug/session/replay-history for historyMessages')
    }
    const sessionId = params.sessionId
    if (this.releasingSessions.has(sessionId)) {
      throw new Error(`session "${sessionId}" is being released`)
    }
    const monitored = params.monitorContext !== undefined
    if (this.monitoringPromptStarts.has(sessionId) || (monitored && (this.activePrompts.get(sessionId) ?? 0) > 0)) {
      throw new Error('SDK monitored prompt cannot overlap another prompt being prepared')
    }
    if (monitored) this.monitoringPromptStarts.add(sessionId)
    this.activePrompts.set(sessionId, (this.activePrompts.get(sessionId) ?? 0) + 1)
    try {
      return await this.promptActive(params)
    } finally {
      if (monitored) this.monitoringPromptStarts.delete(sessionId)
      const remaining = (this.activePrompts.get(sessionId) ?? 1) - 1
      if (remaining > 0) this.activePrompts.set(sessionId, remaining)
      else this.activePrompts.delete(sessionId)
    }
  }

  private async promptActive(params: SessionPromptParams): Promise<SessionPromptResult> {
    const identity = parseSdkMonitorContext(params.monitorContext, params.sessionId)
    const monitor = identity === undefined ? undefined : this.ctx.get('sessionNativeMonitor') as SdkNativePromptMonitor | undefined
    if (identity !== undefined && monitor?.trackTurn === undefined) throw new Error('SDK native monitor is not mounted')
    // Snapshot before any await: this prompt owns the generation it arrived in.
    const generation = this.cancelGenerationOf(params.sessionId)
    await this.assertReplayAllowsPrompt(params.sessionId, params.historySnapshotId)
    const replayRunId = this.replayMonitorRuns.get(params.sessionId)
    if (replayRunId !== undefined && replayRunId !== identity?.runId) {
      throw new Error('current query must use the monitorRunId of its Debug replay')
    }
    if (replayRunId === undefined && identity?.triggerKind === 'debug-replay') {
      throw new Error('debug-replay monitoring requires its original monitored replay')
    }
    const replayMonitor = replayRunId === undefined ? undefined : this.replayMonitor()
    const rec = replayMonitor !== undefined && identity !== undefined
      ? await this.openMonitoredReplayPrompt(params, identity, replayMonitor)
      : await this.getOrCreateSession(params)
    // An agent-loop-only reload disposes the loop's agents while this record
    // survives; a retained agent accepts followup() silently, so validate the
    // record against the live registry before delivery.
    this.assertLiveAgent(rec, params.sessionId)
    const content = await durablePromptContent(this.ctx, params.contentBlocks)
    // Attachment admission crosses an async boundary where shutdown or an
    // agent-loop reload may detach the retained handle.
    this.assertLiveAgent(rec, params.sessionId)
    // Re-read after the last await: a cancel that arrived while this prompt
    // was prepared owns this generation, so the prompt must not start work the
    // caller already stopped. The check and followup below run without an
    // await, so a cancel cannot interleave between them.
    if (this.cancelGenerationOf(params.sessionId) !== generation) {
      throw new Error(`session was cancelled while this prompt was in flight: ${params.sessionId}`)
    }
    const message = createUserMessage({
      content,
      source: { kind: 'user', entrypoint: 'sdk' },
    })
    let registered = false
    try {
      if (identity !== undefined && monitor !== undefined) {
        if (rec.handle.agent.status !== 'idle') throw new Error('SDK native monitor requires an idle Session before delivery')
        if (replayMonitor === undefined) await monitor.trackTurn(rec.handle.agent.session, identity, String(message.id))
        else await replayMonitor.bindReplayTurn(rec.handle.agent.session, identity, String(message.id))
        registered = true
        this.assertLiveAgent(rec, params.sessionId)
        if (this.cancelGenerationOf(params.sessionId) !== generation) {
          throw new Error(`session was cancelled while this prompt was in flight: ${params.sessionId}`)
        }
      }
      if (params.execEndpoint !== undefined) {
        rec.handle.agent.session.append('exec/endpoint', { endpoint: params.execEndpoint, requestId: message.id })
      }
      rec.handle.agent.followup(message)
    } catch (error: unknown) {
      if (registered && identity !== undefined && monitor !== undefined) {
        try {
          await monitor.finish(identity.runId, this.cancelGenerationOf(params.sessionId) === generation ? 'failed' : 'cancelled')
        } catch (settlementError: unknown) {
          this.ctx.logger.warn(`SDK native monitor could not record prompt failure: ${String(settlementError)}`)
        }
      }
      throw error
    }
    return { messageId: message.id }
  }

  private async openMonitoredReplayPrompt(
    params: SessionPromptParams, identity: SessionMonitorContext, monitor: SdkNativeReplayMonitor,
  ): Promise<SessionRecord> {
    const sessionId = params.sessionId
    if (this.sessions.has(sessionId)) {
      monitor.assertReplayRunAvailable(sessionId, identity)
      return this.getOrCreateSession(params)
    }
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) throw new Error('monitored replay requires Session persistence')
    const header = await (async () => {
      await using reader = await persistence.open(SessionId(sessionId), 'read')
      return reader.header
    })()
    if ((params.cwd !== undefined && params.cwd !== header.cwd)
      || (params.agentPreset !== undefined && params.agentPreset !== header.agentPreset)) {
      throw new Error('current prompt must retain its monitored replay Session options')
    }
    let recovered: readonly SessionEvent[] | undefined
    let historyBounds: { after: number; before: number; firstSource: number } | undefined
    return this.resumeSession(sessionId, header.cwd ?? this.cwd, header.agentPreset, (events) => {
      const cut = inheritedSnapshot(events)
      const own = cut ? events.slice(Number(cut.seq) + 1) : events
      const intents = own.filter(event => event.type === 'debug/history-replay-intent')
      const receipts = own.filter(event => event.type === 'debug/history-replay')
      const intent = intents[0]
      const receipt = receipts.at(-1)
      if (intents.length !== 1 || intent?.data.monitorRunId !== identity.runId
        || receipt === undefined || receipt.seq <= intent.seq || receipt.data.replayId !== intent.data.replayId
        || receipts.slice(0, -1).some(previous => previous.seq <= intent.seq
          || previous.data.replayId !== intent.data.replayId || previous.data.receipt.canPrompt
          || previous.data.fingerprint !== receipt.data.fingerprint)
        || !parseDebugHistoryReplayResult(receipt.data.receipt, { sessionId, replayId: intent.data.replayId }).canPrompt
        || events.some(event => event.seq > receipt.seq && event.type !== 'session/flushed' && event.type !== 'session/end-seed')) {
        throw new Error('native monitor replay run is not safe to resume before its current prompt')
      }
      const sources: { role: 'user' | 'assistant'; content: readonly ContentBlock[] }[] = []
      const after = cut ? -1 : intent.seq
      const before = cut?.seq ?? receipt.seq
      for (const event of events.slice(Number(after) + 1, Number(before))) {
        if (event.type === 'user/message' && event.data.source.kind === 'user') sources.push({ role: 'user', content: event.data.content })
        if (event.type === 'assistant/message') sources.push({ role: 'assistant', content: event.data.message.content })
      }
      if (intent.data.historyTimeline !== undefined) parseStoredHistoryTimeline(intent.data.historyTimeline, sources)
      recovered = events
      // The original timeline covers inherited messages, but the child's monitor only owns the private suffix.
      historyBounds = { after: intent.seq, before: receipt.seq,
        firstSource: own.find(event => event.seq > intent.seq && event.seq < receipt.seq && isReplaySource(event))?.seq ?? receipt.seq,
      }
      return true // A completed replay has no live turn to repair.
    }, async (agentCtx, agent) => {
      const bounds = historyBounds
      if (recovered === undefined || bounds === undefined) throw new Error('monitor replay prefix was not checked under the write claim')
      const cleanup = await monitor.resumeReplay(agent.session, identity, recovered, bounds.firstSource,
        event => event.seq > bounds.after && event.seq < bounds.before && isReplaySource(event))
      agentCtx.effect(() => cleanup)
    })
  }

  private replayMonitor(): SdkNativeReplayMonitor {
    const monitor = this.ctx.get('sessionNativeMonitor') as Partial<SdkNativeReplayMonitor> | undefined
    if (monitor?.beginReplay === undefined || monitor.bindReplayTurn === undefined
      || monitor.assertReplayRunAvailable === undefined || monitor.resumeReplay === undefined
      || monitor.trackTurn === undefined || monitor.finish === undefined) {
      throw new Error('SDK native replay monitor is not mounted')
    }
    return monitor as SdkNativeReplayMonitor
  }

  private readonly snapshotPrompts = new Map<string, string>()

  private async assertReplayAllowsPrompt(sessionId: string, expectedSnapshot?: string): Promise<void> {
    if (expectedSnapshot !== undefined && (typeof expectedSnapshot !== 'string'
      || !/^[a-f0-9]{64}$/u.test(expectedSnapshot) || !this.canForkHistory())) throw new Error('Invalid or unavailable history snapshot')
    if (this.replaySessions.has(sessionId)) throw new Error('debug history replay has not completed')
    if (this.options.debugHistoryReplay !== true) return
    const known = this.replayPromptGates.get(sessionId)
    if (known !== false) {
      const cached = this.replayPromptAttachments.get(sessionId)
      if (known === true && cached !== undefined && expectedSnapshot === undefined && !this.snapshotPrompts.has(sessionId)) {
        await this.assertReadableReplayAttachments(cached)
        return
      }
      if (known === undefined && this.ctx.get('sessionPersistence') === undefined) return
      const events = await this.readReplayEvents(SessionId(sessionId))
      const intent = events?.findLast(event => event.type === 'debug/history-replay-intent')
      const cut = events && inheritedSnapshot(events)
      if (expectedSnapshot !== undefined && cut?.data.receipt.snapshotId !== expectedSnapshot) {
        throw new Error('Prompt requires an existing fork of the expected history snapshot')
      }
      const receipts = events?.slice(cut ? Number(cut.seq) + 1 : 0).filter(event => event.type === 'debug/history-replay') ?? []
      const receipt = receipts.at(-1)
      if (known === undefined && intent === undefined && receipt === undefined) return
      if (events !== undefined && receipt !== undefined
        && (intent === undefined ? receipts.length === 1 : receipt.seq > intent.seq && intent.data.replayId === receipt.data.replayId)
        && receipts.slice(0, -1).every(prior => !prior.data.receipt.canPrompt
          && prior.data.replayId === receipt.data.replayId && prior.data.fingerprint === receipt.data.fingerprint)) {
        if (cut) {
          if (!intent || intent.seq <= cut.seq || intent.data.fingerprint !== receipt.data.fingerprint
            || cut.data.receipt.snapshotId !== receipt.data.receipt.snapshotId) throw new Error('History fork has no matching receipt')
          await this.verifySnapshot(events, cut)
        }
        const historyStart = cut || intent === undefined ? 0 : Number(intent.seq) + 1
        const historyEnd = Number(cut?.seq ?? receipt.seq)
        const sourceMessages: { role: 'user' | 'assistant'; content: readonly ContentBlock[] }[] = []
        for (const event of events.slice(historyStart, historyEnd)) {
          if (event.type === 'user/message' && event.data.source.kind === 'user') sourceMessages.push({ role: 'user', content: event.data.content })
          if (event.type === 'assistant/message') sourceMessages.push({ role: 'assistant', content: event.data.message.content })
        }
        if (intent?.data.historyTimeline !== undefined) {
          parseStoredHistoryTimeline(intent.data.historyTimeline, sourceMessages)
        }
        const accepted = parseDebugHistoryReplayResult(receipt.data.receipt, { replayId: receipt.data.replayId, sessionId })
        if (accepted.canPrompt && accepted.sourcePersistence === 'durable'
          && (accepted.indexPersistence === 'durable' || accepted.indexPersistence === 'not-applicable')
          && accepted.failedCandidates === 0 && accepted.uncoveredSources === 0) {
          const blocks: ReplayAttachment[] = []
          for (const event of events.slice(historyStart, historyEnd)) {
            const content = event.type === 'user/message' && event.data.source.kind === 'user' ? event.data.content
              : event.type === 'assistant/message' ? event.data.message.content : []
            for (const block of content) {
              if (block.type === 'image' || block.type === 'file') blocks.push(block)
            }
          }
          if (intent?.data.monitorRunId !== undefined) this.replayMonitorRuns.set(sessionId, intent.data.monitorRunId)
          if (cut && accepted.snapshotId) this.snapshotPrompts.set(sessionId, accepted.snapshotId)
          this.replayPromptAttachments.set(sessionId, blocks)
          this.replayPromptGates.set(sessionId, true)
          await this.assertReadableReplayAttachments(blocks)
          return
        }
      }
    }
    throw new Error('debug history replay has no durable receipt permitting the current query')
  }

  private cancelGenerationOf(sessionId: string): number {
    return this.cancelGenerations.get(sessionId) ?? 0
  }

  /**
   * Release one SDK session; forced release cancels active work before disposal.
   * Ordinary release still requires an idle session and durable log readback.
   * @param params - identity of the session to release and whether to force disposal.
   * @returns confirmation that no live Agent or Session remains for the identity.
   */
  async release(params: SessionReleaseParams): Promise<SessionReleaseResult> {
    if (!this.initialized) throw new Error('SDK server is not initialized')
    this.assertOwnedRoot(params.sessionId)
    if (this.shuttingDown) throw new Error('SDK server is shutting down')
    const sessionId = params.sessionId
    if (this.releasingSessions.has(sessionId)) {
      throw new Error(`session "${sessionId}" release is already in progress`)
    }
    const replay = this.replaySessions.get(sessionId)
    if (((this.activePrompts.get(sessionId) ?? 0) > 0 || replay !== undefined) && params.force !== true) {
      throw new Error(`session "${sessionId}" has a prompt request in progress`)
    }
    if (replay === undefined && !this.sessions.has(sessionId) && !this.sessionCreations.has(sessionId)) {
      return { sessionId, released: true }
    }
    if (!this.canReleaseSessions()) {
      throw new Error('session/release requires session storage, persistence and query services')
    }
    this.releasingSessions.add(sessionId)
    const task = this.releaseSession(sessionId, params.force === true)
    this.releaseTasks.add(task)
    try {
      return await task
    } finally {
      this.releaseTasks.delete(task)
      this.releasingSessions.delete(sessionId)
    }
  }

  private async releaseSession(sessionId: string, force: boolean): Promise<SessionReleaseResult> {
    const replay = this.replaySessions.get(sessionId)
    if (replay !== undefined) {
      replay.controller.abort(new Error('debug history replay was released'))
      await Promise.allSettled([replay.task])
    }
    const pending = this.sessionCreations.get(sessionId)
    if (pending !== undefined) await pending
    const record = this.sessions.get(sessionId)
    if (record === undefined) return { sessionId, released: true }
    this.assertLiveAgent(record, sessionId)
    const agent = record.handle.agent
    if (force) {
      // A failed cancellation cannot satisfy the idle barrier. Refuse any
      // prompt still preparing, then let the handle dispose and await its own
      // work instead of leaving this session registered forever.
      this.cancelGenerations.set(sessionId, this.cancelGenerationOf(sessionId) + 1)
      agent.cancel({ kind: 'user' })
      await record.handle.dispose()
      if (this.sessions.get(sessionId) === record) this.sessions.delete(sessionId)
      return { sessionId, released: true }
    }
    if (agent.status === 'running' || agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) {
      throw new Error(`session "${sessionId}" is running or has pending input`)
    }
    await this.withSettlementDeadline(agent.whenIdle(), sessionId)
    await this.drainSettled(agent, sessionId)

    const live = this.ctx.get('sessions')?.get(SessionId(sessionId))
    if (live === undefined) throw new Error(`session "${sessionId}" disappeared before release`)
    const expectedThrough = Number(live.seq) - 1
    const persisted = await this.sessionEvents(SessionId(sessionId))
    const persistedThrough = Number(persisted[persisted.length - 1]?.seq ?? -1)
    if (persistedThrough !== expectedThrough) {
      throw new Error(
        `session "${sessionId}" is not durable through seq ${expectedThrough} (stored through ${persistedThrough})`,
      )
    }

    await record.handle.dispose()
    if (this.sessions.get(sessionId) === record) this.sessions.delete(sessionId)
    return { sessionId, released: true }
  }

  /**
   * Cancel one session's active and queued work, then wait for it to stop.
   * Other sessions and the surrounding runtime are untouched.
   * @param params - the session whose work must stop.
   * @returns confirmation only after the session reached quiescence.
   */
  async cancel(params: SessionCancelParams): Promise<SessionCancelResult> {
    if (!this.initialized) throw new Error('SDK server is not initialized')
    this.assertOwnedRoot(params.sessionId)
    // Advance before replay cancellation waits: a prompt already preparing
    // re-reads this generation before its synchronous delivery and is refused.
    this.cancelGenerations.set(params.sessionId, this.cancelGenerationOf(params.sessionId) + 1)
    const replay = this.replaySessions.get(params.sessionId)
    if (replay !== undefined) {
      replay.controller.abort(new Error('debug history replay was cancelled'))
      await this.withSettlementDeadline(Promise.allSettled([replay.task]), params.sessionId)
    }
    const rec = this.sessions.get(params.sessionId)
    if (rec === undefined) {
      // No live agent means no work to stop. A prompt still awaiting session
      // creation is refused by the generation check, so none can start later.
      return { sessionId: params.sessionId, cancelled: true }
    }
    this.assertLiveAgent(rec, params.sessionId)
    rec.handle.agent.cancel({ kind: 'user' })
    // Settlement, not the request above, is what this method reports. The
    // agent's own idle only drains its turn; observations queued at the last
    // step boundary and their durable flush are the two facts a caller of
    // cancel must be able to read back immediately. The status notification
    // itself stays with the listener, which applies the same barrier.
    await rec.handle.agent.whenIdle()
    await this.drainSettled(rec.handle.agent, params.sessionId)
    return { sessionId: params.sessionId, cancelled: true }
  }

  /** Sessions whose settled-idle notification already went out, until the next running transition. */
  private readonly idleAnnounced = new Set<string>()
  /** Per-session status generation; a later transition makes an older settled-idle stale. */
  private readonly statusEpochs = new Map<string, number>()
  /** One in-flight settle-and-flush per agent, shared by the notification and cancel. */
  private readonly settledDrains = new Map<Agent, Promise<void>>()

  private bumpStatusEpoch(sessionId: string): number {
    const next = (this.statusEpochs.get(sessionId) ?? 0) + 1
    this.statusEpochs.set(sessionId, next)
    return next
  }

  /**
   * The mounted memory service, read structurally: a context that publishes a
   * different implementation under this name (a test stand-in, a stripped
   * composition) has no settlement queue to wait for.
   * @returns the service when it exposes {@link SettledObservations.whenSettled}.
   */
  private settledObservations(): SettledObservations | undefined {
    const candidate = this.ctx.get('continuumMemory') as Partial<SettledObservations> | undefined
    return typeof candidate?.whenSettled === 'function' ? candidate as SettledObservations : undefined
  }

  /** Whether any mounted fact source can still be inserting facts for an idle Agent. */
  private hasSettlementSources(): boolean {
    return this.dispatchRecorder !== undefined || this.settledObservations() !== undefined
  }

  /**
   * Reject when `work` has not settled within this runtime's settlement bound;
   * `settlementTimeoutMs: 0` disables the timer. The timer is unref'd so an
   * otherwise finished process is never held open by a barrier nobody waits on.
   * A rejection of `work` propagates as the same value.
   * @param work - the barrier to bound.
   * @param sessionId - session named in the timeout failure.
   * @returns the barrier's own outcome when it settles in time.
   */
  private withSettlementDeadline<T>(work: Promise<T>, sessionId: string): Promise<T> {
    const timeoutMs = this.options.settlementTimeoutMs ?? 30_000
    if (timeoutMs <= 0) return work
    const deadline = Promise.withResolvers<never>()
    const timer = setTimeout(() => {
      deadline.reject(new Error(`session "${sessionId}" did not settle and flush within ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref()
    // Pass through the listener's original rejection, including non-Error values.
    return Promise.race([work, deadline.promise]).finally(() => { clearTimeout(timer) })
  }

  /**
   * Wait for every fact this Agent's last work produced, then make its log
   * durable. Three facts are distinct: the loop stopped, the recorder's
   * scheduled settlement records were inserted, and the queued memory
   * admissions resolved. Only after all three does the Session flush. Concurrent
   * callers (the status listener and `cancel`) share one pass, so a session's
   * observations are never awaited twice.
   * @param agent - the session's live agent.
   * @returns a promise that resolves after settlement and the storage flush.
   * @throws when the recorder, the memory service, or the flush reports failure,
   *   or the barrier exceeds {@link HarnessSdkJsonRpcServerOptions.settlementTimeoutMs}.
   */
  private drainSettled(agent: Agent, sessionId: string): Promise<void> {
    const pending = this.settledDrains.get(agent)
    if (pending !== undefined) return pending
    const drain = (async () => {
      await this.withSettlementDeadline((async () => {
        // Native dispatch settlement records are appended from a microtask
        // after the publishing append unwinds; wait for that queue, not for a
        // scheduler delay.
        await this.dispatchRecorder?.whenSettled(SessionId(sessionId))
        await this.settledObservations()?.whenSettled(agent)
      })(), sessionId)
      // A composition that publishes something else under this name has no
      // live session to flush; only the store's real surface is awaited.
      const sessions = this.ctx.get('sessions')
      const store = typeof sessions?.get === 'function' && typeof sessions.flush === 'function'
        ? sessions as {
          get(id: SessionId): Session | undefined
          flush(session: Session): Promise<boolean>
        }
        : undefined
      const live = store?.get(SessionId(sessionId))
      if (store !== undefined && live !== undefined) {
        // 覆盖范围在 flush 之前固定：等待期间可以有新事件进入内存，
        // 只有这一刻之前的序号才是本次确认真正写进存储的部分。
        const throughSeq = Number(live.seq) - 1
        const participated = await this.withSettlementDeadline(
          Promise.resolve(store.flush(live)), sessionId,
        )
        // `false` 表示没有任何持久化监听器参与：此时没有“已落盘”这件事，
        // 不能凭一次返回就写出成功确认。
        if (participated && throughSeq >= 0) {
          live.append('session/flushed', {
            sessionId: SessionId(sessionId),
            throughSeq: SessionSeq(throughSeq),
          })
          // 确认记录本身也必须持久化：它回答“已落盘到哪里”，若重启后这段结论
          // 消失，读者就无法核对。再走一次屏障把它写入存储。
          await this.withSettlementDeadline(Promise.resolve(store.flush(live)), sessionId)
        } else if (!participated) {
          // 没有任何持久化监听器参与：这一次没有“已落盘”的事实可报告。
          // 不能静默通过——调用方会看到 settled，却找不到落盘证据。
          this.ctx.logger.warn(
            `session "${sessionId}": flush reported no durability participant; `
            + 'no session/flushed record was written',
          )
        }
      }
    })().finally(() => {
      // Only this pass may retire its own entry: a later turn can have
      // installed a newer pass after a running transition.
      if (this.settledDrains.get(agent) === drain) this.settledDrains.delete(agent)
    })
    this.settledDrains.set(agent, drain)
    return drain
  }

  /**
   * Report one session idle only after its queued facts have settled and the
   * session log is durable. The loop itself already stopped, so the status
   * notification still goes out when the barrier fails — suppressing it would
   * hang a client waiting for quiescence — but the failure is logged at error
   * level and is never reported as settled evidence: `cancel` and `shutdown`
   * surface the same rejection to their callers.
   * @param agent - the session's live agent.
   * @param sessionId - the session whose idle transition this reports.
   * @param epoch - status generation captured when the transition arrived.
   */
  private async announceSettledIdle(agent: Agent, sessionId: string, epoch: number): Promise<void> {
    let settlement: SdkSessionSettlement = 'settled'
    try {
      await this.drainSettled(agent, sessionId)
    } catch (error: unknown) {
      settlement = 'failed'
      this.ctx.logger.error(`sdk session idle settlement failed for "${sessionId}": ${String(error)}`)
    }
    // A later transition owns the current status; a duplicate idle is not sent twice.
    if (this.statusEpochs.get(sessionId) !== epoch) return
    if (this.idleAnnounced.has(sessionId)) return
    this.idleAnnounced.add(sessionId)
    this.transport.notify('session.status', { sessionId, status: 'idle', settlement })
  }

  private assertLiveAgent(rec: SessionRecord, sessionId: string): void {
    if (this.ctx.agents.get(rec.handle.agent.id) !== rec.handle.agent) {
      throw new Error(`session agent was disposed outside the server: ${sessionId}`)
    }
  }

  /**
   * Dispose server-owned agents, adapter, and subscriptions to quiescence.
   * The surrounding context remains running.
   * @returns empty JSON-RPC result.
   */
  shutdown(): Promise<Record<string, never>> {
    this.shutdownTask ??= this.performShutdown()
    return this.shutdownTask
  }

  private async performShutdown(): Promise<Record<string, never>> {
    this.shuttingDown = true
    const pendingCreations = [...this.sessionCreations.values()]
    await Promise.allSettled(pendingCreations)
    this.sessionCreations.clear()
    await Promise.allSettled([...this.releaseTasks])
    const records = [...this.sessions.entries()]
    const failures: unknown[] = []
    // Stop each target Agent's own loop first and let it converge. The Agent's
    // Session, the event channel and the dispatch recorder all stay mounted
    // here: work still running at shutdown is cancelled by this step, and the
    // facts it commits on the way out must still reach storage. Disposal later
    // only re-runs an already-idle agent.
    const stops = await Promise.allSettled(records.map(async ([sessionId, rec]) => {
      const agent = rec.handle.agent
      const runtime = agent as Partial<Pick<Agent, 'status' | 'cancel' | 'whenIdle'>>
      if (runtime.status !== 'running' || runtime.cancel === undefined) return
      runtime.cancel({ kind: 'disposed' })
      if (runtime.whenIdle !== undefined) await this.withSettlementDeadline(runtime.whenIdle(), sessionId)
    }))
    failures.push(...rejectedReasons(stops))
    // Now the queues are quiet: drain the recorder's scheduled settlement
    // records and the memory admissions, then flush, still before unloading.
    const drains = await Promise.allSettled(records.map(([sessionId, rec]) =>
      this.drainSettled(rec.handle.agent, sessionId)))
    failures.push(...rejectedReasons(drains))
    this.settledDrains.clear()
    this.dispatchRecorder?.()
    this.dispatchRecorder = undefined
    this.sessions.clear()
    this.historyReplays.clear()
    for (const waiter of this.replayWaiters.splice(0)) {
      waiter.reject(new Error('SDK server is shutting down'))
    }
    this.cancelGenerations.clear()
    while (this.disposers.length > 0) {
      try {
        this.disposers.pop()?.()
      } catch (error) {
        failures.push(error)
      }
    }
    const teardownResults = await Promise.allSettled([
      ...records.map(([, rec]) => Promise.resolve().then(() => rec.handle.dispose())),
      ...(this.llmFiber === undefined ? [] : [Promise.resolve().then(() => this.llmFiber?.dispose())]),
    ])
    this.llmFiber = undefined
    failures.push(...rejectedReasons(teardownResults))
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'SDK server teardown failed')
    return {}
  }

  /**
   * Dispatch one incoming JSON-RPC request to its typed handler. Throws (→ a
   * JSON-RPC error response) on an unknown method.
   * @param method - the JSON-RPC method name.
   * @param params - the raw params object from the wire.
   * @returns the handler's result, to be serialized as the response.
   */
  async handleRequest(method: string, params: Record<string, unknown> | undefined): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.initialize(params as unknown as InitializeParams)
      case 'session/prompt':
        if (params !== undefined && ('history' in params || 'messages' in params || 'historyMessages' in params)) {
          throw new TypeError('session/prompt accepts only current input; use debug/session/replay-history for historyMessages')
        }
        return this.prompt(params as unknown as SessionPromptParams)
      case 'session/open-native-history': {
        const unsupported = Object.keys(params ?? {}).filter(key => !NATIVE_HISTORY_FIELDS.has(key))
        if (unsupported.length > 0) throw new TypeError('native history import has unsupported fields')
        return this.openNativeHistory(historyImportParams(params))
      }
      case 'debug/session/replay-history':
        return this.replayHistory(debugHistoryReplayParams(params))
      case 'session/cancel':
        return this.cancel(cancelParams(params))
      case 'session/release':
        return this.release(sessionReleaseParams(params))
      case 'session/monitor-status':
        return this.monitorStatus(params)
      case 'session/dispatches':
        return this.dispatches(dispatchesParams(params))
      case 'session/request-view':
        return this.requestView(requestViewParams(params))
      case 'shutdown':
        return this.shutdown()
      default:
        throw new Error(`unknown APUS Reflex Harness SDK runtime method: ${method}`)
    }
  }

  private monitorStatus(params: Record<string, unknown> | undefined): SessionMonitorStatusResult {
    if (!this.initialized) throw new Error('SDK server is not initialized')
    const sessionId = params?.sessionId
    const runId = params?.runId
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new TypeError('monitor status requires sessionId')
    if (typeof runId !== 'string' || !runId.trim()) throw new TypeError('monitor status requires runId')
    this.assertOwnedRoot(sessionId)
    const monitor = this.ctx.get('sessionNativeMonitor') as SdkNativeMonitorStatus | undefined
    if (monitor?.statusForSession === undefined) throw new Error('SDK native monitoring status is not mounted')
    const state = monitor.statusForSession(sessionId, runId)
    if (state === undefined) throw new Error('monitor run does not belong to this Session or is not open')
    return { ...state, sessionId, runId }
  }

  private async getOrCreateSession(params: SessionOpenParams): Promise<SessionRecord> {
    if (this.shuttingDown) throw new Error('SDK server is shutting down')
    const { sessionId, cwd, agentPreset } = params
    if (agentPreset !== undefined && (typeof agentPreset !== 'string' || agentPreset.trim() === '')) {
      throw new TypeError('session agentPreset must be a nonempty string')
    }
    if (cwd !== undefined && (typeof cwd !== 'string' || !isAbsolute(cwd))) {
      throw new TypeError('session cwd must be an absolute path')
    }
    const { execEndpoint } = params
    if (execEndpoint !== undefined) {
      if (typeof execEndpoint !== 'string' || execEndpoint.trim() === '') {
        throw new TypeError('session execEndpoint must be a nonempty string')
      }
      const parsed = (() => {
        try {
          return new URL(execEndpoint)
        } catch {
          throw new TypeError('session execEndpoint must be an absolute http(s) URL')
        }
      })()
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new TypeError('session execEndpoint must be an absolute http(s) URL')
      }
      if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
        throw new TypeError('session execEndpoint must not carry credentials, a query or a fragment')
      }
    }
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) return this.assertSessionOptions(existing, params)
    const pending = this.sessionCreations.get(sessionId)
    if (pending !== undefined) return this.assertSessionOptions(await pending, params)
    const creation = this.openSession(sessionId, cwd ?? this.cwd, agentPreset, params.historyMessages ?? [])
    this.sessionCreations.set(sessionId, creation)
    void creation.then(
      () => { this.sessionCreations.delete(sessionId) },
      () => { this.sessionCreations.delete(sessionId) },
    )
    return creation
  }

  /**
   * Open one Session by identity: resume the persisted log when it exists on disk, otherwise create it.
   * The in-memory registry above only covers Sessions this process already opened, so a restarted
   * process would otherwise call `create` against a log that is already there and fail.
   * @param sessionId - requested Session identity.
   * @param cwd - directory the Session must own.
   * @param agentPreset - preset to compose the Agent with, when the request names one.
   * @returns the live handle for this identity.
   */
  private openSession(
    sessionId: string, cwd: string, agentPreset: string | undefined,
    history: readonly SessionHistoryMessage[],
  ): Promise<SessionRecord> {
    // Without a query service there is no persisted log to inspect, and creation stays synchronous
    // so concurrent callers coalesce on the same `sessionCreations` entry before any await.
    if (this.ctx.get('sessionQuery') === undefined) {
      if (this.snapshotPrompts.has(sessionId)) return this.resumeSession(sessionId, cwd, agentPreset)
      return this.createSession(sessionId, cwd, agentPreset, history)
    }
    return this.reopenOrCreate(sessionId, cwd, agentPreset, history)
  }

  private async reopenOrCreate(
    sessionId: string, cwd: string, agentPreset: string | undefined,
    history: readonly SessionHistoryMessage[],
  ): Promise<SessionRecord> {
    const persisted = await this.persistedSession(sessionId)
    if (persisted !== undefined && history.length > 0) {
      throw new Error(`session "${sessionId}" already has history; history import is creation-only`)
    }
    if (persisted === undefined && this.snapshotPrompts.has(sessionId)) throw new Error('History snapshot fork disappeared before prompt')
    if (persisted === undefined) return this.createSession(sessionId, cwd, agentPreset, history)
    const checkMonitoredReplay = (events: readonly SessionEvent[]) => {
      const intent = events.findLast(event => event.type === 'debug/history-replay-intent')
      if (intent?.data.monitorRunId !== undefined) {
        throw new Error('monitored Debug replay cannot resume with Debug replay disabled')
      }
      return false
    }
    return this.resumeSession(sessionId, persisted.cwd ?? cwd, agentPreset,
      this.options.debugHistoryReplay === true ? undefined : checkMonitoredReplay)
  }

  /**
   * Read a Session's persisted header without opening it.
   * @param sessionId - Session identity to look for.
   * @returns the observed header when a log exists, otherwise undefined.
   */
  private async persistedSession(sessionId: string): Promise<{ cwd?: string } | undefined> {
    const query = this.ctx.get('sessionQuery')
    if (query === undefined) return undefined
    using observation = await query.observeSession(brandString<SessionId>(sessionId), { projectionMode: 'none' }).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return undefined
      throw error
    })
    return observation?.header
  }

  /**
   * Resume a Session whose log already exists, composing the preset the same way creation does.
   * @param sessionId - persisted Session identity.
   * @param cwd - directory the Session owns.
   * @param agentPreset - preset to compose, when the request names one.
   * @returns the resumed handle.
   */
  private async resumeSession(
    sessionId: string, cwd: string, agentPreset: string | undefined,
    ownsOpenTurn?: (events: readonly SessionEvent[]) => boolean,
    prepare?: AgentSetup,
    snapshotId?: string,
  ): Promise<SessionRecord> {
    let setup: AgentSetup | undefined
    if (agentPreset !== undefined) {
      const presets = this.ctx.get('agentPresets')
      if (presets === undefined) throw new Error('session agentPreset requires an Agent preset registry')
      setup = async (agentCtx: Context) => { await presets.mount(agentCtx, agentPreset) }
    }
    if (prepare !== undefined) {
      const presetSetup = setup
      setup = async (agentCtx, agent) => {
        await presetSetup?.(agentCtx, agent)
        return prepare(agentCtx, agent)
      }
    }
    const expected = snapshotId ?? this.snapshotPrompts.get(sessionId)
    if (expected) {
      const check = ownsOpenTurn
      const prepareAgent = setup
      let parent: { source: SessionId; prefix: string; length: number } | undefined
      ownsOpenTurn = (events) => {
        const cut = inheritedSnapshot(events)
        if (!cut || cut.data.receipt.snapshotId !== expected) throw new Error('History fork changed before resume')
        parent = { source: SessionId(cut.data.receipt.sessionId),
          prefix: historyDigest(events.slice(0, cut.seq)), length: Number(cut.seq) + 1 }
        return check?.(events) ?? false
      }
      setup = async (agentCtx, agent) => {
        const memory = this.ctx.get('continuumMemory') as HistoryContinuumMemory | undefined
        if (!parent || !memory?.mountHistorySnapshot || agent.session.inheritedEventCount !== parent.length) {
          throw new Error('History fork cannot resolve its inherited boundary')
        }
        await this.assertReadableSession(parent.source)
        await memory.mountHistorySnapshot(agent, parent.source, parent.prefix, expected)
        this.mountedForks.add(agent.session)
        return prepareAgent?.(agentCtx, agent)
      }
    }
    const handle = await this.ctx.agents.resume({
      resumeSessionId: brandString<SessionId>(sessionId),
      ...ownsOpenTurn === undefined ? {} : { ownsOpenTurn },
      ...setup === undefined ? {} : { setup },
      agentOptions: {
        provider: this.provider,
        model: this.model,
        ...this.reasoningEffort === undefined ? {} : { reasoningEffort: this.reasoningEffort },
        ...this.maxTokens === undefined ? {} : { maxTokens: this.maxTokens },
      },
    })
    if (this.options.approvalPolicy !== undefined) {
      handle.agent.session.append('approval/policy', { policy: this.options.approvalPolicy })
    }
    const rec: SessionRecord = { handle, cwd, agentPreset }
    this.sessions.set(sessionId, rec)
    return rec
  }

  private assertSessionOptions(record: SessionRecord, params: SessionOpenParams): SessionRecord {
    if (params.historyMessages !== undefined && params.historyMessages.length > 0) {
      throw new Error(`session "${params.sessionId}" already exists; history import is creation-only`)
    }
    if (params.cwd !== undefined && params.cwd !== record.cwd) {
      throw new Error(`session "${params.sessionId}" already uses cwd "${record.cwd}"`)
    }
    if (params.agentPreset !== undefined && params.agentPreset !== record.agentPreset) {
      throw new Error(`session "${params.sessionId}" already uses preset "${record.agentPreset ?? ''}"`)
    }
    return record
  }

  private async createSession(
    sessionId: string, cwd: string, agentPreset: string | undefined,
    history: readonly SessionHistoryMessage[] = [],
  ): Promise<SessionRecord> {
    let setup: AgentSetup | undefined
    if (agentPreset !== undefined) {
      const presets = this.ctx.get('agentPresets')
      if (presets === undefined) throw new Error('session agentPreset requires an Agent preset registry')
      setup = async (agentCtx: Context) => { await presets.mount(agentCtx, agentPreset) }
    }
    const memory = this.ctx.get('continuumMemory') as HistoryContinuumMemory | undefined
    const started = history.length > 0 && process.env.DSH_HISTORY_DIAGNOSTICS === '1'
      ? performance.now() : undefined
    let seedEvents = 0
    let publishedEvents = 0
    const sample = started === undefined ? undefined : (phase: string): void => {
      const { heapUsed, heapTotal, external, rss } = process.memoryUsage()
      process.stderr.write(`DSH_HISTORY_DIAG_NODE ${JSON.stringify({
        phase, elapsedMs: Math.round(performance.now() - started), historyMessages: history.length,
        seedEvents, publishedEvents, heapUsed, heapTotal, external, rss,
      })}\n`)
    }
    sample?.('seed_start')
    const seed = history.length === 0 ? undefined : buildHistorySeed(history)
    seedEvents = seed?.length ?? 0
    sample?.('seed_end')
    const handle = await this.ctx.agents.create({
      sessionId: brandString<SessionId>(sessionId),
      meta: { cwd, ...agentPreset === undefined ? {} : { agentPreset } },
      ...seed === undefined ? {} : { seed },
      ...setup === undefined ? {} : { setup },
      agentOptions: {
        provider: this.provider,
        model: this.model,
        ...this.reasoningEffort === undefined ? {} : { reasoningEffort: this.reasoningEffort },
        ...this.maxTokens === undefined ? {} : { maxTokens: this.maxTokens },
      },
    })
    if (this.options.approvalPolicy !== undefined) {
      handle.agent.session.append('approval/policy', { policy: this.options.approvalPolicy })
    }
    sample?.('agent_create_end')
    try {
      // Constructor seeds do not emit session/event. Republish their durable
      // facts for the observation stream before replay creates any memory facts;
      // direct transport notification deliberately does not run live listeners.
      for (const event of seed ?? []) {
        this.transport.notify('session.event', {
          sessionId: String(handle.agent.session.id), event, sourcePhase: 'history_replay',
        })
        if (sample !== undefined && ++publishedEvents % 2048 === 0) sample('publish_progress')
      }
      sample?.('publish_end')
      if (history.length > 0 && memory) {
        sample?.('admission_start')
        await memory.admitReplayedHistory(handle.agent)
        sample?.('admission_end')
      }
    } catch (error) {
      sample?.('replay_failed')
      await handle.dispose()
      throw error
    }
    const rec: SessionRecord = { handle, cwd, agentPreset }
    this.sessions.set(sessionId, rec)
    return rec
  }

  private hasAdapterFor(provider: string): boolean {
    return this.ctx.get('llm')?.listProviders().some(entry => entry.id === provider) ?? false
  }
}

/** Index only the final durable readback; a repair may have replaced earlier write outcomes. */
function replayEvidence(events: readonly SessionEvent[], replayId: string) {
  let lastSource: SessionEvent<'turn/end'> | undefined
  let flushed: SessionEvent<'session/flushed'> | undefined
  let lastIndex: SessionEvent | undefined
  let progress: SessionEvent<'debug/history-replay-progress'> | undefined
  let replayedTurns = 0
  const users: number[] = []
  const outputs: number[] = []
  const queued = new Set<string>()
  const applied = new Set<string>()
  const records = new Set<string>()
  const results = new Map<string, SessionEvent<'continuum/memory-write-result'>['data']>()
  const candidates = new Map<string, SessionEvent<'continuum/memory-write-candidates'>['data']>()
  for (const event of events) {
    switch (event.type) {
      case 'turn/start': replayedTurns++; break
      case 'turn/end': lastSource = event; break
      case 'session/flushed': flushed = event; break
      case 'debug/history-replay-progress':
        if (event.data.replayId === replayId) progress = event
        break
      case 'user/message':
        if (event.data.source.kind === 'user') users.push(Number(event.seq))
        break
      case 'assistant/message':
      case 'tool/result': outputs.push(Number(event.seq)); break
      case 'continuum/memory-index-queued':
        queued.add(String(event.data.recordId))
        lastIndex = event
        break
      case 'continuum/memory-index-rebuilt':
        for (const record of event.data.appliedRecords ?? []) applied.add(String(record.recordId))
        lastIndex = event
        break
      case 'continuum/memory-index': lastIndex = event; break
      case 'continuum/memory-record':
        if (event.data.operation === 'create') records.add(String(event.data.record.id))
        break
      case 'continuum/memory-write-result': results.set(replayWriteKey(event.data), event.data); break
      case 'continuum/memory-write-candidates': candidates.set(replayWriteKey(event.data), event.data); break
      default: break // Unrelated session events carry no replay evidence.
    }
  }
  return { lastSource, flushed, lastIndex, progress, replayedTurns, users, outputs, queued, applied, records,
    latestResults: [...results.values()], candidateWrites: [...candidates.values()] }
}

/** Keep the newest attempt per source without erasing prior failures from the log. */
function replayWriteKey(write: {
  readonly origin: string
  readonly writeId: string
  readonly triggerRef?: { readonly sessionId: SessionId; readonly eventSeq: SessionSeq }
}): string {
  const ref = write.triggerRef
  return ref === undefined ? JSON.stringify([write.writeId]) : JSON.stringify([write.origin, ref.sessionId, ref.eventSeq])
}

/** Rejection reasons of settled results, in order; fulfilled entries contribute nothing. */
function rejectedReasons(results: PromiseSettledResult<unknown>[]): unknown[] {
  return results
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map(result => result.reason as unknown)
}

/**
 * Classify a request-view failure for the wire. Known refusals keep their
 * machine code; an uninterpretable prefix becomes an explicit unsupported
 * projection rather than a generic error. The transport forwards `data`.
 * @param error - the failure raised while rebuilding a request view.
 * @returns the typed refusal payload carried in the JSON-RPC error data.
 */
function refusalOf(error: unknown): SdkRequestViewRefusal {
  if (error instanceof RequestViewError) {
    return { code: error.code, message: error.message }
  }
  if (error instanceof RequestViewUnsupportedError) {
    return { code: 'UNSUPPORTED_PROJECTION', message: error.message }
  }
  throw error
}
