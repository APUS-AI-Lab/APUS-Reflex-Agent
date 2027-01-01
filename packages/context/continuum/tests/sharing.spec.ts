import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { thresholdEvidence } from './threshold-evidence.ts'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { makePairs } from '../src/conflict.ts'
import SessionStore, { SessionId, type RequestHistory } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it, vi } from 'vitest'
import Jev from '../../../experimental/apus-dsh-jev-plugin/src/index.ts'
import { ContinuumMemory, MemoryId, memoryPublication, type MemoryPublication } from '../src/index.ts'

const contexts: Context[] = []
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())) })

async function setup(grants: {
  sharing?: 'session' | 'scoped'
  taskGrant?: string
  projectGrant?: string
  sharedGrant?: string
  accessPolicy?: { version: string; expiresAt: number; index: boolean; recall: boolean; readback: boolean; sendToJev: boolean }
} = {}, flag: string | null = 'true') {
  vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', flag ?? undefined)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(Jev, { endpoint: 'http://localhost:1', model: 'test' })
  await ctx.plugin(ContinuumMemory, {
    enabled: true, mode: 'active', scopes: ['workspace'], sharing: 'scoped', userPartition: 'owner-1', ...grants,
    maxCandidates: 8, maxExcerptBytes: 2048, maxTotalBytes: 8192, historyRetainTokens: 1,
  })
  const agent = (id: string) => ({ session: ctx.sessions.create(SessionId(id)) }) as Agent
  const service = ctx.continuumMemory
  const create = (owner: Agent, id: string, content: string, publish?: MemoryPublication) => {
    const ref = owner.session.append('user/message', createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: content }],
    }), { surfaceOp: 'append' })
    return service.create(owner, {
      id: MemoryId(id), kind: 'fact', scope: 'workspace', content,
      sourceRefs: [{ sessionId: owner.session.id, eventSeq: ref.seq }],
    }, publish)
  }
  return { ctx, agent, service, create }
}

it.each([null, 'false', '1', 'on'])('keeps even scoped grants local at startup with %s', async (flag) => {
  const { agent, service, create } = await setup({ projectGrant: 'p', sharedGrant: 'archive' }, flag)
  vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', 'true')
  const writer = agent('writer')
  const row = create(writer, 'ink', 'I prefer green ink.')
  expect(memoryPublication(row)?.audience).toBe('session')
  for (const who of [writer, agent('reader')]) {
    const ctrl = service.controller(who)
    const ticket = ctrl.beginRead({ scopes: ['workspace'] })!
    expect(ctrl.authorizedCorpus(ticket)).toEqual(who === writer ? [row] : [])
  }
})

it('rechecks the host policy at delivery and denies indexing under a retention-only policy', async () => {
  const accessPolicy = { version: 'v1', expiresAt: Date.now() + 60_000, index: true, recall: true, readback: false, sendToJev: false }
  const h = await setup({ accessPolicy })
  const owner = h.agent('owner')
  const row = h.create(owner, 'a', 'I prefer black ink.')
  const controller = h.service.controller(owner)
  const ticket = controller.beginRead({ scopes: ['workspace'] })!
  expect(controller.authorizedCorpus(ticket)).toEqual([row])
  const other = await setup({ accessPolicy: { ...accessPolicy, version: 'v2' } })
  const next = other.create(other.agent('owner'), 'a', 'I prefer black ink.')
  expect(row.scope).not.toEqual(next.scope)
  const retain = await setup({ accessPolicy: { ...accessPolicy, index: false } })
  expect(() => retain.create(retain.agent('owner'), 'a', 'I prefer black ink.')).toThrow('index')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(accessPolicy.expiresAt)
  try {
    expect(controller.isCurrent(ticket)).toBe(false)
    expect(controller.authorizedCorpus(ticket)).toBeUndefined()
    expect(controller.beginRead({ scopes: ['workspace'] })).toBeUndefined()
  } finally {
    clock.mockRestore()
  }
})

it('keeps an isolated read in flight when another session closes but revokes the closing session', async () => {
  const { ctx, agent, service, create } = await setup({ sharing: 'session' })
  const reader = agent('reader')
  const peer = agent('peer')
  const local = create(reader, 'local', 'I prefer black ink.')
  create(peer, 'other', 'I prefer blue ink.')
  const controller = service.controller(reader)
  const closing = service.controller(peer)
  const ticket = controller.beginRead({ scopes: ['workspace'] })!
  const otherTicket = closing.beginRead({ scopes: ['workspace'] })!
  ctx.emit('agent/disposed', { agent: peer })
  expect(closing.isCurrent(otherTicket)).toBe(false)
  expect(controller.isCurrent(ticket)).toBe(true)
  expect(controller.authorizedCorpus(ticket)).toEqual([local])
})

it.each(['reader', 'peer'] as const)('checks projected evidence after closing the %s during selection', async (closing) => {
  const { ctx, agent, service, create } = await setup({ sharing: 'session' })
  await ctx.plugin(AgentRegistry)
  const reader = agent('reader')
  const peer = agent('peer')
  create(reader, 'local', 'I prefer black ink.')
  create(peer, 'other', 'I prefer blue ink.')
  reader.session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 1 })
  reader.session.append('turn/start', { turn: 1 })
  const current: boolean[] = []
  ctx.provide('continuumMemorySelector', {
    select: async (_, input) => {
      const ids = input.candidates.map(candidate => candidate.id)
      expect(ids).toEqual(['local'])
      current.push(input.isCurrent())
      await Promise.resolve()
      ctx.emit('agent/disposed', { agent: closing === 'reader' ? reader : peer })
      current.push(input.isCurrent())
      return { mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids, evaluation: thresholdEvidence(ids) }
    },
  })
  const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Which ink do I prefer?' }] })]
  const decision = await agentEvents(ctx, reader).waterfall('agent/pre-step', {
    turn: 1, step: 1, messages, signal: new AbortController().signal,
  }, () => Promise.resolve({ kind: 'enter' as const, messages }))
  expect(current).toEqual([true, closing === 'peer'])
  if (decision.kind !== 'enter') throw new Error('Expected a pre-step decision')
  for (const message of decision.messages) reader.session.append('user/message', message, { surfaceOp: 'append' })
  const history = ctx.get('requestHistory') as RequestHistory
  const visible = history.project(reader.session, reader.session.deriveMessages(), { turn: 1, step: 1 })
  expect(visible.flatMap(message => message.source.kind === 'continuum-memory' ? message.source.recordIds : []))
    .toEqual(closing === 'peer' ? ['local'] : [])
  expect(service.state().enabled).toBe(true)
})

it.each(['close', 'replay', 'deactivate', 'supersede'] as const)(
  'revokes reads of a withdrawn shared record on %s but leaves isolated replays alone', async (change) => {
    const { ctx, agent, service, create } = await setup()
    const isolated = agent('replay')
    await service.admitReplayedHistory(isolated)
    const owner = agent('author')
    const reader = service.controller(agent('reader'))
    const replay = service.controller(isolated)
    const source = create(owner, 'old', 'I prefer blue ink.')
    const read = reader.beginRead({ scopes: ['workspace'] })!
    const local = replay.beginRead({ scopes: ['workspace'] })!
    expect(reader.authorizedCorpus(read)).toEqual([source])
    expect(replay.authorizedCorpus(local)).toEqual([])
    if (change === 'close') ctx.emit('agent/disposed', { agent: owner })
    if (change === 'replay') await service.admitReplayedHistory(owner)
    if (change === 'deactivate') service.deactivate(owner, source.id, 1)
    if (change === 'supersede') {
      const content = 'I prefer green ink.'
      const ref = owner.session.append('user/message', createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: content }],
      }), { surfaceOp: 'append' })
      service.supersede(owner, source.id, 1, {
        id: MemoryId('new'), kind: 'fact', content, scope: 'workspace', sourceRefs: [{ sessionId: owner.session.id, eventSeq: ref.seq }],
      })
    }
    expect(reader.isCurrent(read)).toBe(false)
    expect(reader.authorizedCorpus(reader.beginRead({ scopes: ['workspace'] })!)?.map(record => record.id))
      .toEqual(change === 'supersede' ? ['new'] : [])
    expect(replay.isCurrent(local)).toBe(true)
  },
)

it('keeps peer reads on a rejected withdrawal or private change, not after the shared source closes', async () => {
  const { ctx, agent, service, create } = await setup()
  const writer = agent('author')
  const source = create(writer, 'published', 'I prefer blue ink.')
  const local = create(writer, 'private', 'I prefer pink ink for this session only.')
  const owner = service.controller(writer)
  const ownerRead = owner.beginRead({ scopes: ['workspace'] })!
  const reader = service.controller(agent('reader'))
  const read = reader.beginRead({ scopes: ['workspace'] })!
  expect(() => service.deactivate(writer, source.id, 99)).toThrow('revision conflict')
  expect(owner.isCurrent(ownerRead)).toBe(true)
  expect(reader.isCurrent(read)).toBe(true)
  service.deactivate(writer, local.id, 1)
  expect(owner.isCurrent(ownerRead)).toBe(false)
  expect(reader.authorizedCorpus(read)).toEqual([source])
  ctx.emit('agent/disposed', { agent: writer })
  expect(reader.isCurrent(read)).toBe(false)
})

it('narrows the replay reader immediately without revoking readers of other sources', async () => {
  const { ctx, agent, create, service } = await setup()
  const writer = agent('writer')
  const source = create(writer, 'public', 'I prefer green ink.')
  const restricted = agent('restricted')
  create(restricted, 'local', 'For this session only: use a red pencil.')
  const replay = service.controller(restricted)
  const before = replay.beginRead({ scopes: ['workspace'] })!
  const ordinary = service.controller(agent('ordinary'))
  const read = ordinary.beginRead({ scopes: ['workspace'] })!
  expect(replay.authorizedCorpus(before)).toContain(source)
  await service.admitReplayedHistory(restricted)
  expect(replay.isCurrent(before)).toBe(false)
  expect(replay.authorizedCorpus(replay.beginRead({ scopes: ['workspace'] })!)).not.toContain(source)
  expect(ordinary.authorizedCorpus(read)).toEqual([source])
  ctx.emit('agent/disposed', { agent: restricted })
  expect(ordinary.authorizedCorpus(read)).toEqual([source])
})

it('does not let a raw history tool bypass record authorization', async () => {
  const { ctx, agent } = await setup()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const reader = agent('reader')
  const calls: string[] = []
  ctx.tools.register(defineTool({
    name: 'history_search', description: 'Search session history.',
    parameters: { session_id: { type: 'string' } },
    output: { schema: { type: 'string' }, render: () => [] },
    execute: async (args) => { calls.push(args.session_id ?? 'current'); return 'read' },
  }))
  for (const id of ['foreign', 'reader', undefined]) {
    const result = await ctx.tools.execute({ name: 'history_search', agent: reader,
      arguments: id ? { session_id: id } : {}, callId: ToolCallId(`read-${id}`), signal: new AbortController().signal })
    expect(result.isError).toBe(id === 'foreign')
  }
  expect(calls).toEqual(['reader', 'current'])
})

it('compares authorized statements across sessions without treating unrelated local sequence numbers as dates', async () => {
  const { agent, create } = await setup()
  const left = create(agent('a'), 'a1', 'I prefer blue ink.')
  const right = create(agent('b'), 'b1', 'I prefer green ink now.')
  const other = create(agent('c'), 'c1', 'Imagine I prefer yellow ink.')
  expect(makePairs('ink', [left], [right, other], 2)).toEqual([[left, right]])
})

it('orders dated sources by verified statement time without confusing it with effective time', async () => {
  const { agent, create } = await setup()
  const earlier = create(agent('z'), 'older', 'I live in a village.')
  const later = create(agent('a'), 'newer', 'I live in the city now.')
  const dated = (record: typeof earlier, date: string) => ({ ...record, sourceTimes: [{ source: record.sourceRefs[0],
    role: 'user' as const, sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: 0,
    statementTime: { raw: date, value: date, precision: 'day' as const, zone: 'unspecified' as const, granularity: 'session' as const },
  }] })
  const left = dated(earlier, '2025-03-09')
  const right = dated(later, '2025-04-14')
  expect(makePairs('Where did I live?', [right, left], [], 1)).toEqual([[left, right]])
})

it('shares a preference only with a permitted reader and retires it across open sessions', async () => {
  const { agent, service, create } = await setup()
  const author = agent('author')
  const reader = agent('reader')
  const preference = create(author, 'color', 'I prefer blue ink.')
  create(author, 'fiction', 'Pretend I prefer pink ink.')
  const ctrl = service.controller(reader)
  const ticket = ctrl.beginRead({ scopes: ['workspace'], userPartition: 'owner-1' })!
  const result = ctrl.read(ticket, { maxCandidates: 8, maxExcerptBytes: 2048, maxTotalBytes: 8192 }, 'ink')
  expect(result?.candidates.map(item => item.record.content)).toEqual(['I prefer blue ink.'])
  expect(ctrl.beginRead({ scopes: ['workspace'], userPartition: 'owner-2' })).toBeUndefined()
  expect(ctrl.authorizedCorpus(ctrl.beginRead({ scopes: ['other'] })!)).toHaveLength(0)
  service.deactivate(author, preference.id, preference.revision)
  expect(ctrl.isCurrent(ticket)).toBe(false)
  expect(ctrl.authorizedCorpus(ctrl.beginRead({ scopes: ['workspace'] })!)).toHaveLength(0)
})

it('does not republish temporary or private text by reusing a previously shared scope', async () => {
  const { agent, create, service } = await setup()
  const owner = agent('writer')
  const prior = create(owner, 'old', 'I prefer neutral colors.')
  const text = 'I prefer red for this session only.'
  const source = owner.session.append('user/message', createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text }],
  }), { surfaceOp: 'append' })
  expect(() => service.supersede(owner, prior.id, 1, { id: MemoryId('update'), content: text,
    kind: 'fact', scope: 'workspace', sourceRefs: [{ sessionId: owner.session.id, eventSeq: source.seq }] })).toThrow()
  expect(memoryPublication(create(owner, 'temporary', text))?.audience).toBe('session')
  const reader = service.controller(agent('other'))
  expect(reader.authorizedCorpus(reader.beginRead({ scopes: ['workspace'] })!)?.map(record => record.id)).toEqual(['old'])
})

it('keeps six subjects separate from the five host grants and treats an SDK replay as isolated', async () => {
  const { agent, create, service } = await setup({ projectGrant: 'project', sharedGrant: 'library', taskGrant: 'task' })
  const author = agent('writer')
  for (const [text, subject, audience] of [
    ['I work as a teacher.', 'profile', 'user'], ['我习惯使用中文。', 'preference', 'user'],
    ['I bought a desk yesterday.', 'event', 'user'], ['This project requires Node.', 'knowledge', 'project'],
    ['Task progress: verified.', 'execution', 'task'], ['我是医生，假设你是病人。', 'context', 'session'],
    ['I prefer blue. My password is private.', 'context', 'session'],
  ] as const) {
    expect(memoryPublication(create(author, text, text))).toEqual({ subject, audience })
  }
  const explicit = { subject: 'knowledge', audience: 'shared' } as const
  expect(memoryPublication(create(author, 'shared', 'Approved public instructions.', explicit))).toEqual(explicit)
  const replay = agent('replay')
  const boundary = replay.session.append('turn/start', { turn: 1 })
  await service.admitReplayedHistory(replay, { replayId: 'isolate', afterSeq: boundary.seq })
  const isolated = create(replay, 'case', 'I prefer orange.')
  expect(memoryPublication(isolated)).toEqual({ subject: 'preference', audience: 'session' })
  const active = service.controller(replay)
  expect(active.authorizedCorpus(active.beginRead({ scopes: ['workspace'] })!)?.map(item => item.id)).toEqual(['case'])
  const ordinary = service.controller(agent('ordinary'))
  expect(ordinary.authorizedCorpus(ordinary.beginRead({ scopes: ['workspace'] })!)?.map(item => item.id)).toEqual([
    'I work as a teacher.', '我习惯使用中文。', 'I bought a desk yesterday.', 'This project requires Node.',
    'Task progress: verified.', 'shared',
  ])
})
