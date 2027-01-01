import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import ApprovalService, { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { SessionRunContextRegistry } from '../../../session/session-telemetry/src/index.ts'
import Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import Monitor from '@deepseek-ai/dsh-session-telemetry-autoeval'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { expect, it, vi } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as askUser from '../../../interaction/tool-ask-user/src/index.ts'
import UserQuestions from '../../../interaction/user-questions/src/index.ts'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

it('refuses evaluation approvals before dispatch and restores the interactive policy after withdrawal', async () => {
  const ctx = new Context()
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(ApprovalService, { policy: 'ask' })
    const runs = new SessionRunContextRegistry()
    ctx.provide('sessionRunContext', runs)
    ctx.llm.registerAdapter(['recording'], new MockAdapter([]))
    const agent = await ctx.agentLoop.create(SessionId('policy-test'), { provider: 'recording', model: 'recording' })
    const { session } = agent
    session.append('turn/start', { turn: 1 })
    setApprovalPolicy(session, 'ask')
    const answerer = vi.fn(async () => 'allowed-once' as const)
    ctx.on('approval/request', answerer, { prepend: true })
    const withdraw = runs.assign(session, { runId: 'test-run', triggerKind: 'evaluation' })
    await expect(ctx.approval.request({ agent, toolName: 'example' })).resolves.toBe('rejected')
    expect(answerer.mock.calls.length).toBe(0)
    expect(session.snapshotEvents().slice(-2)).toMatchObject([
      { type: 'approval/asked' }, { type: 'approval/decided', data: { outcome: 'rejected', decisionPath: 'session-policy' } },
    ])
    expect(ctx.approval.overrideOf(session)).toBe('ask')
    withdraw()
    await expect(ctx.approval.request({ agent, toolName: 'example' })).resolves.toBe('allowed-once')
    expect(answerer.mock.calls.length).toBe(1)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  } finally { await ctx.fiber.dispose() }
})

it.each([false, true])('continues an evaluation without a human answer (replay: %s)', async (replay) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-unattended-'))
  const ctx = new Context()
  const storage = new JsonStorageBackend(join(root, 'outbox'))
  let sdk: HarnessSdkJsonRpcServer | undefined
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Jsonl, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(UserQuestions)
    await ctx.plugin(askUser)
    await ctx.plugin(Monitor, {
      kv: storage.kv, limits: { maxBytes: 1024 * 1024, batchItems: 32 }, pendingHandoffs: 128,
      send: async batch => ({ status: 'accepted', durable: true, count: batch.length }),
    })
    const answerer = vi.fn(async () => ({ answers: [{ id: 'q', selected: ['human answer'] }] }))
    ctx.on('user-questions/request', answerer, { prepend: true })
    const ask = () => toolCallResponse('call-1', 'ask_user_question', { questions: [{ id: 'q', question: 'Which day?' }] })
    const adapter = new MockAdapter([ask(), textResponse('No date is known.'), ask(), textResponse('Thanks.')])
    ctx.llm.registerAdapter(['recording'], adapter)
    sdk = new HarnessSdkJsonRpcServer(ctx, { request: async () => { throw new Error('unexpected request') }, notify: () => {} },
      { debugHistoryReplay: true, approvalPolicy: 'never' })
    await sdk.initialize({ cwd: root, provider: 'recording', model: 'recording' })
    const sessionId = 'eval-root'
    const monitorContext = { version: 1, runId: 'unattended-run', rootSessionId: sessionId, triggerKind: 'evaluation',
      traceUserId: 'fixture', evaluationId: 'test-evaluation', caseId: 'case-1', requestId: 'request-1' }
    if (replay) {
      const receipt = await sdk.handleRequest('debug/session/replay-history', {
        sessionId, replayId: 'replay-1', monitorContext,
        historyMessages: [{ role: 'user', content: 'Previous question' }, { role: 'assistant', content: 'Previous answer' }],
      })
      expect(receipt).toMatchObject({ canPrompt: true })
    }
    const contentBlocks = [{ type: 'text', text: 'What date?' }]
    await sdk.handleRequest('session/prompt', { sessionId, contentBlocks, monitorContext })
    const rootAgent = ctx.agents.get(SessionId(sessionId))!
    await rootAgent.whenIdle()
    expect(answerer.mock.calls.length).toBe(0)
    expect(adapter.requests).toHaveLength(2)
    const events = rootAgent.session.snapshotEvents()
    expect(events.filter(e => e.type === 'user-question/answered')).toHaveLength(0)
    expect(events.find(e => e.type === 'tool/result')).toMatchObject({ data: { message: { isError: true } } })
    expect(JSON.stringify(adapter.requests[1]?.messages)).toContain('No human input is available')
    expect(events.findLast(e => e.type === 'turn/end')).toMatchObject({ data: { reason: { kind: 'completed' } } })
    // The same host must still dispatch an ordinary interactive question, even under approvalPolicy: 'never'.
    await sdk.handleRequest('session/prompt', { sessionId: 'interactive-root', contentBlocks })
    await ctx.agents.get(SessionId('interactive-root'))!.whenIdle()
    expect(answerer).toHaveBeenCalledOnce()
    expect(JSON.stringify(adapter.requests[3]?.messages)).toContain('human answer')
  } finally {
    await sdk?.shutdown()
    await ctx.fiber.dispose()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})
