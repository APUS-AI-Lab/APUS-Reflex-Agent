import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { expect, it, vi } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

it.each(['sdk', 'evaluation'] as const)('registers the %s prompt only under its declared native monitor identity', async (triggerKind) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-monitored-prompt-'))
  const ctx = new Context()
  let server: HarnessSdkJsonRpcServer | undefined
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    const adapter = new MockAdapter([textResponse('ok')])
    ctx.llm.registerAdapter(['recording'], adapter)
    server = new HarnessSdkJsonRpcServer(ctx, {
      request: async () => { throw new Error('unexpected host request') }, notify: () => {},
    })
    await server.initialize({ cwd: root, provider: 'recording', model: 'recording' })
    const prompt = { sessionId: 'root', contentBlocks: [{ type: 'text', text: 'current' }] }
    const monitorContext = { version: 1, runId: 'run-1', rootSessionId: 'root', triggerKind, traceUserId: 'qa',
      ...(triggerKind === 'evaluation' ? { evaluationId: 'eval-1', caseId: 'case-1', requestId: 'request-1', runUser: 'batch-user' } : {}),
    }
    for (const claimed of ['manual', 'schedule', 'condition']) {
      await expect(server.handleRequest('session/prompt', { ...prompt, monitorContext: { ...monitorContext, triggerKind: claimed } }))
        .rejects.toThrow(/invalid SDK monitor identity/)
    }
    await expect(server.handleRequest('session/prompt', { ...prompt, monitorContext: { ...monitorContext, triggerKind: 'evaluation', caseId: undefined } }))
      .rejects.toThrow(/evaluationId and caseId/)
    await expect(server.handleRequest('session/prompt', { ...prompt, monitorContext: { ...monitorContext, traceUserIdSource: 'unknown' } }))
      .rejects.toThrow(/attribution/)
    await expect(server.handleRequest('session/prompt', { ...prompt, monitorContext: { ...monitorContext, rootSessionId: 'other' } }))
      .rejects.toThrow(/rootSessionId/)
    await expect(server.handleRequest('session/prompt', { ...prompt, monitorContext }))
      .rejects.toThrow(/monitor.*not mounted/)
    expect(ctx.sessions.list()).toEqual([])
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    const trackTurn = vi.fn(async (_session: Session, identity: unknown, messageId: string) => {
      expect(adapter.requests).toEqual([])
      expect(identity).toEqual(monitorContext)
      expect(messageId).not.toBe('run-1')
      entered.resolve(undefined)
      await proceed.promise
    })
    ctx.provide('sessionNativeMonitor', { trackTurn, finish: async () => {} })
    const response = server.handleRequest('session/prompt', { ...prompt, monitorContext })
    try {
      await entered.promise
      await expect(server.handleRequest('session/prompt', prompt)).rejects.toThrow(/cannot overlap/)
    } finally {
      proceed.resolve(undefined)
    }
    const receipt = await response
    expect(receipt).toMatchObject({ messageId: trackTurn.mock.calls[0]?.[2] })
    expect(trackTurn).toHaveBeenCalledOnce()
  } finally {
    await server?.shutdown()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
