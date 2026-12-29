/** Read-only historical rows for an isolated, writable BM25 database. */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'
import { BM25_APPLICATION_ID, BM25_SCHEMA_VERSION, Bm25StoreError } from './bm25-schema.ts'
import type { HistoryIndexBase } from './bm25-types.ts'

async function fileIdentity(path: string): Promise<string> {
  const file = await lstat(path, { bigint: true })
  if (!file.isFile() || (file.mode & 0o222n) !== 0n) throw new Bm25StoreError('History index must be read-only', 'corrupt')
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':')
}

/** Check the same immutable inode immediately before a read or write.
 * @param base - The history attached to the connection.
 * @param identity - File identity verified when the connection opened.
 */
export async function assertHistoryUnchanged(base: HistoryIndexBase, identity: string | undefined): Promise<void> {
  if (await fileIdentity(base.path) !== identity) throw new Bm25StoreError('Mounted history index changed', 'corrupt')
}

/** Refuse a shared or read-only path before the writer can apply SQLite pragmas.
 * @param path - Private database path generated for the branch.
 * @param base - Immutable source owned by the host.
 */
export async function assertPrivateDelta(path: string, base: HistoryIndexBase): Promise<void> {
  await fileIdentity(base.path)
  const file = await lstat(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  })
  if (file && (!file.isFile() || file.nlink !== 1 || !(file.mode & 0o200))) {
    throw new Bm25StoreError('History delta must be a private writable file', 'identity-mismatch')
  }
}

// Share verification among concurrent forks; retain only the most recent completed image.
const checking = new Map<string, Promise<string>>()
let last: { identity: string; digest: string } | undefined

/** Verify a stable read-only image, not the writable source or its WAL.
 * @param path - Host-owned published image or sealed staging file.
 * @returns SHA-256 of the immutable file contents.
 */
export async function historyIndexDigest(path: string): Promise<string> {
  const identity = await fileIdentity(path)
  if (last?.identity === identity) return last.digest
  const pending = checking.get(identity)
  if (pending) return pending
  const verification = (async () => {
    const hash = createHash('sha256')
    const blocks: AsyncIterable<Buffer> = createReadStream(path)
    for await (const block of blocks) hash.update(block)
    if (await fileIdentity(path) !== identity) throw new Bm25StoreError('History index changed during verification', 'corrupt')
    last = { identity, digest: hash.digest('hex') }
    return last.digest
  })().finally(() => { checking.delete(identity) })
  checking.set(identity, verification)
  return verification
}

/**
 * Install connection-local views. The caller must qualify writes with `main`.
 * @param db - Private connection with the branch user initialized.
 * @param base - Host-verified snapshot and exact grant mapping.
 * @param user - Required partition in both databases.
 * @param verified - File identity already checked by this connection's owner before launching its read worker.
 * @returns File identity for the owner's read worker.
 */
export async function attachHistoryIndex(
  db: DatabaseSync, base: HistoryIndexBase, user: string, verified?: string,
): Promise<string> {
  const identity = await fileIdentity(base.path)
  if (base.sessionId === base.sourceSessionId || !base.scopes.length
    || (verified === undefined ? await historyIndexDigest(base.path) !== base.sha256 : verified !== identity)) {
    throw new Bm25StoreError('Invalid history index identity', 'identity-mismatch')
  }
  db.prepare('ATTACH DATABASE ? AS history').run(`${pathToFileURL(base.path).href}?mode=ro&immutable=1`)
  if (await fileIdentity(base.path) !== identity
    || db.prepare('PRAGMA history.application_id').get()?.['application_id'] !== BM25_APPLICATION_ID
    || db.prepare('PRAGMA history.user_version').get()?.['user_version'] !== BM25_SCHEMA_VERSION) {
    throw new Bm25StoreError('History index changed or has a different schema', 'schema-mismatch')
  }
  if (!db.prepare(`
    SELECT 1 FROM history.bm25_users AS h JOIN main.bm25_users AS d
    USING (user_id, algorithm_version, unicode_version, regex_version) WHERE h.user_id = ?
  `).get(user)) throw new Bm25StoreError('Incompatible history index user or algorithm', 'version-mismatch')
  db.exec('CREATE TEMP TABLE grants (original TEXT PRIMARY KEY, target TEXT NOT NULL UNIQUE, session TEXT NOT NULL) STRICT')
  const grant = db.prepare('INSERT INTO grants VALUES (?, ?, ?)')
  for (const [original, target] of base.scopes) grant.run(original, target, base.sessionId)
  if (db.prepare(`
    SELECT 1 FROM history.bm25_sources s WHERE s.user_id <> ? OR s.session_id <> ?
      OR (s.root_session_id IS NOT NULL AND s.root_session_id <> ?)
      OR (s.partition IS NOT NULL AND s.partition <> s.scope)
    UNION ALL SELECT 1 FROM history.bm25_documents d WHERE d.user_id <> ? OR d.scope NOT IN (SELECT original FROM grants)
      OR d.complete <> 1 OR NOT EXISTS (SELECT 1 FROM history.bm25_sources s WHERE s.user_id=d.user_id
        AND s.record_id=d.record_id AND s.revision=d.revision AND s.scope=d.scope)
    UNION ALL SELECT 1 FROM history.bm25_checkpoints WHERE status <> 'committed'
    UNION ALL SELECT 1 FROM main.bm25_sources WHERE user_id <> ? OR session_id <> ? OR scope NOT IN (SELECT target FROM grants)
    UNION ALL SELECT 1 FROM main.bm25_tags WHERE user_id <> ? OR scope NOT IN (SELECT target FROM grants)
    UNION ALL SELECT 1 FROM main.bm25_documents d WHERE d.user_id <> ? OR d.scope NOT IN (SELECT target FROM grants)
      OR (d.status='active' AND NOT EXISTS (SELECT 1 FROM main.bm25_sources s WHERE s.user_id=d.user_id
        AND s.record_id=d.record_id AND s.revision=d.revision AND s.scope=d.scope)) LIMIT 1
  `).get(user, base.sourceSessionId, base.sourceSessionId, user, user, base.sessionId, user, user)) {
    throw new Bm25StoreError('Incomplete or unauthorized history index', 'identity-mismatch')
  }
  // A local successor or retirement shadows the original record without removing any historical posting.
  const visible = 'NOT EXISTS (SELECT 1 FROM main.bm25_documents d WHERE d.user_id=h.user_id AND d.record_id=h.record_id)'
  const project = (table: string, columns: string, filter = visible) => {
    db.exec(`
      CREATE TEMP VIEW ${table} AS SELECT * FROM main.${table} UNION ALL
      SELECT h.user_id, g.target, ${columns} FROM grants g CROSS JOIN history.${table} h ON g.original=h.scope WHERE ${filter}
    `)
  }
  project('bm25_documents', `h.algorithm_version, h.record_id, h.revision, h.kind, h.status, h.dedup_key,
    h.write_id, h.attempt_id, h.origin, h.complete, h.unexamined_json, h.len_2, h.len_3, h.len_4, h.len_5,
    h.len_6, h.len_7, h.len_8, h.supersedes, h.created_at`)
  // Active readers join documents by revision. The retirement transaction also needs the prior source coordinates.
  project('bm25_sources', `h.record_id, h.revision, h.ordinal, g.session, h.event_seq, h.time, h.turn, h.step,
    CASE WHEN h.root_session_id IS NOT NULL THEN g.session END, CASE WHEN h.partition IS NOT NULL THEN g.target END`, '1')
  project('bm25_tags', 'h.record_id, h.revision, h.taxonomy_hash, h.taxonomy_version, h.tags_json, h.complete',
    `${visible} AND NOT EXISTS (SELECT 1 FROM main.bm25_tags t WHERE t.user_id=h.user_id AND t.record_id=h.record_id
      AND t.revision=h.revision)`)
  project('bm25_postings', 'h.algorithm_version, h.window_order, h.term, h.record_id, h.revision, h.tf, h.spans_json')
  const lengths = [2, 3, 4, 5, 6, 7, 8]
  const sums = lengths.map(i => `SUM(total_len_${i}) AS total_len_${i}`).join(', ')
  const totals = lengths.map(i => `h.total_len_${i}`).join(', ')
  const removed = lengths.map(i => `-h.len_${i}`).join(', ')
  db.exec(`
    CREATE TEMP VIEW bm25_corpus AS
    SELECT user_id, scope, algorithm_version, SUM(document_count) AS document_count, ${sums} FROM (
      SELECT * FROM main.bm25_corpus UNION ALL
      SELECT h.user_id, g.target, h.algorithm_version, h.document_count, ${totals}
        FROM history.bm25_corpus h JOIN grants g ON g.original=h.scope UNION ALL
      SELECT h.user_id, g.target, h.algorithm_version, -1, ${removed}
        FROM history.bm25_documents h JOIN grants g ON g.original=h.scope WHERE h.status='active' AND NOT (${visible})
    ) GROUP BY user_id, scope, algorithm_version;
    CREATE TEMP VIEW bm25_doc_freq AS
    SELECT user_id, scope, algorithm_version, window_order, term, SUM(document_count) AS document_count FROM (
      SELECT * FROM main.bm25_doc_freq UNION ALL
      SELECT h.user_id, g.target, h.algorithm_version, h.window_order, h.term, h.document_count
        FROM history.bm25_doc_freq h JOIN grants g ON g.original=h.scope UNION ALL
      SELECT h.user_id, g.target, h.algorithm_version, h.window_order, h.term, -1
        FROM history.bm25_postings h JOIN grants g ON g.original=h.scope WHERE NOT (${visible})
    ) GROUP BY user_id, scope, algorithm_version, window_order, term HAVING SUM(document_count) <> 0;
  `)
  return identity
}
