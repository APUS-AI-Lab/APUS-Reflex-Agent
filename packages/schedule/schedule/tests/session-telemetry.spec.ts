import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import AutoEvalMonitorBackend from '@deepseek-ai/dsh-session-telemetry-autoeval'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { createEveryScheduleRecord, ScheduleId } from '../src/index.ts'
import { ScheduleRuntime } from '../src/runtime.ts'
import type { ScheduleTask } from '../src/storage.ts'
import { agentFor } from './harness.ts'

it('sends one actual schedule delivery through native capture and its durable queue', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-schedule-native-monitor-'))
  const store = new JsonStorageBackend(join(root, 'outbox'))
  const reports: { readonly run_id: string; readonly event: unknown; readonly trigger_kind?: unknown }[] = []
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'log'), compression: 'none' })
  await ctx.plugin(AutoEvalMonitorBackend, {
    kv: store.kv, limits: { maxBytes: 32768, batchItems: 8 }, pendingHandoffs: 8,
    send: async (batch) => {
      reports.push(...batch.map(item => ({ run_id: item.run_id, event: item.event, trigger_kind: item.trigger_kind })))
      return { status: 'accepted', durable: true, count: batch.length }
    },
  })
  const agent = agentFor(ctx)
  const backend = ctx.get('sessionTelemetry') as AutoEvalMonitorBackend
  const delivery = Promise.withResolvers<undefined>()
  const followup = vi.fn<Agent['followup']>((message) => {
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('user/message', message, { surfaceOp: 'append' })
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  })
  agent.followup = followup
  ctx.provide('sessionController', { resolveAgent: async () => ({ agent }) } as never)
  const record = createEveryScheduleRecord(ScheduleId('monitored'), 'scheduled work', 300, Date.now() - 300_000, 'scheduled work')
  const tasks: ScheduleTask[] = [{ sessionId: SessionId('original'), record, status: 'active' }]
  const runtime = new ScheduleRuntime(ctx, () => tasks, work => work(), async (task) => {
    tasks[0] = task
    delivery.resolve(undefined)
  }, { days: 30, records: 200 })
  try {
    await using _writer = await ctx.sessionPersistence.create(agent.session.header)
    runtime.requestDrive()
    await delivery.promise
    expect(followup).toHaveBeenCalledOnce()
    const runId = String(followup.mock.calls[0]?.[0].id)
    await vi.waitFor(() => { expect(backend.status(runId)?.pending).toBe(5) })
    expect(await backend.deliverNext(runId, new AbortController().signal)).toBe(true)
    expect(new Set(reports.map(report => report.run_id))).toEqual(new Set([runId]))
    expect(new Set(reports.map(report => report.trigger_kind))).toEqual(new Set(['schedule']))
    expect(reports.map(report => report.event)).toMatchObject([
      { type: 'run/start' }, { type: 'turn/start' }, { type: 'user/message' },
      { type: 'turn/end' }, { type: 'run/end', data: { status: 'succeeded' } },
    ])
  } finally {
    await runtime.dispose()
    await ctx.fiber.dispose()
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
})
