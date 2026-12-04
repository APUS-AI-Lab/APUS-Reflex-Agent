import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { NewMemoryRecord } from '@deepseek-ai/dsh-continuum'
import type { Agent, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

const history = [
  { role: 'user' as const, content: 'My brother is 28.' },
  { role: 'assistant' as const, content: 'I will remember that.' },
]
const prompt = [{ type: 'text' as const, text: 'How old is my brother?' }]
const servers: HarnessSdkJsonRpcServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.shutdown()))
})

function setup(withMemory: boolean) {
  const agents = new Map<string, Agent>()
  const written: NewMemoryRecord[] = []
  const memory = {
    state: () => ({ enabled: true, mode: 'active' }),
    create: (_agent: Agent, record: NewMemoryRecord) => {
      written.push(record)
      // Mirror Continuum's synchronous observe(): queued then immediately applied.
      _agent.session.append('continuum/memory-index-queued', {
        recordId: record.id, pendingRecords: 0, revision: 1,
      })
      _agent.session.append('continuum/memory-index-rebuilt', {
        scope: 'bounded', indexedRecords: 1, pendingRecords: 0, consumed: 1,
        appliedRecords: [{ recordId: record.id, revision: 1, terms: [] }],
        startedAt: 1, endedAt: 1,
      })
      return record
    },
    whenSettled: vi.fn(async () => {}),
  }
  const create = vi.fn(async (options: CreateAgentOptions) => {
    const session = Session.create(options.sessionId, options.seed)
    const agent = Object.assign({} as Agent, {
      id: options.sessionId,
      session,
      followup: (_message: unknown) => {},
      whenIdle: async () => {},
    })
    agents.set(String(options.sessionId), agent)
    return { agent, dispose: async () => {} }
  })
  const ctx = new Context()
  ctx.provide('agents', { create, get: (id: SessionId) => agents.get(String(id)) })
  if (withMemory) ctx.provide('continuumMemory', memory)
  const server = new HarnessSdkJsonRpcServer(ctx, {
    request: async () => { throw new Error('unexpected host request') },
    notify: () => {},
  })
  Object.assign(server, { initialized: true })
  servers.push(server)
  return { create, written, agents, server }
}

describe('SDK history admission', () => {
  it('uses a native Session seed when Continuum is absent', async () => {
    const state = setup(false)
    const { create, agents, server } = state
    await server.prompt({ sessionId: 'control', contentBlocks: prompt, historyMessages: history })
    const options = create.mock.calls[0]?.[0]
    expect(options?.seed?.length).toBeGreaterThan(0)
    const text = agents.get('control')!.session.deriveMessages().flatMap(message => message.content)
      .map(block => block.type === 'text' ? block.text : '').join('\n')
    expect(text).toContain('My brother is 28.')
    expect(text).toContain('I will remember that.')
  })

  it('rejects the superseded history field at the JSON-RPC request boundary', async () => {
    const { create, server } = setup(false)
    await expect(server.handleRequest('session/prompt', {
      sessionId: 'legacy-wire-history',
      contentBlocks: prompt,
      history,
    })).rejects.toThrow(/historyMessages/)
    expect(create).not.toHaveBeenCalled()
  })
})
