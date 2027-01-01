import { describe, expect, it } from 'vitest'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { MemoryId, MemoryRecordIndex, MemoryRecordStore } from '../src/index.ts'
import { retrieveMemoryWorkingSetWithReport } from '../src/retrieval.ts'

const limits = { maxCandidates: 2, maxExcerptBytes: 100, maxTotalBytes: 1000 }

function facts(...texts: string[]): MemoryRecordStore {
  const store = new MemoryRecordStore()
  texts.forEach((content, i) => store.create({
    id: MemoryId(String(i)), kind: 'fact', scope: 'workspace', content,
    sourceRefs: [{ sessionId: SessionId('a'), eventSeq: SessionSeq(i) }],
  }))
  return store
}

describe('Evidence retrieval before candidate truncation', () => {
  it('keeps the verified session header out of body terms without shifting source positions', () => {
    const store = new MemoryRecordStore()
    const source = { sessionId: SessionId('a'), eventSeq: SessionSeq(5) }
    const content = 'Time: 2026-09-12\nLocation: Boston\n' + 'More context. '.repeat(20) + 'Meeting in Austin.'
    store.create({ id: MemoryId('header'), kind: 'fact', scope: 'workspace', content, sourceRefs: [source],
      sourceTimes: [{ source, role: 'user', sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: 0,
        statementTime: { raw: '2026-09-12', value: '2026-09-12', precision: 'day', granularity: 'session', zone: 'unspecified' } }] })
    const index = new MemoryRecordIndex()
    index.rebuild(store.snapshot())
    const read = (query: string) => retrieveMemoryWorkingSetWithReport(store, { ...limits, index, evidenceRecall: true }, query).workingSet
    expect(read('Boston').candidates).toHaveLength(0)
    const [match] = read('Austin').candidates
    expect(match?.excerpt).toContain('Austin')
    expect(match?.excerpt).toEqual(content.slice(match?.excerptStart, match?.excerptEnd))
  })

  it('finds inflections and initialisms at token boundaries without promoting partial alternatives over exact names', () => {
    const store = facts('My exhibition was called Nimbus.', 'At exhibitions I spotted baskets.',
      'My MSc was in HCI.', 'The exhibit is in a library.', 'The HCI accelerator opened.')
    const index = new MemoryRecordIndex()
    index.rebuild(store.snapshot())
    const read = (query: string) => retrieveMemoryWorkingSetWithReport(store, { ...limits, index, evidenceRecall: true }, query)
      .workingSet.candidates.map(candidate => String(candidate.id))
    expect(read('exhibitions')).toEqual(['1', '0'])
    expect(read('basket')).toEqual(['1'])
    expect(read('Human Computer Interaction')).toEqual(['2', '4'])
    expect(read('HCI accelerator')).toEqual(['4', '2'])
    expect(read('CLI')).toEqual([])
  })

  it('uses verified source positions for supplements without crossing segments, speakers, sessions or pending writes', () => {
    const store = new MemoryRecordStore()
    function put(content: string, seq: number, segment: number, message: number, session = 'a', role: 'user' | 'assistant' = 'user') {
      const source = { sessionId: SessionId(session), eventSeq: SessionSeq(seq) }
      return store.create({
        id: MemoryId(String(seq)), kind: 'fact', scope: 'workspace', content, sourceRefs: [source],
        sourceTimes: [{ source, role, sourceSessionIndex: segment, messageIndex: message, rawMessageIndex: message, statementTime: null }],
      })
    }
    put('My parrot is called Kiwi.', 12, 4, 0)
    put('Kiwi is green.', 13, 5, 0)
    put('Kiwi is black.', 14, 4, 2, 'b')
    put('Kiwi may be yellow.', 15, 4, 1, 'a', 'assistant')
    put('I like the ocean.', 39, 4, 2)
    put('Kiwi has red feathers.', 157, 4, 8)
    const index = new MemoryRecordIndex()
    index.rebuild(store.snapshot())
    index.enqueue(put('Kiwi is blue.', 171, 4, 3))
    const retrieve = () => retrieveMemoryWorkingSetWithReport(store, { ...limits, evidenceRecall: true, index }, 'What colour is my parrot?')
    const result = retrieve()
    expect(result.workingSet.candidates.map(row => [String(row.id), row.score])).toEqual([['12', 1], ['157', 0]])
    expect(result.facts.prefiltered.map(row => String(row.id))).not.toContain('157')
    expect(result.facts.prefiltered.map(row => String(row.id))).toContain('171')
    expect(result.report.matchedRecords).toBe(1)
    store.deactivate(MemoryId('12'), 1)
    expect(retrieve().workingSet.candidates).toEqual([])
  })

  it('prioritizes a first-person source and anchors its excerpt on the whole subject, not a prefix inside a longer word', () => {
    const store = new MemoryRecordStore()
    for (const role of ['assistant', 'user'] as const) {
      const seq = role === 'user' ? 9 : 5
      const source = { sessionId: SessionId('a'), eventSeq: SessionSeq(seq) }
      const content = role === 'user' ? `Catapult ${'notes '.repeat(70)}my cat is named Iris.` : 'Your cat could be named Pip.'
      store.create({
        id: MemoryId(role), kind: 'fact', scope: 'workspace', content, sourceRefs: [source],
        sourceTimes: [{ source, role, sourceSessionIndex: 1, messageIndex: seq, rawMessageIndex: seq, statementTime: null }],
      })
    }
    const result = retrieveMemoryWorkingSetWithReport(store, { ...limits, maxCandidates: 1, maxExcerptBytes: 40, evidenceRecall: true }, 'cat')
    expect(result.workingSet.candidates[0]?.id).toBe('user')
    expect(result.workingSet.candidates[0]?.excerpt).toContain('cat is named Iris')
  })

  it('uses body text only and joins different subjects within a verified audience, never a different owner', () => {
    const store = new MemoryRecordStore()
    for (const [n, subject, owner, content] of [
      [1, 'profile', 'a', 'My boat is Marlin.'],
      [2, 'event', 'b', 'Marlin sunk in the harbor.'],
      [3, 'event', 'a', 'Marlin is painted gold.'],
    ] as const) {
      const source = { sessionId: SessionId('a'), eventSeq: SessionSeq(n) }
      store.create({
        id: MemoryId(String(n)), kind: 'fact', scope: `continuum-v1:${subject}:user:${owner.repeat(64)}`, content, sourceRefs: [source],
        sourceTimes: [{ source, role: 'user', sourceSessionIndex: 1, messageIndex: n, rawMessageIndex: n, statementTime: null }],
      })
    }
    const index = new MemoryRecordIndex()
    index.rebuild(store.snapshot())
    const read = (query: string) => retrieveMemoryWorkingSetWithReport(store, { ...limits, index, evidenceRecall: true }, query)
    expect(read('profile user fact').workingSet.candidates).toEqual([])
    expect(index.idsForTerms(['continuum-v1', 'profile', 'user', 'fact', 'a'.repeat(64)])).toEqual([])
    expect(retrieveMemoryWorkingSetWithReport(store, limits, 'profile user fact').workingSet.candidates).toEqual([])
    const result = read('Question: What color is my boat?\nAnswer:')
    expect(result.workingSet.candidates.map(hit => hit.id)).toEqual(['1', '3'])
    expect(result.report.terms).toEqual(['color', 'boat'])
    expect(read('问题：帆船\n回答：').report.terms).toEqual(['帆船'])
    expect(read('Local date: 2026/01/19 — boat identifier\n请说明').report.terms).toContain('boat')
  })

  it('retrieves separate paid amounts before plans and descriptive matches in an expense total', () => {
    const store = facts(
      'The telescope mount is expensive. I need to cut my expenses this year.',
      'I am considering buying an optical telescope for $500 next year.',
      'I paid $24 for telescope tubing.',
      'The telescope lens cost $18.',
    )
    const result = retrieveMemoryWorkingSetWithReport(store, { ...limits, evidenceRecall: true },
      'How much in total have I spent on telescope-related expenses this year?')
    expect(result.workingSet.candidates.map(c => c.id).sort()).toEqual(['2', '3'])
  })

  it('uses the transaction sentence, not an unrelated plan or amount elsewhere in the message', () => {
    const store = facts(
      'This year I paid $300 for insurance.',
      'I am considering a telescope purchase next year.',
      'I bought the telescope lens for $40. I might buy a tripod next year.',
      'I paid $18 for a telescope filter.',
    )
    const query = 'How much did I spend on telescope-related expenses this year?'
    const result = retrieveMemoryWorkingSetWithReport(store, { ...limits, evidenceRecall: true }, query)
    expect(result.workingSet.candidates.map(c => c.id).sort()).toEqual(['2', '3'])
  })

  it('finds related forms of a past action even when the question uses an infinitive', () => {
    const store = facts('Last month I repaired an awning.', 'We were repairing a shelf.', 'A repairable hinge.')
    const index = new MemoryRecordIndex()
    index.rebuild(store.snapshot())
    const read = retrieveMemoryWorkingSetWithReport(store, { ...limits, evidenceRecall: true, index }, 'What did I repair?')
    expect(read.workingSet.candidates.map(c => c.id).sort()).toEqual(['0', '1'])
  })

  it('binds a payment to its subject rather than an unrelated price in the same message', () => {
    const store = facts(
      'I spent $700 on flights. Which telescope should I buy this year?',
      'I did not spend $80 on a telescope.',
      'My telescope cost $32.',
      'I bought a telescope mount. It cost $12.',
    )
    const read = retrieveMemoryWorkingSetWithReport(store, { ...limits, evidenceRecall: true },
      'How much did I spend on my telescope this year?')
    expect(read.workingSet.candidates.map(row => row.id).sort()).toEqual(['2', '3'])
  })

  it('prioritizes distinct completed activities with durations over generic requests and future plans', () => {
    const store = facts(
      'How many hours of training for races will I need this year?',
      'This year I plan to spend 80 hours training for races.',
      'I trained for 12 hours for the relay race.',
      'The hill race took me 2 hours.',
    )
    const result = retrieveMemoryWorkingSetWithReport(store, { ...limits, evidenceRecall: true },
      'How many hours did I spend on races this year?')
    expect(result.workingSet.candidates.map(c => c.id).sort()).toEqual(['2', '3'])
  })

  it('keeps an elapsed duration with the trip instead of treating recency or a proposed duration as the answer', () => {
    const store = facts(
      'I was traveling in Milan many years ago. My entire trip took place then.',
      'I was in Milan three months ago. I spent five days exploring the city.',
      'I just returned from a 3-day excursion to Milan.',
      'How long should my next Milan trip be?',
    )
    const read = retrieveMemoryWorkingSetWithReport(store, { ...limits, evidenceRecall: true }, 'How long was I in Milan for?')
    expect(read.workingSet.candidates.map(hit => hit.id).sort()).toEqual(['1', '2'])
  })

  it('gives a completed transaction in the same shopping context a chance over generic descriptions', () => {
    const store = facts('Which grocery store is best for my budget?',
      'I went grocery shopping. The weather was warm. I ordered from Market Street and spent $19.',
      'What grocery store do you use most often?')
    const result = retrieveMemoryWorkingSetWithReport(store, { ...limits, maxCandidates: 1, evidenceRecall: true },
      'Which grocery store did I spend the most money at?')
    expect(result.workingSet.candidates.map(hit => hit.id)).toEqual(['1'])
  })

  it('does not rank spending money over spending time on the same activity', () => {
    const store = facts('I spent $55 on my sailing lessons.', 'Sailing took me three hours.',
      'I spent two hours sailing yesterday. I will go again.')
    const read = retrieveMemoryWorkingSetWithReport(store, { ...limits, evidenceRecall: true },
      'How many hours did I spend sailing in total?')
    expect(read.workingSet.candidates.map(c => c.id).sort()).toEqual(['1', '2'])
  })

  it('prefers assertions about past events across conversations over plans, repeated setup and date-only hits', () => {
    const store = new MemoryRecordStore()
    const rows = [
      [1, 'How many ferry rides did I take last month?'],
      [1, 'I plan to take many ferry rides next month.'],
      [2, 'I went on a ferry ride to the harbor.'],
      [2, 'I went on a ferry ride to the harbor with friends last month.'],
      [3, 'Do you know the port? I returned by ferry on Monday.'],
      [4, 'Last month I visited many places and took pictures.'],
    ] as const
    rows.forEach(([segment, content], i) => {
      const source = { sessionId: SessionId('local'), eventSeq: SessionSeq(i) }
      store.create({ id: MemoryId(String(i)), scope: 'workspace', content, kind: 'fact', sourceRefs: [source],
        sourceTimes: [{ source, sourceSessionIndex: segment, messageIndex: i, rawMessageIndex: i, role: 'user', statementTime: null }] })
    })
    const read = retrieveMemoryWorkingSetWithReport(store, { ...limits, evidenceRecall: true },
      'How many ferry rides did I take last month?')
    expect(read.workingSet.candidates.map(hit => hit.record.sourceTimes?.[0]?.sourceSessionIndex).sort()).toEqual([2, 3])
  })

  it('keeps an explicit inventory value even when the owner also asks about using the supplies', () => {
    const store = facts('I ordered a carton of tiles yesterday.', 'I tested different tiles last week.',
      'How should I use my spare tiles? I have 16 tiles in stock.')
    const result = retrieveMemoryWorkingSetWithReport(store, { ...limits, evidenceRecall: true },
      'How many spare tiles do I have in stock?')
    expect(result.workingSet.candidates[0]?.id).toBe('2')
  })

  it('leaves room for another direct event before supplementing a count from a nearby discussion', () => {
    const records = new MemoryRecordStore()
    const items = [[0, 'I toured two galleries in Delphi with Robin.'], [0, 'Robin recommended an island.'],
      [1, 'Yesterday I toured a gallery.']] as const
    items.forEach(([segment, content], i) => {
      const source = { sessionId: SessionId('unit'), eventSeq: SessionSeq(i) }
      records.create({ id: MemoryId(String(i)), kind: 'fact', scope: 'workspace', content, sourceRefs: [source],
        sourceTimes: [{ source, role: 'user', sourceSessionIndex: segment, rawMessageIndex: i, messageIndex: i, statementTime: null }] })
    })
    const read = retrieveMemoryWorkingSetWithReport(records, { ...limits, evidenceRecall: true }, 'How many galleries have I toured?')
    expect(read.workingSet.candidates.map(c => c.id).sort()).toEqual(['0', '2'])
  })

  it('does not demote an independent fact from a second message in a relevant conversation below a passing mention', () => {
    const store = new MemoryRecordStore()
    const rows = [[1, 'I visited the east gallery.'], [1, 'I also visited the west gallery.'],
      [2, 'My friend is interested in galleries.']] as const
    rows.forEach(([segment, content], i) => {
      const source = { sessionId: SessionId('local'), eventSeq: SessionSeq(i) }
      store.create({ id: MemoryId(String(i)), scope: 'workspace', kind: 'fact', content, sourceRefs: [source],
        sourceTimes: [{ source, sourceSessionIndex: segment, messageIndex: i, rawMessageIndex: i, role: 'user', statementTime: null }] })
    })
    const read = retrieveMemoryWorkingSetWithReport(store, { ...limits, evidenceRecall: true }, 'How many galleries did I visit?')
    expect(read.workingSet.candidates.map(hit => hit.id).sort()).toEqual(['0', '1'])
  })

  it('recognizes a first-person outcome attached to a topic question without promoting an unrelated next sentence', () => {
    const store = facts('I tried the pottery workshop at the studio.',
      'What other pottery workshops do I have nearby? My friend borrowed a tent.',
      'Can you recommend a pottery workshop? I recently went to one at our library.',
      'Are there other pottery workshops? I plan to attend one in June.')
    const read = retrieveMemoryWorkingSetWithReport(store, { ...limits, evidenceRecall: true },
      'How many pottery workshops did I attend?')
    expect(read.workingSet.candidates.map(hit => hit.id).sort()).toEqual(['0', '2'])
  })

  it('keeps independent purchase amounts ahead of date headers and repeated text', () => {
    const store = facts(
      'Session Date: 2026/01/03 (Sat) 00:42\nWhat are my colleagues planning?',
      'I paid $18 for my telescope mount.',
      'I paid $18 for my telescope mount.',
      'The telescope lens cost $16.',
    )
    const index = new MemoryRecordIndex()
    index.rebuild(store.snapshot())
    const query = 'Current Date: 2026/01/03 (Sat) 00:42\nWhat are my telescope-related expenses?'
    expect(retrieveMemoryWorkingSetWithReport(store, limits, query).workingSet.candidates.map(item => item.id))
      .toEqual([MemoryId('0'), MemoryId('1')])
    for (const config of [{ ...limits, evidenceRecall: true }, { ...limits, evidenceRecall: true, index }]) {
      const { workingSet, facts: report } = retrieveMemoryWorkingSetWithReport(store, config, query)
      expect(workingSet.candidates.map(item => item.id)).toEqual([MemoryId('1'), MemoryId('3')])
      expect(report.excluded).toContainEqual({ id: MemoryId('2'), reason: 'candidate-limit' })
      expect(workingSet.bytes).toBeLessThanOrEqual(limits.maxTotalBytes)
    }
  })
})
