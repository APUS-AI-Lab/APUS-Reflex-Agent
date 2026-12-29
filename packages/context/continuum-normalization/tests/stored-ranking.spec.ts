import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { MemoryId } from '@deepseek-ai/dsh-continuum'
import type { MemoryRecord } from '@deepseek-ai/dsh-continuum'
import type { DocumentContribution, HybridRankingLimits, SnapshotSelector } from '@deepseek-ai/dsh-continuum/src/bm25-types.ts'
import type { ContinuumHybridTextRanker } from '@deepseek-ai/dsh-continuum/src/l1.ts'
import ContinuumNormalization from '../src/index.ts'

it('accepts a configured 256-worker pool and the 1024-worker ceiling while preserving existing defaults', () => {
  const configured = { workerCount: 256, reservedQueryWorkers: 32, maxPendingRequests: 320 }
  expect(ContinuumNormalization.Config(configured)).toMatchObject(configured)
  const ceiling = { workerCount: 1024, reservedQueryWorkers: 64, maxPendingRequests: 1024 }
  expect(ContinuumNormalization.Config(ceiling)).toMatchObject(ceiling)
  expect(ContinuumNormalization.Config({})).toMatchObject({ workerCount: 1, reservedQueryWorkers: 0, maxPendingRequests: 1 })
  const existing = { workerCount: 160, reservedQueryWorkers: 32, maxPendingRequests: 192 }
  expect(ContinuumNormalization.Config(existing)).toMatchObject(existing)
  expect(() => ContinuumNormalization.Config({ ...configured, workerCount: 1025 })).toThrow()
  expect(() => ContinuumNormalization.Config({ ...configured, reservedQueryWorkers: 1024 })).toThrow()
})

const contexts: Context[] = []
const roots: string[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/**
 * Write an executable launcher plus its protocol body. The provider always appends
 * `-I -B -m …`, so the launcher is a POSIX shell script that discards argv and runs
 * the body with the `node` on PATH.
 * @param answers - method name to response object.
 * @returns the absolute launcher path.
 */
async function peerScript(answers: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-continuum-adapter-'))
  roots.push(root)
  const body = join(root, 'peer.mjs')
  await writeFile(body, `import { appendFileSync, readFileSync } from 'node:fs'
const answers = ${JSON.stringify(answers)}
let buffer = ''
let heldPage
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  for (let newline = buffer.indexOf('\\n'); newline >= 0; newline = buffer.indexOf('\\n')) {
    const line = buffer.slice(0, newline)
    buffer = buffer.slice(newline + 1)
    if (line.length === 0) continue
    const message = JSON.parse(line)
    if (message.method === 'continuum.normalizerInfo') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: answers[message.method] ?? { version: 1 } }) + '\\n')
      continue
    }
    let answer = answers[message.method]
    if (Array.isArray(answer)) {
      const trace = new URL('./calls.jsonl', import.meta.url)
      appendFileSync(trace, JSON.stringify(message.params) + '\\n')
      answer = answer[readFileSync(trace, 'utf8').trim().split('\\n').length - 1]
    }
    if (answer === undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown' } }) + '\\n')
      continue
    }
    if (answer.pauseMs) {
      const began = Number(process.hrtime.bigint()) / 1e6
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, answer.pauseMs)
      const finishedMs = Number(process.hrtime.bigint()) / 1e6
      answer._timing = { finishedMs, pythonMs: finishedMs - began }
    }
    if (answer === 'exit') { process.exit(0) }
    if (answer === 'hang') { continue }
    if (answer?.holdUntilNextPage) {
      heldPage = JSON.stringify({ jsonrpc: '2.0', id: message.id, result: answer }) + '\\n'
      continue
    }
    if (heldPage) { process.stdout.write(heldPage); heldPage = undefined }
    if (answer === 'stderr-exit') { process.stderr.write('worker broke\\n'); process.exit(1) }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: answer }) + '\\n')
  }
})
process.stdin.on('end', () => { process.exit(0) })
`)
  const launcher = join(root, 'peer')
  await writeFile(launcher, `#!/bin/sh\nexec node ${JSON.stringify(body)}\n`, { mode: 0o755 })
  return launcher
}

interface Adapter {
  readonly ranker: ContinuumHybridTextRanker
  readonly ctx: Context
}

/** Mount the provider against a fresh local subprocess runtime and one protocol double. */
async function adapter(answers: Record<string, unknown>, timeoutMs = 3_000, maxPendingRequests?: number,
  pool: {
    requestTimeoutMs?: number
    startupTimeoutMs?: number
    workerCount?: number
    queueTimeoutMs?: number
    reservedQueryWorkers?: number
    maxPendingBytes?: number
  } = {},
): Promise<Adapter> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(ContinuumNormalization, {
    python: await peerScript(answers), maxFrameBytes: 4096, maxGrams: 1_000, timeoutMs, untaggedLimit: 2,
    ...(maxPendingRequests === undefined ? {} : { maxPendingRequests }), ...pool,
  })
  const ranker = ctx.get('continuumTextRanker')
  if (ranker === undefined) throw new Error('provider did not register')
  if (!('indexDocument' in ranker) || !('rankStored' in ranker) || !('fuse' in ranker)) {
    throw new Error('provider did not register the hybrid ranker operations')
  }
  return { ranker: ranker as ContinuumHybridTextRanker, ctx }
}

const record: MemoryRecord = {
  id: MemoryId('record-a'), revision: 3, kind: 'fact', scope: 'workspace', content: 'migration friday',
  sourceRefs: [{ sessionId: 's' as never, eventSeq: 0 as never }], status: 'active',
}
const selector: SnapshotSelector = { userPartition: 'longmemeval', algorithmVersion: 'v1', indexPath: '/tmp/continuum-bm25.sqlite', scopes: ['workspace'], snapshotVersion: 7 }
const limits: HybridRankingLimits = {
  maxPool: 16, maxRerankCandidates: 8, maxCandidates: 4, routeAbove: 16, rrfK: 60,
  bm25K1: 1.2, bm25B: 0.75, maxQueryTermsPerStatement: 32, queryCacheEntries: 64,
  maxPostingRows: 1_000, maxSourceSpansPerTerm: 8, protectLexicalRecall: true,
}
const contribution: DocumentContribution = {
  algorithmVersion: 'v1', unicodeVersion: '15.1.0', regexVersion: '2024.11.6',
  lengths: { 2: 3, 3: 2, 4: 1, 5: 0, 6: 0, 7: 0, 8: 0 },
  postings: [{ order: 2, term: 'mi', tf: 2, spans: [{ start: 0, end: 2 }] }],
  complete: false, unexamined: [{ start: 10, end: 20, reason: 'max-grams' }],
}
const draft = {
  version: 1, snapshotVersion: 7,
  directRoutes: [
    { routeId: '2', rows: [{ key: { recordId: 'record-a', revision: 3 }, score: 1.5, rank: 1, matchedTerms: ['mi'], sourceSpans: [{ start: 0, end: 2 }] }] },
    { routeId: '3', rows: [] }, { routeId: '4', rows: [] }, { routeId: '5', rows: [] },
    { routeId: '6', rows: [] }, { routeId: '7', rows: [] }, { routeId: '8', rows: [] },
  ],
  metadataRoute: { routeId: 'metadata', rows: [{ key: { recordId: 'record-a', revision: 3 }, score: 0.5, rank: 1, matchedTerms: [], sourceSpans: [] }] },
  candidateKeys: [{ recordId: 'record-a', revision: 3 }],
  unranked: [{ key: { recordId: 'record-b', revision: 1 }, reason: 'no-window-match' }],
  budgetDrops: [{ routeId: '2', reason: 'route-capacity' }],
  unsettled: [{ scope: 'workspace', reason: 'pending-transition' }],
}
const fusion = {
  version: 1,
  fusedCases: [{ recordId: 'record-a', revision: 3, fusedRank: 1, fusedScore: 0.0327869, routeContributions: { 2: 0.0163934, metadata: 0.016129 } }],
  unranked: [{ key: { recordId: 'record-b', revision: 1 }, reason: 'no-fusion-contribution' }],
}

describe('stored ranking adapter', () => {
  it('uses a configured 256-worker pool on demand without starting the whole pool', async () => {
    const { ranker } = await adapter({ 'continuum.indexDocument': contribution, 'continuum.rankStored': draft }, 3000, 256,
      { workerCount: 256, reservedQueryWorkers: 8 })
    const signal = new AbortController().signal
    const spawned = vi.spyOn(LocalSubprocessRuntime.prototype, 'spawn')
    try {
      await expect(ranker.indexDocument(record, signal)).resolves.toEqual(contribution)
      expect(spawned).toHaveBeenCalledTimes(1)
      await expect(ranker.rankStored(selector, 'q', { metadata: [] }, limits, signal)).resolves.toMatchObject({ snapshotVersion: 7 })
      expect(spawned).toHaveBeenCalledTimes(2)
      await Promise.all([1, 2, 3].map(() => ranker.indexDocument(record, signal)))
      expect(spawned).toHaveBeenCalledTimes(4)
    } finally { spawned.mockRestore() }
  })

  it('keeps document byte reservations and query admission with a large configured pool', async () => {
    const { ranker } = await adapter({ 'continuum.indexDocument': contribution, 'continuum.rankStored': draft }, 3000, 256,
      { workerCount: 256, reservedQueryWorkers: 64, maxPendingBytes: 2560 })
    const signal = new AbortController().signal
    const large = { ...record, content: '界'.repeat(600) }
    await expect(ranker.indexDocument(large, signal)).rejects.toThrow('input byte budget exceeded')
    await expect(ranker.rankStored(selector, 'q', { metadata: [] }, limits, signal)).resolves.toMatchObject({ snapshotVersion: 7 })
  })

  it('rejects a query reservation that leaves no shared worker for a large configured pool', async () => {
    await expect(adapter({}, 3000, 256, { workerCount: 256, reservedQueryWorkers: 256 }))
      .rejects.toThrow('reservedQueryWorkers < workerCount <= maxPendingRequests')
  })

  it('indexes a document and keeps the worker unexamined range', async () => {
    const { ranker } = await adapter({ 'continuum.indexDocument': contribution })
    await expect(ranker.indexDocument(record, new AbortController().signal)).resolves.toEqual(contribution)
  })

  it('queues index continuations together when the host cannot read the first reply immediately', async () => {
    const { ranker } = await adapter({
      'continuum.normalizerInfo': { version: 1, indexPages: true },
      'continuum.indexDocument': { ...contribution, recordId: 'record-a', revision: 3, page: 0, pages: 3,
        stream: 27, rows: [[2, 'mi', 1, [0, 2]]], lengths: { ...contribution.lengths, 3: 0, 4: 0 } },
      'continuum.indexPage': [
        { page: 1, stream: 27, rows: [[2, 'ig', 1, [1, 3]]], holdUntilNextPage: true },
        { page: 2, stream: 27, rows: [[2, 'gr', 1, [2, 4]]] },
      ],
    })
    const result = await ranker.indexDocument(record, new AbortController().signal)
    expect(result.postings).toEqual(['mi', 'ig', 'gr'].map((term, start) => ({
      order: 2, term, tf: 1, spans: [{ start, end: start + 2 }],
    })))
    const calls = (await readFile(join(roots[0]!, 'calls.jsonl'), 'utf8')).trim().split('\n')
    expect(calls.map((line): unknown => JSON.parse(line))).toEqual([1, 2].map(page => ({ version: 1, stream: 27, page })))
  })

  it('rejects a foreign or misordered page without retrying an index or exposing its text', async () => {
    const { ranker } = await adapter({
      'continuum.normalizerInfo': { version: 1, indexPages: true },
      'continuum.indexDocument': { ...contribution, recordId: 'record-a', revision: 3, page: 0, pages: 2,
        stream: 27, rows: [[2, 'mi', 1, [0, 2]]] },
      'continuum.indexPage': { page: 2, stream: 27, rows: [] },
    })
    const error: unknown = await ranker.indexDocument(record, new AbortController().signal).catch((cause: unknown) => cause)
    const measured: unknown = expect.any(Number)
    expect(error).toMatchObject({ message: 'Invalid Continuum index page sequence', indexFailure: {
      kind: 'invalid', phase: 'decode', inputBytes: Buffer.byteLength(record.content), elapsedMs: measured, outputBytes: measured,
    } })
    expect(JSON.stringify(error)).not.toContain(record.content)
  })

  it('counts complete response envelopes against the shared byte budget across pages', async () => {
    const first = { recordId: 'record-a', revision: 3, page: 0, pages: 2, stream: 27, rows: [[2, 'ab', 1, [0, 2]]],
      ...contribution, lengths: { ...contribution.lengths, 2: 2, 3: 0, 4: 0 } }
    const second = { page: 1, stream: 27, rows: [[2, 'bc', 1, [1, 3]]], padding: '' }
    second.padding = 'a'.repeat(4096 - Buffer.byteLength(JSON.stringify(first) + JSON.stringify(second)))
    const { ranker } = await adapter({
      'continuum.normalizerInfo': { version: 1, indexPages: true },
      'continuum.indexDocument': first, 'continuum.indexPage': second,
    })
    await expect(ranker.indexDocument(record, new AbortController().signal)).rejects.toMatchObject({ indexFailure: { kind: 'budget' } })
  })

  it('abandons an incomplete index when the owner cancels during a continuation', async () => {
    const first = { recordId: 'record-a', revision: 3, page: 0, pages: 2, stream: 27, rows: [[2, 'ab', 1, [0, 2]]], ...contribution }
    const { ranker } = await adapter({
      'continuum.normalizerInfo': { version: 1, indexPages: true },
      'continuum.indexDocument': first, 'continuum.indexPage': ['hang'],
    })
    const controller = new AbortController()
    const outcome = ranker.indexDocument(record, controller.signal).catch((e: unknown) => e)
    try {
      await vi.waitFor(async () => {
        const query = await readFile(join(roots[0]!, 'calls.jsonl'), 'utf8')
        expect(JSON.parse(query)).toEqual({ version: 1, stream: 27, page: 1 })
      })
    } finally { controller.abort() }
    await expect(outcome).resolves.toMatchObject({ indexFailure: { kind: 'cancelled' } })
  })

  it('reports the body size but not a fabricated response size for an expired indexing request', async () => {
    const { ranker } = await adapter({ 'continuum.indexDocument': 'hang' }, 50, 1, { startupTimeoutMs: 1000, requestTimeoutMs: 1500 })
    const error: unknown = await ranker.indexDocument(record, new AbortController().signal).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ indexFailure: { kind: 'timeout', phase: 'execution', inputBytes: Buffer.byteLength(record.content) } })
    expect(error).not.toHaveProperty('indexFailure.outputBytes')
  })

  it('retries a timed-out local read once with the original scope, snapshot and groups', async () => {
    const { ranker } = await adapter({ 'continuum.rankStored': ['hang', draft] }, 800)
    const pinned = { ...selector, scopeFingerprint: 'a'.repeat(64) }
    const groups = { metadata: [{ kinds: ['fact' as const] }] }
    const result = await ranker.rankStored(pinned, 'migration', groups, limits, new AbortController().signal)
    expect({ version: 1, ...result }).toEqual(draft)
    const calls = await readFile(join(roots[0]!, 'calls.jsonl'), 'utf8')
    const expected = { version: 1, selector: pinned, query: 'migration', candidateGroups: groups, limits }
    expect(calls).toBe(`${JSON.stringify(expected)}\n`.repeat(2))
  })

  it.each([0, 250])('does not accept a delayed reply without a timely completion timestamp (worker pause %i ms)', async (pauseMs) => {
    const { ranker } = await adapter({
      'continuum.normalizerInfo': { version: 1, timing: true },
      'continuum.indexDocument': contribution,
      'continuum.rankStored': [{ ...draft, pauseMs, snapshotVersion: 6 }, draft],
    }, 150, 1, { startupTimeoutMs: 1000, requestTimeoutMs: 2000 })
    const signal = new AbortController().signal
    await ranker.indexDocument(record, signal)
    await new Promise<void>(resolve => setImmediate(resolve))
    const pending = ranker.rankStored(selector, 'migration', { metadata: [] }, limits, signal)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400)
    expect((await pending).snapshotVersion).toBe(7)
    const calls = await readFile(join(roots[0]!, 'calls.jsonl'), 'utf8')
    expect(calls.trim().split('\n')).toHaveLength(2)
  })

  it.runIf(process.platform === 'linux')('does not retry a malformed response recovered after a timer delay', async () => {
    const { ranker } = await adapter({
      'continuum.normalizerInfo': { version: 1, timing: true },
      'continuum.indexDocument': contribution,
      'continuum.rankStored': [{ ...draft, snapshotVersion: undefined }, draft],
    }, 150, 1, { startupTimeoutMs: 1000, requestTimeoutMs: 2000 })
    const signal = new AbortController().signal
    await ranker.indexDocument(record, signal)
    await new Promise<void>(resolve => setImmediate(resolve))
    const pending = ranker.rankStored(selector, 'migration', { metadata: [] }, limits, signal)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
    await expect(pending).rejects.toThrow('Invalid Continuum snapshot version')
    expect((await readFile(join(roots[0]!, 'calls.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1)
  })

  it('surfaces a second execution timeout without a third request and releases the reservation', async () => {
    const { ranker } = await adapter({ 'continuum.rankStored': ['hang', 'hang', draft] }, 800)
    const read = () => ranker.rankStored(selector, 'migration', { metadata: [] }, limits, new AbortController().signal)
    await expect(read()).rejects.toThrow('stored ranking request timed out after 800 ms')
    const calls = await readFile(join(roots[0]!, 'calls.jsonl'), 'utf8')
    expect(calls.trim().split('\n')).toHaveLength(2)
    await expect(read()).resolves.toMatchObject({ snapshotVersion: 7 })
  })

  it('shares one absolute deadline across a stored read and its single retry', async () => {
    const { ranker } = await adapter({ 'continuum.rankStored': ['hang', 'hang', draft] }, 500, 1, { requestTimeoutMs: 800 })
    const read = () => ranker.rankStored(selector, 'migration', { metadata: [] }, limits, new AbortController().signal)
    await expect(read()).rejects.toThrow('overall deadline')
    expect((await readFile(join(roots[0]!, 'calls.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(2)
    await expect(read()).resolves.toMatchObject({ snapshotVersion: 7 })
  })

  it('times startup independently and never retries a request not sent to the worker', async () => {
    const { ranker } = await adapter({ 'continuum.rankStored': [draft] }, 800, 1, { startupTimeoutMs: 1 })
    await expect(ranker.rankStored(selector, 'q', { metadata: [] }, limits, new AbortController().signal))
      .rejects.toThrow('startup timed out')
    await expect(readFile(join(roots[0]!, 'calls.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('decodes every direct route and the unranked bookkeeping', async () => {
    const { ranker } = await adapter({ 'continuum.rankStored': draft })
    const result = await ranker.rankStored(selector, 'migration', { metadata: [] }, limits, new AbortController().signal)
    expect(result.snapshotVersion).toBe(7)
    expect(result.directRoutes.map(route => route.routeId)).toEqual(['2', '3', '4', '5', '6', '7', '8'])
    expect(result.directRoutes[0]?.rows[0]?.key).toEqual({ recordId: 'record-a', revision: 3 })
    expect(result.unranked).toEqual([{ key: { recordId: 'record-b', revision: 1 }, reason: 'no-window-match' }])
    expect(result.unsettled).toEqual([{ scope: 'workspace', reason: 'pending-transition' }])
  })

  it('fuses routes and returns the cases plus unranked reasons', async () => {
    const { ranker } = await adapter({ 'continuum.fuse': fusion })
    const result = await ranker.fuse(selector, [], limits, new AbortController().signal)
    expect(result.fusedCases[0]?.routeContributions).toEqual({ 2: 0.0163934, metadata: 0.016129 })
    expect(result.unranked).toEqual([{ key: { recordId: 'record-b', revision: 1 }, reason: 'no-fusion-contribution' }])
  })

  it('keeps the legacy rank response limited to fusedCases', async () => {
    const legacy = {
      version: 1, fusedCases: [{ ...fusion.fusedCases[0], routeContributions: { 2: 0.0163934 }, matchSpan: { start: 0, end: 2 } }],
      rankedRoutes: {}, unranked: [],
    }
    const { ranker } = await adapter({ 'continuum.rank': legacy })
    const result = await ranker.rank({ query: 'migration', corpus: [], candidates: [], topK: 4 }, new AbortController().signal)
    expect(result).toHaveLength(1)
    expect(result[0]?.routeContributions).toEqual({ 2: 0.0163934 })
    expect(result[0]?.matchSpan).toEqual({ start: 0, end: 2 })
  })

  it('rejects an out-of-range route id and a missing snapshot version', async () => {
    const badRoute = await adapter({ 'continuum.rankStored': { ...draft, directRoutes: [{ routeId: '9', rows: [] }] } })
    await expect(badRoute.ranker.rankStored(selector, 'q', { metadata: [] }, limits, new AbortController().signal)).rejects.toThrow('Invalid Continuum route id')
    const noSnapshot = await adapter({ 'continuum.rankStored': { ...draft, snapshotVersion: undefined } })
    await expect(noSnapshot.ranker.rankStored(selector, 'q', { metadata: [] }, limits, new AbortController().signal)).rejects.toThrow('Invalid Continuum snapshot version')
  })

  it('rejects a negative contribution and an illegal unranked reason', async () => {
    const negative = await adapter({ 'continuum.fuse': { ...fusion, fusedCases: [{ ...fusion.fusedCases[0], routeContributions: { 2: -1 } }] } })
    await expect(negative.ranker.fuse(selector, [], limits, new AbortController().signal)).rejects.toThrow('Invalid Continuum rank contribution')
    const illegal = await adapter({ 'continuum.rankStored': { ...draft, unranked: [{ recordId: 'x', revision: 1, reason: 'made-up' }] } })
    await expect(illegal.ranker.rankStored(selector, 'q', { metadata: [] }, limits, new AbortController().signal)).rejects.toThrow('Invalid Continuum unranked reason')
  })

  it('keeps immediate rejection by default and bounds queued work without cancelling the owner', async () => {
    const signal = new AbortController().signal
    const immediate = await adapter({ 'continuum.indexDocument': contribution })
    const first = immediate.ranker.indexDocument(record, signal)
    await expect(immediate.ranker.indexDocument(record, signal)).rejects.toThrow('busy')
    await expect(first).resolves.toEqual(contribution)

    const { ranker } = await adapter({ 'continuum.indexDocument': contribution, 'continuum.rankStored': draft }, 3000, 2)
    const active = ranker.indexDocument(record, signal)
    const controller = new AbortController()
    const queued = ranker.rankStored(selector, 'migration', { metadata: [] }, limits, controller.signal)
    await expect(ranker.indexDocument(record, signal)).rejects.toThrow('busy')
    controller.abort(new Error('cancel this search'))
    await expect(queued).rejects.toThrow('cancelled')
    const next = ranker.rankStored(selector, 'migration', { metadata: [] }, limits, signal)
    await expect(active).resolves.toEqual(contribution)
    await expect(next).resolves.toMatchObject({ snapshotVersion: 7 })
  })

  it('reserves a worker and an admission slot for a query even when indexing is stalled', async () => {
    const { ranker } = await adapter({ 'continuum.indexDocument': 'hang', 'continuum.rankStored': draft }, 2000, 3,
      { workerCount: 2, reservedQueryWorkers: 1, queueTimeoutMs: 700 })
    const jobs = new AbortController()
    const active = Promise.allSettled([ranker.indexDocument(record, jobs.signal), ranker.indexDocument(record, jobs.signal)])
    try {
      await expect(ranker.indexDocument(record, jobs.signal)).rejects.toThrow('busy')
      await expect(ranker.rankStored(selector, 'q', { metadata: [] }, limits, jobs.signal)).resolves.toMatchObject({ snapshotVersion: 7, candidateKeys: draft.candidateKeys })
    } finally {
      jobs.abort()
      expect((await active).map(r => r.status)).toEqual(['rejected', 'rejected'])
    }
    await expect(ranker.rankStored(selector, 'q', { metadata: [] }, limits, new AbortController().signal)).resolves.toMatchObject({ snapshotVersion: 7, candidateKeys: draft.candidateKeys })
  })

  it('expires a queued request without touching the running worker or starting its execution timer', async () => {
    const { ranker } = await adapter({ 'continuum.indexDocument': 'hang', 'continuum.rankStored': draft }, 1000, 2,
      { queueTimeoutMs: 40 })
    const owner = new AbortController()
    const active = Promise.allSettled([ranker.indexDocument(record, owner.signal)])
    try {
      await expect(ranker.rankStored(selector, 'q', { metadata: [] }, limits, new AbortController().signal))
        .rejects.toThrow('queue timed out after 40 ms')
    } finally {
      owner.abort()
      expect(await active).toMatchObject([{ status: 'rejected', reason: new Error('Continuum document indexing request was cancelled') }])
    }
    await expect(ranker.rankStored(selector, 'q', { metadata: [] }, limits, new AbortController().signal)).resolves.toMatchObject({ snapshotVersion: 7, candidateKeys: draft.candidateKeys })
  })

  it('bounds the total request bytes and returns the reservation after completion', async () => {
    const { ranker } = await adapter({ 'continuum.indexDocument': contribution }, 3000, 3, { maxPendingBytes: 1100 })
    const signal = new AbortController().signal
    const large = { ...record, content: '界'.repeat(200) }
    const running = ranker.indexDocument(large, signal)
    await expect(ranker.indexDocument(large, signal)).rejects.toThrow('busy')
    await expect(running).resolves.toEqual(contribution)
    await expect(ranker.indexDocument(large, signal)).resolves.toEqual(contribution)
  })

  it('admits a query beside a busy indexer without allowing documents to consume the reserved bytes', async () => {
    const { ranker } = await adapter({ 'continuum.indexDocument': contribution, 'continuum.rankStored': draft }, 3000, 4,
      { maxPendingBytes: 2400, workerCount: 2, reservedQueryWorkers: 1 })
    const signal = new AbortController().signal
    const large = { ...record, content: '界'.repeat(200) }
    const first = ranker.indexDocument(large, signal)
    await expect(ranker.indexDocument(large, signal)).rejects.toThrow('busy')
    await expect(ranker.rankStored(selector, 'q', { metadata: [] }, limits, signal)).resolves.toMatchObject({ snapshotVersion: 7 })
    await expect(first).resolves.toEqual(contribution)
  })

  it('gives waiting queries the next shared slot and alternates when both queues are occupied', async () => {
    const { ranker } = await adapter({ 'continuum.indexDocument': contribution, 'continuum.rankStored': draft }, 3000, 5)
    const signal = new AbortController().signal
    const finished: string[] = []
    const index = (id: string) => ranker.indexDocument(record, signal).then(() => finished.push(id))
    const read = (id: string) => ranker.rankStored(selector, id, { metadata: [] }, limits, signal).then(() => finished.push(id))
    await Promise.all([index('busy'), index('first'), index('second'), read('online'), read('followup')])
    expect(finished).toEqual(['busy', 'online', 'first', 'followup', 'second'])
  })

  it('closes queued requests without starting a replacement after disposal', async () => {
    const { ranker, ctx } = await adapter({ 'continuum.indexDocument': 'hang' }, 3000, 2)
    const signal = new AbortController().signal
    const settled = Promise.allSettled([ranker.indexDocument(record, signal), ranker.indexDocument(record, signal)])
    await ctx.fiber.dispose()
    for (const outcome of await settled) {
      expect(outcome.status).toBe('rejected')
      if (outcome.status === 'rejected') expect(String(outcome.reason)).toContain('disposed')
    }
  })

  it('names caller cancellation and the configured timeout', async () => {
    const cancelled = await adapter({ 'continuum.rankStored': 'hang' })
    const controller = new AbortController()
    const pending = cancelled.ranker.rankStored(selector, 'q', { metadata: [] }, limits, controller.signal)
    controller.abort(new Error('caller left'))
    await expect(pending).rejects.toThrow('cancelled')
    const timedIt = await adapter({ 'continuum.rankStored': 'hang' }, 50)
    await expect(timedIt.ranker.rankStored(selector, 'q', { metadata: [] }, limits, new AbortController().signal)).rejects.toThrow('timed out')
  })

  it('identifies an exited local document worker without retrying the request in the transport', async () => {
    const { ranker } = await adapter({ 'continuum.indexDocument': ['exit', contribution] })
    await expect(ranker.indexDocument(record, new AbortController().signal)).rejects.toMatchObject({
      indexFailure: { kind: 'transport', phase: 'execution', inputBytes: Buffer.byteLength(record.content) },
    })
    const calls = await readFile(join(roots[0]!, 'calls.jsonl'), 'utf8')
    expect(calls.trim().split('\n')).toHaveLength(1)
  })

  it('reports worker exit and refuses a request after disposal', async () => {
    const exiting = await adapter({ 'continuum.rankStored': 'stderr-exit' })
    await expect(exiting.ranker.rankStored(selector, 'q', { metadata: [] }, limits, new AbortController().signal)).rejects.toThrow()
    const closing = await adapter({ 'continuum.rankStored': draft })
    await closing.ctx.fiber.dispose()
    await expect(closing.ranker.rankStored(selector, 'q', { metadata: [] }, limits, new AbortController().signal)).rejects.toThrow('Continuum ranker is closed')
  })
})
