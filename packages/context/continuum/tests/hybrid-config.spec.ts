import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ContinuumMemory, { ContinuumConfig } from '../src/service.ts'
import { MemoryRecordStore } from '../src/records.ts'
import { retrieveMemoryWorkingSet } from '../src/retrieval.ts'

type Config = Parameters<typeof ContinuumConfig>[0]

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

const legacy: Config = {
  enabled: false, mode: 'off', scopes: ['workspace'], candidatePool: 'lexical',
  maxCandidates: 8, maxPool: 8, maxExcerptBytes: 2048, maxTotalBytes: 8192,
}
const hybrid: Config = {
  ...legacy, candidatePool: 'hybrid', userPartition: 'benchmark-longmemeval', indexPath: '/tmp/continuum-hybrid.sqlite',
  maxPool: 16, maxRerankCandidates: 16,
}

function mount(config: Config): ContinuumMemory {
  const ctx = new Context()
  contexts.push(ctx)
  return new ContinuumMemory(ctx, ContinuumConfig(config))
}

describe('hybrid Continuum configuration', () => {
  it('keeps lexical defaults and supplies bounded hybrid defaults without inventing an identity', () => {
    const resolved = ContinuumConfig(legacy)
    expect(resolved).toMatchObject({
      candidatePool: 'lexical', maxRerankCandidates: 8, journalMode: 'wal', busyTimeoutMs: 5_000,
      maxWriteBatch: 1, maxPendingWrites: 256, maxQueryTermsPerStatement: 500, queryCacheEntries: 256,
      routeAbove: 16, rrfK: 60, bm25K1: 1.2, bm25B: 0.75, maxPostingRows: 1_000,
      maxSourceSpansPerTerm: 8, protectLexicalRecall: false,
    })
    expect(resolved.userPartition).toBeUndefined()
    expect(resolved.indexPath).toBeUndefined()
    expect(() => mount(legacy)).not.toThrow()
  })

  it('loads a hybrid configuration with an explicit deployment identity and K1/K2', () => {
    const resolved = ContinuumConfig(hybrid)
    expect(resolved).toMatchObject({
      candidatePool: 'hybrid', userPartition: 'benchmark-longmemeval', indexPath: '/tmp/continuum-hybrid.sqlite',
      maxRerankCandidates: 16, maxCandidates: 8, maxPool: 16,
    })
    expect(() => mount(hybrid)).not.toThrow()
  })

  it('rejects a page larger than the authorized retention allocation and preserves legacy defaults', () => {
    expect(ContinuumConfig(legacy).evidencePlan).toBeUndefined()
    expect(() => mount({ ...legacy, evidencePlan: { mode: 'active', pageRows: 5, maxRetainedRefs: 4 } })).toThrow(/pageRows/u)
    expect(() => mount({ ...legacy, evidencePlan: { mode: 'active', pageRows: 4 } })).toThrow(/maxRetainedRefs/u)
    expect(() => mount({ ...legacy, evidencePlan: { mode: 'active', pageRows: 129, maxRetainedRefs: 160 } })).not.toThrow()
  })

  it('validates each adaptive recall budget without changing the fixed profile', () => {
    const work = { mode: 'active' as const, maxRefs: 128, maxAgeMs: 60000, maxBytes: 16384 }
    const profile = (ranges: true | Record<string, { min: number; base?: number; max: number }>) =>
      ({ ...legacy, workContext: { ...work, recallBudgetRanges: ranges } })
    expect(() => mount(profile(true))).not.toThrow()
    expect(() => mount(profile({ maxQueryPairs: { min: 1, base: 4, max: 16 } }))).not.toThrow()
    for (const invalid of [
      { maxQueryPairs: { min: 1, base: 4, max: 17 } }, { lookupLimit: { min: 2, base: 1, max: 5 } },
      { maxBytes: { min: 1, base: 5, max: 4 } }, { maxRefs: { min: 1, base: 3, max: 4.1 } },
      { maxStalledLookups: { min: 0, base: 1, max: 2 } }, { maxExcerptBytes: { min: 2, base: 16, max: 8193 } },
      { maxCandidates: { min: 8, base: 32, max: 128 } }, { unrecognized: { min: 1, base: 2, max: 3 } },
    ]) expect(() => mount(profile(invalid))).toThrow()
  })

  it('keeps the configured history allowance inside a positive, ordered work range', () => {
    const work = { mode: 'active' as const, maxRefs: 12, maxAgeMs: 60000, maxBytes: 4096 }
    const options = (min: number, max: number, historyRetainTokens = 8192) => ({
      ...legacy, historyRetainTokens, workContext: { ...work, historyRetainRange: { min, max } },
    })
    expect(ContinuumConfig({ ...legacy, workContext: work }).workContext?.historyRetainRange).toBeUndefined()
    expect(ContinuumConfig(options(2048, 12288)).workContext?.historyRetainRange).toEqual({ min: 2048, max: 12288 })
    expect(() => mount(options(512, 512, 512))).not.toThrow()
    expect(() => mount(options(2048, 4096, 3072))).not.toThrow()
    for (const invalid of [options(16384, 4096), options(1024, 2048), options(8193, 16384),
      options(0, 8192), options(1.25, 8192), options(1, Number.MAX_SAFE_INTEGER + 1)]) {
      expect(() => mount(invalid)).toThrow()
    }
  })

  it('leaves session pooling opt-in and bounds open, writing and reading files', () => {
    expect(ContinuumConfig(hybrid).sessionIndexPool).toBeUndefined()
    const pool = { maxOpen: 1024, maxReaders: 32, maxWriters: 256 }
    expect(ContinuumConfig({ ...hybrid, sessionIndexPool: pool }).sessionIndexPool).toEqual(pool)
    expect(() => mount({ ...legacy, sessionIndexPool: pool })).toThrow('sessionIndexPool')
    expect(() => mount({ ...hybrid, sessionIndexPool: pool, indexPath: ':memory:' })).toThrow('sessionIndexPool')
    for (const invalid of [{ maxOpen: 1025 }, { maxOpen: 1 }, { maxWriters: 0 }, { maxReaders: 1.5 }]) {
      expect(() => mount({ ...hybrid, sessionIndexPool: { ...pool, ...invalid } })).toThrow()
    }
  })

  it('refuses hybrid without a trusted user partition or index path', () => {
    const { userPartition: expectedPartition, ...missingUser } = hybrid
    expect(expectedPartition).toBe('benchmark-longmemeval')
    expect(() => mount(missingUser)).toThrow('userPartition')
    expect(() => mount({ ...hybrid, indexPath: ' ' })).toThrow('indexPath')
  })

  it('refuses incompatible K1/K2 values at configuration time', () => {
    expect(() => mount({ ...hybrid, maxCandidates: 9, maxRerankCandidates: 8 })).toThrow('maxCandidates')
    expect(() => mount({ ...hybrid, maxPool: 8, maxRerankCandidates: 16 })).toThrow('maxPool')
    for (const maxRerankCandidates of [17, 64, 128]) {
      expect(() => mount({ ...hybrid, maxPool: 128, maxRerankCandidates })).not.toThrow()
    }
    expect(() => ContinuumConfig({ ...hybrid, maxPool: 200, maxRerankCandidates: 129 })).toThrow()
  })

  it('refuses incomplete recovery settings or an in-place recovery target', () => {
    expect(() => mount({ ...hybrid, recoveryManifestPath: '/tmp/recovery.json' })).toThrow('configured together')
    expect(() => mount({
      ...hybrid, recoveryManifestPath: '/tmp/recovery.json', recoveryManifestSha256: 'a'.repeat(64),
    })).toThrow('configured together')
    expect(() => mount({
      ...hybrid, recoveryManifestPath: '/tmp/recovery.json', recoveryManifestSha256: 'a'.repeat(64),
      recoveryIndexPath: hybrid.indexPath,
    })).toThrow('independent file')
  })

  it('does not silently treat hybrid as the legacy lexical retrieval path', () => {
    expect(() => retrieveMemoryWorkingSet(new MemoryRecordStore(), {
      maxCandidates: 8, maxExcerptBytes: 2048, maxTotalBytes: 8192, candidatePool: 'hybrid',
    }, 'query')).toThrow('candidatePool')
  })
})
