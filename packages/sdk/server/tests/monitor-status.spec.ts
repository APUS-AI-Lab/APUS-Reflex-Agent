import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { expect, it } from 'vitest'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

it('reads native monitoring state without starting another Session or advertising ownership support', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-monitor-status-'))
  const ctx = new Context()
  let server: HarnessSdkJsonRpcServer | undefined
  try {
    await mountAgentLoopTestDependencies(ctx)
    const adapter = new MockAdapter([])
    ctx.llm.registerAdapter(['recording'], adapter)
    const unmount = ctx.provide('sessionNativeMonitor', {
      statusForSession: (sessionId: string, runId: string) => sessionId === 'root' && runId === 'run-1'
        ? { phase: 'stored', acceptedThrough: 4, pending: 0, storedThrough: 4, traceId: 'trace-1' } : undefined,
    })
    server = new HarnessSdkJsonRpcServer(ctx, {
      request: async () => { throw new Error('unexpected SDK host request') }, notify: () => {},
    })
    const initialized = await server.initialize({ cwd: root, provider: 'recording', model: 'recording' })
    expect(initialized.capabilities ?? []).not.toContain('session-monitor-v1')
    expect(await server.handleRequest('session/monitor-status', { sessionId: 'root', runId: 'run-1' })).toEqual({
      sessionId: 'root', runId: 'run-1', phase: 'stored', acceptedThrough: 4, pending: 0, storedThrough: 4, traceId: 'trace-1',
    })
    await expect(server.handleRequest('session/monitor-status', { sessionId: 'sibling', runId: 'run-1' }))
      .rejects.toThrow(/does not belong/)
    await expect(server.handleRequest('session/monitor-status', { sessionId: 'root', runId: '' })).rejects.toThrow(/runId/)
    unmount()
    await expect(server.handleRequest('session/monitor-status', { sessionId: 'root', runId: 'run-1' })).rejects.toThrow(/not mounted/)
    expect(ctx.sessions.list()).toEqual([])
    expect(adapter.requests).toEqual([])
  } finally {
    await server?.shutdown()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
