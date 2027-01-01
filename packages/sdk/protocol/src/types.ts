/**
 * Named wire types for the APUS Reflex Harness SDK runtime protocol: the four
 * request/result pairs and the four server-to-client notification payloads
 * exchanged over the newline-delimited JSON-RPC stdio transport. The server
 * plugin (`@deepseek-ai/dsh-sdk-jsonrpc-server`) and SDK clients share these shapes;
 * `serverInfo.name` stays the wire-stable `deepseek-harness-sdk-runtime`.
 *
 * @module @deepseek-ai/dsh-sdk-protocol/types
 */

import type { ContentBlock, FileBlock, ImageBlock, ReasoningEffortId, RequestMessage, TextBlock, ToolHistory, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { EpochHeader, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SubagentStopReason } from '@deepseek-ai/dsh-subagent'

/**
 * Wire-stable capability token a runtime advertises when it can answer the
 * read-only request-view methods. Both SDK clients and the runtime compare this
 * exact value, so an older runtime that omits it is refused instead of being
 * asked for a view it cannot produce.
 */
export const SDK_REQUEST_VIEW_CAPABILITY = 'request-view/dispatch-v1' as const

/** Wire-stable capability token for releasing a durable, idle SDK session. */
export const SDK_SESSION_RELEASE_CAPABILITY = 'session-release/v1' as const
/**
 * The debug replay compacts replayed history between historical turns when
 * native pressure policy requires it, and withholds the current prompt when it
 * cannot. Clients that replay long native history must see this capability;
 * its absence means a replay writes sources but never enforces pressure.
 */
export const SDK_NATIVE_REPLAY_PRESSURE_CAPABILITY = 'native-replay-pressure-v1' as const

/** The runtime owns durable AutoEval delivery for its native runs; Python must not report them too. */
export const SDK_SESSION_MONITOR_CAPABILITY = 'session-monitor-v1' as const

/** Parameters for the process-wide SDK handshake. */
export interface InitializeParams {
  /** Working directory recorded on every SDK-created session's header. */
  cwd: string
  /** Provider route every SDK-created agent runs on. */
  provider: string
  /** Model name every SDK-created agent runs on (the server may mount a fallback adapter; see `HarnessSdkJsonRpcServer.initialize`). */
  model: string
  /** Optional adapter-owned reasoning effort for the selected provider/model route. */
  reasoningEffort?: ReasoningEffortId
  /** Optional positive output-token cap inherited by SDK-created agents and their in-process descendants. */
  maxTokens?: number
}

/** Versioned configuration read from the services mounted at SDK initialization. */
export interface RuntimeConfigurationFacts {
  /** Report format version. */
  readonly version: 1
  /** Effective state and resolved settings from the memory plugin, when reported. */
  readonly memory?: {
    readonly enabled: boolean
    readonly mode: 'off' | 'shadow' | 'active'
    readonly admission: 'explicit' | 'user-message' | 'compaction'
    readonly executionAdmission: 'off' | 'verified'
    readonly historyRetainTokens: number | null
  }
  /** Selection settings from the Jev plugin and the live provider switch, when reported. */
  readonly jev?: {
    readonly enabled: boolean
    readonly mode: 'off' | 'shadow' | 'active'
    readonly selection: 'rank' | 'threshold'
    readonly minRelevance: number
  }
}

/** Startup evidence and resolved settings for a deployed SDK runtime. */
export interface DeploymentFacts {
  /** Report format version. */
  readonly version: 1
  /** Deployment instance identifier supplied by the host or generated for its process. */
  readonly instanceId: string
  /** Source commit recorded by the builder, or `unverified`. */
  readonly sourceCommit: string
  /** Worktree state recorded at build time, independent of file verification. */
  readonly worktreeState: 'clean' | 'dirty' | 'unknown'
  /** SHA-256 matched against delivered files at startup, or `unverified`. */
  readonly artifactDigest: string
  /** Active memory admission determines the configured history path. */
  readonly historyMode: 'native' | 'continuum-active'
  /** Settings reported by the feature plugins at initialization. */
  readonly runtimeConfiguration?: RuntimeConfigurationFacts
  /** Accepted SDK route and cap; a model dispatch may resolve a different route. */
  readonly initializedRoute: {
    readonly provider: string
    readonly model: string
    readonly outputBudget?: number
  }
}

/** Wire-stable server identity returned by initialization. */
export interface InitializeResult {
  /** Wire-stable server identity (`deepseek-harness-sdk-runtime`) and version. */
  serverInfo: { name: string; version: string }
  /**
   * Capability tokens this runtime serves. Present only when the runtime offers
   * optional read-only surfaces; an older runtime omits it, so clients must
   * treat absence as unsupported. See {@link SDK_REQUEST_VIEW_CAPABILITY}.
   */
  capabilities?: string[]
  /**
   * Optional features this composed runtime actually mounted, read from the
   * mounted services at handshake time. Absent on older runtimes, where a
   * caller must treat the feature state as unknown rather than enabled.
   */
  runtimeFeatures?: {
    /** Continuum memory is enabled and in `active` mode. */
    readonly memory: boolean
    /** A Reflex decision provider is enabled for relevance and admission. */
    readonly decisions: boolean
  }
  /** Resolved settings reported by mounted feature plugins. */
  runtimeConfiguration?: RuntimeConfigurationFacts
  /** Startup evidence, omitted by runtimes that do not expose it. */
  deploymentFacts?: DeploymentFacts
}

/** One recorded model dispatch of a session, as listed without reading its request. */
export interface SdkDispatchRecord {
  /** Seq of the `llm/dispatch` session event. */
  dispatchSeq: number
  /** Last committed session event seq the request was derived from. */
  prefixEnd: number
  /** Turn the dispatch belonged to. */
  turn: number
  /** Step the dispatch belonged to. */
  step: number
  /** Seq of the assistant settlement that closed the dispatch, when recorded. */
  settlementSeq?: number
}

/** Parameters for `session/dispatches`: list one session's recorded dispatches. */
export interface SessionDispatchesParams {
  /** Session whose dispatches to list. */
  sessionId: string
}

/** Result of `session/dispatches`. */
export interface SessionDispatchesResult {
  /** The queried session. */
  sessionId: string
  /** Recorded dispatches in commit order. */
  dispatches: SdkDispatchRecord[]
}

/** Request the known monitoring state of one registered Session run. */
export interface SessionMonitorStatusParams {
  readonly sessionId: string
  readonly runId: string
}

/** Delivery state read without registering or executing a run. */
export interface SessionMonitorStatusResult extends SessionMonitorStatusParams {
  readonly phase: 'queued' | 'delivering' | 'accepted' | 'stored' | 'closed' | 'degraded' | 'failed'
  readonly acceptedThrough: number
  readonly pending: number
  readonly queuedBytes?: number
  /** Latest unconfirmed batch in this process. No server body, request text or credentials. */
  readonly deliveryFailure?: {
    readonly kind: 'http' | 'timeout' | 'transport' | 'receipt'
    readonly httpStatus?: number
    readonly batchItems: number
    readonly batchBytes: number
    readonly attempts: number
  }
  readonly storedThrough?: number
  readonly traceId?: string
}

/** Parameters for `session/request-view`: rebuild one dispatch's model input. */
export interface SessionRequestViewParams {
  /** Session that dispatched the request. */
  sessionId: string
  /** Seq of the `llm/dispatch` record to rebuild. */
  dispatchSeq: number
}

/**
 * One dispatch's reconstructed model input, rebuilt through the native Session
 * primitives from its exact committed prefix. This is the loop-level request,
 * not the provider's mapped wire body.
 */
export interface SdkRequestView {
  /** Session that dispatched the request. */
  sessionId: string
  /** Seq of the `llm/dispatch` record this view rebuilt. */
  dispatchSeq: number
  /** Last committed session event seq the request was derived from. */
  prefixEnd: number
  /** Turn the dispatch belonged to. */
  turn: number
  /** Step the dispatch belonged to. */
  step: number
  /** Request header in force at dispatch: call config, adapter defaults, and tools. */
  header: EpochHeader
  /** Derived message history at dispatch. */
  messages: RequestMessage[]
  /** Assembled tool schemas at dispatch; absent for a tool-less request. */
  tools?: ToolSchema[]
  /** Session-folded tool history at dispatch. */
  toolHistory: ToolHistory
  /** Seq of the assistant settlement that closed the dispatch, when recorded. */
  settlementSeq?: number
  /** Event types of the message projections the rebuild supplied. */
  projectionTypes: string[]
}

/** Result of `session/request-view`. */
export type SessionRequestViewResult = SdkRequestView

/** A typed refusal the runtime returns for an unsupported request view. */
export interface SdkRequestViewRefusal {
  /** Stable machine classification: unknown session, unknown dispatch, missing prefix, or unsupported projection. */
  code: 'SESSION_NOT_FOUND' | 'DISPATCH_NOT_FOUND' | 'PREFIX_UNAVAILABLE' | 'UNSUPPORTED_PROJECTION'
  /** Human-readable reason, including the unavailable projection type when known. */
  message: string
}

/** Existing durable text, image, or verbatim-file content accepted by controlled history replay. */
export type SessionHistoryContentBlock = TextBlock | ImageBlock | FileBlock

/** One standard role/content message used to seed a session before its current query. */
export interface SessionHistoryMessage {
  /** Historical speaker role; current query is carried separately by contentBlocks. */
  role: 'user' | 'assistant'
  /** Complete historical text, or ordered text and durable attachment references, preserved verbatim. */
  content: string | SessionHistoryContentBlock[]
}

/** Source-session time shared by every sent message in a bounded history range. */
export interface SessionHistoryStatementTime {
  /** Normalized local date or minute; absent when the source cannot be interpreted. */
  value?: string
  /** Original source text, preserved even when no normalized value is available. */
  raw: string
  precision: 'minute' | 'day' | 'unknown'
  /** The timestamp describes the source session, not each message's exact send time. */
  granularity: 'session'
  /** No timezone was supplied; consumers must not interpret the local value as UTC. */
  zone: 'unspecified'
}

/** Mapping from a contiguous sent-message range back to its source session. */
export interface SessionHistoryTimelineSegment {
  start: number
  end: number
  sourceSessionIndex: number
  rawMessageCount: number
  omittedMessageIndices: number[]
  statementTime: SessionHistoryStatementTime | null
}

/** Optional source-time metadata bound to an otherwise unchanged history message list. */
export interface SessionHistoryTimeline {
  version: 1
  basis: 'session'
  source: string
  messageCount: number
  historySha256: string
  segments: SessionHistoryTimelineSegment[]
  /** SHA-256 of canonical JSON for this object without the sha256 member. */
  sha256: string
}

/** Verified pre-prompt replay prefix whose settled memory evidence may be rebound. */
export interface DebugHistorySettledReuse {
  /** Independent source Session that completed the original replay. */
  readonly sourceSessionId: string
  /** Original replay identity; never reused as the target replay identity. */
  readonly sourceReplayId: string
  /** Successful source receipt's sequence for a persistence-backed reference. */
  readonly sourceThroughSeq?: number
  /** Contiguous native events from the original intent through its successful receipt, when supplied explicitly. */
  readonly sourceEvents?: readonly SessionEvent[]
}

/** Parameters for an explicitly enabled debug history replay or its idempotent continuation. */
export interface DebugHistoryReplayParams {
  /** Seal an isolated source or mount its read-only base with settledReuse. Requires history-snapshot-v1. */
  readonly historySnapshot?: true
  /** Optional verified old replay prefix; target sources and memory identities remain independent. */
  readonly settledReuse?: DebugHistorySettledReuse
  /** Per-replay cap shared by user and assistant memory judgements. Requires replay-concurrency-v1. */
  historyReplayConcurrency?: number
  /** Opt into a native monitor run that also owns the separate current question. */
  monitorContext?: SessionMonitorContext
  /** Idempotency identity persisted with this replay and its receipt. */
  replayId: string
  /** Independent Session that receives the recorded history. */
  sessionId: string
  /** Ordered user/assistant source text; no model or tool call is replayed. */
  historyMessages: SessionHistoryMessage[]
  /** Optional source-session ranges; message role, content and order remain authoritative. */
  historyTimeline?: SessionHistoryTimeline
  /** Session working directory, fixed when the Session is created. */
  cwd?: string
  /** Declared Agent composition to bind before publishing the Session. */
  agentPreset?: string
}

/** Attachment references checked before a replay starts writing sources. */
export interface DebugReplayAttachmentCounts {
  readonly total: number
  readonly missing: number
  readonly unverified: number
}

/** Observed outcome of one debug history replay. */
export interface DebugHistoryReplayResult {
  /** Verified immutable base shared by a source and its explicitly requested forks. */
  readonly snapshotId?: string
  /** Sequence of the read-back successful receipt, never the later query or session tail. */
  readonly receiptSeq?: number
  replayId: string
  sessionId: string
  /** Number of historical source messages accepted into the native Session. */
  replayedMessages: number
  /** Number of closed historical turns reconstructed from those messages. */
  replayedTurns: number
  /** Candidate destinations observed in this replay's native memory-write results. */
  admittedRecords: number
  deduplicatedRecords: number
  rejectedCandidates: number
  failedCandidates: number
  /** Distinct historical source events without user-message or execution examination evidence. */
  uncoveredSources: number
  /** Whether the native source events have a durable flush receipt. */
  sourcePersistence: 'durable' | 'unverified'
  /** Whether replay-produced lexical index updates are durable, pending, or not applicable. */
  indexPersistence: 'durable' | 'pending' | 'unverified' | 'not-applicable'
  /** Native-only or active Continuum admission applied to this replay. */
  historyMode: 'native' | 'continuum-active'
  /** Verified source references; absent from older receipts. */
  attachments?: DebugReplayAttachmentCounts
  /** True only when the receipt permits the separate current query to proceed. */
  canPrompt: boolean
}

/**
 * Parse and validate a replay receipt at a wire or durable-storage boundary.
 * @param value - Untrusted decoded receipt value to validate.
 * @param expected - Replay and Session identity the receipt must belong to.
 * @returns The validated replay receipt with replayId and sessionId taken from `expected`.
 */
export function parseDebugHistoryReplayResult(
  value: unknown,
  expected: { readonly replayId: string; readonly sessionId: string },
): DebugHistoryReplayResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('debug history replay receipt must be an object')
  }
  const record = value as Record<string, unknown>
  const canPrompt = record.canPrompt
  const sourcePersistence = record.sourcePersistence
  const indexPersistence = record.indexPersistence
  const historyMode = record.historyMode
  const malformed = (): TypeError => new TypeError('debug history replay receipt is malformed or belongs to another replay')
  const readCount = (key: string, entry = record): number => {
    const count = entry[key]
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw malformed()
    return count
  }
  if (record.replayId !== expected.replayId || record.sessionId !== expected.sessionId
    || typeof canPrompt !== 'boolean'
    || (sourcePersistence !== 'durable' && sourcePersistence !== 'unverified')
    || (indexPersistence !== 'durable' && indexPersistence !== 'pending'
      && indexPersistence !== 'unverified' && indexPersistence !== 'not-applicable')
    || (historyMode !== 'native' && historyMode !== 'continuum-active')) throw malformed()
  const snapshotId = record.snapshotId
  if ('snapshotId' in record && (typeof snapshotId !== 'string' || !/^[a-f0-9]{64}$/u.test(snapshotId)
    || !canPrompt || historyMode !== 'continuum-active' || indexPersistence !== 'durable' || sourcePersistence !== 'durable'
    || record.failedCandidates !== 0 || record.uncoveredSources !== 0)) throw malformed()
  let attachments: DebugReplayAttachmentCounts | undefined
  if ('attachments' in record) {
    const section = record.attachments
    if (section === null || typeof section !== 'object' || Array.isArray(section)) throw malformed()
    const counts = section as Record<string, unknown>
    const total = readCount('total', counts)
    const missing = readCount('missing', counts)
    const unverified = readCount('unverified', counts)
    if (missing > total || unverified > total - missing || (canPrompt && (missing > 0 || unverified > 0))) throw malformed()
    attachments = { total, missing, unverified }
  }
  return {
    replayId: expected.replayId,
    sessionId: expected.sessionId,
    ...(typeof snapshotId === 'string' ? { snapshotId } : {}),
    ...('receiptSeq' in record ? { receiptSeq: readCount('receiptSeq') } : {}),
    replayedMessages: readCount('replayedMessages'),
    replayedTurns: readCount('replayedTurns'),
    admittedRecords: readCount('admittedRecords'),
    deduplicatedRecords: readCount('deduplicatedRecords'),
    rejectedCandidates: readCount('rejectedCandidates'),
    failedCandidates: readCount('failedCandidates'),
    uncoveredSources: readCount('uncoveredSources'),
    sourcePersistence,
    indexPersistence,
    historyMode,
    ...(attachments === undefined ? {} : { attachments }),
    canPrompt,
  }
}

/** Explicit monitoring identity for a current SDK prompt. */
export interface SessionMonitorContext {
  readonly version: 1
  readonly runId: string
  readonly rootSessionId: string
  readonly triggerKind: 'manual' | 'sdk' | 'schedule' | 'condition' | 'evaluation' | 'debug-replay'
  readonly traceUserId: string
  readonly requestId?: string
  readonly traceUserIdSource?: 'explicit' | 'account-hour' | 'hour-only'
  readonly benchmark?: string
  readonly datasetVersion?: string
  readonly datasetSha256?: string
  readonly runUser?: string
  readonly harness?: string
  readonly evaluationId?: string
  readonly caseId?: string
}

/** One user turn on one SDK session. */
export interface SessionPromptParams {
  /** Require an existing verified fork of this exact base; never open an empty session. */
  historySnapshotId?: string
  /** Explicit opt-in; absence leaves existing monitoring ownership unchanged. */
  monitorContext?: SessionMonitorContext
  /** The SDK-side session id; an unknown id lazily creates the agent+session pair. */
  sessionId: string
  /** The prompt content blocks, sent verbatim as the user message. */
  contentBlocks: SdkPromptContentBlock[]
  /** Session working directory; fixed on creation and independent of the runtime cwd. */
  cwd?: string
  /** Declared Agent composition to bind before publishing the session; fixed on creation. */
  agentPreset?: string
  /**
   * Task service that serves this session's file and command requests.
   *
   * A benchmark harness runs one agent process for several benchmarks, so the
   * service owning a task container belongs to the run rather than to the
   * process. The server records the declaration in the session log before the
   * prompt is delivered; a later prompt for the same session replaces it.
   */
  execEndpoint?: string
}

/** Inline raster input admitted into the runtime's durable attachment store. */
export interface SdkEncodedImageBlock {
  type: 'image'
  /** Canonical base64-encoded raster bytes. */
  data: string
  /** Declared raster MIME type, verified during admission. */
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
}

/** SDK prompt input: ordinary durable blocks plus inline images awaiting admission. */
export type SdkPromptContentBlock = ContentBlock | SdkEncodedImageBlock

/** Enqueue receipt for one prompt; it does not confirm a storage flush. */
export interface SessionPromptResult {
  /** Identity of the queued user message. */
  messageId: string
}

/** Confirmation that a session's live Agent and Session were released after durable readback. */
export interface SessionReleaseParams {
  /** Session whose live resources should be released. */
  sessionId: string
  /** Cancel and dispose active work instead of requiring an idle, durable session. */
  force?: boolean
}

/** Result of an idempotent session release. */
export interface SessionReleaseResult {
  /** The requested session. */
  sessionId: string
  /** True when no live Agent or Session remains in this runtime. */
  released: true
}

/** One cancellation target. */
export interface SessionCancelParams {
  /** Session whose active work must stop; a session that has not started is refused for later prompts. */
  sessionId: string
}

/** Confirmation that the runtime holds no active work for the session. */
export interface SessionCancelResult {
  /** The session that reached quiescence. */
  sessionId: string
  /** Always `true`; a failure is reported as a JSON-RPC error instead. */
  cancelled: true
}

/** Deployment-mapped SDK outcome: `ok` for an accepted result, `error` otherwise. */
export type SdkRunStatus = 'ok' | 'error'

/** `session.event` payload: one session-log event, streamed as it is recorded. */
export interface SessionEventNotification {
  /** Session the event belongs to (every session in the runtime, not only SDK-created ones). */
  sessionId: string
  /** The full session-log event envelope. */
  event: SessionEvent
  /**
   * Transport-only source phase. `history_replay` republishes a constructor seed
   * for observation without running the Session's live admission listeners again.
   */
  sourcePhase?: 'history_replay'
}

/**
 * Outcome of the runtime's evidence barrier for one `idle` transition.
 * `settled`: dispatch settlement records, queued memory admissions, and the
 * Session log flush all completed before the notification. `failed`: one of
 * them rejected or the barrier timed out, so the transition reports only that
 * the loop stopped. The dispatch and memory facts may then be incomplete.
 */
export type SdkSessionSettlement = 'settled' | 'failed'

/** Whole-agent lifecycle state for one session. */
export interface SessionStatusNotification {
  /** Session whose live agent changed status. */
  sessionId: string
  /** The whole-agent state after the transition. */
  status: 'idle' | 'running'
  /**
   * Outcome of the evidence barrier this runtime applied to an `idle`
   * transition. `settled` means the dispatch settlement records, the queued
   * memory admissions and the Session log flush all completed before this
   * notification was sent; `failed` means one of them rejected or the barrier
   * timed out, so `idle` describes the stopped loop only. Absent when the
   * runtime applies no barrier (the composition has no fact source still
   * draining), and never present on `running`.
   */
  settlement?: SdkSessionSettlement
}

/** `subagent.started` payload: an in-runtime child session was created. */
export interface SubagentStartedNotification {
  /** The delegating session. */
  parentSessionId: string
  /** The new child session. */
  childSessionId: string
}

/** `subagent.finished` payload: an in-process subagent run ended (remote runs are not reported). */
export interface SubagentFinishedNotification {
  /** Subagent provider name that ran the child. */
  provider: string
  /** The child agent's id (equals {@link childSessionId} for local runs). */
  agentId: string
  /** The delegating session. */
  parentSessionId: string
  /** The child session. */
  childSessionId: string
  /** Deployment-mapped run outcome. */
  status: SdkRunStatus
  /** The provider-reported stop reason. */
  stopReason: SubagentStopReason
  /** The child's selected assistant output; absent when the child produced none. */
  lastAssistantMessage?: ContentBlock[]
}

/** Server-to-client notifications by JSON-RPC method name. */
export interface HarnessSdkNotificationMap {
  'session.event': SessionEventNotification
  'session.status': SessionStatusNotification
  'subagent.started': SubagentStartedNotification
  'subagent.finished': SubagentFinishedNotification
}

/** Client-to-server request methods with their param and result shapes. */
export interface HarnessSdkRequestMap {
  'initialize': { params: InitializeParams; result: InitializeResult }
  'session/prompt': { params: SessionPromptParams; result: SessionPromptResult }
  /** Replay recorded history only in an explicitly enabled debug runtime. */
  'debug/session/replay-history': { params: DebugHistoryReplayParams; result: DebugHistoryReplayResult }
  'session/cancel': { params: SessionCancelParams; result: SessionCancelResult }
  /** Release a quiescent session after its complete event log is durable. */
  'session/release': { params: SessionReleaseParams; result: SessionReleaseResult }
  /** List one session's recorded model dispatches. */
  'session/monitor-status': { params: SessionMonitorStatusParams; result: SessionMonitorStatusResult }
  'session/dispatches': { params: SessionDispatchesParams; result: SessionDispatchesResult }
  /** Rebuild one recorded dispatch's model input from its exact log prefix. */
  'session/request-view': { params: SessionRequestViewParams; result: SessionRequestViewResult }
  'shutdown': { params: undefined; result: Record<string, never> }
}
