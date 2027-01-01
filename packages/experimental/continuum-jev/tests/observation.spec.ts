import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MemoryId } from '@deepseek-ai/dsh-continuum'
import SessionStore, { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import Jev from '@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin'
import { afterEach, expect, it, vi } from 'vitest'
import ContinuumJevPlugin, { type ContinuumJevConfig } from '../src/index.ts'
import { scoreTags } from '../src/batch-tags.ts'

const config = {
  mode: 'active', selection: 'rank', timeoutMs: 2000, maxRequestBytes: 131072, sessionDataClasses: ['workspace'],
  privacyPolicy: { mode: 'controlled', approvedRemoteIds: ['probe'], approvedRemoteDataClasses: ['workspace'] },
} satisfies ContinuumJevConfig
const contexts: Context[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

async function fixture() {
  vi.stubEnv('DSH_HISTORY_DIAGNOSTICS', '1')
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId('observed'))
  const agent = { session, ctx } as Agent
  const guards: (() => boolean)[] = []
  const records: { kind: string; metadata: Record<string, unknown>; input?: object; output: object }[] = []
  ctx.provide('sessionNativeMonitor', { captureObservationEvidence(source: object, kind: string,
    build: () => Omit<typeof records[number], 'kind'>, current: () => boolean) {
    if (source !== session || !current()) return
    guards.push(current)
    records.push({ kind, ...build() })
  } } as never)
  ctx.provide('sessionPersistence', { open: async () => ({
    read: async (offset: number, length: number) => ({ events: session.snapshotEvents().slice(offset, offset + length) }),
    [Symbol.asyncDispose]: async () => {},
  }) } as never)
  return { ctx, agent, records, guards }
}

it('ties split scheduling groups to their prepared decision without copying request text or inferring usage', async () => {
  const { ctx, agent, records } = await fixture()
  await ctx.plugin(Jev, { defaultProviderId: 'probe', questionsPerRequest: 1 })
  ctx.jev.register({ info: { id: 'probe', model: 'fixture', endpoint: 'https://private.invalid' }, decide: async request => ({
    model: 'fixture', answers: Object.fromEntries(Object.keys(request.questions).map(key => [key,
      { type: 'choice' as const, choice: 'keep', confidence: 0.9, probabilities: { keep: 0.9, drop: 0.1 } }])),
  }) })
  await ctx.plugin(ContinuumJevPlugin, { ...config, evidenceSelection: true, maxRecallQuestions: 50,
    workDecision: { mode: 'active', maxQuestions: 7, maxWaitMs: 3000, ruleVersion: 'scope', logOdds: 1 } })
  const result = await ctx.get('continuumMemorySelector')!.select(agent, {
    query: 'private question', recallId: 'r1', isCurrent: () => true, evidencePlan: true, retentionLimit: 2,
    targets: [{ text: 'private question', purposes: ['fact'] }],
    candidates: ['a', 'b'].map(id => ({ id: MemoryId(id), label: 'A', excerpt: 'private excerpt', score: 0.8, tags: [] })),
  }, new AbortController().signal)
  expect(result.outcome).toBe('jev')
  const prepared = agent.session.snapshotEvents().find(event => event.type === 'continuum/memory-decision'
    && event.data.evaluation?.phase === 'prepared' && Object.keys(event.data.evaluation.request?.questions ?? {}).length === 2)
  expect(prepared).toBeDefined()
  const groups = records.filter(record => record.kind === 'jev_dispatch' && Number(record.metadata.preparedSeq) === prepared!.seq)
  expect(groups).toHaveLength(2)
  expect(new Set(groups.map(g => g.metadata.decisionRef)).size).toBe(1)
  expect(new Set(groups.map(g => g.metadata.batchRef)).size).toBe(2)
  expect(new Set(groups.map(g => g.metadata.attemptId)).size).toBe(2)
  expect(groups[0]).toMatchObject({ metadata: { preparedSeq: expect.any(Number), decisionRef: expect.any(String) },
    input: { questions: 1, background: false, tokens: expect.any(Number), bytes: expect.any(Number) },
    output: { outcome: 'ok', httpRequests: 0, inputTokens: null, outputTokens: null, encodedSequences: null,
      prepareMs: null, responseMs: null, settleMs: null } })
  expect(records.find(r => r.kind === 'jev_query')).toMatchObject({ metadata: { recallId: 'r1' },
    input: { recallClock: 'elapsed', maxRecallQuestions: 50, workDecision: { maxQuestions: 7 } },
    output: { stage: 'selection', cached: false, elapsedMs: expect.any(Number) } })
  expect(records.find(r => r.kind === 'jev_selection')).toMatchObject({ metadata: { recallId: 'r1' },
    output: { candidates: 2, judged: 2, reused: 0, kept: 2, selected: 2, batches: 1, complete: true } })
  expect(JSON.stringify(records)).not.toContain('private')
})

it('records one shared native dispatch and one batch, retaining both preparations and explicit usage', async () => {
  const { ctx, agent, records, guards } = await fixture()
  let granted = true
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    const { questions } = JSON.parse(String(init.body))
    return Response.json({ object: 'structured_decision', model: 'fixture',
      usage: { input_tokens: 41, output_tokens: 0, encoded_sequences: 3 },
      answers: Object.fromEntries(Object.keys(questions).map(key => [key,
        { type: 'noul', noul: 0.9, probabilities: { yes: 0.9, no: 0.1 } }])) })
  })
  await ctx.plugin(Jev, { endpoint: 'http://localhost', model: 'fixture', strictStructuredDecision: true })
  const tags = [{ id: 't', label: 'Topic', description: 'Topic' }]
  const settings = { ...config, privacyPolicy: { ...config.privacyPolicy, approvedRemoteIds: [ctx.jev.providerInfo()!.id] } }
  const run = () => Promise.all([1, 2].map(i => scoreTags({ jev: ctx.jev, config: settings, tags, role: 'user',
    rows: [{ id: `id${i}`, quote: 'private quote' }], writeId: `w${i}`, prepare: async () => SessionSeq(i),
    current: () => granted, signal: undefined }, agent)))
  expect((await run()).map(r => r.kind)).toEqual(['answered', 'answered'])
  expect(records.map(r => r.kind)).toEqual(['jev_dispatch', 'jev_batch'])
  expect(records[0]).toMatchObject({ metadata: { httpAttemptIds: [expect.any(String)] }, output: {
    inputTokens: 41, outputTokens: 0, encodedSequences: 3, httpRequests: 1, httpResponses: 1,
  } })
  expect(records[1]).toMatchObject({ metadata: { preparedSeqs: [1, 2], writeIds: ['w1', 'w2'], batchRef: records[0]!.metadata.batchRef },
    output: { role: 'user', rows: 2, writes: 2, providerCalls: 1, outcome: 'answered', cause: 'judged' } })
  expect(JSON.stringify(records)).not.toContain('private')
  granted = false
  expect(guards.map(guard => guard())).toEqual([false, false])
  granted = true
  vi.stubEnv('DSH_HISTORY_DIAGNOSTICS', '0')
  await run()
  expect(records).toHaveLength(2)
})

it('reports blocked direction budgets without creating a dispatch or exposing private configuration', async () => {
  const { ctx, agent, records } = await fixture()
  await ctx.plugin(Jev, { defaultProviderId: 'probe' })
  await ctx.plugin(ContinuumJevPlugin, { ...config, evidenceSelection: true, maxRecallQuestions: 1,
    recallClock: 'active-time', recallPacing: { initialMs: 1000, minimumMs: 100, refillMs: 200 } })
  const selector = ctx.get('continuumMemorySelector')!
  agent.session.append('turn/start', { turn: 1 })
  const close = selector.beginRecall?.(agent, 1)
  try {
    await selector.direct!(agent, 'private question', 'blocked', () => true, new AbortController().signal)
  } finally { close?.() }
  expect(records).toHaveLength(1)
  expect(records[0]).toMatchObject({ kind: 'jev_query', metadata: { recallId: 'blocked' },
    input: { recallClock: 'active-time', maxRecallQuestions: 1, recallPacing: { initialMs: 1000, minimumMs: 100, refillMs: 200 } },
    output: { stage: 'direction', reason: 'question-budget', remainingQuestions: 1, remainingMs: expect.any(Number), cached: false } })
  expect(JSON.stringify(records)).not.toContain('private')
})
