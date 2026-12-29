/** Approved AutoEval HTTP delivery and receipt reads. */
import { Worker } from 'node:worker_threads'
import type { NativeReceiptQuery } from './index.ts'
import type { MonitorEnvelope } from './outbox.ts'

/** Deployment-controlled endpoint and response limits. */
export interface AutoEvalHttpOptions {
  readonly endpoint: string
  readonly approvedEndpoints: readonly string[]
  readonly token: string
  readonly timeoutMs: number
  readonly maxResponseBytes: number
  /** The mounted sender owns one bounded encoder. Standalone callers may encode inline. */
  readonly encoder?: MonitorBatchEncoder
}

/** One worker per mounted sender. Only an ordered batch, never HTTP credentials, crosses the port. */
export class MonitorBatchEncoder {
  private worker?: Worker
  private pending = 0
  private tail = Promise.resolve()
  private closed = false

  constructor(private readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new TypeError('invalid monitor encoder capacity')
  }

  /**
   * Admit one existing send attempt without duplicating the sender's retry lifecycle.
   * @param batch - original delivery sequence, held by the caller until settlement.
   * @param signal - attempt cancellation, checked before and after encoding.
   * @returns the exact JSON request body.
   */
  async encode(batch: readonly MonitorEnvelope[], signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    if (this.closed) throw new Error('monitor encoder is closed')
    if (this.pending >= this.capacity) throw new Error('monitor encoder at capacity')
    this.pending++
    const task = this.tail.then(async () => {
      signal.throwIfAborted()
      if (this.closed) throw new Error('monitor encoder is closed')
      const worker = this.worker ??= this.open()
      const body = await new Promise<string>((resolve, reject) => {
        const exit = () => { worker.off('message', message); reject(new Error('monitor encoder stopped')) }
        const message = (value: unknown) => {
          worker.off('exit', exit)
          if (typeof value === 'string') resolve(value)
          else reject(new Error('monitor batch could not be encoded'))
        }
        worker.once('exit', exit)
        worker.once('message', message)
        try { worker.postMessage(batch) } catch (error) {
          worker.off('exit', exit)
          worker.off('message', message)
          reject(error instanceof Error ? error : new Error('monitor encoder handoff failed'))
        }
      })
      signal.throwIfAborted()
      return body
    })
    this.tail = task.then(() => {}, () => {})
    try { return await task } finally { this.pending-- }
  }

  private open(): Worker {
    const source = `import { parentPort } from 'node:worker_threads'
      parentPort.on('message', batch => {
        try { parentPort.postMessage(JSON.stringify(batch)) }
        catch { parentPort.postMessage(null) }
      })`
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`), { env: {}, execArgv: [] })
    // An uncaught worker error always ends in exit, which rejects the outstanding batch.
    worker.once('error', () => { if (this.worker === worker) delete this.worker })
    worker.once('exit', () => { if (this.worker === worker) delete this.worker })
    return worker
  }

  /** Stop the worker and settle all admitted calls before the mount is released. */
  async close(): Promise<void> {
    this.closed = true
    await this.worker?.terminate()
    await this.tail
  }
}

function eventEndpoint(value: string): URL {
  const url = new URL(value)
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password
    || url.search || url.hash || url.pathname !== '/v1/events') {
    throw new Error('AutoEval requires an absolute events endpoint without credentials, query or fragment')
  }
  return url
}

/** One configured receiver; requests never follow redirects. */
export class AutoEvalHttpSink {
  private readonly endpoint: URL
  private readonly authorization: string
  private readonly timeoutMs: number
  private readonly maxResponseBytes: number
  private readonly encoder: MonitorBatchEncoder | undefined

  constructor(options: AutoEvalHttpOptions) {
    this.encoder = options.encoder
    this.endpoint = eventEndpoint(options.endpoint)
    if (!options.approvedEndpoints.some(value => eventEndpoint(value).href === this.endpoint.href)) {
      throw new Error('AutoEval events endpoint is not approved')
    }
    if (!/^[\x21-\x7e]+$/.test(options.token)) throw new Error('AutoEval events token is required and must not contain whitespace')
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 0x7fffffff
      || !Number.isSafeInteger(options.maxResponseBytes) || options.maxResponseBytes < 1) {
      throw new TypeError('AutoEval HTTP limits must be positive integers')
    }
    this.authorization = `Bearer ${options.token}`
    this.timeoutMs = options.timeoutMs
    this.maxResponseBytes = options.maxResponseBytes
  }

  /**
   * Submit one ordered batch. The outbox determines whether the reply confirms durable intake.
   * @param batch - persisted batch with stable delivery sequences.
   * @param signal - producer's cancellation for this send.
   * @returns the receiver's JSON response.
   */
  send = async (batch: readonly MonitorEnvelope[], signal: AbortSignal): Promise<unknown> => {
    const submit = await this.prepare(batch, signal)
    return submit(signal)
  }

  /** Encode once without making a request. The caller starts a separate deadline for submission. */
  async prepare(
    batch: readonly MonitorEnvelope[], signal: AbortSignal, encoder = this.encoder,
  ): Promise<(active: AbortSignal) => Promise<unknown>> {
    signal.throwIfAborted()
    const body = encoder ? await encoder.encode(batch, signal) : JSON.stringify(batch)
    signal.throwIfAborted()
    return active => this.request(this.endpoint, 'POST', active, body)
  }

  /**
   * Read a receipt without resending events.
   * @param query - exact delivery position and ordinary-run or case identity.
   * @param signal - caller's cancellation.
   * @returns the receiver's JSON response.
   */
  lookup = (query: NativeReceiptQuery, signal: AbortSignal): Promise<unknown> => {
    const url = new URL(this.endpoint)
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, String(value))
    return this.request(url, 'GET', signal)
  }

  private async request(url: URL, method: 'POST' | 'GET', signal: AbortSignal, body?: string): Promise<unknown> {
    const response = await fetch(url, {
      method, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]),
      headers: { authorization: this.authorization, accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body }),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw Object.assign(new Error(`AutoEval events endpoint returned HTTP ${response.status}`), { httpStatus: response.status })
    }
    const reader = response.body?.getReader()
    if (reader === undefined) throw new Error('AutoEval events response has no JSON body')
    const parts: Uint8Array[] = []
    let remaining = this.maxResponseBytes
    try {
      for (;;) {
        const item = await reader.read()
        if (item.done) break
        remaining -= item.value.byteLength
        if (remaining < 0) {
          await reader.cancel()
          throw new Error('AutoEval events response exceeds the byte limit')
        }
        parts.push(item.value)
      }
    } finally {
      reader.releaseLock()
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'))
  }
}
