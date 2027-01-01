/** Opt-in Loader entry for native AutoEval monitoring. */
import type { Context } from '@deepseek-ai/cordis'
import { isAbsolute } from 'node:path'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import z from '@deepseek-ai/schemastery'
import { AutoEvalHttpSink, MonitorBatchEncoder } from './http.ts'
import AutoEvalMonitorBackend from './index.ts'

/** Name used in Loader diagnostics. */
export const name = 'session-telemetry-autoeval'
/** Native capture requires a live Session store with persistence. */
export const inject = ['sessions', 'sessionPersistence']

/** Explicit endpoint approval, private queue directory and limits. */
export interface Config {
  readonly endpoint: string
  readonly approvedEndpoints: string[]
  readonly outboxRoot: string
  readonly pendingHandoffs: number
  readonly excludedBenchmarks?: string[]
  /** Opt-in maximum UTF-8 bytes of one exact summary request snapshot. */
  readonly summaryRequestBytes?: number
  /** Maximum UTF-8 bytes for explicitly enabled, reviewed business evidence per run. Omit to disable. */
  readonly observationEvidenceBytes?: number
  /** Requires separate permission for query and missing-topic text. */
  readonly observationRecallText?: boolean
  /** Permit export of reviewed native correlation fields. */
  readonly telemetryAttributes?: boolean
  /** Permit relative file names from verified workspace summaries. */
  readonly workspacePaths?: boolean
  /** Exact endpoint digests mapped to public labels. */
  readonly executionAliases?: {
    /** Lowercase SHA-256 hex digest of the exact endpoint string. */
    digest: string
    /** Receiver-approved public name, never the address or authentication material. */
    label: string
  }[]
  /** Maximum on-disk Session bytes opened during automatic startup recovery. */
  readonly maxStartupRecoverySessionBytes?: number
  readonly maxQueueBytes: number
  readonly maxQueueItems?: number
  /** Additional disk slots for unconfirmed batches or recovery, within maxQueueBytes. */
  readonly reserveQueueItems?: number
  readonly batchItems: number
  /** Maximum delay in milliseconds before reading back a partial automatic replay batch. */
  readonly replayReadDelayMs?: number
  /** Optional maximum UTF-8 bytes of one JSON request body. */
  readonly batchBytes?: number
  readonly maxAttempts: number
  readonly retryDelayMs: number
  /** Local outbox reads and cursor preparation have a separate deadline from HTTP. */
  readonly localTimeoutMs?: number
  readonly attemptTimeoutMs: number
  readonly maxResponseBytes: number
}

/** Limits are set by the deployment that opts into native monitoring. */
export const Config: z<Config> = z.object({
  endpoint: z.string().required(), approvedEndpoints: z.array(z.string()).min(1).required(), outboxRoot: z.string().required(),
  pendingHandoffs: z.number().step(1).min(1).required(), maxQueueBytes: z.number().step(1).min(1).required(),
  excludedBenchmarks: z.array(z.string().min(1)),
  maxQueueItems: z.number().step(1).min(1).default(8192),
  reserveQueueItems: z.number().step(1).min(0),
  telemetryAttributes: z.boolean(),
  workspacePaths: z.boolean(),
  executionAliases: z.array(z.object({ digest: z.string().required(), label: z.string().required() })),
  observationRecallText: z.boolean(),
  observationEvidenceBytes: z.number().step(1).min(1),
  summaryRequestBytes: z.number().step(1).min(1),
  maxStartupRecoverySessionBytes: z.number().step(1).min(1),
  batchBytes: z.number().step(1).min(1),
  replayReadDelayMs: z.number().step(1).min(0).max(0x7fffffff).default(5_000),
  batchItems: z.number().step(1).min(1).required(), maxAttempts: z.number().step(1).min(1).required(),
  retryDelayMs: z.number().step(1).min(0).required(), attemptTimeoutMs: z.number().step(1).min(1).required(),
  localTimeoutMs: z.number().step(1).min(1).max(0x7fffffff),
  maxResponseBytes: z.number().step(1).min(1).required(),
})

/**
 * Mount an approved transport and its private queue, without changing the runtime's defaults.
 * @param ctx - the owning Loader entry.
 * @param config - explicitly supplied monitoring configuration.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  if (!isAbsolute(config.outboxRoot)) throw new TypeError('native monitor outboxRoot must be absolute')
  const encoder = new MonitorBatchEncoder(config.pendingHandoffs)
  const finishing = new MonitorBatchEncoder(Math.min(config.pendingHandoffs, config.batchItems))
  ctx.effect(() => async () => { await Promise.all([encoder.close(), finishing.close()]) })
  const sink = new AutoEvalHttpSink({
    encoder, endpoint: config.endpoint, approvedEndpoints: config.approvedEndpoints,
    token: process.env.AUTOEVAL_CALLBACK_TOKEN ?? '', timeoutMs: config.attemptTimeoutMs, maxResponseBytes: config.maxResponseBytes,
  })
  const storage = new JsonStorageBackend(config.outboxRoot)
  ctx.effect(() => () => storage.close())
  const deliveryIndex = await storage.kv.open({ name: 'monitor_delivery_index', version: 1, tables: ['runs'], hasGlobal: false, layout: 'per-record' })
  await ctx.plugin(AutoEvalMonitorBackend, {
    kv: storage.kv, deliveryIndex, send: sink.send, pendingHandoffs: config.pendingHandoffs,
    telemetryAttributes: config.telemetryAttributes === true,
    observationRecallText: config.observationRecallText === true,
    workspacePaths: config.workspacePaths === true,
    ...(config.executionAliases ? { executionAliases: config.executionAliases } : {}),
    ...(config.observationEvidenceBytes === undefined ? {} : { observationEvidenceBytes: config.observationEvidenceBytes }),
    excludedBenchmarks: config.excludedBenchmarks ?? [],
    ...(config.summaryRequestBytes === undefined ? {} : { summaryRequestBytes: config.summaryRequestBytes }),
    ...(config.maxStartupRecoverySessionBytes === undefined
      ? {} : { maxStartupRecoverySessionBytes: config.maxStartupRecoverySessionBytes }),
    limits: { maxBytes: config.maxQueueBytes, maxItems: config.maxQueueItems ?? 8192, batchItems: config.batchItems,
      orderedBatchWrites: true,
      ...(config.reserveQueueItems === undefined ? {} : { reserveItems: config.reserveQueueItems }),
      ...(config.batchBytes === undefined ? {} : { batchBytes: config.batchBytes }) },
    automaticDelivery: {
      maxAttempts: config.maxAttempts, retryDelayMs: config.retryDelayMs, attemptTimeoutMs: config.attemptTimeoutMs,
      ...(config.replayReadDelayMs === undefined ? {} : { replayReadDelayMs: config.replayReadDelayMs }),
      ...(config.localTimeoutMs === undefined ? {} : { localTimeoutMs: config.localTimeoutMs }),
      prepare: (batch, signal, ended) => sink.prepare(batch, signal, ended ? finishing : encoder),
      lookup: sink.lookup,
    },
  })
  const monitor: unknown = ctx.get('sessionNativeMonitor')
  if (monitor instanceof AutoEvalMonitorBackend) monitor.restorePendingDelivery()
}
