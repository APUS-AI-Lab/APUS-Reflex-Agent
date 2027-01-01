import { HistoryReplayWriter } from '../../../sdk/server/src/history.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { reflexContextMessageProjection } from '@deepseek-ai/dsh-compaction/reflex-context-projection'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { ToolCallId, createAssistantMessage, createToolResultMessage, createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, SessionLogOffset, type RequestHistory, type Session } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import GoalService from '@deepseek-ai/dsh-goal'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import Jev from '../../../experimental/apus-dsh-jev-plugin/src/index.ts'
import ContinuumMemory from '../src/service.ts'
import { ContinuumRequestHistory } from '../src/request-history.ts'
import type {} from '@deepseek-ai/dsh-session-query'
import { applyWorkAnswers, prepareWork, taskProgress, workProjection, workRows } from '../src/work-context.ts'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())) })

function workPair(key: string, name: string, args: object, text: string) {
  const id = ToolCallId(key)
  return [createAssistantMessage({ source: { provider: 'test', model: 'test' },
    content: [{ type: 'tool-call', name, arguments: JSON.stringify(args), id }] }),
  createToolResultMessage({ callId: id, content: [{ type: 'text', text }], isError: false })] as const
}

function workPlan(messages: readonly ReturnType<typeof workPair>[number][]) {
  const time = Date.now()
  const refs = messages.map(({ id }, index) => ({ id, time, turn: 1, step: Math.floor(index / 2) + 1 }))
  return prepareWork({ turn: 1, refs }, messages, { mode: 'active', maxRefs: 64, maxBytes: 4096, maxAgeMs: 60000, advice: false },
    { turn: 1, step: messages.length / 2 + 1 }, () => true)
}

function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function appendTurn(session: Session, turn: number, input: string, output: string, recallText?: string): void {
  session.append('turn/start', { turn })
  session.append('user/message', user(input), { surfaceOp: 'append' })
  if (recallText !== undefined) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: recallText }],
      source: { kind: 'continuum-memory', form: 'recall', version: 1, recordIds: [`memory-${turn}`] },
    }), { surfaceOp: 'append' })
  }
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    turn, step: 1, stream: [],
    message: createAssistantMessage({
      content: [{ type: 'text', text: output }],
      source: { provider: 'test', model: 'test' },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

function routeWindow(session: Session, contextWindow: number) {
  session.append('request/context', { provider: 'mock', model: 'mock', contextWindow })
}

class SmallWindow extends MockAdapter {
  override async resolveModel(provider: string, model: string) {
    return { ...await super.resolveModel(provider, model), context: { contextWindow: 2048 }, defaultMaxTokens: 128 }
  }
}

class CapacityAdapter extends MockAdapter {
  override async resolveModel(provider: string, model: string) {
    return {
      ...await super.resolveModel(provider, model),
      context: { contextWindow: 40 },
      defaultMaxTokens: 10,
    }
  }
}

describe('Continuum request history', () => {
  it.each([false, true])('keeps complementary optional rounds together across SDK replay (%s)', async (longTaskEvidence) => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('native-replay'))
    const source = Array.from({ length: 52 }, (_, i) => [
      { role: 'user' as const, content: `Statement ${i}` }, { role: 'assistant' as const, content: `Answer ${i}` },
    ]).flat()
    source.push({ role: 'assistant', content: 'Second part of the last reply' })
    const replayId = 'independent'
    session.append('debug/history-replay-intent', { version: 1, replayId, fingerprint: 'fixture', messageCount: source.length },
      { ignorable: true })
    await new HistoryReplayWriter(replayId, source).write(session, [], async () => {})
    const receipt = { replayId, canPrompt: true, historyMode: 'continuum-active' as const, sessionId: session.id,
      replayedMessages: source.length, replayedTurns: 52, admittedRecords: 52, deduplicatedRecords: 0, rejectedCandidates: 0,
      failedCandidates: 0, uncoveredSources: 0, sourcePersistence: 'durable' as const, indexPersistence: 'durable' as const }
    session.append('debug/history-replay', { version: 1, replayId, fingerprint: 'fixture', receipt })
    const prior = session.deriveMessages().filter(row => row.role !== 'system')
    const question = user('What happened to statement 3?')
    const point = { turn: 53, step: 1 }
    session.append('turn/start', { turn: point.turn })
    let allowed = true
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 128, evidenceRecall: true, evidencePlan: { mode: 'active', groupedEvidence: true }, historyAllowed: () => allowed,
    })
    const settings = { mode: 'active' as const, maxRefs: 128, maxBytes: 16384, maxAgeMs: 60000, advice: true, longTaskEvidence }
    const projection = workProjection(settings)
    const state = session.snapshotEvents().reduce((acc, event) => projection.apply(acc, event),
      projection.init(session.header, session.inheritedEventCount))
    const original = session.deriveMessages()
    const plan = prepareWork(state, original, settings, point, () => true)
    history.bindWork(session, plan)
    const ids = (messages = original, ask = question) => history.preview(session, messages, point, [ask])
      .filter(m => m.role !== 'system' && m.id !== ask.id).map(m => m.id)
    const required = prior.slice(-11).map(m => m.id)
    expect(ids()).toEqual(required)
    expect(history.recentSource(session, prior[3]!.id)).toBe(false)
    expect(history.recentSource(session, prior[4]!.id)).toBe(true)
    const older = history.olderEvidence(session, original, point, settings)
    expect(older).toHaveLength(45)
    const rows = workRows({ ...plan, groups: older }, original, 4096)
    expect(rows.filter(row => row.replayRound)).toHaveLength(45)
    expect(rows.every(row => row.text.includes('user:') && row.text.includes('assistant:'))).toBe(true)
    const trio = older.slice(1, 4).map(row => row.ids)
    const settled = { phase: 'settled' as const, groups: trio, requestDigest: 'fixture', ruleVersion: 'test' }
    const bind = (labels: string[][]) => {
      history.bindWork(session, applyWorkAnswers({ ...plan, groups: older }, { ...settled, labels }, false).plan)
    }
    bind([[], [], []])
    expect(ids()).toEqual(required)
    bind([['joint:0:1:2'], ['joint:0:1:2'], ['joint:0:1:2']])
    expect(ids()).toEqual([...trio.toReversed().flat(), ...required])
    expect(ids(original.filter(row => row.id !== trio[2]?.[1]))).toEqual(required)
    const cached = applyWorkAnswers({ ...plan, groups: older }, {
      ...settled, labels: trio.map(() => ['joint:0:1:2']),
    }, false).plan
    history.bindWork(session, applyWorkAnswers(cached, {
      ...settled, groups: [older[0]!.ids], labels: [[]],
    }, false).plan)
    expect(ids()).toEqual([...trio.toReversed().flat(), ...required])

    const fourth = older[0]!.ids
    const multi = applyWorkAnswers({ ...plan, groups: older }, {
      ...settled, groups: [...trio, fourth], labels: [...trio.map(() => ['joint:0:1:2']), ['finding']],
    }, false).plan
    const refreshed = (index: number) => applyWorkAnswers(multi, {
      ...settled, groups: [[...trio, fourth][index]!], labels: [['exclude']],
    }, false).plan
    history.bindWork(session, refreshed(3))
    expect(ids()).toEqual([...trio.toReversed().flat(), ...required])
    history.bindWork(session, refreshed(0))
    expect(ids()).toEqual([...fourth, ...required])
    const bundle = older.slice(0, 4).map(row => row.ids)
    history.bindWork(session, applyWorkAnswers({ ...plan, groups: older }, { ...settled, groups: bundle,
      labels: bundle.map(() => ['basis_0_1_2:0:1:2:3']) }, false).plan)
    expect(ids()).toEqual([...bundle[1]!, ...bundle[0]!, ...required])
    const noFirstWitness = original.filter(row => row.id !== bundle[1]?.[0])
    expect(ids(noFirstWitness)).toEqual([...bundle[2]!, ...bundle[0]!, ...required])
    expect(ids(noFirstWitness.filter(row => row.id !== bundle[2]?.[0]))).toEqual(required)
    const sources = older.slice(0, 6).map(row => row.ids)
    history.bindWork(session, applyWorkAnswers({ ...plan, groups: older }, { ...settled, groups: sources,
      labels: sources.map(() => ['pairs_2_3_4_5:0:1:2:3:4:5']) }, false).plan)
    expect(ids()).toEqual([...sources[4]!, ...sources[2]!, ...sources[1]!, ...sources[0]!, ...required])
    const withoutFirst = original.filter(row => row.id !== sources[2]?.[0])
    expect(ids(withoutFirst)).toEqual([...sources[4]!, ...sources[3]!, ...sources[1]!, ...sources[0]!, ...required])
    expect(ids(withoutFirst.filter(row => row.id !== sources[3]?.[0]))).toEqual(required)
    expect(ids(original.filter(row => row.id !== sources[0]?.[0]))).toEqual(required)
    bind([['joint:0:1:2'], ['finding', 'joint:0:1:2'], []])
    expect(ids()).toEqual([...trio[1]!, ...required])
    bind(trio.map(() => ['joint:0:1:2']))
    session.append('step/start', point)
    session.append('user/message', question, { surfaceOp: 'append' })
    history.project(session, session.deriveMessages(), point)
    const prefixEnd = session.snapshotEvents().at(-1)!.seq
    const confirmed = () => history.deliveredGroups?.(session) ?? []
    expect(confirmed()).toEqual([])
    session.append('llm/dispatch', { ...point, prefixEnd, sessionId: session.id })
    expect(confirmed()).toEqual([trio.map(ids => `user:${ids[0]}`)])
    const basis = 'basis_0_1_2:0:1:2:3'
    const second = { turn: 53, step: 2 }
    const judgement = { ...settled, groups: bundle, labels: bundle.map(() => [basis]), strengths: { [basis]: 0.88 } }
    history.bindWork(session, applyWorkAnswers({ ...plan, ...second, groups: older }, judgement, false).plan)
    history.project(session, session.deriveMessages(), second)
    const projectionEvent = session.snapshotEvents().findLast(event => event.type === 'continuum/history-projection')
    expect(projectionEvent?.data.work).toMatchObject({ groups: bundle, labels: judgement.labels })
    expect(projectionEvent?.data.work).not.toHaveProperty('strengths')
    const nextPrefix = session.snapshotEvents().at(-1)!.seq
    expect(history.deliveredChoices?.(session)?.[0]?.ballot).toBe('keep')
    session.append('llm/dispatch', { ...second, prefixEnd: nextPrefix, sessionId: session.id })
    expect(history.deliveredChoices(session)).toMatchObject([{
      ballot: 'basis_0_1_2', confidence: 0.88, version: 'fixture', selected: [0, 1],
      receipts: [[`user:${bundle[0]![0]}`], [`user:${bundle[1]![0]}`], [], []],
    }])
    allowed = false
    expect(confirmed()).toEqual([])
    expect(history.deliveredChoices(session)).toEqual([])
    expect(ids()).toEqual([])
  })

  it('retains the boundary of an empty input and the complete response during historical selection', () => {
    const input = user('')
    const reply = createAssistantMessage({ source: { provider: 'test', model: 'test' },
      content: [{ type: 'text', text: 'This was the previous reply.' }] })
    const group = { ids: [input.id, reply.id], priority: 1, replayRound: true, readEvidence: () => true }
    const plan = { turn: 8, step: 1, current: () => true, groups: [group] }
    expect(workRows(plan, [input, reply], 256)).toMatchObject([{ ids: group.ids, text: 'user: \nassistant: This was the previous reply.' }])
    expect(workRows(plan, [input, reply], 5)).toEqual([])
  })

  it('spends mixed history space on matching original ranges rather than clipping every message at the start', () => {
    const older = user(`I brought the bag. ${'树'.repeat(160)} I did not return the lantern.`)
    const newer = user(`I paid yesterday. ${'a'.repeat(260)} My lantern is from Harbor.`)
    const other = user('Check the exact location.')
    const groups = [older, newer].map(m => ({ ids: [m.id], priority: 1, replayRound: true, readEvidence: () => true }))
    const plan = { turn: 5, step: 2, current: () => true, groups: [...groups, { ids: [other.id], priority: 1 }] }
    const rows = workRows(plan, [older, newer, other], 400, 'Where is the lantern from?')
    expect(rows.some(row => row.text.includes('did not return the lantern'))).toBe(true)
    expect(rows.some(row => row.text.includes('lantern is from Harbor'))).toBe(true)
    expect(rows.reduce((sum, row) => sum + Buffer.byteLength(row.text), 0)).toBeLessThanOrEqual(400)
  })

  it('fits the complete tool exchange against the route, ignoring both legacy history limits', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 8192, historyRetainRange: { min: 4096, max: 16384 },
    })
    const session = ctx.sessions.create(SessionId('route-sized-history'))
    const question = user('Check the last failure before editing.')
    const pair = workPair('trace', 'bash', { command: 'inspect' }, 'failure details '.repeat(8000))
    const config = { provider: 'mock', model: 'mock', maxTokens: 4096 }
    const tools = [{ name: 'inspect', description: 'Read the test results.', parameters: {} }]
    session.append('turn/start', { turn: 1 })
    session.append('user/message', question, { surfaceOp: 'append' })
    session.append('request/header', { reason: 'initial', header: { config, tools } })
    const messages = [question, ...pair]
    const point = { turn: 1, step: 2 }
    const exact = ctx.tokenMeter.measureRequest({ ...config, tools, messages }) + config.maxTokens
    expect(ctx.tokenMeter.estimateMessage(pair[1])).toBeGreaterThan(16384)
    session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: exact })
    expect(history.preview(session, messages, point).map(m => m.id)).toEqual(messages.map(m => m.id))
    expect(history.project(session, messages, point).map(m => m.id)).toEqual(messages.map(m => m.id))
    session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: exact - 1 })
    expect(history.project(session, messages, point)).toEqual([question])
  })

  it('keeps current input and recall while omitting unrelated older messages', async () => {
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
    expect(ctx.get('continuumMemory')?.state()).toMatchObject({ enabled: true, mode: 'active' })
    const session = ctx.sessions.create(SessionId('bounded-history'))
    routeWindow(session, 1)
    expect(history!.allowsSummaryCompaction(session)).toBe(false)
    appendTurn(session, 1, 'unrelated old question', 'unrelated old answer', 'stale recall')
    appendTurn(session, 2, 'current question', 'current answer', 'selected original')
    const native = session.deriveMessages()

    const projected = history!.project(session, native, { turn: 2, step: 1 })
    expect(history!.constructor.name).toBe('ContinuumRequestHistory')
    const record = session.snapshotEvents().findLast(event => event.type === 'continuum/history-projection')
    expect(record?.data).toMatchObject({ historyRetainTokens: 0 })
    const text = projected.flatMap(message => message.content).flatMap(
      block => block.type === 'text' ? [block.text] : [],
    ).join('\n')
    expect(text).toContain('current question')
    expect(text).toContain('selected original')
    expect(text).not.toContain('unrelated old question')
    expect(text).not.toContain('stale recall')

    expect(record?.data).toMatchObject({
      turn: 2, step: 1,
      retainedMessageIds: projected.map(message => String(message.id)),
    })
  })

  it('drops the whole dependent recall when its source leaves the final view without resurrecting older recalls', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, { historyRetainTokens: 1 })
    const session = ctx.sessions.create(SessionId('guarded-history'))
    routeWindow(session, 1)
    appendTurn(session, 1, 'original evidence', 'answer', 'old recall')
    appendTurn(session, 2, 'current question', 'response', 'dependent recall')
    const all = session.deriveMessages()
    const original = all.find(m => m.role === 'user' && m.source.kind === 'user')!
    const recall = all.findLast(m => m.source?.kind === 'continuum-memory')!
    history.guardRecall(session, String(recall.id), [String(original.id)])
    const view = history.project(session, all, { turn: 2, step: 1 })
    expect(view.some(m => m.source?.kind === 'continuum-memory')).toBe(false)
    expect(view.some(m => m.id === original.id)).toBe(false)
    expect(session.snapshotEvents().at(-1)?.data).toMatchObject({ retainedMessageIds: view.map(m => m.id) })
    const question = all.findLast(m => m.role === 'user' && m.source.kind === 'user')!
    history.guardRecall(session, String(recall.id), [String(question.id)])
    expect(history.project(session, all, { turn: 2, step: 1 }).some(m => m.id === recall.id)).toBe(true)
  })

  it('rejects a changed recall even if it still carries the original message and record IDs', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) },
      { historyRetainTokens: 2048, evidenceRecall: true })
    const session = ctx.sessions.create(SessionId('bound-recall'))
    appendTurn(session, 1, 'Which coating is wet?', 'Checked.', 'Only the inner coating is wet.')
    const rows = session.deriveMessages()
    const recall = rows.find(row => row.source.kind === 'continuum-memory')!
    const point = { turn: 1, step: 2 }
    history.guardRecall(session, recall.id, [], point)
    expect(history.preview(session, rows, point)).toContainEqual(recall)
    const changed = rows.map(row => row.source.kind === 'continuum-memory'
      ? { ...row, content: [{ type: 'text' as const, text: 'Both coatings are wet.' }] } : row)
    expect(history.project(session, changed, point).some(row => row.id === recall.id)).toBe(false)
  })

  it('uses a dispatched user quote for a tool group only while the same original remains visible', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 4096, evidenceRecall: true, evidencePlan: { mode: 'active', groupedEvidence: true }, historyAllowed: () => true,
    })
    const session = ctx.sessions.create(SessionId('joint-lookup'))
    session.append('turn/start', { turn: 1 })
    const input = user('The order used the green card.')
    session.append('user/message', input, { surfaceOp: 'append' })
    const point = { turn: 1, step: 1 }
    session.append('step/start', point)
    history.project(session, [input], point)
    const prefixEnd = session.snapshotEvents().at(-1)!.seq
    expect(history.delivered(session, `user:${input.id}`)).toBe(false)
    const dispatch = session.append('llm/dispatch', { ...point, prefixEnd, sessionId: session.id })
    expect(history.delivered(session, `user:${input.id}`)).toBe(true)
    const [call, result] = workPair('benefit', 'memory_search', {}, 'The green card doubles points.')
    const reply = session.append('assistant/message', { ...point, prefixEnd, message: call, stream: [] }, { surfaceOp: 'append' })
    session.append('llm/dispatch-settled', { sessionId: session.id, dispatchSeq: dispatch.seq, settlementSeq: reply.seq })
    session.append('tool/result', { ...point, message: result }, { surfaceOp: 'append' })
    history.guardLookup(session, result.toolCallId, () => true, [], undefined, undefined, [], [], [input.id])
    const next = { turn: 1, step: 2 }
    expect(history.preview(session, [input, call, result], next)).toContainEqual(result)
    expect(history.preview(session, [user('Another card'), call, result], next)).not.toContainEqual(result)
    expect(history.preview(session, [{ ...input, content: [] }, call, result], next)).not.toContainEqual(result)
  })

  it('does not project a dependent lookup after its precise prerequisite is clipped or replaced', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) },
      { historyRetainTokens: 4096, evidenceRecall: true })
    const session = ctx.sessions.create(SessionId('linked-read'))
    session.append('turn/start', { turn: 1 })
    const input = user('Which measurements refer to the same production lot?')
    session.append('user/message', input, { surfaceOp: 'append' })
    const first = workPair('lot', 'memory_search', {}, 'Lot K had 50 inspections.')
    const second = workPair('passed', 'memory_search', {}, 'Of those, 45 passed.')
    const third = workPair('later', 'memory_search', {}, 'Two of these were repeated.')
    const position = { turn: 1, step: 4 }
    let readable = true
    history.guardLookup(session, first[1].toolCallId, () => readable)
    history.guardLookup(session, second[1].toolCallId, () => true, [first[1].toolCallId])
    history.guardLookup(session, third[1].toolCallId, () => true, [second[1].toolCallId])
    const messages = [input, ...first, ...second, ...third]
    expect(history.project(session, messages, position)).toEqual(messages)
    expect(history.preview(session, [input, ...second, ...third], position)).toEqual([input])
    readable = false
    expect(history.project(session, messages, position)).toEqual([input])
    expect(session.snapshotEvents().at(-1)?.data).toMatchObject({ retainedMessageIds: [input.id] })
  })

  it('does not reuse enhanced recall after its original projection binding is lost', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('cold-guard'))
    appendTurn(session, 1, 'source', 'answer', 'old recall')
    appendTurn(session, 2, 'new question', 'answer')
    const config = { historyRetainTokens: 100, conflict: { queryMode: 'active' as const } }
    const ctx2 = new Context()
    contexts.push(ctx2)
    const cold = new ContinuumRequestHistory(ctx2, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 100, evidenceRecall: true,
    })
    expect(cold.project(session, session.deriveMessages(), { turn: 2, step: 1 })
      .some(message => message.source.kind === 'continuum-memory')).toBe(false)
    const projection = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, config)
    const messages = session.deriveMessages()
    const view = projection.project(session, messages, { turn: 2, step: 1 })
    expect(view.some(m => m.source?.kind === 'continuum-memory')).toBe(false)
    expect(view.some(m => m.role === 'user' && m.source.kind === 'user')).toBe(true)
  })

  it('keeps an independent receipt across a large observation but never revives the superseded result', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const session = ctx.sessions.create(SessionId('work-receipts'))
    routeWindow(session, 1024)
    const pair = (key: string, text: string) => {
      const id = ToolCallId(key)
      return [createAssistantMessage({ source: { provider: 'test', model: 'test' },
        content: [{ type: 'tool-call', name: 'bash', arguments: '{}', id }] }),
      createToolResultMessage({ callId: id, content: [{ type: 'text', text }], isError: false })] as const
    }
    const branch = pair('branch', 'Created work branch')
    const passed = pair('old', 'Test passed')
    const failed = pair('new', 'Test failed'.repeat(4000))
    const native = [...branch, ...passed, ...failed]
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, { historyRetainTokens: 1024 })
    const position = { turn: 1, step: 4 }
    expect(history.project(session, native, position)).toEqual([])
    let current = true
    history.bindWork?.(session, { ...position, current: () => current, groups: [
      { ids: failed.map(m => m.id), priority: 0 }, { ids: branch.map(m => m.id), priority: 1 },
    ] })
    expect(history.project(session, native, position)).toEqual(branch)
    expect(history.project(session, native.slice(1), position)).toEqual([])
    expect(history.project(session, native, { ...position, step: 5 })).toEqual([])
    current = false
    expect(history.project(session, native, position)).toEqual([])
  })

  it.each(['new', 'error', 'repeat'])('resolves competing complete groups when the latest feedback is %s', async (change) => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    const session = ctx.sessions.create(SessionId('work-conflict'))
    const pair = (name: string, text: string, isError = false) => {
      const id = ToolCallId(name)
      return [createAssistantMessage({ source: { provider: 'test', model: 'test' },
        content: [{ type: 'tool-call', name: 'read', arguments: '{}', id }] }),
      createToolResultMessage({ callId: id, content: [{ type: 'text', text }], isError })] as const
    }
    const prior = pair('first', 'existing line')
    const receipt = pair('operation', 'created the artifact')
    const latest = pair('latest', change === 'new' ? 'existing line\nnew line' : 'existing line', change === 'error')
    const cost = (rows: typeof prior) => rows.reduce((sum, message) => sum + ctx.tokenMeter.estimateMessage(message), 0)
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) },
      {})
    routeWindow(session, Math.max(cost(latest), cost(receipt)))
    const point = { turn: 1, step: 4 }
    history.bindWork(session, { ...point, current: () => true,
      groups: [latest, receipt, prior].map((group, i) => ({ ids: group.map(m => m.id), priority: [0, -1, 2][i]! })) })
    expect(history.project(session, [...prior, ...receipt, ...latest], point)).toEqual(change === 'repeat' ? receipt : latest)
  })

  it.each([
    ['git switch -c preview', 'Created and selected preview', true],
    ['git checkout -b preview', '已切换到新分支 preview', true],
    ['git switch preview', 'Switched to branch preview\n[exit code: 1]', false],
    ['git switch preview', 'Switched to branch preview\n[timed out after 200ms]', false],
    ['git status', 'Switched to branch preview', false],
    ['git switch preview || echo unavailable', 'unavailable', false],
    ['git switch preview; echo done', 'done', false],
    ['git status; git switch preview', 'aktiver Zweig: preview', true],
    ['git switch preview && ls | sort', 'active', true],
    ['git switch preview | sort', 'active', false],
    ['git switch -c preview; git status', '新分支：preview', true],
    ['git switch -c preview; ls | sort', '新分支：preview', true],
    ['git switch -c preview | sort', 'preview', false],
  ] as const)('binds a workspace operation to its invocation, not the wording of %s: %s', (command, text, expected) => {
    const messages = workPair('first', 'bash', { command }, text)
    expect(workPlan(messages).groups[0]?.priority === -1).toBe(expected)
  })

  it('distinguishes file windows but invalidates all old windows on a native edit', () => {
    const first = workPair('first', 'read', { file_path: 'notes', offset: 3, limit: 2 }, 'first')
    const other = workPair('other', 'read', { file_path: 'notes', offset: 8, limit: 2 }, 'second')
    const repeat = workPair('repeat', 'read', { file_path: 'notes', limit: 2, offset: 3 }, 'latest')
    const edit = workPair('edit', 'edit', { file_path: 'notes' }, 'changed')
    expect(workPlan([...first, ...other, ...repeat]).groups.map(g => g.ids[0])).toEqual([repeat[0].id, other[0].id])
    expect(workPlan([...first, ...other, ...edit]).groups.map(g => g.ids[0])).toEqual([edit[0].id])
  })

  it('keeps new feedback and an earlier error when their combined cost displaces a receipt', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    for (const plugin of [LlmRuntime, SessionStore, SessionProjectionRegistry, TokenMeter]) await ctx.plugin(plugin)
    const session = ctx.sessions.create(SessionId('work-feedback'))
    const receipt = workPair('operation', 'write', { file_path: 'out' }, 'created'.repeat(100))
    const failure = workPair('error', 'bash', { command: 'make' }, 'failed'.repeat(80) + '\n[exit code: 1]')
    const latest = workPair('new', 'read', { file_path: 'trace' }, 'new evidence'.repeat(55))
    const native = [...receipt, ...failure, ...latest]
    const cost = (pair: typeof latest) => pair.reduce((n, m) => n + ctx.tokenMeter.estimateMessage(m), 0)
    const historyRetainTokens = cost(receipt) + Math.max(cost(failure), cost(latest))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) },
      {})
    routeWindow(session, historyRetainTokens)
    const plan = workPlan(native)
    history.bindWork(session, plan)
    expect(history.project(session, native, plan)).toEqual([...failure, ...latest])
  })

  it('classifies an oversized compound attempt without certifying it or exposing arguments', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const settings = { mode: 'active' as const, maxRefs: 16, maxBytes: 4096, maxAgeMs: 60000, advice: true, longTaskEvidence: true }
    const registry = new SessionProjectionRegistry(ctx)
    registry.register(workProjection(settings))
    const session = ctx.sessions.create(SessionId('compound-attempt'))
    session.append('turn/start', { turn: 1 })
    const [message, result] = workPair('verify', 'bash', { command: 'cd /private/path && npm test | tail' },
      'first line ' + 'x'.repeat(12000) + ' last line')
    session.append('assistant/message', { turn: 1, step: 1, message, stream: [] }, { surfaceOp: 'append' })
    session.append('tool/result', { turn: 1, step: 1, message: result }, { surfaceOp: 'append' })
    const messages = session.deriveMessages()
    const plan = prepareWork(registry.stateOf(session, 'continuumWork')!, messages, settings, { turn: 1, step: 2 }, () => true)
    const rows = workRows(plan, messages, settings.maxBytes)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.text).toContain('check attempt')
    expect(rows[0]?.text).toContain('first line')
    expect(rows[0]?.text).toContain('last line')
    expect(rows[0]?.text).toContain('omitted')
    expect(rows[0]?.text).not.toContain('/private/path')
    expect(Buffer.byteLength(rows[0]!.text)).toBeLessThanOrEqual(settings.maxBytes)
    expect(workRows(plan, messages, 10)).toHaveLength(0)
    expect(applyWorkAnswers(plan, { phase: 'settled', ruleVersion: 'test', requestDigest: 'test',
      groups: [rows[0]!.ids], labels: [['verified', 'result']] }, true).plan.groups[0]?.priority).not.toBe(-1)
  })

  it('keeps independent task objects and findings while replacing only the affected evidence', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const settings = { mode: 'active' as const, maxRefs: 16, maxBytes: 4096, maxAgeMs: 60000, advice: true, longTaskEvidence: true }
    const registry = new SessionProjectionRegistry(ctx)
    registry.register(workProjection(settings))
    const session = ctx.sessions.create(SessionId('independent-task-objects'))
    session.append('turn/start', { turn: 1 })
    session.append('user/message', user('Change both modules.'), { surfaceOp: 'append' })
    let step = 0
    const invoke = (tool: string, args: object) => {
      const pair = workPair(`work-${++step}`, tool, args, `result ${step}`)
      session.append('assistant/message', { turn: 1, step, message: pair[0], stream: [] }, { surfaceOp: 'append' })
      session.append('tool/result', { turn: 1, step, message: pair[1] }, { surfaceOp: 'append' })
      return pair[0].id
    }
    const first = invoke('edit', { path: 'a.ts' })
    const second = invoke('edit', { path: 'b.ts' })
    const checkA = invoke('bash', { command: 'git diff -- a.ts' })
    const checkB = invoke('bash', { command: 'git diff -- b.ts' })
    const replacement = invoke('write', { path: './a.ts' })
    const findings = ['First contract', 'Second contract'].map((text) => {
      const message = createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [{ type: 'text', text }] })
      session.append('assistant/message', { turn: 1, step: ++step, message, stream: [] }, { surfaceOp: 'append' })
      return [message.id]
    })
    session.append('continuum/history-projection', { version: 1, turn: 1, step: step + 1, retainedMessageIds: [],
      retainedCount: 0, omittedCount: 0, historyRetainTokens: 2048, work: { phase: 'settled', ruleVersion: 'fixture',
        requestDigest: 'fixture', groups: findings, labels: [['finding'], ['finding']] } })
    for (let i = 0; i < 12; i++) invoke('read', { path: `other-${i}` })
    const view = () => prepareWork(registry.stateOf(session, 'continuumWork')!, session.deriveMessages(), settings,
      { turn: 1, step: step + 1 }, () => true).groups.filter(g => g.taskEvidence).map(g => g.ids[0])
    expect(view()).toEqual(expect.arrayContaining([replacement, second, checkB, ...findings.flat()]))
    expect(view()).not.toContain(first)
    expect(view()).not.toContain(checkA)
    invoke('bash', { command: 'git switch other' })
    expect(view()).toEqual([])
  })

  it.each([false, true])('keeps a delivered premise without renewing a revoked or replaced grant (fact only: %s)', async (factOnly) => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('pending-premise'))
    const evidencePlan = { mode: 'active' as const, verifyPremises: factOnly }
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 2048, evidenceRecall: true, evidencePlan, historyAllowed: () => true,
    })
    const input = user('How long between the first shipment and the replacement?')
    const recall = createUserMessage({ content: [{ type: 'text', text: 'The replacement arrived on February 18.' }],
      source: { kind: 'continuum-memory', form: 'recall', version: 1, recordIds: ['arrival'] } })
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input, { surfaceOp: 'append' })
    session.append('user/message', recall, { surfaceOp: 'append' })
    let allowed = true
    const settings = { mode: 'active' as const, longTaskEvidence: !factOnly, maxRefs: 8, maxAgeMs: 60000, maxBytes: 4096, advice: true }
    const scope = { turn: 1, step: 1, historical: () => allowed, premises: ['arrival'] }
    history.guardRecall(session, recall.id, [], scope)
    const view = (step: number, enabled = true, messages = session.deriveMessages()) => {
      const point = { turn: 1, step }
      const groups = history.olderEvidence(session, messages, point, settings)
      history.bindWork(session, { ...point, current: () => true, groups,
        longTaskEvidence: !factOnly && enabled, shadow: factOnly && !enabled })
      return history.project(session, messages, point).map(m => m.id)
    }
    for (let step = 1; step <= 52; step++) {
      const point = { turn: 1, step }
      session.append('step/start', point)
      expect(view(step)).toContain(recall.id)
      const prefixEnd = session.snapshotEvents().at(-1)!.seq
      const dispatch = session.append('llm/dispatch', { ...point, prefixEnd, sessionId: session.id })
      const message = createAssistantMessage({ source: { provider: 'test', model: 'test' },
        content: [{ type: 'text', text: 'Looking for the shipment date.' }] })
      const reply = session.append('assistant/message', { ...point, prefixEnd, message, stream: [] }, { surfaceOp: 'append' })
      session.append('llm/dispatch-settled', { sessionId: session.id, dispatchSeq: dispatch.seq, settlementSeq: reply.seq })
      session.append('step/end', point)
    }
    expect(view(53, false)).not.toContain(recall.id)
    expect(view(53, true, session.deriveMessages().map(m => m.id === recall.id ? { ...m, content: [] } : m))).not.toContain(recall.id)
    allowed = false
    expect(view(53)).not.toContain(recall.id)
    allowed = true
    session.append('user/message', user('Switch to a separate order.'), { surfaceOp: 'append' })
    expect(view(53)).not.toContain(recall.id)
  })

  it.each(['allowed', 'revoked', 'oversized', 'not-selected', 'rejected', 'history_search', 'history_read', 'wrong-source'] as const)(
    'keeps the verified supplement with its tool call, not an arbitrary old result (%s)', async (kind) => {
      const ctx = new Context()
      contexts.push(ctx)
      await ctx.plugin(SessionStore)
      const session = ctx.sessions.create(SessionId('confirmed-lookup'))
      if (kind === 'oversized') routeWindow(session, 1)
      const native = kind.startsWith('history_') || kind === 'wrong-source'
      const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
        historyRetainTokens: kind === 'oversized' ? 1 : 2048, evidenceRecall: true,
        evidencePlan: { mode: 'active', verifyPremises: true, groupedEvidence: native }, historyAllowed: () => true,
      })
      const source = 'I paid the deposit in March.'
      if (native) session.append('user/message', user(source), { surfaceOp: 'append' })
      session.append('turn/start', { turn: 1 })
      session.append('user/message', user('Compare the revised price with the deposit.'), { surfaceOp: 'append' })
      const name = native ? kind === 'history_search' ? kind : 'history_read' : 'memory_search'
      const args = name === 'history_read' ? { event: 0 } : { query: 'deposit' }
      const text = !native ? source : name === 'history_search' ? `- event #0 offset 0: …#0 User: ${source}…`
        : `Source event #0, characters 0–50\n\n#0 User: ${kind === 'wrong-source' ? 'Other' : source}\n\n[end of source event]`
      const [call, result] = workPair('receipt', name, args, text)
      let allowed = true
      if (!native) history.guardLookup(session, result.toolCallId, () => allowed, [], undefined, text, [], kind === 'not-selected' ? [] : ['deposit'])
      for (let step = 1; step <= 7; step++) {
        const point = { turn: 1, step }
        session.append('step/start', point)
        history.project(session, session.deriveMessages(), point)
        const prefixEnd = session.snapshotEvents().at(-1)!.seq
        const dispatch = session.append('llm/dispatch', { ...point, prefixEnd, sessionId: session.id })
        const message = step === 1 ? call : createAssistantMessage({ source: { provider: 'test', model: 'test' },
          content: [{ type: 'text', text: 'Checking the contract.' }] })
        const reply = session.append('assistant/message', { ...point, prefixEnd, message, stream: [] }, { surfaceOp: 'append' })
        session.append('llm/dispatch-settled', { sessionId: session.id, dispatchSeq: dispatch.seq, settlementSeq: reply.seq })
        if (step === 1 && native) session.append('tool/call', { ...point, name, callId: result.toolCallId, arguments: JSON.stringify(args) })
        if (step === 1) session.append('tool/result', { ...point, message: result }, { surfaceOp: 'append' })
        session.append('step/end', point)
      }
      const point = { turn: 1, step: 8 }
      const input = session.deriveMessages()
      const groups = history.olderEvidence(session, input, point, { mode: 'active', maxRefs: 8, maxAgeMs: 60000, maxBytes: 4096, advice: true })
      const plan = { ...point, groups, current: () => true }
      history.bindWork(session, kind === 'rejected' ? applyWorkAnswers(plan, { phase: 'settled', ruleVersion: 'fixture',
        requestDigest: 'test', groups: [[call.id, result.id]], labels: [[]] }, false).plan : plan)
      allowed = kind !== 'revoked'
      const kept = history.project(session, input, point).map(m => m.id)
      expect(kept.includes(result.id)).toBe(kind === 'allowed' || kind.startsWith('history_'))
      expect(kept.includes(call.id)).toBe(kind === 'allowed' || kind.startsWith('history_'))
      if (native) {
        const question = input.findLast(m => m.source.kind === 'user')!
        const reads = () => history.deliveredReadbacks(session, question.id, 1, 8)
        const prefixEnd = session.snapshotEvents().at(-1)!.seq
        session.append('llm/dispatch', { ...point, prefixEnd, sessionId: session.id })
        expect(reads().size).toBe(kind === 'wrong-source' ? 0 : 1)
        if (kind !== 'wrong-source') {
          expect([...reads().values()][0]).toMatchObject({ messageId: result.id, receipt: `call:${result.toolCallId}`,
            start: 0, end: source.length })
          expect(history.deliveredReadbacks(session, 'different input', 1, 8).size).toBe(0)
          session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
          expect(reads().size).toBe(0)
        }
      }
    })

  it.each(['complete', 'revoked', 'displaced', 'partial', 'older', 'shared'] as const)(
    'protects both verified readings as one group when neither is independently selected (%s)', async (scenario) => {
      const ctx = new Context()
      contexts.push(ctx)
      await ctx.plugin(SessionStore)
      const session = ctx.sessions.create(SessionId('two-readings'))
      if (scenario === 'displaced') routeWindow(session, 1)
      const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
        historyRetainTokens: scenario === 'displaced' ? 1 : 2048, evidenceRecall: true,
        evidencePlan: { mode: 'active', verifyPremises: true, groupedEvidence: true }, historyAllowed: () => true,
      })
      session.append('turn/start', { turn: 1 })
      session.append('user/message', user('Compare the two instruments.'), { surfaceOp: 'append' })
      let allowed = true
      const pairs = ['North reading', 'South reading'].map((text, i) => {
        const pair = workPair(`reading${i}`, 'memory_search', { query: text }, text)
        history.guardLookup(session, pair[1].toolCallId, () => i === 0 || allowed, [], undefined, text, [], scenario === 'shared' ? [text, 'shared'] : [text])
        return pair
      })
      const final = scenario === 'older' ? 54 : 9
      for (let step = 1; step < final; step++) {
        const point = { turn: 1, step }
        session.append('step/start', point)
        history.project(session, session.deriveMessages(), point)
        const prefixEnd = session.snapshotEvents().at(-1)!.seq
        const dispatch = session.append('llm/dispatch', { ...point, prefixEnd, sessionId: session.id })
        const pair = pairs[step - 1]
        const message = pair?.[0] ?? createAssistantMessage({ source: { provider: 'test', model: 'test' },
          content: [{ type: 'text', text: 'Checking.' }] })
        const reply = session.append('assistant/message', { ...point, prefixEnd, message, stream: [] }, { surfaceOp: 'append' })
        session.append('llm/dispatch-settled', { sessionId: session.id, dispatchSeq: dispatch.seq, settlementSeq: reply.seq })
        if (pair) session.append('tool/result', { ...point, message: pair[1] }, { surfaceOp: 'append' })
        session.append('step/end', point)
      }
      const point = { turn: 1, step: final }
      const input = session.deriveMessages()
      const groups = history.olderEvidence(session, input, point, {
        mode: 'active', maxRefs: scenario === 'shared' ? 3 : 8, maxAgeMs: 60000, maxBytes: 4096, advice: true,
      })
      const plan = { ...point, groups, current: () => true }
      const rows = workRows(plan, input, 4096)
      expect(rows.filter(row => row.jointEvidence)).toHaveLength(2)
      history.bindWork(session, applyWorkAnswers(plan, { phase: 'settled', ruleVersion: 'fixture', requestDigest: 'test',
        groups: rows.map(row => row.ids), labels: [['joint:0:1'], ['joint:0:1']] }, false).plan)
      allowed = scenario !== 'revoked'
      const surface = scenario === 'partial' ? input.filter(row => row.id !== pairs[1]?.[1].id) : input
      const kept = history.project(session, surface, point).map(m => m.id)
      expect(pairs.flat().filter(m => kept.includes(m.id))).toHaveLength(['complete', 'older', 'shared'].includes(scenario) ? 4 : 0)
    })

  it('keeps the native answer with the verified result it interpreted, never a detached answer', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('native-result-interpretation'))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 2048, evidenceRecall: true, historyAllowed: () => true,
      evidencePlan: { mode: 'active', groupedEvidence: true, verifyPremises: true },
    })
    session.append('turn/start', { turn: 1 })
    session.append('user/message', user('Check the gauge.'), { surfaceOp: 'append' })
    const [call, tool] = workPair('gauge', 'memory_search', {}, 'Reference pressure: 4 bar.')
    let authorized = true
    history.guardLookup(session, tool.toolCallId, () => authorized, [], undefined, 'Reference pressure: 4 bar.', [], ['pressure'])
    const interpretation = createAssistantMessage({ source: { provider: 'test', model: 'test' },
      content: [{ type: 'text', text: 'This is the reference, not the live pressure.' }] })
    for (let step = 1; step <= 7; step++) {
      const point = { turn: 1, step }
      session.append('step/start', point)
      history.project(session, session.deriveMessages(), point)
      const prefixEnd = session.snapshotEvents().at(-1)!.seq
      const dispatch = session.append('llm/dispatch', { ...point, prefixEnd, sessionId: session.id })
      const message = step === 1 ? call : step === 2 ? interpretation : createAssistantMessage({
        source: { provider: 'test', model: 'test' }, content: [{ type: 'text', text: 'Reading.' }],
      })
      const reply = session.append('assistant/message', { ...point, prefixEnd, message, stream: [] }, { surfaceOp: 'append' })
      session.append('llm/dispatch-settled', { sessionId: session.id, dispatchSeq: dispatch.seq, settlementSeq: reply.seq })
      if (step === 1) session.append('tool/result', { ...point, message: tool }, { surfaceOp: 'append' })
      session.append('step/end', point)
    }
    const point = { turn: 1, step: 8 }
    const input = session.deriveMessages()
    const groups = history.olderEvidence(session, input, point, { mode: 'active', maxRefs: 8, maxAgeMs: 60000, maxBytes: 4096, advice: false })
    const linked = groups.find(group => group.ids.includes(tool.id))
    expect(linked?.ids).toEqual([call.id, tool.id, interpretation.id])
    const plan = { ...point, groups, current: () => true }
    history.bindWork(session, plan)
    expect(history.preview(session, input, point)).toContainEqual(interpretation)
    expect(history.preview(session, input.filter(m => m.id !== tool.id), point)).not.toContainEqual(interpretation)
    authorized = false
    expect(history.preview(session, input, point)).not.toContainEqual(interpretation)
  })

  it.each([false, true])('recovers a task change beyond fifty dispatches without stale verification (split: %s)', async (split) => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    ctx.sessions.registerMessageProjection(reflexContextMessageProjection)
    const settings = { mode: 'active' as const, maxRefs: 8, maxBytes: 4096, maxAgeMs: 60000, advice: true, longTaskEvidence: true }
    const registry = new SessionProjectionRegistry(ctx)
    registry.register(workProjection(settings))
    const session = ctx.sessions.create(SessionId('task-chain'))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 2048, evidenceRecall: true, evidencePlan: { mode: 'active' }, historyAllowed: () => true,
    })
    session.append('turn/start', { turn: 1 })
    session.append('user/message', user('Make a change and verify it.'), { surfaceOp: 'append' })
    const check = workPair('test', 'bash', { command: 'npm test' }, 'Passed before edit')
    const edit = workPair('edit', 'edit', { file_path: 'src/main.ts' }, 'Saved')
    const diff = workPair('diff', 'bash', { command: 'git diff' }, 'diff --git a/main b/main')
    const finding = createAssistantMessage({ source: { provider: 'test', model: 'test' },
      content: [{ type: 'text', text: 'The old interface must still accept an empty selection.' }] })
    const view = (step: number, enabled = true, messages = session.deriveMessages()) => {
      const point = { turn: 1, step }
      const state = registry.stateOf(session, 'continuumWork')!
      const plan = prepareWork(state, messages, { ...settings, longTaskEvidence: enabled }, point, () => true)
      if (split) history.bindRecent(session, { ...point, current: () => true, groups: [] })
      history.bindWork(session, plan)
      return history.project(session, messages, point).map(m => m.id)
    }
    for (let step = 1; step <= 56; step++) {
      const point = { turn: 1, step }
      session.append('step/start', point)
      view(step)
      const prefixEnd = session.snapshotEvents().at(-1)!.seq
      const dispatch = session.append('llm/dispatch', { ...point, prefixEnd, sessionId: session.id })
      const [message, result] = step === 4 ? [finding, undefined] as const
        : [check, edit, diff][step - 1] ?? workPair(`read-${step}`, 'read', { path: `other-${step}` }, 'data')
      const reply = session.append('assistant/message', { ...point, prefixEnd, message, stream: [] }, { surfaceOp: 'append' })
      for (const call of message.content) if (call.type === 'tool-call') {
        session.append('tool/call', { ...point, name: call.name, arguments: call.arguments, callId: call.id })
      }
      session.append('llm/dispatch-settled', { sessionId: session.id, dispatchSeq: dispatch.seq, settlementSeq: reply.seq })
      if (result) session.append('tool/result', { ...point, message: result }, { surfaceOp: 'append' })
      else session.append('continuum/history-projection', { version: 1, turn: 1, step: 5, retainedMessageIds: [],
        retainedCount: 0, omittedCount: 0, historyRetainTokens: 2048, work: { phase: 'settled', ruleVersion: 'fixture',
          requestDigest: 'fixture', groups: [[finding.id]], labels: [['requirement']] } })
      session.append('step/end', point)
    }
    const original = session.deriveMessages()
    const receipt = session.snapshotEvents().find(e => e.type === 'tool/result' && e.data.message.id === diff[1].id)!
    session.append('reflex/context-projection', { version: 1, revision: 1, action: 'remove', targets: [{
      seq: receipt.seq, block: 0, original: 'diff --git a/main b/main', tokenDelta: -1,
      hidden: [{ start: 0, end: 4, firstLine: 1, lastLine: 1 }],
    }] })
    const ids = view(57)
    expect(ids).toEqual(expect.arrayContaining([edit[0].id, edit[1].id, diff[0].id, diff[1].id]))
    expect(ids).toContain(finding.id)
    expect(view(57, true, original.map(m => m.id === finding.id ? { ...finding, content: [] } : m))).not.toContain(finding.id)
    expect(ids).not.toContain(check[1].id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(view(57, true, original)).not.toContain(diff[1].id)
    expect(view(57, false)).not.toContain(edit[1].id)
    const restored = registry.restore({}, session.snapshotEvents(), SessionLogOffset(0), session.header, session.inheritedEventCount)
    expect(restored.checkpoint.continuumWork?.val).toEqual(registry.stateOf(session, 'continuumWork'))
    const reject = { phase: 'settled' as const, ruleVersion: 'fixture', requestDigest: 'fixture',
      groups: [diff.map(row => row.id)], labels: [[]] }
    session.append('continuum/history-projection', { version: 1, turn: 1, step: 57, retainedMessageIds: ids,
      retainedCount: ids.length, omittedCount: 0, historyRetainTokens: 2048, work: reject })
    expect(view(58)).not.toContain(diff[1].id)
    expect(view(58)).toContain(edit[1].id)
    const changeIds = edit.map(row => row.id)
    for (const labels of [[], ['verified'], ['result']]) {
      const point = { turn: 1, step: 58 }
      const plan = prepareWork(registry.stateOf(session, 'continuumWork')!, session.deriveMessages(), settings, point, () => true)
      const vote = { ...reject, groups: [changeIds], labels: [labels] }
      const judged = applyWorkAnswers(plan, vote, false).plan
      expect.soft(judged.groups.find(g => g.ids[0] === edit[0].id)?.taskEvidence).toBe(true)
      history.bindWork(session, judged)
      expect.soft(history.project(session, session.deriveMessages(), point).map(m => m.id)).toEqual(expect.arrayContaining(changeIds))
      expect.soft(view(58)).toEqual(expect.arrayContaining(changeIds))
    }
    const replay = registry.restore({}, session.snapshotEvents(), SessionLogOffset(0), session.header, session.inheritedEventCount)
    expect(replay.checkpoint.continuumWork?.val).toEqual(registry.stateOf(session, 'continuumWork'))
    expect(view(58)).not.toContain(check[1].id)
    session.append('user/message', user('Different task'), { surfaceOp: 'append' })
    expect(view(59)).not.toContain(edit[1].id)
  })

  it('does not revive a superseded check through a delayed label or a parallel edit', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const settings = { mode: 'active' as const, maxRefs: 16, maxBytes: 4096, maxAgeMs: 60000, advice: true, longTaskEvidence: true }
    const registry = new SessionProjectionRegistry(ctx)
    registry.register(workProjection(settings))
    const session = ctx.sessions.create(SessionId('chain-revision'))
    const [message, result] = workPair('check', 'bash', { command: 'npm test' }, 'earlier success')
    session.append('turn/start', { turn: 1 })
    session.append('assistant/message', { turn: 1, step: 1, message, stream: [] }, { surfaceOp: 'append' })
    session.append('tool/result', { turn: 1, step: 1, message: result }, { surfaceOp: 'append' })
    const edit = workPair('edit', 'edit', { path: 'source' }, 'changed')
    const other = workPair('read', 'read', { path: 'file' }, 'notes')
    const batch = createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [...edit[0].content, ...other[0].content] })
    session.append('assistant/message', { turn: 1, step: 2, message: batch, stream: [] }, { surfaceOp: 'append' })
    for (const pair of [edit, other]) session.append('tool/result', { turn: 1, step: 2, message: pair[1] }, { surfaceOp: 'append' })
    session.append('continuum/history-projection', { version: 1, turn: 1, step: 3, retainedMessageIds: [],
      retainedCount: 0, omittedCount: 0, historyRetainTokens: 2048, work: { phase: 'settled', ruleVersion: 'v1',
        requestDigest: 'fixture', groups: [[message.id, result.id]], labels: [['result', 'verified']] } })
    const plan = prepareWork(registry.stateOf(session, 'continuumWork')!, session.deriveMessages(), settings,
      { turn: 1, step: 3 }, () => true)
    expect(plan.groups.filter(group => group.taskEvidence).map(group => group.ids)).toEqual([[batch.id, edit[1].id, other[1].id]])
  })

  it('connects a difference to its change, a failed check to its cause and a retry to the actual new outcome', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const settings = { mode: 'active' as const, maxRefs: 32, maxBytes: 4096, maxAgeMs: 60000, advice: true, longTaskEvidence: true }
    const registry = new SessionProjectionRegistry(ctx)
    registry.register(workProjection(settings))
    const session = ctx.sessions.create(SessionId('next-operation'))
    session.append('turn/start', { turn: 1 })
    let step = 0
    const operation = (command: string, text: string) => {
      const [message, result] = workPair(`attempt-${++step}`, 'bash', { command }, text)
      session.append('assistant/message', { turn: 1, step, message, stream: [] }, { surfaceOp: 'append' })
      session.append('tool/result', { turn: 1, step, message: result }, { surfaceOp: 'append' })
      const plan = prepareWork(registry.stateOf(session, 'continuumWork')!, session.deriveMessages(), settings,
        { turn: 1, step: step + 1 }, () => true)
      const advice = taskProgress(plan)
      if (advice) session.append('user/message', advice.notice, { surfaceOp: 'append' })
      return { advice, message }
    }
    expect(operation('git status', 'clean').advice).toBeUndefined()
    const change = operation('cd src && apply_patch < update', 'updated')
    expect(change.advice).toBeUndefined()
    const diff = operation('git diff --stat', '1 file changed')
    expect(diff.advice?.plan.groups.at(-1)?.requires).toEqual([diff.message.id, change.message.id])
    expect(JSON.stringify(diff.advice?.notice)).toContain('verification')
    expect(operation('git diff', 'more detail').advice).toBeUndefined()
    const failed = operation('cd src && npm test > output', '[exit code: 1]')
    expect(JSON.stringify(failed.advice?.notice)).toContain('failed')
    expect(operation('npm test', 'ok').advice).toBeUndefined()
    expect(operation('git diff', '1 file changed').advice).toBeUndefined()
  })

  it('links a repeated read to the matching change rather than an unrelated later edit', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const settings = { mode: 'active' as const, maxRefs: 32, maxBytes: 4096, maxAgeMs: 60000, advice: true, longTaskEvidence: true }
    const registry = new SessionProjectionRegistry(ctx)
    registry.register(workProjection(settings))
    const session = ctx.sessions.create(SessionId('matching-work'))
    session.append('turn/start', { turn: 1 })
    const pairs = [workPair('one', 'edit', { path: 'one.ts' }, 'saved'), workPair('two', 'edit', { path: 'two.ts' }, 'saved'),
      workPair('first', 'read', { path: 'one.ts' }, 'unchanged'), workPair('again', 'read', { path: 'one.ts' }, 'unchanged')]
    for (const [i, pair] of pairs.entries()) {
      session.append('assistant/message', { turn: 1, step: i + 1, message: pair[0], stream: [] }, { surfaceOp: 'append' })
      session.append('tool/result', { turn: 1, step: i + 1, message: pair[1] }, { surfaceOp: 'append' })
    }
    const plan = prepareWork(registry.stateOf(session, 'continuumWork')!, session.deriveMessages(), settings,
      { turn: 1, step: 5 }, () => true)
    const result = taskProgress(plan)
    expect(result?.plan.groups.at(-1)?.requires).toEqual([pairs[3]![0].id, pairs[0]![0].id])
    expect(taskProgress({ ...plan, current: () => false })).toBeUndefined()
  })

  it('keeps the failure cue only when the same-step repeat advice is absent from the actual request', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('advice-source'))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) },
      { historyAllowed: () => true, evidencePlan: { mode: 'active' } })
    const settings = { mode: 'active' as const, maxRefs: 32, maxBytes: 4096, maxAgeMs: 60000, advice: true, longTaskEvidence: true }
    const registry = new SessionProjectionRegistry(ctx)
    registry.register(workProjection(settings))
    const point = { turn: 1, step: 2 }
    session.append('turn/start', { turn: 1 })
    session.append('user/message', user('Check the change.'), { surfaceOp: 'append' })
    const [message, result] = workPair('failure', 'bash', { command: 'npm test' }, '[exit code: 1]')
    session.append('assistant/message', { turn: 1, step: 1, message, stream: [] }, { surfaceOp: 'append' })
    session.append('tool/result', { turn: 1, step: 1, message: result }, { surfaceOp: 'append' })
    const plan = prepareWork(registry.stateOf(session, 'continuumWork')!, session.deriveMessages(), settings, point, () => true)
    const repeat = createUserMessage({ source: { kind: 'system3-supervision', rule: 'repeated-error' } as never,
      content: [{ type: 'text', text: 'Inspect the repeated failure before retrying.' }] })
    const reminder = taskProgress(plan, [repeat])!
    const gap = applyWorkAnswers(plan, { phase: 'settled', ruleVersion: 'fixture', requestDigest: 'test',
      groups: [[message.id, result.id]], labels: [['gap']] }, true)
    expect.soft(JSON.stringify(gap.notice?.content)).toContain('step 1')
    expect.soft(JSON.stringify(gap.notice?.content)).not.toContain('npm test')
    session.append('user/message', repeat, { surfaceOp: 'append' })
    session.append('user/message', reminder.notice, { surfaceOp: 'append' })
    history.bindWork(session, reminder.plan)
    const all = session.deriveMessages()
    const kept = history.project(session, all, point)
    expect(kept).toContainEqual(repeat)
    expect.soft(kept).not.toContainEqual(reminder.notice)
    expect(history.project(session, all.filter(m => m.id !== repeat.id), point)).toContainEqual(reminder.notice)
    expect.soft(registry.stateOf(session, 'continuumWork')?.advised).not.toBe(true)
    const prefixEnd = session.snapshotEvents().at(-1)!.seq
    session.append('llm/dispatch', { ...point, prefixEnd, sessionId: session.id })
    expect(registry.stateOf(session, 'continuumWork')?.advised).toBe(true)
  })

  it('links a fresh repeat to an outstanding change only when its evidence can be retained', () => {
    const edit = workPair('change', 'edit', { path: 'doc' }, 'updated')
    const read = workPair('inspect', 'read', { path: 'index' }, 'same')
    const plan = workPlan([...edit, ...read])
    const groups = plan.groups.map(group => group.ids[0] === edit[0].id ? { ...group, taskEvidence: true, taskRole: 'change' } : group)
    const result = applyWorkAnswers({ ...plan, groups, longTaskEvidence: true }, {
      phase: 'settled', ruleVersion: 'fixture', requestDigest: 'fixture', groups: [read.map(m => m.id)], labels: [['repeat']],
    }, true)
    expect(JSON.stringify(result.notice?.content)).toContain('verify the current change')
    expect(result.plan.groups.find(group => group.ids[0] === result.notice?.id)?.requires).toContain(edit[0].id)
  })

  it('keeps settled findings and gaps from different batches only for opted-in long tasks', () => {
    const result = workPair('verify', 'check', {}, 'A failed')
    const later = workPair('change', 'update', {}, 'B changed')
    const messages = [...result, ...later]
    const refs = messages.map(({ id }, i) => ({ id, time: Date.now(), turn: 1, step: Math.floor(i / 2) + 1 }))
    for (const enabled of [false, true]) {
      const settings = { mode: 'active' as const, maxRefs: 64, maxBytes: 4096, maxAgeMs: 60000, advice: false, longTaskEvidence: enabled }
      const plan = prepareWork({ turn: 1, refs }, messages, settings, { turn: 1, step: 3 }, () => true)
      const classify = (base: typeof plan, pair: typeof result, labels: string[]) => applyWorkAnswers(base, {
        phase: 'settled', ruleVersion: 'fixture', requestDigest: 'fixture', groups: [pair.map(m => m.id)], labels: [labels],
      }, false).plan
      const marked = classify(classify(plan, result, ['gap']), later, ['finding'])
      expect(marked.groups.map(g => !!g.retainEvidence)).toEqual([enabled, enabled])
      expect(classify(marked, result, []).groups.map(g => !!g.retainEvidence)).toEqual([enabled, false])
    }
  })

  it('uses a verified result from any tool but never upgrades a failure or a disputed result', () => {
    const result = workPair('publish', 'make_artifact', {}, 'Artifact ready')
    const inspect = workPair('inspect', 'read', { file_path: 'README' }, 'notes')
    const plan = workPlan([...result, ...inspect])
    const rank = (tags: string[]) => applyWorkAnswers(plan, {
      phase: 'settled', ruleVersion: 'fixture', requestDigest: 'fixture', groups: [result.map(m => m.id)], labels: [tags],
    }, false).plan.groups.at(-1)?.priority
    expect(rank(['result', 'verified'])).toBe(-1)
    expect(rank(['result', 'verified', 'counter'])).toBe(0)
    const failed = workPair('failed', 'bash', { command: 'make' }, '[exit code: 2]')
    const guarded = applyWorkAnswers(workPlan([...failed, ...inspect]), {
      phase: 'settled', ruleVersion: 'fixture', requestDigest: 'fixture', groups: [failed.map(m => m.id)], labels: [['result', 'verified']],
    }, false)
    expect(guarded.plan.groups.at(-1)?.priority).not.toBe(-1)
  })

  it('prioritizes new source observations over repeated search offsets without displacing latest feedback', () => {
    const search = (key: string, seq: number, offset: number) => workPair(key, 'history_search', { offset },
      `- event #${seq} offset ${offset}: …Calibration is manual…`)
    const first = search('first', 7, 3)
    const copy = search('copy', 7, 21)
    const independent = search('corroboration', 8, 3)
    const latest = search('latest', 8, 21)
    const plan = workPlan([...first, ...copy, ...independent, ...latest])
    expect(plan.groups.map(row => [row.ids[0], row.priority])).toEqual([
      [latest[0].id, 0], [independent[0].id, 1], [copy[0].id, 2], [first[0].id, 1],
    ])
    expect(workPlan([first[0], independent[1], ...latest]).groups.at(-1)?.priority).toBe(2)
  })

  it('uses the last observed follow-up of a repeated lookup instead of padding the window', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    for (const plugin of [LlmRuntime, SessionStore, SessionProjectionRegistry, TokenMeter]) await ctx.plugin(plugin)
    const session = ctx.sessions.create(SessionId('work-lookup'))
    const cue = workPair('start', 'read', { file_path: 'config' }, 'inputs')
    const needed = workPair('expected', 'read', { file_path: 'spec' }, 'expected behaviour')
    const filler = workPair('other', 'read', { file_path: 'log' }, 'other lines '.repeat(200))
    const latest = workPair('latest', 'read', { file_path: 'config' }, 'inputs')
    const native = [...cue, ...needed, ...filler, ...latest]
    const budget = [...filler, ...latest].reduce((n, m) => n + ctx.tokenMeter.estimateMessage(m), 0)
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) },
      {})
    routeWindow(session, budget)
    const plan = workPlan(native)
    history.bindWork(session, plan)
    expect(history.project(session, native, plan)).toEqual([...needed, ...latest])
    const older = workPair('noise', 'read', { file_path: 'old' }, 'unrelated')
    const withoutCue = [...older, ...filler, ...needed, ...latest]
    const unrelated = workPlan(withoutCue)
    history.bindWork(session, unrelated)
    expect(history.project(session, withoutCue, unrelated)).toEqual([...needed, ...latest])
  })

  it.each([true, false])('recovers an older repeated result across an oversized gap only when stable: %s', async (stable) => {
    const ctx = new Context()
    contexts.push(ctx)
    for (const plugin of [LlmRuntime, SessionStore, SessionProjectionRegistry, TokenMeter]) await ctx.plugin(plugin)
    const session = ctx.sessions.create(SessionId('work-reuse'))
    routeWindow(session, 1024)
    const args = { command: 'inspect --state' }
    const prior = workPair('prior', 'bash', args, stable ? 'available' : 'pending')
    const result = workPair('result', 'bash', args, 'available')
    const gap = workPair('gap', 'read', { file_path: 'log' }, 'detail '.repeat(5000))
    const latest = workPair('latest', 'read', { file_path: 'next' }, 'instructions')
    const native = [...prior, ...result, ...gap, ...latest]
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) },
      { historyRetainTokens: 1024 })
    const plan = workPlan(native)
    history.bindWork(session, plan)
    expect(history.project(session, native, plan)).toEqual(stable ? [...result, ...latest] : [...latest])
  })

  it('retains distinct stable observations together without sending older copies', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    for (const plugin of [LlmRuntime, SessionStore, SessionProjectionRegistry, TokenMeter]) await ctx.plugin(plugin)
    const session = ctx.sessions.create(SessionId('independent-reuse'))
    routeWindow(session, 1024)
    const a = (id: string) => workPair(id, 'read', { file_path: 'spec' }, 'contract')
    const b = (id: string) => workPair(id, 'bash', { command: 'inspect' }, 'state')
    const newest = [...a('third'), ...b('fourth')]
    const gap = workPair('big', 'read', { file_path: 'data' }, 'detail '.repeat(5000))
    const note = workPair('next', 'read', { file_path: 'note' }, 'next')
    const native = [...a('first'), ...b('second'), ...newest, ...gap, ...note]
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) },
      { historyRetainTokens: 1024 })
    const plan = workPlan(native)
    history.bindWork(session, plan)
    expect(history.project(session, native, plan)).toEqual([...newest, ...note])
  })

  it('keeps the current runtime policies even when the work selection has no matching reference', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const session = ctx.sessions.create(SessionId('work-policies'))
    const policy = (text: string) => createUserMessage({ source: { kind: 'runtime-context', form: 'snapshot',
      sections: [{ name: 'approval:policy', text }] }, content: [{ type: 'text', text }] })
    const first = policy('Require confirmation')
    const current = policy('No writes')
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, { historyRetainTokens: 1024 })
    const position = { turn: 1, step: 2 }
    history.bindWork(session, { ...position, current: () => true, groups: [] })
    expect(history.project(session, [first, current], position)).toEqual([current])
    history.restrictHistory(session, 1, 2, new Set())
    expect(history.project(session, [first, current], position)).toEqual([])
  })

  it('keeps only the current task frame even without a semantic verdict', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    const session = ctx.sessions.create(SessionId('work-frame'))
    const frame = createUserMessage({ source: { kind: 'runtime-context', form: 'snapshot',
      sections: [{ name: 'system3:task-frame', text: 'Only inspect this task' }] },
    content: [{ type: 'text', text: 'Only inspect this task' }] })
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, { historyRetainTokens: 1 })
    const position = { turn: 1, step: 2 }
    history.bindWork(session, { ...position, current: () => true, groups: [] })
    expect(history.project(session, [frame], position)).toEqual([frame])
    const changed = createUserMessage({ source: { kind: 'runtime-context', form: 'snapshot',
      sections: [{ name: 'system3:task-frame', text: 'Pause' }] }, content: [{ type: 'text', text: 'Pause' }] })
    expect(history.project(session, [frame, changed], position)).toEqual([changed])
  })

  it('retains a complete parallel tool group or none of it at the history budget boundary', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'jev-test' })
    const ids = [ToolCallId('left'), ToolCallId('right')]
    const call = createAssistantMessage({
      content: ids.map(id => ({ type: 'tool-call' as const, id, name: 'read', arguments: '{}' })),
      source: { provider: 'test', model: 'test' },
    })
    const results = ids.map(callId => createToolResultMessage({
      callId, content: [{ type: 'text', text: 'result' }], isError: false,
    }))
    const group = [call, ...results]
    const budget = group.reduce((sum, message) => sum + ctx.tokenMeter.estimateMessage(message), 0)
    const session = ctx.sessions.create(SessionId('tool-group-budget'))
    const query = user('current query')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', query, { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1, step: 1, stream: [], message: call,
    }, { surfaceOp: 'append' })
    for (const message of results) {
      session.append('tool/result', { turn: 1, step: 1, message }, { surfaceOp: 'append' })
    }
    session.append('step/end', { turn: 1, step: 1 })
    const native = session.deriveMessages()
    expect(native).toEqual([query, ...group])

    const plugin = await ctx.plugin(ContinuumMemory, {
      enabled: true, mode: 'active', admission: 'user-message', scopes: ['workspace'],
      historyRetainTokens: budget - 1,
    })
    routeWindow(session, ctx.tokenMeter.estimateMessage(query) + budget - 1)
    const limitedHistory = ctx.get('requestHistory') as RequestHistory
    expect(limitedHistory.project(session, native, { turn: 1, step: 2 })).toEqual([query])
    expect(session.deriveMessages()).toEqual(native)
    expect(session.snapshotEvents().findLast(event => event.type === 'continuum/history-projection')?.data)
      .toMatchObject({ retainedMessageIds: [query.id], omittedCount: 3 })
    await plugin.dispose()
    await ctx.plugin(ContinuumMemory, {
      enabled: true, mode: 'active', admission: 'user-message', scopes: ['workspace'],
      historyRetainTokens: budget,
    })
    const history = ctx.get('requestHistory') as RequestHistory
    const position = { turn: 1, step: 2 }
    routeWindow(session, ctx.tokenMeter.estimateMessage(query) + budget)
    expect(history.project(session, native, position)).toEqual(native)

    expect(history.project(session, [...native, ...native], position)).toEqual(native)
    expect(history.project(session, [query, ...group, ...structuredClone(group)], position)).toEqual(native)
    const [left, right] = results
    const repeated = createToolResultMessage({
      callId: ids[0]!, content: [{ type: 'text', text: 'extra result' }], isError: false,
    })
    const recall = createUserMessage({
      content: [{ type: 'text', text: 'selected original' }],
      source: { kind: 'continuum-memory', form: 'recall', version: 1, recordIds: ['selected'] },
    })
    expect(history.project(session, [query, repeated, call, ...results], position)).toEqual(native)
    expect(history.project(session, [query, call, left!, recall, right!], position)).toEqual([query, recall])
    expect(history.project(session, [query, call, left!, repeated], position)).toEqual([query])
    expect(history.project(session, [query, call], position)).toEqual([query])
    expect(history.project(session, [query, query, call, left!, recall, recall, right!], position)).toEqual([query, recall])
  })

  it('ignores legacy history votes for live, stale and shadow plans', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('budget-control'))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 128, historyRetainRange: { min: 1, max: 2048 },
    })
    const pair = workPair('scan', 'read', { path: 'log.txt' }, 'independent observation '.repeat(80))
    const question = user('Compare this with the earlier observation.')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', question, { surfaceOp: 'append' })
    const input = [question, ...pair]
    const point = { turn: 1, step: 2 }
    const plan = { ...point, current: () => true, groups: [{ ids: pair.map(row => row.id), priority: 0 }] }
    const allowance = () => session.snapshotEvents().findLast(event => event.type === 'continuum/history-projection')?.data.historyRetainTokens
    history.bindWork(session, { ...plan, budgetChoice: 'increase' })
    expect(history.preview(session, input, point)).toEqual(input)
    expect(history.project(session, input, point)).toEqual(input)
    expect(allowance()).toBe(0)
    history.bindWork(session, { ...plan, budgetChoice: 'decrease' })
    expect(history.project(session, input, point)).toEqual(input)
    expect(allowance()).toBe(0)
    history.project(session, input, { ...point, step: 3 })
    expect(allowance()).toBe(0)
    for (const changed of [{ shadow: true }, { current: () => false }, { turn: 2 }]) {
      history.bindWork(session, { ...plan, budgetChoice: 'increase', ...changed })
      history.project(session, input, point)
      expect(allowance()).toBe(0)
    }
  })

  it('previews the same complete lookup without publishing a view or consuming its read grant', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('preview-lookup'))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 1024, evidenceRecall: true,
    })
    const question = user('Check the release notes')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', question, { surfaceOp: 'append' })
    const pair = workPair('release', 'memory_search', { query: 'release' }, 'Release frozen')
    const input = [question, ...pair]
    let authorized = true
    history.guardLookup(session, pair[1].toolCallId, () => authorized)
    const point = { turn: 1, step: 2 }
    const before = session.seq
    expect(history.preview(session, input, point)).toEqual(input)
    expect(session.seq).toBe(before)
    expect(history.project(session, input, point)).toEqual(input)
    expect(session.seq).toBe(before + 1)
    authorized = false
    expect(history.preview(session, input, point)).toEqual([question])
    expect(session.seq).toBe(before + 1)
    expect(history.project(session, input, point)).toEqual([question])
  })

  it('delivers an intact authorized lookup on the next step even when the optional history budget is exhausted', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('first-lookup-delivery'))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 1, evidenceRecall: true, evidencePlan: { mode: 'active' },
    })
    const question = user('Which fixtures are already installed?')
    const [call, result] = workPair('fixtures', 'memory_search', { query: 'installed fixtures' }, 'The west room already has a bracket.')
    const next = { turn: 1, step: 2 }
    session.append('turn/start', { turn: 1 })
    session.append('user/message', question, { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', { turn: 1, step: 1, stream: [], message: call }, { surfaceOp: 'append' })
    session.append('tool/result', { turn: 1, step: 1, message: result }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    let authorized = true
    history.guardLookup(session, result.toolCallId, () => authorized, [], undefined, 'The west room already has a bracket.')
    const native = session.deriveMessages()
    const before = session.seq
    expect(history.preview(session, native, next)).toEqual([question, call, result])
    expect(session.seq).toBe(before)
    expect(history.project(session, native, next)).toEqual([question, call, result])
    expect(history.project(session, [question, call], next)).toEqual([question])
    authorized = false
    expect(history.project(session, native, next)).toEqual([question])
  })

  it('requires a live session read grant and an unchanged native result to keep a history read above the soft limit', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('native-read'))
    let allowed = true
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 1, evidenceRecall: true, evidencePlan: { mode: 'active' }, historyAllowed: () => allowed,
    })
    const input = user('Check the original request')
    const [call, result] = workPair('native', 'history_read', { event: 1 }, 'Use the south wall.')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input, { surfaceOp: 'append' })
    const step = { turn: 1, step: 1 }
    session.append('step/start', step)
    session.append('assistant/message', { ...step, message: call, stream: [] }, { surfaceOp: 'append' })
    session.append('tool/call', { ...step, callId: result.toolCallId, name: 'history_read', arguments: '{"event":1}' })
    session.append('tool/result', { ...step, message: result }, { surfaceOp: 'append' })
    const next = { turn: 1, step: 2 }
    const native = session.deriveMessages()
    expect(history.project(session, native, next)).toEqual([input, call, result])
    expect(history.preview(session, [input, call, { ...result, content: [{ type: 'text', text: 'Use the east wall.' }] }], next))
      .toEqual([input])
    allowed = false
    expect(history.project(session, native, next)).toEqual([input])
  })

  it('keeps a native operation from the last five rounds above the optional limit without task work', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('independent-operation'))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 1, evidenceRecall: true, evidencePlan: { mode: 'active' }, historyAllowed: () => true,
    })
    const prompt = user('Inspect this file.')
    const [call, result] = workPair('inspect', 'read', { path: 'status.txt' }, 'Still under review.')
    const point = { turn: 1, step: 1 }
    session.append('turn/start', { turn: 1 })
    session.append('step/start', point)
    session.append('user/message', prompt, { surfaceOp: 'append' })
    history.project(session, session.deriveMessages(), point)
    const prefixEnd = session.snapshotEvents().at(-1)!.seq
    const dispatch = session.append('llm/dispatch', { ...point, prefixEnd, sessionId: session.id })
    const reply = session.append('assistant/message', { ...point, prefixEnd, message: call, stream: [] }, { surfaceOp: 'append' })
    for (const block of call.content) if (block.type === 'tool-call') {
      session.append('tool/call', { ...point, callId: block.id, name: block.name, arguments: block.arguments })
    }
    session.append('llm/dispatch-settled', { sessionId: session.id, dispatchSeq: dispatch.seq, settlementSeq: reply.seq })
    session.append('tool/result', { ...point, message: result }, { surfaceOp: 'append' })
    const next = { turn: 1, step: 2 }
    history.bindRecent(session, { ...next, current: () => true, groups: [] })
    const native = session.deriveMessages()
    expect(history.preview(session, native, next)).toEqual([prompt, call, result])
    expect(history.preview(session, native.slice(0, -1), next)).toEqual([prompt])
    history.bindWork(session, workPlan([call, result]))
    expect(history.project(session, native, next)).toEqual([prompt, call, result])
  })

  it('keeps the complete native tool exchange when a separate task plan is empty, expired or full', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('independent-tool-group'))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 2048, evidenceRecall: true, evidencePlan: { mode: 'active', groupedEvidence: true }, historyAllowed: () => true,
    })
    const question = user('Check the two readings.')
    const first = workPair('success', 'memory_search', { query: 'first' }, 'First observation')
    const second = workPair('failed', 'memory_search', { query: 'second' }, 'Read unavailable')
    const call = createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [...first[0].content, ...second[0].content] })
    const failure = { ...second[1], isError: true }
    const step = { turn: 1, step: 1 }
    const next = { turn: 1, step: 2 }
    session.append('turn/start', { turn: 1 })
    session.append('user/message', question, { surfaceOp: 'append' })
    session.append('step/start', step)
    session.append('assistant/message', { ...step, message: call, stream: [] }, { surfaceOp: 'append' })
    for (const block of call.content) if (block.type === 'tool-call') {
      session.append('tool/call', { ...step, callId: block.id, name: block.name, arguments: block.arguments })
    }
    for (const message of [first[1], failure]) session.append('tool/result', { ...step, message }, { surfaceOp: 'append' })
    let granted = true
    history.guardLookup(session, first[1].toolCallId, () => granted, [], undefined, 'First observation')
    const plan = { ...next, current: () => true, groups: [] }
    history.bindRecent(session, plan)
    const native = session.deriveMessages()
    const expected = [question, call, first[1], failure]
    expect(history.preview(session, native, next)).toEqual(expected)
    for (const task of [plan, { ...plan, current: () => false }, workPlan([call, first[1], failure])]) {
      history.bindWork(session, { ...task, ...next })
      expect(history.project(session, native, next)).toEqual(expected)
      expect(history.preview(session, native.slice(0, -1), next)).toEqual([question])
    }
    granted = false
    expect(history.preview(session, native, next)).toEqual([question])
  })

  it('keeps parallel native lookups with a reasoning block but refuses altered or incomplete groups', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    ctx.sessions.registerMessageProjection(reflexContextMessageProjection)
    const session = ctx.sessions.create(SessionId('parallel-lookups'))
    let granted = true
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 1, evidenceRecall: true, evidencePlan: { mode: 'active' }, historyAllowed: () => granted,
    })
    const question = user('Compare the original statements.')
    const pair = workPair('native-1', 'history_read', { event: 9 }, 'First source')
    const other = workPair('native-2', 'history_search', { query: 'original' }, 'Second source')
    const call = createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [
      { type: 'reasoning', text: 'fixture' }, ...pair[0].content, ...other[0].content,
    ] })
    const step = { turn: 1, step: 1 }
    session.append('turn/start', { turn: 1 })
    session.append('user/message', question, { surfaceOp: 'append' })
    session.append('step/start', step)
    session.append('assistant/message', { ...step, message: call, stream: [] }, { surfaceOp: 'append' })
    for (const block of call.content) {
      if (block.type === 'tool-call') {
        session.append('tool/call', { ...step, callId: block.id, name: block.name, arguments: block.arguments })
      }
    }
    const firstResult = session.append('tool/result', { ...step, message: other[1] }, { surfaceOp: 'append' })
    session.append('tool/result', { ...step, message: pair[1] }, { surfaceOp: 'append' })
    const native = session.deriveMessages()
    const next = { turn: 1, step: 2 }
    expect(history.project(session, native, next)).toEqual([question, call, other[1], pair[1]])
    expect(history.preview(session, native.slice(0, -1), next)).toEqual([question])
    expect(history.preview(session, [question, call, other[1], { ...pair[1], content: other[1].content }], next)).toEqual([question])
    session.append('reflex/context-projection', { version: 1, revision: 1, action: 'remove', targets: [{
      seq: firstResult.seq, block: 0, original: 'Second source', tokenDelta: -1,
      hidden: [{ start: 0, end: 6, firstLine: 1, lastLine: 1 }],
    }] })
    const projected = session.deriveMessages()
    expect(history.project(session, projected, next)).toEqual([question, call, projected[2], pair[1]])
    expect(JSON.stringify(projected)).not.toContain('Second source')
    expect(history.preview(session, native, next)).toEqual([question])
    granted = false
    expect(history.preview(session, projected, next)).toEqual([question])
    expect(history.preview(session, native, next)).toEqual([question])
  })

  it('does not recover unverified imported messages from the token tail after history use is forbidden', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('history-off'))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      evidencePlan: { mode: 'active' }, evidenceRecall: true, historyRetainTokens: 8192,
    })
    appendTurn(session, 1, 'Old statement', 'Old response', 'Old evidence')
    session.append('turn/start', { turn: 2 })
    const current = user('Do not use my history. Translate this phrase.')
    session.append('user/message', current, { surfaceOp: 'append' })
    expect(history.project(session, session.deriveMessages(), { turn: 2, step: 1 })).toEqual([current])
  })

  it('does not infer a delivered round from an unpaired projection and assistant reply', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('missing-dispatch'))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 8192, evidenceRecall: true, evidencePlan: { mode: 'active' },
    })
    session.append('turn/start', { turn: 1 })
    session.append('user/message', user('Question'), { surfaceOp: 'append' })
    const step = { turn: 1, step: 1 }
    session.append('step/start', step)
    history.project(session, session.deriveMessages(), step)
    const prefixEnd = session.snapshotEvents().at(-1)!.seq
    const message = createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [{ type: 'text', text: 'Reply' }] })
    session.append('assistant/message', { ...step, prefixEnd, message, stream: [] }, { surfaceOp: 'append' })
    session.append('step/end', step)
    expect(() => history.project(session, session.deriveMessages(), { turn: 1, step: 2 })).toThrow(/dispatch/u)
  })

  it('never dispatches an opt-in plan without a known input and output allowance', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 1, evidenceRecall: true, evidencePlan: { mode: 'active' },
    })
    const request = { provider: 'test', model: 'test', messages: [user('Inspect')] }
    expect(() => { history.assertRequestFits(request, undefined) }).toThrow(/capacity/u)
    expect(() => { history.assertRequestFits(request, 1024) }).toThrow(/output/u)
    expect(() => { history.assertRequestFits({ ...request, maxTokens: 32 }, 1024) }).not.toThrow()
    expect(() => { history.assertRequestFits({ ...request, maxTokens: 1024 }, 1024) }).toThrow(/before dispatch/u)
  })

  it('does not carry a lookup grant to a replacement question in the same turn', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('replace-question'))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 4096, evidenceRecall: true,
    })
    const first = user('Trace the previous release')
    const second = user('Stop that investigation. Review only the new archive.')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', first, { surfaceOp: 'append' })
    const pair = workPair('trace', 'memory_search', { query: 'release' }, 'Prior release notes')
    const prior = [first, ...pair]
    history.guardLookup(session, pair[1].toolCallId, () => true)
    expect(history.project(session, prior, { turn: 1, step: 2 })).toEqual(prior)
    session.append('user/message', second, { surfaceOp: 'append' })
    expect(history.project(session, [...prior, second], { turn: 1, step: 3 })).toEqual([first, second])
  })

  it.each([false, true])('retains authorized evidence across an oversized group, work plan: %s', async (useWork) => {
    const ctx = new Context()
    contexts.push(ctx)
    for (const plugin of [LlmRuntime, SessionStore, SessionProjectionRegistry, TokenMeter]) await ctx.plugin(plugin)
    const session = ctx.sessions.create(SessionId('lookup-after-gap'))
    const query = user('Compare two published versions')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', query, { surfaceOp: 'append' })
    const a = workPair('before', 'memory_search', { query: 'previous revision' }, 'Previous revision: blue')
    const b = workPair('after', 'history_read', { event: 12 }, 'Current revision: amber')
    const gap = workPair('archive', 'read', { file_path: 'archive' }, 'raw data '.repeat(4000))
    const latest = workPair('check', 'read', { file_path: 'README' }, 'New instructions')
    const native = [...a, ...b, ...gap, ...latest]
    const cost = [...a, ...b, ...latest].reduce((n, m) => n + ctx.tokenMeter.estimateMessage(m), 0)
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: cost, evidenceRecall: true,
    })
    routeWindow(session, ctx.tokenMeter.estimateMessage(query) + cost)
    const plan = workPlan(native)
    if (useWork) history.bindWork(session, plan)
    let current = true
    history.guardLookup(session, a[1].toolCallId, () => current)
    const messages = [query, ...native]
    expect(history.preview(session, messages, plan)).toEqual([query, ...a, ...b, ...latest])
    expect(history.project(session, messages, plan)).toEqual([query, ...a, ...b, ...latest])
    current = false
    expect(history.project(session, messages, plan)).toEqual([query, ...b, ...latest])
    history.restrictHistory(session, plan.turn, plan.step, new Set())
    expect(history.project(session, messages, plan)).toEqual([query])
  })

  it('prefers an earlier lookup over optional reads, but not over the latest feedback or a failure', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    for (const plugin of [LlmRuntime, SessionStore, SessionProjectionRegistry, TokenMeter]) await ctx.plugin(plugin)
    const session = ctx.sessions.create(SessionId('lookup-before-read'))
    const query = user('Check the release against earlier requirements')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', query, { surfaceOp: 'append' })
    const prior = workPair('first', 'memory_search', { query: 'release' }, 'Original requirement')
    const optional = workPair('other', 'read', { file_path: 'log' }, 'notes '.repeat(50))
    const newest = workPair('latest', 'read', { file_path: 'current' }, 'Current version')
    const price = (group: typeof prior) => group.reduce((sum, m) => sum + ctx.tokenMeter.estimateMessage(m), 0)
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: Math.max(price(prior), price(optional)) + price(newest), evidenceRecall: true,
    })
    const point = { turn: 1, step: 4 }
    routeWindow(session, ctx.tokenMeter.estimateMessage(query) + Math.max(price(prior), price(optional)) + price(newest))
    history.guardLookup(session, prior[1].toolCallId, () => true)
    expect(history.project(session, [query, ...prior, ...optional, ...newest], point)).toEqual([query, ...prior, ...newest])
    const failure = { ...optional[1], isError: true }
    expect(history.project(session, [query, ...prior, optional[0], failure, ...newest], point)).toEqual([
      query, optional[0], failure, ...newest,
    ])
  })

  it('does not let a failed duplicate call ID stand in for authorization of a successful result', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('ambiguous-search-results'))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 1024, evidenceRecall: true,
    })
    const input = user('Check archived material')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input, { surfaceOp: 'append' })
    const saved = workPair('reused', 'memory_search', { query: 'before' }, 'Private detail')
    const [call, message] = workPair('reused', 'memory_search', { query: 'after' }, 'Not authorized')
    const failure = { ...message, isError: true }
    const position = { turn: 1, step: 3 }
    expect(history.project(session, [input, call, failure], position)).toEqual([input, call, failure])
    expect(history.project(session, [input, ...saved, call, failure], position)).toEqual([input])
  })

  it('keeps the newest identical history lookup as a complete pair without hiding different evidence', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('duplicate-history-search'))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 4096, evidenceRecall: true,
    })
    const input = user('Which tickets did I buy?')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', input, { surfaceOp: 'append' })
    function lookup(name: string, id: string, text: string) {
      const callId = ToolCallId(id)
      return [createAssistantMessage({
        source: { provider: 'test', model: 'test' },
        content: [{ type: 'tool-call', id: callId, name, arguments: '{"query":"tickets"}' }],
      }), createToolResultMessage({ callId, content: [{ type: 'text', text }], isError: false })]
    }
    const older = lookup('history_search', 'a', 'Train tickets')
    const other = lookup('history_search', 'b', 'Concert tickets')
    const unrelated = lookup('buy', 'c', 'Train tickets')
    const newer = lookup('history_search', 'd', 'Train tickets')
    const native = [input, ...older, ...other, ...unrelated, ...newer]
    const view = history.project(session, native, { turn: 1, step: 5 })
    expect(view).toEqual([input, ...other, ...unrelated, ...newer])
    expect(native).toHaveLength(9)
    const position = { turn: 1, step: 5 }
    const memory = lookup('memory_search', 'e', 'Evidence withdrawn')
    const all = [...native, ...memory]
    let allowed = true
    history.guardLookup(session, ToolCallId('e'), () => allowed)
    expect(history.project(session, all, position)).toContain(memory[1])
    allowed = false
    expect(history.project(session, all, position)).toEqual(view)
    expect(all).toHaveLength(11)
  })

  it('drops only the task addition when the recorded model window has no spare capacity', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    const session = ctx.sessions.create(SessionId('task-capacity'))
    const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
      historyRetainTokens: 2048, evidencePlan: { mode: 'active' }, historyAllowed: () => true,
    })
    const point = { turn: 1, step: 2 }
    const prompt = user('Verify the inventory.')
    const notice = createUserMessage({ source: { kind: 'continuum-work', form: 'notice', summary: 'Task progress check' },
      content: [{ type: 'text', text: 'Verify the earlier inventory check before repeating it.' }] })
    const config = { provider: 'mock', model: 'mock', maxTokens: 32 }
    const tools = [{ name: 'inspect', description: 'Read the stock count.', parameters: {} }]
    session.append('turn/start', { turn: 1 })
    session.append('user/message', prompt, { surfaceOp: 'append' })
    session.append('user/message', notice, { surfaceOp: 'append' })
    session.append('request/header', { reason: 'initial', header: { config, tools } })
    const native = session.deriveMessages()
    const exact = ctx.tokenMeter.measureRequest({ ...config, tools, messages: native }) + config.maxTokens
    const current = () => true
    history.bindRecent(session, { ...point, current, groups: [] })
    history.bindWork(session, { ...point, current, notice: notice.id, groups: [{ ids: [notice.id], priority: 1, requires: [prompt.id] }] })
    session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: exact })
    expect(history.preview(session, native, point, [], true)).toEqual([prompt])
    expect(history.project(session, native, point)).toEqual([prompt, notice])
    session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: exact - 1 })
    expect(history.project(session, native, point)).toEqual([prompt])
    expect(() => { history.assertRequestFits({ ...config, tools, messages: native }, exact - 1) }).toThrow(/before dispatch/u)
  })

  it('allows an exact capacity fit and rejects one token less', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'jev-test' })
    await ctx.plugin(ContinuumMemory, {
      enabled: true, mode: 'active', admission: 'user-message', scopes: ['workspace'],
    })
    const request: GenerateOptions = {
      provider: 'mock', model: 'mock', messages: [user('current')], maxTokens: 10,
    }
    const inputTokens = ctx.tokenMeter.measureRequest(request)
    const history = ctx.get('requestHistory') as RequestHistory
    expect(() => { history.assertRequestFits(request, inputTokens + 10) }).not.toThrow()
    expect(() => { history.assertRequestFits(request, inputTokens + 9) }).toThrow(/before dispatch/)
  })

  it('keeps the native history when the dual-function switch is unavailable', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(ContinuumMemory, {
      enabled: true, mode: 'active', admission: 'user-message', candidatePool: 'all', scopes: ['workspace'],
      historyRetainTokens: 1,
    })
    const history = ctx.get('requestHistory') as RequestHistory | undefined
    const session = ctx.sessions.create(SessionId('native-without-reflex'))
    expect(history!.allowsSummaryCompaction(session)).toBe(true)
    appendTurn(session, 1, 'old question', 'old answer', 'old recall')
    const native = session.deriveMessages()

    const projected = history!.project(session, native, { turn: 1, step: 1 })
    expect(projected).toEqual(native)
    expect(session.snapshotEvents().some(event => event.type === 'continuum/history-projection')).toBe(false)
  })

  it('keeps only the current Goal revision as a current requirement', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(GoalService)
    await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'jev-test' })
    await ctx.plugin(ContinuumMemory, {
      enabled: true, mode: 'active', admission: 'user-message', candidatePool: 'all', scopes: ['workspace'],
      historyRetainTokens: 1,
    })
    const agent = await ctx.agentLoop.create(SessionId('goal-history-view'), {
      provider: 'mock', model: 'mock',
    })
    const created = ctx.goals.create(agent, { objective: 'old requirement' })
    const updated = ctx.goals.edit(agent, { id: created.id, revision: created.revision }, {
      objective: 'current requirement',
    })
    const session = agent.session
    routeWindow(session, 1)
    appendTurn(session, 1, 'old unrelated input', 'old unrelated answer')
    session.append('turn/start', { turn: 2 })
    for (const [revision, text] of [[created.revision, 'old requirement'], [updated.revision, 'current requirement']] as const) {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'goal', goalId: created.id, revision, round: 1 },
      }), { surfaceOp: 'append' })
    }
    session.append('user/message', user('current query'), { surfaceOp: 'append' })

    const history = ctx.get('requestHistory') as RequestHistory | undefined
    const projected = history!.project(session, session.deriveMessages(), { turn: 2, step: 1 })
    const text = projected.flatMap(message => message.content).flatMap(
      block => block.type === 'text' ? [block.text] : [],
    ).join('\n')
    expect(text).toContain('current requirement')
    expect(text).toContain('current query')
    expect(text).not.toContain('old requirement')
    expect(text).not.toContain('old unrelated input')
  })
  it('keeps both facts in the final request when a new recall replaces the previous one', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'jev-test' })
    ctx.provide('continuumMemoryAdmitter', {
      admit: async () => ({ admitted: [] }),
      judgeExecution: async (_agent, input) => input.candidates.map(({ id }) => ({ id, tags: ['history'] })),
    })
    await ctx.plugin(ContinuumMemory, {
      enabled: true, mode: 'active', admission: 'user-message', executionAdmission: 'verified',
      scopes: ['workspace'], historyRetainTokens: 1,
    })
    ctx.tools.register(defineContentToolFixture({
      name: 'history_search', description: 'Read a previous fact.', parameters: {},
      async execute() { return [{ type: 'text', text: 'Atlas leaves Friday.' }] },
    }))
    const adapter = new SmallWindow([
      textResponse('noted'), textResponse('context '.repeat(1600)), textResponse('noted'),
      toolCallResponse('history-test', 'history_search', {}), textResponse('noted'), textResponse('noted'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('replace-recall'), { provider: 'mock', model: 'mock' })
    for (const input of ['Atlas leaves Friday.', 'Boreal leaves Tuesday.', 'Atlas', 'Atlas Boreal', 'Boreal Atlas']) {
      agent.followup(user(input))
      await agent.whenIdle()
    }
    expect(adapter.requests).toHaveLength(6)
    const events = agent.session.snapshotEvents()
    expect(events.some(event => event.type === 'continuum/memory-write-result'
      && event.data.candidateResults.some(row => row.reason === 'history-readback'))).toBe(true)
    const recalls = adapter.requests.slice(2).map(request => request.messages.filter(m => m.source?.kind === 'continuum-memory'))
    expect(recalls[0]).toHaveLength(1)
    expect(JSON.stringify(recalls[0])).toContain('Atlas leaves Friday.')
    for (const messages of recalls.slice(1)) {
      expect(messages).toHaveLength(1)
      const text = JSON.stringify(messages[0]?.content)
      expect(text.match(/Atlas leaves Friday\./g)).toHaveLength(1)
      expect(text.match(/Boreal leaves Tuesday\./g)).toHaveLength(1)
    }
  })

  it.each([
    ['read', 'notes', true], ['read', 'branch', false],
    ['bash', "sed -n '1280,1510p' evaluator/evaluator.go", true],
    ['bash', "sed -n '1,20p' branch", false],
    ['bash', "cd /workspace && sed -n '1,20p' notes && grep -n status docs", true],
    ['bash', "sed -n '1,20p' notes && git switch next", false],
    ['bash', 'git switch testing', false],
  ] as const)('uses only independent work across an oversized %s of %s', async (tool, path, independent) => {
    const ctx = new Context()
    contexts.push(ctx)
    for (const plugin of [LlmRuntime, SessionStore, SessionProjectionRegistry, TokenMeter, SystemPrompt, ToolRuntime, AgentRegistry]) {
      await ctx.plugin(plugin)
    }
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'jev-test' })
    await ctx.plugin(ContinuumMemory, {
      enabled: true, mode: 'active', scopes: ['workspace'], historyRetainTokens: 512,
      workContext: { mode: 'active', maxRefs: 16, maxBytes: 4096, maxAgeMs: 60000, advice: false },
    })
    let reads = 0
    const switchAgain = path === 'git switch testing'
    const receipt = switchAgain ? "Switched to branch 'testing'" : 'branch is test-work'
    ctx.tools.register(defineContentToolFixture({ name: tool, description: 'Inspect the workspace.',
      parameters: tool === 'read' ? { path: { type: 'string', required: true } } : { command: { type: 'string', required: true } },
      async execute() { return [{ type: 'text', text: ++reads === 1 ? receipt : 'updated contents '.repeat(2000) }] },
    }))
    const initial = tool === 'read' ? { path: 'branch' } : { command: switchAgain ? path : 'cat branch' }
    const adapter = new SmallWindow([toolCallResponse('check', tool, initial),
      toolCallResponse('next', tool, tool === 'read' ? { path } : { command: path }), textResponse('done')])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId(`work-${tool}`), { provider: 'mock', model: 'mock' })
    agent.followup(user('Which branch is active?'))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(3)
    const view = adapter.requests[2]!.messages
    expect(JSON.stringify(view)).toContain('Which branch is active?')
    expect(view.filter(m => m.role === 'tool').map(m => m.toolCallId)).toEqual(independent ? ['check'] : [])
  })

  it('rejects an oversized active request before dispatch while native delivery stays unchanged', async () => {
    async function run(
      enabled: boolean,
      query = 'x'.repeat(400),
      withLargeTool = false,
    ): Promise<{ calls: number; events: ReturnType<Session['snapshotEvents']> }> {
      const ctx = new Context()
      contexts.push(ctx)
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(TokenMeter)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(AgentLoop, { agents: [] })
      await ctx.plugin(Jev, { endpoint: 'http://127.0.0.1:1', model: 'jev-test' })
      await ctx.plugin(ContinuumMemory, {
        enabled, mode: enabled ? 'active' : 'off', admission: 'user-message', scopes: ['workspace'],
      })
      if (withLargeTool) {
        ctx.tools.register(defineContentToolFixture({
          name: 'large-tool-schema', description: 'x'.repeat(400), parameters: {},
          async execute() { return [] },
        }))
      }
      const adapter = new CapacityAdapter([textResponse('done')])
      ctx.llm.registerAdapter(['mock'], adapter)
      const agent = await ctx.agentLoop.create(SessionId(`capacity-${enabled}`), { provider: 'mock', model: 'mock' })
      agent.followup(user(query))
      await agent.whenIdle()
      return { calls: adapter.requests.length, events: agent.session.snapshotEvents() }
    }

    const active = await run(true)
    expect(active.calls).toBe(0)
    expect(active.events.findLast(event => event.type === 'turn/end')?.data.reason).toMatchObject({
      kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED' },
    })
    const native = await run(false)
    expect(native.calls).toBe(1)
    expect(native.events.findLast(event => event.type === 'turn/end')?.data.reason).toMatchObject({ kind: 'completed' })

    const withoutTools = await run(true, 'current')
    expect(withoutTools.calls).toBe(1)
    const withTools = await run(true, 'current', true)
    expect(withTools.calls).toBe(0)
    expect(withTools.events.findLast(event => event.type === 'turn/end')?.data.reason).toMatchObject({
      kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED' },
    })
  })
})
