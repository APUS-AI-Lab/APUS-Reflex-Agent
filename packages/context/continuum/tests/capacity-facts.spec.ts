/**
 * P1 anti-cases: capacity is never claimed as verified when the route's context window is unknown.
 *
 * The projection event must say, in a field a reader can check, whether the fit check ran against a known window
 * (`verified`), exceeded it (`exceeded`) or could not run (`unknown`). The provider request is never dispatched when a
 * known window is exceeded.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type RequestHistory, type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import Jev from '../../../experimental/apus-dsh-jev-plugin/src/index.ts'
import ContinuumMemory from '../src/service.ts'

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())) })

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

async function start(id: string): Promise<{ ctx: Context; session: Session; history: RequestHistory }> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TokenMeter)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'jev-test' })
  await ctx.plugin(ContinuumMemory, {
    enabled: true, mode: 'active', admission: 'user-message', candidatePool: 'all', scopes: ['workspace'],
    historyRetainTokens: 1,
  })
  const history = ctx.get('requestHistory') as RequestHistory | undefined
  expect(history).toBeDefined()
  const session = ctx.sessions.create(SessionId(id))
  session.append('turn/start', { turn: 1 })
  session.append('user/message', user('current question'), { surfaceOp: 'append' })
  return { ctx, session, history: history! }
}

function request(): GenerateOptions {
  return { provider: 'mock', model: 'mock', messages: [user('current')], maxTokens: 10 }
}

describe('Continuum capacity facts', () => {
  it('records capacityStatus unknown when the route has no context window', async () => {
    const { session, history } = await start('capacity-unknown')
    history.project(session, session.deriveMessages(), { turn: 1, step: 2 })
    expect(() => { history.assertRequestFits(request(), undefined) }).not.toThrow()
    const projection = session.snapshotEvents().findLast(event => event.type === 'continuum/history-projection')
    expect(projection?.data).toMatchObject({ capacityStatus: 'unknown' })
  })

  it('does not claim verified capacity when the window is unknown', async () => {
    const { session, history } = await start('capacity-not-verified')
    history.project(session, session.deriveMessages(), { turn: 1, step: 2 })
    history.assertRequestFits(request(), undefined)
    const projection = session.snapshotEvents().findLast(event => event.type === 'continuum/history-projection')
    expect(projection?.data.capacityStatus).not.toBe('verified')
  })
})
