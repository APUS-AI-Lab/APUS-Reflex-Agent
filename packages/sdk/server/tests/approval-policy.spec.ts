import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { expect, it } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'
import type { ApprovalPolicy } from '@deepseek-ai/dsh-user-approval'

function approvalOverrides(session: { snapshotEvents(): readonly { type: string; data: unknown }[] }): unknown[] {
  return session.snapshotEvents().filter(event => event.type === 'approval/policy').map(event => (event.data as { policy: string }).policy)
}

it('writes the deployment approval override when the SDK server creates its session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-approval-create-'))
  const ctx = new Context()
  let server: HarnessSdkJsonRpcServer | undefined
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.llm.registerAdapter(['recording'], new MockAdapter([textResponse('ok')]))
    server = new HarnessSdkJsonRpcServer(ctx, {
      request: async () => { throw new Error('unexpected host request') }, notify: () => {},
    }, { approvalPolicy: 'never' satisfies ApprovalPolicy })
    await server.initialize({ cwd: root, provider: 'recording', model: 'recording' })
    await server.handleRequest('session/open-native-history', {
      sessionId: 'root',
      historyMessages: [{ role: 'user', content: 'history' }, { role: 'assistant', content: 'done' }],
    })
    const agent = ctx.sessions.list().find(entry => String(entry.id) === 'root')
    expect(agent).toBeDefined()
    expect(approvalOverrides(agent as unknown as { snapshotEvents(): readonly { type: string; data: unknown }[] })).toEqual(['never'])
  } finally {
    await server?.shutdown()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('does not override the session policy when the deployment names none', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-approval-default-'))
  const ctx = new Context()
  let server: HarnessSdkJsonRpcServer | undefined
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.llm.registerAdapter(['recording'], new MockAdapter([textResponse('ok')]))
    server = new HarnessSdkJsonRpcServer(ctx, {
      request: async () => { throw new Error('unexpected host request') }, notify: () => {},
    })
    await server.initialize({ cwd: root, provider: 'recording', model: 'recording' })
    await server.handleRequest('session/open-native-history', {
      sessionId: 'root',
      historyMessages: [{ role: 'user', content: 'history' }, { role: 'assistant', content: 'done' }],
    })
    const agent = ctx.sessions.list().find(entry => String(entry.id) === 'root')
    expect(agent).toBeDefined()
    expect(approvalOverrides(agent as unknown as { snapshotEvents(): readonly { type: string; data: unknown }[] })).toEqual([])
  } finally {
    await server?.shutdown()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it('re-applies the override when a restarted SDK server resumes the session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sdk-approval-resume-'))
  const ctx = new Context()
  let first: HarnessSdkJsonRpcServer | undefined
  let second: HarnessSdkJsonRpcServer | undefined
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    const adapter = new MockAdapter([textResponse('ok'), textResponse('ok')])
    ctx.llm.registerAdapter(['recording'], adapter)
    first = new HarnessSdkJsonRpcServer(ctx, {
      request: async () => { throw new Error('unexpected host request') }, notify: () => {},
    })
    await first.initialize({ cwd: root, provider: 'recording', model: 'recording' })
    await first.handleRequest('session/open-native-history', {
      sessionId: 'root',
      historyMessages: [{ role: 'user', content: 'history' }, { role: 'assistant', content: 'done' }],
    })
    const agent = ctx.sessions.list().find(entry => String(entry.id) === 'root')
    expect(approvalOverrides(agent as unknown as { snapshotEvents(): readonly { type: string; data: unknown }[] })).toEqual([])
    await first.shutdown()
    second = new HarnessSdkJsonRpcServer(ctx, {
      request: async () => { throw new Error('unexpected host request') }, notify: () => {},
    }, { approvalPolicy: 'never' satisfies ApprovalPolicy })
    await second.initialize({ cwd: root, provider: 'recording', model: 'recording' })
    await second.handleRequest('session/prompt', {
      sessionId: 'root',
      contentBlocks: [{ type: 'text', text: 'current question' }],
    })
    const resumed = ctx.sessions.list().find(entry => String(entry.id) === 'root')
    expect(resumed).toBeDefined()
    expect(approvalOverrides(resumed as unknown as { snapshotEvents(): readonly { type: string; data: unknown }[] })).toEqual(['never'])
  } finally {
    await second?.shutdown()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
