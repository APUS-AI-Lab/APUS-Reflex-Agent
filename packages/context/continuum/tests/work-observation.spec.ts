import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { expect, it, onTestFinished } from 'vitest'
import { bindEvidenceGroup, ContinuumMemoryController, ContinuumRequestHistory, MemoryId, MemoryRecordStore,
  installContinuumMemoryControllerContext, type ContinuumMemorySelector } from '../src/index.ts'
import { workProjection } from '../src/work-context.ts'
import { HistoryReplayWriter } from '../../../sdk/server/src/history.ts'
import { observedLimits, observedPage } from '../src/work-observation.ts'
import { thresholdEvidence, workVotes } from './threshold-evidence.ts'

it('binds a query-only ballot to the actual capped settings without exporting quoted text', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const events: unknown[] = []
  const guards: (() => boolean)[] = []
  ctx.provide('sessionNativeMonitor', {
    captureObservationEvidence(_: Session, kind: string, build: () => object, current: () => boolean) {
      if (!current?.()) return
      guards.push(current)
      events.push({ kind, ...build() })
    },
  } as never)
  const workContext = { mode: 'active' as const, maxRefs: 32, maxAgeMs: 60000, maxBytes: 65536, advice: false }
  new SessionProjectionRegistry(ctx).register(workProjection(workContext))
  const session = Session.create(SessionId('work-observation'))
  const agent = { session } as Agent
  const store = new MemoryRecordStore()
  const controller = new ContinuumMemoryController(store, { mode: 'active', enabled: true, reflexMounted: true })
  const config = { workContext, workAllowed: () => true, maxCandidates: 4, maxTotalBytes: 3000, maxExcerptBytes: 200,
    evidenceRecall: true, evidencePlan: { mode: 'active' as const, groupedEvidence: true, scanRefs: 60 },
    recallBudgets: { maxScanRefs: { min: 32, base: 40, max: 512 }, maxTotalBytes: { min: 1024, base: 3000, max: 4000 } } }
  new ContinuumRequestHistory(ctx, controller, { ...config, evidenceUse: true, historyRetainTokens: 1, historyAllowed: () => true })
  const votes: unknown[] = []
  const selector: ContinuumMemorySelector = {
    judgeWork: workVotes((input) => { votes.push(input.recallBudgets); return { maxScanRefs: 'increase', maxTotalBytes: 'decrease' } }),
    runtimeConfiguration: () => ({ mode: 'active', selection: 'rank', minRelevance: 0.75, evidenceSelection: true }),
    direct: async (_, text) => [{ text, purposes: ['fact'] }],
    select: async (_, input) => {
      const ids = input.candidates.map(row => row.id)
      const group = bindEvidenceGroup(ids, 'joint_m0_m1', [0], 'keep', 0.9)
      const answer = { type: 'choice', choice: 'keep', confidence: 0.9 }
      return { mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids, evaluation: {
        ...thresholdEvidence(ids), policy: { selection: 'rank', minRelevance: 0.75, evidenceSelection: true },
        response: { answers: { m0: answer, m1: answer, joint_m0_m1: answer } },
        collections: [{ target: 0, matched: ids, pending: [] }],
        annotations: group ? [{ group, target: 0, kind: 'joint_m0_m1', ids }] : [],
      } }
    },
  }
  installContinuumMemoryControllerContext(ctx, () => controller, () => ({ scopes: ['own'] }), config, () => selector)
  session.append('turn/start', { turn: 1 })
  const human = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const related = []
  for (const id of ['amount', 'weight']) {
    const content = `Private shipment ${id}`
    const event = session.append('user/message', human(content), { surfaceOp: 'append' })
    related.push({ receipt: `message:${event.data.id}`, row: expect.objectContaining({ id, revision: 1,
      sourceRefs: [{ sessionId: session.id, eventSeq: event.seq }] }) })
    controller.observe(store.create({ id: MemoryId(id), scope: 'own', content, kind: 'fact',
      sourceRefs: [{ sessionId: session.id, eventSeq: event.seq }] }))
  }
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
    content: [{ type: 'text', text: 'Private manifest' }], source: { provider: 'fixture', model: 'history' },
  }) }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  const messages = [human('Private shipment question')]
  const signal = new AbortController()
  const result = await agentEvents(ctx, agent).waterfall('agent/pre-step', {
    messages, turn: 1, step: 2, signal: signal.signal,
  }, () => Promise.resolve({ kind: 'enter' as const, messages }))
  expect(result.kind).toBe('enter')
  const ranges = { maxScanRefs: { min: 32, base: 40, max: 60 }, maxTotalBytes: config.recallBudgets.maxTotalBytes }
  expect(votes).toEqual([ranges])
  expect(events).toContainEqual(expect.objectContaining({ kind: 'memory_budget_choice',
    metadata: expect.objectContaining({ turn: 1, step: 2, lane: 'recall', phase: 'bound', recallId: expect.any(String) }),
    input: expect.objectContaining({ groups: [], recallBudgets: ranges, used: { steps: 0, searches: 0, stalled: 0 } }),
    output: expect.objectContaining({ effectiveLimits: { maxScanRefs: 60, maxTotalBytes: 1024 } }),
  }))
  if (result.kind !== 'enter') throw new Error('Expected an entered step')
  expect(result.messages.some(row => row.source.kind === 'continuum-memory')).toBe(true)
  expect(events).toContainEqual(expect.objectContaining({ kind: 'memory_evidence_group',
    input: expect.objectContaining({ group: expect.objectContaining({ confidence: 0.9, ballot: 'keep',
      required: expect.arrayContaining(['amount', 'weight']), alternatives: [] }) }),
  }))
  expect(events).toContainEqual(expect.objectContaining({ kind: 'memory_evidence_group',
    metadata: expect.objectContaining({ phase: 'page' }),
    input: expect.objectContaining({ collections: [{ target: 0, matched: expect.arrayContaining(['amount', 'weight']), pending: [] }],
      joint: [{ target: 0, ids: expect.arrayContaining(['amount', 'weight']) }], related, corrections: [],
      conditions: [{ target: 0, name: 'missing subject or condition', state: 'unknown', supplied: false, ids: [] }] }),
  }))
  expect(events).toContainEqual(expect.objectContaining({ kind: 'work_judgement',
    metadata: expect.objectContaining({ lane: 'task', phase: 'bound' }),
    output: expect.objectContaining({ applied: true, plan: expect.objectContaining({
      groups: [expect.objectContaining({ priority: 0, resultCandidate: false })], shadow: false,
    }) }),
  }))
  expect(JSON.stringify(events)).not.toContain('Private')
  signal.abort()
  expect(guards.every(current => !current())).toBe(true)
})

it('keeps reused history ballots separate from the next matching step’s work limits', async () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const events: unknown[] = []
  ctx.provide('sessionNativeMonitor', {
    captureObservationEvidence(_: Session, kind: string, build: () => object, current: () => boolean) {
      if (current?.()) events.push({ kind, ...build() })
    },
  } as never)
  const session = Session.create(SessionId('work-history'))
  const agent = { session } as Agent
  const workContext = { mode: 'active' as const, maxRefs: 32, maxAgeMs: 60000, maxBytes: 65536, advice: false }
  new SessionProjectionRegistry(ctx).register(workProjection(workContext))
  const controller = new ContinuumMemoryController(new MemoryRecordStore(), { mode: 'active', enabled: true, reflexMounted: true })
  const config = { workContext, workAllowed: () => true, maxCandidates: 4, maxTotalBytes: 3000, maxExcerptBytes: 200,
    evidenceRecall: true, evidencePlan: { mode: 'active' as const, groupedEvidence: true },
    recallBudgets: { maxRefs: { min: 1, base: 32, max: 64 }, maxBytes: { min: 1, base: 65536, max: 70000 } } }
  new ContinuumRequestHistory(ctx, controller, { ...config, historyRetainTokens: 1024,
    historyRetainRange: { min: 1, max: 2048 }, historyAllowed: () => true })
  const selector: ContinuumMemorySelector = {
    judgeWork: async (_, input) => {
      const evidence = { phase: 'settled' as const, ruleVersion: 'fixture', requestDigest: 'b'.repeat(64),
        groups: input.rows.map(row => row.ids), labels: input.rows.map(() => ['finding']) }
      return input.lane === 'recent' ? { applied: true, evidence, reused: [evidence], budgetChoice: 'increase' }
        : { applied: true, evidence, recallChoices: { maxRefs: 'increase', maxBytes: 'decrease' } }
    },
    runtimeConfiguration: () => ({ mode: 'active', selection: 'rank', minRelevance: 0.75, evidenceSelection: true }),
    select: async () => ({ mode: 'active', outcome: 'jev', selectedIds: [], baselineIds: [] }),
  }
  installContinuumMemoryControllerContext(ctx, () => controller, () => ({ scopes: ['own'] }), config, () => selector)
  const source = Array.from({ length: 6 }, (_, i) => [
    { role: 'user' as const, content: `Private note ${i}` }, { role: 'assistant' as const, content: `Private reply ${i}` },
  ]).flat()
  const replayId = 'observation-history'
  session.append('debug/history-replay-intent', { version: 1, replayId, fingerprint: 'fixture', messageCount: source.length },
    { ignorable: true })
  await new HistoryReplayWriter(replayId, source).write(session, [], async () => {})
  session.append('debug/history-replay', { version: 1, replayId, fingerprint: 'fixture', receipt: {
    replayId, canPrompt: true, historyMode: 'continuum-active', sessionId: session.id, replayedMessages: 12, replayedTurns: 6,
    admittedRecords: 6, deduplicatedRecords: 0, rejectedCandidates: 0, failedCandidates: 0, uncoveredSources: 0,
    sourcePersistence: 'durable', indexPersistence: 'durable',
  } })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
    content: [{ type: 'text', text: 'Private manifest' }], source: { provider: 'fixture', model: 'history' },
  }) }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Private question' }] })]
  for (const step of [2, 3]) await agentEvents(ctx, agent).waterfall('agent/pre-step', {
    messages, turn: 1, step, signal: new AbortController().signal,
  }, () => Promise.resolve({ kind: 'enter' as const, messages }))
  expect(events).toContainEqual(expect.objectContaining({ kind: 'history_selection',
    metadata: expect.objectContaining({ lane: 'recent', step: 2, phase: 'bound' }),
    input: expect.not.objectContaining({ historyRetainRange: expect.anything() }),
    output: expect.objectContaining({ reused: [expect.objectContaining({ labels: [['finding']] })], budgetChoice: 'increase' }),
  }))
  expect(events).toContainEqual(expect.objectContaining({ kind: 'memory_budget_choice',
    metadata: expect.objectContaining({ step: 3, phase: 'next_step', sourceRecallId: expect.any(String) }),
    output: expect.objectContaining({ effectiveLimits: { maxRefs: 64, maxBytes: 1 } }),
  }))
  expect(JSON.stringify(events)).not.toContain('Private')
})

it('reads all host ceilings by their individual setting names', () => {
  const amounts = { maxRefs: 1, maxBytes: 2, maxExcerptBytes: 3, maxTotalBytes: 4, lookupLimit: 5, maxSourceReads: 6,
    maxQueryPairs: 7, maxHistoryLookupSteps: 8, memorySearchLimit: 9, maxStalledLookups: 10, maxEvidenceGroups: 11,
    maxGroupMembers: 12, maxGroupBytes: 13, maxLinkDepth: 14, maxPointQuestions: 15, maxScanRefs: 16, maxRankRows: 17, maxDeliveryRows: 18 }
  const ranges = Object.fromEntries(Object.keys(amounts).map(key => [key, { min: 1, base: 2, max: 20 }]))
  expect(observedLimits(ranges, { maxCandidates: 10, workContext: { mode: 'active', maxRefs: 1, maxBytes: 2, maxAgeMs: 1, advice: false },
    maxExcerptBytes: 3, maxTotalBytes: 4, lookupLimit: 5, maxSourceReads: 6, conflict: { maxQueryPairs: 7 },
    maxHistoryLookupSteps: 8, memorySearchLimit: 9, maxStalledLookups: 10, evidencePlan: { groupLimit: 11, groupMembers: 12,
      groupBytes: 13, linkDepth: 14, pointBudget: 15, scanRefs: 16, rankRows: 17, pageRows: 18 } })).toEqual(amounts)
})

it('preserves both correction endpoints without exposing private scope names or unrelated links', () => {
  type Endpoint = NonNullable<Parameters<typeof observedPage>[0]['corrections']>[number]['from']
  const from: Endpoint = { id: MemoryId('old'), revision: 1, scope: 'private-scope',
    sourceRefs: [{ sessionId: SessionId('origin'), eventSeq: SessionSeq(3) }] }
  const to: Endpoint = { ...from, id: MemoryId('new'), revision: 2, sourceRefs: [{ sessionId: SessionId('origin'), eventSeq: SessionSeq(4) }] }
  const page = observedPage({ rows: [], targets: [], links: [{ target: 0, kind: 'requires', ids: ['old', 'new'] }],
    corrections: [{ from, to, kind: 'correction' }] })
  expect(page.corrections).toEqual([{ kind: 'correction', from: { ...from, scope: expect.any(String) },
    to: { ...to, scope: expect.any(String) } }])
  expect(page.joint).toEqual([])
  expect(JSON.stringify(page)).not.toContain('private-scope')
})


it('remembers removed work identities and the actual invalidating event without retaining text', () => {
  const session = Session.create(SessionId('lost'))
  const projection = workProjection({ mode: 'active', longTaskEvidence: true, maxRefs: 4, maxBytes: 4096, maxAgeMs: 60000, advice: false })
  const ask = () => session.append('user/message', createUserMessage({ source: { kind: 'user' },
    content: [{ type: 'text', text: 'private' }] }), { surfaceOp: 'append' })
  const first = ask()
  const second = ask()
  const result = projection.apply(projection.apply(projection.init(session.header, session.inheritedEventCount), first), second)
  expect(result.refs.map(item => item.id)).toEqual([second.data.id])
  expect(result.invalidated).toEqual([{ id: first.data.id, reason: 'new-user-message', seq: second.seq }])
  expect(JSON.stringify(result)).not.toContain('private')
})
