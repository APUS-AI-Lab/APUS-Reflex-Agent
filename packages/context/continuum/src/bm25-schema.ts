/**
 * SQLite layout and open sequence for the per-user Continuum BM25 derived index.
 *
 * The database holds only rebuildable index material and recall diagnostics:
 * corpus statistics, postings, source intervals, labels, checkpoints and route
 * evidence. Record bodies stay in the Session fact source; this module never
 * receives or stores them.
 * @module @deepseek-ai/dsh-continuum/bm25-schema
 */

import type { DatabaseSync } from 'node:sqlite'
import { mkdir, open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

/** Current physical layout version stored in `PRAGMA user_version`. */
export const BM25_SCHEMA_VERSION = 5

/** SQLite application id protecting unrelated databases from BM25 writes. */
export const BM25_APPLICATION_ID = 0x4453424d

/** Journal modes the backend accepts; WAL is the default for concurrent readers. */
export type Bm25JournalMode = 'wal' | 'delete' | 'truncate' | 'persist'

/** Failure raised by the BM25 database open sequence and the index store. */
export class Bm25StoreError extends Error {
  /** Stable failure category independent of human-facing text. */
  readonly code: Bm25StoreErrorCode

  /**
   * @param message - human-facing failure detail.
   * @param code - stable category callers branch on.
   * @param options - optional underlying cause.
   */
  constructor(message: string, code: Bm25StoreErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'Bm25StoreError'
    this.code = code
  }
}

/** Stable BM25 store failure categories. */
export type Bm25StoreErrorCode =
  | 'closed'
  | 'identity-mismatch'
  | 'schema-mismatch'
  | 'schema-version-drift'
  | 'version-mismatch'
  | 'dedup-conflict'
  | 'revision-conflict'
  | 'not-found'
  | 'inactive'
  | 'active-conflict'
  | 'source-missing'
  | 'settle-failed'
  | 'incomplete-contribution'
  | 'queue-saturated'
  | 'busy-timeout'
  | 'corrupt'

const USER_TABLES = new Set([
  'bm25_users', 'bm25_corpus', 'bm25_documents', 'bm25_postings', 'bm25_doc_freq',
  'bm25_checkpoints', 'bm25_sources', 'bm25_tags', 'bm25_recall_traces', 'bm25_recovery_runs',
])

/* jscpd:ignore-start -- deliberately mirrors the storage-sqlite / session-query-sqlite
   open sequence. Each package owns a distinct database identity and schema, so a
   shared helper would couple independent storage providers. */
async function createDatabaseFile(path: string): Promise<void> {
  try {
    const handle = await open(path, 'wx', 0o600)
    await handle.close()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}
/* jscpd:ignore-end */

/**
 * Open the BM25 index database and ensure its schema.
 *
 * A first open creates missing directories with mode 0700 and a fresh file with
 * mode 0600. An existing file must either be empty or carry
 * {@link BM25_APPLICATION_ID}; a foreign application id rejects. Schema
 * version 0 stamps the current version after DDL completes; the current version
 * is accepted; any other version rejects instead of being migrated in place so
 * the caller can build a separate snapshot file and switch at a step boundary.
 * @param path - database file path, or `:memory:` for an isolated test handle.
 * @param options - journal mode and busy timeout for this connection.
 * @returns the open handle with pragmas, layout and a `bm25_users` row ensured.
 */
export async function openBm25Database(
  path: string,
  options: { readonly journalMode?: Bm25JournalMode; readonly busyTimeoutMs?: number } = {},
): Promise<DatabaseSync> {
  const actual = path === ':memory:' ? path : resolve(path)
  if (actual !== ':memory:') {
    await mkdir(dirname(actual), { recursive: true, mode: 0o700 })
    await createDatabaseFile(actual)
  }
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(actual)
  try {
    configureDatabase(db, actual, options.journalMode ?? 'wal', options.busyTimeoutMs ?? 5_000)
    return db
  } catch (error: unknown) {
    db.close()
    throw error
  }
}

function configureDatabase(db: DatabaseSync, path: string, journalMode: Bm25JournalMode, busyTimeoutMs: number): void {
  db.exec('PRAGMA foreign_keys = ON')
  // The validated union is safe to interpolate into a non-bindable PRAGMA.
  db.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`)
  db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`)
  const { application_id: applicationId } = db.prepare('PRAGMA application_id').get() as { application_id: number }
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  const userTables = listUserTables(db)
  if (applicationId !== 0 && applicationId !== BM25_APPLICATION_ID) {
    throw new Bm25StoreError(
      `BM25 database at "${path}" belongs to another application (id ${applicationId})`,
      'identity-mismatch',
    )
  }
  if (applicationId === 0 && userTables.length > 0) {
    throw new Bm25StoreError(
      `BM25 database at "${path}" is not an empty or recognized index: ${userTables.join(', ')}`,
      'identity-mismatch',
    )
  }
  if (applicationId === BM25_APPLICATION_ID) {
    const unknown = userTables.filter(name => !USER_TABLES.has(name))
    if (unknown.length > 0) {
      throw new Bm25StoreError(
        `BM25 database at "${path}" has unrecognized tables: ${unknown.join(', ')}`,
        'identity-mismatch',
      )
    }
    if (version !== 0 && version !== BM25_SCHEMA_VERSION) {
      throw new Bm25StoreError(
        `BM25 database at "${path}" has schema version ${version}, incompatible with this build (${BM25_SCHEMA_VERSION})`,
        'schema-mismatch',
      )
    }
  }
  db.exec(`PRAGMA application_id = ${BM25_APPLICATION_ID}`)
  ensureSchema(db)
  if (version === 0 || applicationId === 0) {
    // Stamp LAST: the stamp asserts the layout is complete, so a failure above
    // leaves the file unstamped and a re-open retries from scratch.
    const { user_version: after } = db.prepare('PRAGMA user_version').get() as { user_version: number }
    if (after !== 0 && after !== BM25_SCHEMA_VERSION) {
      throw new Bm25StoreError(`BM25 database at "${path}" changed version during open`, 'schema-version-drift')
    }
    db.exec(`PRAGMA user_version = ${BM25_SCHEMA_VERSION}`)
  }
}

function listUserTables(db: DatabaseSync): string[] {
  const rows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
  ).all() as Array<{ name: string }>
  return rows.map(row => row.name)
}

/**
 * Create every BM25 table and index. Idempotent; the caller validates the
 * database identity before this runs.
 * @param db - handle owned by the caller.
 */
export function ensureSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bm25_users (
      user_id               TEXT PRIMARY KEY,
      algorithm_version     TEXT NOT NULL,
      unicode_version       TEXT NOT NULL,
      regex_version         TEXT NOT NULL,
      snapshot_version      INTEGER NOT NULL DEFAULT 0 CHECK (snapshot_version >= 0),
      last_write_id         TEXT,
      last_attempt_id       TEXT,
      last_checkpoint       TEXT
    ) STRICT
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS bm25_corpus (
      user_id           TEXT NOT NULL REFERENCES bm25_users(user_id),
      scope             TEXT NOT NULL,
      algorithm_version TEXT NOT NULL,
      document_count    INTEGER NOT NULL DEFAULT 0 CHECK (document_count >= 0),
      total_len_2       INTEGER NOT NULL DEFAULT 0 CHECK (total_len_2 >= 0),
      total_len_3       INTEGER NOT NULL DEFAULT 0 CHECK (total_len_3 >= 0),
      total_len_4       INTEGER NOT NULL DEFAULT 0 CHECK (total_len_4 >= 0),
      total_len_5       INTEGER NOT NULL DEFAULT 0 CHECK (total_len_5 >= 0),
      total_len_6       INTEGER NOT NULL DEFAULT 0 CHECK (total_len_6 >= 0),
      total_len_7       INTEGER NOT NULL DEFAULT 0 CHECK (total_len_7 >= 0),
      total_len_8       INTEGER NOT NULL DEFAULT 0 CHECK (total_len_8 >= 0),
      PRIMARY KEY (user_id, scope, algorithm_version)
    ) STRICT
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS bm25_documents (
      user_id           TEXT NOT NULL REFERENCES bm25_users(user_id),
      scope             TEXT NOT NULL,
      algorithm_version TEXT NOT NULL,
      record_id         TEXT NOT NULL,
      revision          INTEGER NOT NULL CHECK (revision >= 1),
      kind              TEXT NOT NULL,
      status            TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'deactivated')),
      dedup_key         TEXT NOT NULL,
      write_id          TEXT NOT NULL,
      attempt_id        TEXT NOT NULL,
      origin            TEXT NOT NULL,
      complete          INTEGER NOT NULL CHECK (complete IN (0, 1)),
      unexamined_json   TEXT NOT NULL,
      len_2             INTEGER NOT NULL DEFAULT 0 CHECK (len_2 >= 0),
      len_3             INTEGER NOT NULL DEFAULT 0 CHECK (len_3 >= 0),
      len_4             INTEGER NOT NULL DEFAULT 0 CHECK (len_4 >= 0),
      len_5             INTEGER NOT NULL DEFAULT 0 CHECK (len_5 >= 0),
      len_6             INTEGER NOT NULL DEFAULT 0 CHECK (len_6 >= 0),
      len_7             INTEGER NOT NULL DEFAULT 0 CHECK (len_7 >= 0),
      len_8             INTEGER NOT NULL DEFAULT 0 CHECK (len_8 >= 0),
      supersedes        TEXT,
      created_at        INTEGER NOT NULL,
      UNIQUE (user_id, record_id, revision)
    ) STRICT
  `)
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS bm25_documents_active_dedup
      ON bm25_documents (user_id, scope, dedup_key) WHERE status = 'active'
  `)
  db.exec(`
    CREATE INDEX IF NOT EXISTS bm25_documents_active
      ON bm25_documents (user_id, scope, algorithm_version, status)
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS bm25_postings (
      user_id           TEXT NOT NULL REFERENCES bm25_users(user_id),
      scope             TEXT NOT NULL,
      algorithm_version TEXT NOT NULL,
      window_order      INTEGER NOT NULL CHECK (window_order BETWEEN 2 AND 8),
      term              TEXT NOT NULL,
      record_id         TEXT NOT NULL,
      revision          INTEGER NOT NULL CHECK (revision >= 1),
      tf                INTEGER NOT NULL CHECK (tf >= 1),
      spans_json        TEXT NOT NULL,
      PRIMARY KEY (user_id, scope, algorithm_version, window_order, term, record_id, revision)
    ) STRICT
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS bm25_doc_freq (
      user_id           TEXT NOT NULL REFERENCES bm25_users(user_id),
      scope             TEXT NOT NULL,
      algorithm_version TEXT NOT NULL,
      window_order      INTEGER NOT NULL CHECK (window_order BETWEEN 2 AND 8),
      term              TEXT NOT NULL,
      document_count    INTEGER NOT NULL DEFAULT 0 CHECK (document_count >= 0),
      PRIMARY KEY (user_id, scope, algorithm_version, window_order, term)
    ) STRICT
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS bm25_checkpoints (
      user_id       TEXT NOT NULL REFERENCES bm25_users(user_id),
      checkpoint_id TEXT NOT NULL,
      write_id      TEXT NOT NULL,
      attempt_id    TEXT NOT NULL,
      dedup_key     TEXT NOT NULL,
      record_id     TEXT NOT NULL,
      revision      INTEGER NOT NULL,
      status        TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'failed')),
      source_seq    INTEGER NOT NULL,
      payload_json  TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      PRIMARY KEY (user_id, checkpoint_id)
    ) STRICT
  `)
  db.exec(`
    CREATE INDEX IF NOT EXISTS bm25_checkpoints_pending
      ON bm25_checkpoints (user_id, status, source_seq)
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS bm25_sources (
      user_id           TEXT NOT NULL REFERENCES bm25_users(user_id),
      scope             TEXT NOT NULL,
      record_id         TEXT NOT NULL,
      revision          INTEGER NOT NULL CHECK (revision >= 1),
      ordinal           INTEGER NOT NULL CHECK (ordinal >= 0),
      session_id        TEXT NOT NULL,
      event_seq         INTEGER NOT NULL,
      time              INTEGER NOT NULL,
      turn              INTEGER,
      step              INTEGER,
      root_session_id   TEXT,
      partition         TEXT,
      PRIMARY KEY (user_id, record_id, revision, ordinal)
    ) STRICT
  `)
  db.exec(`
    CREATE INDEX IF NOT EXISTS bm25_sources_identity
      ON bm25_sources (user_id, session_id, event_seq)
  `)
  db.exec(`
    CREATE INDEX IF NOT EXISTS bm25_sources_scope_time
      ON bm25_sources (user_id, scope, time)
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS bm25_tags (
      user_id       TEXT NOT NULL REFERENCES bm25_users(user_id),
      scope         TEXT NOT NULL,
      record_id     TEXT NOT NULL,
      revision      INTEGER NOT NULL CHECK (revision >= 1),
      taxonomy_hash TEXT NOT NULL,
      taxonomy_version TEXT NOT NULL,
      tags_json     TEXT NOT NULL,
      complete      INTEGER NOT NULL CHECK (complete IN (0, 1)),
      PRIMARY KEY (user_id, record_id, revision)
    ) STRICT
  `)
  db.exec(`
    CREATE INDEX IF NOT EXISTS bm25_tags_taxonomy
      ON bm25_tags (user_id, scope, taxonomy_hash)
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS bm25_recall_traces (
      user_id         TEXT NOT NULL REFERENCES bm25_users(user_id),
      recall_id       TEXT NOT NULL,
      session_id      TEXT NOT NULL,
      snapshot_version INTEGER NOT NULL CHECK (snapshot_version >= 0),
      payload_json    TEXT NOT NULL,
      created_at      INTEGER NOT NULL,
      PRIMARY KEY (user_id, recall_id)
    ) STRICT
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS bm25_recovery_runs (
      user_id         TEXT NOT NULL REFERENCES bm25_users(user_id),
      manifest_sha256 TEXT NOT NULL,
      coverage_json   TEXT NOT NULL,
      created_at      INTEGER NOT NULL,
      PRIMARY KEY (user_id)
    ) STRICT
  `)
}

/**
 * Read or initialize the identity row for one user partition.
 * @param db - open BM25 handle.
 * @param userPartition - authorized BM25 statistics boundary.
 * @param algorithm - versions that must match every later write and query.
 * @returns the current identity row.
 */
export function ensureUser(
  db: DatabaseSync,
  userPartition: string,
  algorithm: { readonly algorithmVersion: string; readonly unicodeVersion: string; readonly regexVersion: string },
): { snapshotVersion: number; lastWriteId?: string; lastAttemptId?: string; lastCheckpoint?: string } {
  db.prepare(`
    INSERT INTO bm25_users (user_id, algorithm_version, unicode_version, regex_version)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO NOTHING
  `).run(userPartition, algorithm.algorithmVersion, algorithm.unicodeVersion, algorithm.regexVersion)
  const row = db.prepare(`
    SELECT algorithm_version, unicode_version, regex_version, snapshot_version,
           last_write_id, last_attempt_id, last_checkpoint
    FROM bm25_users WHERE user_id = ?
  `).get(userPartition) as {
    algorithm_version: string
    unicode_version: string
    regex_version: string
    snapshot_version: number
    last_write_id: string | null
    last_attempt_id: string | null
    last_checkpoint: string | null
  }
  if (row.algorithm_version !== algorithm.algorithmVersion
    || row.unicode_version !== algorithm.unicodeVersion
    || row.regex_version !== algorithm.regexVersion) {
    throw new Bm25StoreError(
      `BM25 user "${userPartition}" was written with algorithm ${row.algorithm_version}/${row.unicode_version}/${row.regex_version},`
      + ` not ${algorithm.algorithmVersion}/${algorithm.unicodeVersion}/${algorithm.regexVersion}`,
      'version-mismatch',
    )
  }
  return {
    snapshotVersion: row.snapshot_version,
    ...(row.last_write_id === null ? {} : { lastWriteId: row.last_write_id }),
    ...(row.last_attempt_id === null ? {} : { lastAttemptId: row.last_attempt_id }),
    ...(row.last_checkpoint === null ? {} : { lastCheckpoint: row.last_checkpoint }),
  }
}
