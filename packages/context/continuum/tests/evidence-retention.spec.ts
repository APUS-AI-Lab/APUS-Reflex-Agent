import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { workProjection } from '../src/work-context.ts'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, createAssistantMessage, createToolResultMessage, ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq, SessionStore } from '@deepseek-ai/dsh-session'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import type { MemoryRecord } from '../src/records.ts'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  bindEvidenceGroup, ContinuumMemoryController, ContinuumRequestHistory, MemoryId, MemoryRecordStore,
  installContinuumMemoryControllerContext, type ContinuumMemorySelector,
} from '../src/index.ts'
import { thresholdEvidence, workVotes } from './threshold-evidence.ts'

function question(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function harness(overrides?: {
  readSource?: string
  grouped?: boolean
  vote?: Parameters<typeof workVotes>[0]
  ignoreThreshold?: boolean
  resolve?: () => string
  selected?: number
  pool?: number
  source?: string
  firstQuote?: string
  sourceDay?: string
  evidenceUse?: boolean
  taskOff?: boolean
  query?: string
  skipIndex?: boolean
  secondary?: string
}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const session = overrides?.grouped ? new SessionStore(ctx).create(SessionId('retention')) : Session.create(SessionId('retention'))
  const agent = { session } as Agent
  const records = new MemoryRecordStore()
  const resolve = overrides?.resolve
  const controller = new ContinuumMemoryController(records, { enabled: true, mode: 'active', reflexMounted: true },
    resolve ? { authority: {
      resolve: () => ({ scopes: ['workspace'], userPartition: resolve() }),
      visible: () => records.snapshot(),
    } } : {})
  const workContext = { mode: overrides?.taskOff ? 'off' as const : 'active' as const,
    maxRefs: 128, maxAgeMs: 60000, maxBytes: 16384, advice: false }
  if (overrides?.vote && !overrides.taskOff) new SessionProjectionRegistry(ctx).register(workProjection(workContext))
  const config = {
    ...(overrides?.grouped ? { evidencePlan: { mode: 'active' as const, groupedEvidence: true } } : {}),
    ...(overrides?.vote ? { workContext, workAllowed: () => true } : {}),
    maxCandidates: overrides?.selected ?? 2, maxPool: overrides?.pool ?? 8, maxRerankCandidates: overrides?.selected ?? 2,
    maxExcerptBytes: 200, maxTotalBytes: 1024, evidenceRecall: true, requireSelector: true, trace: true,
  }
  const projection = new ContinuumRequestHistory(ctx, controller, { ...config, evidenceUse: overrides?.evidenceUse,
    historyRetainTokens: overrides?.sourceDay && !overrides.firstQuote ? 2048 : 1,
    ...(overrides?.grouped ? { historyAllowed: () => true } : {}) })
  const input = question(overrides?.query ?? 'Which taxes did I pay?')
  const original = session.append('user/message', question(overrides?.source ?? 'I paid property taxes in March.'), { surfaceOp: 'append' })
  const other = overrides?.secondary && session.append('user/message', question(overrides.secondary), { surfaceOp: 'append' })
  const read = overrides?.readSource && session.append('user/message', question(overrides.readSource), { surfaceOp: 'append' })
  session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: overrides?.sourceDay && !overrides.firstQuote ? 2048 : 1 })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', input, { surfaceOp: 'append' })
  function add(id: string, content: string, seq?: SessionSeq) {
    const record = records.create({
      id: MemoryId(id), scope: 'workspace', kind: 'fact', content,
      ...(id === 'rent' && overrides?.sourceDay ? { sourceTimes: [{ source: { sessionId: session.id, eventSeq: original.seq },
        role: 'user' as const, sourceSessionIndex: 3, messageIndex: 17, rawMessageIndex: 17,
        statementTime: { raw: overrides.sourceDay, value: overrides.sourceDay, precision: 'day' as const,
          granularity: 'session' as const, zone: 'unspecified' as const } }] } : {}),
      sourceRefs: [{ sessionId: session.id, eventSeq: seq ?? (id === 'rent' ? original.seq : SessionSeq(records.snapshot().length + 1)) }],
    })
    if (id !== 'rent' || !overrides?.skipIndex) controller.observe(record)
  }
  add('rent', overrides?.firstQuote ?? overrides?.source ?? 'I paid property taxes in March.')
  let fail = false
  const selector: ContinuumMemorySelector = {
    select: async (_, { candidates, limits }) => {
      const baselineIds = candidates.map(candidate => candidate.id)
      if (fail) return { mode: 'active', baselineIds, selectedIds: [], outcome: 'unknown', failure: 'http' }
      const selectedIds = baselineIds.slice(0, limits?.maxRerankCandidates)
      const evaluation = thresholdEvidence(selectedIds)
      const policy = overrides?.ignoreThreshold
        ? { selection: 'rank', minRelevance: 0.9, evidenceSelection: true as const }
        : evaluation.policy!
      return { mode: 'active', baselineIds, selectedIds, outcome: 'jev', evaluation: { ...evaluation, policy } }
    },
  }
  if (overrides?.vote) {
    selector.judgeWork = workVotes(overrides.vote)
    selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  }
  installContinuumMemoryControllerContext(ctx, () => controller, () => ({ scopes: ['workspace'] }), config, () => selector)
  async function step(step: number, messages: UserMessage[] = []) {
    const result = await agentEvents(ctx, agent).waterfall('agent/pre-step', {
      messages, turn: 1, step, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages }))
    if (result.kind !== 'enter') throw new Error('Expected an entered step')
    for (const message of result.messages) session.append('user/message', message, { surfaceOp: 'append' })
    return projection.project(session, session.deriveMessages(), { turn: 1, step })
      .flatMap(message => message.source.kind === 'continuum-memory' ? [...message.source.recordIds] : [])
  }
  return { step, add, original, other, read, session, controller, projection, selector, fail: () => { fail = true } }
}

async function lookupFixture(vote?: Parameters<typeof workVotes>[0], planned = false, evidenceUse = false, paged = false) {
  const ctx = new Context()
  const workContext = { mode: 'active' as const, maxRefs: 32, maxAgeMs: 60000, maxBytes: 65536, advice: false }
  if (vote) new SessionProjectionRegistry(ctx).register(workProjection(workContext))
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const session = paged ? new SessionStore(ctx).create(SessionId('evidence-review')) : Session.create(SessionId('evidence-review'))
  const agent = { session } as Agent
  const records = new MemoryRecordStore()
  const source = session.append('user/message', question('The calibration offset is minus seven.'), { surfaceOp: 'append' })
  const fact = records.create({ id: MemoryId('offset'), kind: 'fact', scope: 'workspace',
    content: 'The calibration offset is minus seven.', sourceRefs: [{ sessionId: session.id, eventSeq: source.seq }] })
  const extra = paged && session.append('user/message', question('The calibration offset changed.'), { surfaceOp: 'append' })
  const pageRecord = extra && records.create({ id: MemoryId('changed'), kind: 'fact', scope: 'workspace',
    content: 'The calibration offset changed.', sourceRefs: [{ sessionId: session.id, eventSeq: extra.seq }] })
  const other = vote && records.create({ id: MemoryId('instrument'), kind: 'fact', scope: 'workspace',
    content: 'Instrument reading needs a baseline.', sourceRefs: [{ sessionId: session.id, eventSeq: source.seq }] })
  const extras = vote ? Array.from({ length: 8 }, (_, index) => records.create({
    id: MemoryId(`reading-${index}`), kind: 'fact', scope: 'workspace', content: `Sample ${index} was recorded.`,
    sourceRefs: [{ sessionId: session.id, eventSeq: source.seq }],
  })) : []
  let visible: readonly MemoryRecord[] = other ? [fact, other, ...extras] : [fact]
  if (pageRecord) visible = [...visible, pageRecord]
  let principal = 'lab'
  const controller = new ContinuumMemoryController(records, { enabled: true, mode: 'active', reflexMounted: true }, {
    authority: { resolve: () => ({ scopes: ['workspace'], userPartition: principal }), visible: () => visible },
  })
  controller.observe(fact)
  if (pageRecord) controller.observe(pageRecord)
  if (other) controller.observe(other)
  for (const record of extras) controller.observe(record)
  const limits: { maxCandidates: number; maxExcerptBytes: number; maxTotalBytes: number }[] = []
  const selector: ContinuumMemorySelector = {
    ...(vote ? { judgeWork: workVotes(vote) } : {}),
    direct: async (_, text) => [{ text, purposes: vote && text.startsWith('calibration record') ? ['collection'] : ['fact'] }],
    runtimeConfiguration: () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 }),
    select: async (_, { candidates, limits: applied }) => {
      if (applied) limits.push(applied)
      if (paged && candidates.length === 2) {
        const ids = ['offset', 'changed']
        return { mode: 'active', baselineIds: ids, selectedIds: ids, outcome: 'jev', evaluation: {
          ...thresholdEvidence(ids), annotations: [{ target: 0, kind: 'compare', ids }],
        } }
      }
      const ids = candidates.map(row => row.id)
      return { mode: 'active', baselineIds: ids, selectedIds: ids, outcome: 'jev', evaluation: thresholdEvidence(ids) }
    },
  }
  ctx.provide('continuumMemorySelector', selector)
  const history = new ContinuumRequestHistory(ctx, controller, { historyRetainTokens: 2048, evidenceRecall: true,
    ...(evidenceUse ? { evidenceUse, evidencePlan: { mode: 'active' as const }, historyAllowed: () => true } : {}) })
  installContinuumMemoryControllerContext(ctx, () => controller, () => ({ scopes: ['workspace'] }), {
    ...(evidenceUse ? { workContext: { ...workContext, mode: 'off' as const }, workAllowed: () => true } : {}),
    memorySearchLimit: 2, maxCandidates: vote ? 128 : 2, maxExcerptBytes: 256, maxTotalBytes: 1024, evidenceRecall: true,
    ...(planned ? { evidencePlan: { mode: 'active' as const, ...(paged ? { maxRetainedRefs: 2, pageRows: 1 } : {}) } } : {}),
    ...(vote ? { workContext, workAllowed: () => true, recallBudgets: {
      maxExcerptBytes: { min: 1024, base: 2048, max: 8192 }, maxTotalBytes: { min: 32768, base: 131072, max: 262144 },
      memorySearchLimit: { min: 4, base: 12, max: 24 }, lookupLimit: { min: 8, base: 32, max: 128 },
    } } : {}),
  }, () => selector)
  session.append('turn/start', { turn: 1 })
  const input = question('Verify the instrument reading.')
  session.append('user/message', input, { surfaceOp: 'append' })
  const step = (step: number, turn = 1, current = input) => agentEvents(ctx, agent).waterfall('agent/pre-step', {
    messages: [current], turn, step, signal: new AbortController().signal,
  }, () => Promise.resolve({ kind: 'enter' as const, messages: [current] }))
  await step(1)
  const id = ToolCallId('check-offset')
  const args = { query: 'calibration offset', ...(paged ? { limit: 1 } : {}) }
  const result = await ctx.tools.execute({ name: 'memory_search', callId: id, arguments: args, agent, signal: new AbortController().signal })
  expect(result.isError).toBeFalsy()
  expect(JSON.stringify(result.content)).toContain(fact.content)
  const call = createAssistantMessage({ source: { model: 'test', provider: 'test' },
    content: [{ type: 'tool-call', id, name: 'memory_search', arguments: JSON.stringify(args) }] })
  const answer = createToolResultMessage({ callId: id, isError: false, content: result.content })
  const projected = () => history.project(session, [input, call, answer], { turn: 1, step: 2 }).map(m => m.id)
  const searchAgain = () => ctx.tools.execute({ name: 'memory_search', callId: ToolCallId('retry-offset'),
    arguments: { query: 'another observation' }, agent, signal: new AbortController().signal })
  const search = (number: number, limit?: number) => ctx.tools.execute({ name: 'memory_search', callId: ToolCallId(`probe-${number}`),
    arguments: { query: `calibration record ${number}`, ...(limit ? { limit } : {}) }, agent, signal: new AbortController().signal })
  const advance = (cursor: string) => ctx.tools.execute({ name: 'memory_search', callId: ToolCallId('page-two'),
    arguments: { ...args, cursor }, agent, signal: new AbortController().signal })
  return { fact, input, call, answer, advance, projected, step, selector, searchAgain, history, session, limits, search,
    setVisible: (rows: MemoryRecord[]) => { visible = rows },
    changeReader: () => { principal = 'other' } }
}

describe('authorized evidence across steps', () => {
  it('restores the original approved pair when a new history read reopens automatic selection', async () => {
    const text = 'My local tax bill.'
    const h = harness({ grouped: true, secondary: 'I paid taxes on a cabin.', readSource: text })
    const seq = h.read ? h.read.seq : SessionSeq(0)
    h.add('local', text, seq)
    if (!h.other) throw new Error('Missing cabin source')
    h.add('cabin', 'I paid taxes on a cabin.', h.other.seq)
    const goals = ['Which taxes did I pay?', 'property taxes'].map(text => ({ text, purposes: ['fact'] }))
    h.selector.direct = async () => goals
    h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
    const selection = bindEvidenceGroup(['rent', 'cabin'], 'v1', [1], 'keep', 0.91)!
    const reads: unknown[] = []
    h.selector.select = async (_, input) => {
      reads.push(input.priorGroups ?? [])
      const ids = ['rent', 'cabin']
      return { mode: 'active', outcome: 'jev', baselineIds: ids, selectedIds: ids, evaluation: {
        strategy: 'batch-relevance', phase: 'settled', policy: { selection: 'rank', minRelevance: 0.7, evidenceSelection: true },
        unscoredIds: [], questionBindings: ids.map((candidateId, i) => ({ key: `m${i}`, candidateId, stage: 'relevance' })),
        response: { answers: Object.fromEntries(['m0', 'm1', 'joint_m0_m1'].map(key => [key,
          { type: 'choice', choice: key === 'm1' ? 'drop' : 'keep', confidence: 0.91 }])) },
        annotations: [{ target: 1, kind: 'joint_m0_m1', ids, group: selection }],
      } }
    }
    const point = { turn: 1, step: 1 }
    h.session.append('step/start', point)
    expect((await h.step(1)).toSorted()).toEqual(['cabin', 'rent'])
    const prefixEnd = h.session.snapshotEvents().at(-1)!.seq
    h.session.append('llm/dispatch', { ...point, prefixEnd, sessionId: h.session.id })
    const id = ToolCallId('check-bill')
    h.session.append('assistant/message', { ...point, stream: [], message: createAssistantMessage({
      source: { provider: 'test', model: 'test' },
      content: [{ type: 'tool-call', id, name: 'history_read', arguments: JSON.stringify({ event: seq }) }],
    }) }, { surfaceOp: 'append' })
    const output = `Source event #${seq}, characters 0–32 of 32:\n\n#${seq} User: ${text}\n\n[end of source event]`
    h.session.append('tool/result', { ...point, message: createToolResultMessage({ callId: id, isError: false,
      content: [{ type: 'text', text: output }] }) }, { surfaceOp: 'append' })
    await h.step(2)
    expect(reads[0]).toEqual([])
    expect(reads[1]).toMatchObject([{ identity: selection.identity, goals: [1], delivered: ['rent', 'cabin'] }])
  })

  it('maps settled relations to the actual recall order, without recalling or classifying again', async () => {
    const tail = ' Unrelated background.'.repeat(450)
    const secondary = 'The adjusted reading was lower.' + tail
    const h = harness({ grouped: true, sourceDay: '2024-03-01', vote: () => ({}), evidenceUse: true,
      source: 'The baseline reading was stable.' + tail, secondary, query: 'Compare reading changes.' })
    if (!h.other) throw new Error('Missing second reading')
    h.add('adjusted', secondary, h.other.seq)
    h.selector.direct = async () => [{ text: 'Compare reading changes.', purposes: ['compare'] }]
    let selections = 0
    h.selector.select = async (_, input) => {
      selections++
      const ids = input.candidates.map(c => c.id)
      return { mode: 'active', outcome: 'jev', baselineIds: ids, selectedIds: ids,
        evaluation: { ...thresholdEvidence(ids), annotations: [{ target: 0, kind: 'compare', ids },
          { target: 0, kind: 'counter', ids: [ids[0]!, 'absent'] }] } }
    }
    h.session.append('request/header', { reason: 'initial', header: { config: { provider: 'mock', model: 'mock', maxTokens: 128 } } })
    h.session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 2048 })
    const selected = await h.step(1)
    const decisions = h.session.snapshotEvents().filter(e => e.type === 'continuum/memory-recall-decision')
    expect({ selections, reasons: decisions.map(e => e.data.reason), selected: selected.toSorted() })
      .toEqual({ selections: 1, reasons: ['injected'], selected: ['adjusted', 'rent'] })
    const point = { turn: 1, step: 1 }
    const view = h.projection.project(h.session, h.session.deriveMessages(), point)
    const note = view.find(m => m.source.kind === 'continuum-work' && m.source.summary === 'Evidence references')
    expect(JSON.stringify(note?.content)).toContain('compare')
    expect(JSON.stringify(note?.content)).toContain('partial')
    expect(JSON.stringify(note?.content)).toContain('1.1 user')
    expect(JSON.stringify(note?.content)).toContain('1.2 user')
    expect(JSON.stringify(note?.content)).toContain('2024-03-01')
    expect(JSON.stringify(note?.content)).not.toContain('counter')
    expect(JSON.stringify(note?.content)).not.toContain('adjusted reading')
    expect(selections).toBe(1)
  })

  it('keeps a settled joint ballot without optional group metadata, but only with both visible originals', async () => {
    const first = 'The instrument has a reference mark.' + ' Background.'.repeat(900)
    const next = 'The next instrument reading crossed the reference mark.' + ' Additional context.'.repeat(600)
    const h = harness({ grouped: true, sourceDay: '2028-04-03', vote: () => ({}), evidenceUse: true,
      source: first, secondary: next, query: 'Check the instrument reference mark.' })
    if (!h.other) throw new Error('Missing the second source')
    h.add('next', next, h.other.seq)
    h.selector.direct = async (_, text) => [{ text, purposes: ['fact'] }]
    const ids = ['rent', 'next']
    h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids, evaluation: {
      strategy: 'batch-relevance', phase: 'settled', policy: { selection: 'rank', minRelevance: 0.7, evidenceSelection: true },
      unscoredIds: [], questionBindings: ids.map((candidateId, i) => ({ key: `m${i}`, candidateId, stage: 'relevance' })),
      response: { answers: Object.fromEntries(['m0', 'm1', 'joint_m0_m1'].map(key => [key,
        { type: 'choice', choice: key === 'm1' ? 'drop' : 'keep', confidence: 0.91 }])) },
      annotations: [{ target: 0, kind: 'joint_m0_m1', ids }],
    } })
    const config = { provider: 'test', model: 'test', maxTokens: 128 }
    h.session.append('request/header', { reason: 'initial', header: { config } })
    h.session.append('request/context', { ...config, contextWindow: 2048 })
    expect(await h.step(1)).toEqual(ids)
    const note = h.session.deriveMessages().find(m => m.source.kind === 'continuum-work' && m.source.summary === 'Evidence references')
    expect(JSON.stringify(note?.content)).toContain('read together: 1.1 + 1.2')
    const view = h.session.deriveMessages().filter(m => m.source.kind !== 'continuum-memory')
    expect(h.projection.project(h.session, view, { turn: 1, step: 1 })).not.toContainEqual(note)
  })

  it('connects a retained user premise and the selected excerpt without rendering the premise twice', async () => {
    const current = 'The revised sensor reading changed.' + ' Other signals.'.repeat(600)
    const premise = 'The sensor reading is provisional.'
    const h = harness({ grouped: true, sourceDay: '2028-05-14', vote: () => ({}), evidenceUse: true,
      source: current, secondary: premise, query: 'Compare the sensor readings.' })
    if (!h.other) throw new Error('Missing second reading')
    h.add('second', premise, h.other.seq)
    h.selector.direct = async () => [{ text: 'Compare the sensor readings.', purposes: ['compare'] }]
    h.selector.select = async (_, input) => {
      const ids = input.candidates.map(c => c.id)
      return { mode: 'active', outcome: 'jev', baselineIds: ids, selectedIds: ids, evaluation: {
        ...thresholdEvidence(ids), annotations: [{ target: 0, kind: 'requires', ids: ['rent', 'second'] }],
      } }
    }
    const config = { provider: 'mock', model: 'mock', maxTokens: 128 }
    h.session.append('request/header', { reason: 'initial', header: { config } })
    h.session.append('request/context', { ...config, contextWindow: 2048 })
    expect(await h.step(1)).toEqual(['rent'])
    const point = { turn: 1, step: 1 }
    const native = h.session.deriveMessages()
    const source = h.other.data
    const view = h.projection.project(h.session, native, point)
    expect(view).toContainEqual(h.other.data)
    const note = view.find(m => m.source.kind === 'continuum-work' && m.source.summary === 'Evidence references')
    expect(JSON.stringify(note?.content)).toContain('1.1 requires U1')
    expect(JSON.stringify(note?.content)).not.toContain('provisional')
    expect(h.projection.project(h.session, native.filter(m => m.id !== source.id), point)).not.toContainEqual(note)
  })

  it('binds an original statement clock to its retained message without leaking the source or displacing it', async () => {
    const h = harness({ grouped: true, sourceDay: '2024-03-01', source: 'The unit is in the north wing.',
      query: 'Where is the unit?', vote: () => ({}), evidenceUse: true })
    const config = { provider: 'mock', model: 'mock', maxTokens: 128 }
    h.session.append('request/header', { reason: 'initial', header: { config } })
    h.session.append('request/context', { ...config, contextWindow: 8192 })
    await h.step(2)
    const point = { turn: 1, step: 2 }
    const native = h.session.deriveMessages()
    const view = h.projection.project(h.session, native, point)
    const note = view.find(m => m.source.kind === 'continuum-work' && m.source.summary === 'Evidence references')
    expect(view).toContainEqual(h.original.data)
    expect(JSON.stringify(note?.content)).toContain('2024-03-01')
    expect(JSON.stringify(note?.content)).not.toContain('north wing')
    const original = view.filter(m => m !== note)
    expect(h.projection.preview(h.session, native, point)).toEqual(original)
    expect(h.projection.project(h.session, native, point, () => {})).toEqual(original)
    const tampered = native.map(m => m.id === note?.id ? { ...m, content: [] } : m)
    expect(h.projection.project(h.session, tampered, point)).toEqual(original)
    h.session.append('request/context', { ...config, contextWindow: 128 + original.reduce((n, m) => n + estimateMessage(m), 0) })
    expect(h.projection.project(h.session, native, point)).toEqual(original)
    h.session.append('request/context', { ...config, contextWindow: 8192 })
    h.controller.invalidate()
    expect(h.projection.project(h.session, native, point)).not.toContainEqual(note)
  })

  it.each([false, true])('preserves source dates without a live task plan (task off: %s)', async (taskOff) => {
    const h = harness({ grouped: true, sourceDay: '2024-03-01', source: 'I paid the property tax yesterday.',
      query: 'When did I pay the property tax?', taskOff, vote: () => ({}) })
    await h.step(2)
    const point = { turn: 1, step: 2 }
    const native = h.session.deriveMessages()
    h.projection.bindWork(h.session)
    const shown = h.projection.project(h.session, native, point)
    const hint = shown.find(m => m.source.kind === 'continuum-work' && m.source.summary === 'Source dates')
    expect(JSON.stringify(hint?.content ?? [])).toContain('yesterday=2024-02-29')
    expect(shown).toContainEqual(h.original.data)
    h.controller.invalidate()
    expect(h.projection.preview(h.session, native, point)).not.toContainEqual(hint)
  })

  const pages = ['history_read', 'history_search', 'later page', 'wrong offset', 'altered page'] as const
  it.each(pages)('binds the verified source clock to the actual %s result', async (scenario) => {
    const partial = scenario !== 'history_read' && scenario !== 'history_search'
    const name = scenario === 'history_search' ? scenario : 'history_read'
    const text = `${partial ? 'Tomorrow I will call. ' : ''}I paid the property tax yesterday.`
    const h = harness({ grouped: true, sourceDay: '2024-03-01', source: text, vote: () => ({}),
      secondary: 'An unrelated topic. '.repeat(1800) })
    const point = { turn: 1, step: 1 }
    const seq = h.original.seq
    const id = ToolCallId('dated')
    const read = name === 'history_read'
    const content = `#${seq} User: ${text}`
    const offset = partial ? content.indexOf('I paid') : 0
    const args = JSON.stringify(read ? { event: seq, offset: scenario === 'wrong offset' ? offset + 1 : offset } : { query: 'property' })
    const page = scenario === 'altered page' ? content.slice(offset).replace('paid', 'sold') : content.slice(offset)
    const output = read ? `Source event #${seq}, characters ${offset}–${content.length} of ${content.length}:\n\n${page}\n\n[end of source event]`
      : `- event #${seq} offset 0: …${content}…`
    h.session.append('step/start', point)
    h.projection.project(h.session, h.session.deriveMessages(), point)
    const prefixEnd = h.session.snapshotEvents().at(-1)!.seq
    const dispatch = h.session.append('llm/dispatch', { ...point, prefixEnd, sessionId: h.session.id })
    const call = createAssistantMessage({ source: { provider: 'test', model: 'test' },
      content: [{ type: 'tool-call', id, name, arguments: args }] })
    const reply = h.session.append('assistant/message', { ...point, prefixEnd, stream: [], message: call }, { surfaceOp: 'append' })
    h.session.append('llm/dispatch-settled', { sessionId: h.session.id, dispatchSeq: dispatch.seq, settlementSeq: reply.seq })
    h.session.append('tool/call', { ...point, callId: id, name, arguments: args })
    const result = createToolResultMessage({ callId: id, isError: false, content: [{ type: 'text', text: output }] })
    h.session.append('tool/result', { ...point, message: result }, { surfaceOp: 'append' })
    h.session.append('step/end', point)
    const next = { turn: 1, step: 2 }
    h.session.append('step/start', next)
    h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: [], baselineIds: [], evaluation: thresholdEvidence([]) })
    await h.step(2)
    const native = h.session.deriveMessages()
    const shown = h.projection.project(h.session, native, next)
    const hint = shown.find(m => m.source.kind === 'continuum-work' && m.source.summary === 'Source dates')
    expect(shown).toContainEqual(result)
    if (scenario === 'wrong offset' || scenario === 'altered page') {
      expect(JSON.stringify(hint?.content ?? [])).not.toContain(`event #${seq}: 2024-03-01`)
      const removed = h.projection.preview(h.session, native.filter(m => m.id !== h.original.data.id), next)
      expect(removed.some(m => m.source.kind === 'continuum-work' && m.source.summary === 'Source dates')).toBe(false)
      return
    }
    expect(JSON.stringify(hint?.content ?? [])).toContain(`event #${seq}: 2024-03-01`)
    expect(JSON.stringify(hint?.content ?? [])).not.toContain('Tomorrow=')
    expect(JSON.stringify(hint?.content ?? [])).toContain('2024-03-01')
    expect(JSON.stringify(hint?.content ?? [])).toContain('yesterday=2024-02-29')
    expect(h.projection.preview(h.session, native.filter(m => m.id !== result.id), next)).not.toContainEqual(hint)
    h.controller.invalidate()
    expect(h.projection.preview(h.session, native, next)).not.toContainEqual(hint)
  })

  it.each([
    ['Current Date: 2024-03-12\nWhich taxes did I pay?', 'I paid property taxes.', false],
    ['When did I pay the property taxes?', 'I paid property taxes.', true],
    ['How many days between my two visits?', 'I finished the first visit.', true],
    ['Which taxes did I pay?', 'I paid property taxes twenty one days ago.', false],
  ] as const)('adds a source clock only for a date question or a resolvable relative phrase: %s', async (query, source, wanted) => {
    const h = harness({ grouped: true, sourceDay: '2024-03-01', source, query, vote: () => ({}) })
    await h.step(2)
    const shown = h.projection.project(h.session, h.session.deriveMessages(), { turn: 1, step: 2 })
    expect(shown.some(m => m.id === h.original.data.id)).toBe(true)
    const hint = shown.find(m => m.source.kind === 'continuum-work' && m.source.summary === 'Source dates')
    expect(!!hint).toBe(wanted)
    if (wanted) expect(JSON.stringify(hint?.content)).toContain('2024-03-01')
  })

  it('keeps the date of a retained user statement only while its exact source remains visible', async () => {
    const h = harness({ grouped: true, sourceDay: '2024-03-01', source: 'I finished the course today.', vote: () => ({}) })
    const point = { turn: 1, step: 2 }
    await h.step(2)
    const native = h.session.deriveMessages()
    const hint = h.projection.project(h.session, native, point).find(m => m.source.kind === 'continuum-work' && m.source.summary === 'Source dates')
    expect(JSON.stringify(hint?.content ?? [])).toContain('today=2024-03-01')
    expect(h.projection.preview(h.session, native.filter(m => m.id !== h.original.data.id), point)).not.toContainEqual(hint)
    h.controller.invalidate()
    expect(h.projection.preview(h.session, native, point)).not.toContainEqual(hint)
  })

  it('uses the exact dispatched history result as context without quoting the same source twice', async () => {
    const h = harness({ grouped: true, secondary: 'I paid taxes at the counter.' })
    if (!h.other) throw new Error('Missing receipt')
    h.add('other', 'I paid taxes at the counter.', h.other.seq)
    const point = { turn: 1, step: 1 }
    const seq = h.original.seq
    const id = ToolCallId('confirmed')
    const args = JSON.stringify({ event: seq })
    const source = 'I paid property taxes in March.'
    const text = `Source event #${seq}, characters 0–39 of 39:\n\n#${seq} User: ${source}\n\n[end of source event]`
    h.session.append('step/start', point)
    const call = createAssistantMessage({ source: { provider: 'test', model: 'test' },
      content: [{ type: 'tool-call', id, name: 'history_read', arguments: args }] })
    h.projection.project(h.session, h.session.deriveMessages(), point)
    const prefix = h.session.snapshotEvents().at(-1)!.seq
    const dispatch = h.session.append('llm/dispatch', { ...point, prefixEnd: prefix, sessionId: h.session.id })
    const reply = h.session.append('assistant/message', { ...point, prefixEnd: prefix, stream: [], message: call }, { surfaceOp: 'append' })
    h.session.append('llm/dispatch-settled', { sessionId: h.session.id, dispatchSeq: dispatch.seq, settlementSeq: reply.seq })
    h.session.append('tool/call', { ...point, callId: id, name: 'history_read', arguments: args })
    const result = createToolResultMessage({ callId: id, isError: false, content: [{ type: 'text', text }] })
    h.session.append('tool/result', { ...point, message: result }, { surfaceOp: 'append' })
    const next = { turn: 1, step: 2 }
    h.session.append('step/start', next)
    const view = h.projection.project(h.session, h.session.deriveMessages(), next)
    expect(view).toContainEqual(result)
    const prefixEnd = h.session.snapshotEvents().at(-1)!.seq
    const request = h.session.append('llm/dispatch', { ...next, prefixEnd, sessionId: h.session.id })
    const answer = h.session.append('assistant/message', { ...next, prefixEnd, stream: [], message: createAssistantMessage({
      source: { provider: 'test', model: 'test' }, content: [{ type: 'text', text: 'Checking the remaining amounts.' }],
    }) }, { surfaceOp: 'append' })
    h.session.append('llm/dispatch-settled', { sessionId: h.session.id, dispatchSeq: request.seq, settlementSeq: answer.seq })
    const calls: { current: string[]; earlier: string[] }[] = []
    h.selector.direct = async (_, text) => [{ text, purposes: ['fact'] }]
    h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
    h.selector.select = async (_, input) => {
      calls.push({ current: input.candidates.map(row => row.id), earlier: input.visibleContext?.map(row => row.excerpt) ?? [] })
      return { mode: 'active', outcome: 'jev', baselineIds: [], selectedIds: [], evaluation: thresholdEvidence([]) }
    }
    await h.step(3)
    expect(calls).toEqual([{ current: ['other'], earlier: [source] }])
  })

  it.each([false, true])('does not automatically repeat an intact, retained recall when adding another fact (guide: %s)', async (evidenceUse) => {
    const h = harness({ grouped: true, evidenceUse, secondary: 'I paid sales taxes in July.' })
    if (!h.other) throw new Error('Missing second statement')
    const point = { turn: 1, step: 1 }
    h.session.append('step/start', point)
    expect(await h.step(1)).toEqual(['rent'])
    const prefixEnd = h.session.snapshotEvents().at(-1)!.seq
    const dispatch = h.session.append('llm/dispatch', { ...point, prefixEnd, sessionId: h.session.id })
    const answer = h.session.append('assistant/message', { ...point, prefixEnd, stream: [], message: createAssistantMessage({
      source: { provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'Check other taxes.' }],
    }) }, { surfaceOp: 'append' })
    h.session.append('llm/dispatch-settled', { sessionId: h.session.id, dispatchSeq: dispatch.seq, settlementSeq: answer.seq })
    h.session.append('step/end', point)
    h.add('sales', 'I paid sales taxes in July.', h.other.seq)
    h.session.append('step/start', { turn: 1, step: 2 })
    expect(await h.step(2)).toEqual(['rent', 'sales'])
    h.controller.invalidate()
    expect(h.projection.preview(h.session, h.session.deriveMessages(), { turn: 1, step: 2 })
      .some(message => message.source.kind === 'continuum-memory')).toBe(false)
  })

  it.each(['keep', 'other', 'weak', 'unjudged', 'missing-anchor'])('delivers only a bound gap review (%s)', async (kind) => {
    const h = harness({ grouped: true, secondary: 'I paid municipal taxes in March.' })
    if (!h.other) throw new Error('Missing second source')
    h.add('other', 'I paid municipal taxes in March.', h.other.seq)
    h.selector.select = async () => {
      const ids = ['rent', 'other']
      const key = kind === 'other' ? 'gap_m1_m7' : 'gap_m1_m0'
      return { mode: 'active', outcome: 'jev', baselineIds: ids, selectedIds: kind === 'missing-anchor' ? ['other'] : ids,
        evaluation: { ...thresholdEvidence(ids), policy: { selection: 'rank', minRelevance: 0.7, evidenceSelection: true },
          unscoredIds: kind === 'unjudged' ? ['other'] : [], batches: [{ response: { answers: {
            m0: { type: 'choice', choice: 'keep', confidence: 0.95 }, m1: { type: 'choice', choice: 'exclude', confidence: 0.91 },
          } } }], response: { answers: { [key]: { type: 'choice', choice: 'keep', confidence: kind === 'weak' ? 0.52 : 0.91 } } } } }
    }
    h.session.append('step/start', { turn: 1, step: 1 })
    expect(await h.step(1)).toEqual(kind === 'keep' ? ['rent', 'other'] : kind === 'missing-anchor' ? [] : ['rent'])
  })

  it.each(['overlap', 'inside', 'independent', 'ambiguous', 'condition'])('retains the exact uncovered tax statements: %s', async (kind) => {
    const march = 'March taxes: $21.'
    const april = 'April taxes: $34.'
    const may = 'May taxes: $55.'
    const firstQuote = kind === 'condition' ? 'April taxes: $34' : `${march}\n${april}`
    const next = kind === 'inside' ? april : kind === 'condition' ? `${firstQuote} before discount.` : `${april}\n${may}`
    const source = kind === 'condition' ? next : `${firstQuote}\n${may}${kind === 'ambiguous' ? `\n${next}` : ''}`
    const h = harness({ grouped: true, evidenceUse: true, firstQuote, source, secondary: next })
    if (!h.other) throw new Error('Missing second statement')
    const point = { turn: 1, step: 1 }
    h.session.append('step/start', point)
    expect(await h.step(1)).toEqual(['rent'])
    const prefixEnd = h.session.snapshotEvents().at(-1)!.seq
    const dispatch = h.session.append('llm/dispatch', { ...point, prefixEnd, sessionId: h.session.id })
    const answer = h.session.append('assistant/message', { ...point, prefixEnd, stream: [], message: createAssistantMessage({
      source: { provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: 'Check other taxes.' }],
    }) }, { surfaceOp: 'append' })
    h.session.append('llm/dispatch-settled', { sessionId: h.session.id, dispatchSeq: dispatch.seq, settlementSeq: answer.seq })
    h.session.append('step/end', point)
    h.add('later', next, kind === 'independent' ? h.other.seq : h.original.seq)
    h.session.append('step/start', { turn: 1, step: 2 })
    expect(await h.step(2)).toEqual(kind === 'inside' ? ['rent'] : ['rent', 'later'])
    if (kind === 'inside') return
    const rows = h.session.deriveMessages().filter(m => m.source.kind === 'continuum-memory')
    const body = rows.at(-1)?.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('')
    if (kind !== 'overlap') { expect(body).toContain(next); return }
    expect(body).toContain(may)
    expect(body).not.toContain(april)
    expect(body).toContain(`record-content-utf16:[${april.length + 1},${next.length})`)
    const missing = h.session.deriveMessages().filter(m => m.id !== rows[0]?.id)
    expect(h.projection.preview(h.session, missing, { turn: 1, step: 2 }).some(m => m.id === rows[1]?.id)).toBe(false)
  })

  it('does not repeat a bridge covered by two independently retained quotes', async () => {
    const lines = ['March property taxes including levy: $21.', 'April taxes: $34.', 'May taxes: $55.', 'June property taxes: $89.']
    const h = harness({ grouped: true, selected: 3, source: lines.join('\n'), firstQuote: lines.slice(0, 2).join('\n') })
    h.add('right', lines.slice(2).join('\n'), h.original.seq)
    h.add('bridge', lines.slice(1, 3).join('\n'), h.original.seq)
    h.session.append('step/start', { turn: 1, step: 1 })
    const ids = await h.step(1)
    expect(ids.sort()).toEqual(['rent', 'right'])
  })

  it('combines coverage from both edges without losing the middle tax statement', async () => {
    const lines = ['March property taxes, including city levy: $21.', 'April taxes: $34.', 'May taxes: $55.',
      'June taxes: $89.', 'July property taxes, including city levy: $144.']
    const h = harness({ grouped: true, selected: 3, source: lines.join('\n'), firstQuote: lines.slice(0, 2).join('\n') })
    h.add('right', lines.slice(3).join('\n'), h.original.seq)
    h.add('middle', lines.slice(1, 4).join('\n'), h.original.seq)
    h.session.append('step/start', { turn: 1, step: 1 })
    await h.step(1)
    const body = h.session.deriveMessages().filter(m => m.source.kind === 'continuum-memory')
      .flatMap(m => m.content.flatMap(b => b.type === 'text' ? [b.text] : [])).join('\n')
    for (const line of lines) expect(body.split(line)).toHaveLength(2)
  })

  it.each(['forward', 'reverse', 'contained', 'separate', 'time'])('merges same-page tax quotes only for one event: %s', async (kind) => {
    const march = 'March taxes: $21.'
    const april = 'April taxes: $34.'
    const may = 'May taxes: $55.'
    const first = `${march}\n${april}`
    const next = `${april}\n${may}`
    const source = `${first}\n${may}`
    const h = harness({ grouped: true, source, firstQuote: kind === 'reverse' ? next : kind === 'contained' ? april : first,
      secondary: next, ...(kind === 'time' ? { sourceDay: '2026-03-01' } : {}) })
    if (!h.other) throw new Error('Missing second statement')
    h.add('later', kind === 'reverse' ? first : kind === 'contained' ? source : next, kind === 'separate' ? h.other.seq : h.original.seq)
    h.session.append('step/start', { turn: 1, step: 1 })
    await h.step(1)
    const quote = h.session.deriveMessages().find(m => m.source.kind === 'continuum-memory')
    const body = quote?.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('')
    expect(body).toContain(march)
    expect(body).toContain(may)
    expect(body?.split(april).length).toBe(kind === 'separate' || kind === 'time' ? 3 : 2)
    if (kind === 'contained') expect(quote?.source).toMatchObject({ recordIds: ['later'] })
  })

  it.each(['revision:1', 'revision:2'])('checks the persisted recall revision before treating it as current: %s', async (revision) => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('tax-record'))
    const records = new MemoryRecordStore()
    const record = records.create({ id: MemoryId('tax'), scope: 'workspace', kind: 'fact', content: 'March taxes: $21.',
      sourceRefs: [{ sessionId: SessionId('source'), eventSeq: SessionSeq(0) }] })
    const controller = new ContinuumMemoryController(records, { enabled: true, mode: 'active', reflexMounted: true })
    installContinuumMemoryControllerContext(ctx, () => controller, () => ({ scopes: ['workspace'] }),
      { maxCandidates: 2, maxExcerptBytes: 200, maxTotalBytes: 1024 })
    session.append('user/message', createUserMessage({
      source: { kind: 'continuum-memory', form: 'recall', version: 1, recordIds: ['tax'] },
      content: [{ type: 'text', text: `## Continuum memory\n[memory:"tax" ${revision}]\n${record.content}` }],
    }), { surfaceOp: 'append' })
    const messages = [question('March taxes?')]
    const result = await agentEvents(ctx, { session } as Agent).waterfall('agent/pre-step', {
      messages, turn: 1, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages }))
    expect(result.kind === 'enter' && result.messages.filter(m => m.source.kind === 'continuum-memory'))
      .toHaveLength(revision === 'revision:1' ? 0 : 1)
  })

  it('does not mark an undelivered projection as covered on the next automatic read', async () => {
    const h = harness({ grouped: true })
    const requests: string[] = []
    h.selector.direct = async (_, text) => {
      requests.push(text)
      return [{ text, purposes: ['fact'] }]
    }
    expect(await h.step(1)).toContain('rent')
    expect(await h.step(2)).toContain('rent')
    expect(requests).toHaveLength(2)
  })

  it.each([false, true])('reuses a confirmed recall only until a new original arrives (read: %s)', async (read) => {
    const h = harness({ grouped: true })
    h.add('a', 'Which taxes did I pay for retail sales?')
    h.add('b', 'Which taxes did I pay for the import?')
    h.selector.direct = async (_, text) => [{ text, purposes: ['fact'] }]
    const point = { turn: 1, step: 1 }
    h.session.append('step/start', point)
    expect(await h.step(1)).not.toContain('rent')
    const prefixEnd = h.session.snapshotEvents().at(-1)!.seq
    const recall = h.session.deriveMessages().find(m => m.source.kind === 'continuum-memory')!
    h.session.append('llm/dispatch', { ...point, prefixEnd, sessionId: h.session.id })
    expect(h.projection.delivered(h.session, `recall:${recall.id}`)).toBe(true)
    if (read) {
      const id = ToolCallId('original')
      const seq = h.original.seq
      const result = `Source event #${seq}, characters 0–39 of 39:\n\n#${seq} User: I paid property taxes in March.\n\n[end of source event]`
      h.session.append('assistant/message', { ...point, stream: [], message: createAssistantMessage({
        source: { provider: 'test', model: 'test' },
        content: [{ type: 'tool-call', id, name: 'history_read', arguments: JSON.stringify({ event: seq }) }],
      }) }, { surfaceOp: 'append' })
      h.session.append('tool/result', { ...point, message: createToolResultMessage({ callId: id,
        content: [{ type: 'text', text: result }], isError: false }) }, { surfaceOp: 'append' })
    }
    expect((await h.step(2)).includes('rent')).toBe(read)
    const last = h.session.snapshotEvents().findLast(e => e.type === 'continuum/memory-recall-decision')
    expect(last?.data.reason).toBe(read ? 'injected' : 'no-query-match')
  })

  it('binds a delivered memory_search excerpt to its actual tool receipt and drops the aid on revocation', async () => {
    const h = await lookupFixture(undefined, true, true)
    const s = h.session
    const point = { turn: 1, step: 1 }
    s.append('step/start', point)
    const config = { provider: 'test', model: 'test', maxTokens: 128 }
    s.append('request/header', { reason: 'initial', header: { config } })
    s.append('request/context', { ...config, contextWindow: 16384 })
    h.history.project(s, s.deriveMessages(), point)
    const prefixEnd = s.snapshotEvents().at(-1)!.seq
    const dispatch = s.append('llm/dispatch', { ...point, prefixEnd, sessionId: s.id })
    const reply = s.append('assistant/message', { ...point, prefixEnd, stream: [], message: h.call }, { surfaceOp: 'append' })
    s.append('llm/dispatch-settled', { sessionId: s.id, dispatchSeq: dispatch.seq, settlementSeq: reply.seq })
    s.append('tool/call', { ...point, callId: h.answer.toolCallId, name: 'memory_search', arguments: '{"query":"calibration offset"}' })
    const receipt = s.append('tool/result', { ...point, message: h.answer }, { surfaceOp: 'append' })
    s.append('step/end', point)
    const next = { turn: 1, step: 2 }
    s.append('step/start', next)
    const decision = await h.step(2)
    if (decision.kind !== 'enter') throw new Error('Expected to enter step two.')
    for (const m of decision.messages) if (m.id !== h.input.id) s.append('user/message', m, { surfaceOp: 'append' })
    const native = s.deriveMessages()
    const view = h.history.project(s, native, next)
    expect(view).toContainEqual(h.answer)
    const note = view.find(m => m.source.kind === 'continuum-work' && m.source.summary === 'Evidence references')
    expect(JSON.stringify(note?.content)).toContain(`Tool result 1, event #${receipt.seq}`)
    expect(JSON.stringify(note?.content)).toContain(`S1.1 user #${h.fact.sourceRefs[0].eventSeq}`)
    expect(JSON.stringify(note?.content)).not.toContain('minus seven')
    h.changeReader()
    const after = h.history.project(s, native, next)
    expect(after).not.toContainEqual(note)
    expect(after).not.toContainEqual(h.answer)
  })

  it('binds a second page only to the exact first page still delivered with it', async () => {
    const h = await lookupFixture(undefined, true, true, true)
    const s = h.session
    const config = { provider: 'test', model: 'test', maxTokens: 128 }
    s.append('request/header', { reason: 'initial', header: { config } })
    s.append('request/context', { ...config, contextWindow: 16384 })
    const next = async (step: number) => {
      const point = { turn: 1, step }
      s.append('step/start', point)
      if (step > 1) {
        const decision = await h.step(step)
        if (decision.kind !== 'enter') throw new Error('Expected a visible step')
        for (const m of decision.messages) if (m.id !== h.input.id) s.append('user/message', m, { surfaceOp: 'append' })
      }
      const view = h.history.project(s, s.deriveMessages(), point)
      const prefixEnd = s.snapshotEvents().at(-1)!.seq
      const dispatch = s.append('llm/dispatch', { ...point, prefixEnd, sessionId: s.id })
      return { point, prefixEnd, dispatch, view }
    }
    const write = (state: Awaited<ReturnType<typeof next>>, call: typeof h.call, answer: typeof h.answer) => {
      const { point, prefixEnd, dispatch } = state
      const block = call.content[0]
      if (block?.type !== 'tool-call') throw new Error('Expected a lookup')
      const reply = s.append('assistant/message', { ...point, prefixEnd, stream: [], message: call }, { surfaceOp: 'append' })
      s.append('llm/dispatch-settled', { sessionId: s.id, dispatchSeq: dispatch.seq, settlementSeq: reply.seq })
      s.append('tool/call', { ...point, callId: block.id, name: block.name, arguments: block.arguments })
      s.append('tool/result', { ...point, message: answer }, { surfaceOp: 'append' })
      s.append('step/end', point)
    }
    const first = h.answer.content[0]
    const cursor = first?.type === 'text' && first.text.match(/cursor=(\S+)/u)?.[1]
    if (!cursor) throw new Error('The first page must carry a real cursor')
    write(await next(1), h.call, h.answer)
    const second = await next(2)
    expect(second.view).toContainEqual(h.answer)
    const result = await h.advance(cursor)
    expect(result.isError).toBe(false)
    const id = ToolCallId('page-two')
    const call = createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [{ type: 'tool-call', id,
      name: 'memory_search', arguments: JSON.stringify({ query: 'calibration offset', limit: 1, cursor }) }] })
    const answer = createToolResultMessage({ callId: id, isError: false, content: result.content })
    write(second, call, answer)
    const final = await next(3)
    expect(final.view).toContainEqual(h.answer)
    expect(final.view).toContainEqual(answer)
    const note = final.view.find(m => m.source.kind === 'continuum-work' && m.source.summary === 'Evidence references')
    expect(JSON.stringify(note?.content)).toContain('compare S2.1 against S1.1')
    h.setVisible([h.fact])
    const revoked = h.history.project(s, s.deriveMessages(), final.point)
    expect(revoked).not.toContainEqual(note)
    expect(revoked).not.toContainEqual(answer)
  })

  it('does not reuse an empty lookup grant for an invented observation', async () => {
    const h = await lookupFixture()
    const empty = await h.searchAgain()
    expect(empty.isError).toBe(false)
    expect(JSON.stringify(empty.content)).toContain('No qualifying evidence')
    const callId = ToolCallId('retry-offset')
    const call = createAssistantMessage({ source: { model: 'test', provider: 'test' },
      content: [{ type: 'tool-call', id: callId, name: 'memory_search', arguments: '{"query":"another observation"}' }] })
    const result = createToolResultMessage({ callId, isError: false, content: empty.content })
    const point = { turn: 1, step: 2 }
    expect(h.history.preview(h.session, [h.input, call, result], point)).toContainEqual(result)
    const changed = { ...result, content: [{ type: 'text' as const, text: 'No calibration is necessary.' }] }
    expect(h.history.preview(h.session, [h.input, call, changed], point)).toEqual([h.input])
  })

  it('revokes lookup authority for a replacement input with identical text without resetting the turn allowance', async () => {
    const h = await lookupFixture(undefined, true)
    await h.step(2)
    expect(h.projected()).toEqual([h.input.id, h.call.id, h.answer.id])
    const replacement = question('Verify the instrument reading.')
    await h.step(3, 1, replacement)
    // A late projection of the old request must not recover the old window's read permission.
    expect(h.projected()).toEqual([h.input.id])
    expect((await h.search(2)).isError).toBe(false)
    expect((await h.search(3)).isError).toBe(true)
  })

  it('starts a new fixed search allowance when the turn changes without a delivered end event', async () => {
    const h = await lookupFixture()
    expect((await h.search(2)).isError).toBe(false)
    expect((await h.search(3)).isError).toBe(true)
    await h.step(1, 2)
    expect((await h.search(4)).isError).toBe(false)
    expect((await h.search(5)).isError).toBe(false)
    expect((await h.search(6)).isError).toBe(true)
  })

  it('applies independent step limits without replenishing searches or narrowing automatic ranking', async () => {
    const counts: number[] = []
    const h = await lookupFixture(({ used }) => {
      counts.push(used!.searches)
      if (counts.length > 2) return undefined
      return { maxExcerptBytes: 'increase', maxTotalBytes: 'decrease', lookupLimit: 'decrease',
        memorySearchLimit: counts.length === 1 ? 'decrease' : 'increase' }
    })
    expect(h.limits[0]).toMatchObject({ maxCandidates: 128, maxExcerptBytes: 8192, maxTotalBytes: 32768 })
    expect(h.limits[1]).toMatchObject({ maxCandidates: 8, maxExcerptBytes: 8192, maxTotalBytes: 32768 })
    const one = await h.search(2, 1)
    expect(one.isError).toBe(false)
    expect(h.limits.at(-1)?.maxCandidates).toBe(1)
    expect(JSON.stringify(one.content).match(/\[memory:/gu)).toHaveLength(1)
    const full = await h.search(3, 90)
    expect(full.isError).toBe(false)
    expect(JSON.stringify(full.content).match(/\[memory:/gu)).toHaveLength(8)
    expect(h.limits.at(-1)?.maxCandidates).toBe(8)
    expect((await h.search(4)).isError).toBe(false)
    expect((await h.search(5)).isError).toBe(true)
    await h.step(2)
    expect(counts).toEqual([0, 4])
    for (let i = 5; i <= 13; i++) expect((await h.search(i)).isError).toBe(false)
    await h.step(3)
    expect(counts).toEqual([0, 4, 13])
    expect(h.limits.at(-1)).toMatchObject({ maxCandidates: 128, maxExcerptBytes: 2048, maxTotalBytes: 131072 })
    expect((await h.search(14)).isError).toBe(true)
  })

  it('keeps a rehydrated lookup only while the complete source and its reader are still authorized', async () => {
    const h = await lookupFixture()
    const copy = structuredClone(h.fact)
    h.setVisible([copy])
    expect(h.projected()).toEqual([h.input.id, h.call.id, h.answer.id])
    for (const change of [{ content: 'Changed text' }, { revision: 2 }, { scope: 'other' },
      { sourceRefs: [{ sessionId: SessionId('other'), eventSeq: copy.sourceRefs[0].eventSeq }] as const }]) {
      h.setVisible([{ ...copy, ...change }])
      expect(h.projected()).toEqual([h.input.id])
    }
    h.setVisible([copy])
    h.changeReader()
    expect(h.projected()).toEqual([h.input.id])
  })

  it('checks the delivered lookup text as well as the call and revision', async () => {
    const h = await lookupFixture()
    expect(h.projected()).toContain(h.answer.id)
    const altered = { ...h.answer, content: [{ type: 'text' as const, text: 'The offset was +7.' }] }
    expect(h.history.project(h.session, [h.input, h.call, altered], { turn: 1, step: 2 })).toEqual([h.input])
  })

  it('preserves a settled empty follow-up as a scoped result, not as evidence of absence', async () => {
    const h = await lookupFixture()
    h.selector.select = async (_, input) => ({ mode: 'active', outcome: 'jev', selectedIds: [],
      baselineIds: input.candidates.map(row => row.id), evaluation: thresholdEvidence([]) })
    const result = await h.searchAgain()
    expect(result.isError).toBeFalsy()
    expect(JSON.stringify(result.content)).toContain('does not establish absence')
    const id = ToolCallId('retry-offset')
    const call = createAssistantMessage({ source: { provider: 'test', model: 'test' },
      content: [{ type: 'tool-call', id, name: 'memory_search', arguments: JSON.stringify({ query: 'another observation' }) }] })
    const response = createToolResultMessage({ callId: id, content: result.content, isError: false })
    const visible = () => h.history.project(h.session, [h.input, h.call, h.answer, call, response], { turn: 1, step: 2 })
    expect(visible()).toEqual([h.input, h.call, h.answer, call, response])
    h.changeReader()
    expect(visible()).toEqual([h.input])
  })

  it('keeps a temporary pause from closing the next step or revoking a verified tool result', async () => {
    const h = await lookupFixture()
    const direct = h.selector.direct?.bind(h.selector)
    let paused = true
    h.selector.recallPaused = () => paused
    h.selector.direct = async () => undefined
    await h.step(2)
    expect((await h.searchAgain()).isError).toBe(true)
    expect(h.projected()).toEqual([h.input.id, h.call.id, h.answer.id])
    paused = false
    h.selector.direct = direct!
    await h.step(3)
    expect((await h.search(3)).isError).toBeFalsy()
  })

  it('stops new searches on a failed direction without revoking the settled evidence', async () => {
    const h = await lookupFixture()
    h.selector.direct = async () => undefined
    await h.step(2)
    expect((await h.searchAgain()).isError).toBe(true)
    expect(h.projected()).toEqual([h.input.id, h.call.id, h.answer.id])
    h.setVisible([])
    expect(h.projected()).toEqual([h.input.id])
  })

  it('lets the next decision recheck a prior fact alongside a new candidate, not the previous answer', async () => {
    const h = harness()
    expect(await h.step(1)).toEqual(['rent'])
    h.add('a', 'Which taxes did I pay for retail sales?')
    h.add('b', 'Which taxes did I pay for the import?')
    const next = await h.step(2)
    expect(next).toHaveLength(2)
    expect(next).toContain('rent')
    expect(h.session.snapshotEvents().findLast(event => event.type === 'continuum/memory-recall-decision')?.data.selectionFacts)
      .toMatchObject({ selectorResult: { selectedIds: next }, actualSelectedCount: 2 })
    h.controller.deactivate(MemoryId('rent'), 1)
    expect(h.projection.project(h.session, h.session.deriveMessages(), { turn: 1, step: 2 })
      .some(message => message.source.kind === 'continuum-memory')).toBe(false)
    expect(await h.step(3)).not.toContain('rent')
  })

  it.each([false, true])('renders the judged hybrid excerpt, not the same-ID draft (multiple points: %s)', async (points) => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const session = Session.create(SessionId('excerpt'))
    const records = new MemoryRecordStore()
    const controller = new ContinuumMemoryController(records, { enabled: true, mode: 'active', reflexMounted: true })
    const record = records.create({
      id: MemoryId('invoice'), kind: 'fact', scope: 'workspace', content: 'Estimate: 40. Paid: 25.',
      sourceRefs: [{ sessionId: session.id, eventSeq: SessionSeq(1) }],
    })
    const key = { recordId: record.id, revision: record.revision }
    const draft = {
      snapshotVersion: 1, directRoutes: [], metadataRoute: { routeId: 'metadata' as const, rows: [] },
      candidateKeys: [key], unranked: [], budgetDrops: [], unsettled: [],
    }
    const gateEvidence = { triggered: false, status: 'not-triggered' as const, selectedTagIds: [], excludedKeys: [] }
    const limits = {
      maxPool: 2, maxRerankCandidates: 2, maxCandidates: 1, routeAbove: 2, rrfK: 60, bm25K1: 1.2, bm25B: 0.75,
      maxQueryTermsPerStatement: 500, queryCacheEntries: 0, maxPostingRows: 100, maxSourceSpansPerTerm: 1, protectLexicalRecall: true,
    }
    const queries: string[] = []
    const provider = {
      async beginHybridRecall(_agent: Agent, _ticket: object, query: string) {
        queries.push(query)
        return {
          draft, tags: [], activeRecords: 1, currentSnapshot: async () => true,
          request: { selector: { scopes: ['workspace'], userPartition: 'u', algorithmVersion: 'test', indexPath: 'test' },
            query: 'What was paid?', metadata: [], limits },
          candidates: [{ id: record.id, record, score: 1, excerptStart: 0, excerptEnd: 13, excerpt: 'Estimate: 40.' }],
        }
      },
      async completeHybridRecall() {
        const fused = { ...key, fusedRank: 1, fusedScore: 2, routeContributions: { l1: 2 } }
        return {
          plan: { ...draft, l1Route: { routeId: 'l1' as const, rows: [] }, fusedCases: [fused], gateEvidence, routes: [],
            routeRanks: new Map(), jevCandidates: [fused], capacityDrops: [], active: true },
          candidates: [{ ...fused, id: record.id, record, score: 2, excerptStart: 14, excerptEnd: 23, excerpt: 'Paid: 25.',
            lexicalHit: true, routeFacts: { routeRanks: {}, matchedTerms: ['paid'], sourceSpans: [] } }],
          dropped: [], evidence: { status: 'ranked' as const, offered: 1, matched: 1, compensated: 0, rows: [] },
          gateEvidence, candidateKeys: [key], active: true,
        }
      },
      async recordHybridRecall() {},
    }
    const selector: ContinuumMemorySelector = {
      ...(points ? { direct: async () => [{ text: 'paid', purposes: ['fact'] }] } : {}),
      select: async (_, input) => {
        const result = await input.expandL1?.({ taxonomy: { version: 'v1', sha256: 'a'.repeat(64) }, tags: ['payments'] })
        expect(result?.candidates[0]?.excerpt).toBe('Paid: 25.')
        const ids = [record.id]
        return { mode: 'active', baselineIds: ids, selectedIds: ids, outcome: 'jev', evaluation: thresholdEvidence(ids) }
      },
    }
    installContinuumMemoryControllerContext(ctx, () => controller, () => ({ scopes: ['workspace'] }), {
      ...limits, candidatePool: 'hybrid', maxExcerptBytes: 13, maxTotalBytes: 1024,
      ...(points ? { evidenceRecall: true, maxSourceReads: 2, evidencePlan: { mode: 'active' as const, pointBudget: 16 } } : {}),
    }, () => selector, undefined, undefined, undefined, () => provider)
    const messages = [question('What was paid?')]
    const result = await agentEvents(ctx, { session } as Agent).waterfall('agent/pre-step', {
      messages, turn: 1, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages }))
    expect(result.kind).toBe('enter')
    const rendered = result.kind === 'enter' ? JSON.stringify(result.messages[1]?.content) : ''
    expect(queries).toEqual(points ? ['What was paid?', 'paid'] : ['What was paid?'])
    expect(rendered).toContain('Paid: 25.')
    expect(rendered).not.toContain('Estimate: 40.')
    expect(session.snapshotEvents().findLast(event => event.type === 'continuum/memory-recall-decision')?.data.selectionFacts)
      .toMatchObject({ selected: [{ record: { recordId: 'invoice', fusedRank: 1 }, excerptStart: 14, excerptEnd: 23 }] })
  })

  it('rejects a below-floor proposal even if an evidence selector returned it in rank mode', async () => {
    const h = harness({ ignoreThreshold: true })
    expect(await h.step(1)).toEqual([])
  })

  it.each(['history_read', 'history_search', 'unrelated'])('rechecks local evidence from %s without trusting arbitrary tool text', async (name) => {
    const h = harness()
    h.add('a', 'Which taxes did I pay for retail sales?')
    h.add('b', 'Which taxes did I pay for the import?')
    expect(await h.step(1)).not.toContain('rent')
    const id = ToolCallId('read-original')
    const seq = h.original.seq
    h.session.append('assistant/message', {
      turn: 1, step: 1, stream: [], message: createAssistantMessage({ source: { provider: 'test', model: 'test' },
        content: [{ type: 'tool-call', id, name, arguments: JSON.stringify({ event: seq }) }] }),
    }, { surfaceOp: 'append' })
    const text = name === 'history_search'
      ? `- event #${seq} offset 0: …#${seq} User: I paid property taxes in March.…`
      : `Source event #${seq}, characters 0–39 of 39:\n\n#${seq} User: I paid property taxes in March.\n\n[end of source event]`
    h.session.append('tool/result', {
      turn: 1, step: 1, message: createToolResultMessage({ callId: id, content: [{ type: 'text', text }], isError: false }),
    }, { surfaceOp: 'append' })
    expect((await h.step(2)).includes('rent')).toBe(name !== 'unrelated')
  })

  it.each([
    ['partial', 'property taxes', 'property taxes', 16, true],
    ['wrong offset', 'property taxes', 'property taxes', 15, false],
    ['wrong query', 'other source', 'property taxes', 16, false],
    ['fabricated', 'property taxes', 'property taxes in May', 16, false],
    ['mismatched source', 'property taxes', '#999 User: I paid property taxes in March.', 0, false],
  ] as const)('checks the actual source offset before using a %s history_search excerpt', async (_, query, excerpt, offset, expected) => {
    const h = harness()
    h.add('a', 'Which taxes did I pay for retail sales?')
    h.add('b', 'Which taxes did I pay for the import?')
    expect(await h.step(1)).not.toContain('rent')
    const id = ToolCallId('partial-search')
    const seq = h.original.seq
    h.session.append('assistant/message', {
      turn: 1, step: 1, stream: [], message: createAssistantMessage({ source: { provider: 'test', model: 'test' },
        content: [{ type: 'tool-call', id, name: 'history_search', arguments: JSON.stringify({ query }) }] }),
    }, { surfaceOp: 'append' })
    const text = `- event #${seq} offset ${offset}: …${excerpt}…\n\n(scanned 4 message(s), matched 1)`
    h.session.append('tool/result', {
      turn: 1, step: 1, message: createToolResultMessage({ callId: id, content: [{ type: 'text', text }], isError: false }),
    }, { surfaceOp: 'append' })
    expect((await h.step(2)).includes('rent')).toBe(expected)
  })

  it.each(['outside', 'no-term', 'unindexed', 'foreign', 'failed', 'changed-question'] as const)(
    'reassigns an existing slot to a verified readback only after checking its source (%s)', async (scenario) => {
      const source = scenario === 'no-term' ? 'The city charged me a property levy.' : 'I paid property taxes in March.'
      const h = harness({ pool: 2, source, skipIndex: scenario === 'unindexed' })
      h.add('a', 'Which taxes did I pay for retail sales?')
      h.add('b', 'Which taxes did I pay for the import?')
      expect(await h.step(1)).toEqual(['a', 'b'])
      const id = ToolCallId('history-ref')
      const args = { query: 'property', ...(scenario === 'foreign' ? { session_id: 'another' } : {}) }
      h.session.append('assistant/message', {
        turn: 1, step: 1, stream: [], message: createAssistantMessage({ source: { provider: 'test', model: 'test' },
          content: [{ type: 'tool-call', id, name: 'history_search', arguments: JSON.stringify(args) }] }),
      }, { surfaceOp: 'append' })
      const seq = h.original.seq
      const text = `- event #${seq} offset 0: …#${seq} User: ${source}…`
      h.session.append('tool/result', {
        turn: 1, step: 1, message: createToolResultMessage({ callId: id, content: [{ type: 'text', text }], isError: scenario === 'failed' }),
      }, { surfaceOp: 'append' })
      const next = await h.step(2, scenario === 'changed-question' ? [question('Which taxes did I pay?')] : [])
      const allowed = scenario === 'outside' || scenario === 'no-term'
      expect(next).toHaveLength(2)
      expect(next.includes('rent')).toBe(allowed)
      expect(next).toContain('a')
      if (allowed) {
        expect(h.session.snapshotEvents().findLast(event => event.type === 'continuum/memory-recall-decision')?.data.selectionFacts)
          .toMatchObject({ selectorResult: { selectedIds: next, baselineIds: next } })
        h.controller.deactivate(MemoryId('rent'), 1)
        expect(await h.step(3)).not.toContain('rent')
      }
    },
  )

  it.each(['already-in-pool', 'outside-pool'])('rechecks the exact far-side search hit, not the record prefix (%s)', async (scenario) => {
    const lead = scenario === 'already-in-pool' ? 'I paid taxes. ' : ''
    const source = `${lead}${'Details. '.repeat(64)}I paid the property levy:\n  $36 in cash.`
    const h = harness({ source, pool: 2 })
    await h.step(1)
    const id = ToolCallId('far-side')
    const seq = h.original.seq
    h.session.append('assistant/message', {
      turn: 1, step: 1, stream: [], message: createAssistantMessage({ source: { provider: 'test', model: 'test' },
        content: [{ type: 'tool-call', id, name: 'history_search', arguments: JSON.stringify({ query: 'levy' }) }] }),
    }, { surfaceOp: 'append' })
    const offset = `#${seq} User: ${source}`.indexOf('property')
    const text = `- event #${seq} offset ${offset}: …property levy: $36 in cash.…`
    h.session.append('tool/result', {
      turn: 1, step: 1, message: createToolResultMessage({ callId: id, content: [{ type: 'text', text }], isError: false }),
    }, { surfaceOp: 'append' })
    expect(await h.step(2)).toContain('rent')
    const view = h.projection.project(h.session, h.session.deriveMessages(), { turn: 1, step: 2 })
    const recall = view.find(message => message.source.kind === 'continuum-memory')
    expect(JSON.stringify(recall?.content)).toContain('property levy:\\n  $36')
  })

  it('keeps a new direct hit when a single assistant message contains several history calls', async () => {
    const secondary = 'An excise duty was $4.'
    const h = harness({ pool: 4, source: 'My property levy is $20.', secondary })
    h.add('a', 'Which taxes did I pay for retail sales?')
    if (!h.other) throw new Error('Expected the secondary source')
    h.add('duty', secondary, h.other.seq)
    const queries = [[h.original.seq, 'My property levy is $20.'], [h.other.seq, secondary]] as const
    const calls = queries.map(([seq, query]) => ({ type: 'tool-call' as const, id: ToolCallId(`lookup-${seq}`),
      name: 'history_search', arguments: JSON.stringify({ query }) }))
    h.session.append('assistant/message', {
      turn: 1, step: 1, stream: [], message: createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: calls }),
    }, { surfaceOp: 'append' })
    for (const [seq, original] of queries) {
      h.session.append('tool/result', {
        turn: 1, step: 1, message: createToolResultMessage({ callId: ToolCallId(`lookup-${seq}`), isError: false,
          content: [{ type: 'text', text: `- event #${seq} offset 0: …#${seq} User: ${original}…` }] }),
      }, { surfaceOp: 'append' })
    }
    expect(await h.step(2)).toContain('a')
  })

  it('checks the resolved reader identity again at projection time', async () => {
    let reader = 'reader-1'
    const h = harness({ resolve: () => reader })
    expect(await h.step(1)).toEqual(['rent'])
    reader = 'reader-2'
    expect(h.projection.project(h.session, h.session.deriveMessages(), { turn: 1, step: 1 })
      .some(message => message.source.kind === 'continuum-memory')).toBe(false)
  })

  it('does not preserve priority for another user message, even when the text is identical', async () => {
    const h = harness()
    expect(await h.step(1)).toEqual(['rent'])
    h.add('a', 'Which taxes did I pay for retail sales?')
    h.add('b', 'Which taxes did I pay for the import?')
    expect(await h.step(2, [question('Which taxes did I pay?')])).not.toContain('rent')
  })

  it('invalidates the binding on a new attempt at the same step', async () => {
    const h = harness()
    expect(await h.step(1)).toEqual(['rent'])
    h.fail()
    expect(await h.step(1)).toEqual([])
  })

  it('does not carry the previous memory block into an empty selection', async () => {
    const h = harness()
    expect(await h.step(1)).toEqual(['rent'])
    h.fail()
    expect(await h.step(2)).toEqual([])
    expect(h.session.snapshotEvents().findLast(event => event.type === 'continuum/memory-recall-decision')?.data)
      .toMatchObject({ reason: 'selection-empty', selectionFacts: { selected: [] } })
  })
})
