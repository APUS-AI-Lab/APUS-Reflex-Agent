import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { ToolCallId, createAssistantMessage, createToolResultMessage, createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId, type RequestHistory, type Session } from '@deepseek-ai/dsh-session'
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
import { applyWorkAnswers, prepareWork } from '../src/work-context.ts'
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
    expect(history!.allowsSummaryCompaction(session)).toBe(false)
    appendTurn(session, 1, 'unrelated old question', 'unrelated old answer', 'stale recall')
    appendTurn(session, 2, 'current question', 'current answer', 'selected original')
    const native = session.deriveMessages()

    const projected = history!.project(session, native, { turn: 2, step: 1 })
    expect(history!.constructor.name).toBe('ContinuumRequestHistory')
    const record = session.snapshotEvents().findLast(event => event.type === 'continuum/history-projection')
    expect(record?.data).toMatchObject({ historyRetainTokens: 1 })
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
      { historyRetainTokens: Math.max(cost(latest), cost(receipt)) })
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
      { historyRetainTokens })
    const plan = workPlan(native)
    history.bindWork(session, plan)
    expect(history.project(session, native, plan)).toEqual([...failure, ...latest])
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
      { historyRetainTokens: budget })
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
    expect(history.project(session, native, position)).toEqual(native)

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
  })

  it('applies a bounded budget only to the authorized step in both preview and dispatch', async () => {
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
    expect(allowance()).toBe(2048)
    history.bindWork(session, { ...plan, budgetChoice: 'decrease' })
    expect(history.project(session, input, point)).toEqual([question])
    expect(allowance()).toBe(1)
    history.project(session, input, { ...point, step: 3 })
    expect(allowance()).toBe(128)
    for (const changed of [{ shadow: true }, { current: () => false }, { turn: 2 }]) {
      history.bindWork(session, { ...plan, budgetChoice: 'increase', ...changed })
      history.project(session, input, point)
      expect(allowance()).toBe(128)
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

  it('keeps parallel native lookups with a reasoning block but refuses altered or incomplete groups', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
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
    for (const result of [other[1], pair[1]]) session.append('tool/result', { ...step, message: result }, { surfaceOp: 'append' })
    const native = session.deriveMessages()
    const next = { turn: 1, step: 2 }
    expect(history.project(session, native, next)).toEqual([question, call, other[1], pair[1]])
    expect(history.preview(session, native.slice(0, -1), next)).toEqual([question])
    expect(history.preview(session, [question, call, other[1], { ...pair[1], content: other[1].content }], next)).toEqual([question])
    granted = false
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
    const adapter = new MockAdapter([
      textResponse('noted'), textResponse('noted'), textResponse('noted'),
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
    const adapter = new MockAdapter([toolCallResponse('check', tool, initial),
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
