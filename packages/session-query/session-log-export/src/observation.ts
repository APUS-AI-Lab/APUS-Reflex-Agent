/** Authenticated Web reads use the local operator's Session store and a separate Hub credential. */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { sessionLogExportDeps, type SessionLogExportDeps } from './archive.ts'

const headers = { 'cache-control': 'no-store' }
const unavailable = (status: number) => new Response(null, { status, headers })
const validIdentity = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
  && value === value.trim() && Array.from(value).length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value)
const validSession = (value: unknown): value is string => validIdentity(value) && !/[\\/]/u.test(value)
  && value !== '.' && value !== '..'

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read only this Session's own registrations. A fork's inherited prefix grants no access to its parent trace. */
async function registeredScope(
  persistence: SessionPersistence, id: SessionId, signal: AbortSignal,
): Promise<{ scope: URLSearchParams; runs: ReadonlySet<string> } | undefined> {
  await using handle = await persistence.open(id, 'read', { signal })
  if (handle.id !== id || handle.header.id !== id || handle.header.cwd === undefined) return undefined
  let scope: URLSearchParams | undefined
  let previous: string | undefined
  const runs = new Set<string>()
  for (let offset: number = handle.inheritedEventCount;;) {
    signal.throwIfAborted()
    const { events } = await handle.read(offset, 256, { signal })
    if (events.length === 0) return scope && { scope, runs }
    for (const event of events) {
      if (event.seq !== offset) return undefined
      offset++
      // The monitor is optional: the export package also runs without its type augmentation.
      const type: string = event.type
      if (type !== 'monitor/run-intent') continue
      const data: unknown = event.data
      if (!isObject(data) || data.version !== 1 || data.rootSessionId !== id
        || !validIdentity(data.runId) || !validIdentity(data.traceUserId) || runs.has(data.runId)) return undefined
      runs.add(data.runId)
      if (data.traceScope === 'session') {
        if (data.triggerKind !== 'manual' || data.evaluationId !== undefined || data.caseId !== undefined
          || (scope && !previous) || data.previousRunId !== (previous ?? null)) return undefined
        // The Web trace belongs to the first registered turn even when a later account-hour label changes.
        scope ??= new URLSearchParams({ trace_user_id: data.traceUserId })
        previous = data.runId
        continue
      }
      // A Session containing unrelated runs has no single implicit trace selection.
      if (scope || data.traceScope !== undefined || data.previousRunId !== undefined) return undefined
      scope = new URLSearchParams({ trace_user_id: data.traceUserId })
      if (data.triggerKind === 'evaluation') {
        if (!validIdentity(data.evaluationId) || !validIdentity(data.caseId)) return undefined
        scope.set('evaluation_id', data.evaluationId)
        scope.set('case_id', data.caseId)
      } else {
        if (data.evaluationId !== undefined || data.caseId !== undefined || typeof data.triggerKind !== 'string'
          || !['manual', 'sdk', 'schedule', 'condition', 'debug-replay'].includes(data.triggerKind)) return undefined
        scope.set('run_id', data.runId)
      }
    }
  }
}

async function sourceSessionsAllowed(
  deps: SessionLogExportDeps, id: SessionId, sources: ReadonlySet<string>, signal: AbortSignal,
): Promise<boolean> {
  if (sources.size > 1) {
    const trace = await deps.sessionQuery?.traceSession(id, signal)
    if (!trace || trace.target.header.id !== id) return false
    const remaining = new Set(sources)
    remaining.delete(id)
    const pending = [...trace.descendants]
    while (pending.length && remaining.size) {
      const child = pending.pop()
      if (!child) break
      remaining.delete(child.session.header.id)
      for (const descendant of child.descendants) pending.push(descendant)
    }
    if (remaining.size) return false
  }
  for (const source of sources) {
    const record = await deps.sessionPersistence?.stat(SessionId(source), { signal })
    if (record?.header.id !== source || record.header.cwd === undefined) return false
  }
  return true
}

interface LocalMonitor {
  deliveryForSession?(sessionId: string, runId: string): {
    phase: string
    acceptedThrough: number
    storedThrough?: number
    finalEnqueued: boolean
    traceId?: string
  } | undefined
}

async function boundedPage(response: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel()
    return undefined
  }
  const reader = response.body?.getReader()
  if (!reader) return undefined
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const item = await reader.read()
      if (item.done) return Buffer.concat(chunks, bytes)
      bytes += item.value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel()
        return undefined
      }
      chunks.push(item.value)
    }
  } finally {
    reader.releaseLock()
  }
}

function pageSources(page: Record<string, unknown>, id: string, offset: number, limit: number): Set<string> | undefined {
  if (page.version !== 1 || page.offset !== offset || page.limit !== limit
    || !Array.isArray(page.nodes) || page.nodes.length > limit || typeof page.total !== 'number'
    || !Number.isSafeInteger(page.total) || offset + page.nodes.length > page.total
    || page.has_more !== (offset + page.nodes.length < page.total)
    || typeof page.status !== 'string' || !['executing', 'awaiting_delivery', 'nodes_generated', 'langfuse_confirmed'].includes(page.status)
    || typeof page.unavailable !== 'boolean') return undefined
  if (page.nodes.length === 0) {
    if (page.has_more || page.snapshot_id !== null) return undefined
  } else if (typeof page.snapshot_id !== 'string' || !/^[0-9a-f]{64}$/u.test(page.snapshot_id)) return undefined
  const sources = new Set<string>([id])
  for (const node of page.nodes) {
    if (!isObject(node) || !isObject(node.metadata)) return undefined
    const source = node.source_session_id
    if (node.metadata.source_session_id != null && node.metadata.source_session_id !== source) return undefined
    if (source != null) {
      if (!validSession(source)) return undefined
      sources.add(source)
    }
  }
  return sources
}

/**
 * Read a single Hub page without forwarding browser headers, arbitrary URLs or evaluation selectors.
 * @param ctx - Web operator's local persistence services.
 * @param request - Authenticated connection request.
 * @param limits - Configured request deadline and maximum decoded page size.
 * @returns A page or a status without upstream diagnostic data.
 */
export async function observationPage(
  ctx: Context, request: Request, limits: { timeoutMs: number; maxBytes: number },
): Promise<Response> {
  const query = new URL(request.url).searchParams
  const id = query.get('session_id')
  const offset = query.get('offset') ?? '0'
  const limit = query.get('limit') ?? '50'
  const cursor = query.get('snapshot_id')
  for (const key of query.keys()) {
    if (!['session_id', 'offset', 'limit', 'snapshot_id'].includes(key) || query.getAll(key).length !== 1) return unavailable(400)
  }
  if (!validSession(id) || !/^\d{1,10}$/u.test(offset) || !/^\d{1,3}$/u.test(limit) || Number(limit) < 1 || Number(limit) > 200
    || (Number(offset) > 0 ? !cursor || !/^[0-9a-f]{64}$/u.test(cursor) : cursor !== null)) return unavailable(400)

  const deps = sessionLogExportDeps(ctx)
  const persistence = deps.sessionPersistence
  if (!persistence) return unavailable(403)
  const endpoint = process.env.AUTOEVAL_HUB_URL
  const token = process.env.AUTOEVAL_OBSERVATION_READ_TOKEN?.trim()
  if (!endpoint || !token || !/^[\x21-\x7e]+$/u.test(token)
    || [process.env.AUTOEVAL_CALLBACK_TOKEN, process.env.AUTOEVAL_PIPELINE_TOKEN, process.env.AUTOEVAL_TRAJECTORY_TOKEN]
      .some(other => other?.trim() === token)) return unavailable(503)
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(limits.timeoutMs)])
  const registration = await registeredScope(persistence, SessionId(id), signal).catch(() => undefined)
  if (!registration) return unavailable(signal.aborted ? 504 : 403)
  try {
    const url = new URL(endpoint)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return unavailable(503)
    url.pathname = `${url.pathname.replace(/\/+$/u, '')}/v1/observation-tree`
    url.search = new URLSearchParams({ session_id: id, offset, limit }).toString()
    for (const [key, value] of registration.scope) url.searchParams.set(key, value)
    if (cursor) url.searchParams.set('snapshot_id', cursor)
    const upstream = await fetch(url, { redirect: 'error', headers: { authorization: `Bearer ${token}` }, signal })
    if (!upstream.ok) {
      await upstream.body?.cancel()
      return unavailable([400, 401, 403, 409, 503].includes(upstream.status) ? upstream.status : 502)
    }
    const bytes = await boundedPage(upstream, limits.maxBytes)
    if (!bytes) return unavailable(502)
    const page: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (!isObject(page) || Object.hasOwn(page, 'delivery')) return unavailable(502)
    if (page.delivered_through != null || page.delivery_run_id != null) {
      if (!validIdentity(page.delivery_run_id) || typeof page.delivered_through !== 'number'
        || !Number.isSafeInteger(page.delivered_through) || page.delivered_through < 0) return unavailable(502)
      if (!registration.runs.has(page.delivery_run_id)) return unavailable(403)
    }
    const sources = pageSources(page, id, Number(offset), Number(limit))
    if (!sources) return unavailable(502)
    const authorized = await sourceSessionsAllowed(deps, SessionId(id), sources, signal).catch(() => false)
    signal.throwIfAborted()
    if (!authorized) return unavailable(403)
    // Keep the original node bytes: JSON.parse/stringify can round integer event values.
    if (validIdentity(page.delivery_run_id) && validIdentity(page.trace_id)) {
      const monitor = ctx.get('sessionNativeMonitor') as LocalMonitor | undefined
      const state = monitor?.deliveryForSession?.(id, page.delivery_run_id)
      if (state && state.traceId === page.trace_id) {
        const { phase, acceptedThrough, storedThrough, finalEnqueued, traceId } = state
        const suffix = Buffer.from(`,"delivery":${JSON.stringify({ phase, acceptedThrough, storedThrough, finalEnqueued, traceId })}}`)
        const end = bytes.lastIndexOf(0x7d)
        if (end + suffix.length > limits.maxBytes) return unavailable(502)
        return new Response(Buffer.concat([bytes.subarray(0, end), suffix]), {
          headers: { ...headers, 'content-type': 'application/json' },
        })
      }
    }
    return new Response(bytes, { headers: { ...headers, 'content-type': 'application/json' } })
  } catch {
    // Never forward exceptions, upstream URLs or tokens to the browser.
    return unavailable(signal.aborted ? 504 : 502)
  }
}
