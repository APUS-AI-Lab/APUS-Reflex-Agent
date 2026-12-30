import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { expect, it, onTestFinished } from 'vitest'
import { MockAdapter, maxTokensResponse, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { installLookupBudget, LookupProgress } from '../src/lookup-budget.ts'

type StepLimits = { maxHistoryLookupSteps: number; maxStalledLookups: number }

async function answer(script: StreamChunk[][], replay: 'granted' | 'denied' | 'none' = 'granted',
  grants?: readonly StepLimits[], results: readonly string[] = [], tool = 'history_search', planned = false,
  query = 'How long was my commute?') {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: true })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  const limits = new WeakMap<Session, StepLimits>()
  const progress = new WeakMap<Session, { steps: number; stalled: number }>()
  const observed: { steps: number; stalled: number }[] = []
  let calls = 0
  ctx.tools.register(defineTool({
    name: tool, description: 'Search the current session.', parameters: { query: { type: 'string' }, event: { type: 'integer' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => results[calls++] ?? 'No match.',
  }))
  if (grants) {
    installLookupBudget(ctx, () => true, 1, 1, limits, progress, planned, () => true)
    ctx.on('agent/pre-step', async ({ agent, step }, next) => {
      const decision = await next()
      const limit = grants[step - 1]
      if (limit) limits.set(agent.session, limit)
      const state = progress.get(agent.session)
      if (state) observed.push({ ...state })
      return decision
    })
  } else installLookupBudget(ctx, () => true, 1, 1, undefined, undefined, planned, () => true)
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['recording'], adapter)
  const agent = await ctx.agentLoop.create(SessionId('final-answer'), { provider: 'recording', model: 'recording' })
  if (replay !== 'none') {
    if (results.length) {
      const original = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'independent result' }] })
      agent.session.append('user/message', original, { surfaceOp: 'append' })
    }
    // The SDK owns this event's schema; the memory plugin consumes the replay boundary only.
    agent.session.append('debug/history-replay', {
      version: 1, replayId: 'fixture', fingerprint: 'fixture',
      receipt: {
        replayId: 'fixture', canPrompt: replay === 'granted', historyMode: 'continuum-active', sessionId: agent.session.id,
        replayedMessages: 1, replayedTurns: 1, admittedRecords: 1, deduplicatedRecords: 0,
        rejectedCandidates: 0, failedCandidates: 0, uncoveredSources: 0, sourcePersistence: 'durable',
        indexPersistence: replay === 'granted' ? 'durable' : 'pending',
      },
    })
  }
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: query }] }))
  await agent.whenIdle()
  return { requests: adapter.requests, events: agent.session.snapshotEvents(), calls, observed,
    retained: limits.has(agent.session) || progress.has(agent.session) }
}

const grant = (maxHistoryLookupSteps: number, maxStalledLookups: number) => ({ maxHistoryLookupSteps, maxStalledLookups })
const search = (id: number) => toolCallResponse(`lookup-${id}`, 'history_search', { query: `evidence ${id}` })

it('raises the replay lookup allowance without replacing its running total', async () => {
  const h = await answer([search(1), search(2), search(3), textResponse('Done.')], 'granted', [grant(2, 5), grant(3, 5), grant(3, 5)])
  expect(h.calls).toBe(3)
  expect(h.observed).toEqual([{ steps: 0, stalled: 0 }, { steps: 1, stalled: 1 }, { steps: 2, stalled: 2 }, { steps: 3, stalled: 3 }])
  expect(h.requests[2]?.tools?.map(tool => tool.name)).toContain('history_search')
  expect(h.requests[3]?.tools ?? []).toHaveLength(0)
  expect(h.retained).toBe(false)
})

it.each([grant(1, 4), grant(4, 1)])('checks a lower cap at execution even when the tool was already offered: %j', async (lower) => {
  const h = await answer([search(1), search(2), textResponse('Done.')], 'granted', [grant(4, 4), lower, grant(4, 4)])
  expect(h.requests[1]?.tools?.map(tool => tool.name)).toContain('history_search')
  expect(h.calls).toBe(1)
  expect(h.observed.at(-1)).toEqual({ steps: 1, stalled: 1 })
  expect(h.requests).toHaveLength(3)
  expect(h.requests[2]?.tools ?? []).toHaveLength(0)
  expect(h.events.findLast(event => event.type === 'tool/result')?.data.message.isError).toBe(true)
})

it('counts a parallel group once, resets only the stall count on fresh evidence and stops on a repeated source', async () => {
  const parallel = [...search(1).slice(0, -2), ...search(2).map(chunk => 'index' in chunk ? { ...chunk, index: 1 } : chunk)]
  const hit = '- event #0 offset 0: …independent result…'
  const h = await answer([parallel, search(3), search(4), textResponse('Done.')], 'granted',
    [grant(4, 2), grant(4, 2), grant(4, 1)], ['No match.', 'No match.', hit, hit])
  expect(h.calls).toBe(4)
  expect(h.observed).toEqual([{ steps: 0, stalled: 0 }, { steps: 1, stalled: 1 }, { steps: 2, stalled: 0 }, { steps: 3, stalled: 1 }])
  expect(h.requests[3]?.tools ?? []).toHaveLength(0)
})

it('does not renew a replay search merely for a changed offset of the same evidence', async () => {
  const h = await answer([search(1), search(2), textResponse('Done.')], 'granted', [grant(5, 1), grant(5, 1), grant(5, 1)], [
    '- event #0 offset 0: …independent result…',
    '- event #0 offset 9: …independent   result…',
  ])
  expect(h.observed.at(-1)).toEqual({ steps: 2, stalled: 1 })
  expect(h.requests[2]?.tools ?? []).toHaveLength(0)
  expect(h.retained).toBe(false)
})

it('does not reset a stalled evidence search for new background or an unresolved fragment', async () => {
  const memory = (id: number) => toolCallResponse(`memory-${id}`, 'memory_search', { query: `route ${id}` })
  const result = (seq: number, kind: string) => `[memory:"route" revision:1 sources:[{"sessionId":"s","eventSeq":${seq}}] `
    + `record-content-utf16:[0,7) omitted:none]\nGoal 1: ${kind}\nRoute A`
  const h = await answer([memory(1), memory(2), memory(3), memory(4), textResponse('Checked.')], 'granted',
    Array.from({ length: 5 }, () => grant(6, 2)),
    [result(1, 'background'), result(1, 'counter'), result(2, 'undetermined'), result(3, 'background')], 'memory_search')
  expect(h.observed.map(step => step.stalled)).toEqual([0, 1, 0, 1, 2])
  expect(h.requests[4]?.tools ?? []).toHaveLength(0)
})

it('distinguishes independent sources, changed evidence and new conflicts from repeated memory hits', () => {
  const progress = new LookupProgress()
  const memory = (id: string, seq: number, body: string, label = '', isError = false) => {
    const header = `[memory:"${id}" revision:1 sources:[{"sessionId":"s","eventSeq":${seq}}] record-content-utf16:[0,${body.length}) omitted:none]`
    return progress.observe('memory_search', { isError, content: [{ type: 'text', text: `${header}\n${label}${body}` }] })
  }
  expect(memory('one', 4, 'Zone A: 12')).toBe(true)
  expect(memory('copy', 4, 'Zone A: 12')).toBe(false)
  expect(memory('one', 4, 'Zone A: 12', 'Goal 1: dispute with excerpt 2\n')).toBe(true)
  expect(memory('one', 4, 'Zone A: 12', 'Goal 1: dispute with excerpt 3\n')).toBe(false)
  expect(memory('one', 4, 'Zone A: 12', 'Goal 1: condition\n')).toBe(true)
  expect(memory('other', 5, 'Zone A: 12')).toBe(true)
  expect(memory('one', 4, 'Zone B: 12')).toBe(true)
  expect(memory('one', 4, 'Zone B: 13', '', true)).toBe(false)
  expect(memory('one', 4, 'Zone B: 13')).toBe(true)
  expect(memory('empty', 7, '')).toBe(false)
})

it('compares snippets with original pages and rejects empty, failed or out-of-window reads', () => {
  const progress = new LookupProgress()
  const hit = (name: string, text: string) => progress.observe(name, { content: [{ type: 'text', text }] }, 10)
  expect(hit('history_search', '- event #1 offset 0: …#1 User: ready…')).toBe(true)
  expect(hit('history_read', 'Source event #1, characters 0–14 of 14:\n\n#1 User: ready\n\n[end of source event]')).toBe(false)
  expect(hit('history_search', '- event #10 offset 0: …future…')).toBe(false)
  expect(hit('history_read', 'Source event #1, characters 1–10 of 31:\n\nshort')).toBe(false)
  expect(hit('reflex_memory', '{"matches":[{"reference":"1:2","excerpt":""}]}')).toBe(false)
  expect(hit('reflex_memory', '{"matches":[{"reference":"1:2","excerpt":"released"}]}')).toBe(true)
  expect(hit('reflex_memory', '{"matches":[{"reference":"1:2","excerpt":"released"}]}')).toBe(false)
  expect(hit('reflex_memory', 'Restored 1:2 (0 characters).')).toBe(false)
})

it('does not apply a replay allowance to a normal conversation', async () => {
  const h = await answer([search(1), search(2), textResponse('Done.')], 'none', [grant(1, 1), grant(1, 1)])
  expect(h.calls).toBe(2)
  expect(h.observed).toEqual([])
  expect(h.retained).toBe(false)
})

it('gives a reasoning-only replay answer one tool-free step in the same turn', async () => {
  const { requests, events } = await answer([[
    { type: 'block-start', blockType: 'reasoning', index: 0 },
    { type: 'reasoning-delta', index: 0, text: 'fixture' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'fixture' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ], textResponse('45 minutes.')])
  expect(requests).toHaveLength(2)
  expect(requests[0]?.tools?.map(tool => tool.name)).toContain('history_search')
  expect(requests[1]?.tools ?? []).toHaveLength(0)
  expect(JSON.stringify(requests[1]?.messages)).toContain('How long was my commute?')
  expect(events.filter(event => event.type === 'turn/start')).toHaveLength(1)
  expect(events.findLast(event => event.type === 'assistant/message')?.data.message.content).toEqual([{ type: 'text', text: '45 minutes.' }])
})

it('does not loop on blank replies or mistake a cutoff or ordinary conversation for a replay stop', async () => {
  expect((await answer([textResponse(' '), textResponse(' ')])).requests).toHaveLength(2)
  expect((await answer([maxTokensResponse(' ')])).requests).toHaveLength(1)
  expect((await answer([textResponse(' ')], 'none')).requests).toHaveLength(1)
  expect((await answer([textResponse(' ')], 'denied')).requests).toHaveLength(1)
  expect((await answer([textResponse('45 minutes.')])).requests).toHaveLength(1)
})

it('can recover once even when the lookup limit already removed tools', async () => {
  const { requests } = await answer([
    toolCallResponse('lookup', 'history_search', { query: 'commute' }), textResponse(' '), textResponse('45 minutes.'),
  ])
  expect(requests).toHaveLength(3)
  expect(requests[2]?.tools ?? []).toHaveLength(0)
})

it('asks for one final direct response if an active replay recovery itself returned reasoning only', async () => {
  const blank: StreamChunk[] = [
    { type: 'block-start', blockType: 'reasoning', index: 0 },
    { type: 'reasoning-delta', index: 0, text: 'fixture' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'fixture' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const run = (last: StreamChunk[]) => answer([search(1), blank, blank, last], 'granted', undefined, [], 'history_search', true)
  const done = await run(textResponse('A visible answer.'))
  expect(done.requests).toHaveLength(4)
  expect(done.requests[3]?.tools ?? []).toHaveLength(0)
  expect(done.calls).toBe(1)
  expect(done.events.filter(event => event.type === 'turn/start')).toHaveLength(1)
  expect(done.events.findLast(event => event.type === 'assistant/message')?.data.message.content)
    .toEqual([{ type: 'text', text: 'A visible answer.' }])
  expect((await run(blank)).requests).toHaveLength(4)
})

it.each([[true, 0, 1], [true, 1, 0], [false, 1, 1]] as const)(
  'rejects a non-message event before replay readback (planned %s, event %i)', async (planned, event, expected) => {
    const read = toolCallResponse('read', 'history_read', { event })
    const h = await answer([read, textResponse('Done.')], 'granted', undefined, ['original'], 'history_read', planned)
    expect(h.calls).toBe(expected)
    if (!expected) expect(JSON.stringify(h.requests[1]?.messages)).toContain('history_search')
  })

it.each([true, false])('avoids only repeated confirmed empty searches of a fixed original prefix (%s)', async (planned) => {
  const ask = (id: string, query: string) => toolCallResponse(id, 'history_search', { query })
  const empty = 'No match (original conversation only; scanned 1 message(s), matched 0). The search is literal.'
  const h = await answer([ask('one', 'north'), ask('two', ' NORTH '), ask('three', 'west'), textResponse('Done.')],
    'granted', [grant(5, 5)], [empty, empty, empty], 'history_search', planned)
  expect(h.calls).toBe(planned ? 2 : 3)
  expect(h.requests).toHaveLength(4)
  if (planned) expect(JSON.stringify(h.requests[2]?.messages)).toContain('different literal')
})

it.each([
  ['How many studio devices have I replaced or repaired?', true, true],
  ['How many studio devices do I own?', true, false],
  ['How many days passed between the day I replaced the lock and today?', true, false],
  ['How many hours did I repair the motor for?', true, false],
  ['How many dollars did I spend to replace the motor?', true, false],
  ['How many tools did I buy, sell or repair?', true, false],
  ['How many tools did I repair or sell?', true, false],
  ['How many repairs did I make?', true, false],
  ['How many devices did I replace or fix last year?', true, true],
  ['How many lamps were replaced?', true, true],
  ['我更换了几件设备？', true, true],
  ['我更换或维修了多少台设备？', true, true],
  ['我购买或维修了多少台设备？', true, false],
  ['How many tools did you replace or repair?', true, true],
  ['What is the number of lamps I replaced?', true, true],
  ['How many lamps did I replace per month?', true, false],
  ['我修理设备花了多少天？', true, false],
  ['How many studio devices have I replaced?', false, false],
] as const)('keeps replacement units stable through lookup: %s (planned %s)', async (query, planned, expected) => {
  const h = await answer([search(1), textResponse('Done.')], 'granted', undefined, [], 'history_search', planned, query)
  expect(h.requests).toHaveLength(2)
  for (const request of h.requests) {
    const text = JSON.stringify(request)
    expect(text.includes('old and new')).toBe(expected)
    if (expected) {
      expect(text).toContain('gift')
      expect(text).toContain('same role')
      expect(text).toContain('conditional total')
    }
  }
})

it.each([
  ['How many times did I volunteer in the last three weeks?', 'granted', true],
  ['How many times did I volunteer in the last three weeks?', 'denied', false],
  ['How many hours did I volunteer last month?', 'granted', false],
  ['How often do I volunteer?', 'granted', false],
  ['How many times per week do I volunteer?', 'granted', false],
  ['How many times a month did I volunteer?', 'granted', false],
  ['How many times did I volunteer each week?', 'granted', false],
  ['How many times more expensive was it?', 'granted', false],
  ['How many times did I repair my bike last month?', 'granted', true],
  ['我每周参加几次训练？', 'granted', false],
  ['How many times did I repair each device?', 'granted', true],
  ['How many times did I mention the repair?', 'granted', false],
  ['How many times should I check the lock?', 'granted', false],
  ['我每台设备维修了几次？', 'granted', true],
  ['这段话中提到了几次维修？', 'granted', false],
  ['过去两周我参加了几次训练？', 'granted', true],
] as const)('checks occurrence dates after a lookup: %s (%s)', async (query, replay, expected) => {
  const h = await answer([search(1), textResponse('Done.')], replay, undefined, [], 'history_search', true, query)
  expect(h.requests).toHaveLength(2)
  for (const request of h.requests) {
    const text = JSON.stringify(request)
    expect(text.includes('statement date')).toBe(expected)
    if (expected) {
      expect(text).toContain('same day')
      expect(text).toContain('conditional total')
      expect(text).toContain('confirmed subtotal')
      expect(text).toContain('insufficient evidence')
      expect(text).not.toContain('old and new')
    }
  }
})

it('redirects a stalled search without granting another lookup or denying a new lead', async () => {
  const h = await answer([search(1), search(2), textResponse('Done.')], 'granted', [grant(2, 2), grant(2, 2)], [], 'history_search', true)
  expect(JSON.stringify(h.requests[0])).not.toContain('Change the search direction')
  expect(JSON.stringify(h.requests[1])).toContain('Change the search direction')
  expect(h.calls).toBe(2)
  expect(h.requests[2]?.tools ?? []).toHaveLength(0)
  expect(JSON.stringify(h.requests[2])).not.toContain('Change the search direction')
})
