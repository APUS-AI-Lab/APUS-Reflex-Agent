/** OpenJev option scoring through the public selector and its original receipts. */
import { expect, it } from 'vitest'
import { candidateOptionVotes, MemoryId } from '@deepseek-ai/dsh-continuum'
import { validateJevRequest, type JevRequest, type JevResponse } from '@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin'
import { admitContinuumMemory, selectContinuumMemory, type ContinuumJev, type ContinuumJevConfig } from '../src/index.ts'

const config = {
  candidateOptionKinds: ['grouped', 'rank', 'role', 'member', 'facet'],
  mode: 'active', selection: 'rank', evidenceSelection: true, candidateOptionRows: 64,
  timeoutMs: 2000, maxRequestBytes: 131072, sessionDataClasses: ['workspace'],
  privacyPolicy: { mode: 'controlled', approvedRemoteIds: ['fixture'], approvedRemoteDataClasses: ['workspace'] },
} satisfies ContinuumJevConfig
const query = 'Where was the orchard?'
function input(count: number) {
  return { query, targets: [{ text: query, purposes: ['fact'] }], groupedEvidence: true, groupLimit: 0,
    evidencePlan: true, rankRows: count, candidates: Array.from({ length: count }, (_, i) => ({
      id: MemoryId(`row${i}`), label: 'orchard', excerpt: `Orchard ${i}`, revision: 1, sourceIdentity: `s${i}`, score: 1, tags: [],
    })) }
}
function fixture(broken = false) {
  const calls: JevRequest[] = []
  const provider: ContinuumJev = {
    nativeNoulBatch: true,
    resolve: request => ({ ...validateJevRequest(request), providerId: 'fixture', model: 'model' }),
    providerInfo: () => ({ id: 'fixture', model: 'model', endpoint: 'http://localhost' }),
    async decide(request) {
      calls.push(request)
      const answers: Record<string, JevResponse['answers'][string]> = {}
      for (const [id, q] of Object.entries(request.questions)) {
        if (q.type !== 'choice') { answers[id] = { type: 'noul', noul: id === 'q0_add0_1' ? 0.95 : 0.01 }; continue }
        const keys = Object.keys(q.criteria)
        const weights: number[] = keys.map((key) => {
          const keep = /^m(1|3)_/.test(key)
          const positive = id.endsWith('_keep') ? keep : id.endsWith('_drop') ? !keep
            : /^(s0_0_use|q0_member1|q0_direct0)_/u.test(key)
          return key.endsWith('_yes') === positive ? 90 : 1
        })
        const total = weights.reduce<number>((a, b) => a + b, 0)
        const probabilities = Object.fromEntries(keys.map((key, i) => [key, weights[i]! / total]))
        const choice = keys[weights.indexOf(Math.max(...weights))]!
        if (broken) delete probabilities.m0_no
        answers[id] = { type: 'choice', choice, confidence: probabilities[choice]!, probabilities }
      }
      return { kind: 'ok', spec: provider.resolve(request), response: { model: 'model', answers } }
    },
  }
  return { provider, calls }
}

it('scores two independent keeps in one three-question request and preserves the wire ballot', async () => {
  const { provider, calls } = fixture()
  const result = await selectContinuumMemory(provider, config, input(32))
  expect(Object.keys(calls[0]!.questions)).toEqual(['columns_m0_keep', 'columns_m0_drop', 'columns_m0_exclude'])
  expect(result.selectedIds).toEqual(['row1', 'row3'])
  expect(result.evaluation.questionBindings).toHaveLength(32)
  expect(result.evaluation.request).toEqual(calls[0])
  expect(Object.keys(result.evaluation.response!.answers)).toEqual(Object.keys(calls[0]!.questions))
  expect(result.evaluation.batches).toBeUndefined()
})

it('never promotes an incomplete distribution or resends a rejected page', async () => {
  const { provider, calls } = fixture(true)
  const result = await selectContinuumMemory(provider, config, input(32))
  expect(result.failure).toBe('invalid-response')
  expect(result.selectedIds).toEqual([])
  expect(calls).toHaveLength(1)
})

it('packs 127 short candidates without exceeding 255 options and leaves a single-row tail intact', async () => {
  const { provider, calls } = fixture()
  const result = await selectContinuumMemory(provider, { ...config, candidateOptionRows: 127 }, input(128))
  expect(Object.keys(calls[0]!.questions.columns_m0_keep?.criteria ?? {})).toHaveLength(254)
  expect(Object.keys(calls[1]!.questions)).toEqual(['m127'])
  expect(result.evaluation.questionBindings).toHaveLength(128)
  await expect(selectContinuumMemory(provider, { ...config, candidateOptionRows: 128 }, input(8))).rejects.toThrow('candidateOptionRows')
})

it('splits large UTF-8 requests before dispatch and charges every row against the original allowance', async () => {
  const { provider, calls } = fixture()
  const request = input(40)
  for (const row of request.candidates) row.excerpt += '茶'.repeat(300)
  const result = await selectContinuumMemory(provider, { ...config, maxRecallQuestions: 21, maxRequestBytes: 11500 }, request)
  expect(calls.length).toBeGreaterThan(1)
  expect(calls.every(call => Buffer.byteLength(JSON.stringify(call)) <= 11500)).toBe(true)
  expect(result.evaluation.questionBindings?.map(row => row.candidateId)).toEqual(request.candidates.slice(0, 21).map(row => row.id))
  expect(result.evaluation.unscoredIds).toHaveLength(19)
})

it('requires a supported veto and never keeps a contradictory or tied vote', () => {
  const scores = (a: number, b: number, c: number) => ({ type: 'choice', probabilities: {
    m0_yes: a / 3, m0_no: (1 - a) / 3, m1_yes: b / 3, m1_no: (1 - b) / 3, m2_yes: c / 3, m2_no: (1 - c) / 3,
  } })
  const answers = { columns_m0_keep: scores(0.05, 0.95, 0.5), columns_m0_drop: scores(0.05, 0.05, 0.5),
    columns_m0_exclude: scores(0.95, 0.95, 0.5) }
  expect([...candidateOptionVotes(answers, 0.7)!.values()].map(row => row.choice)).toEqual(['exclude', 'drop', 'drop'])
  expect(candidateOptionVotes({ ...answers, columns_m0_drop: scores(0, 0.1, 0.2) }, 0.7)).toBeUndefined()
})

it('preserves write spans and the original topic judgement', async () => {
  const { provider, calls } = fixture()
  const result = await admitContinuumMemory(provider, { ...config, tags: [{ id: 'work', label: 'Work', description: 'work' }] },
    { candidates: [{ id: MemoryId('a'), content: 'I use it.' }], preserveRecord: true })
  expect(Object.keys(calls[0]!.questions)).toEqual(['m0t0'])
  expect(Object.keys(calls[1]!.questions)).toEqual(['pairs_s0_0_state'])
  expect(result.facets).toEqual([[{ start: 0, end: 9, labels: ['use'] }]])
})

it('checks the provider input reservation before preparing either kind of option page', async () => {
  const { provider, calls } = fixture()
  const result = await selectContinuumMemory({ ...provider,
    fitsChoiceBatch: batch => Object.values(batch.questions).every(q => Object.keys(q.criteria).length <= 16),
  }, config, input(24))
  expect(calls.every(call => Object.values(call.questions).every(q => Object.keys(q.criteria ?? {}).length <= 16))).toBe(true)
  expect(result.evaluation.questionBindings).toHaveLength(24)
  expect(result.selectedIds).toEqual(['row1', 'row3'])
})

it.each([512, 1024])('covers every candidate in a %i-row pool without repeating a row', async (count) => {
  const { provider, calls } = fixture()
  const result = await selectContinuumMemory(provider, config, input(count))
  const pages = calls.filter(call => Object.keys(call.questions)[0]?.startsWith('columns_'))
  expect(pages).toHaveLength(count / 64)
  expect(pages.every(call => Object.keys(call.questions).length === 3)).toBe(true)
  expect(result.evaluation.questionBindings?.map(b => b.candidateId)).toEqual(input(count).candidates.map(row => row.id))
  expect(result.evaluation.unscoredIds).toEqual([])
  expect(result.selectedIds).toEqual(['row1', 'row3'])
})

it('keeps the ordinary protocol for other providers and denies unapproved destinations before sending', async () => {
  const { provider, calls } = fixture()
  const denied = await selectContinuumMemory(provider, { ...config, privacyPolicy: { mode: 'local-only' } }, input(24))
  expect(denied.evaluation.reason).toBe('privacy-denied')
  expect(calls).toHaveLength(0)
  await selectContinuumMemory({ ...provider, nativeNoulBatch: false }, config, input(24))
  expect(calls[0]?.questions.m0?.type).toBe('choice')
  expect(Object.keys(calls[0]!.questions)).toHaveLength(16)
})

it('keeps ordinary relations between paired roles and members and binds every score to its source', async () => {
  const { provider, calls } = fixture()
  const request = { ...input(8), groupedEvidence: false, targets: [{ text: query, purposes: ['collection'] }] }
  const result = await selectContinuumMemory(provider, { ...config, candidateOptionKinds: ['rank', 'role', 'member'] }, request)
  expect(calls.map(call => Object.keys(call.questions)[0])).toEqual([
    'columns_v2_m0_keep', 'pairs_q0_direct0', 'q0_requires0_1', 'pairs_q0_member0',
  ])
  expect(calls[2]?.questions.q0_add0_1?.type).toBe('noul')
  expect(result.evaluation.collections?.[0]?.matched).toEqual(['row3'])
  expect(result.evaluation.annotations).toContainEqual({ target: 0, kind: 'direct', ids: ['row1'] })
  expect(result.evaluation.annotations).toContainEqual({ target: 0, kind: 'add', ids: ['row1', 'row3'] })
})

it('rejects weak keep advantages only for versioned non-grouped pages', () => {
  const pair = (p: number) => ({ type: 'choice', probabilities: { m0_yes: p, m0_no: 1 - p } })
  const vote = (prefix: string, k: number, d: number) => candidateOptionVotes({
    [`${prefix}_m0_keep`]: pair(k), [`${prefix}_m0_drop`]: pair(d),
  }, 0.7)?.get('m0')?.choice
  expect(vote('columns', 0.8, 0.75)).toBe('keep')
  expect(vote('columns_v2', 0.8, 0.75)).toBe('drop')
  expect(vote('columns_v2', 0.95, 0.6)).toBe('keep')
})

it('uses the non-grouped ranking columns without an evidence plan and isolates opt-outs', async () => {
  const { provider, calls } = fixture()
  const request = { ...input(8), evidencePlan: false, groupedEvidence: false }
  const result = await selectContinuumMemory(provider, { ...config, candidateOptionKinds: ['rank'] }, request)
  expect(Object.keys(calls[0]!.questions)).toEqual(['columns_v2_m0_keep', 'columns_v2_m0_drop'])
  expect(result.selectedIds).toEqual(['row1', 'row3'])
  expect(calls[1]?.questions.q0_direct0?.type).toBe('noul')
  calls.length = 0
  await selectContinuumMemory(provider, { ...config, candidateOptionKinds: [] }, request)
  expect(calls[0]?.questions.m0?.type).toBe('choice')
  calls.length = 0
  await selectContinuumMemory(provider, { ...config, candidateOptionKinds: undefined }, request)
  expect(calls[0]?.questions.m0?.type).toBe('choice')
  calls.length = 0
  await selectContinuumMemory(provider, { ...config, candidateOptionKinds: undefined }, input(8))
  expect(calls[0]?.questions.m0?.criteria).toHaveProperty('exclude')
  await expect(selectContinuumMemory(provider, { ...config, candidateOptionKinds: ['rank', 'rank'] }, request))
    .rejects.toThrow('candidateOptionKinds')
})

it.each(['member', 'role'] as const)('enables only the requested %s annotations', async (kind) => {
  const { provider, calls } = fixture()
  const request = { ...input(8), groupedEvidence: false, targets: [{ text: query, purposes: ['collection'] }] }
  const result = await selectContinuumMemory(provider, { ...config, candidateOptionKinds: ['rank', kind] }, request)
  const questions = calls.flatMap(call => Object.keys(call.questions))
  expect(questions).toContain(kind === 'member' ? 'pairs_q0_member0' : 'q0_member0')
  expect(questions).toContain(kind === 'role' ? 'pairs_q0_direct0' : 'q0_direct0')
  expect(questions).toContain('q0_requires0_1')
  expect(result.evaluation.collections?.[0]?.matched).toEqual(kind === 'member' ? ['row3'] : [])
  expect(result.evaluation.annotations).toContainEqual({ target: 0, kind: 'add', ids: ['row1', 'row3'] })
})
