import { expect, it } from 'vitest'
import { SessionIndexPool } from '../src/index-pool.ts'
import { ContinuumMemoryIndexStore } from '../src/bm25-store.ts'

async function open() {
  const store = new ContinuumMemoryIndexStore({
    userPartition: 'pool-user', path: ':memory:',
    algorithm: { algorithmVersion: 'v1', unicodeVersion: '15', regexVersion: '1' },
  })
  await store.open()
  return store
}

it('reserves readers independently, shares one opener, and never evicts a busy file', async () => {
  const pool = new SessionIndexPool({ maxOpen: 2, maxReaders: 1, maxWriters: 1 })
  try {
    const a = pool.acquire('a', 'writers', open)
    const b = pool.acquire('a', 'writers', open)
    using first = await a
    using second = await b
    expect(first.store).toBe(second.store)
    await expect(pool.acquire('b', 'writers', open)).rejects.toMatchObject({ code: 'queue-saturated' })
    using other = await pool.acquire('b', 'readers', open)
    expect(other.store).not.toBe(first.store)
    await expect(pool.acquire('a', 'readers', open)).rejects.toMatchObject({ code: 'queue-saturated' })
    await expect(first.store.readQueryState([])).resolves.toMatchObject({ activeRecords: 0 })
  } finally { await pool.close() }
})

it('releases failed opens, evicts idle files and drains the last lease on shutdown', async () => {
  const pool = new SessionIndexPool({ maxOpen: 1, maxReaders: 1, maxWriters: 1 })
  try {
    await expect(pool.acquire('a', 'writers', () => Promise.reject(new Error('missing')))).rejects.toThrow('missing')
    const first = await pool.acquire('a', 'writers', open)
    try {
      await expect(pool.acquire('b', 'readers', open)).rejects.toMatchObject({ code: 'queue-saturated' })
    } finally { first[Symbol.dispose]() }
    const next = await pool.acquire('b', 'readers', open)
    try {
      await expect(first.store.readQueryState(['workspace'])).rejects.toMatchObject({ code: 'closed' })
      const closing = pool.close()
      expect(pool.close()).toBe(closing)
      await expect(pool.acquire('b', 'readers', open)).rejects.toMatchObject({ code: 'closed' })
      await expect(next.store.readQueryState(['workspace'])).resolves.toMatchObject({ activeRecords: 0 })
    } finally { next[Symbol.dispose]() }
    await pool.close()
    await expect(next.store.readQueryState(['workspace'])).rejects.toMatchObject({ code: 'closed' })
  } finally { await pool.close() }
})
