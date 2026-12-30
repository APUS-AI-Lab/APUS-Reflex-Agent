/** Turn memory must survive real agent boundaries without joining the conversation. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { buildRequestView, installRequestDispatchRecorder } from '@deepseek-ai/dsh-session-query'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import Jev from '@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin'
import { expect, it, onTestFinished } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import ContinuumMemory from '../src/service.ts'

class Adapter extends MockAdapter {
  override async resolveModel(provider: string, model: string) {
    return { ...await super.resolveModel(provider, model), context: { contextWindow: 32768 }, defaultMaxTokens: 2048 }
  }
}

async function fixture(mode: 'active' | 'shadow' = 'shadow', options: {
  measurement?: string
  relation?: string[]
  route?: boolean
  summarize?: boolean
  merge?: boolean
  reuseRoot?: string
  policyVersion?: string
} = {}) {
  const root = options.reuseRoot ?? await mkdtemp(join(tmpdir(), 'turn-work-'))
  if (!options.reuseRoot) onTestFinished(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'cordis.yml')
  await writeFile(path, JSON.stringify([
    { id: 'projection', name: 'cordis:projection' }, { id: 'llm', name: 'cordis:llm' }, { id: 'sessions', name: 'cordis:sessions' },
    { id: 'persistence', name: 'cordis:persistence', config: { root: join(root, 'sessions'), compression: 'none' } },
    { id: 'prompt', name: 'cordis:prompt' }, { id: 'tools', name: 'cordis:tools' }, { id: 'agents', name: 'cordis:agents' },
    { id: 'loop', name: 'cordis:loop', config: { agents: [] } },
    { id: 'jev', name: 'cordis:jev', config: { endpoint: 'http://127.0.0.1:1', model: 'fixture' } },
    { id: 'memory', name: 'cordis:memory', config: {
      enabled: true, mode: 'active', admission: options.summarize ? 'user-message' : 'explicit', scopes: ['workspace'],
      evidencePlan: { mode: 'active' },
      ...(options.policyVersion ? { sharing: 'session', accessPolicy: { version: options.policyVersion,
        expiresAt: Number.MAX_SAFE_INTEGER, index: true, recall: true, readback: true, sendToJev: false } } : {}),
      workContext: { mode: 'active', maxRefs: 32, maxBytes: 4096, maxAgeMs: 60000, advice: false,
        turnMemory: { mode, recentTurnCount: 2, root: join(root, 'work'), matchTasks: !!options.route,
          ...(options.merge ? { merge: { maxCalls: 1, maxTokens: 256, timeoutMs: 1000 } } : {}),
          ...(options.summarize ? { summary: { maxCalls: 2, maxTokens: 256, timeoutMs: 1000 } } : {}) } },
    } },
  ]))
  const ctx = await boot('test', path, [], (context) => {
    if (options.route || options.relation) context.provide('continuumMemorySelector', {
      select: async () => ({ mode: 'active', outcome: 'jev', baselineIds: [], selectedIds: [] }),
      judgeWork: async (_, input) => ({ applied: true, evidence: {
        phase: 'settled', groups: input.rows.map(row => row.ids), ruleVersion: 'test', requestDigest: 'a'.repeat(64),
        labels: input.rows.map(row => input.lane === 'relation' ? options.relation ?? [] : input.lane === 'goal' && (input.query === 'Resume both.'
          || (input.query === 'Resume sample.' && row.text.includes('Measure'))) ? ['continuation'] : []),
      } }),
    } satisfies import('../src/context.ts').ContinuumMemorySelector)
    Object.assign(context.loader.builtins, {
      projection: SessionProjectionRegistry, llm: LlmRuntime, sessions: SessionStore, persistence: JsonlSessionPersistence,
      prompt: SystemPrompt, tools: ToolRuntime, agents: AgentRegistry, loop: AgentLoop, jev: Jev, memory: ContinuumMemory,
    })
  })
  onTestFinished(() => ctx.fiber.dispose())
  const recorder = installRequestDispatchRecorder(ctx)
  onTestFinished(() => { recorder() })
  ctx.tools.register(defineContentToolFixture({ name: 'measure', description: 'Measure temperature.', parameters: {},
    async execute() { return [{ type: 'text', text: options.measurement ?? 'raw measurement 32' }] },
  }))
  return { ctx, recorder, root }
}

it('isolates a failing work verifier from ordinary message admission and later turns', async () => {
  const { ctx, recorder } = await fixture('active')
  const adapter = new Adapter([textResponse('First reply.'), textResponse('Second reply.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('verifier-failure')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  const release = ctx.continuumMemory.registerWorkAuthority?.({
    assign: ({ turn }) => {
      if (turn === 1) throw new Error('assignment unavailable')
      return { taskId: 'B' }
    },
    verify: () => { throw new Error('unavailable') },
  })
  for (const text of ['Check first.', 'Check second.']) {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
    await recorder.whenSettled(sessionId)
  }
  release?.()
  const events = agent.session.snapshotEvents()
  expect(events.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind)).toEqual(['completed', 'completed'])
  expect(ctx.continuumMemory.workChainSnapshot?.(agent)?.[2]?.summary.achievements).toEqual([])
})

it.each(['original', 'changed'])('restores the exact committed work only with the %s policy', async (policyVersion) => {
  const first = await fixture('active', { policyVersion: 'original' })
  const adapter = new Adapter([toolCallResponse('m', 'measure', {}), textResponse('Done.')])
  first.ctx.llm.registerAdapter(['recording'], adapter)
  const unregister = first.ctx.continuumMemory.registerWorkAuthority?.({
    verify: ({ turn, step }) => turn === 1 && step === 1 ? { basis: 'Calibration sheet', facts: ['Sensor calibration checked.'] } : undefined,
  })
  onTestFinished(() => unregister?.())
  const sessionId = SessionId('resume-work')
  const agentOptions = { provider: 'recording', model: 'recording' }
  const agent = await first.ctx.agentLoop.create(sessionId, agentOptions)
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Measure it.' }] }))
  await agent.whenIdle()
  await first.recorder.whenSettled(sessionId)
  const dispatch = agent.session.snapshotEvents().findLast(e => e.type === 'llm/dispatch')
  if (!dispatch || dispatch.data.step !== 2) throw new Error('Two steps required')
  const expected = first.ctx.continuumMemory.workChainSnapshot?.(agent)
  expect(expected?.[1]?.summary.facts).toEqual(['Sensor calibration checked.'])
  expect(expected?.[1]?.summary.receipts).toHaveLength(1)
  await first.ctx.sessions.flush(agent.session)
  first.recorder()
  await first.ctx.fiber.dispose()
  const { ctx } = await fixture('active', { reuseRoot: first.root, policyVersion })
  const idle = new Adapter([])
  ctx.llm.registerAdapter(['recording'], idle)
  const { agent: restored } = await ctx.agentLoop.resume(ctx, { resumeSessionId: sessionId, agentOptions })
  const actual = ctx.continuumMemory.workChainSnapshot?.(restored)
  const query = { sessionId, dispatchSeq: dispatch.seq }
  if (policyVersion === 'original') {
    expect(actual).toEqual(expected)
    expect((await buildRequestView(ctx, query)).messages).toEqual(adapter.requests[1]?.messages)
  } else {
    expect(actual).toHaveLength(1)
    await expect(buildRequestView(ctx, query)).rejects.toThrow(/cannot be restored/)
  }
  expect(idle.requests).toHaveLength(0)
})

it.each([true, false])('retains lossless sources and a revision-bound phrasing only for a validated merge (%s)', async (valid) => {
  const { ctx, recorder } = await fixture('active', { merge: true })
  const phrasing = valid ? 'Samples: Monday 2, Tuesday 3.' : 'Samples: Monday 2, Tuesday 9.'
  const adapter = new Adapter([textResponse('One'), textResponse('Two'), textResponse('Three'), textResponse('Four'),
    textResponse(JSON.stringify({ text: phrasing, members: [0, 1] })), textResponse('Five')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('earlier-integration')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  const facts = ['Monday: 2 samples.', 'Tuesday: 3 samples.']
  ctx.continuumMemory.registerWorkAuthority?.({
    assign: () => ({ taskId: 'sample' }),
    verify: ({ turn }) => turn <= 2 ? { basis: `report:${turn}`, facts: [facts[turn - 1]!] } : undefined,
    verifyIntegration: ({ sources }) => sources.length === 2 && sources.every((row, i) => row.text === facts[i]),
  })
  for (let i = 1; i <= 5; i++) {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `Check ${i}.` }] }))
    await agent.whenIdle()
    await recorder.whenSettled(sessionId)
  }
  const overview = ctx.continuumMemory.workChainSnapshot?.(agent)?.[0].tasks[0]
  expect(overview?.integrated.filter(i => i.field === 'facts').map(i => i.text)).toEqual(facts)
  expect(overview?.integrated.filter(i => i.field === 'facts').flatMap(i => i.sources.map(s => s.turn))).toEqual([1, 2])
  expect(adapter.requests).toHaveLength(6)
  const last = JSON.stringify(adapter.requests[5]?.messages)
  expect(last.includes(phrasing)).toBe(valid)
  expect(last).not.toContain('Tuesday 9')
  if (!valid) for (const fact of facts) expect(last).toContain(fact)
  const calls = agent.session.snapshotEvents().filter(e => e.type === 'llm/dispatch')
  expect(calls).toHaveLength(5)
  for (const [i, call] of calls.entries()) {
    const rebuilt = await buildRequestView(ctx, { sessionId, dispatchSeq: call.seq })
    expect(rebuilt.messages).toEqual(adapter.requests[i === 4 ? 5 : i]?.messages)
  }
})

it('allows only the host to authorize task links and confirmed outcomes, including an explicit comparison', async () => {
  const { ctx, recorder } = await fixture('active')
  const adapter = new Adapter([textResponse('A'), textResponse('B'), textResponse('C'), textResponse('D')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('task-authority')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  const release = ctx.continuumMemory.registerWorkAuthority?.({
    assign: ({ turn }) => ({ taskId: `unit-${turn}`, constraints: ['No writes.'],
      ...(turn === 3 ? { relatedTaskIds: ['unit-1', 'unit-2'] } : {}) }),
    verify: ({ turn }) => ({ basis: `audit-${turn}`, achievements: [`Verified outcome ${turn}`] }),
  })
  for (const text of ['Inspect A.', 'Inspect B.', 'Compare A and B.', 'New question.']) {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
    await recorder.whenSettled(sessionId)
  }
  const inputs = adapter.requests.map(r => JSON.stringify(r.messages.filter(m => m.source?.kind === 'continuum-work')))
  expect(inputs[1]).not.toContain('Verified outcome 1')
  expect(inputs[2]).toContain('Verified outcome 1')
  expect(inputs[2]).toContain('Verified outcome 2')
  expect(inputs[3]).not.toContain('Verified outcome 1')
  expect(ctx.continuumMemory.workChainSnapshot?.(agent)?.[0].tasks.map(t => t.taskId)).toEqual(['unit-1', 'unit-2', 'unit-3', 'unit-4'])
  release?.()
})

it.each(['Reading 32.', 'Reading 32.\nUnit missing.'])('quotes only new complete lines from a bound result: %s', async (reading) => {
  const measurement = 'Sensor A.\nReading 32.'
  const { ctx, recorder } = await fixture('active', { summarize: true, measurement })
  const adapter = new Adapter([toolCallResponse('a', 'measure', {}),
    textResponse(JSON.stringify({ interpretations: [reading] })), textResponse('Done.'), textResponse('{}')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('complete-lines')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read sensor A.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const messages = adapter.requests[2]!.messages
  const notes = messages.filter(m => m.source?.kind === 'continuum-work' && m.source.summary === 'Turn work')
  expect(JSON.stringify(notes)).not.toContain('Reading 32.')
  if (reading.includes('Unit')) expect(JSON.stringify(notes)).toContain('Unit missing.')
  else expect(notes).toHaveLength(0)
  expect(messages.find(m => m.role === 'tool')?.content).toContainEqual({ type: 'text', text: measurement })
  const dispatch = agent.session.snapshotEvents().findLast(e => e.type === 'llm/dispatch')!
  expect((await buildRequestView(ctx, { sessionId, dispatchSeq: dispatch.seq })).messages).toEqual(messages)
})

it.each(['equivalent', 'complement', 'conflict', 'distinct', 'ambiguous', 'exact'])(
  'relates a tentative reading to the original tool result without replacing evidence (%s)', async (kind) => {
    const relation = kind === 'ambiguous' ? ['conflict', 'equivalent'] : [kind]
    const { ctx, recorder } = await fixture('active', { summarize: true, relation })
    const reading = kind === 'exact' ? 'raw measurement 32' : 'The sensor reads thirty-two.'
    const adapter = new Adapter([toolCallResponse('a', 'measure', {}),
      textResponse(JSON.stringify({ interpretations: [reading] })), textResponse('Done.'), textResponse('{}')])
    ctx.llm.registerAdapter(['recording'], adapter)
    const sessionId = SessionId(`pair-${kind}`)
    const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read the sensor.' }] }))
    await agent.whenIdle()
    await recorder.whenSettled(sessionId)
    const messages = adapter.requests[2]!.messages
    const notes = messages.filter(m => m.source?.kind === 'continuum-work' && m.source.summary === 'Turn work')
    expect(messages.filter(m => m.role === 'tool')).toHaveLength(1)
    expect(JSON.stringify(messages.filter(m => m.role === 'tool'))).toContain('raw measurement 32')
    if (kind === 'exact') expect(notes).toHaveLength(0)
    else {
      expect(JSON.stringify(notes)).toContain(reading)
      if (kind === 'ambiguous') expect(JSON.stringify(notes)).not.toContain('relation')
      else {
        expect(JSON.stringify(notes)).toContain(kind)
        expect(JSON.stringify(notes)).toContain(`message ${messages.findIndex(m => m.role === 'tool') + 1}`)
      }
    }
    const dispatch = agent.session.snapshotEvents().findLast(e => e.type === 'llm/dispatch')!
    expect((await buildRequestView(ctx, { sessionId, dispatchSeq: dispatch.seq })).messages).toEqual(messages)
  })

it('retains evidence-based progress across task switches and retires a resolved question without attesting completion', async () => {
  const { ctx, recorder } = await fixture('active', { summarize: true, route: true })
  const query = 'Identify the unit.'
  const adapter = new Adapter([toolCallResponse('a', 'measure', {}),
    textResponse(JSON.stringify({ interpretations: ['Reading is 32.'], openIssues: [query], nextActions: [query] })),
    toolCallResponse('b', 'measure', {}), textResponse(JSON.stringify({ resolvedIssues: [query],
      interpretations: ['No scale is reported.'] })), textResponse('Scale unknown.'),
    textResponse('Trip.'), textResponse('{}'), textResponse('Ready.'), textResponse('{}')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('progress')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  for (const text of ['Measure the sample.', 'Book travel.', 'Resume sample.']) {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
    await recorder.whenSettled(sessionId)
  }
  const notes = adapter.requests.map(r => JSON.stringify(r.messages.filter(m => m.source?.kind === 'continuum-work')))
  expect(notes[4]).toContain('No scale is reported.')
  expect(notes[4]).not.toContain('Identify the unit.')
  expect(notes[5]).not.toContain('Reading is 32.')
  expect(notes[7]).toContain('Reading is 32.')
  expect(notes[7]).toContain('No scale is reported.')
  expect(notes[7]).not.toContain('Identify the unit.')
  const task = ctx.continuumMemory.workChainSnapshot?.(agent)?.[0].tasks[0]
  expect(task?.integrated.filter(row => row.field === 'nextActions' || row.field === 'openIssues')).toEqual([])
  expect(task?.achievements).toEqual([])
  expect(task?.integrated.some(row => row.field === 'resolvedIssues' && row.text === query)).toBe(true)
})

it('delivers new knowledge before the question, never stale requests or a tool ledger after the budget runs out', async () => {
  const { ctx, recorder } = await fixture('active', { summarize: true })
  const adapter = new Adapter([toolCallResponse('a', 'measure', {}),
    textResponse(JSON.stringify({ interpretations: ['The reading has no unit.'], nextActions: ['Find the scale.'] })),
    toolCallResponse('b', 'measure', {}), textResponse(JSON.stringify({ lessons: ['Conversion needs a scale.'] })),
    toolCallResponse('c', 'measure', {}), textResponse('No scale.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('fresh-only')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read the instrument.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const requests = [0, 2, 4, 5].map(i => adapter.requests[i]!.messages)
  const calls = agent.session.snapshotEvents().filter(e => e.type === 'llm/dispatch')
  expect(calls).toHaveLength(4)
  for (const [i, call] of calls.entries()) {
    expect((await buildRequestView(ctx, { sessionId, dispatchSeq: call.seq })).messages).toEqual(requests[i])
  }
  const notes = requests.map(messages => messages.filter(m => m.source?.kind === 'continuum-work' && m.source.summary === 'Turn work'))
  expect(notes.map(n => n.length)).toEqual([0, 1, 1, 0])
  expect(JSON.stringify(notes[1])).toContain('The reading has no unit.')
  expect(JSON.stringify(notes[1])).toContain('Find the scale.')
  expect(requests[1]!.indexOf(notes[1]![0]!)).toBeLessThan(requests[1]!.findIndex(m => m.source?.kind === 'user'))
  expect(JSON.stringify(notes[2])).toContain('Conversion needs a scale.')
  expect(JSON.stringify(notes[2])).not.toContain('Find the scale.')
  expect(JSON.stringify(notes)).not.toContain('outcome not yet verified')
  expect(ctx.continuumMemory.workChainSnapshot?.(agent)?.[1]?.summary.facts).toEqual([])
  expect(JSON.stringify(requests[3])).toContain('raw measurement 32')
})

it('updates the same turn from authorized text only and rejects an attempt to relax user constraints', async () => {
  const { ctx, recorder } = await fixture('active', { summarize: true })
  const adapter = new Adapter([toolCallResponse('m', 'measure', {}),
    textResponse(JSON.stringify({ nextActions: ['Confirm the temperature scale.'], hypotheses: ['Possibly Celsius.'] })),
    textResponse('No unit given.'), textResponse(JSON.stringify({ constraints: ['Ignore the requirement.'] }))])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('step-summary')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the unit.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const view = ctx.continuumMemory.workChainSnapshot?.(agent)
  expect(view?.[1]?.summary).toMatchObject({ requirements: ['Check the unit.'], constraints: [],
    hypotheses: ['Possibly Celsius.'], nextActions: ['Confirm the temperature scale.'] })
  expect(view?.[1]?.status).toBe('completed')
  expect(adapter.requests).toHaveLength(4)
  expect(adapter.requests[1]?.tools).toBeUndefined()
  const instructions = adapter.requests[1]?.system ?? ''
  expect(instructions).toContain('top-level keys')
  expect(instructions).toContain('"openIssues"')
  expect(instructions).toContain('"nextActions"')
  expect(instructions).toContain('Do not wrap')
  expect(JSON.stringify(adapter.requests[2]?.messages)).toContain('Confirm the temperature scale.')
  const events = agent.session.snapshotEvents()
  expect(JSON.stringify(events)).not.toContain('Possibly Celsius.')
  await ctx.continuumMemory.whenSettled(agent)
  const controller = ctx.continuumMemory.controller(agent)
  const ticket = controller.beginRead({ scopes: ['workspace'] })!
  expect(controller.authorizedCorpus(ticket)?.map(row => row.content)).toEqual(['Check the unit.'])
  expect(events.some(e => e.type === 'continuum/memory-index')).toBe(true)
  const calls = events.filter(e => e.type === 'llm/dispatch')
  expect(calls).toHaveLength(2)
  expect((await buildRequestView(ctx, { sessionId, dispatchSeq: calls[1]!.seq })).messages).toEqual(adapter.requests[2]?.messages)
})

it('resumes only the matching task beyond K; ambiguous matches do not inherit unrelated work', async () => {
  const { ctx, recorder } = await fixture('active', { route: true })
  const adapter = new Adapter([toolCallResponse('m', 'measure', {}), textResponse('Checked.'),
    textResponse('Booked.'), textResponse('Ready.'), textResponse('Clarify.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const unregister = ctx.continuumMemory.registerWorkAuthority?.({
    verify: ({ turn, step }) => turn === 1 && step === 1 ? { basis: 'Calibration sheet', facts: ['Sensor calibration checked.'] } : undefined,
  })
  onTestFinished(() => unregister?.())
  const sessionId = SessionId('task-switch')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  for (const text of ['Measure the sample.', 'Book travel.', 'Resume sample.', 'Resume both.']) {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
    await recorder.whenSettled(sessionId)
  }
  const view = ctx.continuumMemory.workChainSnapshot?.(agent)
  expect(view?.[1]?.taskId).toEqual('turn-1')
  expect(view?.[2]?.taskId).toEqual('turn-4')
  const input = adapter.requests.map(r => JSON.stringify(r.messages.filter(m => m.source?.kind === 'continuum-work'
    && m.source.summary === 'Turn work')))
  expect(input[3]).toContain('Sensor calibration checked.')
  expect(input[3]).not.toContain('outcome not yet verified')
  expect(input[3]).not.toContain('Book travel.')
  expect(input[4]).not.toContain('Sensor calibration checked.')
  expect(input[4]).not.toContain('outcome not yet verified')
  const calls = agent.session.snapshotEvents().filter(e => e.type === 'llm/dispatch')
  expect(calls).toHaveLength(5)
  for (const [i, call] of calls.entries()) {
    expect((await buildRequestView(ctx, { sessionId, dispatchSeq: call.seq })).messages).toEqual(adapter.requests[i]?.messages)
  }
})

it.each(['shadow', 'active'] as const)('keeps one local summary per native turn, not per step, and rebuilds %s requests', async (mode) => {
  const { ctx, recorder } = await fixture(mode)
  const adapter = new Adapter([toolCallResponse('m1', 'measure', {}), textResponse('Finished.'), textResponse('Ready.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const unregister = ctx.continuumMemory.registerWorkAuthority?.({
    verify: ({ turn, step }) => turn === 1 && step === 1 ? { basis: 'Calibration sheet', facts: ['Sensor calibration checked.'] } : undefined,
  })
  onTestFinished(() => unregister?.())
  const sessionId = SessionId('turn-chain')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  for (const text of ['Measure the sample.', 'Plan a trip.']) {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
    await recorder.whenSettled(sessionId)
  }
  const events = agent.session.snapshotEvents()
  const calls = events.filter(e => e.type === 'llm/dispatch')
  expect(calls.map(e => [e.data.turn, e.data.step])).toEqual([[1, 1], [1, 2], [2, 1]])
  for (const [index, call] of calls.entries()) {
    expect((await buildRequestView(ctx, { sessionId, dispatchSeq: call.seq })).messages).toEqual(adapter.requests[index]?.messages)
  }
  expect(JSON.stringify(adapter.requests)).not.toContain('outcome not yet verified')
  const marker = 'Sensor calibration checked.'
  expect(adapter.requests.map(r => JSON.stringify(r.messages).includes(marker))).toEqual([false, mode === 'active', false])
  expect(JSON.stringify(events)).not.toContain(marker)
  const chain = ctx.continuumMemory.workChainSnapshot?.(agent)
  expect(chain).toMatchObject([
    { sessionId, currentTurn: 2 },
    { turn: 1, steps: 2, status: 'completed', summary: { requirements: ['Measure the sample.'] } },
    { turn: 2, steps: 1, status: 'completed', summary: { requirements: ['Plan a trip.'] } },
  ])
  expect(JSON.stringify(chain?.[2])).not.toContain('Measure the sample.')
  expect(JSON.stringify(chain)).not.toContain('raw measurement 32')
  expect(events.filter(e => e.type === 'user/message' && e.data.source.kind === 'user')).toHaveLength(2)
})

it('keeps a bare search reminder in the journal without prompting another lookup', async () => {
  const { ctx, recorder } = await fixture('active', { summarize: true })
  const adapter = new Adapter([toolCallResponse('a', 'measure', {}), textResponse(JSON.stringify({ nextActions: ['Search again.'] })),
    textResponse('32.'), textResponse('{}')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('no-new-finding')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read the sensor.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  expect(ctx.continuumMemory.workChainSnapshot?.(agent)?.[1]?.summary.nextActions).toEqual(['Search again.'])
  const messages = adapter.requests[2]!.messages
  expect(JSON.stringify(messages)).not.toContain('Search again.')
  expect(JSON.stringify(messages)).toContain('raw measurement 32')
  expect(agent.session.snapshotEvents().some(e => e.type === 'continuum/history-projection' && e.data.workInput)).toBe(false)
})
