/** Experimental generic Jev capability with a built-in APUS System One provider. */
import { bindSplitGroups, dispatchEvidence } from './dispatch-evidence.ts'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { Context, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { parseReflexConnectionInput, testReflexConnection } from './settings.ts'
import type { ReflexCapabilityId, ReflexCapabilityState, ReflexConnectionInput, ReflexConnectionResult, ReflexStatus } from './types.ts'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { jevTiming, JevProviderError, SystemOneProvider, nativeBatchBody, resolveJevApiKey, normalizeJevEndpoint } from './client.ts'
import { createPooledFetch } from './pool.ts'
import { JevProtocolError, MAX_JEV_QUESTIONS, validateJevRequest } from './protocol.ts'
import type { JevFailure, JevOutcome, JevProvider, JevProviderInfo, JevRequest, JevResponse, JevSpec } from './types.ts'
import type { JevChoiceBatchRequest, JevChoiceBatchResponse } from './types.ts'
import type { JevNoulBatchRequest, JevNoulBatchResponse, JevPositionRequest, JevPositionResponse } from './types.ts'

export { bindJevDispatch } from './dispatch-evidence.ts'
export type * from './types.ts'
export { JevProtocolError, MAX_JEV_CHOICES, MAX_JEV_QUESTIONS, parseJevResponse, validateJevRequest } from './protocol.ts'
export { JevProviderError, SystemOneProvider } from './client.ts'
export type { JevFetch, SystemOneProviderOptions } from './client.ts'

/** A selected Jev provider is missing its deployment configuration or registration. */
export class JevConfigurationError extends Error {
  override name = 'JevConfigurationError'
}

/** Reflex is turned off in settings; callers that treat a missing provider as fatal can keep their native path instead. */
export class JevDisabledError extends JevConfigurationError {
  override name = 'JevDisabledError'
}

export const name = 'apus-dsh-jev-plugin'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Provider-neutral typed Jev decision service. */
    jev: Jev
  }
  interface Events {
    /**
     * The Reflex settings switch changed; `loader/volatile-update` reaches only the Jev entry, so dependents listen here.
     * @param enabled - Whether Reflex decisions now run.
     * @mode emit
     */
    'jev/enabled'(enabled: boolean): void
  }
}

/** Plugin configuration for the built-in System One provider. */
export interface Config {
  /**
   * Whether Reflex decisions run. When false, resolving or sending a decision throws {@link JevDisabledError}, a
   * {@link JevConfigurationError} like an unconfigured provider's, and nothing reaches the gateway, so each caller keeps
   * its native path; provider metadata stays listed. Changes apply to the next decision. @default true
   */
  readonly enabled: Volatile<boolean>
  /** System One gateway URL; empty with model leaves the provider unconfigured. Credentials use apiKeyEnv. */
  readonly endpoint: Volatile<string>
  /**
   * Wire protocol. `openjev`/`typesafe` speak the System One API;
   * `chat-completions` drives any OpenAI-compatible endpoint by reading each
   * candidate's yes/no verdict probability.
   * @default 'openjev'
   */
  readonly protocol: Volatile<'openjev' | 'typesafe' | 'chat-completions'>
  /** Model identifier used when a decision request omits its model; empty with endpoint permits first-run settings. */
  readonly model: Volatile<string>
  /** Decision effort used when a request omits it. @default 'low' */
  readonly effort: Volatile<'low' | 'high'>
  /** Maximum duration in milliseconds for the gateway HTTP request. @default 30000 */
  readonly timeoutMs: Volatile<number>
  /** Credential reference for bearer authentication; omission permits an unauthenticated gateway. */
  readonly apiKeyEnv: Volatile<string | undefined>
  /**
   * Registry identity of the built-in provider; selected when a request omits providerId and `defaultProviderId` is
   * unset. @default 'system-one'
   */
  readonly providerId?: string
  /**
   * Provider selected when a request omits providerId. Another plugin may register it; changing it switches the next
   * decision without renaming or reloading the built-in provider. Omission selects `providerId`.
   */
  readonly defaultProviderId?: Volatile<string | undefined>
  /**
   * Idle time in milliseconds a direct connection to the gateway stays open for reuse. Omission keeps
   * the process-wide transport. A request routed through a configured HTTP proxy always uses that proxy's transport.
   */
  readonly keepAliveMs?: number
  /** Negotiate HTTP/2 on the dedicated direct connection; requires `keepAliveMs`. @default false */
  readonly http2?: boolean
  /** Consecutive requests without a response after which the dedicated pool reopens; requires `keepAliveMs`. Omission never reopens it. */
  readonly resetAfterFailures?: number
  /**
   * Most questions one gateway request carries. A decision with more questions is sent as consecutive groups of this
   * size in parallel requests with the same state, and their answers are merged into one response; gateway time grows
   * with the question count, so parallel groups answer sooner. Omission sends every decision as one request.
   */
  readonly questionsPerRequest?: number
  /** Limit simultaneous provider decisions across groups and callers of this instance. Omission keeps direct dispatch. */
  readonly maxConcurrentRequests?: number
  /** Active requests per session. Omit to retain the shared FIFO for unscoped callers. */
  readonly maxConcurrentPerSession?: number
  /** Per-request reservation for the text-only D3 renderer, including its fixed per-question framing. */
  readonly maxInputTokens?: number
  /** Combined D3 text reservations for all active requests; requires maxInputTokens. */
  readonly maxBatchTokens?: number
  /** Maximum UTF-8 bytes per serialized built-in HTTP request. Protected default: 32 KiB. */
  readonly maxRequestBytes?: number
  /** Total input bytes reserved by active requests on this service. Protected default: 64 KiB. */
  readonly maxInFlightBytes?: number
  /** Maximum waiting groups per instance. Defaults to 16 per active permit; the byte limit applies independently. */
  readonly maxQueuedRequests?: number
  /** Total input reservations of waiting groups, separate from active requests. */
  readonly maxQueuedBytes?: number
  /** Maximum consecutive online grants before an eligible background group takes a turn. */
  readonly maxOnlineBurst?: number
  /** Stop built-in calls after a gateway failure until plugin reload. Defaults to four permits when enabled. */
  readonly stopOnProviderFailure?: boolean
  /** Stop the built-in gateway after a dispatched timeout or invalid reply, not a caller withdrawal. */
  readonly stopOnUncertainDispatch?: boolean
  /** Use the three-field native request and reserve shared state once per question. */
  readonly strictStructuredDecision?: boolean
  /**
   * Chat-template switches for the chat-completions dialect, sent verbatim as `chat_template_kwargs`. A reasoning
   * model that thinks before answering spends its budget before reaching the verdict; a deployment whose model can be
   * told to answer directly disables that here. Omission sends no switches.
   */
  readonly chatTemplateKwargs?: Volatile<Readonly<Record<string, string | number | boolean>> | undefined>
}

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_CONCURRENT_REQUESTS = 48
const DEFAULT_PROVIDER_ID = 'system-one'

/** Validate complete provider settings while allowing an empty first-run configuration. */
function providerIdentity(config: Config): { endpoint: string; model: string } | undefined {
  const endpoint = config.endpoint.get().trim()
  const model = config.model.get().trim()
  if (!endpoint && !model) return undefined
  if (!endpoint || !model) throw new Error('Jev requires both an endpoint and a model')
  return { endpoint: normalizeJevEndpoint(endpoint), model }
}

/** Cordis service that resolves one pinned Jev provider per request. */
export default class Jev extends TypertRemoteService {
  static Config = z.object({
    enabled: z.boolean().default(true).volatile(),
    endpoint: z.string().default('').volatile(),
    protocol: z.union([z.const('openjev'), z.const('typesafe'), z.const('chat-completions')]).default('openjev').volatile(),
    model: z.string().max(256).default('').volatile(),
    effort: z.union([z.const('low'), z.const('high')]).default('low').volatile(),
    timeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_TIMEOUT_MS).volatile(),
    apiKeyEnv: z.string().role('credential-ref').volatile(),
    providerId: z.string().default(DEFAULT_PROVIDER_ID),
    defaultProviderId: z.string().volatile(),
    keepAliveMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS),
    http2: z.boolean().default(false),
    resetAfterFailures: z.number().step(1).min(1),
    questionsPerRequest: z.number().step(1).min(1).max(MAX_JEV_QUESTIONS),
    maxConcurrentRequests: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
    maxConcurrentPerSession: z.number().step(1).min(1).max(8),
    maxInputTokens: z.number().step(1).min(1).max(131_072),
    maxBatchTokens: z.number().step(1).min(1).max(131_072),
    maxRequestBytes: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
    maxInFlightBytes: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
    maxOnlineBurst: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(4),
    maxQueuedRequests: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
    maxQueuedBytes: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
    stopOnProviderFailure: z.boolean().default(false),
    stopOnUncertainDispatch: z.boolean().default(false),
    strictStructuredDecision: z.boolean().default(false),
    chatTemplateKwargs: z.dict(z.union([z.string(), z.number(), z.boolean()])).volatile(),
  })

  private readonly providers = new Map<string, JevProvider>()
  private readonly builtinProviderId: string
  private readonly defaultProviderId: () => string
  private readonly defaultEffort: () => 'low' | 'high'
  private readonly configuredProvider: () => SystemOneProvider | undefined
  private readonly capabilityReaders = new Map<ReflexCapabilityId, () => ReflexCapabilityState>()
  private readonly questionsPerRequest: number | undefined
  private readonly maxConcurrentRequests: number | undefined
  private readonly stopOnProviderFailure: boolean
  private readonly stopOnUncertainDispatch: boolean
  private readonly strictStructuredDecision: boolean
  private gatewayStopped = false
  private readonly maxRequestBytes: number | undefined
  private readonly maxInFlightBytes: number | undefined
  private activeBytes = 0
  private readonly maxQueuedRequests: number
  private readonly maxQueuedBytes: number
  private queuedBytes = 0
  private onlineBurst = 0
  private readonly maxOnlineBurst: number
  private readonly perSession: number | undefined
  private readonly maxInputTokens: number | undefined
  private readonly maxBatchTokens: number | undefined
  private activeTokens = 0
  private queued = 0
  private readonly activeBySession = new Map<object, number>()
  private readonly waiting = new Map<object, Map<() => void, { bytes: number; tokens: number; background: boolean }>>()
  private readonly lifetime = new AbortController()
  private activeRequests = 0
  private readonly transport = { inFlight: 0 }
  private readonly enabled: () => boolean

  constructor(ctx: Context, config: Config) {
    super(ctx, 'jev', { namespace: 'reflex' })
    const providerId = config.providerId ?? DEFAULT_PROVIDER_ID
    this.builtinProviderId = providerId
    this.defaultProviderId = () => config.defaultProviderId?.get() ?? providerId
    this.defaultEffort = () => config.effort.get()
    this.questionsPerRequest = config.questionsPerRequest
    this.stopOnUncertainDispatch = config.stopOnUncertainDispatch === true
    this.stopOnProviderFailure = this.stopOnUncertainDispatch || config.stopOnProviderFailure === true
    this.strictStructuredDecision = config.strictStructuredDecision === true
    const bounded = this.strictStructuredDecision || this.stopOnProviderFailure
      || config.maxInFlightBytes !== undefined || config.maxRequestBytes !== undefined
      || config.maxQueuedBytes !== undefined || config.maxQueuedRequests !== undefined
    this.maxConcurrentRequests = config.maxConcurrentRequests ?? (bounded ? 4 : DEFAULT_MAX_CONCURRENT_REQUESTS)
    this.maxInFlightBytes = config.maxInFlightBytes ?? (bounded ? 65_536 : undefined)
    this.maxRequestBytes = config.maxRequestBytes ?? (bounded ? Math.min(32_768, this.maxInFlightBytes ?? 32_768) : undefined)
    if (this.maxInFlightBytes !== undefined && this.maxRequestBytes !== undefined && this.maxRequestBytes > this.maxInFlightBytes) {
      throw new JevConfigurationError('maxRequestBytes cannot exceed maxInFlightBytes')
    }
    this.maxQueuedRequests = config.maxQueuedRequests ?? (this.maxConcurrentRequests ?? Infinity) * MAX_JEV_QUESTIONS
    this.maxQueuedBytes = config.maxQueuedBytes ?? Math.min(Number.MAX_SAFE_INTEGER, (this.maxInFlightBytes ?? 65_536) * MAX_JEV_QUESTIONS)
    this.maxOnlineBurst = config.maxOnlineBurst ?? 4
    this.perSession = config.maxConcurrentPerSession
    this.maxInputTokens = config.maxInputTokens
    this.maxBatchTokens = config.maxBatchTokens
    if (this.perSession !== undefined && this.maxConcurrentRequests === undefined) {
      throw new JevConfigurationError('Per-session limits require a bounded request pool')
    }
    if (this.maxInputTokens !== undefined || this.maxBatchTokens !== undefined) {
      if (!this.strictStructuredDecision || this.maxInputTokens === undefined || this.maxBatchTokens === undefined
        || this.maxInputTokens > this.maxBatchTokens || (this.maxConcurrentRequests ?? Infinity) > 8) {
        throw new JevConfigurationError('D3 requires strict rendering, up to 8 requests and ordered input and batch budgets')
      }
    }
    if (this.maxConcurrentRequests !== undefined) ctx.effect(() => () => { this.lifetime.abort() })
    this.enabled = () => config.enabled.get()
    let announced = this.enabled()
    ctx.on('loader/volatile-update', () => {
      if (this.enabled() === announced) return
      announced = this.enabled()
      ctx.emit('jev/enabled', announced)
    })
    if (config.http2 === true && config.keepAliveMs === undefined) throw new Error('jev http2 requires keepAliveMs')
    if (config.resetAfterFailures !== undefined && config.keepAliveMs === undefined) throw new Error('jev resetAfterFailures requires keepAliveMs')
    const fetcher = config.keepAliveMs === undefined ? undefined
      : createPooledFetch(ctx, config.keepAliveMs, config.http2 ?? false, config.resetAfterFailures)
    this.configuredProvider = () => {
      const identity = providerIdentity(config)
      if (identity === undefined) return undefined
      const apiKeyEnv = config.apiKeyEnv.get()
      const chatTemplateKwargs = config.chatTemplateKwargs?.get()
      return new SystemOneProvider({
        id: providerId,
        ...fetcher === undefined ? {} : { fetcher },
        ...identity, protocol: config.protocol.get(), strictStructuredDecision: this.strictStructuredDecision,
        effort: config.effort.get(), timeoutMs: config.timeoutMs.get(),
        ...chatTemplateKwargs === undefined ? {} : { chatTemplateKwargs },
        ...apiKeyEnv === undefined ? {} : { apiKeyEnv, resolveApiKey: () => resolveJevApiKey(ctx, apiKeyEnv) },
      })
    }
    // Validate the initial deployment before making the service available.
    this.configuredProvider()
    ctx.on('internal/config', function (this: import('@deepseek-ai/cordis').Fiber, _input, next) {
      const resolved: unknown = next()
      if (this !== ctx.fiber) return resolved
      const candidate = Jev.Config(resolved as Parameters<typeof Jev.Config>[0])
      providerIdentity(candidate)
      return resolved
    }, { prepend: true }) // Validate after the loader evaluates inherited !!js expressions.
  }

  /**
   * Read the settings switch; `jev/enabled` announces each change.
   * @returns Whether Reflex decisions run, so callers can hide Reflex-only features while it is off.
   */
  isEnabled(): boolean {
    return this.enabled()
  }

  /**
   * Report synchronously and without side effects whether a decision would reach a provider that can answer now, so
   * optional consumers can skip a decision instead of recording a failure.
   * @param providerId - Requested provider; omission selects the current default provider.
   * @returns false when Reflex is off or the resolved provider's `ready()` returns false; true otherwise, including a
   *   provider without `ready()` and an unconfigured or unregistered one, whose failure `decide()` still reports.
   */
  isReady(providerId?: string): boolean {
    const id = providerId ?? this.defaultProviderId()
    return this.isEnabled() && !(this.gatewayStopped && id === this.builtinProviderId) && this.lookup(id)?.ready?.() !== false
  }

  /** Register the runtime owner of one capability's observed status.
   * @param id - Product capability identity.
   * @param read - Runtime status projection; connection probes never update it.
   * @returns Disposer removing this reader.
   */
  registerCapability(id: ReflexCapabilityId, read: () => ReflexCapabilityState): () => void {
    if (this.capabilityReaders.has(id)) throw new Error(`Reflex capability ${id} is already registered`)
    this.capabilityReaders.set(id, read)
    return () => { if (this.capabilityReaders.get(id) === read) this.capabilityReaders.delete(id) }
  }

  /** Read provider identity and independently observed capability states without credentials.
   * @returns Current provider and capability status.
   */
  @Remote
  readStatus(): ReflexStatus {
    const ids: ReflexCapabilityId[] = ['entryRouting', 'codexSupervision', 'contextMemory', 'skillSelection']
    return {
      provider: this.configuredProvider()?.info ?? null,
      capabilities: ids.map(id => ({ id, ...(this.capabilityReaders.get(id)?.() ?? { implemented: false, enabled: false }) })),
    }
  }

  /** Test a candidate without persisting configuration or modifying capability status.
   * @param input - Candidate endpoint/model and optional transient key; never returned or stored.
   * @param signal - Caller lifetime.
   * @returns Sanitized connectivity and real-decision results.
   */
  @Remote
  async testConnection(input: ReflexConnectionInput, signal: AbortSignal): Promise<ReflexConnectionResult> {
    const candidate = parseReflexConnectionInput(input)
    return testReflexConnection(candidate, () => resolveJevApiKey(this.ctx, candidate.apiKeyEnv), signal)
  }

  /**
   * Register a provider and return the disposer owned by the caller.
   * @param provider - Provider whose identity is unique in the registry.
   * @returns A disposer that removes only this registration.
   */
  register(provider: JevProvider): () => void {
    if (provider.info.id === this.builtinProviderId || this.providers.has(provider.info.id)) throw new Error(`jev provider "${provider.info.id}" is already registered`)
    this.providers.set(provider.info.id, provider)
    return () => {
      if (this.providers.get(provider.info.id) === provider) this.providers.delete(provider.info.id)
    }
  }

  /**
   * List provider metadata without exposing credentials or request data.
   * @returns Detached registered provider metadata.
   */
  listProviders(): readonly JevProviderInfo[] {
    const configured = this.configuredProvider()
    return [...configured ? [configured] : [], ...this.providers.values()].map(provider => ({ ...provider.info }))
  }

  /**
   * Read the metadata of the provider a request would use, without performing I/O.
   * @param providerId - Requested provider; omission selects the current default provider.
   * @returns Detached metadata, or undefined when Reflex is off or the provider is unconfigured or not registered.
   */
  providerInfo(providerId?: string): JevProviderInfo | undefined {
    const provider = this.enabled() ? this.lookup(providerId ?? this.defaultProviderId()) : undefined
    return provider === undefined ? undefined : { ...provider.info }
  }

  private lookup(id: string): JevProvider | undefined {
    return id === this.builtinProviderId ? this.configuredProvider() : this.providers.get(id)
  }

  private provider(id: string): JevProvider {
    if (!this.enabled()) throw new JevDisabledError('Reflex is turned off in settings')
    const provider = this.lookup(id)
    if (provider === undefined) {
      if (id === this.builtinProviderId) throw new JevConfigurationError('Jev is not configured; set an endpoint and model in Reflex settings')
      throw new JevConfigurationError(`jev provider "${id}" is not registered`)
    }
    return provider
  }

  /**
   * Resolve a request to a provider and effective model without performing I/O.
   * @param request - Host request and optional provider selection.
   * @returns Validated request with provider and model pinned.
   * @throws When the selected provider is unconfigured or not registered.
   */
  resolve(request: JevRequest): JevSpec {
    const normalized = validateJevRequest(request)
    const providerId = normalized.providerId ?? this.defaultProviderId()
    const provider = this.provider(providerId)
    return { ...normalized, providerId, model: normalized.model ?? provider.info.model,
      ...normalized.effort === undefined && providerId === this.builtinProviderId ? { effort: this.defaultEffort() } : {},
    }
  }

  /**
   * Open or keep alive a provider's transport; failures are reported, never thrown.
   * @param providerId - Provider to warm; the default provider when omitted.
   * @param signal - Caller cancellation.
   * @returns Whether the provider answered; false when Reflex is off, the provider has no transport to warm, or the request failed.
   */
  async warm(providerId?: string, signal?: AbortSignal): Promise<boolean> {
    if (!this.enabled()) return false
    const provider = this.lookup(providerId ?? this.defaultProviderId())
    if (provider?.warm === undefined) return false
    try {
      if (this.maxConcurrentRequests !== undefined && provider.info.id === this.builtinProviderId) {
        const warm = provider.warm.bind(provider)
        await this.dispatchProvider(provider, 0, warm, signal)
      } else await provider.warm(signal)
      return true
    } catch (error) {
      if (signal?.aborted) throw error
      return false
    }
  }

  /** The default built-in OpenJev provider can submit a single, unsplit binary batch. */
  get nativeNoulBatch(): boolean {
    const provider = this.enabled() ? this.lookup(this.defaultProviderId()) : undefined
    return provider instanceof SystemOneProvider && provider.info.id === this.builtinProviderId && provider.nativeNoulBatch
  }

  /** True when ordinary and native binary requests both omit the effort setting. */
  get nativeNoulParity(): boolean { return this.strictStructuredDecision && this.nativeNoulBatch }

  /** Whether native tagging can use the provider's session queues instead of the legacy process queue. */
  get sessionScheduling(): boolean { return this.perSession !== undefined }

  /** Check an entire candidate batch before recording or sending it. No I/O or reservation occurs.
   * @param request - Proposed binary questions and state.
   * @returns Whether the complete request fits even when the queue is otherwise empty.
   */
  fitsNoulBatch(request: JevNoulBatchRequest): boolean {
    return this.fitsNativeBatch(request)
  }

  private fitsNativeBatch(request: JevNoulBatchRequest | JevChoiceBatchRequest): boolean {
    try {
      this.nativeCost(request)
      return true
    } catch (error) {
      if (error instanceof JevProviderError) return false
      throw error
    }
  }

  /** Check native choice inputs against the same limits used for dispatch.
   * @param request - Candidate native choice request.
   * @returns False when the intact batch would exceed a limit. No I/O occurs.
   */
  fitsChoiceBatch(request: JevChoiceBatchRequest): boolean {
    return this.fitsNativeBatch(request)
  }

  private nativeCost(request: JevNoulBatchRequest | JevChoiceBatchRequest) {
    const bytes = Buffer.byteLength(nativeBatchBody(request))
    const reserved = this.reserveInput(bytes, request)
    const count = Object.keys(request.questions).length
    if (this.maxBatchTokens !== undefined && count > 64) {
      throw new JevProviderError({ code: 'rate-limited', message: 'D3 permits at most 64 questions per request' })
    }
    this.checkCost(reserved, count)
    return { reserved, count }
  }

  /**
   * Reserve one shared permit for a native binary batch, independently of ordinary question splitting.
   * @param request - One complete set of binary decisions.
   * @param signal - Caller cancellation, including queue time.
   * @param session - Local queue owner, never serialized. Omission preserves ordinary scheduling.
   * @param background - True for replay and indexing, false for online queries.
   * @param current - Final permission and source check after queueing.
   * @returns Validated class probabilities. No fallback is attempted if the provider changes or fails.
   */
  async scoreNoulBatch(
    request: JevNoulBatchRequest, signal?: AbortSignal, session?: object, current?: () => boolean, background: boolean = false,
  ): Promise<JevNoulBatchResponse> {
    return this.dispatchNative(request,
      (provider, input, stop) => provider.scoreNoulBatch(input, stop), signal, session, current, background)
  }

  /**
   * Score all options under one permit and one HTTP request, including when questionsPerRequest is smaller.
   * @param request - Native choices, one question per message.
   * @param signal - Caller cancellation including queue time.
   * @param session - Local session for fair scheduling; never serialized.
   * @param background - True for replay and indexing, false for online queries.
   * @param current - Source and permission check at dispatch.
   * @returns Complete per-question distributions with one usage record.
   */
  async scoreChoiceBatch(
    request: JevChoiceBatchRequest, signal?: AbortSignal, session?: object, current?: () => boolean, background: boolean = false,
  ): Promise<JevChoiceBatchResponse> {
    return this.dispatchNative(request,
      (provider, input, stop) => provider.scoreChoiceBatch(input, stop), signal, session, current, background)
  }

  private async dispatchNative<T extends JevNoulBatchRequest | JevChoiceBatchRequest, R>(
    request: T, send: (provider: SystemOneProvider, input: T, stop?: AbortSignal) => Promise<R>,
    signal?: AbortSignal, session?: object, current?: () => boolean, background = false,
  ): Promise<R> {
    signal?.throwIfAborted()
    const provider = this.provider(this.defaultProviderId())
    if (!(provider instanceof SystemOneProvider) || provider.info.id !== this.builtinProviderId || !provider.nativeNoulBatch) {
      throw new JevConfigurationError('Native binary batches require the built-in OpenJev provider')
    }
    const pinned = structuredClone(request)
    const { reserved, count } = this.nativeCost(pinned)
    return this.dispatchProvider(provider, reserved, (stop) => {
      if (current?.() === false) throw new JevConfigurationError('The source changed before dispatch')
      const selected = this.providerInfo()
      if (!this.nativeNoulBatch || selected?.id !== provider.info.id || selected.endpoint !== provider.info.endpoint
        || selected.model !== provider.info.model) throw new JevConfigurationError('The native batch provider changed while queued')
      return send(provider, pinned, stop)
    }, signal, undefined, session, count, background)
  }

  /**
   * Score a single prefilled sequence on the built-in chat provider without splitting or retrying it.
   * @param request - One instruction and an ordered sequence of scoring markers.
   * @param signal - Caller cancellation, including queue time.
   * @returns Raw token log probabilities. Unsupported providers and incomplete responses reject the request.
   */
  async scorePositions(request: JevPositionRequest, signal?: AbortSignal): Promise<JevPositionResponse> {
    signal?.throwIfAborted()
    const provider = this.provider(this.defaultProviderId())
    if (!(provider instanceof SystemOneProvider) || provider.info.id !== this.builtinProviderId) {
      throw new JevConfigurationError('Selective scoring requires the built-in chat provider')
    }
    const pinned = { ...request }
    const bytes = this.maxConcurrentRequests === undefined ? 0 : provider.inputBytes(pinned)
    return this.dispatchProvider(provider, bytes, stop => provider.scorePositions(pinned, stop), signal)
  }

  private reserveInput(bytes: number, input: JevRequest): number {
    if (!this.strictStructuredDecision || !bytes) return bytes
    const extra = Math.max(0, Object.keys(input.questions).length - 1) * Buffer.byteLength(JSON.stringify(input.state))
    if (this.maxRequestBytes !== undefined && bytes > this.maxRequestBytes) {
      throw new JevProviderError({ code: 'rate-limited', message: 'Serialized request exceeds the configured input bytes' })
    }
    return extra + bytes
  }

  private dispatchGroup(
    provider: JevProvider, spec: JevSpec, signal?: AbortSignal, siblings?: AbortController, session?: object, background = false,
  ): Promise<JevResponse> {
    const bytes = this.maxConcurrentRequests === undefined ? 0
      : provider instanceof SystemOneProvider ? provider.inputBytes(spec) : Buffer.byteLength(JSON.stringify(spec))
    const reserved = this.reserveInput(bytes, spec)
    return this.dispatchProvider(provider, reserved, (stop) => {
      const selected = this.lookup(spec.providerId)
      if (provider.info.id === this.builtinProviderId
        ? selected?.info.endpoint !== provider.info.endpoint || selected.info.model !== provider.info.model
        : selected !== provider) throw new JevConfigurationError('The decision provider changed while queued')
      return provider.decide(spec, stop)
    }, signal, siblings, session, Object.keys(spec.questions).length, background)
  }

  // Bytes bound the text contribution for byte-level BPE. Reserve extra room for each D3 prompt and its options.
  private checkCost(bytes: number, count: number): number {
    const limit = this.strictStructuredDecision ? this.maxInFlightBytes : this.maxRequestBytes
    if (limit !== undefined && bytes > limit) {
      throw new JevProviderError({ code: 'rate-limited', message: `Jev input is ${bytes} bytes; the request limit is ${limit}` })
    }
    const tokens = this.maxInputTokens === undefined ? 0 : bytes + count * 256
    if (tokens > (this.maxInputTokens ?? Infinity)) {
      throw new JevProviderError({ code: 'rate-limited', message: 'Jev input exceeds the per-request token reservation' })
    }
    return tokens
  }

  // Close the gate before the shared permit passes to another group, including a different kind of request.
  private dispatchProvider<T>(
    provider: JevProvider, bytes: number, execute: (stop?: AbortSignal) => Promise<T>, signal?: AbortSignal, siblings?: AbortController,
    session?: object, count = 0, background = false,
  ): Promise<T> {
    const tokens = this.checkCost(bytes, count)
    const lane = this.perSession === undefined ? this.waiting : session ?? this.waiting
    if (!this.stopOnProviderFailure || provider.info.id !== this.builtinProviderId) {
      return this.dispatch(lane, bytes, tokens, count, background, execute, signal, siblings)
    }
    const check = () => {
      if (this.gatewayStopped) throw new JevProviderError({
        code: 'rate-limited', message: 'Jev requests stopped after a gateway failure. Check the service before reloading the plugin.',
      })
    }
    check()
    return this.dispatch(lane, bytes, tokens, count, background, async (stop) => {
      check()
      try {
        return await execute(stop)
      } catch (error) {
        // Only an already dispatched request can trip the strict timeout policy.
        const withdrawn = stop?.aborted && error === stop.reason
        const providerTimeout = error instanceof JevProviderError && error.failure.code === 'timeout'
        const timedOut = stop?.reason instanceof Error && stop.reason.name === 'ContinuumJevTimeoutError'
        if (this.stopOnUncertainDispatch && (timedOut || (!withdrawn && (providerTimeout || error instanceof JevProtocolError)))) {
          this.gatewayStopped = true
        } else if (!withdrawn && !providerTimeout && !(error instanceof JevConfigurationError)
          && !(error instanceof JevProtocolError)) this.gatewayStopped = true
        throw error
      }
    }, signal, siblings)
  }

  // Rotate sessions after each grant. Each priority keeps FIFO order within a session.
  private grantWaiting(): void {
    while (this.activeRequests < (this.maxConcurrentRequests ?? Infinity) && this.waiting.size) {
      let granted = false
      const replayFirst = this.onlineBurst >= this.maxOnlineBurst
      for (const background of [replayFirst, !replayFirst]) {
        if (granted) break
        for (const [lane, queue] of this.waiting) {
          const active = this.activeBySession.get(lane) ?? 0
          if (lane !== this.waiting && active >= (this.perSession ?? Infinity)) continue
          let first: [() => void, { bytes: number; tokens: number; background: boolean }] | undefined
          for (const entry of queue) {
            if (entry[1].background === background) { first = entry; break }
          }
          if (!first) continue
          const [resume, { bytes, tokens }] = first
          // Do not let later small requests perpetually consume the space needed by the oldest eligible lane.
          if (bytes > (this.maxInFlightBytes ?? Infinity) - this.activeBytes
            || tokens > (this.maxBatchTokens ?? Infinity) - this.activeTokens) return
          this.waiting.delete(lane)
          queue.delete(resume)
          if (queue.size) this.waiting.set(lane, queue)
          this.queued--
          this.queuedBytes -= bytes
          this.onlineBurst = background ? 0 : Math.min(this.maxOnlineBurst, this.onlineBurst + 1)
          this.activeRequests++
          this.activeBytes += bytes
          this.activeTokens += tokens
          this.activeBySession.set(lane, active + 1)
          resume()
          granted = true
          break
        }
      }
      if (!granted) break
    }
  }

  /** Queue whole groups before the provider starts its timer. Caller cancellation also covers the queue. */
  private async dispatch<T>(
    lane: object, bytes: number, tokens: number, questions: number, background: boolean,
    execute: (stop?: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    siblings?: AbortController,
  ): Promise<T> {
    const limit = this.maxConcurrentRequests
    const timing = process.env.DSH_HISTORY_DIAGNOSTICS === '1' ? {
      transport: this.transport, pending: 0, atSend: 0,
      httpRequests: 0, httpResponses: 0, headersMs: 0, bodies: 0, inputTokens: 0, outputTokens: 0, encodedSequences: 0,
    } : undefined
    if (!timing) return limit === undefined ? execute(signal) : this.withPermit(lane, bytes, tokens, background, execute, signal, siblings)
    const report = dispatchEvidence(signal)
    const stats: NonNullable<ReturnType<typeof jevTiming.getStore>> = timing
    if (report) stats.httpAttemptIds = []
    const start = performance.now()
    let admitted: number | undefined
    let outcome = 'failed'
    const traced = (stop?: AbortSignal) => {
      admitted = performance.now()
      return jevTiming.run(timing, execute, stop)
    }
    try {
      const result = await (limit === undefined ? traced(signal)
        : this.withPermit(lane, bytes, tokens, background, traced, signal, siblings))
      outcome = 'ok'
      return result
    } finally {
      const end = performance.now()
      const complete = stats.httpRequests > 0 && stats.httpRequests === stats.bodies
      // Failed or locally cancelled requests may never yield a response body.
      this.transport.inFlight -= stats.pending
      stats.pending = 0
      const input = { background, bytes, tokens, questions }
      const output = {
        outcome: signal?.aborted || this.lifetime.signal.aborted ? 'cancelled' : outcome,
        waitMs: (admitted ?? end) - start, runMs: admitted === undefined ? 0 : end - admitted,
        prepareMs: admitted !== undefined && stats.firstSend !== undefined ? stats.firstSend - admitted : null,
        httpRequests: stats.httpRequests, httpResponses: stats.httpResponses, headersMs: stats.headersMs,
        responseMs: complete && stats.lastBody !== undefined && stats.firstSend !== undefined ? stats.lastBody - stats.firstSend : null,
        settleMs: complete && stats.lastBody !== undefined ? end - stats.lastBody : null,
        inputTokens: complete ? stats.inputTokens : null, outputTokens: complete ? stats.outputTokens : null,
        encodedSequences: complete ? stats.encodedSequences : null,
      }
      report?.(input, output, stats.httpAttemptIds ?? [])
      process.stderr.write(`DSH_HISTORY_DIAG_JEV ${JSON.stringify({
        httpInFlight: this.transport.inFlight, httpInFlightAtSend: stats.atSend,
        ...input, ...output,
        queued: this.queued, queuedBytes: this.queuedBytes, activeRequests: this.activeRequests, activeBytes: this.activeBytes,
      })}\n`)
    }
  }

  private async withPermit<T>(
    lane: object, bytes: number, tokens: number, background: boolean, execute: (stop?: AbortSignal) => Promise<T>,
    signal?: AbortSignal, siblings?: AbortController,
  ): Promise<T> {
    const stop = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    stop.throwIfAborted()
    if (this.queued >= this.maxQueuedRequests || bytes > this.maxQueuedBytes - this.queuedBytes) {
      throw new JevProviderError({ code: 'rate-limited', message: 'Jev request queue is full' })
    }
    await new Promise<void>((resolve, reject) => {
      const queue = this.waiting.get(lane) ?? new Map<() => void, { bytes: number; tokens: number; background: boolean }>()
      const resume = () => {
        stop.removeEventListener('abort', cancel)
        resolve()
      }
      const cancel = () => {
        queue.delete(resume)
        this.queued--
        this.queuedBytes -= bytes
        if (!queue.size) this.waiting.delete(lane)
        reject(stop.reason instanceof Error ? stop.reason : new Error('Jev request aborted', { cause: stop.reason }))
        this.grantWaiting()
      }
      queue.set(resume, { bytes, tokens, background })
      this.waiting.set(lane, queue)
      this.queued++
      this.queuedBytes += bytes
      stop.addEventListener('abort', cancel, { once: true })
      this.grantWaiting()
    })
    try {
      stop.throwIfAborted()
      if (!this.isEnabled()) throw new JevDisabledError('Reflex is turned off in settings')
      return await execute(stop)
    } catch (error) {
      siblings?.abort(error)
      throw error
    } finally {
      this.activeRequests--
      this.activeBytes -= bytes
      this.activeTokens -= tokens
      const active = this.activeBySession.get(lane) ?? 0
      if (active > 1) this.activeBySession.set(lane, active - 1)
      else this.activeBySession.delete(lane)
      this.grantWaiting()
    }
  }

  /**
   * Send one resolved decision, split into parallel requests of at most `questionsPerRequest` questions when configured.
   * The first failing group cancels the others and its error is the decision's error.
   * @param provider - Provider pinned by the spec.
   * @param spec - Resolved decision.
   * @param signal - Caller cancellation.
   * @param background - Keep every split group in the original scheduling class.
   * @returns One response holding every question's answer, with usage counters summed across groups.
   */
  private async send(
    provider: JevProvider, spec: JevSpec, signal: AbortSignal | undefined, session?: object, background = false,
  ): Promise<JevResponse> {
    const keys = Object.keys(spec.questions)
    const size = this.questionsPerRequest
    if (size === undefined || keys.length <= size) return this.dispatchGroup(provider, spec, signal, undefined, session, background)
    const groups = Array.from({ length: Math.ceil(keys.length / size) }, (_, index) => keys.slice(index * size, (index + 1) * size))
    const sibling = new AbortController()
    const groupSignal = signal === undefined ? sibling.signal : AbortSignal.any([signal, sibling.signal])
    bindSplitGroups(signal, groupSignal)
    const responses = await Promise.all(groups.map(async (group) => {
      try {
        const questions = Object.fromEntries(Object.entries(spec.questions).filter(([key]) => group.includes(key)))
        return await this.dispatchGroup(provider, { ...spec, questions }, groupSignal, sibling, session, background)
      } catch (error) {
        sibling.abort(error)
        throw error
      }
    }))
    const usage: Record<string, number> = {}
    for (const response of responses) {
      for (const [name, value] of Object.entries(response.usage ?? {})) usage[name] = (usage[name] ?? 0) + value
    }
    const [first] = responses
    const answers = Object.fromEntries(responses.flatMap(response => Object.entries(response.answers)))
    /* v8 ignore next -- a split decision has at least two groups, so `first` always exists; the fallback only satisfies the index type. */
    const model = first?.model ?? spec.model
    return { model, answers, ...Object.keys(usage).length === 0 ? {} : { usage } }
  }

  /**
   * Execute a typed decision, returning unknown when the provider is unavailable or invalid.
   * @param request - Host state and typed questions.
   * @param signal - Cancellation propagated to the caller.
   * @param session - Local queue owner; not sent to the provider.
   * @param background - Indexing must yield to interactive queries under the shared burst limit.
   * @returns Validated result or a safe failure description.
   * @throws When the selected provider is unconfigured or not registered, or the caller cancels.
   */
  async decide(request: JevRequest, signal?: AbortSignal, session?: object, background: boolean = false): Promise<JevOutcome> {
    signal?.throwIfAborted()
    const spec = this.resolve(request)
    const provider = this.provider(spec.providerId)
    try {
      const response = await this.send(provider, spec, signal, session, background)
      return { kind: 'ok', spec, response }
    } catch (error) {
      if (signal?.aborted) throw error
      const failure: JevFailure = error instanceof JevProviderError
        ? error.failure
        : { code: 'transport', message: 'jev provider request failed' }
      return { kind: 'unknown', spec, failure }
    }
  }
}
