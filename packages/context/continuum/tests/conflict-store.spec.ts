import type { Agent } from '@deepseek-ai/dsh-agent'
import { compareAndSettle } from '../src/conflict.ts'
import { expect, it } from 'vitest'
import { ConflictStoreError, openConflictStore } from '../src/conflict-store.ts'

type UnitRecord = Map<string, Map<string, unknown>>

function backend(options: { failOn?: (table: string, value: unknown) => boolean } = {}) {
  const tables: UnitRecord = new Map([['records', new Map()], ['relations', new Map()], ['adjacency', new Map()], ['applications', new Map()]])
  const descriptorTables: string[][] = []
  return {
    tables, descriptorTables,
    kv: {
      async open(descriptor: { readonly name: string; readonly version: number; readonly tables: readonly string[]; readonly hasGlobal: boolean; readonly layout: 'per-record' }) {
        descriptorTables.push([...descriptor.tables])
        return {
          async getRecord(table: string, key: string) {
            const value = tables.get(table)?.get(key)
            return value === undefined ? undefined : structuredClone(value)
          },
          async putRecord(table: string, key: string, value: unknown) {
            if (options.failOn?.(table, value) === true) throw new Error('write failed')
            tables.get(table)?.set(key, structuredClone(value))
          },
          async listRecordKeys(table: string) { return [...(tables.get(table)?.keys() ?? [])] },
          async close() {},
        }
      },
    },
  }
}

it('opens one unit with records, relations and adjacency tables', async () => {
  const source = backend()
  const store = await openConflictStore(source)
  expect(source.descriptorTables).toEqual([['records', 'relations', 'adjacency', 'applications']])
  await store.close()
})

it('keeps an application proposal separate from transport settlement and rejects changed retries', async () => {
  const source = backend()
  const store = await openConflictStore(source)
  const record = { recallId: 'read-1', sessionId: 'session-a', mode: 'shadow' as const,
    before: ['r1@1', 'r2@1'], proposed: ['r1@1', 'r2@1'], reason: 'observe', digest: '1'.repeat(64) }
  expect(await store.recordApplication(record)).toBe(true)
  expect(await store.recordApplication(record)).toBe(true)
  expect(await store.recordApplication({ ...record, reason: 'changed' })).toBe(false)
  expect(source.tables.get('records')?.size).toBe(0)
  expect(source.tables.get('applications')?.size).toBe(1)
  await store.close()
})

it('commits one relation after pending record and both endpoint references', async () => {
  const source = backend()
  const store = await openConflictStore(source)
  expect(await store.link('{"id":"left","revision":1}', '{"id":"right","revision":2}', 'correction')).toBe(true)
  expect(source.tables.get('relations')?.size).toBe(1)
  const relation = [...(source.tables.get('relations')?.values() ?? [])][0] as { status: string; relation: string }
  expect(relation.status).toBe('committed')
  expect(relation.relation).toBe('correction')
  expect(source.tables.get('adjacency')?.size).toBe(2)
  expect(await store.lookupPeers('{"id":"left","revision":1}')).toEqual([{ peer: '{"id":"right","revision":2}', relation: 'correction' }])
  expect(await store.lookupPeers('{"id":"right","revision":2}')).toEqual([{ peer: '{"id":"left","revision":1}', relation: 'correction' }])
  await store.close()
})

it('keeps an existing valid relation and preserves different relation versions', async () => {
  const source = backend()
  const store = await openConflictStore(source)
  expect(await store.link('left', 'right', 'update')).toBe(true)
  expect(await store.link('left', 'right', 'update')).toBe(false)
  expect(source.tables.get('relations')?.size).toBe(1)
  expect(await store.link('left', 'right', 'correction')).toBe(true)
  expect(source.tables.get('relations')?.size).toBe(2)
  const peers = await store.lookupPeers('left')
  expect(peers).toEqual(expect.arrayContaining([
    { peer: 'right', relation: 'correction' },
    { peer: 'right', relation: 'update' },
  ]))
  expect(peers).toHaveLength(2)
  await store.close()
})

it('does not read a relation left pending or absent on one endpoint', async () => {
  const source = backend({ failOn: (table, value) => table === 'adjacency' && (value as { owner?: string }).owner === 'right' })
  const store = await openConflictStore(source)
  await expect(store.link('left', 'right', 'retelling')).rejects.toThrow('write failed')
  expect(await store.lookupPeers('left')).toEqual([])
  expect(await store.lookupPeers('right')).toEqual([])
  const relation = [...(source.tables.get('relations')?.values() ?? [])][0] as { status: string }
  expect(relation.status).toBe('pending')
  expect(await store.link('left', 'right', 'retelling')).toBe(false)
  await store.close()
})

it('refuses corrupt relation and adjacency records on open and lookup', async () => {
  const source = backend()
  const store = await openConflictStore(source)
  await store.link('left', 'right', 'unresolved')
  await store.close()
  for (const table of ['relations', 'adjacency']) {
    for (const [key, value] of source.tables.get(table) ?? []) {
      const copy = structuredClone(source.tables)
      copy.get(table)?.set(key, { ...(value as object), status: 'bad', owner: 'forged' })
      await expect(openConflictStore({ kv: { async open() {
        return {
          async getRecord(target: string, recordKey: string) { return structuredClone(copy.get(target)?.get(recordKey)) },
          async putRecord(target: string, recordKey: string, next: unknown) { copy.get(target)?.set(recordKey, structuredClone(next)) },
          async listRecordKeys(target: string) { return [...(copy.get(target)?.keys() ?? [])] },
          async close() {},
        }
      } } })).rejects.toBeInstanceOf(ConflictStoreError)
    }
  }
  const reopened = await openConflictStore(source)
  const relationKey = [...(source.tables.get('relations')?.keys() ?? [])][0] as string
  const valid = source.tables.get('relations')?.get(relationKey)
  source.tables.get('relations')?.set(relationKey, { ...(valid as object), relation: 'invalid' })
  await expect(reopened.lookupPeers('left')).rejects.toBeInstanceOf(ConflictStoreError)
  source.tables.get('relations')?.set(relationKey, valid)
})

it('rejects invalid link inputs and closed store access', async () => {
  const source = backend()
  const store = await openConflictStore(source)
  await expect(store.link('same', 'same', 'update')).rejects.toMatchObject({ code: 'CONFLICT_STORE_FAILED' })
  await expect(store.link('', 'right', 'update')).rejects.toMatchObject({ code: 'CONFLICT_STORE_FAILED' })
  await expect(store.link('left', 'right', 'other' as 'update')).rejects.toMatchObject({ code: 'CONFLICT_STORE_FAILED' })
  await expect(store.lookupPeers('')).rejects.toMatchObject({ code: 'CONFLICT_STORE_FAILED' })
  await store.close()
  await expect(store.lookupPeers('left')).rejects.toMatchObject({ code: 'CONFLICT_STORE_CLOSED' })
})

it('never re-prepares a known request after a missing readback, including after reopen', async () => {
  const source = backend()
  const store = await openConflictStore(source)
  const key = await store.prepare('origin', { model: 'fixture' }, ['sameAspect'])
  expect(key).toBeDefined()
  await store.close()
  const opened = await openConflictStore(source)
  source.tables.get('records')!.delete(key!)
  await expect(opened.prepare('origin', { model: 'fixture' }, ['sameAspect'])).rejects.toMatchObject({ code: 'CONFLICT_STORE_CORRUPT' })
  expect(source.tables.get('records')!.size).toBe(0)
  await opened.close()
})

const writeKeys = ['scope']
const writeMaterial = {
  purpose: 'write' as const, left: { role: 'user' as const, text: 'My old address.' },
  right: { role: 'user' as const, text: 'I moved.' }, isCurrent: () => true,
}

it.each(['invalid-response', 'timeout', 'cancelled', 'invalidated', 'transport'])('retains %s without assuming a failed key', async (reason) => {
  const source = backend()
  const store = await openConflictStore(source)
  const owner = new AbortController()
  let dispatches = 0
  const run = (journal: typeof store) => compareAndSettle({} as Agent, 'same-operation', writeMaterial, journal, async (_agent, input) => {
    if (!await input.prepare({ model: 'test' }, writeKeys)) return { kind: 'unknown', reason: 'unprepared-response' }
    dispatches++
    if (reason === 'cancelled') owner.abort()
    return { kind: 'unknown', reason }
  }, owner.signal)
  await run(store)
  const [entry] = [...(source.tables.get('records') ?? [])]
  if (!entry) throw new Error('no prepared comparison')
  const [key, value] = entry
  expect(value).toMatchObject({ status: 'prepared', stop: { reason, expectedCount: 1, completedCount: null, failedKey: null } })
  expect(JSON.stringify(value)).not.toContain('address')
  await store.close()
  const reopened = await openConflictStore(source)
  await run(reopened)
  expect(dispatches).toBe(1)
  expect(await reopened.settle(key, Object.fromEntries(writeKeys.map(k => [k, 0.9])))).toBe(false)
  expect(source.tables.get('records')?.get(key)).toEqual(value)
  await reopened.close()
})

it('distinguishes failed settlement after one validated choice from an unknown provider response', async () => {
  const source = backend({ failOn: (table, val) => table === 'records' && (val as { status: string }).status === 'settled' })
  const journal = await openConflictStore(source)
  const result = await compareAndSettle({} as Agent, 'commit', writeMaterial, journal, async (_agent, request) => {
    expect(await request.prepare({}, writeKeys)).toBe(true)
    return { kind: 'answered', choice: 'independent', confidence: 1,
      probabilities: { comparable: 0, complementary: 0, independent: 1, unknown: 0 } }
  }, new AbortController().signal)
  expect(result).toEqual({ kind: 'unknown', reason: 'settlement-unavailable' })
  expect([...(source.tables.get('records')?.values() ?? [])]).toMatchObject([{
    status: 'prepared', stop: { stage: 'settlement', expectedCount: 1, completedCount: 1, failedKey: null },
  }])
  await journal.close()
})

const legacyKeys = ['sameMatter', 'sameAspect', 'coexist', 'correction', 'update', 'retelling']

it('never writes arbitrary failure text or replaces a sealed or settled record', async () => {
  const source = backend()
  const journal = await openConflictStore(source)
  const key = await journal.prepare('before', {}, legacyKeys)
  const other = await journal.prepare('after', {}, legacyKeys)
  if (!key || !other) throw new Error('missing test preparation')
  expect(await journal.stop(key, 'sensitive provider output')).toBe(true)
  expect(JSON.stringify(source.tables.get('records')?.get(key))).not.toContain('sensitive')
  expect(await journal.stop(key, 'timeout')).toBe(false)
  expect(await journal.settle(other, Object.fromEntries(legacyKeys.map(k => [k, 0.4])))).toBe(true)
  expect(await journal.stop(other, 'cancelled')).toBe(false)
  await journal.close()
  const original = source.tables.get('records')?.get(key) as object
  source.tables.get('records')?.set(key, { ...original, stop: { reason: 'forged' } })
  await expect(openConflictStore(source)).rejects.toThrow(ConflictStoreError)
})

it('keeps legacy unknown preparations sealed after reopening and does not confuse two identities', async () => {
  const source = backend()
  const journal = await openConflictStore(source)
  const key = await journal.prepare('one', { version: 1 }, legacyKeys)
  const other = await journal.prepare('two', { version: 1 }, legacyKeys)
  if (!key || !other) throw new Error('missing preparation')
  await journal.close()
  const reopened = await openConflictStore(source)
  expect(await reopened.prepare('one', { version: 1 }, legacyKeys)).toBeUndefined()
  expect(source.tables.get('records')?.get(key)).not.toHaveProperty('stop')
  source.tables.get('records')?.set(key, source.tables.get('records')?.get(other))
  expect(await reopened.stop(key, 'timeout')).toBe(false)
  await reopened.close()
  await expect(openConflictStore(source)).rejects.toThrow(ConflictStoreError)
})

it('recovers a complete choice distribution and only reuses a forward committed relation', async () => {
  const source = backend()
  const journal = await openConflictStore(source)
  const key = await journal.prepare('gate', { step: 'scope' }, ['scope'])
  if (!key) throw new Error('missing preparation')
  const selection = { choice: 'complementary', probabilities: { comparable: 0.1, complementary: 0.9, independent: 0, unknown: 0 } }
  expect(await journal.settle(key, { scope: 0.87 }, selection)).toBe(true)
  expect(source.tables.get('records')?.get(key)).toMatchObject({ status: 'settled', selection })
  await journal.link('first', 'second', 'complementary')
  await journal.close()
  const recovered = await openConflictStore(source)
  expect(await recovered.lookupRelation('first', 'second')).toBe('complementary')
  expect(await recovered.lookupRelation('second', 'first')).toBeUndefined()
  expect(await recovered.lookupRelation('first@next', 'second')).toBeUndefined()
  await recovered.close()
  const row = source.tables.get('records')?.get(key) as object
  source.tables.get('records')?.set(key, { ...row, selection: { ...selection, choice: 'invented' } })
  await expect(openConflictStore(source)).rejects.toThrow(ConflictStoreError)
})

it('does not let earlier boolean calibration authorize a choice recommendation', async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { default: Memory } = await import('../src/service.ts')
  const ctx = new Context()
  try {
    expect(() => new Memory(ctx, {
      scopes: ['workspace'], enabled: true, mode: 'active', maxCandidates: 2, maxTotalBytes: 2048, maxExcerptBytes: 500,
      conflict: { queryMode: 'active', singleWriter: true, calibrationVersion: 'legacy', noBelow: 0.2, yesAbove: 0.8 },
    })).toThrow(/choice/i)
  } finally { await ctx.fiber.dispose() }
})

it('rejects a new choice receipt stripped of its selected option while accepting legacy keys', async () => {
  const source = backend()
  const store = await openConflictStore(source)
  const key = await store.prepare('missing-choice', {}, ['scope'])
  if (!key) throw new Error('missing preparation')
  expect(await store.settle(key, { scope: 1 })).toBe(false)
  await store.close()
  const row = source.tables.get('records')?.get(key) as object
  source.tables.get('records')?.set(key, { ...row, status: 'settled', probabilities: { scope: 1 } })
  await expect(openConflictStore(source)).rejects.toThrow(ConflictStoreError)
})
