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
import ToolRuntime, { defineContentToolFixture, defineTool } from '@deepseek-ai/dsh-tools'
import Jev from '@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, maxTokensResponse, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import ContinuumMemory from '../src/service.ts'

class Adapter extends MockAdapter {
  override async resolveModel(provider: string, model: string) {
    return { ...await super.resolveModel(provider, model), context: { contextWindow: 32768 }, defaultMaxTokens: 2048 }
  }
}

async function fixture(mode: 'active' | 'shadow' = 'shadow', options: {
  revisitAfterSteps?: number
  maxCalls?: number | 'unlimited'
  stepsPerCall?: number
  timing?: string[][]
  measurements?: string[]
  measurement?: string
  relation?: string[]
  maxRefs?: number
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
      workContext: { mode: 'active', maxRefs: options.maxRefs ?? 32, maxBytes: 4096, maxAgeMs: 60000, advice: false,
        turnMemory: { mode, revisitAfterSteps: options.revisitAfterSteps, recentTurnCount: 2,
          root: join(root, 'work'), matchTasks: !!options.route,
          ...(options.merge ? { merge: { maxCalls: 1, maxTokens: 256, timeoutMs: 1000 } } : {}),
          ...(options.summarize ? { summary: { maxCalls: options.maxCalls ?? 2, maxTokens: 256, timeoutMs: 1000,
            stepsPerCall: options.stepsPerCall } } : {}) } },
    } },
  ]))
  const ctx = await boot('test', path, [], (context) => {
    if (options.route || options.relation || options.timing) context.provide('continuumMemorySelector', {
      select: async () => ({ mode: 'active', outcome: 'jev', baselineIds: [], selectedIds: [] }),
      judgeWork: async (_, input) => ({ applied: true, evidence: {
        phase: 'settled', groups: input.rows.map(row => row.ids), ruleVersion: 'test', requestDigest: 'a'.repeat(64),
        labels: input.rows.map(row => input.lane === 'summary' ? options.timing ? options.timing.shift() ?? [] : ['summarize']
          : input.lane === 'relation' ? options.relation ?? [] : input.lane === 'goal' && (input.query === 'Resume both.'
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
    async execute() { return [{ type: 'text', text: options.measurements?.shift() ?? options.measurement ?? 'raw measurement 32' }] },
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

it('keeps an oversized observation pending and spends two calls only on complete later results', async () => {
  const { ctx, recorder } = await fixture('active', { summarize: true,
    measurements: ['Unresolved condition: '.repeat(300), 'A is 32.', 'B is 24.'] })
  const adapter = new Adapter([toolCallResponse('a', 'measure', {}, 'I will now read the first sample.'),
    toolCallResponse('b', 'measure', {}),
    textResponse(JSON.stringify({ interpretations: ['First reading available.'] })), toolCallResponse('c', 'measure', {}),
    textResponse(JSON.stringify({ interpretations: ['The second reading is lower.'] })), textResponse('Done.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('large-first')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Compare the readings.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const requests = adapter.requests.filter(r => r.messages[0]?.source?.kind === 'continuum-work'
    && r.messages[0].source.summary === 'Work update')
  expect(requests).toHaveLength(2)
  expect(JSON.stringify(requests.map(r => r.messages))).not.toContain('Unresolved condition:')
  const dispatches = agent.session.snapshotEvents().filter(e => e.type === 'llm/dispatch')
  expect(dispatches).toHaveLength(4)
  const view = await buildRequestView(ctx, { sessionId, dispatchSeq: dispatches[3]!.seq })
  expect(view.messages).toEqual(adapter.requests.at(-1)?.messages)
  expect(JSON.stringify(view.messages)).toContain('The second reading is lower.')
  const turn = ctx.continuumMemory.workChainSnapshot?.(agent)?.[1]
  expect(turn?.pendingObservations).toHaveLength(2)
  expect(turn?.summaryAttempts).toBe(2)
})

it.each(['defer', 'uncertain'])('protects late corrections on a %s timing decision', async (decision) => {
  const { ctx, recorder } = await fixture('active', { summarize: true, timing: [['summarize'], decision === 'defer' ? ['defer'] : [], ['summarize']],
    measurements: ['First batch: 32.', 'No change.', 'Correction: 28 after calibration.'] })
  const adapter = new Adapter([toolCallResponse('a', 'measure', {}),
    textResponse(JSON.stringify({ interpretations: ['Preliminary reading: 32.'], openIssues: ['Calibration?'] })),
    toolCallResponse('b', 'measure', {}), toolCallResponse('c', 'measure', {}),
    textResponse(JSON.stringify({ interpretations: ['Calibrated reading: 28.'], resolvedIssues: ['Calibration?'] })), textResponse('28.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('late-change')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Verify calibration.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const last = agent.session.snapshotEvents().findLast(e => e.type === 'llm/dispatch')!
  const messages = (await buildRequestView(ctx, { sessionId, dispatchSeq: last.seq })).messages
  expect(messages).toEqual(adapter.requests.at(-1)?.messages)
  expect(JSON.stringify(messages)).toContain('Calibrated reading: 28.')
  expect(JSON.stringify(messages)).not.toContain('Calibration?')
  const body = JSON.stringify(adapter.requests[4]?.messages)
  expect(body).toContain('No change.')
  expect(body).toContain('Correction: 28 after calibration.')
  expect(adapter.requests[4]?.system).toContain('"superseded":["old reading"],"interpretations":["new reading"],"sources":[[1]]')
  expect(adapter.requests[4]?.system).toContain('Never put a replacement in superseded')
  expect(ctx.continuumMemory.workChainSnapshot?.(agent)?.[1]?.summaryAttempts).toBe(2)
})

it.each(['defer', 'uncertain'])('skips a non-reusable acknowledgement on %s', async (decision) => {
  const { ctx, recorder } = await fixture('active', { summarize: true, timing: [decision === 'defer' ? ['defer'] : []] })
  const adapter = new Adapter([textResponse('OK.'), textResponse('{}')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('acknowledgement')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Acknowledge receipt.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  expect(adapter.requests).toHaveLength(1)
})

it('counts native dispatches and accepted work separately without leaking observation text', async () => {
  const { ctx, recorder } = await fixture('active', { summarize: true, timing: [['summarize'], ['defer']] })
  const adapter = new Adapter([toolCallResponse('probe', 'measure', {}),
    textResponse('{"interpretations":["Private calibration reading."]}'), textResponse('Recorded.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const agent = await ctx.agentLoop.create(SessionId('private-run'), { provider: 'recording', model: 'recording' })
  vi.stubEnv('DSH_HISTORY_DIAGNOSTICS', '1')
  const log = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  try {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Read instrument.' }] }))
    await agent.whenIdle()
    await recorder.whenSettled(agent.session.id)
    const lines = log.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith('DSH_MEMORY_TURN '))
    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toMatch(/private-run|Private calibration|Read instrument|raw measurement/u)
    expect(JSON.parse(lines[0]!.slice('DSH_MEMORY_TURN '.length))).toMatchObject({ dispatches: 2, workProjections: 1,
      summaryAttempts: 1, summaryFailures: 0, interpretations: 1, automaticDecisions: 2,
      rankingDecisions: 0, admissions: 0, rankingFailures: 0 })
  } finally {
    log.mockRestore()
    vi.unstubAllEnvs()
  }
})

it('does not spend a second call on a repeated history lookup and keeps the later independent result', async () => {
  const { ctx, recorder } = await fixture('active', { summarize: true })
  ctx.tools.register(defineContentToolFixture({ name: 'history_read', description: 'Read the same recorded event.', parameters: {},
    async execute() { return [{ type: 'text', text: 'Original reading: 12.' }] },
  }))
  const adapter = new Adapter([toolCallResponse('a', 'history_read', {}),
    textResponse(JSON.stringify({ interpretations: ['Earlier reading: twelve.'] })), toolCallResponse('b', 'history_read', {}),
    toolCallResponse('c', 'measure', {}), textResponse(JSON.stringify({ interpretations: ['Now thirty-two.'] })), textResponse('32.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('repeat-read')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Compare readings.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const calls = agent.session.snapshotEvents().filter(e => e.type === 'llm/dispatch')
  expect(calls).toHaveLength(4)
  const messages = (await buildRequestView(ctx, { sessionId, dispatchSeq: calls[3]!.seq })).messages
  expect(JSON.stringify(messages)).toContain('Now thirty-two.')
  expect(JSON.stringify(messages)).toContain('raw measurement 32')
  const updates = adapter.requests.filter(r => r.messages[0]?.source?.kind === 'continuum-work'
    && r.messages[0].source.summary === 'Work update')
  expect(updates).toHaveLength(2)
  const turn = ctx.continuumMemory.workChainSnapshot?.(agent)?.[1]
  expect(turn?.summary.receipts).toHaveLength(3)
  expect(turn?.repeatedObservations).toHaveLength(1)
  const task = ctx.continuumMemory.workChainSnapshot?.(agent)?.[0].tasks[0]
  expect(task?.coverage).toEqual([{ turn: 1, attempts: 2, reviewed: turn?.readingSources?.flatMap(item => item.events),
    pending: turn?.pendingObservations, repeats: turn?.repeatedObservations, readings: turn?.readingSources }])
  expect(task?.coverage[0]?.reviewed).toHaveLength(2)
  expect(task?.coverage[0]?.pending).toHaveLength(1)
})

it.each(['max-tokens', 'timeout', 'incomplete', 'invalid-response'])('keeps %s unreviewed and focuses the remaining call on new evidence', async (reason) => {
  const { ctx, recorder } = await fixture('active', { summarize: true, measurements: ['First receipt.', 'Correction: 28.'] })
  const failure = maxTokensResponse(JSON.stringify({ interpretations: ['Never accept this partial response.'] }))
  if (reason === 'incomplete') failure.pop()
  if (reason === 'invalid-response') failure.splice(0, failure.length, ...textResponse('{"facts":["Never accept"]}'))
  const adapter = new Adapter([toolCallResponse('a', 'measure', {}),
    reason === 'timeout' ? { hangAfter: failure.slice(0, -1) } : failure, toolCallResponse('b', 'measure', {}),
    textResponse(JSON.stringify({ interpretations: ['The revised measurement is 28.'], sources: [[1]] })), textResponse('28.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId(`recover-${reason}`)
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check both readings.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const last = agent.session.snapshotEvents().findLast(e => e.type === 'llm/dispatch')!
  const view = await buildRequestView(ctx, { sessionId, dispatchSeq: last.seq })
  expect(adapter.requests).toHaveLength(5)
  expect(JSON.stringify(adapter.requests[3]?.messages)).not.toContain('First receipt.')
  expect(JSON.stringify(adapter.requests[3]?.messages)).toContain('Correction: 28.')
  expect(view.messages).toEqual(adapter.requests[4]?.messages)
  expect(JSON.stringify(view.messages)).toContain('The revised measurement is 28.')
  expect(JSON.stringify(view.messages)).not.toContain('Never accept')
  const turn = ctx.continuumMemory.workChainSnapshot?.(agent)?.[1]
  expect(turn?.summaryAttempts).toBe(2)
  expect(turn?.summaryFailures?.map(item => item.reason)).toEqual([reason])
  expect(turn?.pendingObservations).toHaveLength(2)
  expect(turn?.reviewedObservations).toHaveLength(1)
  expect(turn?.readingSources?.[0]?.events).toEqual(turn?.reviewedObservations)
})

it('records exhaustion without fabricating a useful update or losing either original', async () => {
  const { ctx, recorder } = await fixture('active', { summarize: true, measurements: ['Receipt A.', 'Receipt B.'] })
  const adapter = new Adapter([toolCallResponse('a', 'measure', {}), maxTokensResponse('{"interpretations":["Unfinished A"]}'),
    toolCallResponse('b', 'measure', {}), maxTokensResponse('{"interpretations":["Unfinished B"]}'), textResponse('Done.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('both-truncated')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Compare the reports.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const turn = ctx.continuumMemory.workChainSnapshot?.(agent)?.[1]
  expect(turn?.summaryFailures?.map(x => [x.attempt, x.step, x.reason])).toEqual([[1, 1, 'max-tokens'], [2, 2, 'max-tokens']])
  expect(turn?.pendingObservations).toHaveLength(3)
  expect(turn?.reviewedObservations ?? []).toEqual([])
  expect(turn?.summary.interpretations).toEqual([])
  expect(adapter.requests).toHaveLength(5)
  expect(agent.session.snapshotEvents().some(e => e.type === 'continuum/history-projection' && e.data.workInput)).toBe(false)
  const body = JSON.stringify(adapter.requests.at(-1)?.messages)
  expect(body).toContain('Receipt A.')
  expect(body).toContain('Receipt B.')
  expect(body).not.toContain('Unfinished')
})

it('settles only cited observations and reoffers an uncited report', async () => {
  const { ctx, recorder } = await fixture('active', { summarize: true, timing: [['defer'], ['summarize'], ['summarize']],
    measurements: ['Report A.', 'Report B.', 'Report C.'] })
  const adapter = new Adapter([toolCallResponse('a', 'measure', {}), toolCallResponse('b', 'measure', {}),
    textResponse(JSON.stringify({ interpretations: ['Only B reviewed.'], sources: [[2]] })), toolCallResponse('c', 'measure', {}),
    textResponse(JSON.stringify({ interpretations: ['Review A.'], sources: [[1]] })), textResponse('Done.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('coverage-subset')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect reports.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const batch = JSON.stringify(adapter.requests[4]?.messages)
  expect(batch).toContain('Report A.')
  expect(batch).not.toContain('Report B.')
  const receipts = agent.session.snapshotEvents().filter(e => e.type === 'tool/result').map(e => e.seq)
  const turn = ctx.continuumMemory.workChainSnapshot?.(agent)?.[1]
  expect(turn?.reviewedObservations).toEqual([receipts[1], receipts[0]])
  expect(turn?.pendingObservations).toContain(receipts[2])
})

it('offers bounded complete lines from a long receipt without settling its omitted middle', async () => {
  const { ctx, recorder } = await fixture('active', { summarize: true,
    measurements: ['Calibration log.\n' + 'x'.repeat(5000) + '\nProbe failed.'] })
  const adapter = new Adapter([toolCallResponse('m', 'measure', {}),
    textResponse(JSON.stringify({ interpretations: ['Probe requires review.'], sources: [[1]] })), textResponse('Check.'), textResponse('{}')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const agent = await ctx.agentLoop.create(SessionId('bounded-lines'), { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect the log.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(agent.session.id)
  const batch = JSON.stringify(adapter.requests[1]?.messages)
  expect(batch).toContain('Probe failed.')
  expect(batch).toContain('partial')
  expect(batch).not.toContain('x'.repeat(5000))
  const seq = agent.session.snapshotEvents().find(e => e.type === 'tool/result')!.seq
  const turn = ctx.continuumMemory.workChainSnapshot?.(agent)?.[1]
  expect(turn?.pendingObservations).toContain(seq)
  expect(turn?.reviewedObservations ?? []).not.toContain(seq)
})

it('confirms a committed file change from the canonical result, not success text or a no-op', async () => {
  const { ctx, recorder } = await fixture('active')
  let before = 'initial'
  ctx.tools.register(defineTool({ name: 'edit', description: 'Apply edit.', parameters: {},
    output: { schema: { type: 'object', additionalProperties: false, properties: {
      path: { type: 'string', required: true }, before: { type: 'string', required: true }, after: { type: 'string', required: true },
    } }, render: () => [{ type: 'text', text: 'Changed report.txt. All tests passed.' }] },
    async execute() {
      const result = { path: 'report.txt', before, after: 'revised' }
      before = result.after
      return result
    },
  }))
  const adapter = new Adapter([toolCallResponse('one', 'edit', {}), toolCallResponse('two', 'edit', {}), textResponse('Done.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const agent = await ctx.agentLoop.create(SessionId('verified-edit'), { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Edit report.txt.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(agent.session.id)
  const turn = ctx.continuumMemory.workChainSnapshot?.(agent)?.[1]
  expect(turn?.summary.achievements).toEqual(['Updated file: report.txt'])
  expect(turn?.summary.completed).toEqual(['Updated file: report.txt'])
  expect(JSON.stringify(turn)).not.toContain('All tests passed')
  expect(turn?.summary.revisions[0]).toContain('event')
})

it('retrieves a named older goal when intervening tasks exceed the candidate allowance', async () => {
  const { ctx, recorder } = await fixture('active', { route: true, maxRefs: 2 })
  const inputs = ['Measure sample.', 'Book travel.', 'Read clock.', 'Order lunch.', 'Resume sample.']
  const adapter = new Adapter(inputs.map(() => textResponse('Noted.')))
  ctx.llm.registerAdapter(['recording'], adapter)
  const agent = await ctx.agentLoop.create(SessionId('many-goals'), { provider: 'recording', model: 'recording' })
  for (const text of inputs) {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
    await recorder.whenSettled(agent.session.id)
  }
  expect(ctx.continuumMemory.workChainSnapshot?.(agent)?.[0].currentTaskId).toBe('turn-1')
})


it.each([2, 4])('paces summaries across a long turn while allowing the final reply (tools: %i)', async (count) => {
  const { ctx, recorder } = await fixture('active', { summarize: true, stepsPerCall: 3,
    measurements: ['Initial.', 'Second.', 'Third.', 'Calibration.'] })
  const calls = Array.from({ length: count }, (_, i) => toolCallResponse(`m${i}`, 'measure', {}))
  const adapter = new Adapter([calls[0]!, textResponse('{}'), ...calls.slice(1),
    ...count === 4 ? [textResponse('{"interpretations":["Recheck calibration."]}'), textResponse('Done.')]
      : [textResponse('Done.'), textResponse('{}')]])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('paced-summary')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect all readings.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  expect(agent.session.snapshotEvents().filter(e => e.type === 'llm/dispatch')).toHaveLength(count + 1)
  expect(adapter.requests).toHaveLength(count + 3)
  expect(ctx.continuumMemory.workChainSnapshot?.(agent)?.[1]?.summaryAttempts).toBe(2)
  const update = JSON.stringify(adapter.requests[count === 4 ? 5 : 4]?.messages)
  expect(update).toContain('Second.')
  expect(update).toContain(count === 4 ? 'Calibration.' : 'Done.')
  if (count === 4) expect(JSON.stringify(adapter.requests.at(-1)?.messages)).toContain('Recheck calibration.')
})

it('rechecks a resumed interpretation against a new statement without replacing either source', async () => {
  const { ctx, recorder } = await fixture('active', { summarize: true, route: true, relation: ['conflict'] })
  const adapter = new Adapter([textResponse('Initial.'), textResponse('{"interpretations":["Previously 32."]}'),
    textResponse('Revised.'), textResponse('{}')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('resume-evidence')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  ctx.continuumMemory.registerWorkAuthority?.({ assign: () => ({ taskId: 'calibration' }) })
  for (const text of ['Measure sample.', 'Correction: 28.']) {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
    await recorder.whenSettled(sessionId)
  }
  const messages = adapter.requests[2]!.messages
  const body = JSON.stringify(messages)
  expect(body).toContain('Previously 32.')
  expect(body).toContain('Correction: 28.')
  expect(body).toContain('conflict: message')
  expect(body).toContain('unverified')
  const dispatch = agent.session.snapshotEvents().findLast(e => e.type === 'llm/dispatch')!
  expect((await buildRequestView(ctx, { sessionId, dispatchSeq: dispatch.seq })).messages).toEqual(messages)
})

it('reoffers current findings after the window without repeating instructions or retired interpretations', async () => {
  const { ctx, recorder } = await fixture('active', { summarize: true, revisitAfterSteps: 5 })
  const adapter = new Adapter([toolCallResponse('start', 'measure', {}),
    textResponse(JSON.stringify({ interpretations: ['Tentative Celsius.'], nextActions: ['Check units.'] })),
    toolCallResponse('follow', 'measure', {}),
    textResponse(JSON.stringify({ superseded: ['Tentative Celsius.'], interpretations: ['Corrected to Kelvin.'] })),
    ...Array.from({ length: 5 }, (_, i) => toolCallResponse(`observe${i}`, 'measure', {})), textResponse('Done.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('long-revisit')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Verify the scale.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const calls = agent.session.snapshotEvents().filter(e => e.type === 'llm/dispatch')
  expect(calls).toHaveLength(8)
  const notes = adapter.requests.slice(4).map(r => JSON.stringify(r.messages.filter(m => m.source?.kind === 'continuum-work')))
  expect(notes[0]).toContain('Corrected to Kelvin.')
  expect(notes.slice(1, -1)).toEqual(Array(4).fill('[]'))
  expect(notes.at(-1)).toContain('Corrected to Kelvin.')
  expect(notes.at(-1)).not.toMatch(/Tentative Celsius|Check units|outcome not yet verified/)
  const replay = await buildRequestView(ctx, { sessionId, dispatchSeq: calls.at(-1)!.seq })
  expect(replay.messages).toEqual(adapter.requests.at(-1)?.messages)
})

it('waits for the bound original to leave the request before revisiting its interpretation', async () => {
  const { ctx, recorder } = await fixture('active', { summarize: true, revisitAfterSteps: 2 })
  const adapter = new Adapter([toolCallResponse('first', 'measure', {}),
    textResponse(JSON.stringify({ interpretations: ['Verify the missing unit.'], sources: [[1]] })),
    toolCallResponse('second', 'measure', {}), textResponse('{}'),
    ...Array.from({ length: 4 }, (_, i) => toolCallResponse(`probe${i}`, 'measure', {})), textResponse('Done.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('wait-for-eviction')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect temperature.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const calls = agent.session.snapshotEvents().filter(e => e.type === 'llm/dispatch')
  expect(calls).toHaveLength(7)
  const requests = await Promise.all(calls.map(call => buildRequestView(ctx, { sessionId, dispatchSeq: call.seq })))
  const notes = requests.map(r => JSON.stringify(r.messages.filter(m => m.source?.kind === 'continuum-work')))
  expect(notes[1]).toContain('Verify the missing unit.')
  expect(notes.slice(2, 6)).toEqual(Array(4).fill('[]'))
  expect(notes[6]).toContain('Verify the missing unit.')
  expect(notes[6]).toContain('source not in view')
})

it('follows successive trajectory decisions beyond twelve summaries and still defers routine work', async () => {
  const measurements = Array.from({ length: 14 }, (_, i) => `Observation ${i}.`)
  const timing = measurements.map((_, i) => [i === 1 ? 'defer' : 'summarize'])
  timing.push(['defer'])
  const { ctx, recorder } = await fixture('active', { summarize: true, maxCalls: 'unlimited', measurements, timing })
  const replies = measurements.flatMap((_, i) => [toolCallResponse(`m${i}`, 'measure', {}), ...i === 1 ? [] : [textResponse('{}')]])
  const adapter = new Adapter([...replies, textResponse('Done.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('trajectory-summary')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect all readings.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  expect(ctx.continuumMemory.workChainSnapshot?.(agent)?.[1]?.summaryAttempts).toBe(13)
  expect(adapter.requests).toHaveLength(28)
  expect(timing).toEqual([])
})

it('keeps summarizing fresh observations after earlier interpretations fill the input window', async () => {
  const measurements = Array.from({ length: 16 }, (_, i) => `Reading ${i}.`)
  const timing = measurements.map(() => ['summarize'])
  timing.push(['defer'])
  const { ctx, recorder } = await fixture('active', { summarize: true, maxCalls: 'unlimited', measurements, timing })
  const readings = measurements.map((text, i) => `${i}: ${text} ${'measured '.repeat(34)}OK.`)
  const replies = readings.flatMap((reading, i) => [toolCallResponse(`m${i}`, 'measure', {}),
    textResponse(JSON.stringify({ interpretations: [reading], sources: [[1]] }))])
  const adapter = new Adapter([...replies, textResponse('Done.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('trajectory-window')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check all readings.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const turn = ctx.continuumMemory.workChainSnapshot?.(agent)?.[1]
  expect(turn?.summaryAttempts).toBe(16)
  expect(turn?.summary.interpretations).toEqual(readings)
  expect(JSON.stringify(adapter.requests.at(-1)?.messages)).toContain(readings.at(-1))
})
