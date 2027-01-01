import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { expect, it, vi } from 'vitest'
import AutoEvalMonitorBackend from '../src/index.ts'
import type { MonitorEnvelope } from '../src/outbox.ts'

it.each([[false, false], [true, false], [true, true]])('binds reviewed evidence to the owning boundary: enabled %s, step %s', async (enabled, step) => {
  const root = await mkdtemp(join(tmpdir(), 'evidence-'))
  const ctx = new Context()
  const storage = new JsonStorageBackend(join(root, 'kv'))
  const sent: MonitorEnvelope[] = []
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    await ctx.plugin(AutoEvalMonitorBackend, {
      kv: storage.kv, limits: { maxBytes: 65536, batchItems: 16 }, pendingHandoffs: 8,
      ...(enabled ? { observationEvidenceBytes: 2048 } : {}),
      send: async (batch) => { sent.push(...batch); return { status: 'accepted', durable: true, count: batch.length } },
    })
    const backend = ctx.sessionTelemetry
    if (!(backend instanceof AutoEvalMonitorBackend)) throw new Error('缺少原生监测服务')
    const session = ctx.sessions.create(SessionId('source'))
    await using _handle = await ctx.sessionPersistence.create(session.header)
    await backend.begin(session, { runId: 'one', traceUserId: 'u', triggerKind: 'sdk' })
    const output = { allowed: false, generation: 0 }
    const build = vi.fn(() => ({ metadata: { turn: 1 }, input: { operation: 'index' }, output }))
    let current = true
    backend.captureObservationEvidence(session, 'memory_access', build)
    backend.captureObservationEvidence(session, 'memory_access', build, () => current)
    backend.captureObservationEvidence(ctx.sessions.create(SessionId('elsewhere')), 'memory_access', build)
    backend.captureObservationEvidence(session, 'memory_evidence_group', () => ({ metadata: { recallId: 'r' },
      input: { rows: [{ sourceRefs: [{ sessionId: 'peer', eventSeq: 1 }] }] } }))
    output.allowed = true
    current = false
    expect(build).toHaveBeenCalledTimes(enabled ? 2 : 0)
    if (step) session.append('step/end', { turn: 1, step: 1 })
    await backend.finish('one', 'succeeded')
    await backend.deliverNext('one', new AbortController().signal)
    expect(sent).toHaveLength(step ? 3 : 2)
    if (step) expect(sent.at(-1)?.observation_evidence).toBeUndefined()
    expect(sent.at(-1)?.event).toMatchObject({ type: 'run/end', data: { status: 'succeeded' } })
    if (enabled) expect(sent[1]?.observation_evidence).toEqual([{
      kind: 'memory_access', metadata: { turn: 1 }, input: { operation: 'index' }, output: { allowed: false, generation: 0 },
    }])
    else expect(sent[1]?.observation_evidence).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  }
})


it('filters endpoint addresses and reads only a matching workspace summary', async () => {
  const { reviewedLedgerBody } = await import('../src/ledger-evidence.ts')
  const { createHash } = await import('node:crypto')
  const endpoint = 'https://runner.invalid'
  const aliases = [{ digest: createHash('sha256').update(endpoint).digest('hex'), label: 'runner-1' }]
  const summary = vi.fn(() => ({ turn: 2, files: [{ path: 'src/index.ts' }], total: 1 }))
  const host = { get: () => ({ summary }) } as unknown as Context
  const project = (type: string, body: object, enabled = true) => reviewedLedgerBody(host,
    enabled ? { workspacePaths: true, executionAliases: aliases } : {}, 's', 7, type, body)
  expect(project('exec/endpoint', { endpoint, requestId: 'm' })).toEqual({ endpointLabel: 'runner-1', requestId: 'm' })
  expect(project('exec/endpoint', { endpoint, requestId: 'm' }, false)).toEqual({ requestId: 'm' })
  expect(project('exec/endpoint', { endpoint: endpoint + '?secret', requestId: 'm' })).toEqual({ requestId: 'm' })
  expect(project('workspace/changes', { turn: 2 }, false)).toEqual({ turn: 2 })
  expect(summary).not.toHaveBeenCalled()
  expect(project('workspace/changes', { turn: 2 })).toEqual({ turn: 2, files: ['src/index.ts'] })
  expect(summary).toHaveBeenCalledWith('s', 7)
  expect(reviewedLedgerBody(host, { workspacePaths: true }, 's', 7, 'workspace/changes', { turn: 2 }, () => false)).toEqual({ turn: 2 })
  expect(project('workspace/changes', { turn: 1 })).toEqual({ turn: 1 })
  summary.mockReturnValueOnce({ turn: 2, files: [{ path: '../outside' }], total: 1 })
  expect(project('workspace/changes', { turn: 2 })).toEqual({ turn: 2 })
  summary.mockReturnValueOnce({ turn: 2, files: [], total: 0 })
  expect(project('workspace/changes', { turn: 2 })).toEqual({ turn: 2, files: [], clearedPrevious: true })
})
