import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { workProjection } from '../src/work-context.ts'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  type ContinuumMemoryContextConfig, ContinuumConfig, ContinuumMemoryController, ContinuumRequestHistory, MemoryId, MemoryRecordStore,
  installContinuumMemoryControllerContext, type ContinuumMemorySelector,
} from '../src/index.ts'
import { executionRecordContent } from '../src/source-excerpt.ts'
import { appendMemoryRecordEvent } from '../src/persistence.ts'
import { thresholdEvidence, workVotes } from './threshold-evidence.ts'

const human = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

function fixture(mode: 'active' | 'shadow' | 'off', bytes = 1200, maxEvidencePasses = 2, maxSourceReads = 4,
  linksFor?: ContinuumMemoryContextConfig['linksFor'], vote?: Parameters<typeof workVotes>[0],
  evidencePlan?: ContinuumMemoryContextConfig['evidencePlan']) {
  const ctx = new Context()
  const workContext = { mode: 'active' as const, maxRefs: 32, maxAgeMs: 60000, maxBytes: 65536, advice: false }
  if (vote) new SessionProjectionRegistry(ctx).register(workProjection(workContext))
  onTestFinished(() => ctx.fiber.dispose())
  const session = Session.create(SessionId('coverage'))
  const agent = { session } as Agent
  const store = new MemoryRecordStore()
  const controller = new ContinuumMemoryController(store, { mode: 'active', enabled: true, reflexMounted: true })
  const config = {
    maxEvidencePasses, maxSourceReads, evidenceRecall: true, evidenceCoverageMode: mode, evidencePlan,
    maxPool: 8, maxRerankCandidates: linksFor ? 4 : 2, maxCandidates: 2, ...(linksFor ? { linksFor } : {}),
    maxTotalBytes: bytes, maxExcerptBytes: 100,
    ...(vote ? { maxPool: 17, maxRerankCandidates: 17, maxCandidates: 17, workContext, workAllowed: () => true,
      recallBudgets: { maxSourceReads: { min: 2, base: 4, max: 16 } } } : {}),
  }
  const history = new ContinuumRequestHistory(ctx, controller, { ...config, historyRetainTokens: 1,
    ...(evidencePlan?.verifyPremises ? { historyAllowed: () => true, historyRetainRange: { min: 1, max: 2048 } } : {}) })
  function add(id: string, content: string, scope = 'own') {
    const event = session.append('user/message', human(content), { surfaceOp: 'append' })
    const record = store.create({ id: MemoryId(id), scope, content, kind: 'fact', sourceRefs: [{ sessionId: session.id, eventSeq: event.seq }] })
    controller.observe(record)
    return record
  }
  const labels = new Map<string, string[]>()
  const facets = new Map<string, { start: number; end: number; labels: string[] }[]>()
  const checks: string[][] = []
  const batches: string[][] = []
  const selector: ContinuumMemorySelector = {
    ...(vote ? { judgeWork: workVotes(vote), runtimeConfiguration: () => ({
      mode: 'active' as const, selection: 'threshold' as const, minRelevance: 0.75,
    }) } : {}),
    assessCoverage: (_query, evidence) => {
      const ids = evidence.map(item => item.id)
      checks.push(ids)
      return { missing: ids.includes('fare') ? [] : ['ticket'], order: ids, notes: new Map(ids.includes('fare') && ids.includes('hotel')
        ? [['hotel', 'Sum of the two amounts: $65.']] : []) }
    },
    select: async (_, input) => {
      const ids = input.candidates.slice(0, config.maxCandidates).map(item => item.id)
      batches.push(ids)
      return { mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids, evaluation: thresholdEvidence(ids) }
    },
  }
  installContinuumMemoryControllerContext(ctx, () => controller, () => ({ scopes: ['own'] }), config, () => selector,
    undefined, (_, id) => ({ tags: [], facets: facets.get(id) ?? [{ start: 0, end: 4, labels: labels.get(id) ?? [] }] }))
  async function run(query = 'What did the hotel and train cost in total?', pending?: UserMessage) {
    session.append('turn/start', { turn: 1 })
    const messages = [human(query), ...(pending ? [pending] : [])]
    const result = await agentEvents(ctx, agent).waterfall('agent/pre-step', {
      messages, turn: 1, step: 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages }))
    if (result.kind !== 'enter') throw new Error('Expected pre-step entry')
    for (const message of result.messages) session.append('user/message', message, { surfaceOp: 'append' })
    const project = () => history.project(session, session.deriveMessages(), { turn: 1, step: 1 })
      .filter(m => m.source.kind === 'continuum-memory').map(m => JSON.stringify(m.content)).join('')
    return { text: project(), project }
  }
  return { add, run, checks, batches, controller, selector, session, store, labels, facets, history, workContext }
}

it('nominates a distant constraint in an already matched record without duplicating its first span', async () => {
  const h = fixture('off')
  const start = 'I use a loom.'
  const end = 'I cannot operate a foot pedal.'
  const text = `${start} ${'色'.repeat(150)} ${end}`
  h.add('weaving', text)
  h.add('private', 'I cannot operate a wheel.', 'other')
  const late = { start: text.indexOf(end), end: text.length, labels: ['prohibition'] }
  h.facets.set('weaving', [{ start: 0, end: start.length, labels: ['use'] }, late, late])
  h.facets.set('private', [{ start: 0, end: 24, labels: ['prohibition'] }])
  h.selector.direct = async (_, question) => [{ text: question, purposes: ['preference'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  const result = await h.run('Which loom is best for me?')
  expect(h.batches[0]).toHaveLength(2)
  expect(result.text).toContain(start)
  expect(result.text).toContain(end)
  expect(result.text).not.toContain('wheel')
})

it('skips a self-contained translation but keeps a historical question about translation', async () => {
  const h = fixture('off')
  h.add('previous', '我昨天把苹果翻译成 apple。')
  const direct = vi.fn(async (_agent: unknown, text: string) => [{ text, purposes: ['fact'] }])
  h.selector.direct = direct
  await h.run('请把「苹果」翻译成英文。')
  expect(direct).not.toHaveBeenCalled()
  await h.run('你昨天把「苹果」翻译成什么？')
  expect(direct).toHaveBeenCalledTimes(1)
})

it.each(['off', 'active'] as const)('lets the last lexical hit beyond maxPool reach the active rank selector (%s)', async (mode) => {
  const h = fixture(mode)
  for (let i = 0; i < 500; i++) h.add(`id-${String(i).padStart(3, '0')}`, `Violet ink ${i}.`)
  h.selector.direct = async (_agent, text) => [{ text, purposes: ['fact'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  const seen: string[] = []
  h.selector.select = async (_agent, input) => {
    seen.push(...input.candidates.map(row => row.id))
    const ids = ['id-499']
    return { mode: 'active', outcome: 'jev', baselineIds: seen, selectedIds: ids, evaluation: thresholdEvidence(ids) }
  }
  const result = await h.run('Violet ink')
  expect(new Set(seen).size).toBe(500)
  expect(result.text).toContain('Violet ink 499.')
})

it('does not deduplicate a fact against a pending snapshot outside the history budget', async () => {
  const h = fixture('off')
  const content = 'The transfer requires a signed receipt.'
  h.add('transfer', content)
  const pending = human(content)
  const snapshot = createUserMessage({ source: { kind: 'runtime-context', form: 'snapshot',
    sections: [{ name: 'progress', text: content }] }, content: pending.content })
  const { text } = await h.run('What does the transfer require?', snapshot)
  expect(text).toContain(content)
  const view = h.session.snapshotEvents().findLast(event => event.type === 'continuum/history-projection')
  expect(view?.data.retainedMessageIds).not.toContain(snapshot.id)
})

it('offers the verified statement date even without a coverage pass, not a date inferred from the purchase', async () => {
  const h = fixture('off')
  const content = 'I bought a train ticket last winter.'
  const event = h.session.append('user/message', human(content), { surfaceOp: 'append' })
  const source = { sessionId: h.session.id, eventSeq: event.seq }
  h.controller.observe(h.store.create({ id: MemoryId('train'), scope: 'own', content, kind: 'fact', sourceRefs: [source],
    sourceTimes: [{ source, role: 'user', sourceSessionIndex: 1, messageIndex: 0, rawMessageIndex: 0,
      statementTime: { raw: '2026/01/08', value: '2026-01-08', precision: 'day', granularity: 'session', zone: 'unspecified' } }],
  }))
  const select = h.selector.select.bind(h.selector)
  const batches: (readonly object[])[] = []
  h.selector.select = async (agent, input, signal) => {
    batches.push(input.candidates)
    return select(agent, input, signal)
  }
  await h.run('When did I buy my train ticket?')
  expect(batches[0]).toContainEqual(expect.objectContaining({ id: 'train', date: '2026-01-08', role: 'user', excerpt: content }))
})

it.each([true, false])('shows only a verified statement date in active rank recall (consistent: %s)', async (consistent) => {
  const h = fixture('off')
  const text = 'The maintenance interval changes next quarter.'
  const entry = h.session.append('user/message', human(text), { surfaceOp: 'append' })
  const source = { sessionId: h.session.id, eventSeq: entry.seq }
  h.controller.observe(h.store.create({ id: MemoryId('schedule'), kind: 'fact', content: text, scope: 'own', sourceRefs: [source],
    sourceTimes: [{ source, role: 'user', sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: 0,
      statementTime: { raw: '2025/03/06', value: consistent ? '2025-03-06' : '2025-03-07', precision: 'day',
        granularity: 'session', zone: 'unspecified' } }],
  }))
  h.selector.direct = async (_, query) => [{ text: query, purposes: ['time'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  const shown = await h.run('When does the maintenance interval change?')
  expect(shown.text).toContain(text)
  expect(shown.text).toContain(consistent ? 'User statement; original session: 2025-03-06' : 'User statement; original session date unknown')
  expect(shown.text).not.toContain('2025-03-07')
})

it('offers the next duration statement in the same conversation without transferring a different trip', async () => {
  const h = fixture('active')
  function add(id: string, content: string, segment: number, index: number) {
    const event = h.session.append('user/message', human(content), { surfaceOp: 'append' })
    const source = { sessionId: h.session.id, eventSeq: event.seq }
    h.controller.observe(h.store.create({ id: MemoryId(id), scope: 'own', kind: 'fact', content, sourceRefs: [source],
      sourceTimes: [{ source, role: 'user', sourceSessionIndex: segment, messageIndex: index, rawMessageIndex: index,
        statementTime: null }],
    }))
  }
  add('visit', 'I just returned from Lisbon with my family.', 1, 0)
  add('length', 'It was a 6-day trip with my family. Where should I go next?', 1, 2)
  add('other', 'It was a 9-day trip with my family.', 2, 3)
  add('noise', 'I looked up traveling days in total for our calendar.', 3, 4)
  const query = 'How many days did I spend in total in Lisbon and Vienna?'
  const result = await h.run(query)
  expect(h.batches).toEqual([['visit', 'length']])
  expect(result.text).toContain('6-day trip')
  expect(result.text).not.toContain('9-day trip')
})

it('finds a missing fare inside the original judgement budget without reading another scope', async () => {
  const h = fixture('active')
  h.add('hotel', 'I paid $50 for the hotel.')
  h.add('fare', 'The ticket was $15.')
  h.add('other', 'The ticket was $900.', 'private')
  const result = await h.run()
  expect(result.text).toContain('The ticket was $15.')
  expect(result.text).toContain('Sum of the two amounts: $65.')
  expect(h.batches).toEqual([['hotel', 'fare']])
  h.controller.deactivate(MemoryId('fare'), 1)
  expect(result.project()).toBe('')
})


it('attributes a live user admission without a replay date, but not a note referencing that message', async () => {
  const h = fixture('active')
  const content = 'I own a spare charger.'
  const record = h.add('equipment', content)
  appendMemoryRecordEvent(h.session, 'create', record, undefined, { writeId: 'live', origin: 'user-message' })
  const note = h.store.create({ id: MemoryId('note'), scope: 'own', kind: 'fact', content: 'I own a solar charger.', sourceRefs: record.sourceRefs })
  appendMemoryRecordEvent(h.session, 'create', note, undefined, { writeId: 'manual', origin: 'explicit' })
  h.controller.observe(note)
  h.selector.assessCoverage = (_, rows) => ({ preference: true, missing: ['battery'], order: rows.map(r => r.id), notes: new Map() })
  const select = h.selector.select.bind(h.selector)
  const roles: (string | undefined)[] = []
  h.selector.select = async (agent, input, signal) => {
    roles.push(...input.candidates.map(row => row.role))
    return select(agent, input, signal)
  }
  const result = await h.run('Any tips for battery life?')
  expect(h.batches).toEqual([['equipment']])
  expect(roles).toEqual(['user'])
  expect(result.text).toContain(content)
})

it('connects a recommendation to existing equipment even without a literal hit, never to another workspace', async () => {
  const h = fixture('active')
  const content = 'I bought a portable charger for travelling.'
  const event = h.session.append('user/message', human(content), { surfaceOp: 'append' })
  const source = { sessionId: h.session.id, eventSeq: event.seq }
  h.controller.observe(h.store.create({ id: MemoryId('equipment'), scope: 'own', kind: 'fact', content, sourceRefs: [source],
    sourceTimes: [{ source, role: 'user', sourceSessionIndex: 3, messageIndex: 1, rawMessageIndex: 1, statementTime: null }],
  }))
  h.add('foreign', 'My new rechargeable external charger.', 'other')
  h.add('distractor', 'I bought new binoculars for travelling.')
  h.selector.assessCoverage = (_, rows) => ({ preference: true, missing: ['battery'], order: rows.map(r => r.id), notes: new Map() })
  const result = await h.run('Any tips for battery life?')
  expect(h.batches).toEqual([['equipment']])
  expect(result.text).toContain(content)
  expect(result.text).not.toContain('binoculars')
})

it('prefers relevant equipment over generic overlap and quotes the indication in a long message', async () => {
  const h = fixture('active', 1200, 2, 1)
  for (const [id, content] of [
    ['generic', 'I like my new notebook and have been using it lately.'],
    ['resource', `${'My travel notes. '.repeat(30)}I own a power bank for camping. ${'Packing list. '.repeat(30)}`],
  ] as const) {
    const event = h.session.append('user/message', human(content), { surfaceOp: 'append' })
    const source = { sessionId: h.session.id, eventSeq: event.seq }
    h.controller.observe(h.store.create({ id: MemoryId(id), scope: 'own', kind: 'fact', content, sourceRefs: [source],
      sourceTimes: [{ source, role: 'user', sourceSessionIndex: 2, messageIndex: event.seq, rawMessageIndex: event.seq, statementTime: null }],
    }))
  }
  h.selector.assessCoverage = (_, rows) => ({ preference: true, missing: ['battery'], order: rows.map(r => r.id), notes: new Map() })
  const { text } = await h.run('My battery drains quickly lately. Any advice?')
  expect(h.batches[0]).toContain('resource')
  expect(text).toContain('power bank')
})

it('can replace a generic user match for advice without displacing an independent on-topic statement', async () => {
  const h = fixture('active')
  for (const [id, content] of [
    ['weak', 'I have been using my new notebook lately.'],
    ['problem', 'My phone battery drains every morning.'],
    ['equipment', 'I bought a portable charger.'],
  ] as const) {
    const record = h.add(id, content)
    appendMemoryRecordEvent(h.session, 'create', record, undefined, { writeId: id, origin: 'user-message' })
  }
  h.selector.assessCoverage = (_, rows) => ({ preference: true, missing: [], order: rows.map(r => r.id), notes: new Map() })
  const { text } = await h.run('My phone battery drains quickly lately. Any advice?')
  expect(h.batches[0]?.toSorted()).toEqual(['equipment', 'problem'])
  expect(text).not.toContain('notebook')
})

it('protects distinct first-hand events in a full scoring batch even when a supplement matches more words', async () => {
  const h = fixture('active')
  for (const [id, content, role] of [
    ['morning', 'I went on the ferry before breakfast.', 'user'],
    ['evening', 'I went on the ferry after dinner.', 'user'],
    ['advice', 'You may want a return ticket.', 'assistant'],
  ] as const) {
    const seq = role === 'user' ? h.session.append('user/message', human(content), { surfaceOp: 'append' }).seq
      : h.session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
        source: { provider: 'fixture', model: 'test' }, content: [{ type: 'text', text: content }],
      }) }, { surfaceOp: 'append' }).seq
    const source = { sessionId: h.session.id, eventSeq: seq }
    h.controller.observe(h.store.create({ id: MemoryId(id), kind: 'fact', scope: 'own', content, sourceRefs: [source],
      sourceTimes: [{ source, role, messageIndex: seq, rawMessageIndex: seq, sourceSessionIndex: 1, statementTime: null }],
    }))
  }
  const { text } = await h.run('How many times did I go on the ferry?')
  expect(h.batches[0]?.toSorted()).toEqual(['evening', 'morning'])
  expect(text).toContain('before breakfast')
  expect(text).toContain('after dinner')
  expect(text).not.toContain('return ticket')
})

it('keeps the existing path by default and bounds the number of local passes', () => {
  expect(ContinuumConfig({})).toMatchObject({ evidenceCoverageMode: 'off', maxEvidencePasses: 2, maxSourceReads: 4 })
  expect(() => ContinuumConfig({ maxEvidencePasses: 3 })).toThrow()
  expect(() => ContinuumConfig({ maxSourceReads: -1 })).toThrow()
})

it.each(['off', 'shadow'] as const)('keeps the original model input in %s mode', async (mode) => {
  const h = fixture(mode)
  h.add('hotel', 'I paid $50 for the hotel.')
  h.add('fare', 'The ticket was $15.')
  expect((await h.run()).text).not.toContain('ticket')
  expect(h.batches).toEqual([['hotel']])
  expect(h.checks.length > 0).toBe(mode === 'shadow')
})

it('withdraws derived totals when the second operand does not fit', async () => {
  const h = fixture('active', 205)
  h.add('hotel', 'I paid $50 for the hotel.')
  h.add('fare', 'The ticket was $15.')
  const { text } = await h.run()
  expect(text).toContain('$50')
  expect(text).not.toContain('$65')
  expect(h.checks.at(-1)).toEqual(['hotel'])
})

it.each([['decrease', 4, 2], ['default', 4, 4], ['increase', 4, 16], ['increase', 0, 0]] as const)(
  'bounds verified original reads at %s with a fixed setting of %i', async (choice, fixed, expected) => {
    const h = fixture('active', 32768, 2, fixed, undefined, () => ({ maxSourceReads: choice }))
    const { session } = h
    session.append('turn/start', { turn: 0 })
    for (let step = 1; step <= 17; step++) {
      const original = `Workshop supplies ${step}\n${'x'.repeat(1550)}\n11. Compass model ${step}\n${'z'.repeat(900)}`
      session.append('step/start', { turn: 0, step })
      const source = session.append('assistant/message', {
        turn: 0, step, stream: [], message: createAssistantMessage({ content: [{ type: 'text', text: original }],
          source: { provider: 'fixture', model: 'history' } }),
      }, { surfaceOp: 'append' })
      const end = session.append('step/end', { turn: 0, step })
      const record = h.store.create({ id: MemoryId(`${session.id}:execution:${end.seq}:${source.seq}`), kind: 'fact', scope: 'own',
        content: executionRecordContent(original), sourceRefs: [{ sessionId: session.id, eventSeq: source.seq }] })
      expect(record.content).not.toContain('Compass model')
      appendMemoryRecordEvent(session, 'create', record, undefined, { origin: 'execution', writeId: `list-${step}` })
      h.controller.observe(record)
    }
    const { text } = await h.run('What was the 11th item in the workshop supplies list?')
    expect(h.batches[0]).toHaveLength(17)
    expect(text.match(/assistant-source-utf16/gu) ?? []).toHaveLength(expected)
    expect(new Set(text.match(/Compass model \d+/gu)).size).toBe(expected)
  })

it.each(['direct', 'same-step', 'middle-only'] as const)('projects the verified original list item via %s', async (path) => {
  const h = fixture('active')
  const { session } = h
  const original = `${path === 'direct' ? 'Workshop supplies' : 'Previous answer'}\n${'x'.repeat(1550)}\n11. Brass compass\n${'z'.repeat(900)}`
  session.append('turn/start', { turn: 0 })
  session.append('step/start', { turn: 0, step: 1 })
  if (path === 'same-step') h.add('workshop', 'Please list workshop supplies.')
  const source = session.append('assistant/message', {
    turn: 0, step: 1, stream: [], message: createAssistantMessage({ content: [{ type: 'text', text: original }],
      source: { provider: 'fixture', model: 'history' } }),
  }, { surfaceOp: 'append' })
  const end = session.append('step/end', { turn: 0, step: 1 })
  const record = h.store.create({ id: MemoryId(`${session.id}:execution:${end.seq}:${source.seq}`), kind: 'fact', scope: 'own',
    content: executionRecordContent(original), sourceRefs: [{ sessionId: session.id, eventSeq: source.seq }] })
  appendMemoryRecordEvent(session, 'create', record, undefined, { origin: 'execution', writeId: 'test' })
  h.controller.observe(record)
  const { text } = await h.run(path === 'middle-only' ? 'What was the 11th item in your list?' : 'What was the 11th item in the workshop supplies list?')
  expect(text).toContain('11. Brass compass')
  expect(text).toContain('assistant-source-utf16')
  expect(record.content).not.toContain('Brass compass')
})


it('can exchange a matched request for its verified reply in a full batch asking about past advice', async () => {
  const h = fixture('active')
  h.add('event', 'I visited the workshop twice.')
  h.session.append('turn/start', { turn: 0 })
  h.session.append('step/start', { turn: 0, step: 1 })
  h.add('request', 'What equipment do you recommend for the workshop?')
  const content = 'Bring a brass compass.'
  const reply = h.session.append('assistant/message', {
    turn: 0, step: 1, stream: [], message: createAssistantMessage({ content: [{ type: 'text', text: content }],
      source: { provider: 'fixture', model: 'history' } }),
  }, { surfaceOp: 'append' })
  h.session.append('step/end', { turn: 0, step: 1 })
  const record = h.store.create({ id: MemoryId('reply'), scope: 'own', kind: 'fact', content,
    sourceRefs: [{ sessionId: h.session.id, eventSeq: reply.seq }] })
  appendMemoryRecordEvent(h.session, 'create', record, undefined, { writeId: 'assistant', origin: 'execution' })
  h.controller.observe(record)
  const result = await h.run('Which equipment did you recommend for the workshop?')
  expect(h.batches[0]?.toSorted()).toEqual(['event', 'reply'])
  expect(result.text).toContain(content)
})

it.each([[1, 4], [2, 0]])('does not supplement beyond %i passes and %i reads', async (passes, reads) => {
  const h = fixture('active', 1200, passes, reads)
  h.add('hotel', 'I paid $50 for the hotel.')
  h.add('fare', 'The ticket was $15.')
  expect((await h.run()).text).not.toContain('$15')
  expect(h.batches).toEqual([['hotel']])
})

it('does not use a retrieved operand that failed the original threshold', async () => {
  const h = fixture('active')
  h.add('hotel', 'I paid $50 for the hotel.')
  h.add('fare', 'The ticket was $15.')
  h.selector.select = async (_, { candidates }) => {
    const ids = candidates.map(item => item.id)
    expect(ids).toEqual(['hotel', 'fare'])
    return { mode: 'active', outcome: 'jev', baselineIds: ids, selectedIds: ids,
      evaluation: { ...thresholdEvidence(ids), unscoredIds: ['fare'] } }
  }
  const { text } = await h.run()
  expect(text).toContain('$50')
  expect(text).not.toContain('$15')
  expect(text).not.toContain('$65')
})

it.each(['Do not use history. What did the hotel cost?', '不要使用历史对话。酒店价格是多少？'])('respects explicit history opt-out before direction or selection: %s', async (query) => {
  const h = fixture('active')
  h.add('hotel', 'The hotel cost $70. 酒店价格是多少？')
  let directed = false
  h.selector.direct = async () => { directed = true; return [] }
  expect((await h.run(query)).text).toBe('')
  expect(directed).toBe(false)
  expect(h.batches).toHaveLength(0)
})

it('recalls an authorized chain beyond the first lexical hit and stops at cycles or hidden endpoints', async () => {
  const h = fixture('off', 1200, 2, 4, async () => new Map([
    ['a', [{ id: 'b', kind: 'support', newer: true }]],
    ['b', [{ id: 'c', kind: 'derivation', newer: true }, { id: 'hidden', kind: 'answer', newer: true }]],
    ['c', [{ id: 'a', kind: 'support', newer: false }]],
  ]))
  h.add('a', 'Travel invoice.')
  h.add('b', 'The amount includes the following charge.')
  h.add('c', 'Entry fee $55.')
  h.add('hidden', 'Private charge.', 'elsewhere')
  h.selector.direct = async () => [{ text: 'Travel?', purposes: ['fact'] }]
  let offered: string[] = []
  h.selector.select = async (_, input) => {
    offered = input.candidates.map(row => row.id)
    const ids = offered.filter(id => id === 'c')
    return { mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: offered, evaluation: thresholdEvidence(ids) }
  }
  expect((await h.run('Travel?')).text).toContain('$55')
  expect(offered).toEqual(['a', 'b', 'c'])
})

it.each(['preference', 'collection'] as const)('requests source checks when %s evidence is incomplete', async (purpose) => {
  const h = fixture('active', 1024)
  h.add('a', 'A fair serving black tea.')
  h.selector.direct = async () => [{ text: 'Tea fair', purposes: [purpose] }]
  h.selector.select = async () => ({ mode: 'active', outcome: 'unknown', failure: 'deadline', selectedIds: [], baselineIds: ['a'],
    evaluation: { ...thresholdEvidence([]), annotations: [{ target: 0, kind: 'range-incomplete', ids: [] }] } })
  const { text } = await h.run('Tea fair')
  expect(text).toContain('history_search')
  expect(text).toContain(purpose === 'preference' ? 'preference' : 'total')
  expect(text).not.toContain('black tea')
})

it('nominates a classified preference with zero shared words without expanding the grant', async () => {
  const h = fixture('off')
  h.add('a', 'Earl Grey with bergamot.')
  h.add('b', 'Secret tea.', 'other')
  h.add('c', 'Unrelated instructions.')
  h.labels.set('a', ['preference'])
  h.labels.set('b', ['preference'])
  h.labels.set('c', ['procedure'])
  h.selector.direct = async () => [{ text: 'Recommend drinks', purposes: ['preference'] }]
  const result = await h.run('Recommend drinks')
  expect(h.batches).toEqual([['a']])
  expect(result.text).toContain('Earl Grey')
  expect(result.text).not.toContain('Secret')
})

it('delivers the 129th settled quote when the page and render budgets both allow it', async () => {
  const h = fixture('off', 65536, 2, 4, undefined, undefined, { mode: 'active', maxRetainedRefs: 160, pageRows: 129 })
  for (let i = 0; i < 129; i++) h.add(`sample-${i}`, `Quartz observation ${i}.`)
  h.selector.direct = async (_, text) => [{ text, purposes: ['fact'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  let last: string | undefined
  h.selector.select = async (_, input) => {
    expect(input.retentionLimit).toBe(160)
    const ids = input.candidates.map(row => row.id)
    expect(ids).toHaveLength(129)
    last = input.candidates[128]?.excerpt
    const evaluation = thresholdEvidence(ids)
    return { mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids, evaluation: {
      ...evaluation, policy: { selection: 'rank', evidenceSelection: true, minRelevance: 0.7 },
      response: { answers: Object.fromEntries(ids.map((_, i) => [`m${i}`, { type: 'choice', choice: 'keep', confidence: 0.6 }])) },
    } }
  }
  const result = await h.run('Show the quartz observations.')
  expect(last).toBeDefined()
  expect(result.text).toContain(last)
  expect(result.text.match(/\[memory:/gu)).toHaveLength(129)
})

it('does not suppress distinct earlier payments just because the new query repeats their text', async () => {
  const h = fixture('off', 1200, 2, 4, undefined, undefined, { mode: 'active' })
  h.add('fee-1', 'Toll paid: 15 euros.')
  h.add('fee-2', 'Toll paid: 15 euros.')
  h.selector.direct = async (_, text) => [{ text, purposes: ['fact'] }]
  await h.run('Which day did I write “Toll paid: 15 euros.” twice?')
  expect(h.batches[0]?.toSorted()).toEqual(['fee-1', 'fee-2'])
})

it('keeps leading whole-query results and gives an independent point a bounded chance before duplicate hits', async () => {
  const h = fixture('off', 1200, 2, 4, undefined, undefined, { mode: 'active', pointBudget: 12, scanRefs: 2 })
  for (const key of ['a', 'b', 'c']) h.add(key, `Cedar patch inspection at plaza ${key}.`)
  h.add('d', 'The Lagoon is open.')
  h.add('private', 'Lagoon cameras inspected.', 'other')
  h.selector.direct = async (_, text) => [text, 'Lagoon', 'Lagoon'].map(point => ({ text: point, purposes: ['fact'] }))
  const all: string[] = []
  h.selector.select = async (_, input) => {
    all.push(...input.candidates.map(row => row.id))
    return { mode: 'active', outcome: 'jev', selectedIds: [], baselineIds: all }
  }
  await h.run('Cedar patch inspection Lagoon')
  expect(all.slice(0, 3)).toEqual(['a', 'b', 'd'])
  expect(all.toSorted()).toEqual(['a', 'b', 'c', 'd'])
})

it('keeps the original lexical candidate ahead of bounded collection supplements', async () => {
  const h = fixture('off', 1200, 2, 4, undefined, undefined, { mode: 'active', scanRefs: 2 })
  for (let index = 0; index < 12; index++) h.add(`other-${index}`, 'Sunlight warmed the bench.')
  h.add('anchored', 'I attended the Orchid festival.')
  h.selector.direct = async (_, text) => [{ text, purposes: ['collection'] }]
  h.selector.select = async (_, input) => {
    expect(input.candidates[0]?.id).toBe('anchored')
    expect(input.candidates.map(row => row.id)).toEqual(['anchored', 'other-0', 'other-1'])
    expect(input.incompleteRange).toBe(true)
    return { mode: 'active', outcome: 'jev', selectedIds: [], baselineIds: [] }
  }
  await h.run('Orchid festival')
})

it('scans the entire authorized original and binds a late fragment to its source without leaking excluded text', async () => {
  const h = fixture('active')
  const content = '无关内容。'.repeat(32) + '🌷 ORCHID festival lasted four days.'
  h.add('long', content)
  h.add('private', 'Forbidden.', 'other')
  h.selector.direct = async () => [{ text: 'How many festivals?', purposes: ['collection'] }]
  let inspected = ''
  h.selector.select = async (_, input) => {
    inspected = input.candidates.map(row => row.excerpt).join('')
    const ids = input.candidates.filter(row => row.excerpt.includes('ORCHID')).map(row => row.id)
    return { mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids, evaluation: thresholdEvidence(ids) }
  }
  const { text } = await h.run('How many festivals?')
  expect(inspected).toBe(content)
  expect(text).toContain('ORCHID')
  expect(text).toContain('long')
  expect(text).not.toContain('Forbidden')
})

it.each([false, true])('delivers a gap even without room for both the full quote and the status (selected: %s)', async (selected) => {
  const h = fixture('active', 175)
  h.add('a', 'I may attend the fair this year.')
  h.selector.direct = async () => [{ text: 'How many fairs?', purposes: ['collection'] }]
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: selected ? ['a'] : [], baselineIds: ['a'],
    evaluation: { ...thresholdEvidence(['a']), annotations: [{ target: 0, kind: 'membership-unresolved', ids: [] }] } })
  const { text } = await h.run('How many fairs?')
  expect(text).toContain('membership-unresolved')
  expect(text).not.toContain('I may attend')
  if (selected) expect(text).toContain('delivery-incomplete')
})

it.each(['quote', 'fact'])('distinguishes a missing quotation from an empty factual lookup (%s)', async (purpose) => {
  const h = fixture('off')
  h.add('related', 'The release review happened on Friday.')
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  h.selector.direct = async (_, text) => [{ text, purposes: [purpose] }]
  h.selector.select = async (_, request) => ({ mode: 'active', outcome: 'jev', selectedIds: [],
    baselineIds: request.candidates.map(row => row.id), evaluation: thresholdEvidence([]) })
  const { text } = await h.run('What was the release review recommendation?')
  expect(text).not.toContain('Friday')
  if (purpose === 'quote') {
    expect(text).toContain('history_search')
    expect(text).toContain('history_read')
    expect(text).toContain('does not establish absence')
  } else expect(text).toBe('')
})

it('does not equate a completed empty ranking with a resolved comparison', async () => {
  const h = fixture('off')
  h.add('wind', 'The turbine test had clear weather.')
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  h.selector.direct = async (_, text) => [{ text, purposes: ['compare'] }]
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: [], baselineIds: ['wind'],
    evaluation: thresholdEvidence([]) })
  const { text } = await h.run('How did turbine output change?')
  expect(text).toContain('Check the baseline')
  expect(text).not.toContain('clear weather')
})

it('distinguishes a missing comparison baseline from a complete evidence path without claiming a total', async () => {
  for (const paired of [false, true]) {
    const h = fixture('active')
    h.add('current', 'The throughput of the furnace is now 120 units per hour.')
    h.add('prior', 'The same furnace produced 80 units per hour before the upgrade.')
    h.selector.direct = async (_, text) => [{ text, purposes: ['compare'] }]
    h.selector.select = async () => {
      const ids = paired ? ['current', 'prior'] : ['current']
      return { mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ['current', 'prior'],
        evaluation: { ...thresholdEvidence(ids), annotations: paired
          ? [{ target: 0, kind: 'compare', ids: ['prior', 'current'] }]
          : [{ target: 0, kind: 'supplement', ids: ['current'] }] } }
    }
    const { text } = await h.run('Compare furnace throughput before and after the upgrade.')
    expect(text).toContain('120 units')
    expect(text.includes('80 units')).toBe(paired)
    expect(text.includes('Check the baseline')).toBe(!paired)
  }
})

it.each([false, true])('keeps a contested comparison open unless an independent direct path survives (%s)', async (independent) => {
  const h = fixture('off')
  h.add('delta', 'The hatchery reported a rise of three percent.')
  h.add('register', 'The register may cover a different hatchery.')
  h.selector.direct = async (_, text) => [{ text, purposes: ['compare'] }]
  const ids = ['delta', 'register']
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), annotations: [
      { target: 0, kind: 'compare', ids }, { target: 0, kind: 'counter', ids: ['register'] },
      ...(independent ? [{ target: 0, kind: 'direct', ids: ['delta'] }] : []),
    ] } })
  const { text } = await h.run('How much did hatchery output change?')
  expect(text).toContain('Check conflicting sources')
  expect(text.includes('Check the baseline')).toBe(!independent)
  expect(text).toContain('different hatchery')
})

it('delivers a required pair together or reports the missing premise, not an orphaned amount', async () => {
  const h = fixture('active', 260)
  h.add('amount', 'Of that, the lens cost $30.')
  h.add('kit', 'The purchase included the lens and the camera body.')
  h.selector.direct = async () => [{ text: 'How much did the lens cost?', purposes: ['fact'] }]
  h.selector.select = async (_, request) => {
    expect(request.candidates.map(item => item.id).sort()).toEqual(['amount', 'kit'])
    return { mode: 'active', outcome: 'jev', selectedIds: ['amount', 'kit'], baselineIds: ['amount', 'kit'],
      evaluation: { ...thresholdEvidence(['amount', 'kit']), annotations: [{ target: 0, kind: 'requires', ids: ['amount', 'kit'] }] } }
  }
  const { text } = await h.run('How much did the lens cost?')
  expect(text).not.toContain('$30')
  expect(text).toContain('delivery-incomplete')
})

it('reports incomplete delivery instead of keeping a relation whose other source was cut', async () => {
  const h = fixture('active', 286)
  h.add('a', 'I spent $90 on a kit.')
  h.add('b', 'The kit included a $30 lens.')
  h.selector.direct = async () => [{ text: 'Total?', purposes: ['collection'] }]
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ['a', 'b'], baselineIds: ['a', 'b'],
    evaluation: { ...thresholdEvidence(['a', 'b']), annotations: [{ target: 0, kind: 'includes', ids: ['a', 'b'] }] } })
  const { text } = await h.run('Total?')
  expect(text).toContain('$90')
  expect(text).not.toContain('$30')
  expect(text).not.toContain('includes')
  expect(text).toContain('delivery-incomplete')
})

it('keeps both selected quotes and marks unsupported attribution without discarding it', async () => {
  const h = fixture('active')
  h.add('unbound', 'I moved to a different home in June.')
  h.add('bound', 'I moved to Oxford in April.')
  h.selector.assessCoverage = (_, rows) => ({
    order: rows.map(row => row.id), notes: new Map(), missing: [], blocked: ['unbound'],
    advice: rows.some(row => row.id === 'unbound') ? 'Conflicting dates' : 'One matching move.',
  })
  const { text } = await h.run('When did I move to a different home in Oxford?')
  expect(text).toContain('June')
  expect(text).toContain('Oxford in April')
  expect(text).toContain('Attribution unconfirmed')
  expect(text).toContain('Conflicting dates')
})

it('applies the byte limit in selector order even if a local check disputes attribution', async () => {
  const h = fixture('active', 230)
  h.add('unbound', 'I moved to a different home in June.')
  h.add('bound', 'I moved to Oxford in April.')
  h.selector.assessCoverage = () => ({ order: ['unbound', 'bound'], notes: new Map(), missing: [], blocked: ['unbound'] })
  const { text } = await h.run('When did I move to a different home in Oxford?')
  expect(h.batches[0]).toEqual(['unbound', 'bound'])
  expect(text).not.toContain('Oxford in April')
  expect(text).toContain('June')
})

it('keeps a disputed sole quote with an explicit warning', async () => {
  const h = fixture('active')
  h.add('unbound', 'I moved to a different home in June.')
  h.selector.assessCoverage = (_, rows) => ({
    order: rows.map(row => row.id), notes: new Map(), missing: ['town'], blocked: ['unbound'],
  })
  const { text } = await h.run('When did I move to a different home in Oxford?')
  expect(h.batches[0]).toContain('unbound')
  expect(text).toContain('June')
  expect(text).toContain('Attribution unconfirmed')
})

it('keeps guidance about event identity, updates and precision alongside a direct time answer', async () => {
  const h = fixture('off', 2400, 2, 4, undefined, undefined, { mode: 'active' })
  h.add('schedule', 'The latest shuttle estimate is about 20 minutes.')
  h.selector.direct = async (_, text) => [{ text, purposes: ['time'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  const result = await h.run('When did the shuttle estimate change?')
  expect(result.text).toContain('about 20 minutes')
  expect(result.text).toContain('event date')
  expect(result.text).toContain('approximate')
})

it.each([
  ['collection', 'How many workshops did I attend?', 'distinct events', 'existing resources'],
  ['time', 'How long after enrollment did I attend?', 'both endpoints', 'distinct events'],
  ['preference', 'Which workshop would fit my needs?', 'existing resources', 'both endpoints'],
  ['fact', 'What role did I have at the workshop?', 'requested role', 'distinct events'],
] as const)('checks %s evidence without changing the selected quotes or unrelated advice', async (purpose, query, include, exclude) => {
  const h = fixture('off', 2400, 2, 4, undefined, undefined, { mode: 'active' })
  h.add('course', 'I attended the workshop on Monday as an observer.')
  h.selector.direct = async (_, text) => [{ text, purposes: [purpose] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ['course'], baselineIds: ['course'],
    evaluation: { ...thresholdEvidence(['course']), annotations: [{ target: 0, kind: 'direct', ids: ['course'] }] } })
  const { text } = await h.run(query)
  expect(text).toContain('I attended the workshop on Monday as an observer.')
  expect(text).toContain(include)
  expect(text).not.toContain(exclude)
})

it.each(['active', 'shadow'] as const)('combines a collection with time and premise routes only in active mode (%s)', async (mode) => {
  const h = fixture('off', 2400, 2, 4, undefined, undefined, { mode, scanRefs: 1 })
  h.add('anchor', 'Orchid survey attendance was reported.')
  h.add('noise', 'An unrelated introduction.')
  h.add('date', 'The deadline changed on Friday.')
  h.add('base', 'The initial reading was forty.')
  h.add('secret', 'Private reading.', 'other')
  h.labels.set('date', ['change', 'state'])
  h.labels.set('base', ['result'])
  h.labels.set('secret', ['result'])
  h.selector.direct = async (_, text) => [{ text, purposes: ['collection', 'time', 'compare'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  const calls: string[][] = []
  h.selector.select = async (_, input) => {
    calls.push(input.candidates.map(c => c.id))
    return { mode: 'active', outcome: 'jev', selectedIds: ['anchor'], baselineIds: ['anchor'], evaluation: thresholdEvidence(['anchor']) }
  }
  const out = await h.run('Orchid survey attendance')
  expect(calls).toEqual([mode === 'active' ? ['anchor', 'date', 'base'] : ['anchor', 'noise', 'date', 'base']])
  expect(out.text).toContain('Orchid survey')
  expect(out.text).not.toContain('initial reading')
})

it.each(['unknown', 'direct', 'paired'] as const)('tests operand coverage instead of counting numeric tokens (%s)', async (state) => {
  const h = fixture('off', 4096, 2, 4, undefined, undefined, { mode: 'active' })
  h.add('target', 'The plan changed in 2032. It covers 4 sites, 2 teams and a goal of 90 units.')
  h.add('current', 'The team has produced 50 units.')
  h.selector.direct = async (_, text) => [{ text, purposes: ['compare', 'collection'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  const ids = state === 'paired' ? ['target', 'current'] : ['target']
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), annotations: [
      { target: 0, kind: state === 'paired' ? 'compare' : state === 'direct' ? 'direct' : 'undetermined', ids },
    ] } })
  const { text } = await h.run('What is the gap between output and the plan?')
  expect(text.includes('both sides of the comparison')).toBe(state === 'unknown')
  expect(text).toContain('90 units')
  expect(text).not.toContain('40 units')
})

it.each(['one', 'both', 'direct', 'shadow', 'denied'] as const)('only asks for the missing numerical premise: %s', async (kind) => {
  const h = fixture('off', 4096, 2, 4, undefined, undefined, { mode: kind === 'shadow' ? 'shadow' : 'active' })
  h.add('limit', 'The reading requirement is 40 hours.')
  h.add('progress', 'I have logged 25 hours.')
  const ids = kind === 'both' ? ['limit', 'progress'] : ['limit']
  h.selector.direct = async (_, text) => [{ text, purposes: ['compare'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), annotations: ids.map(id => ({ target: 0, ids: [id],
      kind: kind === 'direct' ? 'direct' : 'undetermined' })) } })
  const query = 'How many more hours do I still need to meet the reading requirement?'
  const { text } = await h.run(kind === 'denied' ? 'Do not use my history. ' + query : query)
  if (kind !== 'denied') expect(text).toContain('40 hours')
  expect(text.includes('target and current amount')).toBe(kind === 'one')
  expect(text.match(/history_search/gu) ?? []).toHaveLength(kind === 'one' ? 1 : 0)
  expect(text.includes('25 hours')).toBe(kind === 'both')
  expect(text).not.toContain('15 hours')
})

it.each(['paired', 'partial', 'unjudged'] as const)('does not turn a comparison into a shortfall (%s)', async (kind) => {
  const h = fixture('off', 4096, 2, 4, undefined, undefined, { mode: 'active' })
  h.add('a', 'The first train ran at 50 km/h.')
  h.add('b', 'The second train ran at 60 km/h.')
  h.selector.direct = async (_, text) => [{ text, purposes: ['compare'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  const ids = kind === 'partial' ? ['a'] : ['a', 'b']
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), annotations: kind === 'unjudged' ? [] : [
      { target: 0, kind: kind === 'paired' ? 'compare' : 'supplement', ids },
    ] } })
  const { text } = await h.run('Which train ran faster?')
  expect(text).toContain('50 km/h')
  expect(text.includes('60 km/h')).toBe(kind !== 'partial')
  expect(text).not.toContain('target minus')
  expect(text.includes('history_search')).toBe(kind === 'partial')
})

it.each(['condition', 'counter', 'matched', 'direct'] as const)('checks a disputed or unbound role only when visible: %s', async (kind) => {
  const h = fixture('off', 4096, 2, 4, undefined, undefined, { mode: 'active' })
  h.add('event', 'I participated in the workshop.')
  h.add('role', 'The coordinator was a guest.')
  h.selector.direct = async (_, text) => [{ text, purposes: ['fact'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  const ids = ['event', 'role']
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), annotations: [
      { target: 0, kind: 'direct', ids: ['event'] },
      { target: 0, kind: kind === 'matched' ? 'condition' : kind, ids: ['role'] },
      ...(kind === 'matched' ? [{ target: 0, kind: 'matches', ids }] : []),
    ] } })
  const { text } = await h.run('Was I the workshop coordinator?')
  expect(text).toContain('participated')
  expect(text).toContain('guest')
  expect(text.includes('history_search')).toBe(kind === 'condition' || kind === 'counter')
  expect(text.includes('contradicted premise')).toBe(kind === 'counter')
  expect(text.includes('unbound condition')).toBe(kind === 'condition')
})

it.each(['partial', 'complete', 'unbound', 'shadow'] as const)('routes follow-up from delivered evidence only (%s)', async (state) => {
  const h = fixture('off', 8192, 2, 4, undefined, undefined, { mode: state === 'shadow' ? 'shadow' : 'active' })
  h.add('a', 'Orchid shipments rose by six units.')
  h.add('b', 'Orchid shipments started at twenty units.')
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  h.selector.direct = async (_, text) => [{ text, purposes: ['compare', 'time'] }]
  h.selector.select = async () => {
    const ids = state === 'complete' ? ['a', 'b'] : ['a']
    return { mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
      evaluation: { ...thresholdEvidence(ids), annotations: [
        { target: 0, kind: 'supplement', ids: ['a'] },
        ...state === 'partial' ? [] : ['compare', 'interval'].map(kind => ({ target: 0, kind, ids: ['a', 'b'] })),
      ] } }
  }
  const { text } = await h.run('Compare Orchid shipments over time')
  expect(text).toContain('six units')
  expect(text.includes('twenty units')).toBe(state === 'complete')
  expect(text.includes('history_search')).toBe(state === 'partial' || state === 'unbound')
  if (state === 'partial') {
    expect(text).toContain('baseline')
    expect(text).toContain('endpoint')
    expect(text).toContain('history_read')
  }
})

it.each([[1, 4, 0], [2, 0, 0], [2, 1, 1]])('shares one supplement allowance (%i passes, %i reads)', async (passes, reads, extras) => {
  const h = fixture('off', 2400, passes, reads, undefined, undefined, { mode: 'active', scanRefs: 1 })
  h.add('a', 'Orchid attendance')
  h.add('b', 'The session moved.')
  h.add('c', 'A second organizer participated.')
  h.labels.set('b', ['change'])
  h.labels.set('c', ['relationship'])
  h.selector.direct = async (_, text) => [{ text, purposes: ['collection', 'time', 'fact'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  const offered: string[][] = []
  const select = h.selector.select.bind(h.selector)
  h.selector.select = async (agent, input, signal) => {
    offered.push(input.candidates.map(row => row.id))
    return select(agent, input, signal)
  }
  await h.run('Orchid attendance')
  expect(offered).toEqual([extras ? ['a', 'b'] : ['a']])
  expect(h.batches).toEqual(offered)
})

it.each([true, false])('consolidates overlapping advice goals and handles empty selection (keep: %s)', async (keep) => {
  const h = fixture('off', 2400, 2, 4, undefined, undefined, { mode: 'active' })
  h.add('a', 'I already use a folding stand for the camera.')
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  h.selector.direct = async (_, text) => [text, 'camera'].map(t => ({ text: t, purposes: ['interaction', 'preference'] }))
  const ids = keep ? ['a'] : []
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ['a'],
    evaluation: { ...thresholdEvidence(ids), annotations: keep ? [{ target: 0, kind: 'undetermined', ids }] : [] } })
  const { text } = await h.run('Any ideas on how I can position my camera?')
  expect(text.includes('folding stand')).toBe(keep)
  expect(text).not.toContain('speaker and response')
  expect(text.match(/history_search/gu) ?? []).toHaveLength(keep ? 0 : 1)
  expect(text).toContain(keep ? 'existing resources' : 'history_read')
})

it('asks for a missing operand even when all ranked candidates were dropped', async () => {
  const h = fixture('off', 1000, 2, 4, undefined, undefined, { mode: 'active' })
  h.add('a', 'The workshop goal was tentative.')
  h.selector.direct = async (_, text) => [{ text, purposes: ['compare', 'collection'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: [], baselineIds: ['a'], evaluation: thresholdEvidence([]) })
  const { text } = await h.run('How much more do I need for the workshop?')
  expect(text).toContain('baseline')
  expect(text).toContain('history_read')
  expect(text).not.toContain('tentative')
  expect(text.match(/history_search/gu)).toHaveLength(1)
})

it.each([[2, 1, true], [1, 1, false], [2, 0, false]] as const)(
  'finds a missing duration outside the scan prefix without changing the leading source (passes %i, reads %i)', async (passes, reads, allowed) => {
    const h = fixture('active', 2600, passes, reads, undefined, undefined, { mode: 'active', scanRefs: 1 })
    function source(id: string, content: string, segment: number, index: number) {
      const event = h.session.append('user/message', human(content), { surfaceOp: 'append' })
      const ref = { sessionId: h.session.id, eventSeq: event.seq }
      h.controller.observe(h.store.create({ id: MemoryId(id), scope: 'own', kind: 'fact', content, sourceRefs: [ref],
        sourceTimes: [{ source: ref, role: 'user', sourceSessionIndex: segment, messageIndex: index, rawMessageIndex: index,
          statementTime: null }] }))
    }
    source('place', 'I travelled through Bergen.', 1, 0)
    source('foreign', 'It was a 9-day trip.', 2, 2)
    source('elapsed', 'It was a 6-day trip.', 1, 2)
    h.selector.direct = async (_, text) => [{ text, purposes: ['time', 'collection'] }]
    h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
    const { text } = await h.run('How many days did I spend in Bergen?')
    expect(h.batches).toEqual([allowed ? ['place', 'elapsed'] : ['place']])
    expect(text.includes('6-day')).toBe(allowed)
    expect(text).not.toContain('9-day')
  })

it.each([true, false])('orders only verified visible statements, not events or unverified values (%s)', async (valid) => {
  const h = fixture('off', 2600, 2, 4, undefined, undefined, { mode: 'active' })
  for (const [id, content, date] of [['later', 'Trail length is now about forty miles.', '2031-04-11'],
    ['earlier', 'Trail length was 36 miles.', '2031-04-03']] as const) {
    const ref = { sessionId: h.session.id, eventSeq: h.session.append('user/message', human(content), { surfaceOp: 'append' }).seq }
    h.controller.observe(h.store.create({ id: MemoryId(id), kind: 'fact', scope: 'own', content, sourceRefs: [ref],
      sourceTimes: [{ source: ref, role: 'user', sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: 0,
        statementTime: { raw: valid || id === 'later' ? date : '2031-04-02', value: date, precision: 'day',
          granularity: 'session', zone: 'unspecified' } }] }))
  }
  h.selector.direct = async (_, text) => [{ text, purposes: ['time', 'compare'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ['later', 'earlier'], baselineIds: ['later', 'earlier'],
    evaluation: thresholdEvidence(['later', 'earlier']) })
  const { text } = await h.run('How did the trail length change?')
  expect(text.includes('2031-04-03 (#2) → 2031-04-11 (#1)')).toBe(valid)
  expect(text).toContain('latest estimate')
  expect(text).toContain('target minus the current amount')
  expect(text).toContain('both endpoints')
  expect(text).toContain('36 miles')
})

it('nominates an observed event inside the requested window even without a literal category match', async () => {
  const h = fixture('active', 2700, 2, 1, undefined, undefined, { mode: 'active', scanRefs: 1 })
  h.add('start', 'Orchid records were reviewed.')
  function add(id: string, content: string, date: string) {
    const event = h.session.append('user/message', human(content), { surfaceOp: 'append' })
    const source = { sessionId: h.session.id, eventSeq: event.seq }
    h.controller.observe(h.store.create({ id: MemoryId(id), scope: 'own', content, kind: 'fact', sourceRefs: [source],
      sourceTimes: [{ source, role: 'user', sourceSessionIndex: event.seq, messageIndex: 0, rawMessageIndex: 0,
        statementTime: { raw: date, value: date, precision: 'day', granularity: 'session', zone: 'unspecified' } }] }))
  }
  add('old', 'I finished a weaving competition today.', '2030-01-05')
  add('plan', 'I plan to attend a seminar soon.', '2030-03-09')
  add('observed', 'I completed a ceramics intensive today.', '2030-03-08')
  h.selector.direct = async (_, text) => [{ text, purposes: ['time', 'collection'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  const seen: string[][] = []
  h.selector.select = async (_, input) => {
    seen.push(input.candidates.map(row => row.id))
    return { mode: 'active', outcome: 'jev', selectedIds: ['start'], baselineIds: ['start'], evaluation: thresholdEvidence(['start']) }
  }
  const { text } = await h.run('Current Date: 2030/04/01\nQuestion: Put Orchid activities in order for the past month.')
  expect(seen).toEqual([['start', 'observed']])
  expect(text).not.toContain('ceramics')
})

it.each(['pending', 'matched', 'shadow'] as const)('keeps collection scope separate from pair arithmetic (%s)', async (state) => {
  const h = fixture('off', 8192, 2, 4, undefined, undefined, { mode: state === 'shadow' ? 'shadow' : 'active' })
  h.add('a', 'I completed the studio course on Friday.')
  h.add('b', 'I also attended a studio session.')
  h.add('private', 'A private studio visit.', 'other')
  h.selector.direct = async (_, text) => [{ text, purposes: ['time', 'collection'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  const ids = ['b', 'a']
  const pending = state !== 'matched'
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), collections: [{ target: 0, inspected: 2, complete: true,
      matched: pending ? ['a'] : ids, pending: pending ? ['b', 'private'] : [] }],
    annotations: [{ target: 0, kind: 'add', ids: ['a', 'b'] }, { target: 0, kind: 'average', ids: ['a', 'b'] },
      ...(pending ? [{ target: 0, kind: 'membership-unresolved', ids: [] }] : [])] } })
  const { text } = await h.run('How many studio sessions did I attend this month?')
  expect(text).toContain('completed the studio course')
  expect(text).toContain('also attended a studio session')
  expect(text).not.toContain('private')
  expect(text.includes('Goal 1: add with excerpt 1')).toBe(state !== 'pending')
  expect(text.includes('Goal 1: average with excerpt 1')).toBe(state === 'shadow')
  expect(text.includes('Goal 1: verify membership')).toBe(state === 'pending')
  if (state === 'pending') {
    expect(text).not.toContain('latest estimate')
    expect(text).toContain('verify membership and event date')
    expect(text.indexOf('verify membership')).toBeLessThan(text.indexOf('also attended'))
    expect(text.match(/verify membership/gu)).toHaveLength(1)
  }
})

it.each([460, 4096])('keeps membership local to each goal without displacing quotes (%i bytes)', async (bytes) => {
  const h = fixture('off', bytes, 2, 4, undefined, undefined, { mode: 'active' })
  h.add('a', 'Studio session: 35 minutes.')
  h.add('b', 'Studio session: 45 minutes.')
  h.selector.direct = async () => [
    { text: 'How many studio sessions this week?', purposes: ['time', 'collection'] },
    { text: 'Average studio session duration?', purposes: ['collection'] },
  ]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  const ids = ['a', 'b']
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), collections: [
      { target: 0, inspected: 2, complete: true, matched: ['a'], pending: ['b'] },
      { target: 1, inspected: 2, complete: true, matched: ids, pending: [] },
    ], annotations: [{ target: 0, kind: 'add', ids }, { target: 1, kind: 'average', ids }] } })
  const { text } = await h.run('How many studio sessions this week? Average studio session duration?')
  expect(text).toContain('35 minutes')
  expect(text).toContain('45 minutes')
  expect(text).not.toContain('Goal 1: add')
  expect(text).not.toContain('Goal 2: verify membership')
  if (bytes === 4096) {
    expect(text).toContain('Goal 1: verify membership')
    expect(text).toContain('Goal 2: average with excerpt 2')
  }
})

it.each(['current', 'exact'] as const)('uses the requested precision without proposing a sum or interval (%s)', async (purpose) => {
  const h = fixture('off', 4000, 2, 4, undefined, undefined, { mode: 'active' })
  h.add('a', 'My current balance is about 64 credits.')
  h.add('b', 'My balance was 50 credits before the update.')
  h.selector.direct = async (_, text) => [{ text, purposes: ['time', purpose] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  const { text } = await h.run('What is my balance?')
  expect(text).toContain(purpose === 'current' ? 'latest applicable report' : 'last confirmed value')
  expect(text).toContain('64 credits')
  expect(text).toContain('50 credits')
  expect(text).not.toContain('both endpoints')
  expect(text).not.toContain('counting unit')
})

it('keeps the original bounded collection scan and source-first presentation without supplemental cues', async () => {
  const h = fixture('off', 4096, 2, 4, undefined, undefined, { mode: 'active', scanRefs: 1, supplementalCues: false })
  h.add('anchor', 'Orchid survey attendance was reported.')
  h.add('noise', 'An unrelated introduction.')
  h.add('date', 'The deadline changed on Friday.')
  h.labels.set('date', ['change', 'state'])
  h.selector.direct = async (_, text) => [{ text, purposes: ['collection', 'time', 'compare'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  const calls: string[][] = []
  h.selector.select = async (_, input) => {
    calls.push(input.candidates.map(c => c.id))
    return { mode: 'active', outcome: 'jev', selectedIds: ['anchor'], baselineIds: ['anchor'], evaluation: thresholdEvidence(['anchor']) }
  }
  const out = await h.run('Orchid survey attendance')
  expect(calls).toEqual([['anchor']])
  expect(out.text).toContain('Orchid survey attendance was reported.')
  expect(out.text).toContain('Use today only if the question is relative to now')
  expect(out.text).not.toContain('If still needed')
  expect(out.text).not.toContain('target minus')
})

it.each(['empty', 'direct', 'denied', 'control'] as const)('checks a missed resource without undoing a rejection (%s)', async (kind) => {
  const plan = { mode: 'active' as const, supplementalCues: false, verifyPremises: kind !== 'control' }
  const h = fixture('active', 3000, 2, 4, undefined, undefined, plan)
  h.add('resource', 'My hiking jacket already has a detachable lining.')
  h.selector.direct = async (_, text) => [{ text, purposes: ['preference'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  const ids = kind === 'direct' ? ['resource'] : []
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ['resource'],
    evaluation: { ...thresholdEvidence(ids), annotations: ids.length ? [{ target: 0, kind: 'direct', ids }] : [] } })
  const { text } = await h.run(kind === 'denied' ? 'Do not use history. Any tips?' : 'Any tips for hiking in wet weather?')
  expect(text.includes('detachable lining')).toBe(kind === 'direct')
  expect(text.includes('assistant suggestion')).toBe(kind === 'empty')
  expect(text.includes('history_read')).toBe(kind === 'empty')
})

it('marks a disputed contribution without dropping either source or letting a combined total count twice', async () => {
  const h = fixture('active', 4000, 2, 4, undefined, undefined, { mode: 'active', supplementalCues: false, verifyPremises: true })
  h.add('a', 'I sold 18 units in May.')
  h.add('b', 'The team sold 100 units in May.')
  h.selector.direct = async (_, text) => [{ text, purposes: ['collection'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  const ids = ['a', 'b']
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), collections: [{ target: 0, inspected: 2, complete: true, matched: ['a'], pending: ['b'] }],
      annotations: [{ target: 0, kind: 'add', ids }] } })
  const { text } = await h.run('How many units did I sell in total?')
  expect(text).toContain('18 units')
  expect(text).toContain('100 units')
  expect(text).not.toContain('add with excerpt')
  expect(text).toContain('verify membership')
  expect(text).toContain('personal share')
})

it.each(['user', 'assistant', 'background'] as const)('nominates only live first-hand evidence after actual selection (%s)', async (role) => {
  const h = fixture('active', 3000, 2, 4, undefined, () => ({}), { mode: 'active', supplementalCues: false, verifyPremises: true })
  const content = 'The train left on Tuesday.'
  const event = h.session.append('user/message', human(content), { surfaceOp: 'append' })
  const source = { sessionId: h.session.id, eventSeq: event.seq }
  h.controller.observe(h.store.create({ id: MemoryId('train'), kind: 'fact', content, scope: 'own', sourceRefs: [source],
    sourceTimes: [{ source, role: role === 'assistant' ? 'assistant' : 'user', sourceSessionIndex: 0, messageIndex: 0,
      rawMessageIndex: 0, statementTime: null }] }))
  h.selector.direct = async (_, text) => [{ text, purposes: ['time'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', evidenceSelection: true, minRelevance: 0.7 })
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ['train'], baselineIds: ['train'],
    evaluation: { ...thresholdEvidence(['train']), annotations: [
      { target: 0, kind: role === 'background' ? 'background' : 'supplement', ids: ['train'] },
    ] } })
  expect((await h.run('How long between the train departure and arrival?')).text).toContain(content)
  const { session, history, workContext } = h
  for (let step = 1; step <= 6; step++) {
    const point = { turn: 1, step }
    session.append('step/start', point)
    history.project(session, session.deriveMessages(), point)
    const prefixEnd = session.snapshotEvents().at(-1)!.seq
    const call = session.append('llm/dispatch', { ...point, prefixEnd, sessionId: session.id })
    const message = createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [{ type: 'text', text: 'Searching.' }] })
    const reply = session.append('assistant/message', { ...point, prefixEnd, message, stream: [] }, { surfaceOp: 'append' })
    session.append('llm/dispatch-settled', { sessionId: session.id, dispatchSeq: call.seq, settlementSeq: reply.seq })
    session.append('step/end', point)
  }
  const point = { turn: 1, step: 7 }
  const groups = history.olderEvidence(session, session.deriveMessages(), point, workContext)
  history.bindWork(session, { ...point, groups, current: () => true, budgetChoice: 'increase' })
  expect(history.project(session, session.deriveMessages(), point).some(row => row.source.kind === 'continuum-memory')).toBe(role === 'user')
})
