/** Real Loader, JSONL persistence, System One HTTP and main-model composition. */
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { fileURLToPath } from 'node:url'
import { boot, loadOptionalPatches } from '@deepseek-ai/dsh-app-boot'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { buildRequestView, installRequestDispatchRecorder } from '@deepseek-ai/dsh-session-query'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import ContinuumMemory, { ContinuumRequestHistory, MemoryId } from '@deepseek-ai/dsh-continuum'
import Jev, { validateJevRequest, type JevRequest, type JevResponse } from '@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import ContinuumJev from '../src/index.ts'
import { bundledTaxonomy, loadTaxonomy } from '../src/taxonomy.ts'

const bundledTaxonomySnapshot = loadTaxonomy(bundledTaxonomy)

class BoundedAdapter extends MockAdapter {
  override async resolveModel(provider: string, model: string) {
    return { ...await super.resolveModel(provider, model), context: { contextWindow: 32768 }, defaultMaxTokens: 2048 }
  }
}
import { expect, it, vi } from 'vitest'

it.each(['elapsed', 'active-time'])('honours the evaluation recall clock %s across an idle tool interval', async (mode) => {
  const root = await mkdtemp(join(tmpdir(), 'continuum-clock-'))
  let ctx: Context | undefined
  try {
    vi.stubEnv('CONTINUUM_JEV_RECALL_CLOCK', mode === 'elapsed' ? undefined : mode)
    vi.stubEnv('CONTINUUM_JEV_MAX_RECALL_QUESTIONS', mode === 'elapsed' ? undefined : '48')
    vi.stubEnv('CONTINUUM_MEMORY_TAGS_PATH', fileURLToPath(new URL('../config/l1-memory-tags-interface-children.json', import.meta.url)))
    const path = fileURLToPath(new URL('../../../../deploy/evaluation.patch.yml', import.meta.url))
    const insert = (loadOptionalPatches('test', path) ?? []).flatMap(row => row.insert ?? [])
      .filter(entry => entry.id === 'continuum-jev').map(entry => ({ ...entry, name: 'cordis:relevance' }))
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, JSON.stringify([{ id: 'sessions', name: 'cordis:sessions' }]))
    ctx = await boot('test', configPath, [{ insert }], (context) => {
      Object.assign(context.loader.builtins, { relevance: ContinuumJev, sessions: SessionStore })
    })
    const selector = ctx.get('continuumMemorySelector')!
    expect(selector.runtimeConfiguration?.().mode).toBe('active')
    const session = ctx.sessions.create(SessionId('clock-evaluation'))
    session.append('turn/start', { turn: 1 })
    const agent = { session } as import('@deepseek-ai/dsh-agent').Agent
    if (mode === 'elapsed') {
      expect(selector.beginRecall === undefined).toBe(true)
    } else {
      let now = 0
      const timer = vi.spyOn(performance, 'now').mockImplementation(() => now)
      try {
        const close = selector.beginRecall?.(agent, 1)
        now += 6000
        expect(close?.()).toBe(360_000 - 6_000)
        now += 240000
        expect(selector.beginRecall?.(agent, 1)()).toBe(360_000 - 6_000)
      } finally { timer.mockRestore() }
    }
  } finally {
    vi.unstubAllEnvs()
    await ctx?.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['active', 'shadow'] as const)('uses the recorded attempt to break a repeated inspection without a Jev vote (%s)', async (mode) => {
  const root = await mkdtemp(join(tmpdir(), 'continuum-next-work-'))
  let ctx: Context | undefined
  let recorder: ReturnType<typeof installRequestDispatchRecorder> | undefined
  try {
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, JSON.stringify([
      { id: 'projection', name: 'cordis:projection' }, { id: 'llm', name: 'cordis:llm' }, { id: 'sessions', name: 'cordis:sessions' },
      { id: 'persistence', name: 'cordis:persistence', config: { root: join(root, 'sessions'), compression: 'none' } },
      { id: 'prompt', name: 'cordis:prompt' }, { id: 'tools', name: 'cordis:tools' }, { id: 'agents', name: 'cordis:agents' },
      { id: 'loop', name: 'cordis:loop', config: { agents: [] } },
      { id: 'jev', name: 'cordis:jev', config: { endpoint: 'http://127.0.0.1:1', model: 'fixture' } },
      { id: 'continuum-memory', name: 'cordis:memory', config: {
        enabled: true, mode: 'active', admission: 'explicit', scopes: ['workspace'],
        evidencePlan: { mode: 'active' }, historyRetainTokens: 2048,
        workContext: { mode, maxRefs: 32, maxBytes: 4096, maxAgeMs: 60000, advice: true, longTaskEvidence: true },
      } },
    ]))
    ctx = await boot('test', configPath, [], (context) => {
      Object.assign(context.loader.builtins, {
        projection: SessionProjectionRegistry, llm: LlmRuntime, sessions: SessionStore, persistence: JsonlSessionPersistence,
        prompt: SystemPrompt, tools: ToolRuntime, agents: AgentRegistry, loop: AgentLoop, jev: Jev, memory: ContinuumMemory,
      })
    })
    recorder = installRequestDispatchRecorder(ctx)
    ctx.tools.register(defineContentToolFixture({ name: 'bash', description: 'Record an operation.',
      parameters: { command: { type: 'string', required: true } },
      async execute({ command }) { return [{ type: 'text', text: command === 'cat notes' ? 'same finding' : 'exit status unknown' }] },
    }))
    const commands = ['cd app && apply_patch < change', 'cat notes', 'cat notes', 'cat notes']
    const adapter = new BoundedAdapter([...commands.map((command, i) => toolCallResponse(`op-${i}`, 'bash', { command })), textResponse('end')])
    ctx.llm.registerAdapter(['recording'], adapter)
    const sessionId = SessionId('work-progress')
    const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the edit.' }] }))
    await agent.whenIdle()
    await recorder.whenSettled(sessionId)
    expect(adapter.requests).toHaveLength(5)
    const notices = adapter.requests.map(r => r.messages.filter(m => m.source?.kind === 'continuum-work'))
    expect(notices.map(row => row.length)).toEqual(mode === 'active' ? [0, 0, 0, 1, 0] : [0, 0, 0, 0, 0])
    if (mode === 'active') {
      expect(JSON.stringify(notices[3])).toContain('attempt')
      const call = agent.session.snapshotEvents().find(e => e.type === 'llm/dispatch' && e.data.step === 4)
      if (!call) throw new Error('Missing work dispatch')
      expect((await buildRequestView(ctx, { sessionId, dispatchSeq: call.seq })).messages).toEqual(adapter.requests[3]?.messages)
    }
  } finally {
    recorder?.()
    await ctx?.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([false, true])('reconstructs five native groups across oversized responses, task chain: %s', async (chain) => {
  const root = await mkdtemp(join(tmpdir(), 'continuum-tool-rounds-'))
  let ctx: Context | undefined
  let recorder: ReturnType<typeof installRequestDispatchRecorder> | undefined
  try {
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, JSON.stringify([
      { id: 'projection', name: 'cordis:projection' }, { id: 'llm', name: 'cordis:llm' }, { id: 'sessions', name: 'cordis:sessions' },
      { id: 'persistence', name: 'cordis:persistence', config: { root: join(root, 'sessions'), compression: 'none' } },
      { id: 'prompt', name: 'cordis:prompt' }, { id: 'tools', name: 'cordis:tools' }, { id: 'agents', name: 'cordis:agents' },
      { id: 'loop', name: 'cordis:loop', config: { agents: [] } },
      { id: 'jev', name: 'cordis:jev', config: { endpoint: 'http://127.0.0.1:1', model: 'fixture' } },
      { id: 'continuum-memory', name: 'cordis:memory', config: {
        enabled: true, mode: 'active', admission: 'explicit', scopes: ['workspace'],
        evidencePlan: { mode: 'active' }, historyRetainTokens: 128,
        workContext: { mode: 'active', maxRefs: chain ? 6 : 64, maxBytes: 4096, maxAgeMs: 60000, advice: false,
          ...(chain ? { longTaskEvidence: true } : {}) },
      } },
    ]))
    ctx = await boot('test', configPath, [], (context) => {
      Object.assign(context.loader.builtins, {
        projection: SessionProjectionRegistry, llm: LlmRuntime, sessions: SessionStore, persistence: JsonlSessionPersistence,
        prompt: SystemPrompt, tools: ToolRuntime, agents: AgentRegistry, loop: AgentLoop, jev: Jev, memory: ContinuumMemory,
      })
    })
    recorder = installRequestDispatchRecorder(ctx)
    ctx.tools.register(defineContentToolFixture({ name: 'bash', description: 'Simulate a workspace command.',
      parameters: { command: { type: 'string', required: true } },
      async execute({ command }) {
        const text = command === 'git switch -c feature' ? 'Created branch feature'
          : command === 'cat a' || command === 'git diff' ? 'Previous finding' : `${command}: ${'data '.repeat(500)}`
        return [{ type: 'text', text }]
      },
    }))
    const commands = ['git switch -c feature', chain ? 'git diff' : 'cat a', 'cat b', 'cat c', 'cat d', 'cat e', 'cat f', 'git switch main']
    const adapter = new BoundedAdapter([...commands.map((command, i) => toolCallResponse(`cmd-${i}`, 'bash', { command })),
      textResponse('done')])
    ctx.llm.registerAdapter(['recording'], adapter)
    const sessionId = SessionId('native-tool-rounds')
    const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Prepare and check the workspace.' }] }))
    await agent.whenIdle()
    await recorder.whenSettled(sessionId)
    expect(adapter.requests).toHaveLength(9)
    const toolIds = (index: number) => adapter.requests[index]?.messages.flatMap(m => m.role === 'tool' ? [m.toolCallId] : [])
    expect(toolIds(5)).toEqual(['cmd-0', 'cmd-1', 'cmd-2', 'cmd-3', 'cmd-4'])
    expect(toolIds(7)).toEqual([chain ? 'cmd-1' : 'cmd-0', 'cmd-2', 'cmd-3', 'cmd-4', 'cmd-5', 'cmd-6'])
    if (chain) {
      const call = agent.session.snapshotEvents().find(event => event.type === 'llm/dispatch' && event.data.step === 8)
      if (!call) throw new Error('Missing task dispatch')
      expect((await buildRequestView(ctx, { sessionId, dispatchSeq: call.seq })).messages).toEqual(adapter.requests[7]?.messages)
    }
    expect(toolIds(8)).toEqual(['cmd-3', 'cmd-4', 'cmd-5', 'cmd-6', 'cmd-7'])
    const native = agent.session.deriveMessages()
    const result = native.find(m => m.role === 'tool' && m.toolCallId === 'cmd-1')
    const original = native.find(m => m.role === 'assistant' && m.content.some(b => b.type === 'tool-call' && b.id === 'cmd-1'))
    if (!result || !original) throw new Error('Missing original tool group')
    const ids = [original.id, result.id]
    const point = { turn: 1, step: 10 }
    const replay: unknown = ctx.get('requestHistory')
    if (!(replay instanceof ContinuumRequestHistory)) throw new Error('Missing Continuum history')
    replay.bindWork(agent.session, { ...point, current: () => true, groups: [{ ids, priority: 1 }],
      evidence: { phase: 'settled', ruleVersion: 'fixture', requestDigest: 'fixture', groups: [ids], labels: [['finding']] } })
    const preview = replay.preview(agent.session, native, point)
    expect(preview).toContain(original)
    expect(preview).toContain(result)
    expect(replay.preview(agent.session, native.filter(m => m.id !== result.id), point)).not.toContain(original)
    const latest = native.find(m => m.role === 'tool' && m.toolCallId === 'cmd-7')
    const latestCall = native.find(m => m.role === 'assistant' && m.content.some(b => b.type === 'tool-call' && b.id === 'cmd-7'))
    if (latest?.role !== 'tool' || !latestCall) throw new Error('Missing final tool group')
    const changed = { ...latest, content: [{ type: 'text' as const, text: 'Altered result' }] }
    const groups = [{ ids: [latestCall.id, latest.id], priority: 0 }]
    replay.bindWork(agent.session, { ...point, current: () => true, groups })
    const altered = replay.preview(agent.session, native.map(m => m === latest ? changed : m), point)
    expect(altered).not.toContain(changed)
    expect(altered).not.toContain(latestCall)
    expect(replay.preview(agent.session, native, point, [createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: 'Do not use my history.' }] })])).not.toContain(latest)
    const dispatch = agent.session.snapshotEvents().findLast(event => event.type === 'llm/dispatch')
    if (!dispatch) throw new Error('Missing request dispatch')
    const view = await buildRequestView(ctx, { sessionId, dispatchSeq: dispatch.seq })
    expect(view.messages).toEqual(adapter.requests.at(-1)?.messages)
  } finally {
    recorder?.()
    await ctx?.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([false, true, 'dates'] as const)('reconstructs independently selected history sets at dispatch (joint: %s)', async (joint) => {
  const root = await mkdtemp(join(tmpdir(), 'continuum-joint-history-'))
  let ctx: Context | undefined
  let recorder: ReturnType<typeof installRequestDispatchRecorder> | undefined
  try {
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, JSON.stringify([
      { id: 'projection', name: 'cordis:projection' }, { id: 'llm', name: 'cordis:llm' }, { id: 'sessions', name: 'cordis:sessions' },
      { id: 'persistence', name: 'cordis:persistence', config: { root: join(root, 'sessions'), compression: 'none' } },
      { id: 'prompt', name: 'cordis:prompt' }, { id: 'tools', name: 'cordis:tools' }, { id: 'agents', name: 'cordis:agents' },
      { id: 'loop', name: 'cordis:loop', config: { agents: [] } },
      { id: 'jev', name: 'cordis:jev', config: { endpoint: 'http://127.0.0.1:1', model: 'fixture', providerId: 'fixture-provider' } },
      { id: 'continuum-jev', name: 'cordis:relevance', config: {
        mode: 'active', selection: 'rank', evidenceSelection: true, sessionDataClasses: ['workspace'],
        workDecision: { mode: 'active', maxQuestions: 128, maxWaitMs: 4000, historyWaitMs: 60000, logOdds: 2, ruleVersion: 'groups' },
        privacyPolicy: { mode: 'controlled', approvedRemoteIds: ['fixture-provider'], approvedRemoteDataClasses: ['workspace'] },
      } },
      { id: 'continuum-memory', name: 'cordis:memory', config: {
        enabled: true, mode: 'active', admission: 'explicit', scopes: ['workspace'],
        evidencePlan: { mode: 'active', groupedEvidence: true, verifyPremises: true, pointBudget: 16 }, historyRetainTokens: 2048,
        workContext: { mode: 'active', maxRefs: 128, maxBytes: 16384, maxAgeMs: 86400000, advice: false, recallBudgetRanges: true },
      } },
    ]))
    ctx = await boot('test', configPath, [], (context) => {
      Object.assign(context.loader.builtins, {
        projection: SessionProjectionRegistry, llm: LlmRuntime, sessions: SessionStore, persistence: JsonlSessionPersistence,
        prompt: SystemPrompt, tools: ToolRuntime, agents: AgentRegistry, loop: AgentLoop,
        jev: Jev, relevance: ContinuumJev, memory: ContinuumMemory,
      })
    })
    recorder = installRequestDispatchRecorder(ctx)
    const provider = ctx.jev
    const judge = vi.spyOn(provider, 'decide').mockImplementation(async (request) => {
      const spec = provider.resolve(request)
      const answers = Object.fromEntries(Object.entries(request.questions)
        .map(([key, question]): [string, JevResponse['answers'][string]] => {
          if (question.type !== 'choice') return [key, { type: 'noul' as const, noul: 0.01 }]
          const options = Object.keys(question.criteria)
          const match = joint && key === 'work' && JSON.stringify(request.state).includes('Where did I redeem')
          const choice = match && options.includes('joint_0_1_2') ? 'joint_0_1_2' : options[0]!
          const weights = options.map(option => option === choice && choice.startsWith('joint_') ? 30 : 1)
          const total = weights.reduce<number>((sum, value) => sum + value, 0)
          const probabilities = Object.fromEntries(options.map((option, i) => [option, weights[i]! / total]))
          return [key, { type: 'choice' as const, choice, confidence: probabilities[choice]!, probabilities }]
        }))
      return { kind: 'ok', spec, response: { model: 'fixture', answers } }
    })
    const dated = 'I visited the Elm counter yesterday.'
    const messages = ['I used Elm Rewards.', 'I redeemed the voucher.', 'I shop at Elm.', 'Note one.', 'Note two.',
      'Note three.', 'Note four.', joint === 'dates' ? dated : 'Note five.', 'Where did I redeem the voucher?']
    const adapter = new BoundedAdapter(messages.map(() => textResponse('Understood.')))
    ctx.llm.registerAdapter(['recording'], adapter)
    const sessionId = SessionId('complete-optional-group')
    const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
    const ids: string[] = []
    for (const text of messages) {
      const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
      ids.push(message.id)
      agent.followup(message)
      await agent.whenIdle()
      await recorder.whenSettled(sessionId)
      if (text === dated) {
        const event = agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.id === message.id)
        if (!event) throw new Error('Missing source statement')
        const source = { sessionId, eventSeq: event.seq }
        ctx.continuumMemory.create(agent, { id: MemoryId('visit'), kind: 'fact', scope: 'workspace', content: text,
          sourceRefs: [source], sourceTimes: [{ source, role: 'user', messageIndex: 0, rawMessageIndex: 0, sourceSessionIndex: 7,
            statementTime: { raw: '2024-03-01', value: '2024-03-01', precision: 'day', granularity: 'session', zone: 'unspecified' } }] })
      }
    }
    expect(adapter.requests).toHaveLength(messages.length)
    expect(judge.mock.calls.some(([request]) => request.questions.work?.type === 'choice'
      && 'joint_0_1_2' in request.questions.work.criteria)).toBe(true)
    const last = adapter.requests.at(-1)!.messages
    expect(last.filter(m => m.source?.kind === 'user').map(m => m.id)).toEqual(joint ? ids : ids.slice(3))
    const hints = last.filter(m => m.source?.kind === 'continuum-work' && m.source.summary === 'Source dates')
    expect(hints).toHaveLength(joint === 'dates' ? 1 : 0)
    if (joint === 'dates') {
      expect(JSON.stringify(hints[0]?.content)).toContain('yesterday=2024-02-29')
      expect(last.find(m => m.id === ids[7])?.content).toEqual([{ type: 'text', text: dated }])
    }
    const dispatch = agent.session.snapshotEvents().findLast(event => event.type === 'llm/dispatch')
    if (!dispatch) throw new Error('Missing dispatch')
    expect((await buildRequestView(ctx, { sessionId, dispatchSeq: dispatch.seq })).messages).toEqual(last)
  } finally {
    vi.restoreAllMocks()
    recorder?.()
    await ctx?.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([1, 8192])('keeps five recorded inference rounds without refreshing inherited input (optional budget %i)', async (historyRetainTokens) => {
  const root = await mkdtemp(join(tmpdir(), 'continuum-round-history-'))
  let ctx: Context | undefined
  let recorder: ReturnType<typeof installRequestDispatchRecorder> | undefined
  try {
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, JSON.stringify([
      { id: 'projection', name: 'cordis:projection' }, { id: 'llm', name: 'cordis:llm' }, { id: 'sessions', name: 'cordis:sessions' },
      { id: 'persistence', name: 'cordis:persistence', config: { root: join(root, 'sessions'), compression: 'none' } },
      { id: 'prompt', name: 'cordis:prompt' }, { id: 'tools', name: 'cordis:tools' }, { id: 'agents', name: 'cordis:agents' },
      { id: 'loop', name: 'cordis:loop', config: { agents: [] } },
      { id: 'jev', name: 'cordis:jev', config: { endpoint: 'http://127.0.0.1:1', model: 'fixture' } },
      { id: 'continuum-memory', name: 'cordis:memory', config: {
        enabled: true, mode: 'active', admission: 'explicit', scopes: ['workspace'],
        evidencePlan: { mode: 'active' }, historyRetainTokens,
      } },
    ]))
    ctx = await boot('test', configPath, [], (context) => {
      Object.assign(context.loader.builtins, {
        projection: SessionProjectionRegistry, llm: LlmRuntime, sessions: SessionStore, persistence: JsonlSessionPersistence,
        prompt: SystemPrompt, tools: ToolRuntime, agents: AgentRegistry, loop: AgentLoop, jev: Jev, memory: ContinuumMemory,
      })
    })
    recorder = installRequestDispatchRecorder(ctx)
    const count = historyRetainTokens === 1 ? 7 : 52
    const adapter = new BoundedAdapter(Array.from({ length: count }, (_, index) => textResponse(`independent reply ${index + 1}`)))
    ctx.llm.registerAdapter(['recording'], adapter)
    const sessionId = SessionId('round-history')
    const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
    const inputs: string[] = []
    for (let turn = 1; turn <= count; turn++) {
      const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `Independent question ${turn}` }] })
      inputs.push(message.id)
      agent.followup(message)
      await agent.whenIdle()
      await recorder.whenSettled(sessionId)
    }
    expect(adapter.requests).toHaveLength(count)
    const inputIds = (index: number) => adapter.requests[index]?.messages.filter(m => m.source?.kind === 'user').map(m => m.id)
    expect(inputIds(5)).toEqual(inputs.slice(0, 6))
    expect(inputIds(6)).toEqual(inputs.slice(1, 7))
    expect(inputIds(count - 1)).toEqual(inputs.slice(-6))
    const final = adapter.requests[6]!.messages
    const replies = final.filter(m => m.role === 'assistant').flatMap(m => m.content).flatMap(b => b.type === 'text' ? [b.text] : [])
    expect(replies).toEqual([2, 3, 4, 5, 6].map(index => `independent reply ${index}`))
    const dispatch = agent.session.snapshotEvents().findLast(event => event.type === 'llm/dispatch')
    if (!dispatch) throw new Error('Missing request dispatch')
    const view = await buildRequestView(ctx, { sessionId, dispatchSeq: dispatch.seq })
    expect(view.messages).toEqual(adapter.requests.at(-1)?.messages)
    await ctx.sessions.flush(agent.session)
    await using handle = await ctx.sessionPersistence.open(sessionId, 'read')
    const stored = await handle.read()
    const restored = Session.fromRestore(sessionId, stored.events, handle.header, handle.inheritedEventCount, stored.eventState)
    const history: unknown = ctx.get('requestHistory')
    if (!(history instanceof ContinuumRequestHistory)) throw new Error('Missing Continuum history')
    const point = { turn: count + 1, step: 1 }
    restored.append('turn/start', { turn: point.turn })
    const next = () => history.preview(restored, restored.deriveMessages(), point).filter(m => m.source.kind === 'user').map(m => m.id)
    expect(next()).toEqual(inputs.slice(-5))
    if (count === 52) {
      expect(history.recentSource(restored, inputs[1]!)).toBe(false)
      expect(history.recentSource(restored, inputs[2]!)).toBe(true)
      const chosen = inputs[count - 6]!
      history.bindWork(restored, { ...point, current: () => true, groups: [{ ids: [chosen], priority: 0 }],
        evidence: { phase: 'settled', ruleVersion: 'round-test', requestDigest: 'fixture', groups: [[chosen]], labels: [['condition']] } })
      expect(next()).toEqual(inputs.slice(-6))
    }
  } finally {
    recorder?.()
    await ctx?.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([{}, { selection: 'rank' }, { selection: 'threshold' }] as const)('mounts an active Loader entry with selection %j', async (selection) => {
  const root = await mkdtemp(join(tmpdir(), 'continuum-active-config-'))
  let ctx: Context | undefined
  try {
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, JSON.stringify([
      { id: 'continuum-jev', name: 'cordis:relevance', config: { mode: 'active', ...selection } },
    ]))
    ctx = await boot('test', configPath, [], (context) => {
      context.loader.builtins.relevance = ContinuumJev
    })
    expect(ctx.get('continuumMemorySelector')).toBeDefined()
  } finally {
    await ctx?.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([
  ['off', 'rank', 0.25], ['shadow', 'rank', 0.65], ['active', 'rank', 0.82], ['active', 'threshold', 0.82],
] as const)('reports mounted %s selection settings', async (mode, selection, minRelevance) => {
  const root = await mkdtemp(join(tmpdir(), 'continuum-selection-facts-'))
  let ctx: Context | undefined
  try {
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, JSON.stringify([
      { id: 'continuum-jev', name: 'cordis:relevance', config: { mode, selection, minRelevance } },
    ]))
    ctx = await boot('continuum-selection-facts', configPath, [], (context) => {
      context.loader.builtins.relevance = ContinuumJev
    })
    // The profile freezes the bundled taxonomy, so the receipt names the
    // catalogue that actually scored the candidates.
    expect(ctx.get('continuumMemorySelector')?.runtimeConfiguration?.()).toEqual({
      mode, selection, minRelevance,
      taxonomy: { version: bundledTaxonomySnapshot.version, sha256: bundledTaxonomySnapshot.sha256 },
    })
    const entry = [...ctx.loader.entries()].find(row => row.options.id === 'continuum-jev')
    await entry?.fiber?.dispose()
    expect(ctx.get('continuumMemorySelector')).toBeUndefined()
  } finally {
    await ctx?.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([['openjev', 'native-labels'], ['openjev', 'ordinary-labels'], ['openjev', 'tiered-rank'], ['openjev', 'tiered-review'], ['openjev', 'adaptive-rank'], ['openjev', 'adaptive-review'], ['openjev', 'columns'], ['openjev', 'rows'], ['typesafe', 'lesson'], ['typesafe', 'lesson-expired'], ['typesafe', 'lesson-wrong-version'], ['typesafe', 'work'], ['typesafe', 'work-shadow'], ['typesafe', 'work-invalid'], ['typesafe', 'work-delta'], ['typesafe', 'work-pair'], ['typesafe', 'work-independent'], ['typesafe', 'work-grow'], ['typesafe', 'work-shrink'], ['typesafe', 'work-default'], ['typesafe', 'work-limited'], ['typesafe', 'work-bad-budget'], ['typesafe', 'work-ten'], ['typesafe', 'work-ten-history'], ['openjev', 'rank'], ['typesafe', 'rank'], ['typesafe', 'evidence'], ['typesafe', 'ratio'], ['typesafe', 'first-delivery'], ['typesafe', 'reasoning-lookup'], ['typesafe', 'replay-first'], ['typesafe', 'replay-empty-candidates'], ['typesafe', 'replay-down'], ['typesafe', 'replay-private'], ['typesafe', 'older-keep'], ['typesafe', 'older-drop'], ['typesafe', 'plan-only'], ['typesafe', 'page'], ['typesafe', 'page-limited'], ['typesafe', 'page-revoked'], ['typesafe', 'page-filter'], ['typesafe', 'carry-recall'], ['typesafe', 'rank-deadline'], ['typesafe', 'rank-timeout'], ['typesafe', 'rank-revoked'], ['typesafe', 'rank-empty'], ['typesafe', 'rank-reordered'], ['typesafe', 'ratio-correction'], ['typesafe', 'purpose'], ['typesafe', 'turn-budget'], ['typesafe', 'per-recall'], ['typesafe', 'incomplete-labels'], ['typesafe', 'coverage'], ['typesafe', 'unbound'], ['typesafe', 'http-error'], ['openjev', 'invalidate'], ['openjev', 'missing'], ['openjev', 'mismatch'], ['openjev', 'read-error'], ['openjev', 'flush-error'], ['openjev', 'unload-prepared'], ['openjev', 'unload-inflight']] as const)('prepares %s evidence durably with %s', async (protocol, scenario) => {
  const columns = scenario === 'columns'
  const classify = scenario === 'native-labels' || scenario === 'ordinary-labels'
  const tiers = classify || scenario === 'tiered-rank' || scenario === 'tiered-review'
  const mixed = tiers || scenario === 'adaptive-rank' || scenario === 'adaptive-review'
  const comparePages = mixed || columns || scenario === 'rows'
  const unbound = scenario === 'unbound'
  const lesson = scenario.startsWith('lesson')
  const work = scenario.startsWith('work')
  const ten = scenario === 'work-ten' || scenario === 'work-ten-history'
  const adaptive = ['work-grow', 'work-shrink', 'work-default', 'work-limited', 'work-bad-budget', 'work-ten-history'].includes(scenario)
  const budgetQuestion = adaptive && scenario !== 'work-limited'
  const relation = scenario === 'work-pair' || scenario === 'work-independent'
  const exhausted = scenario === 'turn-budget'
  const partial = scenario === 'incomplete-labels'
  const correction = scenario === 'ratio-correction'
  const paging = scenario === 'page' || scenario === 'page-limited' || scenario === 'page-revoked' || scenario === 'page-filter'
  const replayFirst = scenario.startsWith('replay-')
  const older = scenario === 'older-keep' || scenario === 'older-drop'
  const carry = scenario === 'carry-recall'
  const timedRank = scenario.startsWith('rank-')
  const reordered = scenario === 'rank-reordered'
  const delivery = comparePages || older || scenario === 'first-delivery' || scenario === 'reasoning-lookup' || carry || timedRank
  const standalone = scenario === 'plan-only' || replayFirst
  const ratio = scenario === 'ratio' || correction || delivery || paging || standalone
  const purpose = scenario === 'purpose' || scenario === 'per-recall' || exhausted || partial || ratio
  const coverage = scenario === 'coverage' || unbound
  const invalidate = scenario === 'invalidate'
  const pendingInvalidation = invalidate || scenario === 'unload-prepared'
  const httpEntered = Promise.withResolvers<undefined>()
  const releaseHttp = Promise.withResolvers<undefined>()
  const root = await mkdtemp(join(tmpdir(), 'continuum-relevance-profile-'))
  let ctx: Context | undefined
  const requests: JevRequest[] = []
  const failures: unknown[] = []
  const sessionId = SessionId('relevance-profile')
  const server = createServer((request, response) => {
    void (async () => {
      expect(request.url).toBe('/v1/systemone')
      const chunks: Buffer[] = []
      for await (const chunk of request) {
        const bytes: unknown = chunk
        if (!(bytes instanceof Uint8Array)) throw new TypeError('HTTP body chunk must be bytes')
        chunks.push(Buffer.from(bytes))
      }
      const input = validateJevRequest(JSON.parse(Buffer.concat(chunks).toString()) as JevRequest)
      requests.push(input)
      if (ctx === undefined) throw new Error('profile not started')
      await using handle = await ctx.sessionPersistence.open(sessionId, 'read')
      const stored = await handle.read()
      if ((older || replayFirst) && input.questions.work?.type === 'choice') {
        expect(JSON.stringify(input.state)).not.toContain('synthetic marker')
        const groups = (input.state as { groups: string[] }).groups
        const weights = Object.keys(input.questions.work.criteria).map((key) => {
          const i = Number(/^g(\d+)_/u.exec(key)?.[1])
          const useful = scenario === 'older-keep' && /36 passed|40 tiles/u.test(groups[i] ?? '')
          return [key, useful && key.endsWith('_finding') && !key.includes('_not_') ? 20 : 1] as const
        })
        const total = weights.reduce((sum, [, w]) => sum + w, 0)
        const winner = weights.toSorted((a, b) => b[1] - a[1])[0]!
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ model: 'fixture-model', answers: { work: { type: 'choice', choice: winner[0],
          confidence: winner[1] / total, probabilities: Object.fromEntries(weights.map(([k, w]) => [k, w / total])) } } }))
        return
      }
      if (work) {
        const preview = stored.events.findLast(event => event.type === 'continuum/history-projection')
        expect(preview?.data).toMatchObject({ work: { phase: 'prepared', ruleVersion: 'work-test' } })
        if (ten) {
          const workQuestion = input.questions.work
          if (workQuestion?.type !== 'choice') throw new Error('Budget options require a work question')
          if (scenario === 'work-ten-history') {
            expect(input.state).toMatchObject({ ranges: { maxBytes: [4096, 16384, 65536] },
              used: { steps: 0, searches: 0, stalled: 0 } })
            for (const direction of ['decrease', 'default', 'increase']) {
              expect(workQuestion.criteria).toHaveProperty(`maxBytes_${direction}`)
            }
          } else {
            expect(input.state).not.toHaveProperty('ranges')
            expect(Object.keys(workQuestion.criteria).every(key => key.startsWith('g'))).toBe(true)
          }
        }
        expect(Object.keys(input.questions)).toEqual(budgetQuestion ? ['work', 'historyBudget'] : ['work'])
        if (budgetQuestion) {
          expect(input.state).toMatchObject({ historyBudget: { min: 1, base: 128, max: 4096 } })
          const budget = input.questions.historyBudget
          if (budget?.type !== 'choice') throw new Error('Expected a bounded history decision')
          expect(Object.keys(budget.criteria).sort()).toEqual(['decrease', 'default', 'increase'])
        }
        const question = input.questions.work
        if (question?.type !== 'choice') throw new Error('One complete paired classification required')
        const positive = ['g0_gap', 'g0_counter']
        if (scenario === 'work-pair') positive.push('g1_needsUpdate')
        const weights = Object.keys(question.criteria).map(key => [key, positive.includes(key) ? 20 : 1] as const)
        const total = weights.reduce((sum, [, value]) => sum + value, 0)
        const probabilities = Object.fromEntries(weights.map(([key, value]) => [key, value / total]))
        if (scenario === 'work-invalid') delete probabilities.g0_gap
        response.setHeader('content-type', 'application/json')
        const choice = scenario === 'work-grow' ? 'increase' : scenario === 'work-shrink' ? 'decrease' : 'default'
        const budget = { type: 'choice', choice: scenario === 'work-bad-budget' ? 'unbounded' : choice, confidence: 0.9,
          probabilities: Object.fromEntries(['decrease', 'default', 'increase'].map(name => [name, name === choice ? 0.9 : 0.05])) }
        response.end(JSON.stringify({ model: 'fixture-model', answers: {
          work: { type: 'choice', choice: 'g0_counter', confidence: 20 / total, probabilities },
          ...(budgetQuestion ? { historyBudget: budget } : {}),
        } }))
        return
      }
      const prepared = stored.events.findLast(event => event.type === 'continuum/memory-decision')
      if (classify && Object.keys(input.questions).some(k => k.startsWith('q'))) {
        const keys = Object.keys(input.questions)
        if (scenario === 'native-labels') {
          const recorded = stored.events.find(event => event.type === 'continuum/memory-decision'
            && event.data.evaluation?.stage === 'classification' && event.data.evaluation.request?.questions[keys[0]!])
          expect(recorded).toMatchObject({ data: { evaluation: { phase: 'prepared', request: input } } })
          expect(input.effort).toBeUndefined()
        }
        const answers = Object.fromEntries(keys.map((key) => {
          const yes = ['q0_direct0', 'q0_condition1', 'q0_requires0_1'].includes(key) ? 0.9 : 0.1
          return [key, { type: 'noul', noul: yes, probabilities: { yes, no: 1 - yes } }]
        }))
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ model: 'fixture-model', object: 'structured_decision', answers,
          usage: { input_tokens: 42, output_tokens: 0 } }))
        return
      }
      if (tiers && input.questions.fine_m0) {
        expect(prepared?.data).toMatchObject({ evaluation: { phase: 'prepared', request: input } })
        const question = input.questions.fine_m0
        if (question.type !== 'choice') throw new Error('Missing fine ballot')
        const { sources } = input.state as { sources: Record<string, string> }
        const keys = Object.keys(question.criteria)
        expect(keys).toHaveLength(72)
        const weights: number[] = keys.map((key) => {
          if (scenario === 'tiered-review') return 1
          const quote = sources[key.split('__')[0]!] ?? ''
          if (classify) return key.endsWith(/Inspection reading [01] recorded/u.test(quote) ? '__keep' : '__exclude') ? 100 : 1
          const keep = /Inspection reading [0-9] recorded/u.test(quote)
          return key.endsWith(keep ? '__keep' : '__drop') ? 100 : 1
        })
        const total = weights.reduce((a, b) => a + b)
        const probabilities = Object.fromEntries(keys.map((key, i) => [key, weights[i]! / total]))
        const choice = keys[weights.indexOf(Math.max(...weights))]!
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ model: 'fixture-model', object: 'structured_decision', usage: { input_tokens: 150, output_tokens: 0 },
          answers: { fine_m0: { type: 'choice', choice, probabilities, confidence: probabilities[choice] } } }))
        return
      }
      if (mixed && input.questions.rank3_m0_keep) {
        expect(prepared?.data).toMatchObject({ evaluation: { phase: 'prepared', request: input } })
        expect(Object.keys(input.questions)).toEqual(['rank3_m0_keep', 'rank3_m0_drop', 'rank3_m0_exclude'])
        const answers = Object.fromEntries(Object.entries(input.questions).map(([key, q]) => {
          if (q.type !== 'choice') throw new Error('Expected an option list')
          const keys = Object.keys(q.criteria)
          expect(keys).toEqual(Array.from({ length: 24 }, (_, i) => `m${i}`))
          const { sources } = input.state as { sources: Record<string, string> }
          const weights: number[] = keys.map((option) => {
            if (tiers || scenario === 'adaptive-review' || key.endsWith('exclude')) return 1
            return key.endsWith('_keep') === /Inspection reading [0-9] recorded/u.test(sources[option] ?? '') ? 100 : 1
          })
          const sum = weights.reduce((a, b) => a + b, 0)
          const probabilities = Object.fromEntries(keys.map((k, i) => [k, weights[i]! / sum]))
          const choice = keys[weights.indexOf(Math.max(...weights))]!
          return [key, { type: 'choice', choice, probabilities, confidence: probabilities[choice] }]
        }))
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ model: 'fixture-model', object: 'structured_decision', answers,
          usage: { input_tokens: 150, output_tokens: 0 } }))
        return
      }
      expect(prepared).toMatchObject({ data: { outcome: 'unknown', evaluation: {
        phase: 'prepared', request: { providerId: 'fixture-provider', model: 'fixture-model', effort: 'high' },
      } } })
      if (scenario === 'unload-inflight') {
        httpEntered.resolve(undefined)
        await releaseHttp.promise
      }
      response.setHeader('content-type', 'application/json')
      if (scenario === 'http-error' || scenario === 'replay-down') {
        response.statusCode = 502
        response.end(JSON.stringify({ message: 'private upstream detail' }))
        return
      }
      if (comparePages) {
        type Answer = JevResponse['answers'][string]
        const answers = Object.fromEntries(Object.entries(input.questions).map(([key, question]): [string, Answer] => {
          if (question.type !== 'choice') return [key, { type: 'noul', noul: ['d0_fact', 'q0_direct0'].includes(key) ? 0.9 : 0.1 }]
          if (!columns) {
            const choice = key === 'm0' || key === 'rescue_m0' ? 'keep' : 'drop'
            return [key, { type: 'choice', choice, confidence: 0.9,
              probabilities: Object.fromEntries(Object.keys(question.criteria).map(k => [k, k === choice ? 0.9 : 0.05])) }]
          }
          const keys = Object.keys(question.criteria)
          const weights: number[] = keys.map((option) => {
            const row = option.split('_')[0]
            const yes = key.endsWith('_keep') ? row === 'm0' : key.endsWith('_drop') ? row !== 'm0'
              : option.startsWith('d0_fact_') || option.startsWith('q0_direct0_')
            return yes === option.endsWith('_yes') ? 9 : 1
          })
          const total = weights.reduce<number>((sum, value) => sum + value, 0)
          const choice = keys[weights.indexOf(Math.max(...weights))]!
          const probabilities = Object.fromEntries(keys.map((option, i) => [option, weights[i]! / total]))
          return [key, { type: 'choice', choice, confidence: probabilities[choice]!, probabilities }]
        }))
        response.end(JSON.stringify({ model: 'fixture-model', answers }))
        return
      }
      if (partial && input.questions.q0_premise1_0) {
        response.statusCode = 503
        response.end('{}')
        return
      }
      if (ratio) {
        const lookup = JSON.stringify(input.state).includes('inspection base')
        const answers = Object.fromEntries(Object.entries(input.questions).map(([key, question]) => {
          if (!lookup && question.instructions === undefined) throw new Error(`Missing instructions for ${key}`)
          if (scenario === 'page' && (key === 'd0_collection' || key.startsWith('q0_member'))) {
            return [key, { type: 'noul', noul: key === 'd0_collection' ? 0.95 : 0.5 }]
          }
          const keep = paging || lookup || question.instructions?.split('Related sources')[0]?.includes('36 passed')
          return [key, question.type === 'choice' ? {
            type: 'choice', choice: keep ? 'keep' : 'drop', confidence: 0.95,
            probabilities: keep ? { keep: 0.95, drop: 0.05 } : { keep: 0.05, drop: 0.95 },
          } : { type: 'noul', noul: ['q0_supplement0', 'q0_compare0_1', correction || paging ? 'q0_requires1_0' : 'q0_requires0_1'].includes(key) ? 0.95 : 0.05 }]
        }))
        response.end(JSON.stringify({ model: 'fixture-model', answers }))
        return
      }
      if (purpose || coverage) {
        response.end(JSON.stringify({ model: 'fixture-model', answers: Object.fromEntries(Object.keys(input.questions).map(key =>
          [key, input.questions[key]?.type === 'choice' ? {
            type: 'choice', choice: key === 'm1' ? 'keep' : 'drop', confidence: key === 'm1' ? 0.56 : 0.99,
            probabilities: key === 'm1' ? { keep: 0.56, drop: 0.44 } : { keep: 0.01, drop: 0.99 },
          } : { type: 'noul', noul: (JSON.stringify(input.state).includes('release PIN only')
            ? ['d0_fact', 'm0', 'q0_direct0', 'q0_premise1_0'] : ['d0_fact', 'm1', 'q0_direct0']).includes(key) ? 0.95 : 0.05 }])) }))
        return
      }
      response.end(JSON.stringify({ model: 'fixture-model', answers: {
        m0: { type: 'noul', noul: 0.05 }, m1: { type: 'noul', noul: 0.95 },
      } }))
    })().catch((error: unknown) => {
      failures.push(error)
      response.statusCode = 500
      response.end('{}')
    })
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('test HTTP server has no TCP address')
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, JSON.stringify([
      { id: 'projection', name: 'cordis:projection' }, { id: 'llm', name: 'cordis:llm' },
      { id: 'sessions', name: 'cordis:sessions' },
      { id: 'persistence', name: 'cordis:persistence', config: { root: join(root, 'sessions'), compression: 'none' } },
      { id: 'prompt', name: 'cordis:prompt', config: { personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: false } },
      { id: 'tools', name: 'cordis:tools' }, { id: 'agents', name: 'cordis:agents' },
      { id: 'loop', name: 'cordis:loop', config: { agents: [] } },
      { id: 'jev', name: 'cordis:jev', config: {
        ...(comparePages ? { questionsPerRequest: 4 } : {}),
        ...(classify ? { maxConcurrentRequests: 8, maxConcurrentPerSession: 8, strictStructuredDecision: true } : {}),
        ...(reordered ? { maxConcurrentRequests: 2, maxConcurrentPerSession: 2 } : {}),
        endpoint: `http://127.0.0.1:${address.port}`, providerId: 'fixture-provider', model: 'fixture-model', protocol, effort: 'high',
      } },
      { id: 'continuum-jev', name: 'cordis:relevance', config: {
        mode: 'active', selection: scenario === 'evidence' || coverage || ratio ? 'rank' : 'threshold', evidenceSelection: scenario === 'evidence' || coverage || purpose,
        ...(comparePages ? { maxRecallQuestions: mixed ? (scenario === 'adaptive-review' ? 36 : 32) : 37 } : {}),
        ...(mixed ? { evidenceRanking: 'adaptive' } : {}),
        ...(tiers ? { evidenceRanking: 'tiered', rankConcurrency: 3, maxRecallQuestions: scenario === 'tiered-rank' ? 56 : 60 } : {}),
        ...(classify ? { nativeEvidenceClassification: scenario === 'native-labels', maxRecallQuestions: 73 } : {}),
        ...(columns ? { candidateOptionRows: 32, candidateOptionKinds: ['grouped', 'role'] } : {}),
        ...(work || older || replayFirst ? { workDecision: { mode: 'active', maxQuestions: older ? 16 : ten ? 12 : scenario === 'work-limited' ? 1 : 2,
          maxWaitMs: 4000, ruleVersion: 'work-test', logOdds: 2 } } : {}),
        ...(scenario === 'per-recall' ? { recallClock: 'per-recall', maxRecallQuestions: 24, recallTimeoutMs: 60000 } : {}),
        ...(exhausted || scenario === 'page-limited' ? { maxRecallQuestions: 17 } : {}),
        ...(reordered ? { relevanceConcurrency: 2 } : {}),
        timeoutMs: 5000, maxRequestBytes: 32768, sessionDataClasses: ['workspace'],
        privacyPolicy: { mode: 'controlled', approvedRemoteIds: ['fixture-provider'], approvedRemoteDataClasses: ['workspace'] },
      } },
      { id: 'continuum-memory', name: 'cordis:memory', config: {
        ...(relation || adaptive ? { historyRetainTokens: 128 } : {}),
        ...(work || lesson ? { sharing: 'session', workContext: {
          mode: scenario === 'work-shadow' ? 'shadow' : 'active', maxRefs: 16, maxBytes: 8192, maxAgeMs: 60000, advice: !adaptive,
          ...(ten ? { recallBudgetRanges: true, maxRefs: 1, maxBytes: 80, advice: false } : {}),
          ...(adaptive ? { historyRetainRange: { min: 1, max: 4096 } } : {}),
        } } : {}),
        ...(coverage ? { evidenceCoverageMode: 'active' } : {}),
        ...(standalone ? { evidencePlan: { mode: 'active', pointBudget: 12 } } : purpose ? { evidenceRecall: true, sharing: 'session' } : {}),
        ...(paging ? { evidencePlan: { mode: 'active', maxRetainedRefs: 4, pageRows: 1 } } : {}),
        ...(delivery ? { evidencePlan: { mode: 'active' }, historyRetainTokens: older ? 8192 : 1 } : {}),
        ...(comparePages ? { evidencePlan: { mode: 'active', groupedEvidence: true,
          ...(mixed ? { maxRetainedRefs: 2, pageRows: 1 } : {}) } } : {}),
        ...(replayFirst ? { sharing: 'session' } : {}),
        ...(older || replayFirst ? { workContext: { mode: 'active', maxRefs: 128, maxBytes: 16384, maxAgeMs: 60000, advice: false } } : {}),
        enabled: true, mode: 'active', admission: 'explicit', scopes: ['workspace'], maxCandidates: 8, maxExcerptBytes: 200, maxTotalBytes: mixed ? 320 : 2048,
      } },
    ]))
    ctx = await boot('test', configPath, [], (context) => {
      Object.assign(context.loader.builtins, {
        projection: SessionProjectionRegistry, llm: LlmRuntime, sessions: SessionStore, persistence: JsonlSessionPersistence,
        prompt: SystemPrompt, tools: ToolRuntime, agents: AgentRegistry, loop: AgentLoop,
        jev: Jev, relevance: ContinuumJev, memory: ContinuumMemory,
      })
    })
    const recorder = work || scenario === 'purpose' || scenario === 'per-recall' || ratio ? installRequestDispatchRecorder(ctx) : undefined
    if (comparePages) {
      try {
        const adapter = new BoundedAdapter([textResponse('Noted.'), textResponse('Done.')])
        ctx.llm.registerAdapter(['recording'], adapter)
        const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
        const ask = async (text: string) => {
          agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
          await agent.whenIdle()
        }
        await ask('Inspection log')
        const source = agent.session.snapshotEvents().find(event => event.type === 'user/message')
        if (!source) throw new Error('Missing inspection source')
        for (let i = 0; i < 24; i++) ctx.continuumMemory.create(agent, { id: MemoryId(`reading-${i}`), kind: 'fact', scope: 'workspace',
          content: `Inspection reading ${i} recorded.`, sourceRefs: [{ sessionId, eventSeq: source.seq }] })
        requests.length = 0
        await ask('Which inspection readings were recorded?')
        await recorder?.whenSettled(sessionId)
        expect(failures).toEqual([])
        if (mixed) {
          if (tiers) expect(requests.filter(r => r.questions.fine_m0)).toHaveLength(1)
          if (classify) {
            const pages = requests.filter(r => Object.keys(r.questions).some(k => k.startsWith('q')))
            expect(pages.map(r => Object.keys(r.questions).length).sort((a, b) => b - a))
              .toEqual(scenario === 'native-labels' ? [16, 1] : [4, 4, 4, 4, 1])
            const settled = agent.session.snapshotEvents().findLast(e => e.type === 'continuum/memory-decision'
              && e.data.evaluation?.phase === 'settled')
            if (settled?.type !== 'continuum/memory-decision') throw new Error('Missing classification receipt')
            const classification = settled.data.evaluation?.classification
            if (classification?.kind !== 'answered') throw new Error('Expected a complete native or ordinary receipt')
            expect(classification.probabilities).toHaveLength(17)
            expect(classification.batches).toHaveLength(1)
            expect(classification.batches?.[0]?.response.usage?.input_tokens).toBe(scenario === 'native-labels' ? 42 : 168)
            expect(classification.response.usage?.input_tokens).toBe(42)
            expect(settled.data.evaluation?.annotations).toContainEqual({ target: 0, kind: 'requires', ids: ['reading-0', 'reading-1'] })
          }
          const expected = classify ? 2 : scenario === 'adaptive-review' || scenario === 'tiered-review' ? 1 : 10
          const messages = adapter.requests[1]!.messages
          const source = messages.find(m => m.source?.kind === 'continuum-memory')?.source
          expect(source).toMatchObject({ recordIds: Array.from({ length: expected }, (_, i) => `reading-${i}`) })
          expect(requests.filter(r => r.questions.rank3_m0_keep)).toHaveLength(1)
          expect(requests.flatMap(r => Object.keys(r.questions).filter(key => key.startsWith('rescue_')))).toHaveLength(expected === 1 ? 4 : 0)
          const dispatch = agent.session.snapshotEvents().findLast(e => e.type === 'llm/dispatch')
          if (!dispatch) throw new Error('Missing adaptive dispatch')
          expect((await buildRequestView(ctx, { sessionId, dispatchSeq: dispatch.seq })).messages).toEqual(messages)
          return
        }
        if (columns) expect(requests.map(req => Object.keys(req.questions))).toEqual([
          ['d0_quote', 'd0_fact', 'd0_time', 'd0_compare'], ['d0_collection', 'd0_preference', 'd0_interaction', 'd0_withdrawn'],
          ['columns_m0_keep', 'columns_m0_drop', 'columns_m0_exclude'], ['pairs_q0_direct0'],
        ])
        else expect(requests.map(req => Object.keys(req.questions).length)).toEqual([4, 4, 4, 4, 4, 4, 4, 4, 4, 1])
        const events = agent.session.snapshotEvents()
        const settled = events.findLast(event => event.type === 'continuum/memory-decision' && event.data.evaluation?.phase === 'settled')
        if (settled?.type !== 'continuum/memory-decision') throw new Error('Missing evidence receipt')
        expect(settled.data.evaluation?.questionBindings).toHaveLength(24)
        expect(settled.data.evaluation?.annotations).toContainEqual({ target: 0, ids: ['reading-0'], kind: 'direct' })
        const messages = adapter.requests[1]!.messages
        expect(messages.find(m => m.source?.kind === 'continuum-memory')?.source).toMatchObject({ recordIds: ['reading-0'] })
        const dispatch = events.findLast(event => event.type === 'llm/dispatch')
        if (!dispatch) throw new Error('Missing dispatch')
        expect((await buildRequestView(ctx, { sessionId, dispatchSeq: dispatch.seq })).messages).toEqual(messages)
      } finally { recorder?.() }
      return
    }
    if (timedRank) {
      const keep = scenario !== 'rank-empty'
      const refill = Promise.withResolvers<undefined>()
      const jev = ctx.jev
      const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
      const ranking = vi.spyOn(jev, 'decide').mockImplementation(async (request) => {
        const spec = jev.resolve(request)
        if (reordered && request.questions.m0) await refill.promise
        if (request.questions[reordered ? 'm32' : 'm16']) {
          refill.resolve(undefined)
          return { kind: 'unknown', spec, failure: { code: 'timeout', message: 'Fixture timeout' } }
        }
        const chosen = reordered ? 'm16' : 'm0'
        const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, key.startsWith('m')
          ? { type: 'choice' as const, choice: keep && key === chosen ? 'keep' : 'drop', confidence: 0.95,
            probabilities: keep && key === chosen ? { keep: 0.95, drop: 0.05 } : { keep: 0.05, drop: 0.95 } }
          : { type: 'noul' as const, noul: key === 'd0_fact' ? 1 : 0 }]))
        if (request.questions.m0 && scenario === 'rank-deadline') clock.mockReturnValue(60_000)
        return { kind: 'ok', spec, response: { model: 'fixture-model', answers } }
      })
      try {
        const memory = ctx.continuumMemory
        const adapter = new BoundedAdapter([textResponse('Noted.'), () => {
          if (scenario === 'rank-revoked') memory.deactivate(agent, MemoryId('reading-0'), 1)
          return toolCallResponse('after-cutoff', 'memory_search', { query: 'Check the inspection notes.' })
        }, textResponse('Done.')])
        ctx.llm.registerAdapter(['recording'], adapter)
        const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
        const ask = (text: string) => {
          agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
        }
        ask('Inspection log')
        await agent.whenIdle()
        const source = agent.session.snapshotEvents().find(event => event.type === 'user/message')
        if (!source) throw new Error('Missing inspection source')
        const title = 'Cedar forest water survey station daily field notes'
        for (let i = 0; i < (reordered ? 49 : 17); i++) {
          const content = reordered ? i === 48 ? 'Quartz sample weighed 22 grams.' : `${title}: plot ${i}.`
            : `Inspection reading ${i} recorded.`
          ctx.continuumMemory.create(agent, { id: MemoryId(`reading-${i}`), kind: 'fact', scope: 'workspace',
            content, sourceRefs: [{ sessionId, eventSeq: source.seq }] })
        }
        ask(reordered ? `Which ${title} mention quartz?` : 'Which inspection readings were recorded?')
        await agent.whenIdle()
        await recorder?.whenSettled(sessionId)
        const events = agent.session.snapshotEvents()
        const settled = events.findLast(event => event.type === 'continuum/memory-decision' && event.data.evaluation?.phase === 'settled')
        if (settled?.type !== 'continuum/memory-decision') throw new Error('Missing settled memory decision')
        expect(settled.data).toMatchObject({ outcome: 'jev', failure: scenario === 'rank-deadline' ? 'deadline' : 'timeout',
          evaluation: { failureStage: 'relevance', phase: 'settled' } })
        expect(settled.data.evaluation?.unscoredIds).toHaveLength(reordered ? 17 : 1)
        expect(settled.data.selectedIds).toEqual(keep ? [reordered ? 'reading-48' : 'reading-0'] : [])
        if (reordered) {
          expect(settled.data.baselineIds.at(-1)).toBe('reading-48')
          expect(settled.data.evaluation?.questionBindings?.[16]).toMatchObject({ key: 'm16', candidateId: 'reading-48' })
        }
        expect(events.findLast(event => event.type === 'tool/result')?.data.message)
          .toMatchObject({ toolCallId: 'after-cutoff', isError: true })
        const first = adapter.requests[1]?.messages.find(m => m.source?.kind === 'continuum-memory')
        expect(first?.source).toMatchObject({ recordIds: settled.data.selectedIds })
        expect(JSON.stringify(first?.content)).toContain('range-incomplete')
        expect(JSON.stringify(first?.content).match(/\[memory:/gu) ?? []).toHaveLength(keep ? 1 : 0)
        expect(ranking.mock.calls.map(([request]) => Object.keys(request.questions)[0]))
          .toEqual(reordered ? ['d0_quote', 'm0', 'm16', 'm32']
            : scenario === 'rank-deadline' ? ['d0_quote', 'm0'] : ['d0_quote', 'm0', 'm16'])
        if (reordered) expect(JSON.stringify(first?.content)).toContain('Quartz sample weighed 22 grams.')
        expect(adapter.requests).toHaveLength(3)
        const final = adapter.requests[2]!.messages
        expect(final.filter(m => m.source?.kind === 'continuum-memory')).toEqual(keep && scenario !== 'rank-revoked' ? [first] : [])
        const dispatch = events.findLast(event => event.type === 'llm/dispatch')
        if (!dispatch) throw new Error('Missing post-timeout dispatch')
        expect((await buildRequestView(ctx, { sessionId, dispatchSeq: dispatch.seq })).messages).toEqual(final)
      } finally {
        refill.resolve(undefined)
        clock.mockRestore()
        ranking.mockRestore()
        recorder?.()
      }
      return
    }
    if (scenario === 'work-delta') ctx.tools.register(defineContentToolFixture({
      name: 'check_status', description: 'Check the current operation.', parameters: {},
      async execute() { return [{ type: 'text', text: 'Confirmation still pending' }] },
    }))
    if (carry || older) {
      ctx.tools.register(defineContentToolFixture({ name: 'check_status', description: 'Check status.', parameters: {},
        async execute() { return [{ type: 'text', text: 'Inspection complete.' }] },
      }))
      ctx.on('agent/request', async (request, next) => {
        const events = request.agent.session.snapshotEvents()
        const step = events.findLast(event => event.type === 'step/start')
        if (step?.data.turn === 2 && step.data.step === 3) {
          const history: unknown = ctx?.get('requestHistory')
          if (history instanceof ContinuumRequestHistory) history.clearRecall(request.agent.session)
        }
        return next()
      })
    }
    const copies = scenario === 'work-ten-history' ? 150 : relation || adaptive ? 90 : 1
    const reply = work ? 'Submitted, but readback failed.'.repeat(copies) : 'saved'
    let expirePage: (() => void) | undefined
    let pageCursor: string | undefined
    const pageReads: { error: boolean; content: unknown }[] = []
    if (scenario === 'page') {
      const tools = ctx.tools
      ctx.on('agent/request', async (request, next) => {
        if (pageCursor) {
          for (const key of ['page-2', 'another-call']) {
            const read = await tools.execute({ name: 'memory_search', callId: ToolCallId(key), agent: request.agent,
              arguments: { query: 'What percentage passed the Kiln inspection?', cursor: pageCursor, limit: 1 },
              signal: new AbortController().signal })
            pageReads.push({ error: read.isError, content: read.content })
          }
        }
        return next()
      })
    }
    const Adapter = paging || delivery || standalone ? BoundedAdapter : MockAdapter
    const adapter = new Adapter([textResponse(reply),
      ...(scenario === 'work-delta' ? [toolCallResponse('poll', 'check_status', {})] : []),
      ...(paging ? [(request: import('@deepseek-ai/dsh-llm').GenerateOptions) => {
        const recall = request.messages.find(m => m.source?.kind === 'continuum-memory')
        const cursor = /cursor=([\w-]+)/u.exec(JSON.stringify(recall?.content))?.[1]
        pageCursor = cursor
        expirePage?.()
        return toolCallResponse('page-2', 'memory_search', { query: 'What percentage passed the Kiln inspection?', cursor, limit: 1,
          ...(scenario === 'page-filter' ? { source: 'assistant' } : {}) })
      }] : older || scenario === 'reasoning-lookup' ? [[
        { type: 'block-start' as const, index: 0, blockType: 'reasoning' as const },
        { type: 'reasoning-delta' as const, index: 0, text: 'synthetic marker' },
        { type: 'block-end' as const, index: 0, block: { type: 'reasoning' as const, text: 'synthetic marker' } },
        ...toolCallResponse('memory-1', 'memory_search', { query: 'Kiln inspection base', limit: 1 })
          .map(chunk => 'index' in chunk ? { ...chunk, index: 1 } : chunk),
      ]] : purpose && !standalone ? [toolCallResponse('memory-1', 'memory_search', { query: ratio ? 'Kiln inspection base' : 'release PIN only', limit: 1 })] : []),
      ...(carry ? [toolCallResponse('poll', 'check_status', {})] : []),
      ...(older ? Array.from({ length: 6 }, (_, i) => toolCallResponse(`status-${i}`, 'check_status', {})) : []),
      textResponse(ratio ? 'Reviewed' : 'PIN 7319; Friday')])
    ctx.llm.registerAdapter(['recording'], adapter)
    const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
    if (scenario === 'page-revoked') {
      const memory = ctx.continuumMemory
      expirePage = () => { memory.deactivate(agent, MemoryId('b'), 1) }
    }
    const sourceText = scenario === 'work-pair' ? 'I thought the release was complete.' : 'Here is what I know about the release.'
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: sourceText }] }))
    await agent.whenIdle()
    if (work) {
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Did the release reach production?' }] }))
      await agent.whenIdle()
      expect(failures).toEqual([])
      if (ten) {
        expect(requests.map(row => Object.keys(row.questions).length)).toEqual([budgetQuestion ? 2 : 1])
        expect(JSON.stringify(requests[0]?.state)).toContain(sourceText)
      }
      if (scenario === 'work-delta') {
        await recorder?.whenSettled(agent.session.id)
        recorder?.()
        expect(adapter.requests).toHaveLength(3)
        expect(requests).toHaveLength(2)
        expect(JSON.stringify(requests[0]?.state)).toContain('readback failed')
        expect(JSON.stringify(requests[1]?.state)).toContain('Confirmation still pending')
        expect(JSON.stringify(requests[1]?.state)).not.toContain('readback failed')
        expect(JSON.stringify(requests[1]?.state)).not.toContain('counterexample')
        return
      }
      expect(requests).toHaveLength(1)
      expect(JSON.stringify(requests.at(-1)?.state)).toContain('readback failed')
      expect(adapter.requests).toHaveLength(2)
      const sent = adapter.requests[1]!.messages
      if (relation) expect(JSON.stringify(sent).includes(sourceText)).toBe(scenario === 'work-independent')
      const notices = sent.filter(message => message.source?.kind === 'continuum-work')
      expect(notices).toHaveLength(scenario === 'work' ? 1 : 0)
      if (scenario === 'work') {
        expect(JSON.stringify(notices)).toContain('counterexample')
        expect(JSON.stringify(notices)).toContain('unverified')
      }
      await recorder?.whenSettled(agent.session.id)
      recorder?.()
      const events = agent.session.snapshotEvents()
      const dispatch = events.findLast(event => event.type === 'llm/dispatch')
      if (!dispatch) throw new Error('Missing dispatch for work evidence')
      const view = await buildRequestView(ctx, { sessionId, dispatchSeq: dispatch.seq })
      expect(view.messages.map(message => [message.id, message.role, message.content]))
        .toEqual(sent.map(message => [message.id, message.role, message.content]))
      expect(events.filter(event => event.type === 'continuum/memory-decision')).toHaveLength(0)
      const finalView = events.findLast(event => event.type === 'continuum/history-projection')?.data
      expect(finalView?.retainedMessageIds).toEqual(sent.map(m => m.id))
      if (adaptive) {
        expect(finalView?.historyRetainTokens).toBe(scenario === 'work-grow' ? 4096 : scenario === 'work-shrink' ? 1 : 128)
        expect(JSON.stringify(sent).includes(reply)).toBe(scenario === 'work-grow')
        expect(JSON.stringify(sent).includes(sourceText)).toBe(scenario !== 'work-shrink')
      }
      return
    }
    const firstRequest = adapter.requests[0]?.messages ?? []
    const guidance = 'For questions about earlier conversations, a search of archived excerpts does not cover the full history. '
      + 'If a missing fact could change the answer, check the original messages in this session when available. '
      + 'Stop when you have enough evidence or further searches yield no new facts. '
      + 'An earlier assistant suggestion or estimate establishes what was suggested, not what the user chose, paid, or experienced. '
      + 'For a personal calculation, verify that each input applies to the user. If a required value is missing, say which one; '
      + 'do not substitute a generic estimate unless the user asks for one. '
      + 'Give the supported answer, with conditional counts if scope is ambiguous. Never infer a missing identity or place from the question.'
    const instructions = firstRequest.filter(message => message.role === 'system')
    expect(JSON.stringify(instructions).includes(guidance)).toBe(coverage)
    if (coverage) {
      expect(firstRequest.some(message => message.source?.kind === 'continuum-memory')).toBe(false)
      const logged = agent.session.snapshotEvents().filter(event => event.type === 'system/message')
      expect(JSON.stringify(logged)).toContain(guidance)
    }
    const source = agent.session.snapshotEvents().find(event => event.type === 'user/message')
    if (source === undefined) throw new Error('seed input was not logged')
    // The records are explicit memories, not copies of the seed sentence: a record whose text the request already
    // carries is not injected again, and this suite exercises selection and recall rather than that deduplication.
    const memories = ratio ? [['a', 'Kiln inspection: 36 passed.'], ['b', 'Kiln inspection base: 40 tiles.']] as const : unbound
      ? [['a', 'I moved into my apartment in April.'], ['b', 'I moved into my apartment in March.']] as const
      : [['a', 'Release PIN is 7319.'], ['b', 'Release date is Friday.']] as const
    for (const [id, content] of memories) {
      if (scenario === 'replay-empty-candidates') continue
      ctx.continuumMemory.create(agent, { id: MemoryId(id), kind: lesson && id === 'b' ? 'decision' : 'fact', scope: 'workspace', content,
        sourceRefs: [{ sessionId, eventSeq: source.seq }] })
    }
    if (lesson) {
      ctx.continuumMemory.registerLessonVerifier?.(({ record }) => ({
        id: record.id, revision: scenario === 'lesson-wrong-version' ? 2 : record.revision,
        approval: 'authority-1', validation: 'verified-fixture', check: 'Verify the release owner before publishing.',
        current: () => scenario !== 'lesson-expired',
      }))
    }
    if (replayFirst) {
      agent.session.append('debug/history-replay', { version: 1, replayId: 'replay', fingerprint: 'fixture', receipt: {
        replayId: 'replay', canPrompt: true, historyMode: 'continuum-active', sessionId,
        replayedMessages: 2, replayedTurns: 1, admittedRecords: 2, deduplicatedRecords: 0,
        rejectedCandidates: 0, failedCandidates: 0, uncoveredSources: 0, sourcePersistence: 'durable', indexPersistence: 'durable',
      } })
    }
    const originalOpen = ctx.sessionPersistence.open.bind(ctx.sessionPersistence)
    const open = ['missing', 'mismatch', 'read-error'].includes(scenario) ? vi.spyOn(ctx.sessionPersistence, 'open').mockImplementation(async (...args) => {
      if (args[1] !== 'read') return originalOpen(...args)
      if (scenario === 'missing') throw new SessionPersistenceNotFoundError(sessionId)
      if (scenario === 'read-error') throw new Error('durable read failed')
      const handle = await originalOpen(...args)
      const originalRead = handle.read.bind(handle)
      vi.spyOn(handle, 'read').mockImplementation(async (...readArgs) => ({ ...await originalRead(...readArgs), events: [] }))
      return handle
    }) : undefined
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const originalFlush = ctx.sessions.flush.bind(ctx.sessions)
    const flush = pendingInvalidation || scenario === 'flush-error' ? vi.spyOn(ctx.sessions, 'flush').mockImplementation(async (session) => {
      if (scenario === 'flush-error') throw new Error('durable flush failed')
      entered.resolve(undefined)
      await release.promise
      return originalFlush(session)
    }) : undefined
    const previews: string[][] = []
    if (ratio) {
      const history = ctx.get('requestHistory') as ContinuumRequestHistory | undefined
      if (!(history instanceof ContinuumRequestHistory)) throw new Error('Expected active history selection')
      ctx.on('session/event', (session, event) => {
        if (event.type !== 'continuum/history-projection' || event.data.turn !== 2 || event.data.step !== 2) return
        const native = session.deriveMessages()
        const clipped = native.filter(message => correction ? message.role !== 'tool' && message.role !== 'assistant'
          : message.source.kind !== 'continuum-memory')
        for (const rows of [native, clipped]) previews.push(history.preview(session, rows, event.data).map(message => message.id))
      })
    }
    const query = scenario === 'replay-private' ? 'Do not use history. Give a definition.' : ratio ? 'What percentage passed the Kiln inspection?'
      : unbound ? 'How long have I lived in my apartment in Brighton?' : 'What are the release PIN and date?'
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: query }] }))
    if (pendingInvalidation) {
      try {
        await entered.promise
        if (invalidate) ctx.continuumMemory.controller(agent).setSwitch({ enabled: false, mode: 'off', reflexMounted: true })
        else await [...ctx.loader.entries()].find(entry => entry.options.id === 'continuum-jev')!.fiber!.dispose()
      } finally {
        release.resolve(undefined)
      }
    }
    if (scenario === 'unload-inflight') {
      try {
        await httpEntered.promise
        await [...ctx.loader.entries()].find(entry => entry.options.id === 'continuum-jev')!.fiber!.dispose()
      } finally {
        releaseHttp.resolve(undefined)
      }
    }
    await agent.whenIdle()
    flush?.mockRestore()
    open?.mockRestore()
    expect(failures).toEqual([])
    if (lesson) {
      const messages = adapter.requests[1]!.messages
      expect(messages.some(m => m.source?.kind === 'continuum-memory')).toBe(true)
      expect(JSON.stringify(messages)).toContain('Release date is Friday.')
      expect(JSON.stringify(messages).includes('Verify the release owner before publishing.')).toBe(scenario === 'lesson')
      return
    }
    if (scenario === 'http-error') {
      expect(requests).toHaveLength(1)
      expect(adapter.requests[1]?.messages.filter(message => message.source?.kind === 'continuum-memory')).toEqual([])
      await ctx.sessions.flush(agent.session)
      await using persisted = await ctx.sessionPersistence.open(sessionId, 'read')
      const receipt = (await persisted.read()).events.findLast(event => event.type === 'continuum/memory-decision')
      expect(receipt?.data).toMatchObject({ selectedIds: [], failure: 'http', evaluation: {
        phase: 'settled', reason: 'provider-error', failureStage: 'relevance', httpStatus: 502,
      } })
      expect(JSON.stringify(receipt)).not.toContain('private upstream detail')
      return
    }
    if (purpose) {
      const recalled = adapter.requests[1]?.messages.find(message => message.source?.kind === 'continuum-memory')
      if (ratio) {
        await recorder?.whenSettled(sessionId)
        recorder?.()
        if (standalone) {
          if (replayFirst) expect(requests.some(row => row.questions.work)).toBe(false)
          const sent = adapter.requests[1]!.messages
          const status = sent.filter(m => m.source?.kind === 'continuum-work')
          if (scenario === 'replay-empty-candidates') {
            expect(requests).toEqual([])
            expect(recalled).toBeUndefined()
            expect(status).toHaveLength(1)
            expect(JSON.stringify(status)).toContain('No matching evidence')
            expect(JSON.stringify(status)).toContain('history_search')
            expect(JSON.stringify(status)).not.toContain('unavailable')
            return
          }
          if (scenario === 'replay-down') {
            expect(requests).toHaveLength(1)
            expect(recalled).toBeUndefined()
            expect(status).toHaveLength(1)
            expect(JSON.stringify(status)).toContain('Automatic recall was unavailable')
            expect(JSON.stringify(status)).toContain('history_search')
            expect(JSON.stringify(status)).toContain('partial list')
            expect(JSON.stringify(status)).toContain('personal advice')
            expect(JSON.stringify(status)).not.toContain('private upstream detail')
            const dispatch = agent.session.snapshotEvents().findLast(e => e.type === 'llm/dispatch')
            if (!dispatch) throw new Error('Missing dispatch for fallback guidance')
            expect((await buildRequestView(ctx, { sessionId, dispatchSeq: dispatch.seq })).messages).toEqual(sent)
            return
          }
          expect(status).toEqual([])
          if (scenario === 'replay-private') {
            expect(requests).toEqual([])
            expect(recalled).toBeUndefined()
            return
          }
          expect(requests[0]?.questions).toHaveProperty('n0_0')
          expect(JSON.stringify(recalled?.content)).toContain('36 passed')
          expect(adapter.requests).toHaveLength(2)
          return
        }
        if (paging) {
          expect(JSON.stringify(recalled?.content)).toContain('cursor=')
          const final = adapter.requests[2]!.messages
          const results = final.filter(m => m.role === 'tool')
          expect(results).toHaveLength(1)
          if (scenario === 'page-limited') expect(JSON.stringify(recalled?.content)).toContain('classification-incomplete')
          if (scenario === 'page-filter' || scenario === 'page-revoked') {
            expect(results[0]?.isError).toBe(true)
            expect(JSON.stringify(final)).not.toContain('40 tiles')
            return
          }
          expect(results[0]?.isError).toBe(false)
          expect(JSON.stringify(final)).toContain('36 passed')
          expect(JSON.stringify(final)).toContain('40 tiles')
          expect(JSON.stringify(results[0]?.content)).not.toContain('cursor=')
          if (scenario === 'page') {
            expect(JSON.stringify(recalled?.content)).toContain('Goal 1: verify membership')
            expect(JSON.stringify(results[0]?.content)).toContain('Goal 1: verify membership')
            expect(pageReads.map(read => read.error)).toEqual([false, true])
            expect(pageReads[0]?.content).toEqual(results[0]?.content)
          }
          expect(requests.filter(request => request.questions.m0)).toHaveLength(1)
          return
        }
        if (older) {
          expect(adapter.requests).toHaveLength(9)
          const seen = (index: number) => JSON.stringify(adapter.requests[index]?.messages)
          expect(seen(6)).toContain('36 passed')
          expect(seen(6)).toContain('40 tiles')
          const inputs = requests.filter(row => row.questions.work).map(row => JSON.stringify(row.state))
          expect(inputs.some(text => text.includes('36 passed'))).toBe(true)
          expect(inputs.some(text => text.includes('40 tiles'))).toBe(true)
          expect(seen(8).includes('36 passed')).toBe(scenario === 'older-keep')
          expect(seen(8).includes('40 tiles')).toBe(scenario === 'older-keep')
          const last = agent.session.snapshotEvents().findLast(event => event.type === 'llm/dispatch')
          if (!last) throw new Error('No final dispatch')
          expect((await buildRequestView(ctx, { sessionId, dispatchSeq: last.seq })).messages).toEqual(adapter.requests[8]?.messages)
          return
        }
        const initial = JSON.stringify(recalled?.content)
        expect(initial).toContain('36 passed')
        expect(initial).not.toContain('40 tiles')
        expect(initial).toContain('Check the baseline')
        if (scenario === 'first-delivery') {
          expect(initial).toContain('history_search')
          expect(initial).toContain('history_read')
          expect(initial).toContain('baseline, unit or denominator')
        }
        expect(Object.values(requests[1]!.questions).some(q => q.instructions?.includes('36 passed') && q.instructions.includes('40 tiles'))).toBe(true)
        const final = adapter.requests[2]!.messages.map((message) => {
          if (message.id === undefined) throw new Error('History preview requires a durable message ID')
          return message
        })
        const tool = final.find(message => message.role === 'tool')
        expect(JSON.stringify(tool?.content)).toContain('40 tiles')
        expect(JSON.stringify(tool?.content)).toContain('compare with previous excerpt')
        expect(JSON.stringify(tool?.content)).not.toContain('Check the baseline')
        expect(JSON.stringify(tool?.content)).not.toContain('baseline, unit or denominator')
        expect(final.some(message => message.id === recalled?.id)).toBe(true)
        if (carry) {
          expect(adapter.requests).toHaveLength(4)
          expect(adapter.requests[3]?.messages.some(message => message.id === recalled?.id)).toBe(true)
          expect(adapter.requests[3]?.messages.some(message => message.id === tool?.id)).toBe(true)
        }
        const dispatch = agent.session.snapshotEvents().findLast(event => event.type === 'llm/dispatch'
          && event.data.turn === 2 && event.data.step === 2)
        if (!dispatch) throw new Error('Missing inspection dispatch')
        const view = await buildRequestView(ctx, { sessionId, dispatchSeq: dispatch.seq })
        expect(view.messages.map(message => [message.id, message.content])).toEqual(final.map(message => [message.id, message.content]))
        expect(previews).toHaveLength(2)
        expect(previews[0]).toEqual(final.map(message => message.id))
        expect(previews[1]).not.toContain(correction ? recalled?.id : tool?.id)
        expect(previews[1]).toContain(final.find(message => message.source.kind === 'user')?.id)
        const history = ctx.get('requestHistory') as ContinuumRequestHistory | undefined
        if (!history) throw new Error('Expected history selection after turn end')
        const closed = history.preview(agent.session, final, { turn: 2, step: 2 })
        expect(closed.some(message => message.role === 'tool' || message.source.kind === 'continuum-memory')).toBe(false)
        return
      }
      if (exhausted) {
        expect(requests.flatMap(row => Object.keys(row.questions))).toHaveLength(17)
        expect(adapter.requests[2]?.messages.find(message => message.role === 'tool')).toMatchObject({ isError: true })
        expect(JSON.stringify(recalled)).toContain('Release date is Friday.')
        return
      }
      expect(requests.map(row => Object.keys(row.questions)[0])).toEqual(['d0_quote', 'm0', 'q0_direct0', 'd0_quote', 'm0', 'q0_direct0'])
      expect(requests[0]?.state).toEqual({ query })
      expect(requests[3]?.state).toEqual({ query: 'release PIN only' })
      if (scenario === 'per-recall') {
        expect(requests.flatMap(row => Object.keys(row.questions)).length).toBeGreaterThan(24)
        for (const start of [0, 3]) {
          expect(requests.slice(start, start + 3).flatMap(r => Object.keys(r.questions)).length).toBeLessThanOrEqual(24)
        }
      }
      const incremental = requests[5]?.questions
      expect(incremental?.q0_premise1_0?.instructions).toContain(query)
      expect(incremental?.q0_premise1_0?.instructions).toContain('Release date is Friday.')
      expect(incremental?.q0_premise1_0?.instructions).toContain('Release PIN is 7319.')
      expect(incremental).not.toHaveProperty('q0_direct1')
      expect(JSON.stringify(requests[4])).not.toContain('Release date is Friday.')
      const found = adapter.requests[2]?.messages.find(message => message.role === 'tool')
      expect(JSON.stringify(found)).toContain('Release PIN is 7319.')
      if (partial) {
        expect(JSON.stringify(found)).toContain('classification-incomplete')
        expect(requests).toHaveLength(6)
        expect(adapter.requests).toHaveLength(3)
        return
      }
      expect(JSON.stringify(found)).toContain('Goal 1: direct')
      expect(JSON.stringify(found)).toContain('premise for previous excerpt 1')
      expect(JSON.stringify(found)).not.toContain('Release date is Friday.')
      expect(adapter.requests[2]?.messages.some(message => message.source?.kind === 'continuum-memory')).toBe(true)
      await recorder?.whenSettled(sessionId)
      recorder?.()
      const events = agent.session.snapshotEvents()
      const dispatch = events.findLast(event => event.type === 'llm/dispatch')
      if (!dispatch) throw new Error('Missing dispatch after the lookup')
      const sent = adapter.requests[2]!.messages
      const view = await buildRequestView(ctx, { sessionId, dispatchSeq: dispatch.seq })
      expect(view.messages.map(message => [message.id, message.role, message.content]))
        .toEqual(sent.map(message => [message.id, message.role, message.content]))
      const projectedSteps = events.flatMap(event => event.type === 'continuum/history-projection'
        && event.data.turn === dispatch.data.turn ? [event.data.step] : [])
      expect(projectedSteps).toEqual([1, 2])
      expect(recalled?.source).toMatchObject({ recordIds: ['b'] })
      expect(JSON.stringify(recalled)).toContain('Goal 1: direct')
      expect(JSON.stringify(recalled)).toContain('Release date is Friday.')
      await ctx.sessions.flush(agent.session)
      await using file = await ctx.sessionPersistence.open(sessionId, 'read')
      const saved = await file.read()
      expect(saved.events.filter(event => event.type === 'continuum/memory-decision'
        && event.data.evaluation?.phase === 'prepared')).toHaveLength(6)
      expect(JSON.stringify(saved.events)).toContain('Goal 1: direct')
      const search = (query: string, limit = 1) => ctx!.tools.execute({ name: 'memory_search', callId: ToolCallId('follow-up'),
        arguments: { query, limit }, agent, signal: new AbortController().signal })
      const after = requests.length
      expect((await search('release')).isError).toBe(true)
      expect((await search(' ')).isError).toBe(true)
      expect((await search('release', 500)).isError).toBe(true)
      expect(requests).toHaveLength(after)
      expect(adapter.requests).toHaveLength(3)
      await [...ctx.loader.entries()].find(entry => entry.options.id === 'continuum-memory')!.fiber!.dispose()
      expect(ctx.tools.get('memory_search')).toBeUndefined()
      return
    }
    if (scenario !== 'rank' && scenario !== 'evidence' && !coverage) {
      expect(requests).toHaveLength(scenario === 'unload-inflight' ? 1 : 0)
      const recalls = adapter.requests[1]?.messages.filter(message => message.source?.kind === 'continuum-memory') ?? []
      expect(recalls).toEqual([])
      const receipts = agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-decision')
      expect(receipts.map(event => event.data.evaluation?.phase)).toEqual(['prepared', 'settled'])
      expect(receipts[1]?.data).toMatchObject({ failure: pendingInvalidation || scenario === 'unload-inflight' ? 'invalidated' : 'persistence-unavailable', selectedIds: [] })
      if (scenario === 'flush-error' || scenario === 'read-error') {
        expect(receipts[1]?.data.evaluation?.checkpointFailure).toBe(scenario === 'flush-error' ? 'flush' : 'open')
      }
      return
    }
    const diagnostics = agent.session.snapshotEvents().slice(-5)
    expect(requests, JSON.stringify(diagnostics)).toHaveLength(coverage ? 3 : 1)
    if (coverage) {
      expect(Object.keys(requests[0]!.questions)).toContain('d0_fact')
      expect(Object.keys(requests[1]!.questions)).toEqual(['m0', 'm1'])
      expect(requests[1]?.questions.m1?.type).toBe('choice')
      expect(Object.keys(requests[2]!.questions)).toContain('q0_direct0')
    } else expect(Object.keys(requests[0]!.questions)).toEqual(['m0', 'm1'])
    expect(requests[0]!.effort).toBe(protocol === 'openjev' ? 'high' : undefined)
    const recall = adapter.requests[1]?.messages.find(message => message.source?.kind === 'continuum-memory')
    if (unbound) {
      expect(recall?.source).toMatchObject({ recordIds: ['b'] })
      expect(JSON.stringify(recall)).toContain('I moved into my apartment in March.')
      expect(JSON.stringify(recall)).not.toContain('in April.')
      expect(JSON.stringify(recall)).toContain('Attribution unconfirmed')
    } else {
      expect(recall?.source).toMatchObject({ recordIds: ['b'] })
      const text = recall?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') ?? ''
      expect(text).toContain('Release date is Friday.')
      if (coverage) expect(text).toContain('A requested detail is not established')
      expect(text).not.toContain('Release PIN is 7319.')
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2048)
    }
    const receipts = agent.session.snapshotEvents().flatMap(event => event.type === 'continuum/memory-decision' ? [event] : [])
    expect(receipts.map(event => event.data.evaluation?.phase)).toEqual(coverage
      ? ['prepared', 'settled', 'prepared', 'prepared', 'settled'] : ['prepared', 'settled'])
    expect(receipts.at(-1)?.data.evaluation?.preparedSeq).toBe(receipts[coverage ? 2 : 0]?.seq)
    expect(receipts.at(-1)?.data.selectedIds).toEqual(['b'])
    if (scenario === 'evidence') expect(receipts[1]?.data.evaluation?.policy).toMatchObject({ selection: 'rank', evidenceSelection: true })
    await ctx.sessions.flush(agent.session)
    await using persisted = await ctx.sessionPersistence.open(sessionId, 'read')
    const replay = await persisted.read()
    expect(replay.events.filter(event => event.type === 'continuum/memory-decision')).toEqual(receipts)
    expect(requests).toHaveLength(coverage ? 3 : 1)
    if (coverage) {
      const stored = replay.events.filter(event => event.type === 'system/message')
      expect(JSON.stringify(stored)).toContain(guidance)
      const section = 'continuum:history-guidance'
      expect((await ctx.systemPrompt.assemble()).sections.some(row => row.name === section)).toBe(true)
      await [...ctx.loader.entries()].find(entry => entry.options.id === 'continuum-memory')!.fiber!.dispose()
      expect((await ctx.systemPrompt.assemble()).sections.some(row => row.name === section)).toBe(false)
    }
  } finally {
    releaseHttp.resolve(undefined)
    await ctx?.fiber.dispose()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) resolve()
        else reject(error)
      })
      server.closeAllConnections()
    })
    await rm(root, { recursive: true, force: true })
  }
})
