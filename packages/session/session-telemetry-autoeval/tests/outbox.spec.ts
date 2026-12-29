import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { afterEach, expect, it } from 'vitest'
import { DurableMonitorOutbox, type MonitorEnvelope } from '../src/outbox.ts'

const roots: string[] = []
const backends: JsonStorageBackend[] = []
const descriptor = { name: 'monitor_run', version: 1, tables: ['events'], hasGlobal: true, layout: 'per-record' as const }
const signal = new AbortController().signal
const limits = { maxBytes: 4096, batchItems: 3 }
const ack = (count: number) => ({ status: 'accepted', durable: true, count })

async function open(root: string, caps = limits) {
  const backend = new JsonStorageBackend(root)
  backends.push(backend)
  const unit = await backend.kv.open(descriptor)
  return { outbox: await DurableMonitorOutbox.open(unit, 'run-1', caps), close: () => backend.close() }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-monitor-outbox-'))
  roots.push(root)
  return root
}

afterEach(async () => {
  for (const backend of backends.splice(0)) await backend.close()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

function source(seq: number, final = false) {
  return { run_id: 'run-1', source_session_id: 'root', first_seq: 0, seq, final, event: { body: `source ${seq}` } }
}

it('limits the UTF-8 JSON array exactly and refuses to split an uncertain send after reopen', async () => {
  const root = await fixture()
  const events = [0, 1, 2].map(seq => ({ ...source(seq), event: { body: '历史记录' } }))
  const expected = events.slice(0, 2).map((event, i) => ({ ...event, delivery_seq: i + 1 }))
  const batchBytes = Buffer.byteLength(JSON.stringify(expected))
  const caps = { ...limits, batchBytes }
  const writer = await open(root, caps)
  for (const event of events) await writer.outbox.enqueue(event)
  const attempts: (readonly MonitorEnvelope[])[] = []
  await writer.outbox.deliverNext(async (batch) => { attempts.push(batch); return undefined }, signal)
  expect(attempts).toEqual([expected])
  await writer.close()
  const smaller = { ...caps, batchBytes: batchBytes - 1 }
  const reopened = await open(root, smaller)
  await expect(reopened.outbox.deliverNext(async (batch) => {
    attempts.push(batch)
    return ack(batch.length)
  }, signal)).rejects.toThrow(/batch limit/)
  expect(attempts).toHaveLength(1)
  await reopened.close()
  const restored = await open(root, caps)
  await restored.outbox.deliverNext(async (batch) => { attempts.push(batch); return ack(batch.length) }, signal)
  expect(attempts).toEqual([expected, expected])
  expect(restored.outbox.status()).toMatchObject({ acceptedThrough: 2, pending: 1 })
  const fresh = await open(await fixture(), smaller)
  for (const event of events) await fresh.outbox.enqueue(event)
  await fresh.outbox.deliverNext(async batch => ack(batch.length), signal)
  expect(fresh.outbox.status()).toMatchObject({ acceptedThrough: 1, pending: 2 })
})

it('refuses an indivisible request that exceeds the batch limit before advancing the source', async () => {
  const caps = { ...limits, batchBytes: 200 }
  const { outbox } = await open(await fixture(), caps)
  await expect(outbox.enqueue({ ...source(0), request_view: { body: '完整'.repeat(100) } })).rejects.toThrow(/batch limit/)
  expect(outbox.status()).toMatchObject({ pending: 0, phase: 'degraded' })
  expect(await outbox.enqueue(source(0))).toBe(true)
})

it('reports only safe failure diagnostics and retains the same unacknowledged batch', async () => {
  const { outbox } = await open(await fixture())
  await outbox.enqueue(source(0))
  for (const attempts of [1, 2]) {
    expect(await outbox.deliverNext(async () => { throw new Error('private transport message') }, signal)).toBe(false)
    expect(outbox.status()).toMatchObject({ acceptedThrough: 0, pending: 1, deliveryFailure: {
      kind: 'transport', attempts, batchItems: 1, batchBytes: Buffer.byteLength(JSON.stringify([{ ...source(0), delivery_seq: 1 }])),
    } })
    expect(JSON.stringify(outbox.status())).not.toContain('private transport message')
  }
  expect(await outbox.deliverNext(async () => ack(1), signal)).toBe(true)
  expect(outbox.status()).not.toHaveProperty('deliveryFailure')
})

it('persists uncertain sends and retries the same batch after reopen', async () => {
  const root = await fixture()
  const writer = await open(root)
  const outbox = writer.outbox
  await outbox.enqueue(source(0))
  const seen: (readonly MonitorEnvelope[])[] = []
  expect(await outbox.deliverNext(async (batch) => {
    seen.push(batch)
    await outbox.enqueue(source(1))
    return { status: 'accepted', durable: false, count: batch.length }
  }, signal)).toBe(false)
  expect(outbox.status()).toMatchObject({ phase: 'degraded', acceptedThrough: 0, pending: 2 })
  await writer.close()
  const recovered = (await open(root)).outbox
  expect(await recovered.enqueue(source(0))).toBe(false)
  expect(await recovered.deliverNext(async (batch) => {
    seen.push(batch)
    return ack(batch.length)
  }, signal)).toBe(true)
  expect(seen[1]).toEqual(seen[0])
  expect(recovered.status()).toMatchObject({ acceptedThrough: 1, pending: 1 })
  expect(await recovered.deliverNext(async batch => ack(batch.length), signal)).toBe(true)
  expect(recovered.status()).toEqual({ phase: 'accepted', acceptedThrough: 2, pending: 0, queuedBytes: 0 })
  expect(await recovered.enqueue(source(1))).toBe(false)
})

it('confirms storage and closure only for the exact accepted run and trace', async () => {
  const root = await fixture()
  const writer = await open(root)
  const outbox = writer.outbox
  await outbox.enqueue(source(0))
  await outbox.enqueue(source(1, true))
  expect(await outbox.deliverNext(async batch => ack(batch.length), signal)).toBe(true)
  expect(outbox.status().phase).toBe('accepted')
  const query = { runId: 'run-1', through: 2 }
  const receipt = { state: 'closed', through: 2, trace_id: 'trace-a' }
  expect(await outbox.confirmReceipt({ ...query, runId: 'someone-else' }, receipt)).toBe(false)
  expect(await outbox.confirmReceipt(query, { ...receipt, through: 1 })).toBe(false)
  expect(await outbox.confirmReceipt({ ...query, through: 1 }, { ...receipt, through: 1 })).toBe(false)
  expect(await outbox.confirmReceipt(query, { state: 'pending' })).toBe(false)
  expect(await outbox.confirmReceipt(query, { ...receipt, state: 'stored' })).toBe(true)
  expect(outbox.status()).toMatchObject({ phase: 'stored', storedThrough: 2, traceId: 'trace-a' })
  expect(await outbox.confirmReceipt(query, { ...receipt, trace_id: 'other-trace' })).toBe(false)
  expect(outbox.status().phase).toBe('stored')
  expect(await outbox.confirmReceipt(query, receipt)).toBe(true)
  await writer.close()
  const recovered = (await open(root)).outbox
  expect(recovered.status()).toMatchObject({ phase: 'closed', acceptedThrough: 2, storedThrough: 2, traceId: 'trace-a', pending: 0 })
  expect(await recovered.deliverNext(async () => { throw new Error('a closed run must not resend') }, signal)).toBe(false)
})

it('persists the base summary when only its optional request view would exceed the byte limit', async () => {
  const root = await fixture()
  const first = source(0)
  const summary = { ...source(1), event: { type: 'compaction/summary', body: 'summary' } }
  const view = { messages: [{ role: 'user', content: '摘要历史' }] }
  const baseBytes = Buffer.byteLength(JSON.stringify({ ...first, delivery_seq: 1 }))
    + Buffer.byteLength(JSON.stringify({ ...summary, delivery_seq: 2 }))
  const writer = await open(root, { ...limits, maxBytes: baseBytes })
  await writer.outbox.enqueue(first)
  expect(await writer.outbox.enqueue({ ...summary, summary_request_view: view })).toBe(true)
  await writer.close()

  const { outbox } = await open(root, { ...limits, maxBytes: baseBytes })
  expect(await outbox.enqueue({ ...summary, summary_request_view: view })).toBe(false)
  expect(outbox.status()).toMatchObject({ phase: 'queued', queuedBytes: baseBytes, pending: 2 })
  await outbox.deliverNext(async (batch) => {
    expect(batch).toEqual([{ ...first, delivery_seq: 1 }, { ...summary, delivery_seq: 2 }])
    return ack(batch.length)
  }, signal)
  expect(outbox.status()).toMatchObject({ acceptedThrough: 2, pending: 0 })
})

it('keeps an exact-fit request view unchanged across retries and reopen', async () => {
  const root = await fixture()
  const summary = { ...source(0), event: { type: 'compaction/summary', body: 'summary' } }
  const report = { ...summary, summary_request_view: { messages: ['摘要历史'] } }
  const queued = { ...report, delivery_seq: 1 }
  const caps = { ...limits, maxBytes: Buffer.byteLength(JSON.stringify(queued)) }
  const writer = await open(root, caps)
  expect(await writer.outbox.enqueue(report)).toBe(true)
  await writer.close()

  const { outbox } = await open(root, caps)
  expect(await outbox.enqueue(summary)).toBe(false)
  expect(await outbox.enqueue(report)).toBe(false)
  await expect(outbox.enqueue({ ...report, summary_request_view: { messages: ['different'] } })).rejects.toThrow(/conflicts/)
  await outbox.deliverNext(async (batch) => {
    expect(batch).toEqual([queued])
    return ack(batch.length)
  }, signal)
  expect(outbox.status()).toMatchObject({ acceptedThrough: 1, pending: 0 })
})

it('keeps a full or rejected queue from losing events or allowing later sequences', async () => {
  const root = await fixture()
  const { outbox } = await open(root, { ...limits, maxBytes: 192 })
  expect(await outbox.enqueue(source(0))).toBe(true)
  await expect(outbox.enqueue(source(2))).rejects.toThrow(/gap/)
  await expect(outbox.enqueue({ ...source(0), event: { body: 'changed' } })).rejects.toThrow(/conflicts/)
  await expect(outbox.enqueue({ ...source(1), event: { body: 'é'.repeat(150) } })).rejects.toThrow(/byte limit/)
  expect(outbox.status()).toMatchObject({ phase: 'degraded', acceptedThrough: 0, pending: 1 })
  expect(await outbox.deliverNext(async () => ack(0), signal)).toBe(false)
  expect(await outbox.deliverNext(async batch => ack(batch.length), signal)).toBe(true)
  expect(await outbox.enqueue(source(1, true))).toBe(true)
  await expect(outbox.enqueue(source(2))).rejects.toThrow(/final event/)
  expect(await outbox.deliverNext(async batch => ack(batch.length), signal)).toBe(true)
  expect(outbox.status()).toEqual({ phase: 'accepted', acceptedThrough: 2, pending: 0, queuedBytes: 0 })
})
