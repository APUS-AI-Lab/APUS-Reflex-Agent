import { directionQuestions, evidenceQuestions, writeQuestions } from '../src/evidence-questions.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ContinuumMemoryController, MemoryId, MemoryRecordStore, installContinuumMemoryControllerContext } from '@deepseek-ai/dsh-continuum'
import type { RecallBudgets, WorkEvidence } from '@deepseek-ai/dsh-continuum'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import ContinuumJevPlugin, {
  selectContinuumMemory, recordContinuumMemoryDecision, latestContinuumMemoryDecision, admitContinuumMemory,
  type ContinuumJev, type ContinuumJevConfig, type MemorySelectionCandidate,
} from '../src/index.ts'
import { JevConfigurationError, JevDisabledError, JevProtocolError, type JevRequest } from '@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'

const first = { id: MemoryId('a'), label: 'A', excerpt: 'alpha', score: 0.8, tags: [] } as const
const second = { id: MemoryId('b'), label: 'B', excerpt: 'beta', score: 0.4, tags: [] } as const
const input = { isCurrent: () => true, query: 'which memory?', candidates: [first, second] } as const
const config = {
  mode: 'shadow', timeoutMs: 2000, maxRequestBytes: 32_768, sessionDataClasses: ['workspace'],
  privacyPolicy: { mode: 'controlled', approvedRemoteIds: ['fake'], approvedRemoteDataClasses: ['workspace'] },
} satisfies ContinuumJevConfig
const activeConfig = { ...config, mode: 'active', selection: 'threshold' } satisfies ContinuumJevConfig
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())) })

function fake(probabilities = [0.1, 0.9]): ContinuumJev & { calls: JevRequest[] } {
  const calls: JevRequest[] = []
  return {
    calls,
    resolve: request => ({ ...request, providerId: 'fake', model: 'fake-model', effort: 'high' }),
    providerInfo: () => undefined,
    decide: async (request) => {
      calls.push(request)
      return { kind: 'ok', spec: { ...request, providerId: 'fake', model: 'fake-model' }, response: {
        model: 'fake-model', answers: Object.fromEntries(Object.keys(request.questions).map((key, index) =>
          [key, { type: 'noul', noul: probabilities[index] ?? 0.5 }])),
      } }
    },
  }
}

async function budgetFixture(maxQuestions: number, mode: 'active' | 'shadow' = 'active', maxRequestBytes = 32768,
  failFirst: boolean | 'local' | 'provider' = false,
  limits: Pick<ContinuumJevConfig, 'recallTimeoutMs' | 'maxRecallQuestions' | 'recallPacing'> & { recallClock?: 'active-time' } = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId('step-budget'))
  const provider = fake()
  const responses: Record<string, string> = { maxTotalBytes: 'increase', maxRefs: 'decrease' }
  provider.decide = async (request, signal) => {
    provider.calls.push(request)
    if (failFirst === 'local' && !request.questions.work) return fake([0.95, 0.1]).decide(request)
    if (failFirst === 'local' && request.questions.work) {
      return new Promise<never>((_, reject) => {
        signal?.addEventListener('abort', () => {
          reject(signal.reason instanceof Error ? signal.reason : new Error('Interrupted work'))
        }, { once: true })
      })
    }
    if (failFirst === 'provider' && request.questions.work) {
      return { kind: 'unknown', spec: provider.resolve(request), failure: { code: 'timeout', message: 'Service timeout' } }
    }
    if (failFirst && provider.calls.length === 1) throw new Error('Service unavailable')
    const answers = Object.fromEntries(Object.entries(request.questions).map(([name, question]) => {
      if (question.type !== 'choice') throw new Error('Expected a choice question')
      const keys = Object.keys(question.criteria)
      const choice = keys[0]!
      const weights = keys.map((key) => {
        const [field, direction] = key.split('_')
        return [key, key === choice ? 30 : field && responses[field] === direction ? 10 : 1] as const
      })
      const total = weights.reduce((sum, [, weight]) => sum + weight, 0)
      const probabilities = Object.fromEntries(weights.map(([key, weight]) => [key, weight / total]))
      if (responses.maxRefs === 'unbounded') delete probabilities.maxRefs_default
      return [name, { type: 'choice' as const, choice, confidence: 30 / total, probabilities }]
    }))
    return { kind: 'ok', spec: provider.resolve(request), response: { model: 'fake-model', answers } }
  }
  ctx.provide('jev', { ...provider, isReady: () => true, providerInfo: () => ({ id: 'fake', model: 'fake-model',
    endpoint: 'http://127.0.0.1:1', executionDomain: 'local' }) } as never)
  ctx.provide('sessionPersistence', { open: async () => ({
    read: async (offset: number, length: number) => ({ events: session.snapshotEvents().slice(offset, offset + length) }),
    [Symbol.asyncDispose]: async () => {},
  }) } as never)
  await ctx.plugin(ContinuumJevPlugin, { ...activeConfig, ...limits, maxQueryChars: 80, maxRequestBytes,
    ...(typeof failFirst === 'string' ? { timeoutMs: 5000, evidenceSelection: true } : {}),
    workDecision: { mode, maxQuestions, maxWaitMs: 3000, ruleVersion: 'scope-test', logOdds: 1 } })
  const selector = ctx.get('continuumMemorySelector')!
  const agent = { session } as Agent
  session.append('turn/start', { turn: 1 })
  const prepare = (work: WorkEvidence) => session.append('continuum/history-projection', {
    version: 1, turn: 1, step: 1, retainedMessageIds: [], retainedCount: 0, omittedCount: 0, historyRetainTokens: 2048, work,
  })
  const auth = { query: 'Which releases are confirmed?', owner: {}, current: () => true, prepare }
  const signal = new AbortController().signal
  const used = { steps: 2, searches: 4, stalled: 1 }
  let sequence = 0
  const ask = async (recallBudgets: RecallBudgets, extra: { repeat?: boolean; history?: boolean; denied?: boolean } = {}) => {
    if (!extra.repeat) sequence++
    return selector.judgeWork?.(agent, { ...auth, recallBudgets, used, revision: 'v1', current: () => !extra.denied,
      rows: [{ ids: [String(sequence)], text: 'Review this.' }],
      ...(extra.history ? { historyBudget: { min: 4096, base: 8192, max: 16384 } } : {}),
    }, signal)
  }
  return { ctx, provider, responses, auth, signal, selector, agent, used, ask }
}

describe('bounded recall decisions', () => {
  const range = { min: 32, base: 128, max: 512 }
  const ranges = { maxExcerptBytes: range, maxTotalBytes: range, lookupLimit: range, maxSourceReads: range,
    maxQueryPairs: { min: 1, base: 4, max: 16 }, maxHistoryLookupSteps: range, memorySearchLimit: range,
    maxStalledLookups: { min: 1, base: 3, max: 5 }, maxRefs: range, maxBytes: range }

  it('never sends a budget request without eligible work and keeps shadow and fixed batches unchanged', async () => {
    const h = await budgetFixture(12)
    expect(await h.ask(ranges, { denied: true })).toBeUndefined()
    expect(await h.selector.judgeWork?.(h.agent, { ...h.auth, revision: 'v1', rows: [], recallBudgets: ranges }, h.signal)).toBeUndefined()
    expect(h.provider.calls).toHaveLength(0)
    const fixed = await h.ask({ maxSourceReads: { min: 4, base: 4, max: 4 } })
    expect(fixed?.applied).toBe(true)
    expect(fixed?.recallChoices).toBeUndefined()
    expect(h.provider.calls[0]?.state).not.toHaveProperty('ranges')
    const shadow = await budgetFixture(12, 'shadow')
    expect((await shadow.ask(ranges))?.applied).toBe(false)
    expect(shadow.provider.calls[0]?.state).not.toHaveProperty('ranges')
  })

  it('drops oversized options locally, preserving work and the budget for a fresh group', async () => {
    const h = await budgetFixture(12, 'active', 3600)
    const work = await h.ask(ranges)
    expect(work?.applied).toBe(true)
    expect(work?.recallChoices).toBeUndefined()
    expect(h.provider.calls).toHaveLength(1)
    expect(h.provider.calls[0]?.state).not.toHaveProperty('ranges')
    expect((await h.ask({ maxRefs: range }))?.recallChoices).toEqual({ maxRefs: 'decrease' })
    h.responses.maxRefs = 'increase'
    expect((await h.ask({ maxRefs: range }))?.recallChoices).toEqual({ maxRefs: 'increase' })
    expect(h.provider.calls).toHaveLength(3)
  })

  it('resumes paced work on fresh evidence only after the step ends without refunding a timeout', async () => {
    const h = await budgetFixture(2, 'active', 32768, 'local', {
      recallTimeoutMs: 30000, recallClock: 'active-time', maxRecallQuestions: 128,
      recallPacing: { initialMs: 10000, refillMs: 3000, minimumMs: 1000 },
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const first = h.ask({})
      await vi.advanceTimersByTimeAsync(3001)
      expect(await first).toBeUndefined()
      const decide = vi.spyOn(h.ctx.get('jev')!, 'decide').mockImplementation(async request => ({
        kind: 'unknown', spec: h.provider.resolve(request), failure: { code: 'transport', message: 'offline' },
      }))
      expect(await h.ask({}, { repeat: true })).toBeUndefined()
      h.agent.session.append('step/end', { turn: 1, step: 1 })
      expect(await h.ask({}, { repeat: true })).toBeUndefined()
      expect(decide).not.toHaveBeenCalled()
      await h.ask({})
      expect(decide).toHaveBeenCalledTimes(1)
      h.agent.session.append('step/end', { turn: 1, step: 2 })
      await h.ask({})
      expect(decide).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })

  it.each(['local', 'provider'] as const)('isolates only a local work deadline from recall (%s)', async (failure) => {
    const h = await budgetFixture(12, 'active', 32768, failure)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const work = h.ask({})
      await vi.advanceTimersByTimeAsync(3001)
      expect(await work).toBeUndefined()
      expect(await h.ask({})).toBeUndefined()
      expect(h.provider.calls).toHaveLength(1)
      if (!h.selector.direct) throw new Error('Missing direction classifier')
      const targets = await h.selector.direct(h.agent, h.auth.query, 'check', h.auth.current, h.signal)
      const result = await h.selector.select(h.agent, input, h.signal)
      if (failure === 'provider') {
        expect(targets).toBeUndefined()
        expect(result.failure).toBe('question-budget')
        expect(h.provider.calls).toHaveLength(1)
      } else {
        expect(targets?.length).toBeGreaterThan(0)
        expect(h.provider.calls[1]?.questions).toHaveProperty('d0_fact')
        expect(h.provider.calls[2]?.questions).toHaveProperty('m0')
        expect(result.outcome).toBe('jev')
      }
    } finally { vi.useRealTimers() }
  })

  it.each(['stopped', 'deadline', 'question-budget'] as const)('identifies a blocked recall without sending the query: %s', async (reason) => {
    const h = await budgetFixture(12, 'active', 32768, reason === 'stopped' ? 'provider' : 'local',
      { recallTimeoutMs: 30000, maxRecallQuestions: 1 })
    if (!h.selector.direct) throw new Error('Missing direction classifier')
    const direct = () => h.selector.direct?.(h.agent, h.auth.query, 'probe', h.auth.current, h.signal)
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const log = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      if (reason === 'stopped') await h.ask({})
      vi.stubEnv('DSH_HISTORY_DIAGNOSTICS', '0')
      expect(await direct()).toBeUndefined()
      expect(log.mock.calls.some(([line]) => String(line).includes('DSH_MEMORY_QUERY'))).toBe(false)
      if (reason === 'deadline') clock.mockReturnValue(30001)
      vi.stubEnv('DSH_HISTORY_DIAGNOSTICS', '1')
      expect(await direct()).toBeUndefined()
      expect(h.provider.calls).toHaveLength(reason === 'stopped' ? 1 : 0)
      const output = log.mock.calls.map(([line]) => String(line)).find(line => line.startsWith('DSH_MEMORY_QUERY '))
      expect(output).toContain(`"reason":"${reason}"`)
      expect(output).not.toContain(h.auth.query)
    } finally { vi.unstubAllEnvs(); clock.mockRestore(); log.mockRestore() }
  })

  it('rejects a missing option without retrying work, and releases the stop on a new turn', async () => {
    const h = await budgetFixture(12)
    h.responses.maxRefs = 'unbounded'
    expect(await h.ask({ maxRefs: range })).toBeUndefined()
    h.responses.maxRefs = 'default'
    expect(await h.ask({ maxRefs: range })).toBeUndefined()
    expect((await h.selector.select(h.agent, input, h.signal)).failure).toBe('question-budget')
    expect(h.provider.calls).toHaveLength(1)
    h.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    h.agent.session.append('turn/start', { turn: 2 })
    expect((await h.ask({ maxRefs: range }))?.recallChoices).toEqual({ maxRefs: 'default' })
    expect(h.provider.calls).toHaveLength(2)
  })

  it.each(['budget', 'work', 'recall'])('does not dispatch another batch after a %s service failure', async (stage) => {
    const h = await budgetFixture(12, 'active', 32768, true)
    if (stage === 'recall') await h.selector.select(h.agent, input, h.signal)
    else await h.ask(stage === 'budget' ? { maxRefs: range } : {})
    expect(h.provider.calls).toHaveLength(1)
    expect(await h.ask({ maxRefs: range })).toBeUndefined()
    expect(await h.ask({})).toBeUndefined()
    expect((await h.selector.select(h.agent, input, h.signal)).failure).toBe('question-budget')
    expect(h.provider.calls).toHaveLength(1)
  })

  it('reserves the work and history decisions when the remaining allowance cannot cover every range', async () => {
    const h = await budgetFixture(3)
    const work = await h.ask({ maxStalledLookups: range, maxQueryPairs: range }, { history: true })
    expect(work?.recallChoices).toBeUndefined()
    expect(work?.budgetChoice).toBe('decrease')
    expect(h.provider.calls).toHaveLength(1)
    expect(Object.keys(h.provider.calls[0]!.questions)).toEqual(['work', 'historyBudget'])
  })

  it('uses the complete work distribution for ten independent choices and never reuses those choices', async () => {
    const h = await budgetFixture(12)
    const answer = await h.ask(ranges)
    expect(answer?.recallChoices).toEqual({ maxExcerptBytes: 'default', maxTotalBytes: 'increase', lookupLimit: 'default',
      maxSourceReads: 'default', maxQueryPairs: 'default', maxHistoryLookupSteps: 'default', memorySearchLimit: 'default',
      maxStalledLookups: 'default', maxRefs: 'decrease', maxBytes: 'default' })
    expect(h.provider.calls).toHaveLength(1)
    expect(Object.keys(h.provider.calls[0]!.questions)).toEqual(['work'])
    expect(h.provider.calls[0]?.state).toMatchObject({ query: h.auth.query, ranges: { maxRefs: [32, 128, 512] }, used: h.used })
    const reused = await h.ask(ranges, { repeat: true })
    expect(reused?.applied).toBe(true)
    expect(reused?.recallChoices).toBeUndefined()
    expect(h.provider.calls).toHaveLength(1)
    const final = await h.ask({ maxRefs: range })
    expect(final?.applied).toBe(true)
    expect(final?.recallChoices).toBeUndefined()
    expect(h.provider.calls).toHaveLength(2)
    expect(h.provider.calls[1]?.state).not.toHaveProperty('ranges')
  })
})

describe('Continuum coverage-preserving relevance', () => {
  it('separates coordinated goals, keeps choices as cues and removes a withdrawn goal from relevance', async () => {
    const goals = directionQuestions('有多少场活动超过三天，另有多少人在本地工作？\n选项：A. 2 B. 3')
      .decode(new Set(['d0_collection', 'd1_collection']))
    expect(goals.map(goal => goal.text)).toEqual(['有多少场活动超过三天', '另有多少人在本地工作？'])
    const query = 'How much did the red ticket cost? Instead, when was the blue event?'
    const targets = directionQuestions(query).decode(new Set(['d0_withdrawn', 'd1_time']))
    expect(targets).toHaveLength(1)
    const provider = fake([1])
    await selectContinuumMemory(provider, { ...activeConfig, evidenceSelection: true }, { query, targets, candidates: [first] })
    expect(provider.calls[0]?.questions.m0?.instructions).toContain('blue event')
    expect(provider.calls[0]?.questions.m0?.instructions).not.toContain('red ticket')
  })

  it('keeps independent goals despite a false withdrawal and does not ask to classify the date or response label', () => {
    const text = 'Current Date: 2030-01-20\nQuestion: Compare failure rates? Also list missing reports?\nAnswer:'
    const direction = directionQuestions(text)
    const goals = direction.decode(new Set(['d0_withdrawn', 'd1_fact']))
    expect(goals.map(goal => goal.text)).toEqual(['Compare failure rates?', 'Also list missing reports?'])
    expect(direction.request.state.query).toContain('2030-01-20')
    expect(Object.keys(direction.request.questions)).toHaveLength(16)
    expect(directionQuestions('先比较两个报价？另外，有哪些例外？').decode(new Set(['d0_withdrawn']))
      .map(goal => goal.text)).toEqual(['先比较两个报价？', '另外，有哪些例外？'])
    expect(directionQuestions('先比较两个报价？改问：哪个方案最晚交付？').decode(new Set(['d0_withdrawn']))
      .map(goal => goal.text)).toEqual(['改问：哪个方案最晚交付？'])
  })

  it('does not withdraw an independent goal for an alternative within the next question', () => {
    const query = 'When was the reservoir filled? Instead of volume, what was the pressure?'
    const goals = directionQuestions(query).decode(new Set(['d0_withdrawn']))
    expect(goals[0]?.text).toBe('When was the reservoir filled?')
    expect(goals.some(row => row.text.includes('pressure'))).toBe(true)
    const value = directionQuestions('What was the reported average temperature in basin B?').decode(new Set())
    expect(value[0]?.purposes).not.toContain('collection')
    const combined = directionQuestions('What was the average temperature across all basins?').decode(new Set())
    expect(combined[0]?.purposes).toContain('collection')
  })

  it('keeps structural cues separate from explicit judgements and preserves the tail of a bounded query', async () => {
    const decode = (text: string) => directionQuestions(text).decode(new Set())[0]!
    expect(decode('Which option would you recommend?')).toMatchObject({ purposes: ['fact', 'preference'], inferredPurposes: ['fact', 'preference'] })
    expect(decode('所有批次合计通过了多少个？').purposes).toContain('collection')
    expect(decode('What percentage passed?').purposes).toContain('compare')
    expect(decode('How many days elapsed between arrival and release?').purposes).toContain('time')
    expect(directionQuestions('Was it recorded?').decode(new Set(['d0_fact']))).toEqual([{ text: 'Was it recorded?', purposes: ['fact'] }])
    const query = `Which unit? ${'context '.repeat(30)} Instead, exclude archived units?`
    const bounded = directionQuestions(query, 80)
    const goals = bounded.decode(new Set(['d0_withdrawn']))
    expect(goals[0]?.text).toContain('Which unit?')
    expect(goals.every(g => g.incomplete)).toBe(true)
    expect(bounded.request.state.query).toContain('exclude archived units?')
    const jev = fake()
    await selectContinuumMemory(jev, { ...activeConfig, selection: 'rank', evidenceSelection: true, maxQueryChars: 80 },
      { query, targets: goals, candidates: [first] })
    expect(jev.calls[0]?.state).toHaveProperty('query', expect.stringContaining('exclude archived units?'))
  })

  it('omits auxiliary quotes before sacrificing an otherwise affordable keep decision', async () => {
    const query = 'Which rotor has the larger diameter?'
    const candidates = [first, second].map((row, i) => ({ ...row, excerpt: `Bronze rotor ${i}. ${'铜'.repeat(390)}` }))
    const sizes: number[] = []
    const result = await selectContinuumMemory({ ...fake(), decide: async (request) => {
      const spec = fake().resolve(request)
      sizes.push(Buffer.byteLength(JSON.stringify(spec)))
      return { kind: 'ok', spec, response: { model: 'fake-model', answers: Object.fromEntries(Object.keys(request.questions)
        .map(key => [key, { type: 'choice' as const, choice: 'drop', confidence: 0.9, probabilities: { drop: 0.9, keep: 0.1 } }])) } }
    } }, { ...activeConfig, selection: 'rank', evidenceSelection: true, maxRequestBytes: 2500 },
    { query, targets: [{ text: query, purposes: ['compare'] }], candidates })
    expect(sizes).toHaveLength(2)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(2500)
    expect(result.evaluation.unscoredIds).toEqual([])
    expect(result.evaluation.annotations).toContainEqual({ target: 0, kind: 'context-incomplete', ids: [] })
  })

  it('shows both event endpoints in the first keep/drop judgement without treating either as the other', async () => {
    const query = 'How many days passed between intake and release?'
    const targets = [{ text: query, purposes: ['time'] }]
    const candidates = [
      { ...first, role: 'user' as const, date: '2032-04-13', excerpt: 'Intake occurred 2032-04-01.' },
      { ...second, role: 'user' as const, date: '2032-04-14', excerpt: 'Release approved 2032-04-12.' },
    ]
    const provider = fake()
    const result = await selectContinuumMemory(provider, { ...activeConfig, selection: 'rank', evidenceSelection: true },
      { query, targets, candidates, evidencePlan: true })
    const firstQuestion = provider.calls[0]?.questions.m0?.instructions
    expect(firstQuestion).toContain('Candidate m0: «Intake occurred 2032-04-01.»')
    expect(firstQuestion).toContain('Release approved 2032-04-12.')
    expect(firstQuestion).toContain('2032-04-14')
    expect(result.selectedIds).toEqual([])
    expect(provider.calls.flatMap(call => Object.keys(call.questions)).filter(key => /^m\d+$/u.test(key)))
      .toEqual(['m0', 'm1'])
  })

  it('places the user’s available equipment and movement limit beside the proposed action on the first judgement', async () => {
    const query = 'What is a workable way for me to photograph the parade?'
    const targets = [{ text: query, purposes: ['preference'] }]
    const candidates = [
      { ...first, role: 'user' as const, excerpt: 'I plan to photograph the parade from above.' },
      { ...second, role: 'user' as const, excerpt: 'I have a tripod for my camera.' },
      { ...first, id: MemoryId('c'), role: 'user' as const, excerpt: 'My knee injury prevents climbing stairs.' },
    ]
    const provider = fake()
    await selectContinuumMemory(provider, { ...activeConfig, selection: 'rank', evidenceSelection: true },
      { query, targets, candidates, evidencePlan: true })
    const question = provider.calls[0]?.questions.m0?.instructions
    expect(question).toContain('Candidate m0: «I plan to photograph the parade from above.»')
    expect(question).toContain('I have a tripod for my camera.')
    expect(question).toContain('My knee injury prevents climbing stairs.')
    expect(provider.calls.flatMap(call => Object.keys(call.questions)).filter(key => /^m\d+$/u.test(key)))
      .toEqual(['m0', 'm1', 'm2'])
  })

  it('asks whether this candidate contributes to any necessary condition without crediting a peer’s facts', async () => {
    const query = 'Which route can I take with my luggage?'
    const targets = [{ text: query, purposes: ['preference'] }]
    const provider = fake()
    await selectContinuumMemory(provider, { ...activeConfig, selection: 'rank', evidenceSelection: true }, {
      evidencePlan: true, query, targets, candidates: [
        { ...first, role: 'user', excerpt: 'I carry a large suitcase.' },
        { ...second, role: 'user', excerpt: 'The north path has stairs.' },
      ],
    })
    const question = provider.calls[0]?.questions.m0
    expect(question?.instructions).toContain('Does candidate m0 contribute to any necessary fact, condition, baseline, counterexample or relation')
    expect(question?.instructions).toContain('Facts supplied only by peers do not count as m0’s contribution')
    expect(question).toHaveProperty('criteria.keep', expect.stringContaining('any necessary fact or condition'))
    expect(question).toHaveProperty('criteria.drop', expect.stringContaining('no contribution from this candidate'))
    expect(provider.calls[0]?.questions.m1).toBeDefined()
  })

  it('asks about partial evidence and distinguishes changed facts, precision and personal constraints before a keep vote', async () => {
    const query = 'What changed in my monthly costs, and which option would you recommend?'
    const targets = [{ text: query, purposes: ['time', 'compare', 'preference'] }]
    const provider = fake()
    await selectContinuumMemory(provider, { ...activeConfig, selection: 'rank', evidenceSelection: true }, {
      evidencePlan: true, query, targets, candidates: [
        { ...first, role: 'user', excerpt: 'My old rate was 42 units.' },
        { ...second, role: 'user', excerpt: 'It is now about 50 units.' },
      ],
    })
    const question = provider.calls[0]?.questions.m0
    expect(question?.instructions).toContain('earlier value')
    expect(question?.instructions).toContain('need not answer the whole question')
    expect(question).toHaveProperty('criteria.keep', expect.stringContaining('existing resource'))
    expect(question).toHaveProperty('criteria.drop', expect.stringContaining('no independent contribution'))
  })

  it.each([true, false])('pairs an update and its distant premise within one nominated point (plan: %s)', async (evidencePlan) => {
    const provider = fake()
    const query = 'Compare the current readings with the original values.'
    const candidates: MemorySelectionCandidate[] = [
      { ...first, role: 'user', excerpt: 'It increased by six.', date: '2031-03-12', pointRanks: [{ point: 1, rank: 1 }] },
      { ...second, excerpt: 'A different task.', pointRanks: [{ point: 2, rank: 1 }] },
      { ...second, id: MemoryId('noise'), excerpt: 'A new notebook.' },
      { ...second, id: MemoryId('origin'), role: 'user', excerpt: 'Initially forty units.', date: '2031-01-01',
        pointRanks: [{ point: 1, rank: 2 }] },
      { ...second, id: MemoryId('other'), role: 'user', excerpt: 'Unrelated item.', date: '2031-04-01',
        pointRanks: [{ point: 2, rank: 2 }] },
    ]
    const result = await selectContinuumMemory(provider, { ...activeConfig, selection: 'rank', evidenceSelection: true },
      { query, targets: [{ text: query, purposes: ['time', 'compare'] }], candidates, evidencePlan })
    const instructions = provider.calls[0]?.questions.m0?.instructions ?? ''
    expect(instructions.includes('Initially forty units.')).toBe(evidencePlan)
    expect(instructions).not.toContain('Unrelated item.')
    expect(instructions.match(/Initially forty units/gu) ?? []).toHaveLength(evidencePlan ? 1 : 0)
    expect(provider.calls.flatMap(call => Object.keys(call.questions))).toEqual(['m0', 'm1', 'm2', 'm3', 'm4'])
    expect(result.selectedIds).toEqual([])
  })

  it('uses an original conversation neighbour even when ranked far apart and no subquery was nominated', async () => {
    const provider = fake()
    const query = 'How long did the climbing course last?'
    const candidates = [
      { ...first, role: 'user' as const, excerpt: 'I attended the climbing course.', origin: { group: 'same', position: 4 } },
      { ...second, excerpt: 'An unrelated lecture.' },
      { ...second, id: MemoryId('other'), role: 'user' as const, excerpt: 'It took nine days.', origin: { group: 'other', position: 6 } },
      { ...second, id: MemoryId('duration'), role: 'user' as const, excerpt: 'It lasted six days.', origin: { group: 'same', position: 6 } },
    ]
    await selectContinuumMemory(provider, { ...activeConfig, selection: 'rank', evidenceSelection: true },
      { query, targets: [{ text: query, purposes: ['time'] }], candidates, evidencePlan: true })
    const prompt = provider.calls[0]?.questions.m0?.instructions
    expect(prompt).toContain('It lasted six days.')
    expect(prompt).not.toContain('nine days')
    expect(JSON.stringify(provider.calls)).not.toContain('"group":"same"')
  })

  it.each(['default', 'keep', 'drop', 'certain', 'budget', 'foreign', 'failure'] as const)(
    'checks one uncertain personal premise with new context only when eligible (%s)', async (scenario) => {
      const provider = fake()
      const query = 'Would an evening course fit my schedule?'
      const candidates = [
        { ...first, role: 'user' as const, excerpt: 'I often work late.', origin: { group: 'own', position: 0 } },
        { ...second, excerpt: 'A public notice.' },
        { ...second, id: MemoryId('detour'), excerpt: 'A generic timetable.' },
        { ...second, id: MemoryId('context'), role: 'user' as const, excerpt: 'My shift ends after sunset.',
          origin: { group: scenario === 'foreign' ? 'another' : 'own', position: 2 } },
      ]
      provider.decide = async (request) => {
        provider.calls.push(request)
        const check = provider.calls.length > 1
        if (check && scenario === 'failure') throw new Error('unavailable')
        const answers = Object.fromEntries(Object.keys(request.questions).map((key) => {
          const keep = check ? (scenario === 'keep' ? 0.92 : 0.1) : key === 'm0' && scenario !== 'certain' ? 0.48 : 0.01
          return [key, { type: 'choice' as const, choice: keep > 0.5 ? 'keep' : 'drop', confidence: Math.max(keep, 1 - keep),
            probabilities: { keep, drop: 1 - keep } }]
        }))
        return { kind: 'ok', spec: provider.resolve(request), response: { model: 'fake-model', answers } }
      }
      const result = await selectContinuumMemory(provider, { ...activeConfig, selection: 'rank', evidenceSelection: true,
        maxRecallQuestions: scenario === 'budget' ? 4 : 5 },
      { query, targets: [{ text: query, purposes: ['preference'] }], candidates, ...(scenario === 'default' ? {} : { reviewUncertain: true }), evidencePlan: true })
      expect(result.selectedIds).toEqual(scenario === 'keep' ? ['a'] : [])
      const review = ['keep', 'drop', 'failure'].includes(scenario)
      expect(provider.calls).toHaveLength(review ? 2 : 1)
      expect(provider.calls[0]?.questions.m0?.instructions).not.toContain('after sunset')
      if (review) {
        expect(JSON.stringify(provider.calls[1])).toContain('after sunset')
        expect(Object.keys(provider.calls[1]!.questions)).toHaveLength(1)
      }
      if (scenario === 'failure') expect(result.failure).toBeDefined()
      if (scenario === 'keep') expect(result.evaluation.questionBindings).toContainEqual({ key: 'review_m0', stage: 'relevance', candidateId: 'a' })
    })

  it('does not attach an unrelated neighbor to a fact-only keep/drop question', async () => {
    const query = 'Which batch had a valid calibration?'
    const provider = fake()
    await selectContinuumMemory(provider, { ...activeConfig, selection: 'rank', evidenceSelection: true }, {
      evidencePlan: true, query, targets: [{ text: query, purposes: ['fact'] }], candidates: [
        { ...first, excerpt: 'The batch passed calibration.' },
        { ...second, excerpt: 'My garden contains mint.' },
      ],
    })
    expect(provider.calls[0]?.questions.m0?.instructions).not.toContain('garden contains mint')
    expect(provider.calls[0]?.questions.m1?.instructions).not.toContain('batch passed calibration')
  })

  it('rejudges a changed competitor set instead of reusing one stale confidence, but reuses a complete unchanged result', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('full-batch-reuse'))
    const provider = fake()
    let relevanceCalls = 0
    provider.decide = async (request) => {
      provider.calls.push(request)
      if (Object.keys(request.questions).some(key => /^m\d+$/u.test(key))) relevanceCalls++
      const answers: Record<string, { type: 'noul'; noul: number } | {
        type: 'choice'
        choice: string
        confidence: number
        probabilities: Record<string, number>
      }> = {}
      for (const [key, question] of Object.entries(request.questions)) {
        const keep = key === 'm0' ? relevanceCalls === 1 ? 0.9 : 0.55 : 0.75
        answers[key] = question.type === 'choice'
          ? { type: 'choice', choice: 'keep', confidence: keep, probabilities: { keep, drop: 1 - keep } }
          : { type: 'noul', noul: key === 'd0_fact' ? 1 : 0 }
      }
      return { kind: 'ok', spec: provider.resolve(request), response: { model: 'fake-model', answers } }
    }
    ctx.provide('jev', { ...provider, isReady: () => true, providerInfo: () => ({ id: 'fake', model: 'fake-model',
      endpoint: 'http://127.0.0.1:1', executionDomain: 'local' }) } as never)
    ctx.provide('sessionPersistence', { open: async () => ({
      read: async (offset: number, length: number) => ({ events: session.snapshotEvents().slice(offset, offset + length) }),
      [Symbol.asyncDispose]: async () => {},
    }) } as never)
    await ctx.plugin(ContinuumJevPlugin, { ...activeConfig, selection: 'rank', evidenceSelection: true })
    session.append('turn/start', { turn: 1 })
    const selector = ctx.get('continuumMemorySelector')!
    const agent = { session } as Agent
    const query = 'Which measurement establishes calibration?'
    const scope = {}
    const signal = new AbortController().signal
    expect(await selector.direct?.(agent, query, 'reuse-1', () => true, signal, scope)).toBeDefined()
    const targets = [{ text: query, purposes: ['fact'] }]
    const a = { ...first, revision: 1, excerpt: 'Calibration passed on the first measurement.' }
    const b = { ...second, revision: 1, excerpt: 'A later measurement qualified the calibration.' }
    const common = { query, targets, evidencePlan: true, reuseScope: scope, snapshotIdentity: 'same-authorized-snapshot', isCurrent: () => true }
    expect((await selector.select(agent, { ...common, candidates: [a] }, signal)).selectedIds).toEqual(['a'])
    const changed = await selector.select(agent, { ...common, candidates: [a, b] }, signal)
    expect(changed.selectedIds).toEqual(['b', 'a'])
    expect(provider.calls.filter(call => Object.keys(call.questions).some(key => /^m\d+$/u.test(key)))
      .map(call => Object.keys(call.questions).filter(key => /^m\d+$/u.test(key))))
      .toEqual([['m0'], ['m0', 'm1']])
    expect((await selector.select(agent, { ...common, candidates: [a, b] }, signal)).selectedIds).toEqual(['b', 'a'])
    expect(relevanceCalls).toBe(2)
    const bounded = await selector.select(agent, { ...common, candidates: [a, b], retentionLimit: 1 }, signal)
    expect(bounded.selectedIds).toEqual(['a'])
    expect(bounded.evaluation?.unscoredIds).toEqual(['b'])
    expect(await selector.direct?.(agent, query, 'points', () => true, signal, scope, 12)).toBeDefined()
    expect(Object.keys(provider.calls.at(-1)!.questions)).toContain('n0_0')
    expect(Object.keys(provider.calls.at(-1)!.questions).length).toBeLessThanOrEqual(12)
  })

  it('asks which necessary comparison input a kept source supports before decoding uncertain votes', async () => {
    const provider = fake()
    provider.decide = async (request) => {
      provider.calls.push(request)
      const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, key === 'm0'
        ? { type: 'choice' as const, choice: 'keep', confidence: 0.95, probabilities: { keep: 0.95, drop: 0.05 } }
        : { type: 'noul' as const, noul: 0.5 }]))
      return { kind: 'ok', spec: provider.resolve(request), response: { model: 'fake-model', answers } }
    }
    const query = 'How many more hours do I need?'
    const result = await selectContinuumMemory(provider, { ...activeConfig, selection: 'rank', evidenceSelection: true }, {
      query, targets: [{ text: query, purposes: ['compare'] }], evidencePlan: true,
      candidates: [{ ...first, excerpt: 'The requirement is thirty hours.', role: 'user' }],
    })
    expect(result.selectedIds).toEqual(['a'])
    expect(result.evaluation.annotations).toContainEqual({ target: 0, ids: ['a'], kind: 'undetermined' })
    expect(provider.calls.flatMap(call => Object.keys(call.questions))).toHaveLength(6)
    expect(provider.calls[1]?.questions.q0_supplement0?.instructions).toContain('one operand')
    expect(provider.calls[1]?.questions.q0_direct0?.instructions).toContain('both operands')
  })

  it('uses a cross-batch premise and a bound earlier observation before deciding what to keep', async () => {
    const query = 'What percentage of units passed?'
    const targets = [{ text: query, purposes: ['compare'] }]
    const candidates = Array.from({ length: 17 }, (_, i) => ({ ...first, revision: 1, id: MemoryId(`item-${i}`),
      excerpt: i === 0 ? 'Shipment Delta had 40 passes.' : i === 16 ? 'Shipment Delta had 50 units.' : `other ${i}` }))
    const previous = { ...second, revision: 1, sourceIdentity: 'verified', excerpt: 'Shipment Delta excludes replacements.' }
    const calls: JevRequest[] = []
    const result = await selectContinuumMemory({ ...fake(), decide: async (request) => {
      calls.push(request)
      return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers:
        Object.fromEntries(Object.keys(request.questions).map(key => [key,
          { type: 'choice' as const, choice: 'drop', confidence: 0.8, probabilities: { keep: 0.2, drop: 0.8 } }])) } }
    } }, { ...activeConfig, selection: 'rank', evidenceSelection: true },
    { query, targets, candidates, earlier: { targets, candidates: [previous] } })
    expect(calls[0]?.questions.m0?.instructions).toContain('50 units')
    expect(calls[0]?.questions.m0?.instructions).toContain('excludes replacements')
    expect(calls.flatMap(p => Object.keys(p.questions))).toHaveLength(17)
    expect(result.selectedIds).toEqual([])
    expect(evidenceQuestions([candidates[0]!, previous], targets, 1, true).questions.q0_requires0_1).toBeDefined()
  })

  it('retains the entire baseline and makes no provider call when off', async () => {
    const provider = fake()
    const result = await selectContinuumMemory(provider, { ...config, mode: 'off', privacyPolicy: { mode: 'local-only' } }, input)
    expect(result).toMatchObject({ outcome: 'off', selectedIds: ['a', 'b'], baselineIds: ['a', 'b'] })
    expect(provider.calls).toEqual([])
  })

  it('scores both candidates in one shadow request without dropping zero-relevance candidates', async () => {
    const provider = fake([0, 1])
    const result = await selectContinuumMemory(provider, config, input)
    expect(result.selectedIds).toEqual(['a', 'b'])
    expect(result.baselineIds).toEqual(['a', 'b'])
    expect(result.evaluation).toMatchObject({ phase: 'settled', reason: 'ranked', rankedIds: ['b', 'a'], unscoredIds: [] })
    expect(provider.calls).toHaveLength(1)
    expect(provider.calls[0]).toMatchObject({ providerId: 'fake', model: 'fake-model', effort: 'high' })
    expect(Object.values(provider.calls[0]!.questions).map(question => question.type)).toEqual(['noul', 'noul'])
    expect(result).not.toHaveProperty('confidence')
  })

  it('records advice in shadow mode while preserving baseline order', async () => {
    const result = await selectContinuumMemory(fake(), { ...config, mode: 'shadow' }, input)
    expect(result.selectedIds).toEqual(['a', 'b'])
    expect(result.evaluation.rankedIds).toEqual(['b', 'a'])
  })

  it.each([0, 1, 16, 17])('retains all %i candidates with at most one batch', async (count) => {
    const provider = fake(Array.from({ length: count }, (_, index) => index / Math.max(1, count)))
    const candidates = Array.from({ length: count }, (_, index) => ({ ...first, id: MemoryId(`m-${index}`) }))
    const result = await selectContinuumMemory(provider, { ...config, routeAbove: 17 }, { ...input, candidates })
    expect(result.selectedIds).toEqual(candidates.map(candidate => candidate.id))
    expect(new Set(result.evaluation.rankedIds)).toEqual(new Set(candidates.map(candidate => candidate.id)))
    expect(provider.calls).toHaveLength(count === 0 ? 0 : 1)
    if (count > 0) expect(Object.keys(provider.calls[0]!.questions)).toHaveLength(Math.min(count, 16))
    expect(result.evaluation.unscoredIds).toEqual(candidates.slice(16).map(candidate => candidate.id))
    if (count === 17) expect(result.evaluation.rankedIds[16]).toBe('m-16')
  })

  it.each([0, 80, 180, 500])('judges all 500 before selecting at most 128 of %i explicit keeps', async (kept) => {
    const calls: string[] = []
    const candidates = Array.from({ length: 500 }, (_, i) => ({ ...first, id: MemoryId(`row-${i}`), excerpt: `item ${i}` }))
    const result = await selectContinuumMemory({ ...fake(), decide: async (request) => {
      const answers: Record<string, { type: 'noul'; noul: number } | {
        type: 'choice'
        choice: string
        probabilities: Record<string, number>
        confidence: number
      }> = {}
      for (const [key, question] of Object.entries(request.questions)) {
        if (question.type !== 'choice') {
          answers[key] = { type: 'noul', noul: 0 }
          continue
        }
        calls.push(key)
        const i = Number(key.slice(1))
        const keep = i >= 500 - kept
        const p = keep ? 0.51 + i / 2000 : 0.001
        answers[key] = { type: 'choice', choice: keep ? 'keep' : 'drop', probabilities: { keep: p, drop: 1 - p },
          confidence: keep ? p : 1 - p }
      }
      return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers } }
    } }, { ...activeConfig, evidenceSelection: true, selection: 'rank',
      ...(kept === 500 ? {} : { maxCandidates: 128, maxRerankCandidates: 128 }) }, {
      query: 'Which items?', targets: [{ text: 'Which items?', purposes: ['fact'] }], candidates,
    })
    expect(calls).toEqual(candidates.map((_, i) => `m${i}`))
    expect(result.selectedIds).toEqual(Array.from({ length: Math.min(kept, 128) }, (_, i) => `row-${499 - i}`))
    expect(result.evaluation.unscoredIds).toEqual([])
  })

  it('gives each subquery a distinct early quote even when the same overview matches every subject', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('planned-points'))
    const agent = { session } as Agent
    const store = new MemoryRecordStore()
    const controller = new ContinuumMemoryController(store, { enabled: true, mode: 'active', reflexMounted: true })
    const question = 'Cedar forest water survey station daily field notes Lagoon Summit'
    const source = ctx.sessions.create(SessionId('archived-measurements'))
    const add = (id: string, content: string, scope = 'workspace') => {
      const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: content }] })
      const event = source.append('user/message', message, { surfaceOp: 'append' })
      controller.observe(store.create({ id: MemoryId(id), kind: 'fact', scope, content,
        sourceRefs: [{ sessionId: source.id, eventSeq: event.seq }] }))
    }
    add('a', 'Overview: Cedar forest water survey station daily field notes Lagoon Summit.')
    add('b', 'Lagoon: depth 5 metres.')
    add('c', 'Summit: elevation 600 metres.')
    add('private', 'Summit: private note.', 'excluded')
    for (let i = 0; i < 172; i++) add(`plot-${i}`, `Cedar forest water survey station daily field notes: plot ${i}.`)
    const provider = fake()
    provider.decide = async (request) => {
      provider.calls.push(request)
      const answers = Object.fromEntries(Object.entries(request.questions).map(([key, item]) => {
        if (item.instructions === undefined) throw new Error(`Missing instructions for ${key}`)
        const keep = /depth 5|elevation 600/u.test(item.instructions)
        return [key, { type: 'choice' as const, choice: keep ? 'keep' : 'drop', confidence: 0.9,
          probabilities: { keep: keep ? 0.9 : 0.1, drop: keep ? 0.1 : 0.9 } }]
      }))
      return { kind: 'ok', spec: provider.resolve(request), response: { model: 'fake-model', answers } }
    }
    ctx.provide('jev', provider as never)
    ctx.provide('sessionPersistence', { open: async () => ({
      read: async (offset: number, length: number) => ({ events: session.snapshotEvents().slice(offset, offset + length) }),
      [Symbol.asyncDispose]: async () => {},
    }) } as never)
    await ctx.plugin(ContinuumJevPlugin, { ...activeConfig, selection: 'rank', evidenceSelection: true, maxRecallQuestions: 32 })
    const selector = { ...ctx.get('continuumMemorySelector')!,
      direct: async () => [question, 'Lagoon', 'Summit'].map(text => ({ text, purposes: ['fact'] })),
    }
    installContinuumMemoryControllerContext(ctx, () => controller, () => ({ scopes: ['workspace'] }), {
      maxCandidates: 8, maxRerankCandidates: 128, maxPool: 200, maxExcerptBytes: 128, maxTotalBytes: 4096,
      maxSourceReads: 2, evidenceRecall: true, evidencePlan: { mode: 'active', scanRefs: 8 },
    }, () => selector)
    const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: question }] })]
    const result = await agentEvents(ctx, agent).waterfall('agent/pre-step', {
      turn: 1, step: 1, messages, signal: new AbortController().signal,
    }, async () => ({ kind: 'enter' as const, messages }))
    const decision = latestContinuumMemoryDecision(session.snapshotEvents())
    expect(decision?.baselineIds).toHaveLength(175)
    expect(decision?.baselineIds.slice(0, 128)).not.toContain('b')
    expect(decision?.baselineIds.slice(0, 128)).not.toContain('c')
    expect(provider.calls.map(call => Object.keys(call.questions).length)).toEqual([16, 16])
    expect(JSON.stringify(provider.calls)).not.toMatch(/private note|pointRanks/u)
    const text = result.kind === 'enter' ? JSON.stringify(result.messages[1]?.content) : ''
    expect(text).toContain('depth 5')
    expect(text).toContain('elevation 600')
  })

  it('gives a second factual retrieval point a turn even when no peer context is requested', async () => {
    const candidates = Array.from({ length: 80 }, (_, i) => ({ ...first, id: MemoryId(`reading-${i}`), excerpt: `Basalt reading ${i}.` }))
    const targets = ['Basalt', 'Quartz'].map(text => ({ text, purposes: ['fact'] }))
    const jev = fake()
    jev.decide = async (request) => {
      const answers = Object.fromEntries(Object.entries(request.questions).map(([key, question]) => {
        if (question.instructions === undefined) throw new Error(`Missing instructions for ${key}`)
        const keep = question.instructions.includes('Quartz reading 85.')
        return [key, { type: 'choice' as const, choice: keep ? 'keep' : 'drop', confidence: 0.9,
          probabilities: { keep: keep ? 0.9 : 0.1, drop: keep ? 0.1 : 0.9 } }]
      }))
      return { kind: 'ok', spec: jev.resolve(request), response: { model: 'fake-model', answers } }
    }
    const result = await selectContinuumMemory(jev, { ...activeConfig, selection: 'rank', evidenceSelection: true,
      maxRecallQuestions: 32 }, { query: 'Basalt and Quartz', targets, evidencePlan: true,
      candidates: [...candidates, { ...second, excerpt: 'Quartz reading 85.' }] })
    expect(result.selectedIds).toEqual(['b'])
    expect(result.evaluation.unscoredIds).toHaveLength(49)
  })

  it('gives missing subjects and a linked qualifier early decisions without changing the input or tie order', async () => {
    const candidates: MemorySelectionCandidate[] = Array.from({ length: 420 }, (_, i) => ({
      ...first, id: MemoryId(`sample-${i}`), excerpt: `North intake observation ${i}.`,
    }))
    candidates[0] = { ...first, excerpt: 'North intake: provisional reading.',
      linked: [{ id: 'correction', kind: 'update', newer: false }] }
    candidates[386] = { ...second, id: MemoryId('south'), excerpt: 'South outlet: 19 litres.' }
    candidates[401] = { ...second, id: MemoryId('correction'), excerpt: 'The sensor had not been calibrated.' }
    const query = 'Compare the North intake and South outlet readings.'
    const targets = ['North intake', 'South outlet'].map(text => ({ text, purposes: ['compare'] }))
    const run = async (evidencePlan: boolean, budget: number) => {
      const provider = fake()
      provider.decide = async (request) => {
        provider.calls.push(request)
        const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, {
          type: 'choice' as const, choice: 'keep', confidence: 0.8, probabilities: { keep: 0.8, drop: 0.2 },
        }]))
        return { kind: 'ok', spec: provider.resolve(request), response: { model: 'fake-model', answers } }
      }
      const result = await selectContinuumMemory(provider, { ...activeConfig, selection: 'rank', evidenceSelection: true,
        maxRecallQuestions: budget, maxRequestBytes: 131072 }, { query, targets, candidates, evidencePlan })
      const judged = result.evaluation.questionBindings?.map(row => row.candidateId) ?? []
      expect(judged).toHaveLength(budget)
      expect(result.baselineIds).toEqual(candidates.map(row => row.id))
      expect(provider.calls.flatMap(req => Object.keys(req.questions))).toEqual(judged.map((_, i) => `m${i}`))
      expect(result.selectedIds).toEqual(candidates.filter(row => judged.includes(row.id)).map(row => row.id))
      expect([...judged, ...result.evaluation.unscoredIds].sort()).toEqual(candidates.map(row => row.id).sort())
      return judged
    }
    const baseline = await run(false, 96)
    expect(baseline).toEqual(candidates.slice(0, 96).map(row => row.id))
    const planned = await run(true, 96)
    expect(planned.slice(0, 16)).toEqual(baseline.slice(0, 16))
    expect(planned.slice(16, 32)).toEqual(expect.arrayContaining(['south', 'correction']))
    expect(baseline.filter(id => !planned.includes(id))).toHaveLength(2)
  })

  it('fills a byte-limited page instead of halving it and leaving room for two more judgements', async () => {
    const query = 'Which mineral?'
    const candidates = Array.from({ length: 20 }, (_, i) => ({ ...first, id: MemoryId(`sample-${i}`),
      excerpt: `测量记录 ${String(i).padStart(2, '0')}：${'青石'.repeat(32)}` }))
    const run = async (count: number, maxRequestBytes: number) => {
      const provider = fake()
      const sizes: number[] = []
      provider.decide = async (request) => {
        const spec = provider.resolve(request)
        sizes.push(Buffer.byteLength(JSON.stringify(spec)))
        provider.calls.push(request)
        const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, {
          type: 'choice' as const, choice: 'drop', confidence: 0.9, probabilities: { keep: 0.1, drop: 0.9 },
        }]))
        return { kind: 'ok', spec, response: { model: 'fake-model', answers } }
      }
      const result = await selectContinuumMemory(provider, { ...activeConfig, selection: 'rank', evidenceSelection: true,
        maxRecallQuestions: count, maxRequestBytes }, { query, targets: [{ text: query, purposes: ['fact'] }],
        candidates: candidates.slice(0, count), evidencePlan: true })
      expect(result.evaluation.unscoredIds).toEqual([])
      expect(result.selectedIds).toEqual([])
      expect(Math.max(...sizes)).toBeLessThanOrEqual(maxRequestBytes)
      const pages = provider.calls.map(req => Object.keys(req.questions))
      expect(pages.flat()).toEqual(candidates.slice(0, count).map((_, i) => `m${i}`))
      return { sizes, counts: pages.map(page => page.length) }
    }
    const ten = await run(10, 131072)
    const limit = ten.sizes[0]! + 128 // Allow the second page to use two-digit question keys.
    const full = await run(20, limit)
    expect(full.counts).toEqual([10, 10])
    const exact = await run(20, Math.max(...full.sizes))
    expect(exact.counts).toEqual([10, 10])

    const single = await run(1, 131072)
    const normal = await run(16, 131072)
    const mixedLimit = normal.sizes[0]! + 128
    candidates[0]!.excerpt += 'x'.repeat(mixedLimit - single.sizes[0]!)
    const mixed = await run(17, mixedLimit)
    expect(mixed.sizes[0]).toBe(mixedLimit)
    expect(mixed.counts).toEqual([1, 16])
  })

  it('retains all 129 explicit keeps when the caller allows 129 references', async () => {
    const provider = fake()
    const candidates = Array.from({ length: 129 }, (_, i) => ({ ...first, id: MemoryId(`row-${i}`) }))
    provider.decide = async (request) => {
      provider.calls.push(request)
      return { kind: 'ok', spec: provider.resolve(request), response: { model: 'fake-model',
        answers: Object.fromEntries(Object.keys(request.questions).map(key => [key, key.startsWith('m')
          ? { type: 'choice' as const, choice: 'keep', confidence: 0.8, probabilities: { keep: 0.8, drop: 0.2 } }
          : { type: 'noul' as const, noul: 0 }])) } }
    }
    const result = await selectContinuumMemory(provider, { ...activeConfig, selection: 'rank', evidenceSelection: true,
      maxRecallQuestions: 160 }, { query: 'Which facts?', targets: [{ text: 'Which facts?', purposes: ['fact'] }],
      candidates, retentionLimit: 129 })
    expect(result.selectedIds).toEqual(candidates.map(candidate => candidate.id))
    expect(result.evaluation.unscoredIds).toEqual([])
    expect(result.evaluation.annotations?.map(row => row.kind)).not.toContain('delivery-incomplete')
  })

  it('stops keep/drop batches at the retention allowance and reports unjudged rows', async () => {
    const provider = fake()
    const candidates = Array.from({ length: 150 }, (_, i) => ({ ...first, id: MemoryId(`row-${i}`) }))
    provider.decide = async (request) => {
      provider.calls.push(request)
      return { kind: 'ok', spec: provider.resolve(request), response: { model: 'fake-model',
        answers: Object.fromEntries(Object.keys(request.questions).map(key => [key, key.startsWith('m')
          ? { type: 'choice' as const, choice: 'keep', confidence: 0.8, probabilities: { keep: 0.8, drop: 0.2 } }
          : { type: 'noul' as const, noul: 0 }])) } }
    }
    const result = await selectContinuumMemory(provider, { ...activeConfig, selection: 'rank', evidenceSelection: true,
      maxRecallQuestions: 200 }, { query: 'Which facts?', targets: [{ text: 'Which facts?', purposes: ['fact'] }],
      candidates, retentionLimit: 129 })
    expect(provider.calls.flatMap(call => Object.keys(call.questions)).filter(key => /^m\d+$/u.test(key)))
      .toEqual(candidates.slice(0, 129).map((_, i) => `m${i}`))
    expect(result.selectedIds).toEqual(candidates.slice(0, 129).map(candidate => candidate.id))
    expect(result.evaluation.unscoredIds).toEqual(candidates.slice(129).map(candidate => candidate.id))
    expect(result.evaluation.annotations).toContainEqual({ target: 0, kind: 'range-incomplete', ids: [] })
  })

  it('bounds the authorized retention count by the remaining question budget', async () => {
    const provider = fake()
    provider.decide = async (request) => {
      provider.calls.push(request)
      return { kind: 'ok', spec: provider.resolve(request), response: { model: 'fake-model',
        answers: Object.fromEntries(Object.keys(request.questions).map(key => [key,
          { type: 'choice' as const, choice: 'keep', confidence: 0.8, probabilities: { keep: 0.8, drop: 0.2 } }])) } }
    }
    const candidates = [first, second, { ...first, id: MemoryId('c') }]
    const result = await selectContinuumMemory(provider, { ...activeConfig, selection: 'rank', evidenceSelection: true,
      maxRecallQuestions: 2 }, { query: 'Which facts?', targets: [{ text: 'Which facts?', purposes: ['fact'] }],
      candidates, retentionLimit: 129 })
    expect(result.selectedIds).toEqual(['a', 'b'])
    expect(result.evaluation.unscoredIds).toEqual(['c'])
    expect(provider.calls.flatMap(call => Object.keys(call.questions))).toEqual(['m0', 'm1'])
  })

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity])('rejects invalid retention allowance %s', async (retentionLimit) => {
    await expect(selectContinuumMemory(fake(), activeConfig, { ...input, retentionLimit })).rejects.toThrow('retentionLimit must be a positive safe integer')
  })

  it('does not assign a retained record to every collection or reorder it by membership', async () => {
    const goals = ['How many trips?', 'How many jobs?']
    const result = await selectContinuumMemory({ ...fake(), decide: async (request) => {
      const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, key.startsWith('m')
        ? { type: 'choice' as const, choice: 'keep', confidence: 0.6, probabilities: { keep: 0.6, drop: 0.4 } }
        : { type: 'noul' as const, noul: ['q0_member0', 'q1_member1'].includes(key) ? 1 : key === 'q1_member0' ? 0.5 : 0 }]))
      return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers } }
    } }, { ...activeConfig, selection: 'rank', evidenceSelection: true }, {
      query: goals.join(' '), targets: goals.map(text => ({ text, purposes: ['collection'] })),
      candidates: [{ ...first, excerpt: 'I travelled to Devon.' }, { ...second, excerpt: 'I started a new job.' }],
    })
    expect(result.selectedIds).toEqual(['a', 'b'])
    expect(result.evaluation.collections).toEqual([
      { target: 0, inspected: 2, complete: true, matched: ['a'], pending: [] },
      { target: 1, inspected: 2, complete: true, matched: ['b'], pending: ['a'] },
    ])
    expect(result.evaluation.annotations).toContainEqual({ target: 1, ids: [], kind: 'membership-unresolved' })
  })

  it('binds only an explicit one-way delivery requirement between fresh keeps in the same goal', async () => {
    const query = 'Which release passed verification?'
    const candidates = [{ ...first, excerpt: 'Release 8 passed.' }, { ...second, excerpt: 'Release 8 passed on Linux only.' }]
    const policy = { ...activeConfig, selection: 'rank' as const, evidenceSelection: true }
    const targets = [{ text: query, purposes: ['fact'] }]
    const run = async (labels: string[], prior = false) => {
      const keys: string[] = []
      const result = await selectContinuumMemory({ ...fake(), decide: async (request) => {
        keys.push(...Object.keys(request.questions))
        const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, key.startsWith('m')
          ? { type: 'choice' as const, choice: 'keep', confidence: 0.6, probabilities: { keep: 0.6, drop: 0.4 } }
          : { type: 'noul' as const, noul: labels.includes(key) ? 1 : 0 }]))
        return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers } }
      } }, policy, { query, targets, candidates: prior ? candidates.slice(0, 1) : candidates,
        ...(prior ? { earlier: { targets, candidates: candidates.slice(1) } } : {}) })
      expect(result.selectedIds).toEqual(prior ? ['a'] : ['a', 'b'])
      return { keys, required: result.evaluation.annotations?.filter(row => row.kind === 'requires') }
    }
    expect((await run(['q0_premise0_1'])).required).toEqual([])
    expect((await run(['q0_premise0_1', 'q0_requires0_1'])).required).toEqual([{ target: 0, kind: 'requires', ids: ['a', 'b'] }])
    expect((await run(['q0_requires0_1', 'q0_requires1_0'])).required).toEqual([])
    expect((await run(['q0_requires0_1'], true)).keys).not.toContain('q0_requires0_1')
  })

  it('uses only complete independent role groups when a second goal cannot be fully classified', async () => {
    const targets = ['Which outlet was installed?', 'Which outlet was tested?'].map(text => ({ text, purposes: ['fact'] }))
    const asked: string[] = []
    const result = await selectContinuumMemory({ ...fake(), decide: async (request) => {
      const keys = Object.keys(request.questions)
      asked.push(...keys)
      const answers = Object.fromEntries(keys.map(key => [key, key === 'm0'
        ? { type: 'choice' as const, choice: 'keep', confidence: 0.8, probabilities: { keep: 0.8, drop: 0.2 } }
        : { type: 'noul' as const, noul: key.endsWith('_direct0') ? 1 : 0 }]))
      return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers } }
    } }, { ...activeConfig, selection: 'rank', evidenceSelection: true, maxRecallQuestions: 8 }, {
      query: targets.map(goal => goal.text).join(' '), targets, evidencePlan: true, candidates: [first],
    })
    expect(result.selectedIds).toEqual(['a'])
    expect(asked).toEqual(['m0', 'q0_direct0', 'q0_supplement0', 'q0_condition0', 'q0_counter0', 'q0_background0'])
    expect(result.evaluation.annotations).toEqual([
      { target: 0, ids: ['a'], kind: 'direct' }, { target: 1, ids: [], kind: 'classification-incomplete' },
    ])
  })

  it('reports a background-only goal without treating partial, conflicting or unjudged evidence as absent', async () => {
    const query = 'What was shipped? Which release did it replace?'
    const targets = [{ text: 'What was shipped?', purposes: ['fact'] }, { text: 'Which release did it replace?', purposes: ['time'] }]
    const run = async (label: string, budget = 64) => selectContinuumMemory({ ...fake(), decide: async (request) => {
      const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, key === 'm0'
        ? { type: 'choice' as const, choice: 'keep', confidence: 0.55, probabilities: { keep: 0.55, drop: 0.45 } }
        : { type: 'noul' as const, noul: key === 'q0_direct0' || key === label ? 1 : 0 }]))
      return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers } }
    } }, { ...activeConfig, selection: 'rank', evidenceSelection: true, maxRecallQuestions: budget },
    { query, targets, candidates: [{ ...first, excerpt: 'We shipped the stable release.' }] })
    const gap = { target: 1, kind: 'no-supporting-evidence', ids: [] }
    const result = await run('q1_background0')
    expect(result.selectedIds).toEqual(['a'])
    expect(result.evaluation.annotations).toContainEqual(gap)
    for (const label of ['q1_supplement0', 'q1_counter0', 'q1_condition0', '']) {
      expect((await run(label)).evaluation.annotations).not.toContainEqual(gap)
    }
    const incomplete = await run('q1_background0', 1)
    expect(incomplete.evaluation.annotations).not.toContainEqual(gap)
    expect(incomplete.evaluation.annotations).toContainEqual({ target: 1, kind: 'classification-incomplete', ids: [] })
  })

  it('asks for complementary evidence on the active goals and keeps a linked statement clock separate from its effective time', async () => {
    const query = 'Which policy applied when the process moved?'
    const provider = fake()
    const result = await selectContinuumMemory({ ...provider, decide: async (request) => {
      provider.calls.push(request)
      const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key,
        { type: 'choice' as const, choice: 'drop', confidence: 0.8, probabilities: { keep: 0.2, drop: 0.8 } }]))
      return { kind: 'ok', spec: provider.resolve(request), response: { model: 'fake-model', answers } }
    } }, { ...activeConfig, selection: 'rank', evidenceSelection: true }, {
      query, targets: [{ text: query, purposes: ['time', 'compare'] }], candidates: [
        { ...first, role: 'user', excerpt: 'The move finished today.', date: '2031-03-04',
          linked: [{ id: 'b', kind: 'update', newer: true }] },
        { ...second, role: 'assistant', excerpt: 'A new rule might start tomorrow.', date: '2031-03-02' },
      ],
    })
    const rule = provider.calls[0]!.questions.m0!.instructions
    expect(rule).toContain('today=2031-03-04')
    expect(rule).toContain('tomorrow=2031-03-03')
    expect(rule).toContain('assistant (statement: 2031-03-02)')
    expect(rule).toContain('one endpoint')
    expect(rule).toContain('baseline')
    expect(provider.calls).toHaveLength(1)
    expect(result.selectedIds).toEqual([])
  })

  it('does not materialize quotations for unused label questions', () => {
    let reads = 0
    const row = { ...first, get excerpt() { reads++; return 'Violet ink' } }
    const labels = evidenceQuestions([row], [{ text: 'Which ink?', purposes: ['fact'] }])
    const before = reads
    expect(Object.keys(labels.questions)).toHaveLength(5)
    expect(labels.questions.q0_direct0?.instructions).toContain('Violet ink')
    expect(reads - before).toBe(1)
    expect(before).toBeLessThan(5)
  })

  it('charges durable preparation to the same recall deadline and does not send an expired page', async () => {
    const provider = fake()
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      const result = await selectContinuumMemory(provider, {
        ...activeConfig, evidenceSelection: true, selection: 'rank', recallTimeoutMs: 30_000,
      }, { ...input, targets: [{ text: input.query, purposes: ['fact'] }] }, undefined, async () => {
        now = 30_001
        return SessionSeq(4)
      })
      expect(provider.calls).toHaveLength(0)
      expect(result).toMatchObject({ failure: 'deadline', selectedIds: [], evaluation: {
        reason: 'request-budget', preparedSeq: 4, unscoredIds: ['a', 'b'],
      } })
    } finally { clock.mockRestore() }
  })

  it('stops issuing classification requests when the query deadline expires between batches', async () => {
    const candidates = Array.from({ length: 8 }, (_, i) => ({ ...first, id: MemoryId(`row-${i}`) }))
    let labels = 0
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      const result = await selectContinuumMemory({ ...fake(), decide: async (request) => {
        const classify = !!Object.keys(request.questions).find(key => key.startsWith('q'))
        if (classify) { labels++; now += 30 }
        const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, classify ? { type: 'noul' as const, noul: 0 }
          : { type: 'choice' as const, choice: 'keep', confidence: 0.8, probabilities: { keep: 0.8, drop: 0.2 } }]))
        return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers } }
      } }, { ...activeConfig, selection: 'rank', evidenceSelection: true, recallTimeoutMs: 20 }, {
        query: 'Which items?', targets: [{ text: 'Which items?', purposes: ['fact'] }], candidates,
      })
      expect(labels).toBe(1)
      expect(result.selectedIds).toEqual(candidates.map(row => row.id))
      expect(result.evaluation.annotations?.map(row => row.kind)).toContain('classification-incomplete')
    } finally { clock.mockRestore() }
  })

  it('retains completed keeps and drops separately from unjudged rows after the second transport fails', async () => {
    const candidates = Array.from({ length: 33 }, (_, i) => ({ ...first, id: MemoryId(`row-${i}`) }))
    let sent = 0
    const result = await selectContinuumMemory({ ...fake(), decide: async (request) => {
      if (++sent === 2) throw new Error('service unavailable')
      const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, {
        type: 'choice', choice: key === 'm0' ? 'keep' : 'drop', confidence: 0.95,
        probabilities: key === 'm0' ? { keep: 0.95, drop: 0.05 } : { keep: 0.05, drop: 0.95 },
      }] as const))
      return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers } }
    } }, { ...activeConfig, evidenceSelection: true, selection: 'rank' }, {
      query: 'Which items?', targets: [{ text: 'Which items?', purposes: ['fact'] }], candidates,
    })
    expect(sent).toBe(2)
    expect(result.evaluation.batches?.[0]?.response.answers.m0).toMatchObject({ choice: 'keep' })
    expect(result).toMatchObject({ outcome: 'jev', selectedIds: ['row-0'], failure: 'provider-error',
      evaluation: { reason: 'provider-error', failureStage: 'relevance' } })
    expect(result.evaluation.unscoredIds).toEqual(candidates.slice(16).map(row => row.id))
    expect(result.evaluation.rankedIds).toEqual(['row-0'])
    expect(result.evaluation.annotations).toContainEqual({ target: 0, ids: [], kind: 'range-incomplete' })
  })

  it.each([64, 128])('ranks %i candidates once across all prepared requests', async (count) => {
    const provider = fake(Array.from({ length: 16 }, () => 0.1))
    const candidates = Array.from({ length: count }, (_, i) => ({ ...first, id: MemoryId(`item-${i}`) }))
    const last = `m${count - 1}`
    const result = await selectContinuumMemory({ ...provider, decide: async (request) => {
      const reply = await provider.decide(request)
      if (reply.kind !== 'ok' || !Object.hasOwn(request.questions, last)) return reply
      return { ...reply, response: { ...reply.response, answers: { ...reply.response.answers, [last]: { type: 'noul', noul: 1 } } } }
    } }, { ...activeConfig, maxRerankCandidates: count, maxCandidates: 1, routeAbove: count },
    { ...input, candidates }, undefined, async () => SessionSeq(provider.calls.length + 1))
    expect(result.selectedIds).toEqual([`item-${count - 1}`])
    expect(provider.calls).toHaveLength(count / 16)
    expect(provider.calls.flatMap(call => Object.keys(call.questions))).toEqual(candidates.map((_, i) => `m${i}`))
    expect(result.evaluation.batches?.map(batch => batch.preparedSeq)).toEqual(provider.calls.slice(1).map((_, i) => i + 1))
    expect(result.evaluation.preparedSeq).toBe(count / 16)
  })

  it('uses 64 places unless a later candidate covers a missing subject, and never rescores the prefix', async () => {
    const policy = { ...activeConfig, evidenceSelection: true, routeAbove: 200, maxRerankCandidates: 128, maxCandidates: 2 }
    const rows = Array.from({ length: 130 }, (_, i) => ({ ...first, id: MemoryId(`row-${i}`), excerpt: `alpha ${i}` }))
    for (const missing of [false, true]) {
      const provider = fake()
      const candidates = rows.map((row, i) => missing && i === 117 ? { ...row, excerpt: 'beta' } : row)
      const result = await selectContinuumMemory(provider, policy, { query: 'compare alpha and beta', candidates })
      const keys = provider.calls.flatMap(call => Object.keys(call.questions))
      expect(keys).toHaveLength(missing ? 128 : 64)
      expect(new Set(keys).size).toBe(keys.length)
      expect(result.evaluation.unscoredIds).toHaveLength(missing ? 2 : 66)
    }
  })

  it('distinguishes current use and a future goal and proposes a premise for short replies', () => {
    const text = '每天实际用两小时，想减到半小时'
    const fields = writeQuestions([text, '其中 800 元', '好的'], 600, 'user')
    const [spans] = fields.decode(new Set(['s0_0_state', 's0_1_goal']))
    expect(spans?.map(part => text.slice(part.start, part.end))).toEqual(['每天实际用两小时，', '想减到半小时'])
    expect(fields.questions).toHaveProperty('s1_0_attribute')
    expect(fields.questions).toHaveProperty('s2_0_adoption')
  })

  it('checks the charge outside the kit against its total, never using the component as a substitute', () => {
    const rows = ['机身加镜头套装总价 13800 元', '其中镜头 800 元', '另付维修费 900 元'].map((excerpt, i) => ({
      ...first, excerpt, id: MemoryId(String(i)),
    }))
    const result = evidenceQuestions(rows, [{ text: '购买加维修合计多少？', purposes: ['collection'] }])
    expect(result.questions.q0_add0_2?.instructions).toContain('900 元')
    expect(result.questions.q0_includes0_1?.instructions).toContain('800 元')
    const labels = result.decode(new Set(['q0_add0_2', 'q0_includes0_1']))
    expect(labels).toContainEqual({ target: 0, kind: 'add', ids: ['0', '2'] })
    expect(labels).toContainEqual({ target: 0, kind: 'includes', ids: ['0', '1'] })
    const conflict = result.decode(new Set(['q0_same0_1', 'q0_includes0_1']))
    expect(conflict).toContainEqual({ target: 0, kind: 'undetermined', ids: ['0', '1'] })
  })

  it('retains a necessary component on joint evidence and labels it without changing selection', async () => {
    const provider = fake()
    const result = await selectContinuumMemory({ ...provider, decide: async (request) => {
      provider.calls.push(request)
      return { kind: 'ok', spec: provider.resolve(request), response: { model: 'fake-model',
        answers: Object.fromEntries(Object.keys(request.questions).map(key => [key, { type: 'noul',
          noul: ['m0', 'joint1', 'q0_direct0', 'q0_supplement1', 'q0_includes0_1'].includes(key) ? 1 : 0 }])) } }
    } }, { ...activeConfig, evidenceSelection: true }, {
      query: 'What did I pay for the body only?',
      targets: [{ text: 'What did I pay for the body only?', purposes: ['compare'] }],
      candidates: [{ ...first, excerpt: 'I paid $140 for body and lens.' }, { ...second, excerpt: 'Of that $40 was the lens.' }],
    })
    expect(result.selectedIds).toEqual(['a', 'b'])
    expect(provider.calls[0]!.questions.joint1?.instructions).toContain('I paid $140')
    expect(result.evaluation.annotations).toContainEqual({ target: 0, kind: 'includes', ids: ['a', 'b'] })
    expect(result.evaluation.annotations).toContainEqual({ target: 0, kind: 'supplement', ids: ['b'] })
    expect(result.evaluation.classification).toMatchObject({ kind: 'answered', response: { answers: { q0_includes0_1: { noul: 1 } } } })
  })

  it('offers every explicit derivation premise together even if the conclusion appears first', async () => {
    const query = 'What evidence did I use?'
    const linked: MemorySelectionCandidate = { ...first, excerpt: 'My conclusion.', linked: [
      { id: 'b', kind: 'derivation', newer: true }, { id: 'c', kind: 'derivation', newer: true },
    ] }
    const provider = fake([0, 1, 1, 1])
    const result = await selectContinuumMemory(provider, { ...activeConfig, evidenceSelection: true,
      maxCandidates: 3, maxRerankCandidates: 3 }, { query, targets: [{ text: query, purposes: ['fact'] }],
      candidates: [linked, { ...second, excerpt: 'First measurement.' }, { ...first, id: MemoryId('c'), excerpt: 'Second reading.' }] })
    const question = provider.calls[0]?.questions.joint0?.instructions
    expect(question).toContain('First measurement')
    expect(question).toContain('Second reading')
    expect(result.evaluation.annotations?.filter(row => row.kind === 'requires').map(row => row.ids)).toEqual([['a', 'b'], ['a', 'c']])
    expect(new Set(result.selectedIds)).toEqual(new Set(['a', 'b', 'c']))
  })

  it.each(['length', 'retelling', 'coverage'] as const)('compares complete alternatives by %s before reserving places', async (reason) => {
    const query = 'orchid deposit refund'
    const candidates: MemorySelectionCandidate[] = [
      { ...first, excerpt: reason === 'coverage' ? 'Orchid' : 'Orchid deposit',
        linked: [{ id: 'b', kind: 'derivation', newer: true },
          ...(reason === 'retelling' ? [{ id: 'b', kind: 'retelling' as const, newer: true }] : [])] },
      { ...second, excerpt: reason === 'length' ? `Refund ${'details '.repeat(20)}` : 'Refund' },
      { ...first, id: MemoryId('c'), excerpt: 'Orchid deposit', linked: [{ id: 'd', kind: 'derivation', newer: true }] },
      { ...second, id: MemoryId('d'), excerpt: 'Refund confirmed' },
    ]
    const result = await selectContinuumMemory({ ...fake(), decide: async (request) => {
      const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, { type: 'noul' as const,
        noul: ['joint0', 'joint2'].includes(key) ? 1 : ['m1', 'm3'].includes(key) ? 0.9 : 0 }]))
      return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers } }
    } }, { ...activeConfig, evidenceSelection: true, maxRerankCandidates: 4, maxCandidates: 2 }, {
      query, candidates, targets: [{ text: query, purposes: ['fact'] }],
    })
    expect(result.selectedIds).toEqual(['c', 'd'])
    expect(result.evaluation.annotations).toContainEqual({ target: 0, kind: 'requires', ids: ['c', 'd'] })
  })

  it('does not strand a joint-only quote without its qualified premise when the last place is scarce', async () => {
    const query = 'Compare prices'
    const result = await selectContinuumMemory({ ...fake(), decide: async (request) => {
      const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, { type: 'noul' as const,
        noul: key === 'joint1' ? 1 : key === 'm0' ? 0.85 : 0 }]))
      return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers } }
    } }, { ...activeConfig, evidenceSelection: true, maxRerankCandidates: 2, maxCandidates: 1 },
    { ...input, query, targets: [{ text: query, purposes: ['compare'] }] })
    expect(result.selectedIds).toEqual(['a'])
    expect(result.evaluation.annotations?.map(row => row.kind)).toContain('delivery-incomplete')
  })

  it('keeps a bounded prefix when the remaining budget cannot cover all candidates', async () => {
    const provider = fake([1, 1])
    const result = await selectContinuumMemory(provider, { ...activeConfig, maxRecallQuestions: 2, evidenceSelection: true },
      { ...input, query: 'Compare', targets: [{ text: 'Compare', purposes: ['compare'] }] })
    expect(result.selectedIds).toContain('a')
    expect(provider.calls.flatMap(call => Object.keys(call.questions)).length).toBeLessThanOrEqual(2)
    expect(result.evaluation.annotations?.some(row => row.kind.endsWith('incomplete'))).toBe(true)
  })

  it('checks a collection beyond the logical page and marks unresolved membership separately', async () => {
    const provider = fake()
    const candidates = Array.from({ length: 150 }, (_, i) => ({ ...first, score: 0, id: MemoryId(`source-${i}`) }))
    const result = await selectContinuumMemory({ ...provider, decide: async (request) => {
      provider.calls.push(request)
      return { kind: 'ok', spec: provider.resolve(request), response: { model: 'fake-model',
        answers: Object.fromEntries(Object.keys(request.questions).map(key => [key, { type: 'noul',
          noul: key === 'm149' ? 1 : key === 'm100' ? 0.5 : 0 }])) } }
    } }, { ...activeConfig, evidenceSelection: true, maxRerankCandidates: 128, maxCandidates: 2 }, {
      query: 'How many trips?', candidates, targets: [{ text: 'How many trips?', purposes: ['collection'] }],
    })
    expect(result.selectedIds).toEqual(['source-149'])
    expect(provider.calls.flatMap(call => Object.keys(call.questions)).filter(key => /^m\d+$/u.test(key))).toEqual(candidates.map((_, i) => `m${i}`))
    expect(result.evaluation.collections).toEqual([{ target: 0, inspected: 150, complete: true, matched: ['source-149'], pending: ['source-100'] }])
    expect(result.evaluation.annotations).toContainEqual({ target: 0, kind: 'membership-unresolved', ids: [] })
  })

  it('checks paraphrases across pages and never certifies an unchecked identity', async () => {
    const candidates = Array.from({ length: 18 }, (_, i) => ({ ...first, id: MemoryId(`item-${i}`),
      excerpt: i === 0 ? 'I attended the Red Echo fair on May 1.' : i === 17 ? 'May 1: that same Red Echo fair was fun.' : `other ${i}` }))
    const query = 'How many fairs did I attend?'
    const run = (maxRecallQuestions: number) => selectContinuumMemory({ ...fake(), decide: async (request) => {
      const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, { type: 'noul' as const,
        noul: ['m0', 'm17', 'same0_0_17'].includes(key) ? 1 : 0 }]))
      return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers } }
    } }, { ...activeConfig, maxRecallQuestions, evidenceSelection: true, maxRerankCandidates: 16, maxCandidates: 2 },
    { query, candidates, targets: [{ text: query, purposes: ['collection'] }] })
    const resolved = await run(80)
    expect(resolved.evaluation.collections?.[0]?.matched).toEqual(['item-0'])
    expect(resolved.selectedIds).toEqual(['item-0'])
    const partial = await run(18)
    expect(partial.evaluation.collections?.[0]?.pending).toContain('item-17')
    expect(partial.evaluation.annotations?.map(row => row.kind)).toContain('membership-unresolved')
  })

  it.each([
    ['2026-05-31', ['old', 'other']],
    ['2026-06-01', ['other', 'new']],
    ['2026-06-30', ['other', 'new']],
    ['2026-07-01', ['old', 'other']],
  ] as const)('checks all RiverFest namesakes and applies only the value effective on %s', async (date, expected) => {
    const query = `Current Date: ${date}\nHow much in total for passes as of ${date}?`
    const candidates = [
      { ...first, id: MemoryId('old'), excerpt: 'RiverFest in Leeds costs $80.' },
      { ...first, id: MemoryId('other'), excerpt: 'River Fest in York costs $40.' },
      { ...first, id: MemoryId('new'), excerpt: 'River Fest in Leeds: updated to $60 effective 2026-06-01 through 2026-06-30.' },
    ]
    const keys: string[] = []
    const result = await selectContinuumMemory({ ...fake(), decide: async (request) => {
      keys.push(...Object.keys(request.questions))
      const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, { type: 'noul' as const,
        noul: ['m0', 'm1', 'm2', 'same0_0_2', 'replace0_0_2'].includes(key) ? 1 : 0 }]))
      return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers } }
    } }, { ...activeConfig, evidenceSelection: true }, { query, candidates, targets: [{ text: query, purposes: ['collection'] }] })
    expect(keys).toContain('same0_0_2')
    expect(keys).toContain('same0_1_2')
    expect(result.evaluation.collections?.[0]?.matched).toEqual(expected)
    expect(result.selectedIds).toEqual(expected)
  })

  it('asks Jev to distinguish inverted titles and remakes without treating the title as proof', async () => {
    const query = 'How many distinct films did I watch?'
    const candidates = ['I watched The Fugitive.', 'Watched Fugitive, The (1993).', 'I watched The Fugitive (1947).']
      .map((excerpt, i) => ({ ...first, excerpt, id: MemoryId(`film-${i}`) }))
    const result = await selectContinuumMemory({ ...fake(), decide: async (request) => {
      const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, { type: 'noul' as const,
        noul: ['m0', 'm1', 'm2', 'same0_0_1'].includes(key) ? 1 : 0 }]))
      return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers } }
    } }, { ...activeConfig, evidenceSelection: true }, { query, candidates, targets: [{ text: query, purposes: ['collection'] }] })
    expect(result.evaluation.collections?.[0]?.matched).toEqual(['film-0', 'film-2'])
  })

  it('keeps question-relative months separate from statement-relative days across leap years', async () => {
    const provider = fake([1])
    const query = 'Current Date: 2024-03-10\nHow much did I pay last month?'
    const row = { ...first, role: 'user' as const, date: '2024-03-01T08:00', excerpt: 'I paid $32 yesterday.' }
    await selectContinuumMemory(provider, { ...activeConfig, evidenceSelection: true }, {
      query, candidates: [row], targets: [{ text: 'How much did I pay last month?', purposes: ['collection'] }],
    })
    const details = provider.calls[0]?.questions.m0?.instructions
    expect(details).toContain('2024-02-01..2024-02-29')
    expect(details).toContain('yesterday=2024-02-29')
    expect(details).not.toContain('yesterday=2024-03-09')
    expect(details).toContain('I paid $32 yesterday.')
    const unknown = fake([1])
    await selectContinuumMemory(unknown, { ...activeConfig, evidenceSelection: true }, {
      query, candidates: [{ ...row, date: '2024-02-31' }], targets: [{ text: query, purposes: ['collection'] }],
    })
    expect(unknown.calls[0]?.questions.m0?.instructions).not.toContain('yesterday=2024-')
  })

  it('applies a scoped later correction without collapsing a different occurrence of the same name', async () => {
    const query = 'What is my total admission cost?'
    const candidates = Array.from({ length: 19 }, (_, i) => ({ ...first, id: MemoryId(`e${i}`), role: 'user' as const,
      excerpt: i === 0 ? 'I paid $80 for RiverFest in Leeds.' : i === 17 ? 'Correction: River Fest in Leeds was $60, not $80.'
        : i === 18 ? 'I paid $80 for RiverFest in York.' : `noise ${i}` }))
    const keys: string[] = []
    const result = await selectContinuumMemory({ ...fake(), decide: async (request) => {
      keys.push(...Object.keys(request.questions))
      const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, { type: 'noul' as const,
        noul: ['m0', 'm17', 'm18', 'same0_0_17', 'replace0_0_17'].includes(key) ? 1 : 0 }]))
      return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers } }
    } }, { ...activeConfig, evidenceSelection: true, maxRerankCandidates: 16, maxCandidates: 2 }, {
      query, candidates, targets: [{ text: query, purposes: ['collection'] }],
    })
    expect(keys).toContain('replace0_0_17')
    expect(keys.filter(key => key === 'm0')).toHaveLength(1)
    expect(result.evaluation.collections?.[0]?.matched).toEqual(['e17', 'e18'])
    expect(result.selectedIds).toEqual(['e17', 'e18'])
  })

  it('reserves a place for each goal and binds cross-page repeats to the same unit', async () => {
    const candidates = Array.from({ length: 19 }, (_, i) => ({ ...first, id: MemoryId(`row-${i}`), score: 0,
      excerpt: i === 18 ? 'Nia works locally.' : i === 0 || i === 17 ? 'Orchid ran four days.' : 'No data.' }))
    const result = await selectContinuumMemory({ ...fake(), decide: async (request) => {
      const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, { type: 'noul' as const,
        noul: ['m0', 'm17', 'goal1_m18', 'same0_0_17'].includes(key) ? 1 : 0 }]))
      return { kind: 'ok', spec: fake().resolve(request), response: { model: 'fake-model', answers } }
    } }, { ...activeConfig, evidenceSelection: true, maxRerankCandidates: 16, maxCandidates: 2 }, {
      query: 'How many events? How many employees?', candidates,
      targets: [{ text: 'How many events?', purposes: ['collection'] }, { text: 'How many employees?', purposes: ['collection'] }],
    })
    expect(result.selectedIds).toEqual(['row-0', 'row-18'])
    expect(result.evaluation.collections?.[0]?.matched).toEqual(['row-0'])
    expect(result.evaluation.collections?.[1]?.matched).toEqual(['row-18'])
    expect(result.evaluation.annotations).not.toContainEqual({ target: 0, ids: [], kind: 'delivery-incomplete' })
  })

  it('only defers a verified retelling while its source is available and the user is not asking for the quote', async () => {
    const provider = fake([1, 1, 1])
    const copy: MemorySelectionCandidate = { ...first, id: MemoryId('copy'), linked: [{ id: first.id, kind: 'retelling', newer: true }] }
    const offer = (query: string, candidates: MemorySelectionCandidate[]) =>
      selectContinuumMemory(provider, { ...activeConfig, evidenceSelection: true, maxCandidates: 2, maxRerankCandidates: 3 },
        { query, candidates, targets: [{ text: query, purposes: [query === 'exact words' ? 'quote' : 'fact'] }] })
    expect((await offer('latest state', [copy, second, first])).evaluation.rankedIds).toEqual(['b', 'a', 'copy'])
    expect((await offer('exact words', [copy, second, first])).evaluation.rankedIds).toEqual(['copy', 'b', 'a'])
    expect((await offer('latest state', [copy, second])).evaluation.rankedIds).toEqual(['copy', 'b'])
  })

  it('keeps baseline positions in the advice when relevance scores tie', async () => {
    expect((await selectContinuumMemory(fake([0.5, 0.5]), config, input)).evaluation.rankedIds).toEqual(['a', 'b'])
  })

  it('does not backfill unscored lexical matches in threshold mode', async () => {
    const provider = fake([0.9, ...Array.from({ length: 15 }, () => 0.1)])
    const candidates = Array.from({ length: 17 }, (_, index) => ({ ...first, id: MemoryId(`m-${index}`) }))
    const result = await selectContinuumMemory(provider, { ...activeConfig, routeAbove: 17 }, { ...input, candidates })
    expect(result.selectedIds).toEqual(['m-0'])
    expect(result.evaluation.unscoredIds).toEqual(['m-16'])
    expect(provider.calls).toHaveLength(1)
  })

  it.each([
    { mode: 'local-only' as const },
    { mode: 'controlled' as const, approvedRemoteIds: ['other'], approvedRemoteDataClasses: ['workspace' as const] },
    { mode: 'controlled' as const, approvedRemoteIds: ['fake'], approvedRemoteDataClasses: ['public' as const] },
    { mode: 'cloud-approved' as const, approvedRemoteIds: ['fake'], approvedRemoteDataClasses: ['workspace' as const], cloudApproval: false },
  ])('refuses outbound requests under policy %j', async (privacyPolicy) => {
    const provider = fake()
    const result = await selectContinuumMemory(provider, { ...config, privacyPolicy }, input)
    expect(result).toMatchObject({ failure: 'privacy-denied', selectedIds: ['a', 'b'], evaluation: { request: null } })
    expect(provider.calls).toEqual([])
  })

  it('admits a provider that declares local execution under a local-only policy', async () => {
    const provider = fake([0, 1])
    const local: ContinuumJev = { ...provider,
      providerInfo: id => ({ id: id ?? 'fake', model: 'fake-model', endpoint: 'http://127.0.0.1:1', executionDomain: 'local' }) }
    const result = await selectContinuumMemory(local, { ...activeConfig, privacyPolicy: { mode: 'local-only' } }, input)
    expect(result).toMatchObject({ selectedIds: ['b'], evaluation: { reason: 'ranked' } })
    expect(provider.calls).toHaveLength(1)
    const network: ContinuumJev = { ...provider,
      providerInfo: id => ({ id: id ?? 'fake', model: 'fake-model', endpoint: 'http://gateway', executionDomain: 'network' }) }
    expect(await selectContinuumMemory(network, { ...config, privacyPolicy: { mode: 'local-only' } }, input)).toMatchObject({ failure: 'privacy-denied' })
    expect(provider.calls).toHaveLength(1)
  })

  it.each([null, [], ['secret']] as const)('denies unknown or unapproved session classification %j', async (sessionDataClasses) => {
    const provider = fake()
    expect(await selectContinuumMemory(provider, { ...config, sessionDataClasses }, input)).toMatchObject({ failure: 'privacy-denied' })
    expect(provider.calls).toEqual([])
  })

  it('propagates cancellation promptly even when the provider never settles', async () => {
    const abort = new AbortController()
    const provider: ContinuumJev = { ...fake(), decide: () => {
      abort.abort(new Error('stop now'))
      return new Promise(() => {})
    } }
    await expect(selectContinuumMemory(provider, activeConfig, input, abort.signal)).rejects.toThrow('stop now')
  })

  it('does not dispatch a prepared request invalidated at its durable checkpoint', async () => {
    const provider = fake()
    let current = true
    const result = await selectContinuumMemory(provider, config, { ...input, isCurrent: () => current }, undefined, async () => {
      current = false
      return SessionSeq(3)
    })
    expect(result).toMatchObject({ failure: 'invalidated', selectedIds: ['a', 'b'], evaluation: { preparedSeq: 3 } })
    expect(provider.calls).toEqual([])
  })

  it('shrinks oversized active requests before preparation and stops at the first missing answer', async () => {
    const candidates = Array.from({ length: 4 }, (_, i) => ({ ...first, id: MemoryId(`row-${i}`), excerpt: '单价'.repeat(200) }))
    const provider = fake([1])
    const prepared: string[][] = []
    const result = await selectContinuumMemory({ ...provider, decide: async (request) => {
      const reply = await provider.decide(request)
      if (provider.calls.length !== 2 || reply.kind !== 'ok') return reply
      return { ...reply, response: { ...reply.response, answers: {} } }
    } }, { ...activeConfig, maxRequestBytes: 2300 }, { ...input, candidates }, undefined, async (pending) => {
      prepared.push(Object.keys(pending.evaluation.request!.questions))
      return SessionSeq(prepared.length)
    })
    expect(prepared).toEqual([['m0'], ['m1']])
    expect(provider.calls).toHaveLength(2)
    expect(result).toMatchObject({ selectedIds: [], failure: 'invalid-response', evaluation: {
      batches: [{ preparedSeq: 1, response: { answers: { m0: { noul: 1 } } } }], preparedSeq: 2,
    } })
  })

  it('counts the complete resolved request at its exact byte limit', async () => {
    const provider = fake()
    await selectContinuumMemory(provider, config, input)
    const bytes = Buffer.byteLength(JSON.stringify(provider.calls[0]))
    const exact = await selectContinuumMemory(provider, { ...config, maxRequestBytes: bytes }, input)
    expect(exact.outcome).toBe('jev')
    const blocked = await selectContinuumMemory(provider, { ...config, maxRequestBytes: bytes - 1 }, input)
    expect(blocked).toMatchObject({ failure: 'request-budget', selectedIds: ['a', 'b'], evaluation: { request: null } })
    expect(provider.calls).toHaveLength(2)
  })

  it('keeps all candidates on provider failure or a missing question answer', async () => {
    const provider = fake()
    const unknown: ContinuumJev = { ...provider, decide: async request => ({ kind: 'unknown', spec: provider.resolve(request), failure: { code: 'rate-limited', message: 'busy' } }) }
    expect(await selectContinuumMemory(unknown, config, input)).toMatchObject({ failure: 'rate-limited', selectedIds: ['a', 'b'] })
    const throwing: ContinuumJev = { ...provider, decide: async () => { throw new Error('provider failed') } }
    expect(await selectContinuumMemory(throwing, config, input)).toMatchObject({ failure: 'provider-error', selectedIds: ['a', 'b'] })
    const incomplete: ContinuumJev = { ...provider, decide: async request => ({ kind: 'ok', spec: provider.resolve(request), response: { model: 'fake', answers: {} } }) }
    expect(await selectContinuumMemory(incomplete, config, input)).toMatchObject({ failure: 'invalid-response', selectedIds: ['a', 'b'] })
  })

  it('distinguishes transient resolution failure from configuration or protocol errors', async () => {
    const provider = fake()
    const failing: ContinuumJev = { ...provider, resolve: () => { throw new Error('resolver unavailable') } }
    expect(await selectContinuumMemory(failing, config, input)).toMatchObject({ failure: 'resolve-error', selectedIds: ['a', 'b'] })
    for (const error of [new JevConfigurationError('missing endpoint'), new JevProtocolError('invalid request')]) {
      await expect(selectContinuumMemory({ ...provider, resolve: () => { throw error } }, config, input)).rejects.toBe(error)
    }
  })

  it('selects nothing in active mode when Reflex is turned off in settings', async () => {
    const provider = fake()
    const off = new JevDisabledError('Reflex is turned off in settings')
    for (const disabled of [{ ...provider, resolve: () => { throw off } }, { ...provider, decide: () => Promise.reject(off) }]) {
      expect(await selectContinuumMemory(disabled, activeConfig, input))
        .toMatchObject({ outcome: 'baseline', selectedIds: [], evaluation: { reason: 'provider-unavailable' } })
      expect(await selectContinuumMemory(disabled, config, input))
        .toMatchObject({ outcome: 'baseline', selectedIds: ['a', 'b'], evaluation: { reason: 'provider-unavailable' } })
    }
  })

  it('returns the full baseline after the batch deadline', async () => {
    const provider: ContinuumJev = { ...fake(), decide: () => new Promise(() => {}) }
    expect(await selectContinuumMemory(provider, { ...config, timeoutMs: 5 }, input)).toMatchObject({ failure: 'timeout', selectedIds: ['a', 'b'] })
  })

  it('propagates cancellation before dispatch and after a provider ignores cancellation', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled before'))
    await expect(selectContinuumMemory(fake(), config, input, controller.signal)).rejects.toThrow('cancelled before')
    const late = new AbortController()
    const provider = fake()
    const ignoring: ContinuumJev = { ...provider, decide: async (request) => {
      late.abort(new Error('cancelled during'))
      return provider.decide(request)
    } }
    await expect(selectContinuumMemory(ignoring, config, input, late.signal)).rejects.toThrow('cancelled during')
  })

  it('waits for the prepared receipt checkpoint and links the settled receipt to it', async () => {
    const provider = fake()
    let prepared = false
    const wrapped: ContinuumJev = { ...provider, decide: async (request, signal) => {
      expect(prepared).toBe(true)
      return provider.decide(request, signal)
    } }
    const result = await selectContinuumMemory(wrapped, config, input, undefined, async (receipt) => {
      expect(provider.calls).toEqual([])
      expect(receipt).toMatchObject({ outcome: 'unknown', evaluation: { phase: 'prepared', reason: 'prepared' } })
      expect(receipt.evaluation.request).toMatchObject({ providerId: 'fake', effort: 'high' })
      prepared = true
      return SessionSeq(12)
    })
    expect(result.evaluation.preparedSeq).toBe(12)
  })

  it('does not dispatch without checkpoint durability or when cancelled during preparation', async () => {
    const provider = fake()
    const unavailable = await selectContinuumMemory(provider, config, input, undefined, async () => undefined)
    expect(unavailable).toMatchObject({ failure: 'persistence-unavailable', selectedIds: ['a', 'b'] })
    const abort = new AbortController()
    await expect(selectContinuumMemory(provider, config, input, abort.signal, async () => {
      abort.abort(new Error('cancelled preparing'))
      return SessionSeq(1)
    })).rejects.toThrow('cancelled preparing')
    expect(provider.calls).toEqual([])
  })

  it('returns an empty active selection and preserves shadow fallback when Jev is not mounted', async () => {
    expect(await selectContinuumMemory(undefined, activeConfig, input)).toMatchObject({
      outcome: 'baseline', failure: 'provider-unavailable', selectedIds: [], evaluation: { reason: 'provider-unavailable' },
    })
    expect(await selectContinuumMemory(undefined, config, input)).toMatchObject({ outcome: 'baseline', selectedIds: ['a', 'b'] })
  })

  it.each([{ minConfidence: 0.8 }, { maxSelections: 1 }])('rejects legacy single-choice config %j', async (legacy) => {
    await expect(selectContinuumMemory(fake(), { ...config, ...legacy }, input)).rejects.toThrow('remove legacy')
  })

  it.each([{ timeoutMs: 0 }, { timeoutMs: 2 ** 31 }, { maxRequestBytes: 0 }])('rejects invalid limits %j', async (limits) => {
    await expect(selectContinuumMemory(fake(), { ...config, ...limits }, input)).rejects.toThrow('must be a positive')
  })

  it('reads historical receipts and records new evaluations without invoking Jev during replay', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('continuum-receipt'))
    expect(latestContinuumMemoryDecision(session.snapshotEvents())).toBeUndefined()
    session.append('continuum/memory-decision', { version: 1, mode: 'active', selectedIds: [first.id], baselineIds: [first.id], outcome: 'jev', confidence: 0.95 })
    expect(latestContinuumMemoryDecision(session.snapshotEvents())?.confidence).toBe(0.95)
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'next user input' }] }), { surfaceOp: 'append' })
    expect(latestContinuumMemoryDecision(session.snapshotEvents())?.confidence).toBe(0.95)
    const provider = fake()
    const result = await selectContinuumMemory(provider, config, input)
    const event = recordContinuumMemoryDecision(session, result)
    expect(latestContinuumMemoryDecision(session.snapshotEvents())).toEqual(event.data)
    expect(event.data.evaluation?.response).toEqual(result.evaluation.response)
    expect(provider.calls).toHaveLength(1)
  })

  it.each(['direction', 'ranking', 'classification', 'transport'] as const)(
    'keeps a failed %s isolated without replaying the request or bypassing service refusal', async (stage) => {
      const h = await budgetFixture(12, 'active', 32768, 'local', {
        recallTimeoutMs: 30000, recallClock: 'active-time', maxRecallQuestions: 128,
        recallPacing: { initialMs: 10000, refillMs: 3000, minimumMs: 1000 },
      })
      const decide = vi.spyOn(h.ctx.get('jev')!, 'decide').mockImplementation(async (request) => {
        const spec = h.provider.resolve(request)
        if (stage === 'classification' && request.questions.m0) return fake([0.95, 0.1]).decide(request)
        return { kind: 'unknown', spec, failure: { code: stage === 'transport' ? 'transport' : 'timeout', message: 'fixture' } }
      })
      const begin = () => h.selector.beginRecall!(h.agent, 1)
      const direct = () => h.selector.direct!(h.agent, h.auth.query, 'next', h.auth.current, h.signal)
      const close = begin()
      if (stage === 'ranking' || stage === 'classification') {
        const result = await h.selector.select(h.agent, { ...input, targets: [{ text: input.query, purposes: ['fact'] }] }, h.signal)
        if (stage === 'classification') {
          expect(result.selectedIds).toEqual(['a'])
          expect(result.evaluation?.classification).toMatchObject({ kind: 'fallback', reason: 'provider-error' })
        } else expect(result.failure).toBe('timeout')
      } else expect(await direct()).toBeUndefined()
      const count = decide.mock.calls.length
      expect(await direct()).toBeUndefined()
      expect(decide).toHaveBeenCalledTimes(count)
      close()
      h.agent.session.append('step/end', { turn: 1, step: 1 })
      decide.mockRestore()
      const finish = begin()
      const next = await direct()
      if (stage === 'transport') expect(next).toBeUndefined()
      else expect(next?.length).toBeGreaterThan(0)
      finish()
    },
  )

  it('does not postpone an affordable short read before the first exhausted interval', async () => {
    const h = await budgetFixture(12, 'active', 32768, 'local', {
      recallTimeoutMs: 360000, recallClock: 'active-time', maxRecallQuestions: 4096,
      recallPacing: { initialMs: 45000, refillMs: 600, minimumMs: 12000 },
    })
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    try {
      const first = h.selector.beginRecall!(h.agent, 1)
      clock.mockReturnValue(30000)
      expect(first()).toBe(15000)
      h.agent.session.append('step/end', { turn: 1, step: 1 })
      const second = h.selector.beginRecall!(h.agent, 1)
      expect(await h.selector.direct!(h.agent, h.auth.query, 'second', h.auth.current, h.signal)).toBeDefined()
      second()
    } finally { clock.mockRestore() }
  })

  it('saves enough credit after starvation and still permits short reads after recovery', async () => {
    const h = await budgetFixture(12, 'active', 32768, 'local', {
      recallTimeoutMs: 360000, recallClock: 'active-time', maxRecallQuestions: 4096,
      recallPacing: { initialMs: 45000, refillMs: 600, minimumMs: 12000 },
    })
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const read = () => h.selector.beginRecall!(h.agent, 1)
    const step = (n: number) => h.agent.session.append('step/end', { turn: 1, step: n })
    const direct = () => h.selector.direct!(h.agent, h.auth.query, 'sample', h.auth.current, h.signal)
    try {
      const first = read()
      clock.mockReturnValue(45000)
      expect(first()).toBe(0)
      for (let n = 1; n <= 20; n++) step(n)
      const early = read()
      expect(await direct()).toBeUndefined()
      expect(h.provider.calls).toHaveLength(0)
      expect(early()).toBe(12000)
      for (let n = 21; n <= 75; n++) step(n)
      const full = read()
      expect(await direct()).toBeDefined()
      clock.mockReturnValue(75000)
      expect(full()).toBe(15000)
      step(76)
      const low = read()
      expect(await direct()).toBeUndefined()
      low()
      for (let n = 77; n <= 105; n++) step(n)
      const next = read()
      expect(await direct()).toBeDefined()
      clock.mockReturnValue(76000)
      expect(next()).toBe(32000)
      step(106)
      const short = read()
      expect(await direct()).toBeDefined()
      short()
    } finally { clock.mockRestore() }
  })

  it('paces active reads across completed steps without granting another turn budget', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ContinuumJevPlugin, { ...activeConfig, recallTimeoutMs: 100, recallClock: 'active-time',
      maxRecallQuestions: 64, recallPacing: { initialMs: 40, refillMs: 20, minimumMs: 20 } })
    const session = ctx.sessions.create(SessionId('paced'))
    const agent = { session } as Agent
    const selector = ctx.get('continuumMemorySelector')!
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const read = () => selector.beginRecall!(agent, 1)
    const step = (n: number) => session.append('step/end', { turn: 1, step: n })
    try {
      session.append('turn/start', { turn: 1 })
      const finish = read()
      clock.mockReturnValue(40)
      expect(finish()).toBe(0)
      expect(read()()).toBe(0)
      step(1)
      expect(read()()).toBe(20)
      step(1)
      expect(read()()).toBe(20)
      for (let n = 2; n <= 500; n++) step(n)
      expect(read()()).toBe(60)
      const last = read()
      clock.mockReturnValue(100)
      expect(last()).toBe(0)
      step(501)
      expect(read()()).toBe(0)
    } finally { clock.mockRestore() }
  })

  it.each([30000, 180000])('charges only the union of read intervals against %i ms', async (recallTimeoutMs) => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(ContinuumJevPlugin, { ...activeConfig, recallTimeoutMs, recallClock: 'active-time', maxRecallQuestions: 30 })
    const session = ctx.sessions.create(SessionId('union'))
    const agent = { session } as Agent
    const selector = ctx.get('continuumMemorySelector')!
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      session.append('turn/start', { turn: 1 })
      const first = selector.beginRecall?.(agent, 1)
      now += 6000
      expect(first?.()).toBe(recallTimeoutMs - 6000)
      now += 90000
      const a = selector.beginRecall?.(agent, 1)
      const b = selector.beginRecall?.(agent, 1)
      now += 3000
      expect(a?.()).toBe(recallTimeoutMs - 9000)
      a?.()
      now += 2000
      expect(b?.()).toBe(recallTimeoutMs - 11000)
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      session.append('turn/start', { turn: 2 })
      const fresh = selector.beginRecall?.(agent, 2)
      b?.()
      expect(fresh?.()).toBe(recallTimeoutMs)
    } finally { clock.mockRestore() }
  })

  it('mounts an off profile without outbound approval and removes its selector on disposal', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const fiber = ctx.plugin(ContinuumJevPlugin, { mode: 'off' })
    await fiber
    const session = ctx.sessions.create(SessionId('continuum-off'))
    const selector = ctx.get('continuumMemorySelector')!
    const result = await selector.select({ session } as Agent, input, new AbortController().signal)
    expect(result.selectedIds).toEqual(['a', 'b'])
    expect(latestContinuumMemoryDecision(session.snapshotEvents())?.evaluation?.phase).toBe('settled')
    await fiber.dispose()
    expect(ctx.get('continuumMemorySelector')).toBeUndefined()
  })

  it('records an unknown prepared evaluation but makes no network call without a persistence backend', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const provider = fake()
    ctx.provide('jev', provider as never)
    await ctx.plugin(ContinuumJevPlugin, config)
    const session = ctx.sessions.create(SessionId('continuum-no-backend'))
    const result = await ctx.get('continuumMemorySelector')!.select({ session } as Agent, input, new AbortController().signal)
    expect(result).toMatchObject({ failure: 'persistence-unavailable', selectedIds: ['a', 'b'] })
    expect(provider.calls).toEqual([])
    const phases = session.snapshotEvents().flatMap(event => event.type === 'continuum/memory-decision' ? [event.data.evaluation?.phase] : [])
    expect(phases).toEqual(['prepared', 'settled'])
  })
})

describe('Continuum evidence decisions', () => {
  it('tells the judge when the user spoke, not when the event occurred, without changing the quote', async () => {
    const provider = fake()
    const candidates = [{ ...first, date: '2026-05-01', role: 'user' as const, excerpt: 'I paid last winter.' }, second]
    await selectContinuumMemory(provider, { ...activeConfig, evidenceSelection: true }, { ...input, candidates })
    const questions = provider.calls[0]!.questions
    expect(questions.m0?.instructions).toContain('User statement: 2026-05-01 (not the event date)')
    expect(questions.m0?.instructions).toContain('Candidate m0: «I paid last winter.»')
    expect(questions.m1?.instructions).not.toContain('2026-05-01')
    const plain = fake()
    await selectContinuumMemory(plain, activeConfig, { ...input, candidates })
    expect(plain.calls[0]!.questions.m0?.instructions).not.toContain('2026-05-01')
  })

  it('distinguishes a personal recommendation from a completed action or a request for a prior answer', async () => {
    const candidates = [
      { ...first, role: 'user' as const, excerpt: 'I have a balcony and plan to add shade. I prefer fragrant herbs.' },
      { ...second, role: 'assistant' as const, date: '2026-02-10', excerpt: 'Consider planting vegetables.' },
    ]
    const provider = fake([0.7, 0.69])
    const policy = { ...activeConfig, evidenceSelection: true }
    const query = 'Current Date: 2026/02/11\nQuestion: I am planning a garden. Any tips?\nAnswer:'
    const result = await selectContinuumMemory(provider, policy, { query, candidates })
    const questions = provider.calls[0]!.questions
    expect(questions.m0).toHaveProperty('criteria.true', expect.stringContaining('personalize'))
    expect(questions.m0?.instructions).toContain(candidates[0]!.excerpt)
    expect(questions.m1?.instructions).toContain('Assistant statement: 2026-02-10')
    expect(questions.m1).toHaveProperty('criteria.false', expect.stringContaining('assistant suggestion'))
    expect(result.selectedIds).toEqual(['a'])
    expect(provider.calls).toHaveLength(1)
    for (const question of ['What did you recommend last year?', 'What budget should I plan for seeds?']) {
      const old = fake()
      await selectContinuumMemory(old, policy, { query: question, candidates })
      expect(old.calls[0]?.questions.m0).toHaveProperty('criteria.true', expect.stringContaining('requested subject'))
    }
  })

  it('asks for one contribution to a spending total without changing the score gate or raw excerpt', async () => {
    const provider = fake([0.73, 0.69])
    const query = 'Current Date: 2026/01/15\nQuestion: How much total money have I spent on pottery this year?\nAnswer:'
    const candidates = [{ ...first, excerpt: 'I bought clay for $17.' }, { ...second, excerpt: 'I might buy a $50 kiln.' }]
    const result = await selectContinuumMemory(provider, { ...activeConfig, evidenceSelection: true }, { query, candidates })
    const question = provider.calls[0]?.questions.m0
    expect(question).toHaveProperty('criteria.true', expect.stringContaining('one completed purchase with an amount'))
    expect(question?.instructions).toContain('Candidate m0: «I bought clay for $17.»')
    expect(result.selectedIds).toEqual(['a'])
    expect(result.evaluation.policy?.minRelevance).toBe(0.7)
    expect(provider.calls).toHaveLength(1)
  })

  it.each([
    ['How many concerts have I attended?', 'one distinct occurrence'],
    ['这个月参加过几次展览？', 'one distinct occurrence'],
    ['How many days since I adopted my cat?', 'event date'],
    ['How many months ago did I place my order?', 'event date'],
    ['我是多少个月前交的申请？', 'event date'],
    ['How long is my shelf?', 'requested subject'],
    ['Which trip happened first?', 'event date'],
    ['What did my address change to?', 'earlier or later'],
    ['Compare the weight of my two bags.', 'one side'],
    ['今年在园艺上一共花了多少钱？', 'one completed purchase'],
    ['How much time did I spend painting?', 'duration'],
    ['How much exercise have I been averaging per day?', 'observed rate'],
    ['What was my average walking distance?', 'observed rate'],
    ['过去两周我平均每天走多远？', 'observed rate'],
    ['What average should I aim for?', 'requested subject'],
    ['Would you recommend a backpack for me?', 'personalize'],
    ['Should I choose a folding bike for my commute?', 'personalize'],
    ['How many minutes should I spend practicing?', 'duration'],
    ['What average should I aim for each week?', 'requested subject'],
    ['我想布置阳台，有什么建议？', 'personalize'],
    ['How many suggestions did I receive?', 'one distinct occurrence'],
    ['What advice did you give me yesterday?', 'requested subject'],
    ['你之前给我的建议是什么？', 'requested subject'],
    ['How much should I spend on lessons?', 'requested subject'],
    ['What was my last name?', 'requested subject'],
  ])('uses the requested unit of evidence for %s', async (query, rule) => {
    const provider = fake()
    await selectContinuumMemory(provider, { ...activeConfig, evidenceSelection: true }, { ...input, query })
    expect(provider.calls[0]?.questions.m0).toHaveProperty('criteria.true', expect.stringContaining(rule))
  })

  it('spends each relevance slot on a distinct excerpt before repeating one, without inventing a score', async () => {
    const provider = fake([0.99, 0.88])
    const policy = { ...activeConfig, selection: 'rank', evidenceSelection: true,
      maxRerankCandidates: 2, maxCandidates: 2 } satisfies ContinuumJevConfig
    const duplicate = { ...second, excerpt: first.excerpt }
    const independent = { ...first, id: MemoryId('c'), excerpt: 'another observation' }
    const offered = { ...input, candidates: [first, duplicate, independent] }
    const result = await selectContinuumMemory(provider, policy, offered)
    expect(result.selectedIds).toEqual(['a', 'c'])
    expect(result.evaluation.questionBindings?.map(row => row.candidateId)).toEqual(['a', 'c'])
    expect(result.evaluation.unscoredIds).toEqual(['b'])
    expect(result.baselineIds).toEqual(['a', 'b', 'c'])
    expect(provider.calls[0]?.questions.m1?.instructions).toContain(independent.excerpt)
    expect(provider.calls).toHaveLength(1)
    const both = await selectContinuumMemory(provider, policy, { ...input, candidates: [first, duplicate] })
    expect(both.selectedIds).toEqual(['a', 'b'])
  })

  it('offers independent evidence before a restatement when all eight Web scoring slots are also selection slots', async () => {
    const statements = [
      'I paid $15 for the shuttle ticket on Monday.',
      'As I mentioned, I paid $15 for the shuttle ticket on Monday.',
      'I paid $15 for the shuttle ticket on Tuesday.',
      'I paid $19 for the shuttle ticket on Monday.',
      'I did not pay $15 for the shuttle ticket on Monday.',
      'Correction: I paid $15 for the shuttle ticket on Monday.',
      'Ari paid $15 for the shuttle ticket on Monday.',
      'I paid $15 for the shuttle ticket on Monday with a coupon.',
      'I paid $23 for lunch on Tuesday.',
    ]
    const candidates = statements.map((excerpt, i) => ({ ...first, id: MemoryId(`r${i}`), excerpt }))
    const offered = { query: 'What did I pay for the shuttle and lunch?', candidates,
      limits: { candidatePool: 'lexical', maxPool: 200, maxCandidates: 8, maxRerankCandidates: 8,
        admission: 'user-message', maxExcerptBytes: 2048, maxTotalBytes: 8192 } } as const
    const policy = { ...activeConfig, selection: 'rank', evidenceSelection: true } satisfies ContinuumJevConfig
    const provider = fake([0.99, 0.98, 0.97, 0.96, 0.95, 0.94, 0.93, 0.92])
    const result = await selectContinuumMemory(provider, policy, offered)
    const expected = ['r0', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8']
    expect(result.evaluation.questionBindings?.map(row => row.candidateId)).toEqual(expected)
    expect(result.selectedIds).toEqual(expected)
    expect(result.evaluation.unscoredIds).toEqual(['r1'])
    expect(result.baselineIds).toEqual(candidates.map(item => item.id))
    expect(provider.calls).toHaveLength(1)
    expect(Object.keys(provider.calls[0]!.questions)).toHaveLength(8)
    expect(provider.calls[0]?.questions.m7?.instructions).toContain('I paid $23 for lunch on Tuesday.')
    expect(JSON.stringify(provider.calls[0])).not.toContain('As I mentioned')
    const disabled = await selectContinuumMemory(provider, { ...policy, evidenceSelection: false }, offered)
    expect(disabled.selectedIds).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'])
    const shadow = await selectContinuumMemory(provider, { ...policy, mode: 'shadow' }, offered)
    expect(shadow.selectedIds).toEqual(candidates.map(item => item.id))
  })

  it('uses a freed slot for a missing topic before background with no query overlap, preserving both sources', async () => {
    const offered = { query: 'How much did I spend on the shuttle and lunch?', candidates: [
      { ...first, excerpt: 'I paid €15 for the shuttle.' },
      { ...first, id: MemoryId('b'), excerpt: 'I spent €15 on the shuttle.' },
      { ...first, id: MemoryId('c'), excerpt: 'I had a nice break at noon.' },
      { ...first, id: MemoryId('d'), excerpt: 'My lunch cost €23.' },
    ] }
    const policy = { ...activeConfig, selection: 'rank', evidenceSelection: true,
      maxRerankCandidates: 2, maxCandidates: 2 } satisfies ContinuumJevConfig
    const provider = fake([0.95, 0.85])
    const small = await selectContinuumMemory(provider, policy, offered)
    expect(small.selectedIds).toEqual(['a', 'd'])
    expect(small.evaluation.questionBindings?.map(row => row.candidateId)).toEqual(['a', 'd'])
    expect(small.evaluation.unscoredIds?.toSorted()).toEqual(['b', 'c'])
    const roomy = await selectContinuumMemory(fake([0.95, 0.85, 0.1, 0.83]),
      { ...policy, maxRerankCandidates: 4, maxCandidates: 4 }, offered)
    expect(roomy.evaluation.questionBindings?.map(row => row.candidateId)).toEqual(['a', 'b', 'c', 'd'])
    expect(roomy.selectedIds).toEqual(['a', 'b', 'd'])
  })

  it('does not spend a freed slot on a matching date header and keeps reversible roles distinct', async () => {
    const candidates = [
      'Kira taught Lee a drum rhythm.',
      'Lee taught Kira a drum rhythm.',
      'As we said: Lee taught Kira a drum rhythm!',
      'Session Date: 2024/11/18 (Mon) 12:00\nI bought an umbrella.',
      'Lee took piano lessons from Morgan.',
    ].map((excerpt, i) => ({ ...first, id: MemoryId(`topic${i}`), excerpt }))
    const result = await selectContinuumMemory(fake([0.98, 0.93, 0.77]), {
      ...activeConfig, selection: 'rank', evidenceSelection: true, maxCandidates: 3, maxRerankCandidates: 3,
    }, { query: 'Current Date: 2024/11/18 (Mon) 12:00\nQuestion: Who taught Lee drum and piano?\nAnswer:', candidates })
    expect(result.selectedIds).toEqual(['topic0', 'topic1', 'topic4'])
    expect(result.evaluation.unscoredIds?.toSorted()).toEqual(['topic2', 'topic3'])
  })

  it('prefers a different purchase to a repeated clause but never loses the other scored receipt', async () => {
    const candidates = [
      'I paid $15 for entry. I also got a new set of seat covers installed, which were $40.',
      'Speaking of cars, I recently got a new set of seat covers installed, which were $40. They are bright.',
      'I bought car mats for $40.',
    ].map((excerpt, i) => ({ ...first, id: MemoryId(`item${i}`), excerpt }))
    const result = await selectContinuumMemory(fake([0.99, 0.98, 0.73]), {
      ...activeConfig, evidenceSelection: true, maxRerankCandidates: 3, maxCandidates: 2,
    }, { query: 'How much did I spend on my car?', candidates })
    expect(result.selectedIds).toEqual(['item0', 'item2'])
    expect(result.evaluation.rankedIds).toEqual(['item0', 'item1', 'item2'])
  })

  it('uses a limited selection for complementary costs rather than another copy of the same expense', async () => {
    const policy = { ...activeConfig, selection: 'rank', evidenceSelection: true, minRelevance: 0.6,
      maxRerankCandidates: 4, maxCandidates: 2 } satisfies ContinuumJevConfig
    const costs = { query: 'How much did I spend on the fare and lunch?', candidates: [
      { ...first, excerpt: 'I paid 15 euros for the fare to town.' },
      { ...second, excerpt: 'I paid 15 euros for the fare to town yesterday.' },
      { ...first, id: MemoryId('c'), excerpt: 'Lunch cost 8 euros.' },
      { ...first, id: MemoryId('d'), excerpt: 'A new museum opened.' },
    ] }
    const provider = fake([0.99, 0.98, 0.72, 0.08])
    const combined = await selectContinuumMemory(provider, policy, costs)
    expect(combined.selectedIds).toEqual(['a', 'c'])
    expect(combined.evaluation.rankedIds).toEqual(['a', 'b', 'c', 'd'])
    expect(combined.evaluation.questionBindings?.map(row => row.candidateId)).toEqual(['a', 'b', 'c', 'd'])
    expect(provider.calls).toHaveLength(1)
    const roomy = await selectContinuumMemory(provider, { ...policy, maxCandidates: 4 }, costs)
    expect(roomy.selectedIds).toEqual(['a', 'b', 'c'])
    const legacy = await selectContinuumMemory(provider, { ...policy, evidenceSelection: false }, costs)
    expect(legacy.selectedIds).toEqual(['a', 'b'])
  })

  it('protects a strong direct hit from draft order and never bypasses a failed category request', async () => {
    const policy = { ...activeConfig, evidenceSelection: true, protectLexicalRecall: true } satisfies ContinuumJevConfig
    const provider = fake()
    const direct = { ...input, candidates: [{ ...first, score: 1 }, { ...second, score: 10 }],
      limits: { candidatePool: 'hybrid', maxCandidates: 1, maxRerankCandidates: 1, maxPool: 2, admission: 'user-message',
        maxTotalBytes: 512, maxExcerptBytes: 128 },
      expandL1: async () => { throw new Error('No L1 categories to expand') },
    } satisfies Parameters<typeof selectContinuumMemory>[2]
    const result = await selectContinuumMemory({ ...provider, decide: async (request) => {
      if (request.questions.r0) return fake(Array.from({ length: 16 }, () => 0)).decide(request)
      return fake([0.95]).decide(request)
    } }, policy, direct)
    expect(result.selectedIds).toEqual(['b'])
    expect(result.evaluation.unscoredIds).toEqual(['a'])
    const failed = await selectContinuumMemory({ ...provider, decide: async request => request.questions.r0
      ? { kind: 'unknown', spec: provider.resolve(request), failure: { code: 'http', status: 502, message: 'bad gateway' } }
      : provider.decide(request) }, policy, direct)
    expect(failed).toMatchObject({ failure: 'http', selectedIds: [], evaluation: { failureStage: 'routing', httpStatus: 502 } })
    expect(provider.calls).toEqual([])
  })

  it('scores direct hits after a successful empty route but never treats failure as an empty category', async () => {
    const policy = { ...activeConfig, selection: 'rank', evidenceSelection: true, protectLexicalRecall: true,
      routeAbove: 1, tags: [{ id: 'office', label: 'Office', description: 'Office documents' }] } satisfies ContinuumJevConfig
    const provider = fake()
    const routed: ContinuumJev = { ...provider, decide: async (request) => {
      provider.calls.push(request)
      return fake([request.questions.r0 ? 0.01 : 0.95]).decide(request)
    } }
    const offered = { ...input, candidates: [first, { ...second, score: 0 }] }
    const result = await selectContinuumMemory(routed, policy, offered)
    expect(result.selectedIds).toEqual(['a'])
    expect(result.evaluation).toMatchObject({
      l1Gate: { outcome: 'empty-categories', excludedIds: ['b'] }, questionBindings: [{ key: 'm0', candidateId: 'a' }],
    })
    expect(provider.calls.map(request => Object.keys(request.questions))).toEqual([['r0'], ['m0']])
    const empty = await selectContinuumMemory(routed, policy, {
      ...input, candidates: offered.candidates.map(item => ({ ...item, score: 0 })),
    })
    expect(empty).toMatchObject({ selectedIds: [], evaluation: { emptyReason: 'empty-categories', request: null } })
    expect(provider.calls).toHaveLength(3)
    const absent = await selectContinuumMemory(routed, policy, { ...input, candidates: [] })
    expect(absent.evaluation).toMatchObject({ reason: 'empty', emptyReason: 'no-candidates' })
    const unavailable = await selectContinuumMemory({ ...provider, decide: async () => { throw new Error('not available') } }, policy, offered)
    expect(unavailable).toMatchObject({ selectedIds: [], evaluation: { reason: 'provider-error', failureStage: 'routing' } })
    expect(unavailable.evaluation).not.toHaveProperty('emptyReason')
  })

  it('keeps the relevance floor in evidence selection and never substitutes an unscored candidate', async () => {
    const policy = { ...activeConfig, selection: 'rank', evidenceSelection: true, minRelevance: 0.4,
      maxRerankCandidates: 2, maxCandidates: 2 } satisfies ContinuumJevConfig
    const offered = { ...input, candidates: [...input.candidates, { ...first, id: MemoryId('unscored') }] }
    const weak = await selectContinuumMemory(fake([0.003, 0.01]), policy, offered)
    expect(weak.selectedIds).toEqual([])
    expect(weak.evaluation).toMatchObject({
      reason: 'ranked', emptyReason: 'below-min-relevance', unscoredIds: ['unscored'], policy: { evidenceSelection: true },
    })
    const settled = await selectContinuumMemory(fake([0.4, 0.39]), policy, offered)
    expect(settled.selectedIds).toEqual(['a'])
    expect(settled.evaluation).not.toHaveProperty('emptyReason')
    const shadow = await selectContinuumMemory(fake([0.1, 0.3]), { ...policy, mode: 'shadow' }, offered)
    expect(shadow.selectedIds).toEqual(['a', 'b', 'unscored'])
  })

  it.each([
    ['How many new members joined my club?', 'We plan a party for Kai, who joined last spring.', 'reported event'],
    ['How long have I kept fish?', 'I have kept fish for a year. Can you suggest a larger tank?', 'stated elapsed time'],
  ])('asks for a single supporting clause rather than the full answer to %s', async (query, excerpt, rule) => {
    const provider = fake([0.71, 0.21])
    const candidates = [{ ...first, excerpt }, { ...second, excerpt: 'I might arrange something next year.' }]
    const result = await selectContinuumMemory(provider, { ...activeConfig, evidenceSelection: true }, { query, candidates })
    expect(provider.calls[0]?.questions.m0).toHaveProperty('criteria.true', expect.stringContaining(rule))
    expect(provider.calls[0]?.questions.m0?.instructions).toContain(`Candidate m0: «${excerpt}»`)
    expect(result.selectedIds).toEqual(['a'])
    expect(provider.calls).toHaveLength(1)
  })

  it('requests partial duration evidence for a total without transferring a missing value', async () => {
    const provider = fake([0.02, 0.9])
    const query = 'How many days in total did I spend in Bergen and Oslo?'
    const candidates = [{ ...first, excerpt: 'I visited Bergen with family.' }, { ...second, excerpt: 'Our trip lasted six days.' }]
    const result = await selectContinuumMemory(provider, { ...activeConfig, evidenceSelection: true }, { query, candidates })
    expect(provider.calls).toHaveLength(1)
    expect(provider.calls[0]?.questions.m0?.instructions).toContain('one part of the total')
    expect(provider.calls[0]?.questions.m1?.instructions).toContain('Do not transfer values')
    expect(result.selectedIds).toEqual(['b'])
  })

  it('requires a link to the requested entity instead of borrowing a missing place from the question', async () => {
    const query = 'How long did I rent my studio in Brighton?'
    const candidates = [
      { ...first, excerpt: 'I rented a studio in Leeds for two years.' },
      { ...second, excerpt: 'I moved to a new studio in April.' },
    ]
    const provider = fake([0.2, 0.6])
    const result = await selectContinuumMemory(provider, { ...activeConfig, evidenceSelection: true }, { query, candidates })
    for (const question of Object.values(provider.calls[0]!.questions)) {
      expect(question.instructions).toContain('Do not transfer values between similar subjects')
      expect(question).toHaveProperty('criteria.false', expect.stringContaining('missing location'))
    }
    expect(result.selectedIds).toEqual([])
    expect(result.evaluation.questionBindings).toHaveLength(2)
  })

  it('keeps asserted facts inside a request separate from the action being considered', async () => {
    const provider = fake([0.91, 0.04])
    const candidates = [
      { ...first, role: 'user' as const, excerpt: 'Which case should I buy for my walnut viola?' },
      { ...second, role: 'assistant' as const, date: '2026-01-12', excerpt: 'You could try a maple case.' },
    ]
    const result = await selectContinuumMemory(provider, { ...activeConfig, evidenceSelection: true }, {
      query: 'What wood is my viola made of?', candidates,
    })
    const questions = provider.calls[0]!.questions
    expect(questions.m0?.instructions).toContain('User statement')
    expect(questions.m0?.instructions).toContain('facts embedded in a question')
    expect(questions.m0).toHaveProperty('criteria.true', expect.stringContaining('attribute'))
    expect(questions.m1?.instructions).toContain('Assistant statement: 2026-01-12 (not the event date)')
    expect(questions.m1?.instructions).toContain('does not establish a user action')
    expect(result.selectedIds).toEqual(['a'])
    expect(provider.calls).toHaveLength(1)
  })

  it('asks for matching subjects and factual status in the same request without excluding partial evidence or corrections', async () => {
    const candidates = [
      'I kept a violin for six years.',
      'A fiddle arrived from my aunt in June.',
      'I plan to buy a viola next year.',
      'You could consider renting a viola for two years.',
      'Correction: the viola was a gift, not a rental.',
      'My viola came from a local workshop.',
    ].map((excerpt, index) => ({ ...first, id: MemoryId(`f${index}`), excerpt }))
    const offered = { query: 'How long have I owned a viola?', candidates }
    const provider = fake([0.08, 0.1, 0.2, 0.21, 0.9, 0.82])
    const policy = { ...activeConfig, evidenceSelection: true }
    const result = await selectContinuumMemory(provider, policy, offered)
    expect(provider.calls).toHaveLength(1)
    const questions = provider.calls[0]!.questions
    expect(Object.keys(questions)).toHaveLength(6)
    for (const [index, candidate] of candidates.entries()) {
      const instructions = questions[`m${index}`]?.instructions
      expect(instructions).toContain(`Query: «${offered.query}»`)
      expect(instructions).toContain(`Candidate m${index}: «${candidate.excerpt}»`)
      expect(instructions).toContain('same person, object or event')
      expect(instructions).toContain('partial evidence')
      expect(instructions).toContain('synonyms')
      expect(instructions).toContain('corrections')
      expect(instructions).toContain('plans or suggestions')
      expect(instructions).toContain('completed actions')
    }
    expect(result.selectedIds).toEqual(['f4', 'f5'])
    const legacy = fake()
    await selectContinuumMemory(legacy, activeConfig, offered)
    expect(legacy.calls[0]?.questions.m0?.instructions).toContain('It need not answer the query alone')
  })

  it('attributes an HTTP failure to the actual stage without retaining the provider message', async () => {
    const provider = fake()
    const failing: ContinuumJev = { ...provider, decide: async request => ({
      kind: 'unknown', spec: provider.resolve(request), failure: { code: 'http', status: 503, message: 'private upstream detail' },
    }) }
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('failed-decision'))
    for (const [routeAbove, failureStage] of [[1, 'routing'], [2, 'relevance']] as const) {
      const result = await selectContinuumMemory(failing, { ...activeConfig, routeAbove }, input)
      recordContinuumMemoryDecision(session, result)
      const receipt = latestContinuumMemoryDecision(session.snapshotEvents())
      expect(receipt).toMatchObject({
        failure: 'http', selectedIds: [], evaluation: { phase: 'settled', reason: 'provider-error', failureStage, httpStatus: 503 },
      })
      expect(JSON.stringify(receipt)).not.toContain('private upstream detail')
    }
    const admission = await admitContinuumMemory(failing, activeConfig, { candidates: [{ id: first.id, content: first.excerpt }] })
    expect(admission).toMatchObject({ failure: 'http', failureStage: 'admission', httpStatus: 503 })
    expect(JSON.stringify(admission)).not.toContain('private upstream detail')
  })
})

describe('Active Continuum selection modes', () => {
  it.each([{}, { selection: 'rank' }, { selection: 'threshold' }] as const)('accepts an active call with selection %j', async (selection) => {
    const provider = fake([0.2, 0.9])
    const result = await selectContinuumMemory(provider, { ...config, mode: 'active', ...selection }, input)
    expect(result).toMatchObject({ mode: 'active', outcome: 'jev' })
    expect(provider.calls).toHaveLength(1)
  })

  it('keeps every scored candidate in rank mode regardless of score', async () => {
    const result = await selectContinuumMemory(fake([0.2, 0.9]), { ...config, mode: 'active' }, input)
    expect(result.selectedIds).toEqual(['b', 'a'])
    expect(result.evaluation.policy).toMatchObject({ selection: 'rank' })
  })

  it.each<[string, string, (provider: ContinuumJev) => ContinuumJev]>([
    ['provider-error', 'provider-error', provider => ({ ...provider, decide: async () => { throw new Error('provider failed') } })],
    ['rate-limited', 'provider-error', provider => ({ ...provider, decide: async request => ({
      kind: 'unknown', spec: provider.resolve(request), failure: { code: 'rate-limited', message: 'busy' },
    }) })],
    ['timeout', 'provider-error', provider => ({ ...provider, decide: () => new Promise(() => {}) })],
    ['invalid-response', 'provider-error', provider => ({ ...provider, decide: async request => ({
      kind: 'ok', spec: provider.resolve(request), response: { model: 'fake', answers: {} },
    }) })],
    ['resolve-error', 'provider-error', provider => ({ ...provider, resolve: () => { throw new Error('provider could not resolve') } })],
  ])('selects nothing when an active relevance batch settles with %s', async (failure, reason, provider) => {
    const active = { ...activeConfig, ...(failure === 'timeout' ? { timeoutMs: 5 } : {}) }
    const result = await selectContinuumMemory(provider(fake()), active, input)
    expect(result).toMatchObject({ outcome: 'unknown', failure, baselineIds: ['a', 'b'], evaluation: { phase: 'settled', reason } })
    expect(result.selectedIds).toEqual([])
  })

  it.each([
    ['privacy-denied', { privacyPolicy: { mode: 'local-only' } }],
    ['request-budget', { maxRequestBytes: 1 }],
  ] as const)('selects nothing when %s prevents the active relevance call', async (reason, overrides) => {
    const provider = fake()
    const result = await selectContinuumMemory(provider, { ...activeConfig, ...overrides }, input)
    expect(provider.calls).toEqual([])
    expect(result).toMatchObject({ outcome: 'unknown', failure: reason, evaluation: { phase: 'settled', reason, request: null } })
    expect(result.selectedIds).toEqual([])
  })

  it('selects nothing when a durable checkpoint invalidates the active relevance request', async () => {
    const provider = fake()
    let current = true
    const result = await selectContinuumMemory(provider, activeConfig, { ...input, isCurrent: () => current }, undefined, async () => {
      current = false
      return SessionSeq(3)
    })
    expect(provider.calls).toEqual([])
    expect(result).toMatchObject({ outcome: 'unknown', failure: 'invalidated', evaluation: { reason: 'invalidated', preparedSeq: 3 } })
    expect(result.selectedIds).toEqual([])
  })

  it('keeps a historical single-choice receipt readable but does not let it inject context', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('legacy-recall-receipt'))
    const receipt = session.append('continuum/memory-decision', {
      version: 1, mode: 'active', selectedIds: [first.id], baselineIds: [first.id], outcome: 'jev', confidence: 0.95,
    })
    const store = new MemoryRecordStore()
    store.create({ id: first.id, kind: 'fact', scope: 'workspace', content: 'Migration is scheduled Friday.',
      sourceRefs: [{ sessionId: SessionId('legacy-recall-source'), eventSeq: SessionSeq(0) }] })
    const controller = new ContinuumMemoryController(store, { enabled: true, mode: 'active', reflexMounted: true })
    const consumed: (typeof receipt.data)[] = []
    installContinuumMemoryControllerContext(ctx, () => controller, () => ({ scopes: ['workspace'] }),
      { maxCandidates: 2, maxExcerptBytes: 100, maxTotalBytes: 512 },
      () => ({ select: async () => {
        const decision = latestContinuumMemoryDecision(session.snapshotEvents())!
        consumed.push(decision)
        return decision
      } }))
    const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'When is migration scheduled?' }] })
    const result = await agentEvents(ctx, { session } as Agent).waterfall('agent/pre-step', {
      messages: [user], turn: 1, step: 1, signal: new AbortController().signal,
    }, async () => ({ kind: 'enter' as const, messages: [user] }))
    expect(consumed).toEqual([receipt.data])
    expect(session.snapshotEvents().filter(event => event.type === 'continuum/memory-decision')).toEqual([receipt])
    expect(result).toMatchObject({ kind: 'enter', messages: [user] })
  })
})

describe('Continuum decision receipt recall attribution', () => {
  it('records the pre-step recall id on both the prepared and settled receipt', async () => {
    const provider = fake([0.9])
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('decision-recall'))
    let prepared: ReturnType<typeof recordContinuumMemoryDecision>['data'] | undefined
    const result = await selectContinuumMemory(provider, config, {
      query: 'migration', recallId: 'recall-7',
      candidates: [{ ...first, id: MemoryId('a') }],
    }, undefined, async (receipt) => {
      const appended = recordContinuumMemoryDecision(session, receipt)
      prepared = appended.data
      return appended.seq
    })
    const settled = recordContinuumMemoryDecision(session, result).data
    expect(prepared).toMatchObject({ recallId: 'recall-7', evaluation: { recallId: 'recall-7', phase: 'prepared' } })
    expect(settled).toMatchObject({ recallId: 'recall-7', evaluation: { recallId: 'recall-7', phase: 'settled' } })
    expect(latestContinuumMemoryDecision(session.snapshotEvents())?.recallId).toBe('recall-7')
  })

  it('omits the recall id for a caller outside a pre-step recall instead of inventing one', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    const session = ctx.sessions.create(SessionId('decision-no-recall'))
    const result = await selectContinuumMemory(fake([0.9]), config, { query: 'migration', candidates: [first] })
    const data = recordContinuumMemoryDecision(session, result).data
    expect(data.recallId).toBeUndefined()
    expect(data.evaluation?.recallId).toBeUndefined()
  })
})
