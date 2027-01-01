import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { expect, it, vi } from 'vitest'
import { DurableMonitorOutbox, type MonitorEnvelope } from '../src/outbox.ts'

const roots: string[] = []
const descriptor = { name: 'monitor_crash', version: 1, tables: ['events'], hasGlobal: true, layout: 'per-record' as const }
const signal = new AbortController().signal
const limits = { maxBytes: 8192, batchItems: 4 }
const ack = (count: number) => ({ status: 'accepted', durable: true, count })
const source = (seq: number, final = false) => ({
  run_id: 'run-c', source_session_id: 'root', first_seq: 0, seq, final, event: { body: `source ${seq}` },
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-monitor-crash-'))
  roots.push(root)
  return root
}

async function service(root: string) {
  const backend = new JsonStorageBackend(root)
  const unit = await backend.kv.open(descriptor)
  return { backend, unit, close: async () => backend.close() }
}

it('commits a contiguous group once and reopens its original shards in delivery order', async () => {
  const root = await fixture()
  const { backend, unit } = await service(root)
  try {
    const queue = await DurableMonitorOutbox.open(unit, 'run-c', limits)
    const commits = vi.spyOn(unit, 'setGlobal')
    const group = [source(0), source(1), source(2, true)]
    await queue.enqueueBatch(group)
    expect(commits).toHaveBeenCalledTimes(1)
    const restored = await DurableMonitorOutbox.open(unit, 'run-c', limits)
    expect(restored.status()).toMatchObject({ acceptedThrough: 0, pending: 3 })
    expect(await restored.deliverNext(async (batch) => {
      expect(batch).toEqual(group.map((event, index) => ({ ...event, delivery_seq: index + 1 })))
      return ack(batch.length)
    }, signal)).toBe(true)
    expect(restored.finalAcceptedPosition()).toBe(3)
  } finally { await backend.close() }
})

it('prepares a JSON batch together but publishes only a recoverable prefix on rename failure', async () => {
  const root = await fixture()
  const { unit, close } = await service(root)
  const dir = join(root, descriptor.name, 'events')
  try {
    const queue = await DurableMonitorOutbox.open(unit, 'run-c', { ...limits, orderedBatchWrites: true })
    const single = vi.spyOn(unit, 'putRecord')
    const blocked = join(dir, '2.json')
    await mkdir(blocked, { recursive: true })
    await expect(queue.enqueueBatch([source(0), source(1), source(2, true)])).rejects.toThrow()
    expect(queue.status().pending).toBe(0)
    expect((await readdir(dir)).toSorted()).toEqual(['1.json', '2.json'])
    await rm(blocked, { recursive: true })
    const reopened = await DurableMonitorOutbox.open(unit, 'run-c', { ...limits, orderedBatchWrites: true })
    expect(reopened.status().pending).toBe(1)
    await reopened.enqueueBatch([source(0), source(1), source(2, true)])
    expect(single).not.toHaveBeenCalled()
    const delivered: number[] = []
    expect(await reopened.deliverNext(async (batch) => {
      delivered.push(...batch.map(row => row.seq))
      return ack(batch.length)
    }, signal)).toBe(true)
    expect(delivered).toEqual([0, 1, 2])
    expect(await readdir(dir)).toEqual([])
    expect(reopened.finalAcceptedPosition()).toBe(3)
  } finally {
    await close()
    await rm(root, { recursive: true, force: true })
  }
})

it('overlaps independent checks inside a batch without publishing unverified shards', async () => {
  const root = await fixture()
  const { unit, close } = await service(root)
  const release = Promise.withResolvers<boolean>()
  const entered = Promise.withResolvers<boolean>()
  try {
    const queue = await DurableMonitorOutbox.open(unit, 'run-c', limits)
    const get = unit.getRecord.bind(unit)
    const checked: string[] = []
    vi.spyOn(unit, 'getRecord').mockImplementation(async (table, key) => {
      const value = await get(table, key)
      if (value !== undefined) {
        checked.push(key)
        if (key === '1') {
          entered.resolve(true)
          await release.promise
        }
      }
      return value
    })
    const append = queue.enqueueBatch([source(0), source(1), source(2, true)])
    try {
      await entered.promise
      await vi.waitFor(() => { expect(checked.toSorted()).toEqual(['1', '2', '3']) })
      expect(queue.status().pending).toBe(0)
      expect(await unit.getGlobal()).toMatchObject({ eventCount: 0, finalEnqueued: false })
    } finally {
      release.resolve(true)
      await append
    }
    expect(queue.status().pending).toBe(3)
    expect(queue.hasFinalEvent()).toBe(true)
  } finally {
    await close()
    await rm(root, { recursive: true, force: true })
  }
})

it('leaves a recoverable prefix after a middle write fails and checks duplicates within the batch', async () => {
  const root = await fixture()
  const { unit, close } = await service(root)
  try {
    const queue = await DurableMonitorOutbox.open(unit, 'run-c', limits)
    const put = unit.putRecord.bind(unit)
    const fault = vi.spyOn(unit, 'putRecord').mockImplementation(async (table, key, value) => {
      if (key === '2') throw new Error('disk full')
      await put(table, key, value)
    })
    const group = [source(0), source(1), source(1), source(2, true)]
    await expect(queue.enqueueBatch(group)).rejects.toThrow('disk full')
    fault.mockRestore()
    expect(queue.status().pending).toBe(0)
    expect(await unit.listRecordKeys('events')).toEqual(['1'])
    const recovered = await DurableMonitorOutbox.open(unit, 'run-c', limits)
    expect(recovered.status().pending).toBe(1)
    await expect(recovered.enqueueBatch([source(1), { ...source(1), event: { body: 'conflict' } }])).rejects.toThrow(/conflicts/)
    expect(await unit.listRecordKeys('events')).toEqual(['1'])
    await recovered.enqueueBatch(group)
    const delivered: [number, number][] = []
    expect(await recovered.deliverNext(async (batch) => {
      for (const item of batch) delivered.push([item.seq, item.delivery_seq])
      return ack(batch.length)
    }, signal)).toBe(true)
    expect(delivered).toEqual([[0, 1], [1, 2], [2, 3]])
    expect(recovered.finalAcceptedPosition()).toBe(3)
  } finally {
    await close()
    await rm(root, { recursive: true, force: true })
  }
})

it('rejects a readback mismatch and only adopts matching shards on the next append', async () => {
  const root = await fixture()
  const { unit, close } = await service(root)
  try {
    const queue = await DurableMonitorOutbox.open(unit, 'run-c', limits)
    const get = unit.getRecord.bind(unit)
    const fault = vi.spyOn(unit, 'getRecord').mockImplementation(async (table, key) => {
      const value = await get(table, key)
      return key === '2' && value !== undefined ? { ...source(1), run_id: 'other', delivery_seq: 2 } : value
    })
    const group = [source(0), source(1), source(2, true)]
    await expect(queue.enqueueBatch(group)).rejects.toThrow(/conflicts/)
    fault.mockRestore()
    expect(await unit.getGlobal()).toMatchObject({ phase: 'degraded', eventCount: 0, finalEnqueued: false })
    const writes = vi.spyOn(unit, 'putRecord')
    await expect(queue.enqueueBatch([source(0), source(1, true)])).rejects.toThrow(/conflicts/)
    await queue.enqueueBatch(group)
    expect(writes).not.toHaveBeenCalled()
    expect(queue.status().pending).toBe(3)
    expect(queue.hasFinalEvent()).toBe(true)
  } finally {
    await close()
    await rm(root, { recursive: true, force: true })
  }
})

it('commits the accepted cursor before deleting acknowledged shards', async () => {
  const root = await fixture()
  const { backend, unit } = await service(root)
  const outbox = await DurableMonitorOutbox.open(unit, 'run-c', limits)
  await outbox.enqueue(source(0))
  const crash = vi.spyOn(unit, 'deleteRecord').mockRejectedValueOnce(new Error('crash before delete'))
  await expect(outbox.deliverNext(async batch => ack(batch.length), signal)).rejects.toThrow(/before delete/)
  crash.mockRestore()
  // The cursor moved first: a reopen neither resends the batch nor replays it.
  const recovered = await DurableMonitorOutbox.open(unit, 'run-c', limits)
  expect(recovered.status()).toMatchObject({ acceptedThrough: 1, pending: 0 })
  expect(await unit.getRecord('events', '1')).toBeUndefined()
  await backend.close()
})

it('claims a shard written before its cursor commit and rejects a gap', async () => {
  const root = await fixture()
  const { backend, unit } = await service(root)
  const outbox = await DurableMonitorOutbox.open(unit, 'run-c', limits)
  await outbox.enqueue(source(0))
  await outbox.deliverNext(async batch => ack(batch.length), signal)
  // Simulate a crash between putRecord('events','2') and the global commit by
  // dropping the commit that followed: rewrite the global with the old cursor.
  const committed = await unit.getGlobal()
  await unit.putRecord('events', '2', { ...source(1, true), delivery_seq: 2 })
  await unit.setGlobal({ ...(committed as Record<string, unknown>) })
  const recovered = await DurableMonitorOutbox.open(unit, 'run-c', limits)
  expect(recovered.status()).toMatchObject({ acceptedThrough: 1, pending: 1 })
  const delivered: (readonly MonitorEnvelope[])[] = []
  expect(await recovered.deliverNext(async (batch) => {
    delivered.push(batch)
    return ack(batch.length)
  }, signal)).toBe(true)
  expect(delivered[0]?.map(event => event.event)).toEqual([{ body: 'source 1' }])
  expect(recovered.status()).toMatchObject({ acceptedThrough: 2, pending: 0 })

  // A missing interior shard is a conflict, not silently skipped.
  const second = await fixture()
  const torn = await service(second)
  const empty = await DurableMonitorOutbox.open(torn.unit, 'run-c', limits)
  await empty.enqueue(source(0))
  await torn.unit.deleteRecord('events', '1')
  await expect(DurableMonitorOutbox.open(torn.unit, 'run-c', limits)).rejects.toThrow(/cover|conflict/)
  await torn.backend.close()
  await backend.close()
})

it('recovers the first shard of a source when the cursor write was interrupted', async () => {
  const root = await fixture()
  const { backend, unit } = await service(root)
  try {
    const outbox = await DurableMonitorOutbox.open(unit, 'run-c', limits)
    const crash = vi.spyOn(unit, 'setGlobal').mockRejectedValueOnce(new Error('crash before first source commit'))
    await expect(outbox.enqueue(source(0))).rejects.toThrow(/first source commit/)
    crash.mockRestore()
    const forbidden = vi.spyOn(unit, 'loadAll').mockRejectedValue(new Error('recovery must not read every record body'))
    const recovered = await DurableMonitorOutbox.open(unit, 'run-c', limits)
    expect(recovered.status()).toMatchObject({ acceptedThrough: 0, pending: 1 })
    expect(forbidden).not.toHaveBeenCalled()
    await expect(recovered.deliverNext(async (batch) => {
      expect(batch).toEqual([{ ...source(0), delivery_seq: 1 }])
      return ack(batch.length)
    }, signal)).resolves.toBe(true)
  } finally {
    await backend.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('rejects conflicting payloads for older events still waiting to be delivered', async () => {
  const root = await fixture()
  const { backend, unit } = await service(root)
  try {
    const outbox = await DurableMonitorOutbox.open(unit, 'run-c', limits)
    await outbox.enqueue(source(0))
    await outbox.enqueue(source(1))
    await expect(outbox.enqueue(source(0))).resolves.toBe(false)
    await expect(outbox.enqueue({ ...source(0), event: { body: 'different' } })).rejects.toThrow(/conflicts/)
    expect(await unit.getRecord('events', '1')).toMatchObject({ event: { body: 'source 0' } })
  } finally {
    await backend.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('refuses a shard stamped with another run and marks the queue degraded', async () => {
  const root = await fixture()
  const { backend, unit } = await service(root)
  await DurableMonitorOutbox.open(unit, 'run-c', limits)
  await unit.putRecord('events', '1', { ...source(0), run_id: 'somebody-else', delivery_seq: 1 })
  await expect(DurableMonitorOutbox.open(unit, 'run-c', limits)).rejects.toThrow(/conflict|identity/)
  expect(await unit.getGlobal()).toMatchObject({ phase: 'degraded' })
  await backend.close()
})

it('migrates the legacy inline queue only after every shard reads back', async () => {
  const root = await fixture()
  const { backend, unit } = await service(root)
  const legacy = {
    version: 1, runId: 'run-c', acceptedThrough: 0, inFlightCount: 0,
    sources: [{ id: 'root', seq: 0 }], finalEnqueued: false, phase: 'queued',
    pending: [{ ...source(0), delivery_seq: 1 }],
  }
  await unit.setGlobal(legacy)
  const failed = vi.spyOn(unit, 'putRecord').mockRejectedValueOnce(new Error('disk full'))
  await expect(DurableMonitorOutbox.open(unit, 'run-c', limits)).rejects.toThrow(/disk full/)
  failed.mockRestore()
  // The legacy snapshot is still authoritative and no half-written cursor exists.
  expect(await unit.getGlobal()).toMatchObject({ version: 1, pending: [expect.objectContaining({ seq: 0 })] })
  expect(await unit.getRecord('events', '1')).toBeUndefined()

  const migrated = await DurableMonitorOutbox.open(unit, 'run-c', limits)
  expect(migrated.status()).toMatchObject({ acceptedThrough: 0, pending: 1 })
  expect(await unit.getGlobal()).toMatchObject({ version: 2, pending: [] })
  expect(await unit.getRecord('events', '1')).toMatchObject({ seq: 0, delivery_seq: 1 })
  await backend.close()
})

it('bounds the queue by item count as well as bytes and reports persisted bytes', async () => {
  const root = await fixture()
  const { backend, unit } = await service(root)
  const outbox = await DurableMonitorOutbox.open(unit, 'run-c', { ...limits, maxItems: 1 })
  await outbox.enqueue(source(0))
  const before = outbox.status()
  expect(before.queuedBytes).toBeGreaterThan(0)
  await expect(outbox.enqueue(source(1))).rejects.toThrow(/item limit/)
  expect(outbox.status()).toMatchObject({ phase: 'degraded', pending: 1 })
  expect(await outbox.deliverNext(async batch => ack(batch.length), signal)).toBe(true)
  expect(outbox.status()).toMatchObject({ acceptedThrough: 1, pending: 0, queuedBytes: 0 })
  await expect(outbox.enqueue(source(1))).resolves.toBe(true)
  await backend.close()
  await rm(root, { recursive: true, force: true })
})

it('recovers an unconfirmed batch and its bounded reserve without advancing the cursor', async () => {
  const root = await fixture()
  const { backend, unit } = await service(root)
  try {
    const caps = { ...limits, maxItems: 1, reserveItems: 1 }
    const writer = await DurableMonitorOutbox.open(unit, 'run-c', caps)
    await writer.enqueue(source(0))
    await writer.deliverNext(async () => ack(0), signal)
    const restored = await DurableMonitorOutbox.open(unit, 'run-c', caps)
    await restored.enqueue(source(1))
    await expect(restored.enqueue(source(2))).rejects.toThrow(/item limit/)
    expect(restored.status()).toMatchObject({ acceptedThrough: 0, pending: 2 })
    const pending = await DurableMonitorOutbox.open(unit, 'run-c', caps)
    const sent: number[] = []
    for (let i = 0; i < 2; i++) {
      expect(await pending.deliverNext(async (batch) => {
        sent.push(...batch.map(e => e.delivery_seq))
        return ack(batch.length)
      }, signal)).toBe(true)
    }
    expect(sent).toEqual([1, 2])
  } finally { await backend.close() }
})

it('waits for a receipt at the hard reserve ceiling and commits the waiting tail once', async () => {
  const root = await fixture()
  const { backend, unit } = await service(root)
  try {
    const queue = await DurableMonitorOutbox.open(unit, 'run-c', { ...limits, maxItems: 1, reserveItems: 1 })
    await queue.enqueue(source(0))
    await queue.deliverNext(async () => ack(0), signal)
    await queue.enqueue(source(1))
    const sent: number[] = []
    await queue.enqueue(source(2), async () => {
      await queue.deliverNext(async (batch) => {
        sent.push(...batch.map(row => row.delivery_seq))
        return ack(batch.length)
      }, signal)
    })
    expect(sent).toEqual([1, 2])
    expect(queue.status()).toMatchObject({ acceptedThrough: 2, pending: 1 })
    expect(await unit.getRecord('events', '3')).toMatchObject({ seq: 2, delivery_seq: 3 })
  } finally { await backend.close() }
})

it('cleans shards left behind by an earlier cursor without losing later records', async () => {
  const root = await fixture()
  const { backend, unit } = await service(root)
  const outbox = await DurableMonitorOutbox.open(unit, 'run-c', limits)
  await outbox.enqueue(source(0))
  await outbox.enqueue(source(1))
  await outbox.deliverNext(async batch => ack(batch.length), signal)
  // Recreate the acknowledged shard the crash-before-delete path would leave.
  const committed = await unit.getGlobal() as Record<string, unknown>
  await unit.putRecord('events', '1', { ...source(0), delivery_seq: 1 })
  await unit.setGlobal(committed)
  const recovered = await DurableMonitorOutbox.open(unit, 'run-c', limits)
  expect(recovered.status()).toMatchObject({ acceptedThrough: 2, pending: 0 })
  expect(await unit.getRecord('events', '1')).toBeUndefined()
  await expect(recovered.enqueue(source(0))).resolves.toBe(false)
  await backend.close()
})

it('delivers a committed prefix while a later shard is still being written', async () => {
  const { unit, close } = await service(await fixture())
  const blocked = Promise.withResolvers<boolean>()
  const writing = Promise.withResolvers<boolean>()
  try {
    const queue = await DurableMonitorOutbox.open(unit, 'run-c', limits)
    await queue.enqueueBatch([source(0), source(1)])
    const put = unit.putRecord.bind(unit)
    vi.spyOn(unit, 'putRecord').mockImplementationOnce(async (...args) => {
      writing.resolve(true)
      await blocked.promise
      await put(...args)
    })
    const tail = queue.enqueueBatch([source(2), source(3, true)])
    await writing.promise
    const delivered: number[] = []
    const send = async (batch: readonly MonitorEnvelope[]) => {
      delivered.push(...batch.map(e => e.delivery_seq))
      return ack(batch.length)
    }
    const first = queue.deliverNext(send, signal)
    try {
      await vi.waitFor(() => { expect(delivered).toEqual([1, 2]) })
      await first
      expect(queue.status()).toMatchObject({ acceptedThrough: 2, pending: 0, queuedBytes: 0 })
    } finally {
      blocked.resolve(true)
      await Promise.all([tail, first])
    }
    expect(delivered).toEqual([1, 2])
    expect(queue.status()).toMatchObject({ acceptedThrough: 2, pending: 2 })
    expect(await queue.deliverNext(send, signal)).toBe(true)
    expect(delivered).toEqual([1, 2, 3, 4])
  } finally {
    blocked.resolve(true)
    await close()
  }
})
