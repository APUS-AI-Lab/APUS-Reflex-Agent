/**
 * Real-file SQLite tests for the BM25 index store: per-user serialization,
 * single-transaction seven-route writes, dedup, snapshots, recovery and close.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { chmod, link, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { DocumentContribution, IndexWrite, WindowOrder } from '../src/bm25-types.ts'
import { MemoryId, type MemoryRecord, type MemoryAttachmentDerivation } from '../src/records.ts'
import { Bm25StoreError, openBm25Database, BM25_APPLICATION_ID } from '../src/bm25-schema.ts'
import {
  ContinuumMemoryIndexStore, dedupKeyFor, readBm25AlgorithmVersions, type Bm25StoreOptions,
} from '../src/bm25-store.ts'

const roots: string[] = []
const stores: ContinuumMemoryIndexStore[] = []

afterEach(async () => {
  await Promise.all(stores.splice(0).map(store => store.close(50)))
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const ALGORITHM = { algorithmVersion: 'algo-1', unicodeVersion: '15.0.0', regexVersion: 'rust-1' }
const WINDOWS: readonly WindowOrder[] = [2, 3, 4, 5, 6, 7, 8]

function tempRoot(prefix = 'dsh-continuum-bm25-'): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix)).then((root) => {
    roots.push(root)
    return root
  })
}

async function newStore(
  overrides: Partial<Bm25StoreOptions> = {},
): Promise<{ store: ContinuumMemoryIndexStore; path: string; root: string }> {
  const root = await tempRoot()
  const path = join(root, 'index.sqlite')
  const store = new ContinuumMemoryIndexStore({
    userPartition: 'user-a', algorithm: ALGORITHM, path, ...overrides,
  })
  stores.push(store)
  return { store, path, root }
}

function source(
  session: string, seq: number, time: number,
  extra: Partial<{ turn: number; step: number; rootSessionId: SessionId; partition: string }> = {},
) {
  return {
    sessionId: SessionId(session), eventSeq: SessionSeq(seq), time, ...extra,
  }
}

function record(id: string, content: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: MemoryId(id), revision: 1, kind: 'fact', scope: 'scope-a', content, status: 'active',
    sourceRefs: [source('s-1', 1, 1_000)], ...overrides,
  }
}

/** Build a deterministic contribution whose term text derives from `content`. */
function contribution(content: string, multiplier = 1): DocumentContribution {
  const lengths = Object.fromEntries(WINDOWS.map(order => [order, content.length * multiplier])) as Record<WindowOrder, number>
  const terms = [...new Set(content.match(/.{1,2}/gu) ?? [])].filter(term => term.trim().length > 0)
  return {
    ...ALGORITHM,
    lengths,
    postings: terms.flatMap(term => [2, 3].map(order => ({
      order: order as WindowOrder,
      term,
      tf: multiplier,
      spans: [{ start: content.indexOf(term), end: content.indexOf(term) + term.length }],
    }))),
    complete: true,
    unexamined: [],
  }
}

function write(id: string, content: string, overrides: {
  sources?: IndexWrite['sources']
  record?: Partial<MemoryRecord>
  attribution?: Partial<IndexWrite['attribution']>
  userPartition?: string
} = {}): IndexWrite {
  return {
    userPartition: overrides.userPartition ?? 'user-a',
    record: record(id, content, overrides.record),
    attribution: {
      writeId: overrides.attribution?.writeId ?? `write-${id}`,
      attemptId: overrides.attribution?.attemptId ?? `attempt-${id}`,
      origin: overrides.attribution?.origin ?? 'user-message',
    },
    sources: overrides.sources ?? [{ ...source('s-1', 1, 1_000), partition: 'scope-a' }],
  }
}

function corpusOf(snapshot: { corpus: readonly { scope: string; order: WindowOrder; documentCount: number; totalLength: number }[] }) {
  return Object.fromEntries(snapshot.corpus.map(row => [`${row.scope}:${row.order}`, [row.documentCount, row.totalLength]]))
}

describe('openBm25Database', () => {
  it('creates an owner-only directory and file with WAL, the application id and the schema version', async () => {
    const root = await tempRoot()
    const path = join(root, 'nested', 'index.sqlite')
    const db = await openBm25Database(path)
    const mode = (await stat(path)).mode & 0o777
    const dirMode = (await stat(join(root, 'nested'))).mode & 0o777
    const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
    const appId = db.prepare('PRAGMA application_id').get() as { application_id: number }
    const version = db.prepare('PRAGMA user_version').get() as { user_version: number }
    expect(mode).toBe(0o600)
    expect(dirMode).toBe(0o700)
    expect(journal.journal_mode).toBe('wal')
    expect(appId.application_id).toBe(BM25_APPLICATION_ID)
    expect(version.user_version).toBe(5)
    db.close()
  })

  it('refuses a foreign database and a newer schema version without modifying it', async () => {
    const root = await tempRoot()
    const foreign = join(root, 'foreign.sqlite')
    const handle = new DatabaseSync(foreign)
    handle.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)')
    handle.close()
    await expect(openBm25Database(foreign)).rejects.toMatchObject({ code: 'identity-mismatch' })

    const stamped = join(root, 'stamped.sqlite')
    const db = await openBm25Database(stamped)
    db.exec('PRAGMA user_version = 99')
    db.close()
    await expect(openBm25Database(stamped)).rejects.toMatchObject({ code: 'schema-mismatch' })
    const reread = new DatabaseSync(stamped)
    const version = reread.prepare('PRAGMA user_version').get() as { user_version: number }
    expect(version.user_version).toBe(99)
    reread.close()
  })
})

describe('ContinuumMemoryIndexStore writes', () => {
  it('applies the seven windows, sources, corpus and snapshot version in one write', async () => {
    const { store } = await newStore()
    const first = await store.enqueue(write('m-1', '张伟 对 花生 过敏'), contribution('张伟 对 花生 过敏'))
    expect(first).toMatchObject({ recordId: 'm-1', revision: 1, deduplicated: false, snapshotVersion: 1 })
    const snapshot = await store.readSnapshot(['scope-a'])
    expect(snapshot.documents.map(document => document.key.recordId)).toEqual(['m-1'])
    const windows = WINDOWS.map(order => snapshot.corpus.find(row => row.order === order)?.documentCount)
    expect(windows).toEqual([1, 1, 1, 1, 1, 1, 1])
    expect(snapshot.postings.length).toBeGreaterThan(0)
    expect(snapshot.postings.every(posting => posting.key.recordId === 'm-1')).toBe(true)
    expect((await store.state()).snapshotVersion).toBe(1)
  })

  it('increments the snapshot once per accepted write and keeps scope statistics separate', async () => {
    const { store } = await newStore()
    await store.enqueue(write('m-1', 'alpha beta'), contribution('alpha beta'))
    await store.enqueue(write('m-2', 'alpha gamma', {
      record: { scope: 'scope-b' },
      attribution: { writeId: 'write-2', attemptId: 'attempt-2' },
    }), contribution('alpha gamma'))
    const snapshot = await store.readSnapshot(['scope-a', 'scope-b'])
    expect(snapshot.snapshotVersion).toBe(2)
    expect(corpusOf(snapshot)['scope-a:2']).toEqual([1, 10])
    expect(corpusOf(snapshot)['scope-b:2']).toEqual([1, 11])
    expect(corpusOf(await store.readSnapshot(['scope-a']))['scope-b:2']).toBeUndefined()
  })

  it('adds a concurrent duplicate exactly once and returns the original key', async () => {
    const { store } = await newStore()
    const pending = Array.from({ length: 12 }, (_, index) => store.enqueue(
      write('m-dup', '同一个来源 同一段正文', {
        attribution: { writeId: `write-${index}`, attemptId: `attempt-${index}` },
      }),
      contribution('同一个来源 同一段正文'),
    ))
    const settled = await Promise.allSettled(pending)
    const fulfilled = settled.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<ContinuumMemoryIndexStore['enqueue']>>> => result.status === 'fulfilled')
    const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    expect(fulfilled.length).toBe(12)
    expect(rejected.length).toBe(0)
    expect(new Set(fulfilled.map(result => result.value.snapshotVersion))).toEqual(new Set([1]))
    const snapshot = await store.readSnapshot(['scope-a'])
    expect(snapshot.documents).toHaveLength(1)
    expect(corpusOf(snapshot)['scope-a:2']).toEqual([1, 11])
    expect((await store.state()).snapshotVersion).toBe(1)
  })

  it('separates the same source with a different kind, body or attachment evidence', async () => {
    const { store } = await newStore()
    await store.enqueue(write('m-1', 'same text'), contribution('same text'))
    await store.enqueue(write('m-2', 'same text', { record: { kind: 'task' } }), contribution('same text'))
    await store.enqueue(write('m-3', 'same text!'), contribution('same text!'))
    const evidence = {
      source: { sessionId: SessionId('s-1'), eventSeq: SessionSeq(1) },
      attachmentId: brandString<MemoryAttachmentDerivation['attachmentId']>('sha256:' + 'a'.repeat(64)), mediaType: 'application/pdf', bytes: 10,
      sha256: 'a'.repeat(64), text: 'derived text', producer: { tool: 'pdftotext', version: '1.0' },
      generatedAt: 5, verification: { status: 'verified' as const, checkedAt: 6 },
    }
    await store.enqueue(write('m-4', 'same text', { record: { attachmentDerivations: [evidence] } }), contribution('same text'))
    const documents = (await store.readSnapshot(['scope-a'])).documents
    expect(documents.map(document => document.key.recordId).sort()).toEqual(['m-1', 'm-2', 'm-3', 'm-4'])
  })

  it('keeps a different source carrying the same short sentence', async () => {
    const { store } = await newStore()
    await store.enqueue(write('m-1', 'ok'), contribution('ok'))
    await store.enqueue(write('m-2', 'ok', {
      sources: [source('s-2', 9, 2_000)],
      attribution: { writeId: 'write-2', attemptId: 'attempt-2' },
    }), contribution('ok'))
    const snapshot = await store.readSnapshot(['scope-a'])
    expect(snapshot.documents).toHaveLength(2)
    expect(corpusOf(snapshot)['scope-a:2']).toEqual([2, 4])
  })

  it('returns the stored key idempotently when an equivalent record proposes a different id', async () => {
    const { store } = await newStore()
    const first = await store.enqueue(write('m-1', 'equivalent text'), contribution('equivalent text'))
    // A second case derives a different proposed id for the same user/scope/content.
    const replay = await store.enqueue(
      write('m-other', 'equivalent text', { attribution: { writeId: 'w2', attemptId: 'a2' } }),
      contribution('equivalent text'),
    )
    expect(replay).toMatchObject({
      recordId: first.recordId, revision: first.revision,
      snapshotVersion: first.snapshotVersion, deduplicated: true,
    })
    const snapshot = await store.readSnapshot(['scope-a'])
    expect(snapshot.documents.map(document => document.key.recordId)).toEqual(['m-1'])
    expect(corpusOf(snapshot)['scope-a:2']).toEqual([1, 15])
    expect((await store.state()).snapshotVersion).toBe(1)
  })

  it('rejects a replay of the same id and revision only when supersedes differs', async () => {
    const { store } = await newStore()
    await store.enqueue(write('m-1', 'linked text'), contribution('linked text'))
    const conflicting: MemoryRecord = {
      ...record('m-1', 'linked text'),
      supersedes: MemoryId('m-0'),
    }
    await expect(store.enqueue(
      { ...write('m-1', 'linked text'), record: conflicting, attribution: { writeId: 'w2', attemptId: 'a2', origin: 'user-message' } },
      contribution('linked text'),
    )).rejects.toMatchObject({ code: 'dedup-conflict' })
    const snapshot = await store.readSnapshot(['scope-a'])
    expect(snapshot.documents.map(document => document.key.recordId)).toEqual(['m-1'])
    expect(corpusOf(snapshot)['scope-a:2']).toEqual([1, 11])
  })

  it('rejects a contribution whose algorithm versions differ from the store before writing', async () => {
    const { store } = await newStore()
    const drift = contribution('versioned text')
    for (const mismatch of [
      { ...drift, algorithmVersion: 'algo-2' },
      { ...drift, unicodeVersion: '16.0.0' },
      { ...drift, regexVersion: 'rust-2' },
    ]) {
      await expect(store.enqueue(write('m-1', 'versioned text'), mismatch))
        .rejects.toMatchObject({ code: 'version-mismatch' })
    }
    const snapshot = await store.readSnapshot(['scope-a'])
    expect(snapshot.documents).toHaveLength(0)
    expect(snapshot.postings).toHaveLength(0)
    expect((await store.state()).snapshotVersion).toBe(0)
  })

  it('rejects incomplete contributions before changing corpus or posting state', async () => {
    const { store, path } = await newStore()
    const partial = {
      ...contribution('partial'), complete: false,
      unexamined: [{ start: 2, end: 7, reason: 'max-grams' as const }],
    }
    await expect(store.enqueue(write('m-partial', 'partial'), partial))
      .rejects.toMatchObject({ code: 'incomplete-contribution' })
    expect(await store.readQueryState(['scope-a'])).toEqual({ snapshotVersion: 0, activeRecords: 0 })
    const db = new DatabaseSync(path)
    const documents = db.prepare('SELECT COUNT(*) AS count FROM bm25_documents').get() as { count: number }
    const postings = db.prepare('SELECT COUNT(*) AS count FROM bm25_postings').get() as { count: number }
    expect(documents.count).toBe(0)
    expect(postings.count).toBe(0)
    const checkpoint = db.prepare('SELECT status, payload_json FROM bm25_checkpoints').get() as
      { status: string; payload_json: string }
    db.close()
    expect(checkpoint.status).toBe('failed')
    expect((JSON.parse(checkpoint.payload_json) as { unexamined: readonly object[] }).unexamined).toEqual([{ start: 2, end: 7, reason: 'max-grams' }])
  })

  it('hashes user, scope, kind, ordered sources, body and attachments into the dedup key', () => {
    const base = write('m-1', 'text')
    const keys = new Set([
      dedupKeyFor(base),
      dedupKeyFor({ ...base, userPartition: 'user-b' }),
      dedupKeyFor({ ...base, record: { ...base.record, scope: 'scope-b' } }),
      dedupKeyFor({ ...base, record: { ...base.record, kind: 'decision' } }),
      dedupKeyFor({ ...base, record: { ...base.record, content: 'other text' } }),
      dedupKeyFor({ ...base, sources: [{ ...source('s-9', 9, 9_000), partition: 'scope-a' }] }),
    ])
    expect(keys.size).toBe(6)
    const reversed = write('m-1', 'text', {
      sources: [source('s-1', 1, 1_000), source('s-2', 2, 2_000)],
    })
    const swapped = write('m-1', 'text', {
      sources: [source('s-2', 2, 2_000), source('s-1', 1, 1_000)],
    })
    expect(dedupKeyFor(reversed)).toBe(dedupKeyFor(swapped))
  })

  it('deduplicates the same source when only index metadata changes', async () => {
    const { store } = await newStore()
    const original = write('m-1', 'equivalent text')
    const replay = write('m-other', 'equivalent text', {
      sources: [source('s-1', 1, 2_000, {
        turn: 9, step: 4, rootSessionId: SessionId('root-1'), partition: 'another-partition',
      })],
      attribution: { writeId: 'write-replay', attemptId: 'attempt-replay' },
    })
    expect(dedupKeyFor(original)).toBe(dedupKeyFor(replay))
    const first = await store.enqueue(original, contribution('equivalent text'))
    const repeated = await store.enqueue(replay, contribution('equivalent text'))
    expect(repeated).toMatchObject({
      recordId: first.recordId, revision: first.revision,
      snapshotVersion: first.snapshotVersion, deduplicated: true,
    })
    const snapshot = await store.readSnapshot(['scope-a'])
    expect(snapshot.documents).toHaveLength(1)
    expect(corpusOf(snapshot)['scope-a:2']).toEqual([1, 15])
    expect((await store.state()).snapshotVersion).toBe(1)
  })

  it('does not copy record bodies into the database file', async () => {
    const { store, path } = await newStore()
    const body = '敏感正文不应入库-unique-marker-9f3a'
    await store.enqueue(write('m-1', body), contribution(body))
    await store.close()
    const files = await readdir(join(path, '..'))
    for (const file of files.filter(name => name.startsWith('index.sqlite'))) {
      const bytes = await readFile(join(path, '..', file))
      expect(bytes.includes(Buffer.from(body))).toBe(false)
    }
  })

  it('persists per-posting spans and tf and reads them by window', async () => {
    const { store } = await newStore()
    await store.enqueue(write('m-1', 'alpha beta', { record: { scope: 'scope-a' } }), contribution('alpha beta'))
    const rows = await store.readPostings(['scope-a'], ['al', 'missing'], 2)
    expect(rows.map(row => row.term)).toEqual(['al'])
    expect(rows[0]).toMatchObject({ tf: 1, order: 2 })
    expect(rows[0]?.spans).toEqual([{ start: 0, end: 2 }])
  })
})

describe('history overlays', () => {
  async function published() {
    const { store, path } = await newStore({ journalMode: 'delete' })
    await store.enqueue(write('key', 'alpha'), contribution('alpha'))
    await store.close()
    await chmod(path, 0o400)
    const sha256 = createHash('sha256').update(await readFile(path)).digest('hex')
    return { path, sha256, sourceSessionId: 's-1', sessionId: 'child', scopes: [['scope-a', 'local']] as const }
  }

  const ref = source('child', 1, 1_000, { partition: 'local' })
  const projected = { sources: [ref] as const, record: { sourceRefs: [ref] as const, scope: 'local' } }

  it('preserves attribution and deduplicates the same source after a session and scope change', async () => {
    const { store } = await newStore({ historyBase: await published() })
    expect(await store.readback({ attemptId: 'attempt-key' })).toMatchObject({
      writeId: 'write-key', attemptId: 'attempt-key', record: { scope: 'local', key: { recordId: 'key', revision: 1 } },
    })
    expect(await store.enqueue(write('duplicate', 'alpha', projected), contribution('alpha')))
      .toMatchObject({ recordId: 'key', deduplicated: true })
    expect(await store.enqueue(write('key', 'alpha', projected), contribution('alpha'), () => true))
      .toMatchObject({ recordId: 'key', deduplicated: true })
    expect((await store.readQueryState(['local'])).activeRecords).toBe(1)
  })

  it('shadows inherited labels and revisions without erasing sibling rows or double-counting statistics', async () => {
    const historyBase = await published()
    const { store } = await newStore({ historyBase })
    const sibling = (await newStore({ historyBase })).store
    const key = { recordId: 'key', revision: 1 }
    await expect(store.applyTags({ key, userPartition: 'user-a', scope: 'scope-a', tags: ['branch'],
      taxonomy: { version: 'v', sha256: 'b'.repeat(64) }, complete: true })).rejects.toThrow()
    await store.applyTags({ key, userPartition: 'user-a', scope: 'local', tags: ['branch'],
      taxonomy: { version: 'v', sha256: 'b'.repeat(64) }, complete: true })
    expect(await store.readTags(['local'], [key])).toMatchObject([{ tags: ['branch'] }])
    expect(await sibling.readTags(['local'], [key])).toHaveLength(0)
    const successor = write('next', 'beta', { ...projected, record: { ...projected.record, supersedes: MemoryId('key') } })
    await store.transition(successor, contribution('beta'), key)
    expect(await store.readPostings(['local'], ['al'], 2)).toHaveLength(0)
    expect(await store.readPostings(['local'], ['be'], 2)).toHaveLength(1)
    expect(corpusOf(await store.readSnapshot(['local']))['local:2']).toEqual([1, 4])
    expect(await store.readTags(['local'], [key])).toEqual([])
    expect(await sibling.readPostings(['local'], ['al'], 2)).toHaveLength(1)
    expect(corpusOf(await sibling.readSnapshot(['local']))['local:2']).toEqual([1, 5])
    expect(await store.recover()).toMatchObject({ pending: 0 })
  })

  it('rejects a delta containing data from another session even when the history and user match', async () => {
    const historyBase = await published()
    const { store, path } = await newStore({ historyBase })
    await store.enqueue(write('private', 'beta', projected), contribution('beta'))
    await store.close()
    const sibling = (await newStore({ path, historyBase: { ...historyBase, sessionId: 'sibling' } })).store
    await expect(sibling.open()).rejects.toMatchObject({ code: 'identity-mismatch' })
  })

  it('refuses stale reads or writes when a mounted history is no longer immutable', async () => {
    const historyBase = await published()
    const { store } = await newStore({ historyBase })
    expect((await store.readQueryState(['local'])).activeRecords).toBe(1)
    await chmod(historyBase.path, 0o600)
    await expect(store.readQueryState(['local'])).rejects.toThrow()
    await expect(store.enqueue(write('new', 'beta', projected), contribution('beta'))).rejects.toThrow()
  })

  it('rejects an alias of the historical file before opening the private writer', async () => {
    const historyBase = await published()
    const alias = join(await tempRoot(), 'alias.sqlite')
    await link(historyBase.path, alias)
    const { store } = await newStore({ path: alias, historyBase })
    await expect(store.open()).rejects.toThrow()
    expect(createHash('sha256').update(await readFile(historyBase.path)).digest('hex')).toBe(historyBase.sha256)
  })
})

describe('ContinuumMemoryIndexStore consistency', () => {
  it('matches a direct traversal for 100 concurrent writes', async () => {
    const { store } = await newStore()
    const snapshots = await Promise.all(Array.from({ length: 100 }, (_, index) => store.enqueue(
      write(`m-${index}`, `doc ${index}`, {
        sources: [source('s-1', index + 1, 1_000 + index)],
        attribution: { writeId: `write-${index}`, attemptId: `attempt-${index}` },
      }),
      contribution(`doc ${index}`),
    )))
    expect(snapshots.filter(result => !result.deduplicated)).toHaveLength(100)
    const snapshot = await store.readSnapshot(['scope-a'])
    expect(snapshot.documents).toHaveLength(100)
    expect(snapshot.snapshotVersion).toBe(100)
    const totalLength = Array.from({ length: 100 }, (_, index) => `doc ${index}`.length).reduce((sum, value) => sum + value, 0)
    for (const order of WINDOWS) expect(corpusOf(snapshot)[`scope-a:${order}`]).toEqual([100, totalLength])
    const expectedTerms = new Set(Array.from({ length: 100 }, (_, index) => `doc ${index}`)
      .flatMap(text => text.match(/.{1,2}/gu) ?? []).filter(term => term.trim().length > 0))
    const observedTerms = new Set(snapshot.postings.filter(posting => posting.order === 2).map(posting => posting.term))
    expect(observedTerms).toEqual(expectedTerms)
  })

  it('rolls back every route when the seventh route fails', async () => {
    const { store } = await newStore()
    await store.enqueue(write('m-1', 'ok'), contribution('ok'))
    const broken: DocumentContribution = {
      ...ALGORITHM,
      lengths: { 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 1, 8: 1 },
      postings: [
        { order: 2, term: 'window-2', tf: 1, spans: [] },
        { order: 3, term: 'window-3', tf: 1, spans: [] },
        { order: 4, term: 'window-4', tf: 1, spans: [] },
        { order: 5, term: 'window-5', tf: 1, spans: [] },
        { order: 6, term: 'window-6', tf: 1, spans: [] },
        { order: 7, term: 'window-7', tf: 1, spans: [] },
        { order: 8, term: 'window-8', tf: 1, spans: [] },
        { order: 2, term: 'bad-tf', tf: 0, spans: [] },
      ],
      complete: true,
      unexamined: [],
    }
    await expect(store.enqueue(write('m-2', 'broken'), broken)).rejects.toMatchObject({ code: 'settle-failed' })
    const snapshot = await store.readSnapshot(['scope-a'])
    expect(snapshot.documents.map(document => document.key.recordId)).toEqual(['m-1'])
    expect(snapshot.postings.some(posting => posting.term === 'window-8')).toBe(false)
    expect((await store.state()).snapshotVersion).toBe(1)
    // A later valid write for the same identity still commits cleanly.
    await store.enqueue(write('m-2', 'repaired'), contribution('repaired'))
    expect((await store.state()).snapshotVersion).toBe(2)
  })

  it('deducts the old contribution on revision and deactivation', async () => {
    const { store } = await newStore()
    await store.enqueue(write('m-1', 'alpha beta'), contribution('alpha beta'))
    await store.enqueue(write('m-2', 'alpha'), contribution('alpha'))
    const before = await store.readSnapshot(['scope-a'])
    expect(corpusOf(before)['scope-a:2']).toEqual([2, 15])
    const superseded = await store.transition(
      {
        ...write('m-1', 'alpha beta', {
          record: { revision: 2, status: 'superseded', content: 'alpha beta' },
          attribution: { writeId: 'write-3', attemptId: 'attempt-3' },
        }),
        record: { ...record('m-1', 'alpha beta'), revision: 2, status: 'superseded', supersedes: MemoryId('m-2') },
      },
      contribution('alpha beta'),
      { recordId: MemoryId('m-1'), revision: 1 },
    )
    expect(superseded.revision).toBe(2)
    const afterSupersede = await store.readSnapshot(['scope-a'])
    expect(afterSupersede.documents.map(document => document.key.recordId)).toEqual(['m-2'])
    expect(corpusOf(afterSupersede)['scope-a:2']).toEqual([1, 5])
    expect(afterSupersede.postings.filter(posting => posting.order === 2).map(posting => posting.term).sort())
      .toEqual(['a', 'al', 'ph'].sort())

    await store.transition(
      {
        ...write('m-2', 'alpha', {
          record: { revision: 2, status: 'deactivated' },
          attribution: { writeId: 'write-4', attemptId: 'attempt-4' },
        }),
      },
      undefined,
      { recordId: MemoryId('m-2'), revision: 1 },
    )
    const afterDeactivate = await store.readSnapshot(['scope-a'])
    expect(afterDeactivate.documents).toHaveLength(0)
    expect(corpusOf(afterDeactivate)['scope-a:2']).toEqual([0, 0])
    expect(afterDeactivate.postings).toHaveLength(0)
    const state = await store.state()
    expect(state.snapshotVersion).toBe(4)
  })

  it('rolls back the retired copy and successor when replacement fails after deduction', async () => {
    const { store } = await newStore()
    await store.enqueue(write('m-1', 'old'), contribution('old'))
    const base = contribution('new')
    const invalid = { ...base, postings: [{ ...base.postings[0]!, tf: 0 }] }
    await expect(store.transition(write('m-2', 'new'), invalid, { recordId: MemoryId('m-1'), revision: 1 }))
      .rejects.toMatchObject({ code: 'settle-failed' })
    const snapshot = await store.readSnapshot(['scope-a'])
    expect(snapshot.snapshotVersion).toBe(1)
    expect(snapshot.documents.map(row => row.key.recordId)).toEqual(['m-1'])
    expect(corpusOf(snapshot)['scope-a:2']).toEqual([1, 3])
    const retired = await store.readback({ writeId: 'write-m-2' })
    expect(retired).toBeUndefined()
  })

  it('rejects a transition against an already retired revision', async () => {
    const { store } = await newStore()
    await store.enqueue(write('m-1', 'alpha'), contribution('alpha'))
    await store.transition(
      {
        ...write('m-1', 'alpha', { record: { revision: 2, status: 'deactivated' }, attribution: { writeId: 'w2', attemptId: 'a2' } }),
      },
      undefined,
      { recordId: MemoryId('m-1'), revision: 1 },
    )
    await expect(store.transition(
      { ...write('m-1', 'alpha', { record: { revision: 3, status: 'deactivated' }, attribution: { writeId: 'w3', attemptId: 'a3' } }) },
      undefined,
      { recordId: MemoryId('m-1'), revision: 1 },
    )).rejects.toMatchObject({ code: 'active-conflict' })
    expect((await store.state()).snapshotVersion).toBe(2)
  })

  it('replaces only the same-taxonomy label projection for one revision', async () => {
    const { store } = await newStore()
    await store.enqueue(write('m-1', 'alpha'), contribution('alpha'))
    const taxonomy = { version: 't1', sha256: 'f'.repeat(64) }
    await store.applyTags({
      userPartition: 'user-a', scope: 'scope-a', key: { recordId: MemoryId('m-1'), revision: 1 },
      taxonomy, tags: ['person', 'diet'], complete: true,
    })
    const second = await store.applyTags({
      userPartition: 'user-a', scope: 'scope-a', key: { recordId: MemoryId('m-1'), revision: 1 },
      taxonomy, tags: ['person'], complete: false,
    })
    expect(second.snapshotVersion).toBe(3)
    await expect(store.applyTags({
      userPartition: 'user-a', scope: 'scope-a', key: { recordId: MemoryId('missing'), revision: 1 },
      taxonomy, tags: [], complete: true,
    })).rejects.toMatchObject({ code: 'not-found' })
  })

  it('bounds selected-category tag reads independently of exact candidate keys', async () => {
    const { store, path } = await newStore()
    const taxonomy = { version: 't1', sha256: 'f'.repeat(64) }
    for (const id of ['m-1', 'm-2']) {
      const content = id === 'm-1' ? 'alpha' : 'beta'
      await store.enqueue(write(id, content), contribution(content))
      await store.applyTags({
        userPartition: 'user-a', scope: 'scope-a', key: { recordId: MemoryId(id), revision: 1 },
        taxonomy, tags: ['person'], complete: true,
      })
    }
    const db = new DatabaseSync(path)
    db.prepare("UPDATE bm25_documents SET created_at = 1000 WHERE record_id = 'm-1'").run()
    db.prepare("UPDATE bm25_documents SET created_at = 2000 WHERE record_id = 'm-2'").run()
    db.close()
    const selected = await store.readTags(['scope-a'], [], { taxonomy, tags: ['person'], limit: 1 })
    expect(selected.map(row => row.key.recordId)).toEqual(['m-2'])
    const exact = await store.readTags(['scope-a'], [{ recordId: 'm-1', revision: 1 }])
    expect(exact.map(row => row.key.recordId)).toEqual(['m-1'])
  })
})

describe('ContinuumMemoryIndexStore crash and recovery', () => {
  it('rolls back a write interrupted before COMMIT', async () => {
    const { store, path } = await newStore({ lockWaitMs: 200 })
    await store.enqueue(write('m-1', 'committed'), contribution('committed'))
    // Simulate an abrupt process exit mid-transaction on a second connection.
    const other = new DatabaseSync(path)
    other.exec('PRAGMA busy_timeout = 0')
    other.exec('BEGIN IMMEDIATE')
    other.exec("INSERT INTO bm25_corpus (user_id, scope, algorithm_version, document_count, total_len_2) VALUES ('user-a','scope-a','algo-1',99,999) ON CONFLICT(user_id, scope, algorithm_version) DO UPDATE SET total_len_2 = total_len_2 + 999")
    await expect(store.enqueue(write('m-2', 'blocked'), contribution('blocked'))).rejects.toMatchObject({ code: 'busy-timeout' })
    other.exec('ROLLBACK')
    other.close()
    const snapshot = await store.readSnapshot(['scope-a'])
    expect(snapshot.documents.map(document => document.key.recordId)).toEqual(['m-1'])
    expect(corpusOf(snapshot)['scope-a:2']).toEqual([1, 9])
    expect((await store.state()).snapshotVersion).toBe(1)
  })

  it('treats a repeated attempt as a replay without double counting', async () => {
    const { store } = await newStore()
    const first = write('m-1', 'attempt text', { attribution: { writeId: 'write-shared', attemptId: 'attempt-shared' } })
    await store.enqueue(first, contribution('attempt text'))
    const replay = await store.enqueue(first, contribution('attempt text'))
    expect(replay).toMatchObject({ deduplicated: true, snapshotVersion: 1 })
    const readback = await store.readback({ attemptId: 'attempt-shared' })
    expect(readback?.record.key.recordId).toBe('m-1')
    expect((await store.readSnapshot(['scope-a'])).documents).toHaveLength(1)
  })

  it('reports an unknown write as absent instead of guessing', async () => {
    const { store } = await newStore()
    await store.enqueue(write('m-1', 'present'), contribution('present'))
    expect(await store.readback({ writeId: 'never-written' })).toBeUndefined()
    expect(await store.readback({ checkpointId: 'no-such-checkpoint' })).toBeUndefined()
  })

  it('stores recall diagnostics per user without publishing a corpus snapshot', async () => {
    const { store, path } = await newStore()
    await store.recordRecall({
      recallId: 'recall-shared', sessionId: SessionId('session-a'), snapshotVersion: 0,
      payloadJson: JSON.stringify({ installed: ['record-a'] }),
    })
    expect(await store.readRecall('recall-shared')).toMatchObject({
      sessionId: SessionId('session-a'), snapshotVersion: 0,
      payloadJson: '{"installed":["record-a"]}',
    })
    expect((await store.state()).snapshotVersion).toBe(0)

    const other = new ContinuumMemoryIndexStore({ userPartition: 'user-b', algorithm: ALGORITHM, path })
    stores.push(other)
    expect(await other.readRecall('recall-shared')).toBeUndefined()
    await other.recordRecall({
      recallId: 'recall-shared', sessionId: SessionId('session-b'), snapshotVersion: 0,
      payloadJson: JSON.stringify({ installed: ['record-b'] }),
    })
    expect(JSON.parse((await other.readRecall('recall-shared'))!.payloadJson)).toEqual({ installed: ['record-b'] })
    expect(JSON.parse((await store.readRecall('recall-shared'))!.payloadJson)).toEqual({ installed: ['record-a'] })
  })

  it('survives reopening the same file and resumes from the durable snapshot', async () => {
    const { store, path } = await newStore()
    await store.enqueue(write('m-1', 'alpha beta'), contribution('alpha beta'))
    await store.close()
    const reopened = new ContinuumMemoryIndexStore({ userPartition: 'user-a', algorithm: ALGORITHM, path })
    stores.push(reopened)
    const recovery = await reopened.recover()
    expect(recovery.snapshotVersion).toBe(1)
    expect(recovery.pending).toBe(0)
    const snapshot = await reopened.readSnapshot(['scope-a'])
    expect(snapshot.documents).toHaveLength(1)
    expect(corpusOf(snapshot)['scope-a:2']).toEqual([1, 10])
    await reopened.enqueue(write('m-2', 'alpha', { attribution: { writeId: 'w2', attemptId: 'a2' } }), contribution('alpha'))
    expect((await reopened.state()).snapshotVersion).toBe(2)
  })

  it('refuses recovery when document frequencies differ from active postings', async () => {
    const { store, path } = await newStore()
    await store.enqueue(write('m-1', 'alpha beta'), contribution('alpha beta'))
    await store.close()
    const db = new DatabaseSync(path)
    db.prepare("UPDATE bm25_doc_freq SET document_count = document_count + 1 WHERE user_id = 'user-a'").run()
    db.close()
    const reopened = new ContinuumMemoryIndexStore({ userPartition: 'user-a', algorithm: ALGORITHM, path })
    stores.push(reopened)
    await expect(reopened.recover()).rejects.toMatchObject({ code: 'corrupt' })
  })

  it('refuses to recover under a different algorithm version', async () => {
    const { store, path } = await newStore()
    await store.enqueue(write('m-1', 'alpha'), contribution('alpha'))
    await store.close()
    const mismatch = new ContinuumMemoryIndexStore({
      userPartition: 'user-a', algorithm: { ...ALGORITHM, algorithmVersion: 'algo-2' }, path,
    })
    stores.push(mismatch)
    await expect(mismatch.open()).rejects.toMatchObject({ code: 'version-mismatch' })
  })

  it('keeps the previous file when an incompatible version opens a separate file', async () => {
    const root = await tempRoot()
    const oldPath = join(root, 'index.sqlite')
    const oldStore = new ContinuumMemoryIndexStore({ userPartition: 'user-a', algorithm: ALGORITHM, path: oldPath })
    stores.push(oldStore)
    await oldStore.enqueue(write('m-1', 'alpha'), contribution('alpha'))
    await oldStore.close()
    const oldDigest = createHash('sha256').update(await readFile(oldPath)).digest('hex')

    const nextPath = join(root, 'index.algo-2.sqlite')
    const nextStore = new ContinuumMemoryIndexStore({
      userPartition: 'user-a', algorithm: { ...ALGORITHM, algorithmVersion: 'algo-2' }, path: nextPath,
    })
    stores.push(nextStore)
    await nextStore.enqueue(write('m-1', 'alpha'), {
      ...contribution('alpha'), algorithmVersion: 'algo-2',
    })
    expect((await nextStore.readSnapshot(['scope-a'])).documents).toHaveLength(1)
    const unchanged = createHash('sha256').update(await readFile(oldPath)).digest('hex')
    expect(unchanged).toBe(oldDigest)
  })
})

describe('ContinuumMemoryIndexStore bounds', () => {
  it('reports queue saturation instead of silently dropping a write', async () => {
    const { store } = await newStore({ maxPendingWrites: 1 })
    const first = store.enqueue(write('m-1', 'first'), contribution('first'))
    await expect(store.enqueue(write('m-2', 'second', { attribution: { writeId: 'w2', attemptId: 'a2' } }), contribution('second')))
      .rejects.toMatchObject({ code: 'queue-saturated' })
    await first
    expect((await store.readSnapshot(['scope-a'])).documents).toHaveLength(1)
  })

  it('rejects writes after close', async () => {
    const { store } = await newStore()
    await store.close()
    await expect(store.enqueue(write('m-1', 'late'), contribution('late'))).rejects.toMatchObject({ code: 'closed' })
    await expect(store.readSnapshot(['scope-a'])).rejects.toMatchObject({ code: 'closed' })
  })

  it('drains accepted writes before closing the handle', async () => {
    const { store } = await newStore()
    const accepted = store.enqueue(write('m-1', 'accepted'), contribution('accepted'))
    await store.close()
    await expect(accepted).resolves.toMatchObject({ recordId: 'm-1' })
  })

  it('merges postings across many scope and term chunks without loss', async () => {
    const { store } = await newStore({ maxQueryTermsPerStatement: 3 })
    for (let scope = 0; scope < 4; scope += 1) {
      for (let index = 0; index < 3; index += 1) {
        const id = `m-${scope}-${index}`
        await store.enqueue(write(id, `shared term ${index}`, {
          record: { scope: `scope-${scope}` },
          sources: [source('s-1', scope * 10 + index, 1_000 + index)],
          attribution: { writeId: `write-${id}`, attemptId: `attempt-${id}` },
        }), contribution(`shared term ${index}`))
      }
    }
    const scopes = ['scope-0', 'scope-1', 'scope-2', 'scope-3']
    const terms = ['sh', 'ha', 'ar', 're', 'ed', 'd ', ' t', 'te', 'er', 'rm']
    const rows = await store.readPostings(scopes, terms, 2)
    const snapshot = await store.readSnapshot(scopes)
    const expected = snapshot.postings.filter(posting => posting.order === 2).filter(posting => terms.includes(posting.term))
    expect(rows).toHaveLength(expected.length)
    expect(new Set(rows.map(row => `${row.scope}:${row.key.recordId}:${row.term}`)))
      .toEqual(new Set(expected.map(row => `${row.scope}:${row.key.recordId}:${row.term}`)))
  })

  it('keeps user partitions isolated inside one database', async () => {
    const { store, path } = await newStore()
    await store.enqueue(write('m-a', 'alpha'), contribution('alpha'))
    const otherUser = new ContinuumMemoryIndexStore({ userPartition: 'user-b', algorithm: ALGORITHM, path })
    stores.push(otherUser)
    await otherUser.enqueue(write('m-b', 'alpha', { userPartition: 'user-b' }), contribution('alpha'))
    expect((await store.readSnapshot(['scope-a'])).documents.map(document => document.key.recordId)).toEqual(['m-a'])
    expect((await otherUser.readSnapshot(['scope-a'])).documents.map(document => document.key.recordId)).toEqual(['m-b'])
    await expect(store.enqueue(write('m-x', 'alpha', { userPartition: 'user-b' }), contribution('alpha')))
      .rejects.toMatchObject({ code: 'version-mismatch' })
  })

  it('refuses a store error type for ordinary caller mistakes', async () => {
    const { store } = await newStore()
    await expect(store.transition(
      { ...write('m-1', 'x', { record: { revision: 2 } }) },
      undefined,
      { recordId: MemoryId('absent'), revision: 1 },
    )).rejects.toBeInstanceOf(Bm25StoreError)
  })
})

describe('ContinuumMemoryIndexStore snapshot projection', () => {
  it('returns sources and tags for active revisions and drops them on retirement', async () => {
    const { store } = await newStore()
    const taxonomy = { version: 't1', sha256: 'f'.repeat(64) }
    await store.enqueue(write('m-1', 'alpha'), contribution('alpha'))
    await store.applyTags({
      userPartition: 'user-a', scope: 'scope-a', key: { recordId: MemoryId('m-1'), revision: 1 },
      taxonomy, tags: ['person'], complete: true,
    })
    const snapshot = await store.readSnapshot(['scope-a'])
    expect(snapshot.sources).toHaveLength(1)
    expect(snapshot.sources[0]).toMatchObject({
      key: { recordId: 'm-1', revision: 1 }, scope: 'scope-a',
      sessionId: 's-1', eventSeq: 1, time: 1_000, partition: 'scope-a',
    })
    expect(snapshot.tags).toHaveLength(1)
    expect(snapshot.tags[0]).toMatchObject({
      userPartition: 'user-a', scope: 'scope-a', tags: ['person'], complete: true,
      key: { recordId: 'm-1', revision: 1 },
    })
    await store.transition(
      { ...write('m-1', 'alpha', { record: { revision: 2, status: 'deactivated' }, attribution: { writeId: 'w2', attemptId: 'a2' } }) },
      undefined,
      { recordId: MemoryId('m-1'), revision: 1 },
    )
    const after = await store.readSnapshot(['scope-a'])
    expect(after.documents).toHaveLength(0)
    expect(after.sources).toHaveLength(0)
    expect(after.tags).toHaveLength(0)
  })

  it('returns empty arrays for an empty scope list without querying', async () => {
    const { store } = await newStore()
    await store.enqueue(write('m-1', 'alpha'), contribution('alpha'))
    const snapshot = await store.readSnapshot([])
    expect(snapshot).toMatchObject({
      documents: [], corpus: [], postings: [], sources: [], tags: [],
    })
    expect(snapshot.snapshotVersion).toBe(1)
  })

  it('exposes the store algorithm version without opening the database', async () => {
    const { store } = await newStore()
    expect(store.algorithmVersion).toBe(ALGORITHM.algorithmVersion)
  })

  it('reads committed algorithm versions without requiring a contribution', async () => {
    const { store, path } = await newStore()
    await store.enqueue(write('m-1', 'alpha'), contribution('alpha'))
    expect(await readBm25AlgorithmVersions(path, 'user-a')).toEqual(ALGORITHM)
    await expect(readBm25AlgorithmVersions(path, 'unknown-user'))
      .rejects.toMatchObject({ code: 'not-found' })
  })
})
