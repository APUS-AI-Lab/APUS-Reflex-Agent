import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { expect, it, vi } from 'vitest'
import { DurableMonitorOutbox } from '../src/outbox.ts'

it('persists queue cursors without rewriting earlier event bodies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-outbox-write-budget-'))
  const backend = new JsonStorageBackend(root)
  try {
    const unit = await backend.kv.open({ name: 'monitor_budget', version: 1, tables: ['events'], hasGlobal: true, layout: 'per-record' })
    const metadataWrites = vi.spyOn(unit, 'setGlobal')
    const outbox = await DurableMonitorOutbox.open(unit, 'budget-run', { maxBytes: 64 * 1024, batchItems: 2 })
    const firstBody = 'original body kept for an unacknowledged send'
    for (const [seq, body] of [firstBody, 'the next event'].entries()) {
      await expect(outbox.enqueue({
        run_id: 'budget-run', source_session_id: 'root', first_seq: 0, seq, final: false, event: { body },
      })).resolves.toBe(true)
    }
    await expect(outbox.deliverNext(async (batch) => {
      expect(batch.map(envelope => envelope.event)).toEqual([{ body: firstBody }, { body: 'the next event' }])
      return { status: 'accepted', durable: true, count: batch.length }
    }, new AbortController().signal)).resolves.toBe(true)
    expect(outbox.status()).toMatchObject({ acceptedThrough: 2, pending: 0 })
    expect(metadataWrites).toHaveBeenCalled()
    expect(metadataWrites.mock.calls.some(([record]) => JSON.stringify(record).includes(firstBody))).toBe(false)
  } finally {
    try { await backend.close() } finally { await rm(root, { recursive: true, force: true }) }
  }
})
