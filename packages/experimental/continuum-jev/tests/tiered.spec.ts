/** End-to-end rank page scheduling through the public selector, with a controlled native provider. */
import { expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { MemoryId, objectVotes, witnessOptions } from '@deepseek-ai/dsh-continuum'
import { validateJevRequest, type JevChoiceBatchRequest, type JevResponse } from '@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin'
import { selectContinuumMemory, type ContinuumJev, type ContinuumJevConfig } from '../src/index.ts'

const config = {
  mode: 'active', selection: 'rank', evidenceSelection: true, evidenceRanking: 'tiered',
  timeoutMs: 5000, maxRequestBytes: 131072, sessionDataClasses: ['workspace'],
  privacyPolicy: { mode: 'controlled', approvedRemoteIds: ['fixture'], approvedRemoteDataClasses: ['workspace'] },
} satisfies ContinuumJevConfig
const query = 'Which orchard inspections have supporting records?'
function input(n: number) {
  const candidates = Array.from({ length: n }, (_, i) => ({ id: MemoryId(`r${i}`), label: 'inspection',
    excerpt: `Orchard inspection ${i} noted.`, role: 'user' as const, sourceIdentity: `s${i}`, revision: 1, score: 1, tags: [],
    linked: [{ id: MemoryId(`r${i ^ 1}`), kind: 'complementary' as const, newer: false }],
  }))
  return { query, targets: [{ text: query, purposes: ['fact'] }], candidates, evidencePlan: true,
    groupedEvidence: true, groupMembers: 2, groupLimit: n / 2, rankRows: n }
}
function stageOf(request: JevChoiceBatchRequest) {
  const key = Object.keys(request.questions)[0]!
  return key.startsWith('rank3_') ? 0 : key.startsWith('fine_') ? 1 : 2
}
function harness(weight: (s: number, key: string) => number, limit = 6) {
  const calls: JevChoiceBatchRequest[] = []
  const peak = [0, 0, 0]
  const active = [0, 0, 0]
  const crossed: number[] = []
  const finished: number[] = []
  const provider: ContinuumJev = {
    nativeNoulBatch: true,
    resolve: r => ({ ...validateJevRequest(r), providerId: 'fixture', model: 'test' }),
    providerInfo: () => ({ id: 'fixture', model: 'test', endpoint: 'http://localhost' }),
    fitsChoiceBatch: r => Object.values(r.questions).every(q => Object.keys(q.criteria).length <= limit),
    async scoreChoiceBatch(request) {
      const s = stageOf(request)
      if (active.some((n, j) => j !== s && n > 0)) crossed.push(s)
      const index = calls.push(request) - 1
      active[s] = active[s]! + 1
      peak[s] = Math.max(peak[s]!, active[s])
      await new Promise(resolve => setTimeout(resolve, index === 0 ? 30 : 1))
      finished.push(index)
      active[s] = active[s] - 1
      const answers = Object.fromEntries(Object.entries(request.questions).map(([name, q]) => {
        const keys = Object.keys(q.criteria)
        const weights = keys.map(k => weight(s, k))
        const sum = weights.reduce((a, b) => a + b)
        const probabilities = Object.fromEntries(keys.map((key, i) => [key, weights[i]! / sum]))
        const choice = keys[weights.indexOf(Math.max(...weights))]!
        return [name, { type: 'choice' as const, choice, probabilities, confidence: probabilities[choice]! }]
      }))
      return { model: 'test', answers, usage: { inputTokens: 42, outputTokens: 0 } }
    },
    async decide(request) {
      const answers: Record<string, JevResponse['answers'][string]> = {}
      for (const [key, q] of Object.entries(request.questions)) {
        if (q.type !== 'choice') answers[key] = { type: 'noul', noul: 0.01 }
        else answers[key] = { type: 'choice', choice: 'drop', confidence: 0.9, probabilities: { keep: 0.05, drop: 0.9, exclude: 0.05 } }
      }
      return { kind: 'ok', spec: provider.resolve(request), response: { model: 'test', answers } }
    },
  }
  return { calls, provider, peak, crossed, finished }
}

it.each([8, 3, 1])('runs independent pages at %i lanes and settles each tier before the next', async (lanes) => {
  const h = harness((s, key) => s === 1 && key.endsWith('__drop') || s === 2 && key.endsWith('__keep') ? 100 : 1)
  const result = await selectContinuumMemory(h.provider, { ...config, ...(lanes === 8 ? {} : { rankConcurrency: lanes }) }, input(96))
  expect(h.peak).toEqual([lanes, lanes, lanes])
  expect(h.crossed).toEqual([])
  if (lanes > 1) expect(h.finished[0]).not.toBe(0)
  expect(result.evaluation.questionBindings?.map(b => b.key)).toEqual(Array.from({ length: 96 }, (_, i) => `m${i}`))
  expect(result.evaluation.groupJudgements).toHaveLength(48)
  expect(result.evaluation.groupJudgements?.every(g => g.state === 'selected')).toBe(true)
  expect(result.selectedIds).toHaveLength(96)
  expect(h.calls.map(stageOf)).toEqual([...Array<number>(16).fill(0), ...Array<number>(48).fill(1), ...Array<number>(24).fill(2)])
})

it('binds the locally winning alternative instead of the global maximum', async () => {
  const h = harness((level, key) => level === 1 && key.endsWith('__drop') || key.endsWith('__either_2_3') ? 1000 : 1, 255)
  const query = 'How much was the Elm rebate on the cartons?'
  const candidates = ['I bought four cartons from Elm.', 'My Elm unit price was $20.',
    'The Elm rebate was 3% for cartons.', 'Elm rate: 3%.'].map((excerpt, i) => ({
    ...input(4).candidates[i]!, linked: [], origin: { group: 'order', position: i }, excerpt,
  }))
  const result = await selectContinuumMemory(h.provider, config, { ...input(4), query, candidates,
    targets: [{ text: query, purposes: ['fact'] }], groupLimit: 1, groupMembers: 4 })
  expect(h.calls.map(stageOf)).toEqual([1, 2])
  expect(result.selectedIds.toSorted()).toEqual(['r0', 'r1', 'r3'])
  expect(result.evaluation.annotations?.find(x => x.group)?.group).toMatchObject({
    required: ['r0', 'r1'], alternatives: ['r2', 'r3'], ballot: 'either_2_3',
  })
})

it('rejects incomplete group distributions and cannot promote a tie or invalid form', () => {
  const key = 'joint_m0_m1_m2'
  const labels = ['keep', ...witnessOptions(3), 'drop', 'uncertain']
  const probabilities = Object.fromEntries(labels.map(k => [`${key}__${k}`, 1 / labels.length]))
  const decode = (values: Record<string, number>) => objectVotes({ [`groups_${key}`]: { type: 'choice', probabilities: values } })
  expect(decode(probabilities)?.get(key)?.choice).toBe('uncertain')
  expect(decode({ ...probabilities, joint_m0_m1_m2__keep: 0 })).toBeUndefined()
  expect(decode({ ...probabilities, bad: 0.001 })).toBeUndefined()
  expect(decode({ joint_m0_m1_m2__keep: 1 })).toBeUndefined()
})

it('compares local votes even with a tiny share of the global probability', () => {
  const votes = objectVotes({ fine_m0: { type: 'choice', probabilities: {
    m0__keep: 0.9, m0__drop: 0.08, m0__exclude: 0.01,
    m1__keep: 0.009, m1__drop: 0.0008, m1__exclude: 0.0002,
  } } })
  expect(votes?.get('m0')?.choice).toBe('keep')
  expect(votes?.get('m1')?.choice).toBe('keep')
  expect(votes?.get('m1')?.confidence).toBeCloseTo(0.9)
})

it('never offers an excluded member and admits drops only with a confirmed group', async () => {
  const h = harness((s, key) => {
    if (s === 0) return 1
    if (s === 1) return key.endsWith(key.startsWith('m0__') ? '__exclude' : '__drop') ? 100 : 1
    return key.endsWith('__keep') ? 100 : 1
  }, 255)
  const result = await selectContinuumMemory(h.provider, config, input(8))
  expect(result.selectedIds).not.toContain('r0')
  expect(result.selectedIds.length).toBeGreaterThan(1)
  const groups = h.calls.filter(r => stageOf(r) === 2)
  expect(groups.length).toBeGreaterThan(0)
  for (const page of groups) expect((page.state as { sources: object }).sources).not.toHaveProperty('m0')
})

it('never sends the full text as coarse input and never excludes from a shortened excerpt', async () => {
  const h = harness((_, key) => key.endsWith('__keep') ? 100 : 1, 255)
  const rows = input(10)
  for (const row of rows.candidates) row.excerpt = 'abcdef'.repeat(30) + ' target ' + '世界'.repeat(30)
  const result = await selectContinuumMemory(h.provider, { ...config, rankCoarseChars: 30, maxRecallQuestions: 20 }, rows)
  expect(JSON.stringify(h.calls[0]?.state)).not.toContain(' target ')
  expect(JSON.stringify(h.calls[1]?.state)).toContain(' target ')
  expect(result.selectedIds).toHaveLength(10)
  expect(result.evaluation.questionBindings).toHaveLength(10)
})

it.each([0, 1.5, 9])('rejects invalid concurrency %i before a provider can see data', async (rankConcurrency) => {
  const h = harness(() => 1)
  await expect(selectContinuumMemory(h.provider, { ...config, rankConcurrency }, input(12))).rejects.toThrow('rankConcurrency')
  expect(h.calls).toEqual([])
})

it('accounts by object, not by the number of choice questions', async () => {
  const h = harness((_, key) => key.endsWith('__keep') ? 90 : 1, 255)
  const result = await selectContinuumMemory(h.provider, { ...config, maxRecallQuestions: 3 }, input(10))
  expect(h.calls.map(stageOf)).toEqual([1])
  expect(result.selectedIds).toHaveLength(3)
  expect(result.evaluation.unscoredIds).toHaveLength(7)
})

it('stops refills on a malformed page and drains the slow first page without running the next tier', async () => {
  const h = harness(() => 1)
  const native = h.provider.scoreChoiceBatch!
  h.provider.scoreChoiceBatch = async (request) => {
    const result = await native(request)
    return request.questions.rank3_m6_keep ? { ...result, answers: {} } : result
  }
  const result = await selectContinuumMemory(h.provider, { ...config, rankConcurrency: 2 }, input(96))
  expect(result.failure).toBe('invalid-response')
  expect(h.calls.map(stageOf)).toEqual([0, 0])
  expect(h.finished).toEqual([1, 0])
  expect(result.evaluation.unscoredIds).toHaveLength(96)
})

it('fits 85 complete per-source triples in one native question and spills the 86th intact', async () => {
  const h = harness((stage, key) => stage === 1 && key.endsWith('__keep') ? 100 : 1, 255)
  const result = await selectContinuumMemory(h.provider, { ...config, maxRecallQuestions: 86 }, input(86))
  expect(h.calls.map(stageOf)).toEqual([1, 1])
  expect(h.calls.map(call => Object.keys(Object.values(call.questions)[0]!.criteria).length)).toEqual([255, 3])
  expect(result.selectedIds).toHaveLength(86)
  expect(result.evaluation.unscoredIds).toEqual([])
})

it('keeps independent votes and never adds clearly rejected sources to fine pages', async () => {
  const h = harness((stage, key) => stage === 1 && key.endsWith('__drop') ? 100 : 1, 255)
  const score = h.provider.scoreChoiceBatch!
  h.provider.scoreChoiceBatch = async (request) => {
    const result = await score(request)
    if (stageOf(request) !== 0) return result
    const answers = Object.fromEntries(Object.entries(result.answers).map(([name, ballot]) => {
      const choice = name.endsWith('_keep') ? 'm0' : name.endsWith('_exclude') ? 'm1' : 'm2'
      const probabilities = Object.fromEntries(Object.keys(ballot.probabilities).map(k => [k, k === choice ? 0.993 : 0.001]))
      return [name, { ...ballot, choice, confidence: 0.993, probabilities }]
    }))
    return { ...result, answers }
  }
  const result = await selectContinuumMemory(h.provider, { ...config, maxRecallQuestions: 16 }, { ...input(8), groupLimit: 0 })
  expect(h.calls.map(stageOf)).toEqual([0, 1])
  const fine = Object.keys(Object.values(h.calls[1]!.questions)[0]!.criteria)
  expect(fine).toHaveLength(18)
  expect(fine).not.toContain('m0__keep')
  expect(fine).not.toContain('m1__exclude')
  expect(result.selectedIds).toEqual(['r0'])
})

it('aborts in flight without starting fine or group pages', async () => {
  const controller = new AbortController()
  const h = harness(() => 1)
  let count = 0
  h.provider.scoreChoiceBatch = async (_request, signal) => {
    count++
    if (count === 3) controller.abort(new Error('stop tiered'))
    signal?.throwIfAborted()
    return new Promise((_, reject) => {
      signal?.addEventListener('abort', () => { reject(new Error('stop tiered')) }, { once: true })
    })
  }
  await expect(selectContinuumMemory(h.provider, { ...config, rankConcurrency: 3 }, input(96), controller.signal))
    .rejects.toThrow('stop tiered')
  expect(count).toBe(3)
})

it('keeps only complete groups before the first failed joint page', async () => {
  const h = harness((s, key) => s === 1 && key.endsWith('__drop') || s === 2 && key.endsWith('__keep') ? 100 : 1)
  const score = h.provider.scoreChoiceBatch!
  let groupPage = 0
  h.provider.scoreChoiceBatch = async (request) => {
    const bad = stageOf(request) === 2 && ++groupPage === 2
    const result = await score(request)
    return bad ? { ...result, answers: {} } : result
  }
  const result = await selectContinuumMemory(h.provider, config, input(24))
  expect(result.failure).toBe('invalid-response')
  expect(result.evaluation.annotations?.filter(x => x.group)).toHaveLength(2)
  expect(result.evaluation.groupJudgements?.filter(x => x.state === 'selected')).toHaveLength(2)
  expect(result.evaluation.groupJudgements?.filter(x => x.state === 'unjudged')).toHaveLength(10)
  expect(result.selectedIds).toHaveLength(4)
})

function binaryLabels(limit = 16, broken = -1) {
  const { provider: base } = harness((stage, key) => stage === 1 && key.endsWith('__keep') ? 100 : 1, 255)
  const prepared: string[][] = []
  const sent: string[][] = []
  const finished: number[] = []
  const session = {} as Agent
  let active = 0
  let peak = 0
  const provider: ContinuumJev = { ...base, sessionScheduling: true, nativeNoulParity: true }
  provider.fitsNoulBatch = request => Object.keys(request.questions).length <= limit
  provider.scoreNoulBatch = async (request, _signal, owner, current, background) => {
    expect(owner).toBe(session)
    expect(background).toBe(false)
    expect(current?.()).toBe(true)
    const keys = Object.keys(request.questions)
    const index = sent.push(keys) - 1
    expect(keys).toEqual(prepared[index])
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setTimeout(resolve, index === 0 ? 25 : 1))
    active--
    finished.push(index)
    const scores = keys.map((id) => {
      const yes = ['q0_direct0', 'q0_condition0', 'q0_requires0_1'].includes(id) ? 0.95 : 0.05
      return { id, yes, no: 1 - yes }
    })
    if (index === broken) scores.pop()
    return { model: request.model, scores, usage: { inputTokens: index + 1, outputTokens: 0 } }
  }
  const run = (n: number, lanes = 8) => selectContinuumMemory(provider, { ...config, nativeEvidenceClassification: true,
    ...(lanes === 8 ? {} : { rankConcurrency: lanes }) }, { ...input(n), groupLimit: 0 }, undefined, async (receipt) => {
    if (receipt.evaluation.stage !== 'classification') return SessionSeq(1)
    const req = receipt.evaluation.request!
    expect(req.effort).toBeUndefined()
    return SessionSeq(prepared.push(Object.keys(req.questions)) + 1)
  }, session)
  return { run, session, provider, sent, prepared, finished, peak: () => peak }
}

it.each([1, 3, 8])('refills native evidence classification at %i lanes and settles in question order', async (lanes) => {
  const h = binaryLabels()
  const result = await h.run(16, lanes)
  expect(h.peak()).toBe(lanes)
  expect(h.sent).toEqual(h.prepared)
  if (lanes > 1) expect(h.finished[0]).not.toBe(0)
  const labels = result.evaluation.classification
  if (labels?.kind !== 'answered') throw new Error('Missing native classification')
  const pages = [...labels.batches ?? [], labels]
  expect(pages.map(p => p.preparedSeq)).toEqual(pages.map((_, i) => i + 2))
  expect(pages.map(p => p.response.usage?.input_tokens)).toEqual(pages.map((_, i) => i + 1))
  expect(pages.flatMap(p => Object.keys(p.request.questions))).toEqual(h.sent.flat())
  expect(result.evaluation.annotations).toEqual(expect.arrayContaining([
    { kind: 'direct', target: 0, ids: ['r0'] }, { kind: 'condition', target: 0, ids: ['r0'] },
    { kind: 'requires', target: 0, ids: ['r0', 'r1'] },
  ]))
})

it('drains a failed native label window without retrying or decoding incomplete groups', async () => {
  const h = binaryLabels(16, 1)
  const result = await h.run(16, 3)
  expect(h.sent).toHaveLength(3)
  expect(h.finished).toHaveLength(3)
  expect(result.selectedIds).toHaveLength(16)
  expect(result.evaluation.classification).toMatchObject({ kind: 'fallback', failure: 'invalid-response', preparedSeq: 3 })
  expect(result.evaluation.classification?.batches).toHaveLength(1)
  expect(result.evaluation.annotations).toContainEqual({ target: 0, ids: [], kind: 'classification-incomplete' })
  expect(result.evaluation.annotations?.some(a => a.kind === 'requires')).toBe(false)
})

it('rechecks the full page allowance after a large quotation and never prepares a rejected page', async () => {
  const h = binaryLabels()
  h.provider.fitsNoulBatch = r => !r.questions.q0_direct0 || Object.keys(r.questions).length === 1
  const result = await h.run(2)
  expect(h.sent.map(keys => keys.length)).toEqual([1, 16])
  expect(h.prepared).toEqual(h.sent)
  expect(result.evaluation.annotations).toContainEqual({ target: 0, ids: ['r0', 'r1'], kind: 'requires' })
})

it('does not dispatch later labels if the first classification checkpoint failed', async () => {
  const h = binaryLabels()
  let attempts = 0
  const result = await selectContinuumMemory(h.provider, { ...config, nativeEvidenceClassification: true },
    { ...input(8), groupLimit: 0 }, undefined, async (receipt) => {
      if (receipt.evaluation.stage !== 'classification') return SessionSeq(1)
      if (++attempts > 1) return SessionSeq(attempts + 1)
      await new Promise(resolve => setTimeout(resolve, 5))
      return undefined
    }, h.session)
  expect(attempts).toBe(1)
  expect(h.sent).toEqual([])
  expect(result.evaluation.classification).toMatchObject({ kind: 'fallback', failure: 'persistence-unavailable' })
})

it('preserves the ordinary classification route without wire parity or session scheduling', async () => {
  for (const missing of [{ nativeNoulParity: false }, { sessionScheduling: false }, {}]) {
    const h = binaryLabels()
    const result = await selectContinuumMemory({ ...h.provider, ...missing },
      { ...config, nativeEvidenceClassification: true }, { ...input(2), groupLimit: 0 }, undefined, undefined,
      Object.keys(missing).length ? h.session : undefined)
    expect(result.evaluation.classification?.kind).toBe('answered')
    expect(h.sent).toEqual([])
  }
})

it('rejects an oversized single classification question before checkpoint or HTTP', async () => {
  const h = binaryLabels(0)
  const result = await h.run(2)
  expect(result.evaluation.classification).toMatchObject({ kind: 'fallback', failure: 'request-budget', request: null })
  expect(h.sent).toEqual([])
  expect(h.prepared).toEqual([])
  expect(result.selectedIds).toEqual(['r0', 'r1'])
})

it('keeps native collection members independent of role votes and preserves uncertain members', async () => {
  const h = binaryLabels()
  const keys: string[] = []
  h.provider.scoreNoulBatch = async (request) => {
    const scores = Object.keys(request.questions).map((id) => {
      keys.push(id)
      const yes = id === 'q0_member0' ? 0.95 : id === 'q0_member1' ? 0.5 : 0.05
      return { id, yes, no: 1 - yes }
    })
    return { model: request.model, scores, usage: { inputTokens: 42, outputTokens: 0 } }
  }
  const result = await selectContinuumMemory(h.provider, { ...config, nativeEvidenceClassification: true, minRelevance: 0.7 },
    { ...input(4), targets: [{ text: query, purposes: ['collection'] }], groupLimit: 0 }, undefined, undefined, h.session)
  expect(keys.filter(key => key.includes('_member'))).toEqual(['q0_member0', 'q0_member1', 'q0_member2', 'q0_member3'])
  expect(result.evaluation.collections).toMatchObject([{ matched: ['r0'], pending: ['r1'] }])
  expect(result.selectedIds).toEqual(['r0', 'r1', 'r2', 'r3'])
})

it('never sends a prepared label after revocation or cancellation', async () => {
  for (const cancel of [false, true]) {
    const h = binaryLabels()
    const controller = new AbortController()
    let current = true
    const pending = selectContinuumMemory(h.provider, { ...config, nativeEvidenceClassification: true },
      { ...input(4), groupLimit: 0, isCurrent: () => current }, controller.signal, async (receipt) => {
        if (receipt.evaluation.stage === 'classification') {
          if (cancel) controller.abort(new Error('Cancel classification'))
          else current = false
        }
        return SessionSeq(1)
      }, h.session)
    if (cancel) await expect(pending).rejects.toThrow('Cancel classification')
    else expect((await pending).evaluation.classification).toMatchObject({ kind: 'fallback', failure: 'invalidated' })
    expect(h.sent).toEqual([])
  }
})

it('does not mix providers between native classification pages', async () => {
  const h = binaryLabels()
  const info = h.provider.providerInfo()!
  const send = h.provider.scoreNoulBatch!
  h.provider.scoreNoulBatch = async (...args) => {
    const result = await send(...args)
    h.provider.providerInfo = () => ({ ...info, endpoint: 'http://localhost:9876' })
    return result
  }
  const result = await h.run(2, 1)
  expect(h.sent).toHaveLength(1)
  expect(h.prepared).toHaveLength(1)
  expect(result.evaluation.classification).toMatchObject({ kind: 'fallback', failure: 'invalidated' })
})

it('keeps the time endpoint and comparison criteria on the fine ballot even when the other operand is missing', async () => {
  const h = harness((stage, key) => stage === 1 && key.endsWith('__keep') ? 100 : 1, 255)
  const rows = input(8)
  const result = await selectContinuumMemory(h.provider, config, { ...rows,
    targets: [{ text: query, purposes: ['time', 'compare'] }] })
  const fine = h.calls.filter(r => stageOf(r) === 1)
  expect(fine.length).toBeGreaterThan(0)
  for (const page of fine) {
    expect(JSON.stringify(page)).toContain('one endpoint')
    expect(JSON.stringify(page)).toContain('denominator')
  }
  expect(result.selectedIds).toHaveLength(8)
})
