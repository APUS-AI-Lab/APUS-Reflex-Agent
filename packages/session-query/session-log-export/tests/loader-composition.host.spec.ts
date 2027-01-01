import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import type { BrowserAuth } from '@deepseek-ai/dsh-client-connection/src/browser-auth.ts'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import * as SessionLogDownload from '@deepseek-ai/dsh-session-log-export'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  vi.unstubAllEnvs()
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

describe('session-log-download real Loader composition', () => {
  it('registers both the /export command and an independently authenticated observation reader', async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-session-export-loader-'))
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, [
      "- name: '@deepseek-ai/dsh-session'",
      "- name: '@deepseek-ai/dsh-commands'",
      "- name: '@deepseek-ai/dsh-session-log-export'",
      '',
    ].join('\n'))

    context = new Context()
    context.baseUrl = pathToFileURL(root).href + '/'
    const connection = new HostConnectionService(context, [], {} as BrowserAuth)
    await context.plugin(Loader)
    context.loader.builtins.include = Include
    const modules = new Map<string, unknown>([
      ['@deepseek-ai/dsh-session', SessionStore],
      ['@deepseek-ai/dsh-commands', CommandRuntime],
      ['@deepseek-ai/dsh-session-log-export', SessionLogDownload],
    ])
    context.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
        return modules.get(specifier)
      },
    } as unknown as NonNullable<typeof context.loader.internal>
    await context.loader.create({
      name: 'cordis:include',
      config: { path: pathToFileURL(configPath).href },
    })
    await context.loader.await()

    const session = (context.get('sessions') as SessionStore)
      .create(SessionId('loader-session-export'), { meta: { createdAt: 1 } })
    const agent = { session, status: 'idle', options: {} } as unknown as Agent
    expect(context.commands.list(agent)).toContainEqual({
      definitionId: '@deepseek-ai/dsh-session-log-export',
      name: 'export', description: 'Download this Session log as a ZIP archive',
    })
    const execution = await context.commands.execute(agent, '/export', [], new AbortController().signal)
    expect(execution?.result).toEqual({ kind: 'success', text: 'Session log download requested.' })
    expect(session.snapshotEvents().map(event => event.type)).toEqual(['command/run', 'command/done'])
    expect(session.deriveMessages()).toEqual([])

    const received: URL[] = []
    const cursor = 'b'.repeat(64)
    const body = JSON.stringify({
      version: 1, status: 'nodes_generated', unavailable: false, snapshot_id: 'c'.repeat(64),
      offset: 1, limit: 1, total: 2, has_more: false, last_known_session_seq: 1,
      nodes: [{ node_id: 'n2', parent_node_id: 'n1', name: 'assistant_response', session_seq: 1,
        source_session_id: session.id, source_session_seq: 0, metadata: {}, output: '保留正文' }],
    })
    await using hub = createServer((req, res) => {
      if (req.headers.authorization !== 'Bearer fixture-read' || req.headers.cookie !== undefined) {
        res.writeHead(403).end()
        return
      }
      received.push(new URL(req.url!, 'http://localhost'))
      res.writeHead(200, { 'content-type': 'application/json' }).end(body)
    })
    hub.listen(0, '127.0.0.1')
    await once(hub, 'listening')
    const address = hub.address()
    if (!address || typeof address === 'string') throw new Error('隔离查询服务未监听本机端口')
    vi.stubEnv('AUTOEVAL_HUB_URL', 'http://127.0.0.1:' + address.port)
    vi.stubEnv('AUTOEVAL_OBSERVATION_READ_TOKEN', 'fixture-read')
    const header = { ...session.header, cwd: root }
    const stored = { type: 'monitor/run-intent', seq: 0, data: {
      rootSessionId: session.id, version: 1, triggerKind: 'evaluation', runId: 'delivery',
      traceUserId: 'reader', evaluationId: 'ev', caseId: 'case',
    } }
    context.provide('sessionPersistence', {
      stat: async () => ({ header }),
      open: async () => ({
        header, id: header.id, inheritedEventCount: 0,
        read: async (offset: number) => ({ events: offset === 0 ? [stored] : [] }),
        [Symbol.asyncDispose]: async () => {},
      }),
    } as never)
    const query = new URL('http://host/api/observation-tree')
    query.search = new URLSearchParams({ session_id: session.id, offset: '1', limit: '1', snapshot_id: cursor }).toString()
    const page = await connection.createSharedFetchHandler('/api').fetch(new Request(query, {
      headers: { cookie: 'operator=local', authorization: 'Bearer browser' },
    }))
    expect(page.status).toBe(200)
    expect(await page.text()).toBe(body)
    expect(received).toHaveLength(1)
    expect(received[0]!.pathname).toBe('/v1/observation-tree')
    expect(Object.fromEntries(received[0]!.searchParams)).toEqual({
      session_id: session.id, trace_user_id: 'reader', evaluation_id: 'ev', case_id: 'case',
      offset: '1', limit: '1', snapshot_id: cursor,
    })
    expect(session.snapshotEvents().map(event => event.type)).toEqual(['command/run', 'command/done'])
  })
})
