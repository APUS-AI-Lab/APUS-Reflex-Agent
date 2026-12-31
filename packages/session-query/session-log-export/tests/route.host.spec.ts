import { Context } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import type { BrowserAuth } from '@deepseek-ai/dsh-client-connection/src/browser-auth.ts'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import { strFromU8, unzipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  Config,
  SESSION_LOG_FILENAME,
  SESSION_LOG_EXPORT_PATH,
  apply,
  inject,
} from '../src/index.ts'

const sid = (value: string): SessionId => value as SessionId

function readHandle(id: string, intents: readonly object[] = [], inherited = 0): SessionHandle {
  const header: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: sid(id),
    createdAt: 1,
    isSeeded: inherited > 0,
    cwd: '/workspace',
    delegationDepth: 0,
  }
  return {
    id: header.id,
    header,
    access: 'read',
    inheritedEventCount: inherited,
    read: async (offset = 0, limit = Number.MAX_SAFE_INTEGER) => ({
      eventState: 'detached',
      events: intents.map((data, seq) => ({ type: 'monitor/run-intent', time: 1, seq, data })).slice(offset, offset + limit),
    }),
    [Symbol.asyncDispose]: async () => {},
    close: async () => {},
  } as unknown as SessionHandle
}

async function mounted(withServices: boolean, options: {
  monitor?: object
  intents?: readonly object[]
  inherited?: number
  config?: Config
} = {}): Promise<{
  readonly connection: HostConnectionService
  readonly dispose: () => Promise<void>
}> {
  const ctx = new Context()
  ctx.provide('commands', { register: () => () => {} } as never)
  if (options.monitor) ctx.provide('sessionNativeMonitor', options.monitor)
  if (withServices) {
    ctx.provide('sessionQuery', {
      traceSession: async () => ({
        target: { header: readHandle('session-1').header },
        descendants: [{ session: { header: readHandle('child').header }, descendants: [] }],
      }),
    } as never)
    ctx.provide('sessionPersistence', {
      stat: async (id: SessionId) => ({ header: readHandle(String(id)).header }),
      open: async (id: SessionId) => readHandle(String(id), options.intents, options.inherited),
    } as never)
    ctx.provide('attachments', {
      readImage: async () => { throw new Error('fixture has no images') },
    } as never)
  }
  const connection = new HostConnectionService(ctx, [], {} as BrowserAuth)
  const fiber = ctx.plugin({ inject: [...inject], apply: host => apply(host, options.config) })
  await fiber
  return { connection, dispose: () => fiber.dispose() }
}

describe('Session log export Fetch route', () => {
  it('registers one GET/HEAD route and removes it with the plugin fiber', async () => {
    const { connection, dispose } = await mounted(true)
    const shared = connection.createSharedFetchHandler('/api')

    const response = await shared.fetch(new Request(
      `http://host${SESSION_LOG_EXPORT_PATH}?sessionId=session-1`,
    ))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/zip')
    const files = unzipSync(new Uint8Array(await response.arrayBuffer()))
    expect(strFromU8(files[SESSION_LOG_FILENAME] as Uint8Array)).toContain('"id":"session-1"')

    const head = await shared.fetch(new Request(
      `http://host${SESSION_LOG_EXPORT_PATH}?sessionId=session-1`, { method: 'HEAD' },
    ))
    expect(head.status).toBe(200)
    expect(head.body).toBeNull()

    await dispose()
    expect((await shared.fetch(new Request(
      `http://host${SESSION_LOG_EXPORT_PATH}?sessionId=session-1`,
    ))).status).toBe(404)
  })

  it('validates the query before reporting missing export services', async () => {
    const { connection, dispose } = await mounted(false)
    const shared = connection.createSharedFetchHandler('/api')
    expect((await shared.fetch(new Request(`http://host${SESSION_LOG_EXPORT_PATH}`))).status).toBe(400)
    expect((await shared.fetch(new Request(
      `http://host${SESSION_LOG_EXPORT_PATH}?sessionId=session-1&includeDescendants=1`,
    ))).status).toBe(400)
    expect((await shared.fetch(new Request(
      `http://host${SESSION_LOG_EXPORT_PATH}?sessionId=session-1`,
    ))).status).toBe(500)
    await dispose()
  })

  it('validates the compression level', () => {
    expect(Config({})).toEqual({ compressionLevel: 6 })
    expect(Config({ compressionLevel: 0 })).toEqual({ compressionLevel: 0 })
    expect(Config({ compressionLevel: 9 })).toEqual({ compressionLevel: 9 })
    for (const compressionLevel of [-1, 10, 1.5]) {
      expect(() => Config({ compressionLevel } as never)).toThrow()
    }
  })
})

const registration = {
  version: 1, rootSessionId: 'session-1', traceUserId: 'reader-1', runId: 'run-1', triggerKind: 'manual',
  traceScope: 'session', previousRunId: null,
}
const sdk = { version: 1, rootSessionId: 'session-1', traceUserId: 'reader-2', runId: 'run-sdk', triggerKind: 'sdk' }
const evaluation = { ...sdk, triggerKind: 'evaluation', evaluationId: 'ev', caseId: 'q-01' }
const next = { ...registration, traceUserId: 'reader-1-next-hour', runId: 'run-2', previousRunId: 'run-1' }
const page = { version: 1, status: 'executing', snapshot_id: null, offset: 0, limit: 50, total: 0,
  has_more: false, unavailable: false, last_known_session_seq: null, nodes: [] }
const request = (suffix = '') => new Request(`http://host/api/observation-tree?session_id=session-1${suffix}`)

describe('Web observation reads', () => {
  const fetchPage = vi.fn(async (_url: URL, _init: RequestInit) => Response.json(page))
  const disposers: Array<() => Promise<void>> = []
  async function mount(options: NonNullable<Parameters<typeof mounted>[1]> = { intents: [registration] }, services = true) {
    const { connection, dispose } = await mounted(services, options)
    disposers.push(dispose)
    return connection.createSharedFetchHandler('/api')
  }
  beforeEach(() => {
    vi.stubEnv('AUTOEVAL_HUB_URL', 'http://hub.test')
    vi.stubEnv('AUTOEVAL_OBSERVATION_READ_TOKEN', 'fixture-read')
    vi.stubGlobal('fetch', fetchPage)
  })
  afterEach(async () => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    fetchPage.mockReset()
    await Promise.all(disposers.splice(0).map(dispose => dispose()))
  })
  it('checks local ownership before fetching a page with the independent read token', async () => {
    const route = await mount()
    expect((await (await mount({}, false)).fetch(request())).status).toBe(403)
    for (const suffix of ['&run_id=other', '&offset=2', '&trace_user_id=other', '&session_id=other', '&limit=201']) {
      expect((await route.fetch(request(suffix))).status).toBe(400)
    }
    expect(fetchPage).not.toHaveBeenCalled()
    const reply = await route.fetch(request())
    expect(reply.status).toBe(200)
    expect(reply.headers.get('cache-control')).toBe('no-store')
    expect(await reply.json()).toEqual(page)
    expect(fetchPage).toHaveBeenCalledWith(new URL('http://hub.test/v1/observation-tree?session_id=session-1&offset=0&limit=50&trace_user_id=reader-1'),
      expect.objectContaining({ redirect: 'error', headers: { authorization: 'Bearer fixture-read' } }))
    await disposers.pop()!()
    await disposers.pop()!()
    expect((await route.fetch(request())).status).toBe(404)
  })
  it.each([
    { intents: [registration, next], expected: { trace_user_id: 'reader-1' } },
    { intents: [sdk], expected: { run_id: 'run-sdk', trace_user_id: 'reader-2' } },
    { intents: [evaluation], expected: { evaluation_id: 'ev', case_id: 'q-01', trace_user_id: 'reader-2' } },
  ])('forwards only persisted scope $expected', async ({ intents, expected }) => {
    const route = await mount({ intents })
    expect((await route.fetch(request())).status).toBe(200)
    expect(Object.fromEntries(fetchPage.mock.calls[0]![0].searchParams)).toEqual({
      session_id: 'session-1', offset: '0', limit: '50', ...expected,
    })
  })
  it('does not infer a Web chain head from a legacy registration without previousRunId', async () => {
    const legacy = { ...sdk, traceScope: 'session', triggerKind: 'manual' }
    const route = await mount({ intents: [legacy] })
    expect((await route.fetch(request())).status).toBe(403)
    expect(fetchPage).not.toHaveBeenCalled()
  })
  it('denies missing, inherited, ambiguous, misbound or invalid registrations before querying', async () => {
    for (const intents of [[], [sdk, evaluation], [next], [registration, registration], [sdk, sdk],
      [{ ...evaluation, caseId: undefined }], [{ ...registration, rootSessionId: 'other' }],
      [{ ...registration, version: 2 }], [{ ...registration, traceUserId: '' }]]) {
      expect((await (await mount({ intents })).fetch(request())).status).toBe(403)
    }
    const inherited = await mount({ intents: [registration], inherited: 1 })
    expect((await inherited.fetch(request())).status).toBe(403)
    expect(fetchPage).not.toHaveBeenCalled()
    const fork = await mount({ intents: [registration, sdk], inherited: 1 })
    expect((await fork.fetch(request())).status).toBe(200)
    expect(fetchPage.mock.calls[0]![0].searchParams.get('run_id')).toBe('run-sdk')
  })
  it('only accepts delivery positions for locally registered runs of this Session', async () => {
    const route = await mount({ intents: [registration, next] })
    const delivered = { ...page, delivered_through: 0, delivery_run_id: next.runId }
    fetchPage.mockResolvedValueOnce(Response.json(delivered))
    expect(await (await route.fetch(request())).json()).toEqual(delivered)
    fetchPage.mockResolvedValueOnce(Response.json({ ...delivered, delivery_run_id: 'other' }))
    expect((await route.fetch(request())).status).toBe(403)
    fetchPage.mockResolvedValueOnce(Response.json({ ...delivered, delivery_run_id: null }))
    expect((await route.fetch(request())).status).toBe(502)
  })
  it('adds only the local receipt to an authorized page without re-encoding event data', async () => {
    const delivery = { phase: 'closed', acceptedThrough: 5, storedThrough: 5, finalEnqueued: true, traceId: 'trace-a' }
    const deliveryForSession = vi.fn(() => ({ ...delivery, queuedBytes: 100 }))
    const route = await mount({ intents: [registration], monitor: { deliveryForSession } })
    const data = { ...page, trace_id: 'trace-a', delivery_run_id: 'run-1', delivered_through: 5 }
    fetchPage.mockResolvedValueOnce(new Response(JSON.stringify(data).replace('}', ',"exact":9007199254740993}')))
    const body = await (await route.fetch(request())).text()
    expect(body).toContain('9007199254740993')
    expect(JSON.parse(body).delivery).toEqual(delivery)
    expect(deliveryForSession).toHaveBeenCalledWith('session-1', 'run-1')
    fetchPage.mockResolvedValueOnce(Response.json({ ...data, trace_id: 'other' }))
    expect(await (await route.fetch(request())).json()).not.toHaveProperty('delivery')
    fetchPage.mockResolvedValueOnce(Response.json({ ...data, delivery }))
    expect((await route.fetch(request())).status).toBe(502)
    fetchPage.mockResolvedValueOnce(Response.json({ ...data, delivery_run_id: 'foreign' }))
    expect((await route.fetch(request())).status).toBe(403)
    expect(deliveryForSession).toHaveBeenCalledTimes(2)
  })
  it('refuses to reuse callback, pipeline or export credentials', async () => {
    const route = await mount()
    for (const key of ['AUTOEVAL_CALLBACK_TOKEN', 'AUTOEVAL_PIPELINE_TOKEN', 'AUTOEVAL_TRAJECTORY_TOKEN']) {
      vi.stubEnv(key, 'fixture-read')
      expect((await route.fetch(request())).status).toBe(503)
      vi.stubEnv(key, undefined)
    }
    expect(fetchPage).not.toHaveBeenCalled()
  })
  it('requires a local descendant, not merely an existing Session, for every foreign source', async () => {
    const route = await mount()
    const tree = (source: string, claimed = source) => ({
      ...page, total: 2, snapshot_id: 'a'.repeat(64), last_known_session_seq: 1,
      nodes: [
        { node_id: 'r', parent_node_id: null, name: 'root', session_seq: 0, metadata: {} },
        { node_id: 'c', parent_node_id: 'r', name: 'assistant_response', session_seq: 1,
          source_session_id: source, source_session_seq: 0, metadata: { source_session_id: claimed },
          output: 'authorized child only' },
      ],
    })
    fetchPage.mockResolvedValueOnce(Response.json(tree('child')))
    expect(await (await route.fetch(request())).json()).toEqual(tree('child'))
    fetchPage.mockResolvedValueOnce(Response.json(tree('unrelated')))
    const rejected = await route.fetch(request())
    expect(rejected.status).toBe(403)
    expect(await rejected.text()).toBe('')
    fetchPage.mockResolvedValueOnce(Response.json(tree('child', 'unrelated')))
    expect((await route.fetch(request())).status).toBe(502)
  })
  it('validates the declared and streamed byte limit and rejects altered page coordinates', async () => {
    const bytes = Buffer.byteLength(JSON.stringify(page))
    const route = await mount({ intents: [sdk], config: { observationMaxBytes: bytes } })
    expect((await route.fetch(request())).status).toBe(200)
    fetchPage.mockResolvedValueOnce(new Response(JSON.stringify(page), { headers: { 'content-length': String(bytes + 1) } }))
    expect((await route.fetch(request())).status).toBe(502)
    fetchPage.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify(page)))
      controller.enqueue(new TextEncoder().encode(' '))
      controller.close()
    } })))
    expect((await route.fetch(request())).status).toBe(502)
    fetchPage.mockResolvedValueOnce(Response.json({ ...page, offset: 1 }))
    expect((await route.fetch(request())).status).toBe(502)
    fetchPage.mockResolvedValueOnce(Response.json({ ...page, has_more: true }))
    expect((await route.fetch(request())).status).toBe(502)
    fetchPage.mockResolvedValueOnce(new Response('private hub error', { status: 409 }))
    const failure = await route.fetch(request())
    expect(failure.status).toBe(409)
    expect(await failure.text()).toBe('')
  })
  it('enforces the configured deadline and refuses invalid limits', async () => {
    for (const limit of [0, -1, 0.5, 2 ** 31]) {
      expect(() => Config({ observationTimeoutMs: limit })).toThrow()
      expect(() => Config({ observationMaxBytes: limit })).toThrow()
    }
    const route = await mount({ intents: [sdk], config: { observationTimeoutMs: 20 } })
    fetchPage.mockImplementationOnce(async (_url, init) => new Promise((_resolve, reject) => {
      init.signal!.throwIfAborted()
      init.signal!.addEventListener('abort', () => { reject(new Error('private error')) }, { once: true })
    }))
    expect((await route.fetch(request())).status).toBe(504)
  })
})
