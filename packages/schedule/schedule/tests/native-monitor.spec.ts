import { expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createEveryScheduleRecord, ScheduleId } from '../src/index.ts'
import { ScheduleRuntime } from '../src/runtime.ts'
import type { ScheduleTask } from '../src/storage.ts'
import { agentFor, harness } from './harness.ts'

it.each([true, false])('starts monitor before scheduled delivery without repeating work (monitor available: %s)', async (available) => {
  const test = await harness()
  const agent = agentFor(test.ctx)
  const identity = vi.fn(async (
    _session: Agent['session'],
    _identity: { runId: string; triggerKind: string; traceUserId: string },
    _messageId: string,
  ) => {
    if (!available) throw new Error('fixture monitor unavailable')
  })
  test.ctx.provide('sessionNativeMonitor', { trackTurn: identity })
  const followup = vi.fn<Agent['followup']>()
  agent.followup = followup
  test.resolve.mockResolvedValue({ agent })
  const record = createEveryScheduleRecord(ScheduleId('native-monitor'), 'scheduled', 300, Date.now() - 300_000, 'scheduled')
  const tasks: ScheduleTask[] = [{ sessionId: SessionId('original'), record, status: 'active' }]
  const commit = Promise.withResolvers<undefined>()
  const runtime = new ScheduleRuntime(test.ctx, () => tasks, work => work(), async (task) => {
    tasks[0] = task
    commit.resolve(undefined)
  }, { days: 30, records: 200 })
  try {
    runtime.requestDrive()
    if (available) await commit.promise
    else {
      await vi.waitFor(() => { expect(identity).toHaveBeenCalledOnce() })
      await runtime.dispose()
      expect(followup).not.toHaveBeenCalled()
      expect(tasks[0]?.status).toBe('active')
      return
    }
    expect(followup).toHaveBeenCalledOnce()
    expect(identity).toHaveBeenCalledOnce()
    const registered = identity.mock.calls[0]
    expect(registered?.[0]).toBe(agent.session)
    expect(registered?.[1]).toMatchObject({ triggerKind: 'schedule', runId: String(followup.mock.calls[0]?.[0].id) })
    expect(registered?.[1].traceUserId).toMatch(/^\d{10}$/)
    expect(registered?.[2]).toBe(String(followup.mock.calls[0]?.[0].id))
    expect(identity.mock.invocationCallOrder[0]).toBeLessThan(followup.mock.invocationCallOrder[0] ?? 0)
  } finally {
    await runtime.dispose()
    await test.ctx.fiber.dispose()
  }
})
