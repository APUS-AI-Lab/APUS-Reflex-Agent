import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MemoryId } from '@deepseek-ai/dsh-continuum'
import type { JevRequest } from '@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin'
import { admitContinuumMemory, selectContinuumMemory, type ContinuumJev, type ContinuumJevConfig } from '../src/index.ts'

const config = {
  mode: 'active', selection: 'threshold', timeoutMs: 2000, maxRequestBytes: 32_768, sessionDataClasses: ['workspace'],
  privacyPolicy: { mode: 'controlled', approvedRemoteIds: ['fake'], approvedRemoteDataClasses: ['workspace'] },
  routeAbove: 1,
} satisfies ContinuumJevConfig


type TaxonomyFixtureNode = { id: string; label: string; description: string; path: string[]; parentId?: string; evidenceFocus?: string }
type TaxonomyFixture = { nodes: TaxonomyFixtureNode[]; evidencePolicy?: string }

async function readTaxonomy(path: string): Promise<TaxonomyFixture> {
  return JSON.parse(await readFile(path, 'utf8')) as TaxonomyFixture
}

async function withTaxonomy<T>(run: (tagsPath: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-taxonomy-test-'))
  const path = join(root, 'tags.json')
  try {
    const nodes = Array.from({ length: 23 }, (_, i) => ({ id: `topic-${i}`, label: `Topic ${i}`, description: `Evidence about topic ${i}`, path: [`Topic ${i}`] }))
    await writeFile(path, JSON.stringify({ schemaVersion: 1, taxonomyVersion: 'test-1', source: { name: 'fixture' }, nodes, activeTagIds: nodes.map(node => node.id) }))
    return await run(path)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function fake(failSecond = false, noCategory = false): ContinuumJev & { calls: JevRequest[] } {
  const calls: JevRequest[] = []
  return {
    calls,
    providerInfo: () => undefined,
    resolve: request => ({ ...request, providerId: 'fake', model: 'fake-model' }),
    decide: async (request) => {
      const spec = { ...request, providerId: 'fake', model: 'fake-model' }
      calls.push(request)
      if (failSecond && calls.length === 2) return { kind: 'unknown', spec, failure: { code: 'transport', message: 'test failure' } }
      return { kind: 'ok', spec, response: { model: 'fake-model', answers: Object.fromEntries(Object.entries(request.questions).map(([key, question]) =>
        [key, { type: 'noul', noul: key.startsWith('m') && !key.includes('t') || !noCategory && question.instructions?.includes('topic 22') ? 0.95 : 0.05 }])),
      } }
    },
  }
}

const candidate = { id: MemoryId('eligible'), label: 'memory', score: 1, excerpt: 'record', tags: ['topic-22'] }

describe('versioned L1 taxonomy', () => {
  it.each(['user-and-task', undefined])('pins the write criteria to the taxonomy file (%s)', evidencePolicy => withTaxonomy(async (tagsPath) => {
    if (evidencePolicy !== undefined) {
      const taxonomy = await readTaxonomy(tagsPath)
      await writeFile(tagsPath, JSON.stringify({ ...taxonomy, evidencePolicy }))
    }
    const provider = fake()
    const result = await admitContinuumMemory(provider, { ...config, tagsPath }, {
      candidates: [{ id: candidate.id, content: 'The project requires a read-only export.' }], preserveRecord: true,
    })
    const questions = provider.calls.flatMap(call => Object.values(call.questions))
    expect(questions).toHaveLength(23)
    for (const { instructions } of questions) {
      expect(instructions).toContain(evidencePolicy === undefined ? 'about the user or someone in their life' : 'Facts about a project or the outside world count')
    }
    expect(result.taxonomy?.sha256).toBe(createHash('sha256').update(await readFile(tagsPath)).digest('hex'))
  }))

  it('publishes only configured IDs, not fragments of a message or query', () => withTaxonomy(async (tagsPath) => {
    const phrase = 'unlisted-evidence-Neptune-173'
    const provider = fake()
    const admitted = await admitContinuumMemory(provider, { ...config, tagsPath }, {
      candidates: [{ id: candidate.id, content: phrase }], preserveRecord: true,
    })
    const queryProvider = fake()
    const selected = await selectContinuumMemory(queryProvider, { ...config, tagsPath }, {
      query: phrase, candidates: [candidate, { ...candidate, id: MemoryId('other') }],
    })
    expect(provider.calls[0]?.questions.m0t0?.instructions).toContain(phrase)
    expect(queryProvider.calls[0]?.questions.r0?.instructions).toContain(phrase)
    expect(admitted.admittedTags).toEqual([['topic-22']])
    expect(selected.evaluation.routing?.tags).toEqual(['topic-22'])
  }))

  it('checks a child even when its parent scores low, then adds the configured parent ID', () => withTaxonomy(async (tagsPath) => {
    const taxonomy = await readTaxonomy(tagsPath)
    taxonomy.nodes[22] = { ...taxonomy.nodes[22]!, parentId: 'topic-0', path: ['Topic 0', 'Topic 22'], evidenceFocus: 'interface-properties' }
    await writeFile(tagsPath, JSON.stringify(taxonomy))
    const provider = fake()
    const phrase = 'unlisted-state-314159'
    const content = ['x'.repeat(620), `    textbox '${phrase}', readonly=true`, 'y'.repeat(620)].join('\n')
    const result = await admitContinuumMemory(provider, { ...config, tagsPath }, {
      candidates: [{ id: candidate.id, content }], preserveRecord: true,
    })
    expect(provider.calls[0]?.questions.m0t0?.instructions).not.toContain(phrase)
    expect(provider.calls[1]?.questions.m0t22?.instructions).toContain(phrase)
    expect(result.admittedTags).toEqual([['topic-0', 'topic-22']])
  }))

  it('rejects an unrecognized write evidence policy without asking Jev', () => withTaxonomy(async (tagsPath) => {
    const taxonomy = await readTaxonomy(tagsPath)
    await writeFile(tagsPath, JSON.stringify({ ...taxonomy, evidencePolicy: 'unrecognized' }))
    const provider = fake()
    await expect(admitContinuumMemory(provider, { ...config, tagsPath }, { candidates: [] }))
      .rejects.toThrow('unknown write evidence policy')
    expect(provider.calls).toHaveLength(0)
  }))

  it('applies a selected category from the second query batch', () => withTaxonomy(async (tagsPath) => {
    const provider = fake()
    const taxonomy = { version: 'test-1', sha256: createHash('sha256').update(await readFile(tagsPath)).digest('hex') }
    const result = await selectContinuumMemory(provider, { ...config, tagsPath } satisfies ContinuumJevConfig, {
      query: 'remember', candidates: [{ ...candidate, taxonomy }, { ...candidate, taxonomy, id: MemoryId('excluded'), tags: ['topic-0'] }],
    })
    expect(provider.calls.map(call => Object.keys(call.questions).length)).toEqual([16, 7, 1])
    expect(result.selectedIds).toEqual(['eligible'])
    expect(result.evaluation.routing?.tags).toEqual(['topic-22'])
  }))

  it('does not discard historical tags under a different taxonomy', () => withTaxonomy(async (tagsPath) => {
    const result = await selectContinuumMemory(fake(), { ...config, tagsPath }, {
      query: 'remember', candidates: [candidate, { ...candidate, id: MemoryId('historical'), tags: ['people'] }],
    })
    expect(result.selectedIds).toEqual(['eligible', 'historical'])
  }))

  it('publishes admission tags only after all 23 categories have settled', () => withTaxonomy(async (tagsPath) => {
    const provider = fake()
    const result = await admitContinuumMemory(provider, { ...config, tagsPath } satisfies ContinuumJevConfig,
      { candidates: [{ id: candidate.id, content: candidate.excerpt }] })
    expect(provider.calls.map(call => Object.keys(call.questions).length)).toEqual([16, 7])
    expect(result.admittedTags).toEqual([['topic-22']])
  }))

  it('gates a deduplicated independent pool before rank without discarding incomparable tags', () => withTaxonomy(async (tagsPath) => {
    const taxonomy = { version: 'test-1', sha256: createHash('sha256').update(await readFile(tagsPath)).digest('hex') }
    const kept = { ...candidate, taxonomy }
    const excluded = { ...kept, id: MemoryId('excluded'), tags: ['topic-0'] }
    const legacy = { ...excluded, id: MemoryId('legacy'), taxonomy: { ...taxonomy, sha256: '1'.repeat(64) } }
    const provider = fake()
    const result = await selectContinuumMemory(provider, { ...config, selection: 'rank', tagsPath, routeAbove: 2 }, {
      query: 'remember', candidates: [kept, excluded, legacy],
      expandL1: async () => ({ candidates: [kept], evidence: { status: 'ranked', offered: 1, matched: 1, compensated: 0, rows: [] } }),
    })
    expect(result.selectedIds).toEqual(['eligible', 'legacy'])
    expect(provider.calls.map(call => Object.keys(call.questions).length)).toEqual([16, 7, 2])
    expect(result.evaluation.l1Gate).toEqual({ candidateCount: 3, outcome: 'filtered', excludedIds: ['excluded'] })
  }))

  it('preserves lexical matches but still excludes category mismatches without lexical evidence', () => withTaxonomy(async (tagsPath) => {
    const taxonomy = { version: 'test-1', sha256: createHash('sha256').update(await readFile(tagsPath)).digest('hex') }
    const candidates = [
      { ...candidate, taxonomy, id: MemoryId('lexical'), tags: ['topic-0'] },
      { ...candidate, taxonomy, id: MemoryId('no-evidence'), score: 0, tags: ['topic-0'] },
      { ...candidate, taxonomy, id: MemoryId('tag-match'), score: 0 },
    ]
    const result = await selectContinuumMemory(fake(), { ...config, selection: 'rank', tagsPath, protectLexicalRecall: true }, {
      query: 'remember', candidates,
      expandL1: async () => ({ candidates: [], evidence: { status: 'ranked', offered: 0, matched: 0, compensated: 0, rows: [] } }),
    })
    expect(result.selectedIds).toEqual(['lexical', 'tag-match'])
    expect(result.evaluation.l1Gate?.excludedIds).toEqual(['no-evidence'])
  }))

  it('uses only lexical hits as fallback when no category settles positively', () => withTaxonomy(async (tagsPath) => {
    const provider = fake(false, true)
    const result = await selectContinuumMemory(provider, { ...config, selection: 'rank', tagsPath, protectLexicalRecall: true }, {
      query: 'remember', candidates: [candidate, { ...candidate, id: MemoryId('no-evidence'), score: 0 }],
      expandL1: async () => { throw new Error('An empty category set must not generate L1 candidates') },
    })
    expect(result.selectedIds).toEqual(['eligible'])
    expect(result.evaluation.response?.answers.m0).toMatchObject({ type: 'noul' })
    expect(result.evaluation.l1Gate?.outcome).toBe('empty-categories')
  }))

  it('does not gate a pool at the exact count threshold after deduplication', () => withTaxonomy(async (tagsPath) => {
    const taxonomy = { version: 'test-1', sha256: createHash('sha256').update(await readFile(tagsPath)).digest('hex') }
    const kept = { ...candidate, taxonomy }
    const unmatched = { ...kept, id: MemoryId('unmatched'), tags: ['topic-0'] }
    const result = await selectContinuumMemory(fake(), { ...config, selection: 'rank', tagsPath, routeAbove: 2 }, {
      query: 'remember', candidates: [kept, unmatched],
      expandL1: async () => ({ candidates: [kept], evidence: { status: 'ranked', offered: 1, matched: 1, compensated: 0, rows: [] } }),
    })
    expect(result.selectedIds).toEqual(['eligible', 'unmatched'])
    expect(result.evaluation.l1Gate).toBeUndefined()
  }))

  it.each([false, true])('does not continue to relevance if classification fails (protect lexical: %s)', protectLexicalRecall => withTaxonomy(async (tagsPath) => {
    const provider = fake(true)
    const result = await selectContinuumMemory(provider, { ...config, selection: 'rank', tagsPath, protectLexicalRecall }, {
      query: 'remember', candidates: [candidate, { ...candidate, id: MemoryId('second') }],
      expandL1: async () => { throw new Error('Incomplete categories cannot reach L1 expansion') },
    })
    expect(result.selectedIds).toEqual([])
    expect(result.failure).toBe('transport')
    expect(provider.calls.map(call => Object.keys(call.questions).length)).toEqual([16, 7])
    expect(result.evaluation.l1Gate).toEqual({ candidateCount: 2, outcome: 'unavailable', excludedIds: [] })
  }))

  it('does not use a partially completed routing decision', () => withTaxonomy(async (tagsPath) => {
    const provider = fake(true)
    const result = await selectContinuumMemory(provider, { ...config, tagsPath } satisfies ContinuumJevConfig, {
      query: 'remember', candidates: [candidate, { ...candidate, id: MemoryId('also-eligible') }],
    })
    expect(provider.calls.map(call => Object.keys(call.questions).length)).toEqual([16, 7])
    expect(result.selectedIds).toEqual([])
    expect(result.failure).toBe('transport')
  }))
})
