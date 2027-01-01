import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it, vi } from 'vitest'
import { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { MemoryId, MemoryRecordStore } from '../src/records.ts'
import { writeAlternatives, makePairs, comparisonStatement, compareAndSettle, type ComparisonInput, type ComparisonJournal } from '../src/conflict.ts'

const keys = ['scope']
const probabilities = { comparable: 0.9, independent: 0, complementary: 0, unknown: 0.1 }
const material = {
  purpose: 'query', left: { role: 'user', text: 'A previous quote was 25.' },
  right: { role: 'assistant', text: 'The earlier quote was 25.' }, question: 'What was quoted earlier?',
  isCurrent: () => true,
} satisfies Omit<ComparisonInput, 'step' | 'prepare'>

function journal() {
  return { prepare: vi.fn(async () => 'receipt-key'), stop: vi.fn(async () => true), settle: vi.fn(async () => true) } satisfies ComparisonJournal
}

it('rejects a comparison result without preparation and does not commit it', async () => {
  const store = journal()
  const result = await compareAndSettle({} as Agent, 'attempt', material, store,
    async () => ({ kind: 'answered', choice: 'comparable', confidence: 0.9, probabilities }), new AbortController().signal)
  expect(result).toEqual({ kind: 'unknown', reason: 'unprepared-response' })
  expect(store.settle).not.toHaveBeenCalled()
})

it('rejects probabilities when preparation returned from an invalidated request', async () => {
  const store = journal()
  const cancellation = new AbortController()
  const result = await compareAndSettle({} as Agent, 'cancelled', material, store, async (_agent, request) => {
    expect(await request.prepare({}, keys)).toBe(true)
    cancellation.abort()
    return { kind: 'answered', choice: 'comparable', confidence: 0.9, probabilities }
  }, cancellation.signal)
  expect(result).toEqual({ kind: 'unknown', reason: 'invalidated' })
  expect(store.settle).not.toHaveBeenCalled()
})

it('does not apply an answered comparison unless the full response was committed', async () => {
  const store = { ...journal(), settle: vi.fn(async () => false) }
  const result = await compareAndSettle({} as Agent, 'uncommitted', material, store, async (_agent, request) => {
    expect(await request.prepare({ model: 'recording' }, keys)).toBe(true)
    return { kind: 'answered', choice: 'comparable', confidence: 0.9, probabilities }
  }, new AbortController().signal)
  expect(result).toEqual({ kind: 'unknown', reason: 'settlement-unavailable' })
  expect(store.settle).toHaveBeenCalledOnce()
})

it('keeps the speaker of a complete assistant statement, never a mismatched excerpt', () => {
  const session = Session.create(SessionId('comparison-assistant'))
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const text = 'The earlier quote was 25.'
  const message = createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'recording', model: 'recording' } })
  const event = session.append('assistant/message', { turn: 1, step: 1, stream: [], message }, { surfaceOp: 'append' })
  const record = new MemoryRecordStore().create({ id: MemoryId('source'), content: text, scope: 'workspace', kind: 'fact',
    sourceRefs: [{ sessionId: session.id, eventSeq: event.seq }] })
  expect(comparisonStatement(record, event)).toEqual({ text, role: 'assistant' })
  expect(comparisonStatement({ ...record, content: '25' }, event)).toBeUndefined()
})

it('compares a matching pair below an unrelated first hit and preserves the original direction', () => {
  const store = new MemoryRecordStore()
  const record = (id: string, content: string, seq: number) => store.create({ id: MemoryId(id), content, kind: 'fact',
    scope: 'workspace', sourceRefs: [{ sessionId: SessionId('owner'), eventSeq: SessionSeq(seq) }] })
  const stray = record('a', 'A price for the paint', 3)
  const older = record('b', 'The Berlin travel limit was six hundred', 4)
  const newer = record('c', 'My Berlin travel limit rose to nine hundred', 7)
  const copy = record('d', 'The Berlin travel limit was six hundred', 4)
  const selected = [stray, newer, older, copy]
  const pairs = makePairs('Berlin travel limit', selected, [], 1)
  expect(pairs).toEqual([[older, newer]])
  expect(makePairs('Berlin travel limit', [older], [copy], 2)).toEqual([])
  expect(makePairs('Berlin travel limit', [older], [newer], 2)).toEqual([[older, newer]])
  expect(makePairs('Berlin travel limit', [], [older, newer], 2)).toEqual([])
})

it('permits another local candidate only for a byte refusal before the first preparation', async () => {
  for (const prepared of [false, true]) {
    const store = journal()
    const result = await compareAndSettle({} as Agent, 'size', material, store, async (_agent, input) => {
      if (prepared) await input.prepare({}, keys)
      return { kind: 'unknown', reason: 'request-budget' }
    }, new AbortController().signal)
    expect(result).toEqual(prepared ? { kind: 'unknown', reason: 'request-budget' }
      : { kind: 'unknown', reason: 'request-budget', beforePrepare: true })
    expect(store.stop).toHaveBeenCalledTimes(Number(prepared))
  }
})

it('uses only the earlier authorized corpus to recover a focused source behind long generic matches', () => {
  const store = new MemoryRecordStore()
  const record = (id: string, text: string, seq: number, session = 'owner') => store.create({
    id: MemoryId(id), kind: 'fact', scope: 'workspace', content: text,
    sourceRefs: [{ sessionId: SessionId(session), eventSeq: SessionSeq(seq) }],
  })
  const topic = 'The schedule for the local event is here.'
  const prior = record('long', `${topic} `.repeat(900), 1)
  const older = record('specific', 'Orchid rehearsal begins Sunday.', 2)
  const newer = record('new', `${topic} I remember an Orchid rehearsal on Monday.`, 101)
  const pool = [prior, older, ...Array.from({ length: 90 }, (_, i) => record(`other-${i}`, topic, i + 3)),
    record('foreign', newer.content, 99, 'unrelated'), record('future', newer.content, 102)]
  const before = pool.slice()
  expect(writeAlternatives(newer, prior, pool)).toEqual([older])
  expect(pool).toEqual(before)
  expect(writeAlternatives(newer, prior, pool.filter(r => r !== older))).toEqual([])
  expect(writeAlternatives(newer, prior, [prior, record('numbers', '100 200 300', 7)])).toEqual([])
})

it('does not use a duplicate, numbers alone, an unsegmented phrase or a different scope as rare shared terms', () => {
  const records = new MemoryRecordStore()
  const create = (seq: number, content: string, scope = 'workspace') => records.create({ id: MemoryId(`s${seq}`),
    kind: 'fact', scope, content, sourceRefs: [{ sessionId: SessionId('prefix'), eventSeq: SessionSeq(seq) }] })
  const first = create(1, 'Primary document')
  const next = create(6, 'Orchid rehearsal 2024 1220 书店预约时间')
  const pool = [first, create(2, '2024 1220'), create(3, '书店预约时间'), create(4, 'Orchid rehearsal', 'private')]
  expect(writeAlternatives(next, first, pool)).toEqual([])
  expect(writeAlternatives(next, first, [...pool, create(5, 'Orchid rehearsal')]).map(r => r.id)).toEqual(['s5'])
})

it('settles scope and relation without a question, then asks only for evidence use', async () => {
  const store = journal()
  const steps: string[] = []
  const result = await compareAndSettle({} as Agent, 'ordered', material, store, async (_agent, input) => {
    const choice = { scope: 'comparable', relation: 'update', use: 'left' }[input.step]
    steps.push(input.step)
    expect(input.question).toBe(input.step === 'use' ? material.question : undefined)
    expect(store.settle).toHaveBeenCalledTimes(steps.length - 1)
    if (input.step === 'use') expect(input.relation).toBe('update')
    await input.prepare({ stage: input.step }, [input.step])
    return { kind: 'answered', choice, confidence: 1,
      probabilities: Object.fromEntries(options[input.step].map(k => [k, Number(choice === k)])) }
  }, new AbortController().signal)
  expect(steps).toEqual(['scope', 'relation', 'use'])
  expect(result).toEqual({ kind: 'answered', relation: 'update', use: 'left' })
  expect(store.settle).toHaveBeenCalledTimes(3)
})

const options = {
  scope: ['comparable', 'complementary', 'independent', 'unknown'],
  relation: ['retelling', 'coexist', 'correction', 'update', 'unresolved', 'answer', 'support', 'cause', 'derivation', 'unknown'],
  use: ['left', 'right', 'both', 'dispute', 'insufficient', 'unknown'],
}

function scripted(script: string[], calls: ComparisonInput[], confidence = 1) {
  return async (_agent: Agent, input: ComparisonInput) => {
    calls.push(input)
    const choice = script.shift()
    if (!choice) throw new Error('extra decision')
    if (!await input.prepare({}, [input.step])) return { kind: 'unknown' as const, reason: 'unprepared-response' }
    return { kind: 'answered' as const, choice, confidence,
      probabilities: Object.fromEntries(options[input.step].map(k => [k, Number(k === choice)])) }
  }
}

it.each(['independent', 'unknown', 'complementary'])('does not classify a %s pair as a conflict', async (scope) => {
  const calls: ComparisonInput[] = []
  const result = await compareAndSettle({} as Agent, 'write', {
    left: material.left, right: material.right, isCurrent: () => true, purpose: 'write',
  }, journal(), scripted([scope], calls), new AbortController().signal)
  expect(result).toEqual({ kind: 'answered', relation: scope })
  expect(calls.map(c => c.step)).toEqual(['scope'])
})

it.each(options.use)('reuses the relation only, choosing %s for this question', async (use) => {
  const calls: ComparisonInput[] = []
  const result = await compareAndSettle({} as Agent, 'read', { ...material, relation: 'unresolved' }, journal(),
    scripted([use], calls), new AbortController().signal)
  expect(result).toEqual({ kind: 'answered', relation: 'unresolved', use })
  expect(calls.map(c => [c.step, c.relation, c.question])).toEqual([['use', 'unresolved', material.question]])
})

it('does not fall back to a new pair when a later step exceeds the budget', async () => {
  const calls: ComparisonInput[] = []
  const compare = scripted(['comparable'], calls)
  const result = await compareAndSettle({} as Agent, 'size', material, journal(), (agent, input) => input.step === 'scope'
    ? compare(agent, input) : Promise.resolve({ kind: 'unknown' as const, reason: 'request-budget' }), new AbortController().signal)
  expect(result).toEqual({ kind: 'unknown', reason: 'request-budget' })
})

it('does not advance below a choice-specific confidence limit', async () => {
  const calls: ComparisonInput[] = []
  const result = await compareAndSettle({} as Agent, 'uncertain', { ...material, minChoiceConfidence: 0.75 }, journal(),
    scripted(['comparable'], calls, 0.7), new AbortController().signal)
  expect(result).toEqual({ kind: 'answered', relation: 'unknown' })
  expect(calls).toHaveLength(1)
})

it.each(['retelling', 'coexist', 'correction', 'update', 'unresolved', 'answer', 'support', 'cause', 'derivation', 'unknown'])('keeps a %s decision separate from use', async (relation) => {
  const calls: ComparisonInput[] = []
  const result = await compareAndSettle({} as Agent, 'written', {
    purpose: 'write', left: material.left, right: material.right, isCurrent: () => true,
  }, journal(), scripted(['comparable', relation], calls), new AbortController().signal)
  expect(calls.map(item => item.step)).toEqual(['scope', 'relation'])
  expect(calls.every(item => !('question' in item))).toBe(true)
  expect(result).toEqual({ kind: 'answered', relation })
})

it('does not interpret a tied distribution or a failed relation as permission to choose a side', async () => {
  for (const failure of ['tie', 'invalid-response']) {
    const store = journal()
    const seen: string[] = []
    const result = await compareAndSettle({} as Agent, 'ambiguous', material, store, async (_agent, input) => {
      seen.push(input.step)
      await input.prepare({}, [input.step])
      if (input.step === 'scope') return { kind: 'answered', choice: 'comparable', probabilities, confidence: 0.9 }
      if (failure !== 'tie') return { kind: 'unknown', reason: failure }
      const tied = Object.fromEntries(options.relation.map(k => [k, k === 'update' || k === 'correction' ? 0.5 : 0]))
      return { kind: 'answered', choice: 'update', confidence: 0.5, probabilities: tied }
    }, new AbortController().signal)
    expect(seen).toEqual(['scope', 'relation'])
    expect(result).toEqual(failure === 'tie' ? { kind: 'answered', relation: 'unknown' } : { kind: 'unknown', reason: failure })
    expect(store.stop).toHaveBeenCalledTimes(failure === 'tie' ? 0 : 1)
  }
})
