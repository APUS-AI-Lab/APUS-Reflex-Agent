/** Immutable, content-addressed SQLite bases for explicitly forked replay sessions. */
import { createHash, randomUUID } from 'node:crypto'
import { historyIndexDigest as digest } from './bm25-overlay.ts'
import { chmod, link, mkdir, open, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { BM25_APPLICATION_ID, BM25_SCHEMA_VERSION } from './bm25-schema.ts'
import { dedupKeyFor, type Bm25AlgorithmVersions } from './bm25-store.ts'
import type { HistoryIndexBase, IndexWrite } from './bm25-types.ts'
import type { MemoryIndexEntry } from './persistence.ts'
import type { MemorySourceRef } from './records.ts'

interface SnapshotOwner {
  readonly indexPath: string
  readonly userPartition: string
  readonly source: SessionId
  readonly scopes: readonly string[]
  readonly prefixSha256: string
}

/** A verified mapping, never supplied by an SDK caller. */
export interface HistoryMount {
  readonly id: string
  readonly base: HistoryIndexBase
  readonly algorithm: Bm25AlgorithmVersions
  readonly through: number
}

function snapshotId(owner: SnapshotOwner, sha256: string): string {
  return createHash('sha256').update(JSON.stringify([
    'history-snapshot-v1', owner.userPartition, owner.source, owner.scopes, owner.prefixSha256, sha256,
  ])).digest('hex')
}

function directory(owner: SnapshotOwner): string {
  return resolve(`${owner.indexPath}.history`)
}

function versions(db: DatabaseSync, user: string): Bm25AlgorithmVersions {
  if (db.prepare('PRAGMA application_id').get()?.application_id !== BM25_APPLICATION_ID
    || db.prepare('PRAGMA user_version').get()?.user_version !== BM25_SCHEMA_VERSION) {
    throw new Error('History snapshot uses an incompatible SQLite schema')
  }
  const rows = db.prepare('SELECT user_id, algorithm_version, unicode_version, regex_version FROM bm25_users').all()
  const row = rows[0]
  if (rows.length !== 1 || !row || row.user_id !== user || typeof row.algorithm_version !== 'string'
    || typeof row.unicode_version !== 'string' || typeof row.regex_version !== 'string') {
    throw new Error('History snapshot has no unique authorized user and algorithm')
  }
  return { algorithmVersion: row.algorithm_version, unicodeVersion: row.unicode_version, regexVersion: row.regex_version }
}

/** Only publish a database that matches the admitted prefix exactly, including its classification and source rows. */
function checkRows(db: DatabaseSync, owner: SnapshotOwner, writes: readonly IndexWrite[],
  labels: ReadonlyMap<string, MemoryIndexEntry>): void {
  const algorithm = versions(db, owner.userPartition)
  const count = (table: string) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n
  if (!writes.length || db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok'
    || count('bm25_documents') !== writes.length || count('bm25_tags') !== labels.size
    || count('bm25_sources') !== writes.reduce((total, write) => total + write.sources.length, 0)
    || db.prepare("SELECT 1 FROM bm25_checkpoints WHERE status <> 'committed' LIMIT 1").get()) {
    throw new Error('History snapshot has incomplete or extraneous index rows')
  }
  const doc = db.prepare('SELECT * FROM bm25_documents WHERE user_id=? AND record_id=? AND revision=?')
  const refs = db.prepare('SELECT * FROM bm25_sources WHERE user_id=? AND record_id=? AND revision=? ORDER BY ordinal')
  const tags = db.prepare('SELECT * FROM bm25_tags WHERE user_id=? AND record_id=? AND revision=?')
  for (const write of writes) {
    const { record, attribution } = write
    const key = [owner.userPartition, record.id, record.revision] as const
    const row = doc.get(...key)
    if (!row || row.status !== 'active' || row.complete !== 1 || row.scope !== record.scope || !owner.scopes.includes(record.scope)
      || row.algorithm_version !== algorithm.algorithmVersion || row.dedup_key !== dedupKeyFor(write) || row.kind !== record.kind
      || row.write_id !== attribution.writeId || row.attempt_id !== attribution.attemptId || row.origin !== attribution.origin) {
      throw new Error('History snapshot record does not match its durable write')
    }
    const sources = refs.all(...key)
    if (sources.length !== write.sources.length || !write.sources.every((ref, i) => {
      const src = sources[i]
      return src && ref.sessionId === owner.source && src.session_id === owner.source && src.event_seq === ref.eventSeq
        && src.scope === record.scope && src.time === ref.time && src.turn === (ref.turn ?? null) && src.step === (ref.step ?? null)
        && src.root_session_id === (ref.rootSessionId ?? null) && src.partition === (ref.partition ?? null)
    })) throw new Error('History snapshot source differs from its original event')
    const label = labels.get(record.id)
    const saved = tags.get(...key)
    if (label ? !saved || !label.taxonomy || saved.complete !== 1 || saved.scope !== record.scope
      || saved.taxonomy_version !== label.taxonomy.version || saved.taxonomy_hash !== label.taxonomy.sha256
      || saved.tags_json !== JSON.stringify(label.tags) : saved !== undefined) {
      throw new Error('History snapshot labels do not match the admitted revision')
    }
  }
  if (db.prepare(`SELECT 1 FROM bm25_postings p LEFT JOIN bm25_documents d USING(user_id,scope,algorithm_version,record_id,revision)
      WHERE d.record_id IS NULL LIMIT 1`).get()) throw new Error('History snapshot contains unowned postings')
  const orders = [2, 3, 4, 5, 6, 7, 8]
  const expected = `SELECT user_id,scope,algorithm_version,count(*),${orders.map(i => `sum(len_${i})`).join(',')}
    FROM bm25_documents GROUP BY user_id,scope,algorithm_version`
  const frequencies = `SELECT user_id,scope,algorithm_version,window_order,term,count(*) FROM bm25_postings
    GROUP BY user_id,scope,algorithm_version,window_order,term`
  for (const [actual, rows] of [['bm25_corpus', expected], ['bm25_doc_freq', frequencies]] as const) {
    if (db.prepare(`SELECT * FROM ${actual} EXCEPT ${rows} LIMIT 1`).get()
      || db.prepare(`${rows} EXCEPT SELECT * FROM ${actual} LIMIT 1`).get()) throw new Error('History snapshot statistics are inconsistent')
  }
}

/** Freeze a committed WAL-aware image; a concurrent publisher can only win with identical bytes.
 * @param owner - Trusted deployment and verified history identity.
 * @param sourcePath - Isolated writer's database, not a caller-supplied file.
 * @param writes - Exact accepted record revisions and original coordinates.
 * @param labels - Durable taxonomy projections for those revisions.
 * @returns The immutable identifier to persist in the success receipt.
 */
export async function freezeHistoryIndex(owner: SnapshotOwner, sourcePath: string, writes: readonly IndexWrite[],
  labels: ReadonlyMap<string, MemoryIndexEntry>): Promise<string> {
  const { DatabaseSync, backup } = await import('node:sqlite')
  const root = directory(owner)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const staging = join(root, `${randomUUID()}.tmp`)
  const file = await open(staging, 'wx', 0o600)
  try {
    const source = new DatabaseSync(sourcePath, { readOnly: true })
    try { await backup(source, staging) } finally { source.close() }
    const copy = new DatabaseSync(staging)
    try {
      copy.exec('PRAGMA journal_mode=DELETE')
      checkRows(copy, owner, writes, labels)
    } finally { copy.close() }
    await chmod(staging, 0o400)
    await file.sync()
    const sha256 = await digest(staging)
    const id = snapshotId(owner, sha256)
    const path = join(root, `${id}.sqlite`)
    try { await link(staging, path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || await digest(path) !== sha256) throw error
    }
    const dir = await open(root, 'r')
    try { await dir.sync() } finally { await dir.close() }
    return id
  } finally {
    await file.close()
    await unlink(staging)
  }
}

/** Verify the immutable file and intersect the source grants with the branch's own scope keys.
 * @param owner - Deployment and actual inherited prefix.
 * @param id - Identifier from the source's durable replay receipt.
 * @param target - Independent target session.
 * @param scopes - Target grants in the same configured order.
 * @param through - Original receipt sequence number.
 * @returns A validated overlay descriptor, including tokenizer versions.
 */
export async function openHistoryIndex(owner: SnapshotOwner, id: string, target: SessionId, scopes: readonly string[],
  through: number): Promise<HistoryMount> {
  if (!/^[a-f0-9]{64}$/u.test(id) || scopes.length !== owner.scopes.length || !scopes.length) throw new Error('Invalid history snapshot identity')
  const path = join(directory(owner), `${id}.sqlite`)
  const sha256 = await digest(path)
  if (snapshotId(owner, sha256) !== id) throw new Error('History snapshot identity or integrity mismatch')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const base: HistoryIndexBase = { path, sha256, sourceSessionId: owner.source, sessionId: target,
      scopes: owner.scopes.map((scope, i) => {
        const targetScope = scopes[i]
        if (!targetScope) throw new Error('Missing history target grant')
        return [scope, targetScope]
      }) }
    return { base, id, through, algorithm: versions(db, owner.userPartition) }
  } finally { db.close() }
}

/** Project only inherited memory facts into the child's private authorization domain. Log events stay untouched.
 * @param events - Memory record, label and message facts in original sequence order.
 * @param mount - Verified immutable base and local scope mapping.
 * @param target - Session that owns this projection.
 * @returns Events suitable for the normal record fold, without new writes or reclassification.
 */
export function projectHistory(events: readonly SessionEvent[], mount: HistoryMount, target: SessionId): SessionEvent[] {
  const scopes = new Map(mount.base.scopes)
  const scope = (before: string) => {
    const after = scopes.get(before)
    if (!after) throw new Error('Inherited memory is outside the authorized snapshot')
    return after
  }
  const ref = (before: MemorySourceRef) => {
    if (before.sessionId !== mount.base.sourceSessionId || before.eventSeq >= mount.through) throw new Error('Invalid inherited source')
    return { ...before, sessionId: target }
  }
  return events.map((event) => {
    if (event.seq >= mount.through) return event
    if (event.type === 'continuum/memory-index') {
      const { entry } = event.data
      return { ...event, data: { ...event.data, entry: { ...entry, scope: scope(entry.scope), source: ref(entry.source) } } }
    }
    if (event.type !== 'continuum/memory-record') return event
    const { record } = event.data
    const [first, ...rest] = record.sourceRefs
    return { ...event, data: { ...event.data, record: {
      ...record, scope: scope(record.scope), sourceRefs: [ref(first), ...rest.map(ref)],
      ...(record.sourceTimes && { sourceTimes: record.sourceTimes.map(time => ({ ...time, source: ref(time.source) })) }),
      ...(record.attachmentDerivations && {
        attachmentDerivations: record.attachmentDerivations.map(item => ({ ...item, source: ref(item.source) })),
      }),
    } } }
  })
}
