import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LlmRuntime, { createUserMessage, LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { LlmFailure, ResolvedRetryPolicy, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

async function harness(adapter: MockAdapter, partialStreamRetries?: number): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [], ...partialStreamRetries === undefined ? {} : { partialStreamRetries } })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function fail(message: string, code: string): () => never {
  return () => {
    throw new LlmError(message, code)
  }
}

describe('agent/request-error', () => {
  it('does not offer middleware failures to request recovery', async () => {
    const adapter = new MockAdapter([textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('request-error-narrow'), { provider: 'mock', model: 'mock' })
    let recoveries = 0
    ctx.on('agent/request', () => {
      throw new LlmError('middleware failed', 'MIDDLEWARE')
    })
    ctx.on('agent/request-error', async () => {
      recoveries += 1
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(recoveries).toBe(0)
    expect(adapter.requests).toHaveLength(0)
  })

  it('lets each failed request return a retry action before its turn closes', async () => {
    const adapter = new MockAdapter([
      fail('busy', 'RATE_LIMIT'),
      fail('unavailable', 'SERVICE_UNAVAILABLE'),
      textResponse('ok'),
    ])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('request-error-retry'), { provider: 'mock', model: 'mock' })
    const seen: {
      turn: number
      step: number
      failure: LlmFailure
      retryPolicy: ResolvedRetryPolicy | undefined
    }[] = []
    const statuses: string[] = []
    ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent) statuses.push(status)
    })
    ctx.on('agent/request-error', async ({ agent: subject, turn, step, failure, retryPolicy }) => {
      expect(subject).toBe(agent)
      seen.push({ turn, step, failure, retryPolicy })
      return { kind: 'retry' }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(seen.map(item => ({
      turn: item.turn,
      step: item.step,
      code: item.failure.code,
    }))).toEqual([
      {
        turn: 1,
        step: 1,
        code: 'RATE_LIMIT',
      },
      {
        turn: 1,
        step: 1,
        code: 'SERVICE_UNAVAILABLE',
      },
    ])
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(seen.map(item => item.retryPolicy)).toEqual([
      expect.objectContaining({ mode: 'normal' }),
      expect.objectContaining({ mode: 'normal' }),
    ])
    expect(statuses).toEqual(['running', 'idle'])
    expect(agent.session.snapshotEvents().flatMap(event =>
      event.type === 'request/header' ? [event.data.reason] : [])).toEqual(['initial'])
  })

  it.each(['text-delta', 'reasoning-delta'] as const)(
    'retains a %s prefix after a timeout without retrying the request', async (type) => {
      const failure: LlmFailure = { code: 'TIMEOUT', message: 'response stream timed out' }
      const partial: StreamChunk[] = [
        { type: 'block-start', index: 0, blockType: type === 'text-delta' ? 'text' : 'reasoning' },
        { type, index: 0, text: 'partial output' },
        { type: 'finish', reason: { kind: 'error', failure } },
      ]
      const adapter = new MockAdapter([partial, textResponse('must not restart')])
      const ctx = await harness(adapter)
      const agent = await ctx.agentLoop.create(SessionId('request-error-partial-timeout'), { provider: 'mock', model: 'mock' })
      ctx.on('agent/request-error', async () => ({ kind: 'retry' as const }))

      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      await agent.whenIdle()

      expect(adapter.requests).toHaveLength(1)
      const events = agent.session.snapshotEvents()
      const attempt = events.find(event => event.type === 'assistant/attempt')
      expect(attempt?.type === 'assistant/attempt' && JSON.stringify(attempt.data.stream)).toContain('partial output')
      expect(events.some(event => event.type === 'assistant/message')).toBe(false)
      expect(events.find(event => event.type === 'turn/end')).toMatchObject({
        data: { reason: { kind: 'error', error: failure } },
      })
    },
  )

  it('does not restart or execute a partial tool call after the stream disconnects', async () => {
    const failed: StreamChunk[] = [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: ToolCallId('unfinished'), name: 'echo', argumentsDelta: '{' },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'stream disconnected' } } },
    ]
    const adapter = new MockAdapter([failed, textResponse('must not restart')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('request-error-partial-tool'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/request-error', async () => ({ kind: 'retry' as const }))

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    const events = agent.session.snapshotEvents()
    expect(events.some(event => event.type === 'tool/call')).toBe(false)
    expect(events.find(event => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'error', error: { code: 'TRANSPORT' } } },
    })
  })

  it('recovers an interrupted generation without committing partial output or dispatching unfinished calls', async () => {
    const adapter = new MockAdapter([toolCallResponse('once', 'echo', {}), [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'not a completed message' },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'deadline' } } },
    ], [
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: ToolCallId('pending'), name: 'echo', argumentsDelta: '{' },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'disconnected' } } },
    ], textResponse('recovered')])
    const ctx = await harness(adapter, 2)
    let executions = 0
    ctx.tools.register(defineContentToolFixture({
      name: 'echo', description: 'Record the completed step', parameters: {},
      async execute() {
        executions++
        return [{ type: 'text', text: 'done' }]
      },
    }))
    const agent = await ctx.agentLoop.create(SessionId('recover-partial'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/request-error', async () => ({ kind: 'retry' as const }))
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(4)
    expect(adapter.requests[3]?.messages).toEqual(adapter.requests[1]?.messages)
    expect(executions).toBe(1)
    const events = agent.session.snapshotEvents()
    expect(events.filter(e => e.type === 'assistant/attempt')).toHaveLength(2)
    expect(events.filter(e => e.type === 'assistant/message')).toHaveLength(2)
    expect(events.filter(e => e.type === 'user/message')).toHaveLength(1)
    expect(events.filter(e => e.type === 'tool/call')).toHaveLength(1)
    expect(events.find(e => e.type === 'turn/end')).toMatchObject({ data: { reason: { kind: 'completed' } } })
  })

  it.each([1, 2])('stops at the configured partial retry limit of %i', async (limit) => {
    const failed: StreamChunk[] = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'incomplete' },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'deadline' } } },
    ]
    const adapter = new MockAdapter([failed, failed, failed, textResponse('over budget')])
    const ctx = await harness(adapter, limit)
    const agent = await ctx.agentLoop.create(SessionId('partial-limit'), { provider: 'mock', model: 'mock' })
    let recoveries = 0
    ctx.on('agent/request-error', async () => {
      recoveries++
      return { kind: 'retry' }
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(recoveries).toBe(limit)
    expect(adapter.requests).toHaveLength(limit + 1)
    const events = agent.session.snapshotEvents()
    expect(events.filter(e => e.type === 'assistant/attempt')).toHaveLength(limit + 1)
    expect(events.some(e => e.type === 'assistant/message')).toBe(false)
    expect(events.find(e => e.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'error', error: { code: 'TIMEOUT' } } },
    })
  })

  it('retries a timeout before any output has arrived', async () => {
    const failed: StreamChunk[] = [
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 0 } },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'response stream timed out' } } },
    ]
    const adapter = new MockAdapter([failed, textResponse('recovered')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('request-error-empty-timeout'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/request-error', async () => ({ kind: 'retry' as const }))

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(2)
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'completed' } },
    })
  })

  it('lets cancellation win over a retry action', async () => {
    const adapter = new MockAdapter([fail('busy', 'RATE_LIMIT'), textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('request-error-cancel'), { provider: 'mock', model: 'mock' })
    ctx.on('agent/request-error', async ({ agent: subject }) => {
      subject.cancel({ kind: 'user' })
      return { kind: 'retry' }
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })
  })

  it('does not retry when the recovery listener fails before returning its action', async () => {
    const adapter = new MockAdapter([fail('busy', 'RATE_LIMIT'), textResponse('unused')])
    const ctx = await harness(adapter)
    const agent = await ctx.agentLoop.create(SessionId('request-error-recovery-failed'), {
      provider: 'mock',
      model: 'mock',
    })
    ctx.on('agent/request-error', async () => {
      throw new Error('recovery failed')
    })

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    expect(adapter.requests).toHaveLength(1)
    expect(agent.session.snapshotEvents().filter(event => event.type === 'turn/start')).toHaveLength(1)
    expect(agent.session.snapshotEvents().find(event => event.type === 'turn/end')).toMatchObject({
      type: 'turn/end',
      data: { reason: { kind: 'error' } },
    })
  })
})
