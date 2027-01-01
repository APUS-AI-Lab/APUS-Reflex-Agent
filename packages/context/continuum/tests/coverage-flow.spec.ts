import { HistoryReplayWriter } from '../../../sdk/server/src/history.ts'
import { ReferenceDirectory } from '../src/reference-directory.ts'
import * as groups from '../src/evidence-group.ts'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { resolveRecallBudgets, workProjection } from '../src/work-context.ts'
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
  evidencePlan?: ContinuumMemoryContextConfig['evidencePlan'], budgets?: ContinuumMemoryContextConfig['recallBudgets'], historyTokens = 1) {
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
      recallBudgets: budgets ?? { maxSourceReads: { min: 2, base: 4, max: 16 } } } : {}),
  }
  const history = new ContinuumRequestHistory(ctx, controller, { ...config, historyRetainTokens: historyTokens,
    ...(historyTokens > 1 ? { historyAllowed: () => true } : {}),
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
    session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: historyTokens })
    if (!budgets) session.append('turn/start', { turn: 1 })
    const messages = [human(query), ...(pending ? [pending] : [])]
    const result = await agentEvents(ctx, agent).waterfall('agent/pre-step', {
      messages, turn: 1, step: budgets ? 2 : 1, signal: new AbortController().signal,
    }, () => Promise.resolve({ kind: 'enter' as const, messages }))
    if (result.kind !== 'enter') throw new Error('Expected pre-step entry')
    for (const message of result.messages) session.append('user/message', message, { surfaceOp: 'append' })
    const project = () => history.project(session, session.deriveMessages(), { turn: 1, step: budgets ? 2 : 1 })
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

it('recovers a topical follow-up and an indirect action only inside the verified exchange', async () => {
  const h = fixture('active', 4096, 2, 4, undefined, undefined,
    { mode: 'active', groupedEvidence: true, scanRefs: 24, supplementalCues: false })
  const add = (id: string, content: string, segment: number, index: number) => {
    const event = h.session.append('user/message', human(content), { surfaceOp: 'append' })
    const source = { sessionId: h.session.id, eventSeq: event.seq }
    const record = h.store.create({ id: MemoryId(id), scope: 'own', kind: 'fact', content, sourceRefs: [source],
      sourceTimes: [{ source, role: 'user', sourceSessionIndex: segment, messageIndex: index, rawMessageIndex: index,
        statementTime: null }] })
    h.controller.observe(record)
    return record
  }
  const seed = add('seed', 'I use an easel. I tried the walnut stain at the studio.', 1, 6)
  const ask = add('ask', 'Would the walnut stain work on pine?', 1, 4)
  const detail = add('detail', 'I mixed the walnut stain yesterday.', 1, 0)
  const other = add('other', 'I tested the walnut stain last week.', 2, 2)
  const noise = add('noise', 'I bought a train ticket.', 1, 8)
  const dir = new ReferenceDirectory()
  const query = 'How should I improve my easel?'
  const search = (depth: number) => dir.search(query, new Set<string>(), new Map(), 4, depth)
  dir.sync([seed, ask, detail, other, noise])
  expect(search(1).map(x => x.record.id)).toEqual(['seed'])
  const found = search(2)
  expect(found.map(x => x.record.id).sort()).toEqual(['ask', 'detail', 'seed'])
  expect(found.find(x => x.record === ask)?.span.labels).toContain('question')
  expect(found.find(x => x.record === detail)?.indirect).toBe(true)
  dir.sync([seed, other, noise])
  expect(search(2).map(x => x.record.id)).toEqual(['seed'])
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  h.selector.direct = async (_, text) => [{ text, purposes: ['preference'] }]
  await h.run(query)
  expect(h.batches.flat()).toContain('ask')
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

it('keeps the original target number after skipping an incomplete point and merging duplicate searches', async () => {
  const h = fixture('active', 2400, 2, 4, undefined, undefined, { mode: 'active', groupedEvidence: true, scanRefs: 8 })
  h.add('lagoon', 'Lagoon opens on Sundays.')
  h.add('cedar', 'Cedar opens on Mondays.')
  h.selector.direct = async (_, text) => [
    { text, purposes: ['fact'] }, { text: 'harbour', purposes: ['fact'], incomplete: true },
    { text: 'Lagoon', purposes: ['fact'] }, { text: 'Lagoon', purposes: ['time'] }, { text: 'Cedar', purposes: ['fact'] },
  ]
  const seen = new Map<string, number[]>()
  const routes = new Map<string, readonly { channel: string; rank: number }[] | undefined>()
  h.selector.select = async (_, input) => {
    for (const item of input.candidates) {
      seen.set(item.id, item.pointRanks?.map(r => r.point) ?? [])
      routes.set(item.id, item.routeRanks)
    }
    return { mode: 'active', outcome: 'jev', selectedIds: [], baselineIds: [], evaluation: thresholdEvidence([]) }
  }
  await h.run('When do harbour, Lagoon and Cedar open?')
  expect(seen.get('lagoon')).toEqual([2, 3])
  expect(seen.get('cedar')).toEqual([4])
  expect(routes.get('lagoon')?.find(route => route.channel === 'lexical')?.rank).toBeGreaterThan(0)
  expect(routes.get('lagoon')).toEqual(expect.arrayContaining([
    expect.objectContaining({ channel: 'lexical' }),
    { channel: 'point', point: 2, rank: 1 }, { channel: 'point', point: 3, rank: 1 },
  ]))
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

it.each(['joint', 'mismatch', 'missing', 'excluded', 'tight', 'off'] as const)(
  'projects only complete receipt-bound joint evidence, preserving independent votes (%s)', async (scenario) => {
    const h = fixture('active', scenario === 'tight' ? 260 : 1300, 2, 4, undefined, undefined,
      { mode: 'active', groupedEvidence: scenario !== 'off' })
    h.add('event', 'I redeemed my voucher for a lens.')
    h.add('context', 'My lens voucher membership is with Elm.')
    const query = 'Where did I redeem the lens voucher?'
    h.selector.direct = async () => [{ text: query, purposes: ['fact'] }]
    h.selector.select = async (_, request) => {
      expect(request.candidates.map(item => item.id).sort()).toEqual(['context', 'event'])
      const key = 'joint_m0_m1'
      const vote = (choice: string) => ({ type: 'choice', choice, confidence: 0.95 })
      const ids = ['event', 'context']
      return { mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids, evaluation: {
        strategy: 'batch-relevance', phase: 'settled', unscoredIds: [],
        policy: { selection: 'rank', minRelevance: 0.7, evidenceSelection: true },
        questionBindings: ids.map((candidateId, i) => ({ key: `m${i}`, candidateId, stage: 'relevance' })),
        response: { answers: { m0: vote('keep'), m1: vote(scenario === 'excluded' ? 'exclude' : 'drop'),
          ...(scenario === 'missing' ? {} : { [key]: vote('keep') }) } },
        annotations: [{ target: 0, kind: key, ids: scenario === 'mismatch' ? ids.toReversed() : ids }],
      } }
    }
    const { text } = await h.run(query)
    expect(text).toContain('redeemed my voucher')
    expect(text.includes('membership is with Elm')).toBe(scenario === 'joint')
    expect(text).not.toContain('joint_m')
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

it.each(['user', 'assistant', 'background', 'fact'] as const)('nominates only live first-hand evidence after actual selection (%s)', async (role) => {
  const h = fixture('active', 3000, 2, 4, undefined, () => ({}), { mode: 'active', groupedEvidence: true, supplementalCues: false, verifyPremises: true })
  const content = 'The train left on Tuesday.'
  const event = h.session.append('user/message', human(content), { surfaceOp: 'append' })
  const source = { sessionId: h.session.id, eventSeq: event.seq }
  h.controller.observe(h.store.create({ id: MemoryId('train'), kind: 'fact', content, scope: 'own', sourceRefs: [source],
    sourceTimes: [{ source, role: role === 'assistant' ? 'assistant' : 'user', sourceSessionIndex: 0, messageIndex: 0,
      rawMessageIndex: 0, statementTime: null }] }))
  h.selector.direct = async (_, text) => [{ text, purposes: [role === 'fact' ? 'fact' : 'time'] }]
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
  session.append('request/context', { provider: 'mock', model: 'mock', contextWindow: 2048 })
  history.bindWork(session, { ...point, groups, current: () => true })
  expect(history.project(session, session.deriveMessages(), point).some(row => row.source.kind === 'continuum-memory')).toBe(role === 'user' || role === 'fact')
})

it.each(['direct', 'background'] as const)('checks the missing personal premise, not the number of delivered quotes (%s)', async (kind) => {
  const h = fixture('active', 3000, 2, 4, undefined, undefined,
    { mode: 'active', groupedEvidence: true, supplementalCues: false, verifyPremises: true })
  h.add('hike', 'I took a hiking photo in the rain.')
  h.selector.direct = async (_, text) => [{ text, purposes: ['preference'] }]
  const ids = ['hike']
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), annotations: [{ target: 0, kind, ids }] } })
  const { text } = await h.run('Any tips for hiking in wet weather?')
  expect(text).toContain('hiking photo')
  expect(text.includes('history_search')).toBe(kind === 'background')
  expect(text.includes('history_read')).toBe(kind === 'background')
})

it('keeps a complete joint choice together across the first page, without promoting an unrelated third quote', async () => {
  const h = fixture('active', 2000, 2, 4, undefined, () => ({}),
    { mode: 'active', groupedEvidence: true, maxRetainedRefs: 6, pageRows: 2 })
  h.add('rate', 'The store offers a 2% rebate on tools.')
  h.add('sale', 'I paid $42 for tools at that store.')
  h.add('other', 'I bought other tools for $70.')
  const ids = ['sale', 'other', 'rate']
  h.selector.direct = async (_, text) => [{ text, purposes: ['fact'] }]
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids, evaluation: {
    strategy: 'batch-relevance', phase: 'settled', unscoredIds: [], policy: { selection: 'rank', minRelevance: 0.7, evidenceSelection: true },
    questionBindings: ids.map((candidateId, i) => ({ key: `m${i}`, candidateId, stage: 'relevance' })),
    response: { answers: Object.fromEntries(['m0', 'm1', 'm2', 'joint_m0_m2'].map(k => [k, {
      type: 'choice', choice: k === 'm2' ? 'drop' : 'keep', confidence: 0.93,
    }])) }, annotations: [{ target: 0, kind: 'joint_m0_m2', ids: ['sale', 'rate'] }],
  } })
  const { text } = await h.run('What was my tools rebate at the store?')
  expect(text).toContain('$42')
  expect(text).toContain('2% rebate')
  expect(text).not.toContain('$70')
})

it.each(['page', 'bytes', 'room', 'supplement'])('protects an independent source at final group packing (%s)', async (limit) => {
  const supplement = limit === 'supplement'
  const h = fixture('active', limit === 'bytes' ? 380 : 2500, 2, 4, undefined, undefined,
    { mode: 'active', groupedEvidence: true, maxRetainedRefs: 6, pageRows: limit === 'page' || supplement ? 2 : 3 })
  const ids = ['sale', 'freight', 'rate']
  h.add('sale', 'The market purchase cost $42.')
  h.add('freight', 'The market freight cost $19.')
  h.add('rate', 'The market offers a 2% rebate on eligible purchases from registered local merchants.')
  h.selector.direct = async () => (supplement ? ['market'] : ['market rebate', 'freight']).map(text => ({ text, purposes: ['fact'] }))
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    ...(supplement ? { supplementalIds: new Set(['rate']) } : {}), evaluation: {
      strategy: 'batch-relevance', phase: 'settled', unscoredIds: [], policy: { selection: 'rank', minRelevance: 0.7, evidenceSelection: true },
      questionBindings: ids.map((candidateId, i) => ({ key: `m${i}`, candidateId, stage: 'relevance' })),
      response: { answers: Object.fromEntries(['m0', 'm1', 'm2', 'joint_m0_m2'].map(k => [k, {
        type: 'choice', choice: k === 'm2' ? 'drop' : 'keep', confidence: 0.93,
      }])) }, annotations: [{ target: 0, kind: 'joint_m0_m2', ids: ['sale', 'rate'] },
        ...(supplement ? [] : [{ target: 1, kind: 'direct', ids: ['freight'] }])],
    } })
  const { text } = await h.run('What was the market rebate and freight?')
  expect(text).toContain('$19')
  expect(text).toContain('$42')
  expect(text.includes('2% rebate')).toBe(limit === 'room')
  if (limit !== 'room') expect(text).toContain('delivery-incomplete')
})

it('routes original profile and update spans to the selector, never treating a question as ownership', async () => {
  const h = fixture('active', 4800, 2, 4, undefined, () => ({}), { mode: 'active', groupedEvidence: true })
  const add = (id: string, content: string, n: number, scope = 'own') => {
    const event = h.session.append('user/message', human(content), { surfaceOp: 'append' })
    const source = { sessionId: h.session.id, eventSeq: event.seq }
    h.controller.observe(h.store.create({ id: MemoryId(id), kind: 'fact', scope, content, sourceRefs: [source],
      sourceTimes: [{ source, role: 'user', sourceSessionIndex: n, messageIndex: n, rawMessageIndex: n, statementTime: null }] }))
  }
  add('stable', 'I prefer night photography.', 1)
  add('change', 'My camera. ' + 'x'.repeat(140) + '. Yesterday I sold my camera.', 2)
  add('asking', 'Should I buy a camera?', 3)
  add('private', 'I own a camera.', 4, 'unreadable')
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  h.selector.direct = async (_, text) => [{ text, purposes: ['preference', 'time'] }]
  const seen = new Map<string, string[]>()
  h.selector.select = async (_, input) => {
    for (const item of input.candidates) seen.set(item.excerpt, item.facets?.flatMap(f => f.labels) ?? [])
    return { mode: 'active', outcome: 'jev', selectedIds: [], baselineIds: [], evaluation: thresholdEvidence([]) }
  }
  const { text } = await h.run('Which camera should I use for photography now?')
  expect(seen.get('I prefer night photography.')).toContain('stable preference')
  expect([...seen].find(([line]) => line.includes('Yesterday I sold my camera.'))?.[1]).toEqual(
    expect.arrayContaining(['relative time', 'resource change', 'current context']))
  expect(seen.get('Should I buy a camera?')).not.toContain('current context')
  expect(seen.has('I own a camera.')).toBe(false)
  expect(text).not.toContain('I prefer night photography.')
})

it.each(['fact', 'collection'])('spends a single extra range on a shared subject rather than unrelated activity (%s)', async (purpose) => {
  const h = fixture('active', 4000, 2, 1, undefined, undefined, { mode: 'active', groupedEvidence: true, scanRefs: 2, supplementalCues: false })
  const add = (id: string, content: string, i: number) => {
    const event = h.session.append('user/message', human(content), { surfaceOp: 'append' })
    const source = { sessionId: h.session.id, eventSeq: event.seq }
    h.controller.observe(h.store.create({ id: MemoryId(id), kind: 'fact', scope: 'own', content, sourceRefs: [source],
      sourceTimes: [{ source, role: 'user', sourceSessionIndex: i, messageIndex: i, rawMessageIndex: i, statementTime: null }] }))
  }
  const filler = 'k'.repeat(150)
  add('other', `Other note. ${filler}. Yesterday I replaced a drum.`, 1)
  add('order', 'I bought a filter at Meadow.', 2)
  add('terms', `Other note. ${filler}. Meadow offers 5% on orders over $15.`, 3)
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  h.selector.direct = async (_, text) => [{ text, purposes: [purpose] }]
  const seen: string[] = []
  h.selector.select = async (_, input) => {
    seen.push(...input.candidates.map(item => item.excerpt))
    return { mode: 'active', outcome: 'jev', selectedIds: [], baselineIds: [], evaluation: thresholdEvidence([]) }
  }
  await h.run('What discount applied to my filter?')
  expect(seen.some(t => t.includes('Meadow offers 5%'))).toBe(true)
  expect(seen.some(t => t.includes('replaced a drum'))).toBe(false)
})

it('carries only dispatched combinations through a follow-up and invalidates a replaced witness', () => {
  const group = groups.bindEvidenceGroup(['event', 'shop', 'membership', 'extra'], 'v1', [1], 'basis_0_1_2', 0.91)!
  const book = new groups.TaskEvidence()
  const sources = new Map([['event', 'v1'], ['shop', 'v2'], ['membership', 'v3'], ['extra', 'v4']])
  const receipts = new Map([['event', 'recall:1'], ['shop', 'call:2']])
  const delivered = new Set(['recall:1'])
  book.stage(group, ['event', 'shop'], sources, receipts, 8)
  expect(book.confirm(key => delivered.has(key), sources)).toEqual([])
  delivered.add('call:2')
  expect(book.confirm(key => delivered.has(key), sources)).toEqual([group])
  delivered.delete('recall:1')
  expect(book.confirm(key => delivered.has(key), sources)).toEqual([])
  delivered.add('recall:1')
  sources.set('shop', 'changed')
  expect(book.confirm(key => delivered.has(key), sources)).toEqual([])
  sources.set('shop', 'v2')
  expect(book.confirm(key => delivered.has(key), sources)).toEqual([])
  expect(book.gaps()).toEqual([1])
  const other = groups.bindEvidenceGroup(['membership', 'extra'], 'v2', [1], 'keep', 0.88)!
  book.stage(other, other.members, sources, new Map([['membership', 'call:2'], ['extra', 'call:2']]), 8)
  expect(book.confirm(key => delivered.has(key), sources)).toEqual([other])
  expect(book.gaps()).toEqual([1])
  receipts.set('membership', 'call:3')
  book.stage(group, ['event', 'membership'], sources, receipts, 8)
  book.confirm(key => delivered.has(key), sources)
  expect(book.gaps()).toEqual([1])
  delivered.add('call:3')
  book.confirm(key => delivered.has(key), sources)
  expect(book.gaps()).toEqual([])
})

it('links a resource withdrawal to its original without transferring another person’s purchase', async () => {
  const h = fixture('active', 4096, 2, 4, undefined, () => ({}), { mode: 'active', groupedEvidence: true })
  const add = (id: string, content: string, day: string) => {
    const event = h.session.append('user/message', human(content), { surfaceOp: 'append' })
    const source = { sessionId: h.session.id, eventSeq: event.seq }
    h.controller.observe(h.store.create({ id: MemoryId(id), kind: 'fact', scope: 'own', content, sourceRefs: [source],
      sourceTimes: [{ source, role: 'user', sourceSessionIndex: event.seq, messageIndex: 0, rawMessageIndex: 0,
        statementTime: { raw: day, value: day, precision: 'day', granularity: 'session', zone: 'unspecified' } }] }))
  }
  add('first', 'I own a blue telescope.', '2023-05-01')
  add('other', 'Robin bought a blue telescope.', '2023-05-02')
  add('sale', 'Yesterday I sold my blue telescope.', '2023-05-05')
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  h.selector.direct = async (_, text) => [{ text, purposes: ['preference'] }]
  const rows: Parameters<ContinuumMemorySelector['select']>[1]['candidates'][number][] = []
  h.selector.select = async (_, input) => {
    rows.push(...input.candidates)
    return { mode: 'active', outcome: 'jev', selectedIds: [], baselineIds: [], evaluation: thresholdEvidence([]) }
  }
  await h.run('Which telescope is available to me?')
  const sale = rows.find(row => row.id === 'sale')
  expect(sale?.references).toContainEqual({ id: 'first', kind: 'update' })
  expect(sale?.references?.some(link => link.id === 'other')).not.toBe(true)
  expect(sale?.facets?.flatMap(span => span.labels)).toContain('event day 2023-05-04')
  expect(rows.find(row => row.id === 'first')?.facets?.flatMap(span => span.labels)).toContain('check later resource change')
})

it('keeps other owners out of personal experience and resource updates', () => {
  const h = fixture('active')
  const directory = new ReferenceDirectory()
  const records = [
    'I own a wooden kayak.', 'My daughter sold her wooden kayak.', 'My colleague replaced a wooden kayak.',
    'My spouse loves the wooden kayak.', 'I keep my wooden kayak indoors.', 'I often go kayaking at dawn.',
    'I stopped using my old paddle.', 'My neighbor is allergic to latex.', '我的同事换掉了木船。',
  ].map((body, i) => h.add(`row-${i}`, body))
  directory.sync(records)
  const profile = (key: string) => directory.search('suggestions', new Set([key]), new Map(), 16).map(hit => hit.record.id)
  expect(profile('current context')).toEqual(expect.arrayContaining(['row-0', 'row-4', 'row-6']))
  expect(profile('stable preference')).toContain('row-5')
  for (const key of ['current context', 'stable preference']) {
    expect(profile(key).filter(id => ['row-1', 'row-2', 'row-3', 'row-7', 'row-8'].includes(id))).toEqual([])
  }
  const peers = directory.describe(records[0]!, 0, 100, 16).references
  expect(peers.some(peer => ['row-1', 'row-2', 'row-3'].includes(peer.id))).toBe(false)
})

it('requires a shared attribute and event before nominating a conflict or repeated occurrence', () => {
  const h = fixture('active')
  const directory = new ReferenceDirectory()
  const rows = [
    'I ran 3 km on 2025-06-01.', 'I ran another 5 km on 2025-06-02.', 'I ran 4 km on 2025-06-02.',
    'My canvas width is 1 m.', 'My canvas height is 2 m.', 'My canvas width is 3 m.',
    'I went to another lantern fair.', 'I went to a lantern fair.', 'I mentioned the same lantern fair.',
    'I now carry a blue notebook.', 'I own a blue telescope.', 'I lost my blue notebook.',
  ].map((content, i) => h.add(`claim${i}`, content))
  directory.sync(rows)
  const kind = (i: number, j: number) => directory.describe(rows[i]!, 0, 100, 16).references.find(r => r.id === `claim${j}`)?.kind
  expect(kind(0, 1)).not.toBe('repeat')
  expect(kind(0, 1)).not.toBe('conflict')
  expect(kind(0, 2)).not.toBe('conflict')
  expect(kind(3, 4)).not.toBe('conflict')
  expect(kind(3, 5)).toBe('conflict')
  expect(kind(6, 7)).not.toBe('repeat')
  expect(kind(7, 8)).toBe('repeat')
  expect(kind(9, 10)).not.toBe('update')
  expect(kind(10, 11)).not.toBe('update')
  expect(kind(9, 11)).toBe('update')
})

const resourceChanges = ['I sold my folding canoe.', 'I donated my folding canoe.', 'I traded in my folding canoe.']
it.each(resourceChanges)('does not let an early broad match hide a resource change: %s', (change) => {
  const h = fixture('active')
  const directory = new ReferenceDirectory()
  const first = h.add('first', 'I saw a canoe in the store.')
  const generic = h.add('generic', 'I noticed a canoe in the park.')
  const owned = h.add('owned', 'I keep my folding canoe in a case.')
  const update = h.add('update', change)
  const records = [first, generic, owned, update]
  directory.sync(records)
  const found = directory.search('canoe folding case', new Set(['current context']), new Map(), 1)
  expect(found.map(hit => hit.record.id)).toEqual(['owned'])
  expect(directory.describe(owned, 0, owned.content.length, 1).references).toEqual([{ id: 'update', kind: 'update' }])
  directory.sync(records.slice(0, -1))
  expect(directory.describe(owned, 0, owned.content.length, 1).references.some(link => link.id === 'update')).toBe(false)
})

it('follows a bounded chain of original ranges and forgets revoked resources without erasing earlier statements', () => {
  const h = fixture('active')
  const origin = h.add('route', 'I own an orchard pass.')
  const bridge = h.add('bridge', 'The orchard pass requires a River membership.')
  const rule = h.add('rule', 'River membership gives 12% off.')
  const other = h.add('other', 'River membership gives 24% off.', 'other')
  const directory = new ReferenceDirectory()
  directory.sync([origin, bridge, rule, other])
  const search = (depth: number) => directory.search('orchard', new Set(), new Map(), 12, depth).map(row => row.record.id)
  expect(search(1)).not.toContain('rule')
  expect(search(2)).toContain('rule')
  expect(search(2)).not.toContain('other')
  directory.sync([origin, rule, other])
  expect(search(2)).toEqual(['route'])
  expect(directory.ranges(bridge)).toEqual([])
})

it.each(['unknown', 'direct', 'missing'] as const)('checks a partially supported fact even with unrelated history (%s)', async (kind) => {
  const h = fixture('active', 3000, 2, 4, undefined, undefined,
    { mode: 'active', groupedEvidence: true, supplementalCues: false, verifyPremises: true })
  h.add('instrument', 'The instrument arrived at the factory.')
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  h.selector.direct = async (_, text) => [{ text, purposes: ['fact'] }]
  const ids = ['instrument']
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), annotations: kind === 'missing' ? []
      : [{ target: 0, kind: kind === 'direct' ? kind : 'undetermined', ids }] } })
  const { text } = await h.run('Who delivered the instrument?')
  expect(text.includes('history_search')).toBe(kind !== 'direct')
  if (kind !== 'direct') expect(text).toContain('not evidence of absence')
})

it('reopens a specific prerequisite only when its last delivered and authorized witness disappears', () => {
  const task = new groups.TaskEvidence()
  const versions = new Map([['a', '1'], ['b', '1'], ['r', '2']])
  const receipts = new Map([['a', 'user:1'], ['b', 'call:2'], ['r', 'recall:3']])
  const expected = [{ target: 1, name: 'applicable rate', state: 'supported' as const, ids: ['a', 'b'], supplied: false },
    { target: 1, name: 'eligible amount', state: 'supported' as const, ids: ['r'], supplied: false }]
  task.assess?.(expected, versions, receipts, 8)
  expect(task.requirements?.(() => false, versions).map(row => row.state)).toEqual(['unknown', 'unknown'])
  const actual = (key: string) => key !== 'user:1'
  expect(task.requirements(actual, versions)).toEqual([{ ...expected[0], ids: ['b'] }, expected[1]])
  versions.set('b', 'replaced')
  expect(task.requirements(actual, versions)).toEqual([{ ...expected[0], ids: [], state: 'unknown' }, expected[1]])
  task.assess([{ ...expected[0]!, ids: ['a'] }], versions, receipts, 8)
  expect(task.requirements(() => true, versions).map(row => row.state)).toEqual(['supported', 'supported'])
})

it('binds the actual support of a multi-source history vote to its original point without claiming unseen alternatives', () => {
  const task = new groups.TaskEvidence()
  const choice = { version: 'vote', rule: 'policy', ballot: 'basis_0_1_2', confidence: 0.8, selected: [0, 1],
    receipts: [['user:x'], ['call:tool'], []] }
  const receipts = new Map([['buyer', 'user:x'], ['shop', 'call:tool'], ['rate', 'call:tool']])
  const versions = new Map([...receipts.keys()].map(id => [id, `version:${id}`]))
  task.stageHistory?.(choice, versions, receipts, new Map([['buyer', [2]], ['shop', [2]], ['rate', [3]]]), 8)
  const groupsSeen = task.dispatched(() => true, versions)
  expect(groupsSeen).toMatchObject([{ goals: [2, 3], confidence: 0.8, history: choice,
    delivered: ['buyer', 'shop', 'rate'], required: ['buyer', 'shop', 'rate'] }])
  expect(task.dispatched(key => key !== 'call:tool', versions)).toEqual([])
  expect(task.gaps()).toEqual([2, 3])
  versions.delete('shop')
  expect(task.dispatched(() => true, versions)).toEqual([])
  expect(task.gaps()).toEqual([2, 3])
})

it('keeps a missing complete set distinct from a weaker judgement about the same sources', () => {
  const ids = ['event', 'amount', 'rate']
  const full = groups.bindEvidenceGroup(ids, 'snapshot', [0], 'keep', 0.9)!
  const reduced = groups.bindEvidenceGroup(ids, 'snapshot', [0], 'basis_0_1_2', 0.9)!
  const book = new groups.TaskEvidence()
  const versions = new Map(ids.map(id => [id, '1']))
  const receipts = new Map(ids.map(id => [id, `call:${id}`]))
  book.stage(full, ids, versions, receipts, 3)
  book.confirm(id => id !== 'call:rate', versions)
  book.stage(reduced, ['event', 'amount'], versions, receipts, 3)
  expect(book.dispatched(id => id !== 'call:rate', versions)).toHaveLength(1)
  expect(book.gaps()).toEqual([0])
  book.confirm(() => true, versions)
  expect(book.gaps()).toEqual([])
  book.stage(reduced, ['event', 'amount', 'unrelated'], new Map([...versions, ['unrelated', '1']]),
    new Map([...receipts, ['unrelated', 'call:other']]), 3)
  expect(book.dispatched(() => true, versions)).toHaveLength(2)
  expect(book.gaps()).toEqual([])
})

it('does not transfer confirmation to an unobserved alternative after the real witness changes', () => {
  const group = groups.bindEvidenceGroup(['event', 'unseen', 'shown', 'background'], 'v1', [1, 2], 'basis_0_1_2', 0.92)!
  const versions = new Map(group.members.map(key => [key, key]))
  const book = new groups.TaskEvidence()
  book.stage(group, ['event', 'shown'], versions, new Map([['event', 'user:origin'], ['shown', 'call:two']]), 2)
  versions.set('unseen', 'different')
  const [confirmed] = book.confirm(() => true, versions)
  expect(confirmed?.delivered).toEqual(['event', 'shown'])
  expect(confirmed?.members).not.toContain('unseen')
  expect(confirmed?.goals).toEqual([1, 2])
  expect(book.confirm(key => key === 'call:two', versions)).toEqual([])
  expect(book.gaps()).toEqual([1, 2])
})

it.each([
  ['How much cashback did I earn on groceries?', 'I spent $60 on groceries.', 'applicable rate'],
  ['How much cashback did I earn on groceries?', 'My grocery reward is 2%.', 'eligible amount'],
  ['How many credits do I still need?', 'My target is 90 credits.', 'current amount'],
  ['How many credits do I need to earn for a pass?', 'I need a total of 220 credits.', 'current amount'],
  ['How many credits do I need to earn for a pass?', 'That brought my total to 110 credits.', 'target amount'],
  ['How many credits do I need to earn for a pass?', 'My total is 110 credits. I need a total of 220 credits.', ''],
  ['How many credits do I still need?', 'In 2025 my target is 90 credits.', 'current amount'],
  ['How many credits do I still need?', 'I have 24 credits. I previously had 12 credits.', 'target amount'],
  ['How much cashback did I earn?', 'I get 3% cashback on my 2 cards.', 'eligible amount'],
  ['How much cashback did I earn?', 'The cashback amount was $12.', ''],
  ['How many credits do I still need?', 'I have 24 credits.', 'target amount'],
  ['How many credits do I still need?', 'I have 24 credits towards my target of 90 credits.', ''],
  ['How much cashback did I earn on groceries?', 'I earned $3 cashback on groceries.', ''],
  ['How much cashback did I earn on $60 of groceries?', 'My grocery reward is 2%.', ''],
  ['How much cashback did I earn on groceries?', 'My grocery reward was 2% on a $60 purchase.', ''],
])('checks operands despite a direct vote: %s / %s', async (query, source, missing) => {
  const h = fixture('active', 3000, 2, 4, undefined, undefined,
    { mode: 'active', groupedEvidence: true, supplementalCues: false, verifyPremises: true })
  h.add('statement', source)
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  h.selector.direct = async (_, text) => [{ text, purposes: ['fact'] }]
  const ids = ['statement']
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), annotations: [{ target: 0, kind: 'direct', ids }] } })
  const { text } = await h.run(query)
  expect(text.includes('history_search')).toBe(!!missing)
  if (missing) expect(text).toContain(missing)
})

it.each([
  ['What is the age difference between me and Robin?', 'My age is 31 years old.', 'compare', 'other person'],
  ['What is the age difference between me and Robin?', 'My age is 31 years old. I was 30 last year.', 'compare', 'other person'],
  ['What is the age difference between me and Robin?', 'My age is 31 years old. Robin is 24 years old.', 'compare', ''],
  ['How old was I when I moved?', 'I am 31 years old.', 'fact', 'move date or duration'],
  ['How old was I when I moved?', 'I’m a 41-year-old artist. I’ve lived here for six years.', 'fact', ''],
  ['How old was I when I moved?', 'I moved into unit 111. I am 42 years old.', 'fact', 'move date or duration'],
  ['How old was I when I moved?', 'My sister is 24 years old. I moved in 2019.', 'fact', 'age (unknown)'],
  ['How old was I when Jordan was born?', 'Jordan asked about my birthday. I just turned 34.', 'fact', 'other person'],
  ['How old was I when Jordan was born?', 'Jordan started a class. He’s just 24.', 'fact', 'first person'],
  ['How old was I when Jordan was born?', 'Jordan started a class. He’s just 24. I just turned 34.', 'fact', ''],
  ['How old was I when Jordan was born?', 'Jordan is 24. I was 15 when Jordan was born.', 'fact', ''],
  ['How many days between my two visits?', 'I visited on 2024-02-12.', 'time', 'second event'],
  ['How many days between my two visits?', 'The visits were 4 days apart.', 'time', ''],
  ['How many days between my two visits?', 'I visited on 2024-02-12. I plan to visit on 2024-03-16.', 'time', 'second event'],
  ['How much did the boxes cost after the discount?', 'Each box costs $5. I got a 10% discount.', 'fact', 'quantity'],
  ['Which drive is compatible with my laptop?', 'I want more laptop storage for backups.', 'preference', 'compatibility'],
  ['How many books did I buy?', 'I want to buy two books.', 'collection', 'completed events'],
  ['How many books did I buy?', 'I never bought any books.', 'collection', ''],
])('keeps the specific missing prerequisite despite an isolated direct vote: %s / %s', async (query, source, purpose, missing) => {
  const h = fixture('active', 3000, 2, 4, undefined, undefined,
    { mode: 'active', groupedEvidence: true, supplementalCues: false, verifyPremises: true })
  h.add('statement', source)
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  h.selector.direct = async (_, text) => [{ text, purposes: [purpose] }]
  const ids = ['statement']
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), annotations: [{ target: 0, kind: 'direct', ids }] } })
  const { text } = await h.run(query)
  expect(text).toContain(source)
  if (missing) expect(text).toContain(missing)
  else expect(text).not.toContain('history_search')
})

it.each([
  ['How old was I when I moved?', 'I moved in 2018.', 'age (incomplete)'],
  ['How many years of education have I completed?', 'I completed secondary education in 2014 and graduated in 2020.', 'periods of study'],
  ['Any tips for extending battery life?', 'I charge my battery at home.', 'first-hand preferences or resources'],
])('names the missing input when a settled selection reaches its limit: %s', async (query, source, need) => {
  const h = fixture('active', 3000, 2, 4, undefined, undefined,
    { mode: 'active', groupedEvidence: true, supplementalCues: false, verifyPremises: true })
  h.add('statement', source)
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  h.selector.direct = async (_, text) => [{ text, purposes: [query.includes('tips') ? 'preference' : 'fact'] }]
  const ids = ['statement']
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    failure: 'retention-limit', evaluation: { ...thresholdEvidence(ids), annotations: [
      { target: 0, kind: 'direct', ids }, { target: 0, kind: 'range-incomplete', ids: [] },
    ] } })
  const { text } = await h.run(query)
  expect(text).toContain(source)
  expect(text).toContain(need)
  expect(text.match(/history_search/gu)).toHaveLength(1)
})

it.each(['missing', 'unrelated', 'matched'] as const)('checks the actual scope of a separately stated rate (%s)', async (mode) => {
  const h = fixture('active', 4096, 2, 4, undefined, undefined,
    { mode: 'active', groupedEvidence: true, supplementalCues: false, verifyPremises: true })
  h.add('paid', 'I spent $50 on studio supplies.')
  h.add('rate', 'My Elm program offers 4% cashback.')
  h.add('rule', 'The Elm program applies only to studio supplies.')
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  h.selector.direct = async (_, text) => [{ text, purposes: ['fact'] }]
  const ids = ['paid', 'rate', 'rule']
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), annotations: [
      ...ids.map(id => ({ target: 0, kind: 'direct', ids: [id] })),
      ...(mode === 'missing' ? [] : [{ target: 0, kind: 'matches', ids: [mode === 'matched' ? 'rule' : 'rate', 'paid'] }]),
    ] } })
  const { text } = await h.run('How much cashback did I earn for studio supplies through the Elm program?')
  expect(text).toContain('applies only')
  expect(text.includes('rule applicability')).toBe(mode !== 'matched')
})

it('reports independent missing conditions for every goal before optional commentary', async () => {
  const h = fixture('active', 750, 2, 4, undefined, undefined,
    { mode: 'active', groupedEvidence: true, supplementalCues: false, verifyPremises: true })
  h.add('sale', 'I spent $40 at the market.')
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  h.selector.direct = async () => [
    { text: 'How much cashback did I earn?', purposes: ['fact'] }, { text: 'Who issued my membership?', purposes: ['fact'] },
  ]
  const ids = ['sale']
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), annotations: [{ target: 0, kind: 'direct', ids }] } })
  const { text } = await h.run('How much cashback did I earn at the market and who issued my membership?')
  expect(text).toContain('goal 1: applicable rate')
  expect(text).toMatch(/goal 2/iu)
  expect(text.match(/history_search/gu)).toHaveLength(1)
  expect(text).toContain('$40')
})

it('distinguishes plans and calendar ranges from confirmed event days on the statement clock', () => {
  const h = fixture('active')
  const directory = new ReferenceDirectory()
  const rows = ["Tomorrow I'll check the lock.", 'I’ll fit the new lock tomorrow.', 'I checked the lock 2 days ago.',
    'I checked the lock last month.', 'I fitted a lock last week.', 'I installed it last Thursday.',
    '如果明天有时间，我会去跑步。', 'I did not change it yesterday.', 'I bought it 2 months ago.', 'I changed it 2 weeks ago.']
    .map((content, i) => {
      const event = h.session.append('user/message', human(content), { surfaceOp: 'append' })
      const source = { sessionId: h.session.id, eventSeq: event.seq }
      return h.store.create({ id: MemoryId(`date-${i}`), kind: 'fact', scope: 'own', content, sourceRefs: [source],
        sourceTimes: [{ source, role: 'user', sourceSessionIndex: i, messageIndex: 0, rawMessageIndex: 0,
          statementTime: { raw: '2024-03-01', value: '2024-03-01', precision: 'day', granularity: 'session', zone: 'unspecified' } }] })
    })
  directory.sync(rows)
  const labels = (i: number) => directory.ranges(rows[i]!).flatMap(span => span.labels)
  for (const i of [0, 1, 3, 4, 6, 7, 8]) expect(labels(i).some(label => label.startsWith('event day '))).toBe(false)
  expect(labels(0)).toContain('plan')
  expect(labels(1)).toContain('plan')
  expect(labels(2)).toContain('event day 2024-02-28')
  expect(labels(3)).toContain('calendar month 2024-02-01..2024-02-29')
  expect(labels(4)).toContain('calendar week (Mon–Sun) 2024-02-19..2024-02-25')
  expect(labels(5)).toContain('previous weekday 2024-02-29')
  expect(labels(8)).toContain('calendar month 2024-01-01..2024-01-31')
  expect(labels(9)).toContain('event day 2024-02-16')
})

it('shows time and unit cues only for delivered ranges without replacing the original numbers', async () => {
  const h = fixture('active', 4096, 2, 4, undefined, undefined, { mode: 'active', groupedEvidence: true })
  const contents = ['Yesterday I walked about 2 km.', 'I walked 500 m on 2024-03-03.', 'I plan to walk 12 km tomorrow.']
  for (const [i, content] of contents.entries()) {
    const event = h.session.append('user/message', human(content), { surfaceOp: 'append' })
    const source = { sessionId: h.session.id, eventSeq: event.seq }
    h.controller.observe(h.store.create({ id: MemoryId(`walk${i}`), kind: 'fact', scope: 'own', content, sourceRefs: [source],
      sourceTimes: [{ source, role: 'user', sourceSessionIndex: i, messageIndex: 0, rawMessageIndex: 0,
        statementTime: { raw: '2024-03-01', value: '2024-03-01', precision: 'day', granularity: 'session', zone: 'unspecified' } }] }))
  }
  const ids = ['walk0', 'walk1']
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  h.selector.direct = async (_, text) => [{ text, purposes: ['time'] }]
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), annotations: [{ target: 0, kind: 'interval', ids }] } })
  const { text } = await h.run('How long between my two walks?')
  expect(text).toContain('Yesterday I walked about 2 km.')
  expect(text).toContain('2024-02-29')
  expect(text).toContain('2000 m')
  expect(text).toContain('3 calendar days')
  expect(text).not.toContain('12000 m')
})

it('starts recall without waiting for work when round selection is disabled', async () => {
  const h = fixture('active', 4096, 2, 4, undefined, () => ({}))
  h.add('fare', 'The train fare was $40.')
  const gate = Promise.withResolvers<undefined>()
  let waiting = false
  h.selector.judgeWork = async (_, input) => {
    if (input.rows.length) {
      waiting = true
      await gate.promise
    }
    return undefined
  }
  const result = h.run()
  try {
    await vi.waitFor(() => { expect(h.batches.flat()).toContain('fare') }, { timeout: 500 })
    expect(waiting).toBe(true)
  } finally {
    gate.resolve(undefined)
    await result
  }
})

it.each([[true, false, 'on'], [false, false, 'on'], [true, true, 'on'], [true, true, 'off'], [true, true, 'error'],
  [true, true, 'unavailable'], [true, true, 'mixed'], [false, true, 'joint'], [false, true, 'duplicate']] as const)(
  'judges recent rounds, task work and recall independently (keep: %s, long last: %s, task: %s)', async (keep, longLast, task) => {
    const h = fixture('active', 4096, 2, 4, undefined, () => ({}), { mode: 'active', groupedEvidence: true },
      { maxRankRows: { min: 32, base: 512, max: 1024 } }, 2048)
    const { session } = h
    const source = Array.from({ length: 6 }, (_, i) => [
      { role: 'user' as const, content: `Orchard invoice number ${i}.` },
      { role: 'assistant' as const, content: i === 5 ? 'Orchard receipt verified.' : `Reply ${i}.` },
    ]).flat()
    const replayId = 'three-paths'
    session.append('debug/history-replay-intent', { version: 1, replayId, fingerprint: 'fixture', messageCount: source.length },
      { ignorable: true })
    await new HistoryReplayWriter(replayId, source).write(session, [], async () => {})
    session.append('debug/history-replay', { version: 1, replayId, fingerprint: 'fixture', receipt: {
      replayId, canPrompt: true, historyMode: 'continuum-active', sessionId: session.id, replayedMessages: 12, replayedTurns: 6,
      admittedRecords: 6, deduplicatedRecords: 0, rejectedCandidates: 0, failedCandidates: 0, uncoveredSources: 0,
      sourcePersistence: 'durable', indexPersistence: 'durable',
    } })
    const users = session.snapshotEvents().filter(e => e.type === 'user/message' && e.data.source.kind === 'user')
    for (const i of [0, 5]) {
      const record = h.store.create({ id: MemoryId(`bill-${i}`), scope: 'own', kind: 'fact', content: source[i * 2]!.content,
        sourceRefs: [{ sessionId: session.id, eventSeq: users[i]!.seq }] })
      h.controller.observe(record)
    }
    const reply = session.snapshotEvents().findLast(e => e.type === 'assistant/message')
    if (!reply) throw new Error('Missing replayed assistant reply')
    h.controller.observe(h.store.create({ id: MemoryId('proof'), scope: 'own', kind: 'fact', content: 'Orchard receipt verified.',
      sourceRefs: [{ sessionId: session.id, eventSeq: reply.seq }] }))
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
      content: [{ type: 'text', text: 'Task-only check.' }], source: { provider: 'fixture', model: 'test' },
    }) }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    if (task === 'off') Object.assign(h.workContext, { mode: 'off' })
    const started = new Set<string>()
    const release = Promise.withResolvers<undefined>()
    const ballots: string[][] = []
    h.selector.judgeWork = async (_, input) => {
      const paths = [...new Set(input.rows.map(row => row.replayRound ? 'recent' : 'work'))]
      if (paths.length) {
        ballots.push(paths)
        for (const path of paths) started.add(path)
        if (task === 'error' && input.lane === 'task') throw new Error('Local task judgement failed')
        if (task === 'unavailable' && input.lane === 'task') return undefined
        if (!longLast) await release.promise
      }
      if (input.lane === 'recent' && (task === 'mixed' || task === 'joint' || task === 'duplicate')) {
        const ids = input.rows[0]!.ids
        const prior = { phase: 'settled' as const, ruleVersion: 'test', requestDigest: 'a'.repeat(64),
          groups: [task === 'duplicate' ? ids : ['former-task'], ids],
          labels: task === 'joint' ? [['joint:0:1'], ['joint:0:1']] : [[], ['finding']] }
        return { applied: true, evidence: prior, reused: [prior] }
      }
      return { applied: true, recallChoices: { maxRankRows: paths.length ? 'increase' : 'decrease' },
        evidence: { phase: 'settled', groups: input.rows.map(row => row.ids), ruleVersion: 'test', requestDigest: 'b'.repeat(64),
          labels: input.rows.map(row => row.replayRound && keep ? ['finding'] : []) } }
    }
    h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
    h.selector.direct = async (_, text) => [{ text, purposes: ['fact'] }]
    const offered: string[] = []
    let depth: number | undefined
    h.selector.select = async (_, input) => {
      started.add('long')
      if (longLast) await release.promise
      depth = input.rankRows
      offered.push(...input.candidates.map(row => row.id))
      return { mode: 'active', outcome: 'jev', selectedIds: offered, baselineIds: offered, evaluation: {
        ...thresholdEvidence(offered), annotations: [{ target: 0, kind: 'requires', ids: ['bill-0', 'bill-5'] }],
      } }
    }
    const pending = h.run('Where are my orchard invoices?')
    try {
      await vi.waitFor(() => { expect(started.size).toBe(task === 'off' ? 2 : 3) }, { timeout: 500 })
      if (longLast) {
        const early = h.history.preview(session, session.deriveMessages(), { turn: 1, step: 2 })
        expect(JSON.stringify(early.map(row => row.content))).not.toContain('Reply 0.')
      }
    } finally {
      release.resolve(undefined)
      await pending
    }
    expect(ballots.map(row => row.join()).sort()).toEqual(task === 'off' ? ['recent'] : ['recent', 'work'])
    expect(depth).toBe(32)
    expect(offered.sort()).toEqual(['bill-0', 'bill-5', 'proof'])
    const all = h.history.preview(session, session.deriveMessages(), { turn: 1, step: 2 })
    const text = JSON.stringify(all.map(row => row.content))
    for (const i of [0, 5]) expect(text.split(source[i * 2]!.content)).toHaveLength(2)
    expect(text.split('Orchard receipt verified.')).toHaveLength(2)
    expect(text.includes('Reply 0.')).toBe(keep)
  })

it.each([['decrease', 32], ['default', 512], ['increase', 1024]] as const)(
  'passes the preset ranking allowance to the selector after a %s vote', async (choice, expected) => {
    const budgets = resolveRecallBudgets({ mode: 'active', maxRefs: 128, maxAgeMs: 60000, maxBytes: 16384,
      advice: false, recallBudgetRanges: true })
    const h = fixture('active', 32768, 2, 4, undefined, () => ({ maxRankRows: choice }),
      { mode: 'active', groupedEvidence: true }, budgets)
    h.add('amount', 'The warehouse shipped ten boxes.')
    h.add('weight', 'The warehouse weighed every box.')
    h.session.append('turn/start', { turn: 1 })
    h.session.append('step/start', { turn: 1, step: 1 })
    h.session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
      content: [{ type: 'text', text: 'I checked the manifest.' }], source: { provider: 'fixture', model: 'history' },
    }) }, { surfaceOp: 'append' })
    h.session.append('step/end', { turn: 1, step: 1 })
    h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
    h.selector.direct = async (_, text) => [{ text, purposes: ['fact'] }]
    const seen: number[] = []
    h.selector.select = async (_, input) => {
      seen.push(input.rankRows ?? -1)
      return { mode: 'active', outcome: 'jev', selectedIds: [], baselineIds: [], evaluation: thresholdEvidence([]) }
    }
    await h.run('What did the warehouse ship?')
    expect(seen).toEqual([expected])
  })

it('never offers group budgets beyond a stricter host ceiling', async () => {
  const votes: unknown[] = []
  const h = fixture('active', 3000, 2, 4, undefined, (input) => {
    votes.push(input.recallBudgets)
    return {}
  }, { mode: 'active', groupedEvidence: true, scanRefs: 60, pageRows: 4, maxRetainedRefs: 200 }, {
    maxScanRefs: { min: 32, base: 200, max: 512 }, maxDeliveryRows: { min: 4, base: 128, max: 200 },
  })
  h.session.append('turn/start', { turn: 1 })
  h.add('amount', 'The warehouse shipped ten boxes.')
  h.add('weight', 'Each box weighs one kilogram.')
  h.session.append('step/start', { turn: 1, step: 1 })
  h.session.append('assistant/message', { turn: 1, step: 1, stream: [],
    message: createAssistantMessage({ content: [{ type: 'text', text: 'I checked the warehouse manifest.' }],
      source: { provider: 'fixture', model: 'history' } }) }, { surfaceOp: 'append' })
  h.session.append('step/end', { turn: 1, step: 1 })
  await h.run('How heavy was the shipment?')
  expect(votes).toEqual([{ maxScanRefs: { min: 32, base: 60, max: 60 } }])
})

it.each([
  ['How many talks did I attend?', 'I never attended any talks.', 'collection', 'negative'],
  ['How many talks did I attend?', 'I planned to attend a talk.', 'collection', 'unknown'],
  ['How many talks did I attend?', 'I was going to attend, but did not.', 'collection', 'unknown'],
  ['How many talks did I attend?', 'I attended a talk.', 'collection', 'incomplete'],
  ['What is the age difference between me and Drew?', 'My brother Drew is 25 years old.', 'compare', 'first person'],
  ['Which hub is compatible with my computer?', 'The hub supports USB-C.', 'preference', 'existing device'],
  ['How much cashback did I earn?', 'I spent $18 on fruit. The rebate is 2% only for fuel.', 'fact', 'applicability'],
  ['How many days between my two visits?', 'I visited on 2024-03-04. I mentioned that same visit on 2024-03-05.', 'time', 'second event'],
] as const)('reports the condition and its support without inferring an answer (%s, %s)', async (query, content, purpose, state) => {
  const h = fixture('active', 3200, 2, 4, undefined, undefined,
    { mode: 'active', groupedEvidence: true, supplementalCues: false, verifyPremises: true })
  h.add('talk', content)
  h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
  h.selector.direct = async (_, text) => [{ text, purposes: [purpose] }]
  const ids = ['talk']
  h.selector.select = async () => ({ mode: 'active', outcome: 'jev', selectedIds: ids, baselineIds: ids,
    evaluation: { ...thresholdEvidence(ids), annotations: [{ target: 0, kind: 'direct', ids },
      ...state === 'incomplete' ? [{ target: 0, kind: 'range-incomplete', ids: [] }] : []] } })
  const { text } = await h.run(query)
  expect(text).toContain(content)
  expect(text).toContain(state)
  expect(text.includes('history_search')).toBe(state !== 'negative')
  expect(text).not.toContain('group totals')
})

it.each([
  ['reported result', 'applicable rate'], ['event interval', 'second event'],
])('suspends only the resolved target’s outstanding input while %s is actually delivered', (answer, input) => {
  const book = new groups.TaskEvidence()
  const versions = new Map([['answer', '1']])
  const receipts = new Map([['answer', 'call:1']])
  const gap = { target: 0, name: input, state: 'unknown' as const, ids: [], supplied: false }
  const other = { ...gap, target: 1 }
  const scope = { ...gap, name: 'remaining sources', state: 'incomplete' as const }
  const fact = { ...gap, name: answer, state: 'supported' as const, ids: ['answer'] }
  book.assess([gap, other, scope], versions, receipts, 8)
  book.assess([fact], versions, receipts, 8)
  expect(book.requirements(() => false, versions)).toContainEqual(gap)
  expect(book.requirements(() => true, versions)).toEqual([other, scope, fact])
  versions.delete('answer')
  expect(book.requirements(() => true, versions)).toContainEqual(gap)
})

it('requires both participants in a witnessed interval until an independent duration is delivered', () => {
  const book = new groups.TaskEvidence()
  const versions = new Map([['a', '1'], ['b', '1'], ['duration', '1']])
  const receipts = new Map([['a', 'call:1'], ['b', 'call:2'], ['duration', 'call:3']])
  const pair = { target: 0, name: 'event interval', state: 'supported' as const, supplied: false,
    ids: ['a', 'b'], bases: [['a', 'b']] }
  book.assess([pair], versions, receipts, 3)
  const read = (shown: string[]) => book.requirements(key => shown.includes(key), versions)[0]
  expect(read(['call:1'])).toMatchObject({ ids: [], state: 'unknown' })
  expect(read(['call:1', 'call:2'])).toMatchObject({ ids: ['a', 'b'], state: 'supported' })
  book.assess([{ ...pair, ids: ['duration'], bases: [['duration']] }], versions, receipts, 3)
  expect(read(['call:1'])).toMatchObject({ ids: [], state: 'unknown' })
  expect(read(['call:3'])).toMatchObject({ ids: ['duration'], state: 'supported' })
  versions.delete('a')
  expect(read(['call:2'])).toMatchObject({ ids: [], state: 'unknown' })
})

it('indexes literal clauses and exposes the context needed by a dependent action', () => {
  const h = fixture('active')
  const content = '我今年32岁，已经在上海住了5年。我弟弟Alex今年21岁，最近刚买了一台相机。'
  const record = h.add('profile', content)
  const directory = new ReferenceDirectory()
  directory.sync([record])
  const spans = directory.ranges(record)
  expect(spans.map(s => content.slice(s.start, s.end))).toEqual(['我今年32岁', '已经在上海住了5年', '我弟弟Alex今年21岁', '最近刚买了一台相机'])
  expect(spans[0]?.labels).toEqual(expect.arrayContaining(['age', 'speaker reference']))
  expect(spans[1]?.labels).toEqual(expect.arrayContaining(['duration', 'location']))
  expect(spans[2]?.labels).toContain('other subject')
  expect(spans[3]?.labels).not.toContain('speaker reference')
  const action = directory.search('相机', new Set(), new Map(), 2)[0]
  expect(action?.record).toBe(record)
  expect(content.slice(action!.span.start, action!.span.end)).toContain('我弟弟Alex今年21岁，最近刚买了一台相机')
  const rule = h.add('rule', 'If my payment exceeds $1,500.50, I receive 2% back.')
  directory.sync([rule])
  expect(directory.ranges(rule)).toHaveLength(1)
  expect(directory.ranges(record)).toEqual([])
})

it('finds a related resource and its withdrawal beyond broad matches before filling the profile budget', () => {
  const h = fixture('active')
  const directory = new ReferenceDirectory()
  const filler = Array.from({ length: 64 }, (_, i) => h.add(`f-${i}`, `I bought travel guides for trip ${i}.`))
  const owned = h.add('owned-device', 'I bought a portable power bank.')
  const lost = h.add('lost-device', 'I lost my portable power bank.')
  const others = h.add('not-mine', 'My daughter bought a power bank.')
  const query = 'What can keep my battery charged on a trip?'
  const find = () => directory.search(query, new Set(['current context', 'stable preference', 'resource change']),
    new Map(), 2, 2).map(hit => hit.record.id)
  directory.sync([...filler, others, owned, lost])
  expect(find().toSorted()).toEqual(['lost-device', 'owned-device'])
  directory.sync([...filler, others, owned])
  expect(find()).toContain('owned-device')
  expect(find()).not.toContain('lost-device')
  directory.sync([...filler, others])
  expect(find()).not.toContain('not-mine')
})

it('keeps distinct relation hints, original precision and bounded access for the same subject', () => {
  const h = fixture('active')
  const dir = new ReferenceDirectory()
  const older = h.add('old', 'Robin has 1,250 followers on 2024-01-01.')
  const recent = h.add('new', 'Robin now has almost 1,300 followers on 2024-03-01.')
  const other = h.add('other', 'Taylor now has almost 1,300 followers on 2024-03-01.')
  const dates = h.add('window', 'My transit pass is effective from 2024-02-01 until 2024-03-31.')
  const prior = h.add('move', 'Robin moved to London.')
  const age = h.add('age', 'Robin is 32 years old.')
  dir.sync([older, recent, other, dates, prior, age])
  const info = dir.describe(older, 0, older.content.length, 6)
  const refs = info.references.filter(row => row.id === 'new').map(row => row.kind)
  expect(refs).toEqual(expect.arrayContaining(['subject', 'attribute', 'sequence', 'update']))
  expect(info.references.some(row => row.id === 'other')).toBe(false)
  expect(dir.ranges(older)[0]?.labels).toContain('stated number 1250')
  expect(dir.ranges(recent)[0]?.labels).toContain('estimated number 1300')
  expect(dir.describe(age, 0, age.content.length, 8).references).toContainEqual({ id: 'move', kind: 'inference' })
  const at = (day: string) => dir.search(`pass as of ${day}`, new Set(['change']), new Map(), 1).map(x => x.record.id)
  expect(at('2024-02-14')).toEqual(['window'])
  expect(dir.search('on 2024-02-14', new Set(), new Map(), 1).map(x => x.record.id)).toEqual(['window'])
  expect(dir.search('on 2024-04-01', new Set(), new Map(), 1).map(x => x.record.id)).not.toContain('window')
  dir.sync([other])
  expect(dir.describe(older, 0, older.content.length, 4).references).toEqual([])
})

it.each(['normal', 'directory', 'relations', 'recallGroups', 'conditions', 'broken'] as const)(
  'degrades only the disabled or unavailable enhancement and still delivers independent evidence (%s)', async (which) => {
    const disabled = which === 'normal' || which === 'broken' ? [] : [which]
    const h = fixture('active', 3100, 2, 4, undefined, undefined,
      { mode: 'active', groupedEvidence: true, groupLimit: 4, disabledEnhancements: disabled, supplementalCues: false })
    h.add('base', 'I paid $60 for market groceries.')
    h.add('rule', 'My market membership earns a 5% rebate.')
    const broken = which === 'broken' ? vi.spyOn(ReferenceDirectory.prototype, 'sync').mockImplementationOnce(() => {
      throw new Error('unavailable index')
    }) : undefined
    onTestFinished(() => { broken?.mockRestore() })
    h.selector.runtimeConfiguration = () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true })
    h.selector.direct = async (_, text) => [{ text, purposes: ['fact'] }]
    const seen: { groups?: number | undefined; linked: boolean }[] = []
    h.selector.select = async (_, input) => {
      seen.push({ groups: input.groupLimit, linked: input.candidates.some(row => !!row.references?.length) })
      const ids = ['base']
      return { mode: 'active', outcome: 'jev', baselineIds: ids, selectedIds: ids,
        evaluation: { ...thresholdEvidence(ids), annotations: [{ kind: 'direct', target: 0, ids }] } }
    }
    const { text } = await h.run('How much cashback did I earn at the market?')
    expect(text).toContain('$60')
    expect(seen).toEqual([{ groups: which === 'recallGroups' ? 0 : 4,
      linked: !['directory', 'relations', 'broken'].includes(which) }])
    expect(text.includes('applicable rate')).toBe(which !== 'conditions')
  })

it('uses the question clock only to resolve its own time words, never as an unrelated event filter', () => {
  const h = fixture('active')
  const now = h.add('unrelated', 'I renewed a permit on 2024-03-01.')
  const sought = h.add('target', 'I went sailing on 2024-02-29.')
  const prior = h.add('prior', 'I visited the pier on 2024-01-18.')
  const directory = new ReferenceDirectory()
  directory.sync([now, prior, sought])
  const day = (query: string) => directory.search(`Current Date: 2024-03-01\nQuestion: ${query}`, new Set(), new Map(), 1)
    .map(row => row.record.id)
  expect(day('When did I go sailing?')).toEqual(['target'])
  expect(day('What happened yesterday?')).toEqual(['target'])
  expect(day('What happened on 2024-01-18?')).toEqual(['prior'])
  expect(day('What happened today?')).toEqual(['unrelated'])
})

it('finds a recalled event inside a question without treating an imagined expense as a confirmed amount', () => {
  const h = fixture('active')
  const earlier = h.add('past', 'Do you remember when I paid $320 for piano repairs?')
  const hypothetical = h.add('hypothetical', 'What if I paid $240 for piano repairs?')
  const directory = new ReferenceDirectory()
  directory.sync([hypothetical, earlier])
  const hits = directory.search('How much did I pay for piano repairs?', new Set(['quantity']), new Map(), 4)
  expect(hits.map(hit => hit.record.id)).toEqual(['past'])
  expect(hits[0]?.span.labels).toContain('question')
  expect(hits[0]?.span.labels).not.toContain('confirmation')
  expect(directory.search('Suggest a piano.', new Set(['stable preference']), new Map(), 1)).toEqual([])
})

it('retains a role attached to a first-person preference, but not a question about another person', () => {
  const h = fixture('active')
  const profile = h.add('profile', 'As an aspiring comedian, I am looking for a regular practice venue.')
  const question = h.add('question', 'My neighbor enjoys comedy. What should they watch?')
  const dir = new ReferenceDirectory()
  dir.sync([question, profile])
  const found = dir.search('Suggest a movie for me.', new Set(['stable preference', 'current context']), new Map(), 1)
  expect(found.map(row => row.record.id)).toEqual(['profile'])
  expect(profile.content.slice(found[0]!.span.start, found[0]!.span.end)).toContain('As an aspiring comedian, I am')
})
