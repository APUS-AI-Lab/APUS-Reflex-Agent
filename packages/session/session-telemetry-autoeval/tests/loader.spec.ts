import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { expect, it, vi } from 'vitest'
import AutoEvalMonitorBackend from '../src/index.ts'
import * as MonitorMount from '../src/mount.ts'
import { MonitorBatchEncoder } from '../src/http.ts'
import { DurableMonitorOutbox, type MonitorSourceEnvelope } from '../src/outbox.ts'

it.each(['deploy/evaluation.patch.yml', 'deploy/evaluation-cjoff.patch.yml', 'deploy/system3/runtime.patch.yml'])(
  'declares one opt-in native monitor in %s', (file) => {
    const patches = loadOverlayPatches('dsh', resolve(import.meta.dirname, '../../../..', file))
    const entries = patches.flatMap(patch => 'insert' in patch && Array.isArray(patch.insert) ? patch.insert : [])
    const monitors = entries.filter(entry => entry.id === 'session-telemetry-autoeval')
    expect(monitors).toHaveLength(1)
    expect(monitors[0]?.name).toMatch(/session-telemetry-autoeval\/lib\/mount\.js$/)
    expect(JSON.stringify(monitors[0])).toContain('DSH_EVENT_CALLBACK_URLS')
    expect(JSON.stringify(monitors[0])).not.toContain('AUTOEVAL_CALLBACK_TOKEN')
    const previous = patches.find(patch => 'id' in patch && patch.id === 'session-telemetry-otel')
    expect(JSON.stringify(previous)).toContain('DSH_MONITOR_EVENT_URL')
  },
)

it.each(['queued', 'before-enqueue', 'before-checkpoint', 'before-source-enqueue', 'before-first-source', 'oversized-log'] as const)(
  'mounts an approved native monitor and recovers delivery: %s', async (stage) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-monitor-loader-'))
    const reports: unknown[] = []
    let acceptingReports = true
    let queries = 0
    const server = createServer((request, response) => {
      if (request.headers.authorization !== 'Bearer fixture-token') {
        response.writeHead(401).end()
        return
      }
      response.setHeader('content-type', 'application/json')
      if (request.method === 'GET') {
        queries += 1
        const query = new URL(request.url ?? '', 'http://localhost')
        response.end(JSON.stringify({ state: 'closed', through: Number(query.searchParams.get('through')), trace_id: 'fixture-trace' }))
        return
      }
      let json = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => { json += chunk })
      request.on('end', () => {
        const items: unknown = JSON.parse(json)
        if (!Array.isArray(items)) {
          response.writeHead(400).end()
          return
        }
        if (!acceptingReports) {
          response.end(JSON.stringify({ status: 'pending' }))
          return
        }
        for (const item of items) reports.push(item)
        response.end(JSON.stringify({ status: 'accepted', durable: true, count: items.length }))
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    let ctx: Context | undefined
    try {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('loopback receiver did not start')
      const endpoint = `http://127.0.0.1:${address.port}/v1/events`
      const configPath = join(root, 'cordis.yml')
      vi.stubEnv('AUTOEVAL_CALLBACK_TOKEN', 'fixture-token')
      vi.stubEnv('DSH_INSTANCE_ID', 'fixture-runtime')
      vi.stubEnv('DSH_RUNTIME_MANIFEST', '')
      const load = async (approved: boolean, maxStartupRecoverySessionBytes?: number) => {
        await writeFile(configPath, JSON.stringify([
          { id: 'sessions', name: 'cordis:sessions' },
          { id: 'jsonl', name: 'cordis:jsonl', config: { root: join(root, 'sessions'), compression: 'none' } },
          { id: 'monitor', name: 'cordis:monitor', config: {
            endpoint, approvedEndpoints: [approved ? endpoint : 'http://127.0.0.1:1/v1/events'],
            outboxRoot: join(root, 'outbox'), pendingHandoffs: 8, maxQueueBytes: 32768, batchItems: 8,
            ...(stage === 'queued' ? { summaryRequestBytes: 2048 } : {}),
            ...(maxStartupRecoverySessionBytes === undefined ? {} : { maxStartupRecoverySessionBytes }),
            maxAttempts: 2, retryDelayMs: 1, attemptTimeoutMs: 2000, maxResponseBytes: 4096,
          } },
        ]))
        return boot('native-monitor-test', configPath, [], (inner) => {
          Object.assign(inner.loader.builtins, { sessions: SessionStore, jsonl: JsonlSessionPersistence, monitor: MonitorMount })
          inner.on('session-telemetry/record', (_record, next) => {
            const record = next()
            return record.attributes['session.id'] === 'restart-root' && record.attributes['event.type'] === 'user/message'
              ? { ...record, body: { redacted: true } } : record
          })
        })
      }
      ctx = await load(false)
      expect(ctx.get('sessionNativeMonitor')).toBeUndefined()
      expect(reports).toEqual([])
      await ctx.fiber.dispose()
      ctx = await load(true)
      const backend = ctx.get('sessionNativeMonitor') as AutoEvalMonitorBackend | undefined
      if (backend === undefined) throw new Error('approved native monitor did not mount')
      if (stage === 'queued') {
        // Hold the live encoder while an already finished run must deliver its terminal event.
        const active = ctx.sessions.create(SessionId('active'))
        await using _active = await ctx.sessionPersistence.create(active.header)
        const finishing = ctx.sessions.create(SessionId('finishing'))
        await using _finishing = await ctx.sessionPersistence.create(finishing.header)
        await backend.begin(finishing, { runId: 'finished', triggerKind: 'sdk', traceUserId: 'qa' })
        await vi.waitFor(() => { expect(backend.status('finished')?.acceptedThrough).toBe(1) })
        const gate = Promise.withResolvers<boolean>()
        const entered = Promise.withResolvers<boolean>()
        const encode = Object.getOwnPropertyDescriptor(MonitorBatchEncoder.prototype, 'encode')?.value as MonitorBatchEncoder['encode']
        const live = new WeakSet<MonitorBatchEncoder>()
        const blocked = vi.spyOn(MonitorBatchEncoder.prototype, 'encode').mockImplementation(async function (
          this: MonitorBatchEncoder, entries, signal,
        ) {
          if (entries[0]?.run_id === 'active') {
            live.add(this)
            entered.resolve(true)
          }
          if (live.has(this)) await gate.promise
          return encode.call(this, entries, signal)
        })
        try {
          await backend.begin(active, { runId: 'active', triggerKind: 'sdk', traceUserId: 'qa' })
          await entered.promise
          await backend.finish('finished', 'succeeded')
          await vi.waitFor(() => { expect(backend.status('finished')?.phase).toBe('closed') })
          expect(backend.status('active')?.acceptedThrough).toBe(0)
          expect(reports).toMatchObject([{ run_id: 'finished', delivery_seq: 1 }, { run_id: 'finished', delivery_seq: 2, final: true }])
        } finally {
          gate.resolve(true)
          blocked.mockRestore()
        }
        await backend.finish('active', 'succeeded')
        await vi.waitFor(() => { expect(backend.status('active')?.phase).toBe('closed') })
        reports.length = 0
        queries = 0
      }
      const session = ctx.sessions.create(SessionId('root'))
      await using _writer = await ctx.sessionPersistence.create(session.header)
      const injectEarlyEvent = ctx.on('session/event', (source, event) => {
        if (source === session && event.type === 'monitor/run-intent') {
          queueMicrotask(() => { session.append('turn/start', { turn: 1 }) })
        }
      })
      await backend.begin(session, { runId: 'fixture-run', triggerKind: 'manual', traceUserId: 'qa-group' })
      const capture = backend.captureSummaryRequest(session, {
        provider: 'fixture-provider', model: 'fixture-model', messages: [],
      })
      if (stage === 'queued') expect(capture).toBeTypeOf('function')
      else expect(capture).toBeUndefined()
      injectEarlyEvent()
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await backend.finish('fixture-run', 'succeeded')
      await vi.waitFor(() => { expect(backend.status('fixture-run')?.phase).toBe('closed') })
      expect(reports).toMatchObject([
        { delivery_seq: 1, event: { type: 'run/start', data: { deployment: {
          instanceId: 'fixture-runtime', sourceCommit: 'unverified', worktreeState: 'unknown', artifactDigest: 'unverified',
        } } } }, { delivery_seq: 2, event: { type: 'turn/start' } },
        { delivery_seq: 3, event: { type: 'turn/end' } }, { delivery_seq: 4, event: { type: 'run/end' } },
      ])
      expect(reports.every(item => typeof item === 'object' && item !== null
        && (!('trace_scope' in item) || item.trace_scope === undefined || item.trace_scope === null))).toBe(true)
      expect(reports.every(item => typeof item === 'object' && item !== null && !('previous_run_id' in item))).toBe(true)
      expect(queries).toBe(1)

      const missingSource = stage === 'before-source-enqueue' || stage === 'before-first-source'
      const boundTurn = missingSource || stage === 'before-checkpoint'
      acceptingReports = missingSource
      let originalTerminal: MonitorSourceEnvelope | undefined
      let terminalTime: number | undefined
      const expectedThrough = boundTurn ? 5 : 4
      {
        const pending = ctx.sessions.create(SessionId('restart-root'))
        await using _pendingLog = await ctx.sessionPersistence.create(pending.header)
        const identity = { runId: 'restart-run', triggerKind: 'manual' as const, traceUserId: 'qa-group', traceScope: 'session' as const }
        if (boundTurn) {
          const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'fixture' }] })
          await backend.trackTurn(pending, identity, String(message.id))
          if (missingSource) await vi.waitFor(() => { expect(backend.status('restart-run')?.acceptedThrough).toBe(1) })
          if (stage !== 'before-first-source') {
            pending.append('turn/start', { turn: 1 })
            if (missingSource) await vi.waitFor(() => { expect(backend.status('restart-run')?.acceptedThrough).toBe(2) })
          }
          const stop = vi.spyOn(backend, 'finish').mockRejectedValueOnce(new Error('interrupted before terminal checkpoint'))
          const enqueue = Object.getOwnPropertyDescriptor(DurableMonitorOutbox.prototype, 'enqueueBatch')?.value as DurableMonitorOutbox['enqueueBatch']
          const failedType = stage === 'before-first-source' ? 'turn/start' : 'user/message'
          const matches = (event: MonitorSourceEnvelope) => event.run_id === 'restart-run'
            && typeof event.event === 'object' && event.event !== null && 'type' in event.event && event.event.type === failedType
          const skip = vi.spyOn(DurableMonitorOutbox.prototype, 'enqueueBatch').mockImplementation(function (this: DurableMonitorOutbox, batch, relieve) {
            if (missingSource && batch.some(matches)) return Promise.reject(new Error('interrupted before source enqueue'))
            return enqueue.call(this, batch, relieve)
          })
          try {
            if (stage === 'before-first-source') pending.append('turn/start', { turn: 1 })
            pending.append('user/message', message, { surfaceOp: 'append' })
            terminalTime = pending.append('turn/end', { turn: 1, reason: { kind: 'completed' } }).time
            await ctx.sessions.flush(pending)
            await vi.waitFor(() => { expect(stop).toHaveBeenCalledWith('restart-run', 'succeeded') })
            if (missingSource) {
              await vi.waitFor(() => {
                expect(skip.mock.calls.some(([batch, relieve]) => batch.some(matches) && typeof relieve === 'function')).toBe(true)
              })
            } else {
              await vi.waitFor(() => { expect(backend.status('restart-run')?.pending).toBe(4) })
            }
          } finally {
            skip.mockRestore()
            stop.mockRestore()
          }
        } else {
          await backend.begin(pending, identity)
          pending.append('turn/start', { turn: 1 })
          pending.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        }
        if (stage === 'before-enqueue') {
          const enqueue = Object.getOwnPropertyDescriptor(DurableMonitorOutbox.prototype, 'enqueue')?.value as DurableMonitorOutbox['enqueue']
          const stop = vi.spyOn(DurableMonitorOutbox.prototype, 'enqueue').mockImplementation(function (this: DurableMonitorOutbox, event) {
            if (event.run_id === 'restart-run' && event.final) {
              originalTerminal = event
              return Promise.reject(new Error('interrupted before terminal enqueue'))
            }
            return enqueue.call(this, event)
          })
          try {
            await expect(backend.finish('restart-run', 'succeeded')).rejects.toThrow('interrupted before terminal enqueue')
            expect(originalTerminal).toBeDefined()
          } finally {
            stop.mockRestore()
          }
        } else if (stage === 'queued' || stage === 'oversized-log') {
          await backend.finish('restart-run', 'succeeded')
        }
        if (missingSource) {
          expect(backend.status('restart-run')).toMatchObject({ acceptedThrough: stage === 'before-first-source' ? 1 : 2, pending: 0 })
          pending.append('turn/start', { turn: 2 })
          pending.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
          await ctx.sessions.flush(pending)
        } else {
          await vi.waitFor(() => { expect(backend.status('restart-run')?.phase).toBe('degraded') })
        }
      }
      const recoverySize = stage === 'oversized-log'
        ? (await ctx.sessionPersistence.stat(SessionId('restart-root')))?.sizeBytes
        : undefined
      await ctx.fiber.dispose()
      acceptingReports = true
      if (stage === 'oversized-log') {
        if (recoverySize === undefined || recoverySize < 2) throw new Error('missing persisted fixture size')
        const stat = vi.spyOn(JsonlSessionPersistence.prototype, 'stat')
        const open = vi.spyOn(JsonlSessionPersistence.prototype, 'open')
        try {
          ctx = await load(true, recoverySize - 1)
          await vi.waitFor(() => { expect(stat).toHaveBeenCalledWith(SessionId('restart-root')) })
          await ctx.fiber.dispose()
          expect(open).not.toHaveBeenCalledWith(SessionId('restart-root'), 'read')
          expect(reports).not.toContainEqual(expect.objectContaining({ run_id: 'restart-run' }))
        } finally {
          stat.mockRestore()
          open.mockRestore()
        }
      }
      ctx = await load(true, recoverySize)
      const recovered = ctx.get('sessionNativeMonitor') as AutoEvalMonitorBackend | undefined
      await vi.waitFor(() => { expect(recovered?.status('restart-run')).toMatchObject({ phase: 'closed', acceptedThrough: expectedThrough }) })
      expect(ctx.sessions.list()).toEqual([])
      const restartedReports = reports.filter(item => typeof item === 'object' && item !== null && 'run_id' in item && item.run_id === 'restart-run')
      expect(restartedReports).toMatchObject(Array.from({ length: expectedThrough }, (_, i) => ({
        root_session_id: 'restart-root', trace_scope: 'session', previous_run_id: null, delivery_seq: i + 1,
      })))
      if (boundTurn) expect(restartedReports[2]).toMatchObject({ event: { type: 'user/message', data: { redacted: true } } })
      if (originalTerminal !== undefined) expect(restartedReports.at(-1)).toEqual({ ...originalTerminal, delivery_seq: expectedThrough })
      if (terminalTime !== undefined) expect(restartedReports.at(-1)).toMatchObject({ final: true, event: {
        type: 'run/end', time: terminalTime, data: { status: 'succeeded' },
      } })

      const overflow = ctx.sessions.create(SessionId('overflow-root'))
      await using _overflowLog = await ctx.sessionPersistence.create(overflow.header)
      const injectOverflow = ctx.on('session/event', (source, event) => {
        if (source !== overflow || event.type !== 'monitor/run-intent') return
        queueMicrotask(() => {
          for (let turn = 1; turn <= 5; turn += 1) {
            overflow.append('turn/start', { turn })
            overflow.append('turn/end', { turn, reason: { kind: 'completed' } })
          }
        })
      })
      if (recovered === undefined) throw new Error('native monitor did not mount after restart')
      await expect(recovered.begin(overflow, { runId: 'overflow-run', triggerKind: 'manual', traceUserId: 'qa-group' }))
        .rejects.toThrow(/handoff limit/)
      injectOverflow()
      expect(reports.some(item => typeof item === 'object' && item !== null && 'run_id' in item && item.run_id === 'overflow-run')).toBe(false)
    } finally {
      vi.unstubAllEnvs()
      await ctx?.fiber.dispose()
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
      await rm(root, { recursive: true, force: true })
    }
  })
