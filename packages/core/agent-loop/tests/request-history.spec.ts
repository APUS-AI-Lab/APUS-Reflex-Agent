import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import * as sessionApi from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MockAdapter, textResponse } from './mock-adapter.ts'

describe('request history seam', () => {
  it('uses an explicitly mounted native provider without changing request messages', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, { agents: [] })
      const Provider = sessionApi.NativeRequestHistory
      expect(Provider).toBeDefined()
      const provider = new Provider(ctx)
      const project = vi.spyOn(provider, 'project')
      ctx.llm.registerAdapter(['mock'], new MockAdapter([textResponse('done')]))
      const agent = await ctx.agentLoop.create(SessionId('native-request-history'), {
        provider: 'mock', model: 'mock',
      })
      const requests: string[][] = []
      ctx.on('llm/stream', (request, next) => {
        requests.push(request.messages.flatMap(message => message.content.flatMap(
          block => block.type === 'text' ? [block.text] : [],
        )))
        return next()
      })

      agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'current query' }], source: { kind: 'user' },
      }))
      await agent.whenIdle()

      expect(project).toHaveBeenCalledOnce()
      expect(requests.at(-1)?.some(text => text.includes('current query'))).toBe(true)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
