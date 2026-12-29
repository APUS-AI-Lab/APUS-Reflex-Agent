/**
 * Per-user transactional store for the Continuum hybrid-recall BM25 index.
 *
 * Every write for one `userPartition` is serialized behind that user's queue and
 * applied inside one `BEGIN IMMEDIATE` transaction, so a failure in any of the
 * seven window routes publishes no partial snapshot. The store receives
 * already-tokenized {@link DocumentContribution} values; it never tokenizes,
 * never computes IDF, and never stores record bodies.
 * @module @deepseek-ai/dsh-continuum/bm25-store
 */
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { MemoryTagProjection, DocumentContribution, HistoryIndexBase, IndexSource, IndexWrite, RecordKey, WindowOrder } from './bm25-types.ts'
import { assertHistoryUnchanged, assertPrivateDelta, attachHistoryIndex } from './bm25-overlay.ts'
import type { MemoryId } from './records.ts'
import { Bm25StoreError, ensureUser, openBm25Database, type Bm25JournalMode } from './bm25-schema.ts'

/** One version triple reported by the Python normalizer. */
export interface Bm25AlgorithmVersions {
  readonly algorithmVersion: string
  readonly unicodeVersion: string
  readonly regexVersion: string
}

/** One committed index write and the snapshot version that resulted from it. */
export interface Bm25WriteResult {
  readonly recordId: MemoryId
  readonly revision: number
  readonly snapshotVersion: number
  readonly deduplicated: boolean
}

/** Bounded queue and connection settings owned by the deployment. */
export interface Bm25StoreOptions {
  /** Offload snapshot, candidate source and tag queries to one ordered read-only connection. */
  readonly threadedReads?: boolean
  /** Private stores may read a host-authorized immutable prefix alongside the delta. */
  readonly historyBase?: HistoryIndexBase
  readonly userPartition: string
  readonly algorithm: Bm25AlgorithmVersions
  readonly path: string
  readonly journalMode?: Bm25JournalMode
  readonly busyTimeoutMs?: number
  /** Soft time budget per transaction between independent writes. Omit to keep direct callers' original batching. */
  readonly writeSliceMs?: number
  /** Maximum accepted-but-unfinished writes per user; excess rejects with `queue-saturated`. */
  readonly maxPendingWrites?: number
  /** Maximum SQL terms per `IN (...)` block; keeps statements under SQLite's variable limit. */
  readonly maxQueryTermsPerStatement?: number
  /** Maximum wait for a locked database before reporting `busy-timeout`. */
  readonly lockWaitMs?: number
}

/**
 * Read committed algorithm versions for one user without requiring a new contribution.
 * @param path - derived SQLite file to open read-only for identity lookup.
 * @param userPartition - trusted user partition whose versions are requested.
 * @returns the committed algorithm, Unicode and regex versions.
 */
export async function readBm25AlgorithmVersions(path: string, userPartition: string): Promise<Bm25AlgorithmVersions> {
  const db = await openBm25Database(path)
  try {
    const row = db.prepare(`
      SELECT algorithm_version, unicode_version, regex_version FROM bm25_users WHERE user_id = ?
    `).get(userPartition) as { algorithm_version: string; unicode_version: string; regex_version: string } | undefined
    if (row === undefined) throw new Bm25StoreError(`BM25 user "${userPartition}" has no committed algorithm versions`, 'not-found')
    return {
      algorithmVersion: row.algorithm_version,
      unicodeVersion: row.unicode_version,
      regexVersion: row.regex_version,
    }
  } finally {
    db.close()
  }
}

/** Durable per-user state used by recovery and by readback after an unknown commit. */
export interface Bm25UserState {
  readonly snapshotVersion: number
  readonly lastWriteId?: string
  readonly lastAttemptId?: string
  readonly lastCheckpoint?: string
}

/** One document row as read back from the store. */
export interface Bm25StoredDocument {
  readonly key: RecordKey
  readonly scope: string
  readonly kind: string
  readonly status: 'active' | 'superseded' | 'deactivated'
  readonly dedupKey: string
  readonly complete: boolean
}

/** Corpus statistics for one scope and window. */
export interface Bm25CorpusRow {
  readonly scope: string
  readonly order: WindowOrder
  readonly documentCount: number
  readonly totalLength: number
}

/** One active posting for a term and window. */
export interface Bm25PostingRow {
  readonly key: RecordKey
  readonly scope: string
  readonly order: WindowOrder
  readonly term: string
  readonly tf: number
  readonly spans: readonly { readonly start: number; readonly end: number }[]
}

/** Result of reading back a possibly-unknown write. */
export interface Bm25Readback {
  readonly record: Bm25StoredDocument
  readonly attemptId: string
  readonly writeId: string
}

/** One durable source reference attached to an active record revision. */
export interface Bm25StoredSource extends IndexSource {
  readonly key: RecordKey
  readonly scope: string
}

/** Snapshot read for the authorized scopes. */
export interface Bm25Snapshot {
  readonly snapshotVersion: number
  readonly documents: readonly Bm25StoredDocument[]
  readonly corpus: readonly Bm25CorpusRow[]
  readonly postings: readonly Bm25PostingRow[]
  readonly sources: readonly Bm25StoredSource[]
  readonly tags: readonly MemoryTagProjection[]
}

/** One hybrid recall's derived diagnostics; no Session format extension is required. */
export interface Bm25RecallTrace {
  readonly recallId: string
  readonly sessionId: IndexSource['sessionId']
  readonly snapshotVersion: number
  readonly payloadJson: string
  readonly createdAt: number
}

/** Input for one durable recall trace; the store supplies its commit time. */
export type Bm25RecallTraceInput = Omit<Bm25RecallTrace, 'createdAt'>

/** Minimal query metadata; does not load documents, postings, sources or labels. */
export interface Bm25QueryState {
  readonly snapshotVersion: number
  readonly activeRecords: number
}

/** Selected taxonomy used to find the tags of new L1 candidates without scanning unrelated labels. */
export interface Bm25TagQuery {
  readonly taxonomy: { readonly version: string; readonly sha256: string }
  readonly tags: readonly string[]
  /** Maximum selected-category rows read before merging exact candidate tags. */
  readonly limit: number
}

type DocumentStatus = Bm25StoredDocument['status']

interface Clock {
  readonly now: () => number
}

type ScopedState = Bm25QueryState & { scopeFingerprint: string }
type ReaderQuery =
  | { kind: 'snapshot'; scopes: readonly string[] }
  | { kind: 'sources'; scopes: readonly string[]; keys: readonly RecordKey[] }
  | { kind: 'tags'; scopes: readonly string[]; keys: readonly RecordKey[]; selected: Bm25TagQuery | undefined }
interface ReaderResults {
  snapshot: ScopedState
  sources: readonly Bm25StoredSource[]
  tags: readonly MemoryTagProjection[]
}

interface QueuedWrite {
  readonly document?: RecordKey
  readonly tag?: RecordKey
  run(): void
  commit(): void
  abort(error: unknown): void
}

/** Transaction errors after which the batch must be rolled back instead of continuing. */
const fatalTransactionErrors = new WeakSet<Error>()

function fatalTransactionError(cause: unknown): Bm25StoreError {
  const error = new Bm25StoreError(
    'BM25 write batch could not isolate a savepoint and was rolled back',
    'corrupt',
    { cause },
  )
  fatalTransactionErrors.add(error)
  return error
}

/**
 * Index store for one user partition.
 *
 * One instance owns one database handle and one per-user write queue. Opening is
 * lazy; call {@link open} at a lifecycle boundary to surface identity and
 * version failures before the first write.
 */
export class ContinuumMemoryIndexStore {
  private readonly options: Required<Omit<Bm25StoreOptions, 'historyBase'>> & Pick<Bm25StoreOptions, 'historyBase'>
  private readonly delta: 'main.' | ''
  private historyIdentity?: string
  private readonly clock: Clock
  private db: DatabaseSync | undefined
  private readonly termWrites = new Map<number, { postings: StatementSync; frequencies: StatementSync }>()
  private tail: Promise<void> = Promise.resolve()
  private collecting?: QueuedWrite[] | undefined
  private batchDepth = 0
  private snapshotWorker: Worker | undefined
  private scopedCache: { dataVersion: number; version: number; scopes: string; value: ScopedState } | undefined
  private sequenceTail: number | undefined
  private readonly stateReads = new Map<string, Promise<Bm25QueryState>>()
  private savepointCounter = 0
  private pending = 0
  private closing: Promise<void> | undefined
  private accepting = true
  private closed = false

  /**
   * @param options - user partition, algorithms, file path and bounded settings.
   * @param clock - wall clock used for checkpoints; defaults to `Date.now`.
   */
  constructor(options: Bm25StoreOptions, clock?: Clock) {
    this.delta = options.historyBase ? 'main.' : ''
    this.options = {
      path: options.path,
      threadedReads: options.threadedReads ?? false,
      ...(options.historyBase ? { historyBase: structuredClone(options.historyBase) } : {}),
      userPartition: options.userPartition,
      algorithm: { algorithmVersion: options.algorithm.algorithmVersion, unicodeVersion: options.algorithm.unicodeVersion,
        regexVersion: options.algorithm.regexVersion },
      journalMode: options.journalMode ?? 'wal',
      writeSliceMs: options.writeSliceMs ?? 0,
      busyTimeoutMs: options.busyTimeoutMs ?? 5_000,
      maxPendingWrites: options.maxPendingWrites ?? 256,
      maxQueryTermsPerStatement: options.maxQueryTermsPerStatement ?? 500,
      lockWaitMs: options.lockWaitMs ?? 5_000,
    }
    if (this.options.maxPendingWrites < 1) throw new RangeError('maxPendingWrites must be at least 1')
    if (this.options.maxQueryTermsPerStatement < 1) throw new RangeError('maxQueryTermsPerStatement must be at least 1')
    this.clock = clock ?? { now: () => Date.now() }
  }

  /** Algorithm version all rows in this store must carry. */
  get algorithmVersion(): string {
    return this.options.algorithm.algorithmVersion
  }

  /** Actual derived file, which may be the independent recovery target. */
  get path(): string {
    return this.options.path
  }

  /** User partition this store owns. */
  get userPartition(): string {
    return this.options.userPartition
  }

  /** Open the database and validate the user identity; idempotent while open.
   * @returns the user's durable snapshot state after the database is open.
   */
  async open(): Promise<Bm25UserState> {
    if (this.closed) throw closedError()
    if (this.db !== undefined) return this.readUserState()
    if (this.options.historyBase) await assertPrivateDelta(this.options.path, this.options.historyBase)
    const db = await openBm25Database(this.options.path, {
      journalMode: this.options.journalMode,
      busyTimeoutMs: this.options.busyTimeoutMs,
    })
    try {
      let state: Bm25UserState
      db.exec('BEGIN IMMEDIATE')
      try {
        state = ensureUser(db, this.options.userPartition, this.options.algorithm)
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      if (this.options.historyBase) {
        this.historyIdentity = await attachHistoryIndex(db, this.options.historyBase, this.options.userPartition)
      }
      this.db = db
      return state
    } catch (error) {
      db.close()
      throw error
    }
  }

  /**
   * Accept one create write. The promise resolves after the transaction commits;
   * concurrent callers for the same user run one at a time in enqueue order.
   * @param write - record identity, attribution and durable sources.
   * @param contribution - seven-window postings produced by the Python worker.
   * @param verify - Recheck the authorized revision under the write lock. When supplied, verify the body digest and
   *   source rows before commit, filling missing source positions once without changing postings or counts.
   * @returns the committed record key and resulting snapshot version.
   */
  enqueue(write: IndexWrite, contribution: DocumentContribution, verify?: () => boolean): Promise<Bm25WriteResult> {
    return this.schedule(() => {
      requireCurrent(verify)
      if (!contribution.complete) return this.rejectIncomplete(write, contribution)
      return this.applyCreate(write, contribution, verify)
    }, { document: { recordId: write.record.id, revision: write.record.revision } })
  }

  /**
   * Apply a lifecycle transition (supersede or deactivate) by first removing the
   * previous revision's contribution and then applying the new state.
   * @param write - the new record revision with its sources.
   * @param contribution - new revision's postings; omit for deactivation.
   * @param previous - exact prior key whose contribution must be deducted.
   * @returns the committed record key and resulting snapshot version.
   */
  transition(
    write: IndexWrite,
    contribution: DocumentContribution | undefined,
    previous: RecordKey,
  ): Promise<Bm25WriteResult> {
    if (contribution?.complete === false) return this.schedule(() => this.rejectIncomplete(write, contribution))
    return this.schedule(() => this.applyTransition(write, contribution, previous))
  }

  /**
   * Replace one record revision's label projection in a single transaction.
   * @param projection - same-taxonomy labels for the exact record revision.
   * @param verify - Recheck the authorized revision under lock and require exact label readback before commit.
   * @returns the resulting snapshot version and publication signal.
   */
  applyTags(projection: MemoryTagProjection, verify?: () => boolean): Promise<{ snapshotVersion: number }> {
    return this.schedule(() => this.writeTags(projection, verify), { tag: projection.key })
  }

  /**
   * Read the whole active snapshot for authorized scopes.
   * @param scopes - authorized scopes; an empty list returns no rows.
   * @returns documents, corpus statistics and postings under one version.
   */
  readSnapshot(scopes: readonly string[]): Promise<Bm25Snapshot> {
    return this.read(db => this.snapshotRows(db, scopes))
  }

  /**
   * Read only the committed version and authorized active-document count.
   * @param scopes - exact scopes the caller is authorized to read.
   * @returns the current snapshot version and active-record count, without corpus rows.
   */
  readQueryState(scopes: readonly string[]): Promise<Bm25QueryState> {
    const key = JSON.stringify(scopes)
    const pending = this.stateReads.get(key)
    if (pending) return pending
    const result = this.read((db) => {
      const rows = selectChunked<{ count: number }>(db, scopes, this.options.maxQueryTermsPerStatement, chunk => `
        SELECT COALESCE(SUM(document_count), 0) AS count FROM bm25_corpus
        WHERE user_id = ? AND algorithm_version = ? AND scope IN (${chunk.placeholders})
      `, [this.options.userPartition, this.options.algorithm.algorithmVersion])
      return {
        snapshotVersion: this.readUserState().snapshotVersion,
        activeRecords: rows.reduce((total, row) => total + row.count, 0),
      }
    }).finally(() => {
      if (this.stateReads.get(key) === result) this.stateReads.delete(key)
    })
    this.stateReads.set(key, result)
    return result
  }

  /** Pin active revisions, source coordinates and labels in one SQLite read transaction.
   * @param scopes - The authorized scopes, including any empty ones.
   * @returns A global trace anchor and the identity of the scoped ranking input.
   */
  readScopedQueryState(scopes: readonly string[]): Promise<Bm25QueryState & { scopeFingerprint: string }> {
    const ordered = [...new Set(scopes)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    if (this.options.threadedReads) return this.offloadRead({ kind: 'snapshot', scopes: ordered })
    return this.read((db) => {
      const { snapshotVersion } = this.readUserState()
      const dataVersion = Number(db.prepare('PRAGMA data_version').get()?.['data_version'])
      const key = JSON.stringify(ordered)
      const cached = this.scopedCache
      if (cached && cached.dataVersion === dataVersion && cached.version === snapshotVersion && cached.scopes === key) return cached.value
      const user = this.options.userPartition
      const algorithm = this.options.algorithm.algorithmVersion
      const hash = createHash('sha256')
      // Match the worker's compact JSON lines. Revisions own immutable postings; repairs and tag changes do not change revision.
      hash.update(JSON.stringify([user, algorithm]) + '\n')
      const rows = db.prepare(`
        SELECT d.record_id, d.revision, d.dedup_key, d.kind, d.origin, d.created_at, d.complete, d.supersedes,
               s.ordinal, s.session_id, s.event_seq, s.time, s.turn, s.step, s.root_session_id, s.partition,
               t.taxonomy_hash, t.taxonomy_version, t.tags_json, t.complete AS tag_complete
        FROM bm25_documents d
        LEFT JOIN bm25_sources s ON s.user_id=d.user_id AND s.record_id=d.record_id AND s.revision=d.revision AND s.scope=d.scope
        LEFT JOIN bm25_tags t ON t.user_id=d.user_id AND t.record_id=d.record_id AND t.revision=d.revision AND t.scope=d.scope
        WHERE d.user_id=? AND d.algorithm_version=? AND d.scope=? AND d.status='active'
        -- Unary + keeps the binary sort but avoids walking the user-wide record index for ordering.
        ORDER BY +d.record_id COLLATE BINARY, d.revision, s.ordinal
      `)
      let activeRecords = 0
      for (const scope of ordered) {
        hash.update(JSON.stringify([scope]) + '\n')
        let previous: string | undefined
        for (const row of rows.iterate(user, algorithm, scope)) {
          const key = JSON.stringify([row['record_id'], row['revision']])
          if (key !== previous) activeRecords++
          previous = key
          hash.update(JSON.stringify(Object.values(row)) + '\n')
        }
      }
      const value = Object.freeze({ snapshotVersion, activeRecords, scopeFingerprint: hash.digest('hex') })
      this.scopedCache = { dataVersion, version: snapshotVersion, scopes: key, value }
      return value
    })
  }

  private offloadRead<Q extends ReaderQuery>(query: Q): Promise<ReaderResults[Q['kind']]> {
    type Result = ReaderResults[Q['kind']]
    if (!this.accepting || this.closed) return Promise.reject(closedError())
    if (this.pending >= this.options.maxPendingWrites) return Promise.reject(new Bm25StoreError('Snapshot queue full', 'queue-saturated'))
    this.pending++
    this.collecting = undefined
    const run = async () => {
      await this.ensureOpen()
      if (this.closed) throw closedError()
      if (!this.snapshotWorker) {
        const url = import.meta.url
        const loader = url.endsWith('.ts')
          ? `import { register } from ${JSON.stringify(pathToFileURL(createRequire(url).resolve('tsx/esm/api')).href)}; register();` : ''
        const source = `${loader} await import(${JSON.stringify(url)})`
        const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`), {
          execArgv: [], workerData: {
            continuumSnapshot: true, options: { ...this.options, threadedReads: false }, historyIdentity: this.historyIdentity,
          },
        })
        worker.on('exit', () => { if (this.snapshotWorker === worker) this.snapshotWorker = undefined })
        this.snapshotWorker = worker
      }
      const worker = this.snapshotWorker
      return new Promise<Result>((resolve, reject) => {
        const cleanup = () => {
          worker.off('message', receive)
          worker.off('error', fail)
          worker.off('exit', exited)
          clearTimeout(timer)
        }
        const fail = (error: Error) => {
          cleanup()
          if (this.snapshotWorker === worker) this.snapshotWorker = undefined
          void worker.terminate()
          reject(error)
        }
        const exited = () => { fail(new Error('Snapshot reader exited before returning its result')) }
        const receive = (state: Result | Error) => {
          cleanup()
          if (state instanceof Error) reject(state)
          else resolve(state)
        }
        const timer = setTimeout(() => { fail(new Error('Snapshot read exceeded its deadline')) }, this.options.busyTimeoutMs || 5000)
        worker.once('message', receive).once('error', fail).once('exit', exited)
        try {
          worker.postMessage(query)
        } catch (error) {
          cleanup()
          reject(error instanceof Error ? error : new Error('Cannot send index query', { cause: error }))
        }
      })
    }
    const result = this.tail.then(run, run)
    this.tail = result.then(() => undefined, () => undefined)
    return result.finally(() => { this.pending-- })
  }

  /** Open only the read side in the store's dedicated worker. The parent serializes requests. */
  static async serveSnapshotReader(): Promise<void> {
    const port = parentPort
    if (isMainThread || !port) throw new Error('Snapshot reads require an index worker')
    const { options, historyIdentity } = workerData as { options: Bm25StoreOptions; historyIdentity?: string }
    const store = new ContinuumMemoryIndexStore(options)
    const { DatabaseSync } = await import('node:sqlite')
    store.db = new DatabaseSync(options.path, { readOnly: true })
    if (options.historyBase) {
      store.historyIdentity = await attachHistoryIndex(store.db, options.historyBase, options.userPartition, historyIdentity)
    }
    port.on('message', (query: ReaderQuery) => {
      const result = query.kind === 'snapshot' ? store.readScopedQueryState(query.scopes)
        : query.kind === 'sources' ? store.readSources(query.scopes, query.keys)
          : store.readTags(query.scopes, query.keys, query.selected)
      void result.then((state) => { port.postMessage(state) }, (error: unknown) => {
        port.postMessage(error instanceof Error ? error : new Error('Index read failed'))
      })
    })
  }

  /** Check the original read without accepting a rollback or an unrelated scope set.
   * @param scopes - Current authorized scopes.
   * @param pinned - Metadata returned by readScopedQueryState.
   * @returns Whether these scopes still describe the same ranking input.
   */
  async isQueryCurrent(scopes: readonly string[], pinned: { snapshotVersion: number; scopeFingerprint: string }): Promise<boolean> {
    const now = await this.readScopedQueryState(scopes)
    return now.snapshotVersion >= pinned.snapshotVersion && now.scopeFingerprint === pinned.scopeFingerprint
  }

  /**
   * Read sources only for exact candidate revisions in the authorized scopes.
   * @param scopes - exact scopes the caller is authorized to read.
   * @param keys - recordId and revision pairs selected by the current recall.
   * @returns source rows belonging only to those active candidate revisions.
   */
  readSources(scopes: readonly string[], keys: readonly RecordKey[]): Promise<readonly Bm25StoredSource[]> {
    if (scopes.length === 0 || keys.length === 0) return Promise.resolve([])
    if (this.options.threadedReads) return this.offloadRead({ kind: 'sources', scopes, keys })
    return this.read(db => this.sourceRows(db, scopes, keys))
  }

  private sourceRows(
    db: DatabaseSync, scopes: readonly string[], keys: readonly RecordKey[],
  ): readonly Bm25StoredSource[] {
    const rows = selectChunked<{
      record_id: string
      revision: number
      scope: string
      session_id: string
      event_seq: number
      time: number
      turn: number | null
      step: number | null
      root_session_id: string | null
      partition: string | null
    }>(db, scopes, this.options.maxQueryTermsPerStatement, chunk => `
      SELECT s.record_id, s.revision, s.scope, s.session_id, s.event_seq, s.time, s.turn, s.step, s.root_session_id, s.partition
      FROM (SELECT DISTINCT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS rev FROM json_each(?)) requested
      CROSS JOIN bm25_sources s ON s.record_id = requested.id AND s.revision = requested.rev
      CROSS JOIN bm25_documents d ON d.user_id = s.user_id AND d.scope = s.scope
        AND d.record_id = s.record_id AND d.revision = s.revision
      WHERE s.user_id = ? AND d.algorithm_version = ? AND d.status = 'active' AND s.scope IN (${chunk.placeholders})
      ORDER BY s.record_id, s.revision, s.ordinal
    `, [JSON.stringify(keys.map(key => [key.recordId, key.revision])), this.options.userPartition, this.options.algorithm.algorithmVersion])
    return rows.map(row => ({
      key: { recordId: row.record_id as MemoryId, revision: row.revision }, scope: row.scope,
      sessionId: row.session_id as IndexSource['sessionId'], eventSeq: row.event_seq as IndexSource['eventSeq'], time: row.time,
      ...(row.turn === null ? {} : { turn: row.turn }), ...(row.step === null ? {} : { step: row.step }),
      ...(row.root_session_id === null ? {} : { rootSessionId: row.root_session_id as IndexSource['sessionId'] }),
      ...(row.partition === null ? {} : { partition: row.partition }),
    }))
  }

  /**
   * Read tags for current candidates and selected L1 categories, never the whole user corpus.
   * @param scopes - exact scopes the caller is authorized to read.
   * @param keys - exact candidate revisions whose existing tags are needed.
   * @param selected - optional selected taxonomy, tag ids and the L1 read limit.
   * @returns current label projections for the requested candidates and bounded category hits.
   */
  readTags(scopes: readonly string[], keys: readonly RecordKey[], selected?: Bm25TagQuery): Promise<readonly MemoryTagProjection[]> {
    if (scopes.length === 0 || (keys.length === 0 && (selected === undefined || selected.tags.length === 0))) return Promise.resolve([])
    if (this.options.threadedReads) return this.offloadRead({ kind: 'tags', scopes, keys, selected })
    return this.read(db => this.tagRows(db, scopes, keys, selected))
  }

  private tagRows(
    db: DatabaseSync, scopes: readonly string[], keys: readonly RecordKey[], selected?: Bm25TagQuery,
  ): readonly MemoryTagProjection[] {
    type TagRow = {
      record_id: string
      revision: number
      scope: string
      taxonomy_hash: string
      taxonomy_version: string
      tags_json: string
      complete: number
    }
    const rows: TagRow[] = []
    if (keys.length > 0) {
      rows.push(...selectChunked<TagRow>(db, scopes, this.options.maxQueryTermsPerStatement, chunk => `
        SELECT t.record_id, t.revision, t.scope, t.taxonomy_hash, t.taxonomy_version, t.tags_json, t.complete
        FROM (SELECT DISTINCT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS rev FROM json_each(?)) requested
        CROSS JOIN bm25_tags t ON t.record_id = requested.id AND t.revision = requested.rev
        CROSS JOIN bm25_documents d ON d.user_id = t.user_id AND d.scope = t.scope AND d.record_id = t.record_id AND d.revision = t.revision
        WHERE t.user_id = ? AND d.algorithm_version = ? AND d.status = 'active'
          AND t.scope IN (${chunk.placeholders})
      `, [JSON.stringify(keys.map(key => [key.recordId, key.revision])),
        this.options.userPartition, this.options.algorithm.algorithmVersion]))
    }
    if (selected !== undefined && selected.tags.length > 0) {
      rows.push(...selectChunked<TagRow>(db, scopes, this.options.maxQueryTermsPerStatement, chunk => `
        SELECT t.record_id, t.revision, t.scope, t.taxonomy_hash, t.taxonomy_version, t.tags_json, t.complete
        FROM bm25_tags t JOIN bm25_documents d
          ON d.user_id = t.user_id AND d.scope = t.scope AND d.record_id = t.record_id AND d.revision = t.revision
        WHERE t.user_id = ? AND d.algorithm_version = ? AND d.status = 'active'
          AND t.scope IN (${chunk.placeholders}) AND t.taxonomy_hash = ? AND t.taxonomy_version = ? AND EXISTS (
            SELECT 1 FROM json_each(t.tags_json) actual JOIN json_each(?) chosen ON chosen.value = actual.value
          )
        ORDER BY d.created_at DESC, t.record_id, t.revision LIMIT ?
      `, [this.options.userPartition, this.options.algorithm.algorithmVersion],
      [selected.taxonomy.sha256, selected.taxonomy.version, JSON.stringify(selected.tags), selected.limit]))
    }
    const unique = new Map<string, TagRow>()
    for (const row of rows) unique.set(JSON.stringify([row.record_id, row.revision]), row)
    return [...unique.values()].map(row => ({
      userPartition: this.options.userPartition, scope: row.scope,
      key: { recordId: row.record_id as MemoryId, revision: row.revision },
      taxonomy: { version: row.taxonomy_version, sha256: row.taxonomy_hash },
      tags: JSON.parse(row.tags_json) as string[], complete: row.complete === 1,
    }))
  }

  /**
   * Read active postings for the given terms, chunking beyond the variable limit.
   * @param scopes - authorized scopes.
   * @param terms - distinct query terms; the caller de-duplicates query N-grams.
   * @param order - one window order.
   * @returns matching postings.
   */
  readPostings(scopes: readonly string[], terms: readonly string[], order: WindowOrder): Promise<readonly Bm25PostingRow[]> {
    return this.read(db => this.postingRows(db, scopes, terms, order))
  }

  /**
   * Persist one recall diagnostic without changing the corpus snapshot version.
   * @param trace - user-local recall identity and bounded diagnostic payload.
   * @returns resolves after the diagnostic transaction commits.
   */
  recordRecall(trace: Bm25RecallTraceInput): Promise<void> {
    return this.schedule(() => {
      const db = this.requireDb()
      this.transact(db, () => {
        db.prepare(`
          INSERT INTO bm25_recall_traces (user_id, recall_id, session_id, snapshot_version, payload_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(this.options.userPartition, trace.recallId, trace.sessionId, trace.snapshotVersion,
          trace.payloadJson, this.clock.now())
      })
    })
  }

  /**
   * Read one recall only inside this store's user partition.
   * @param recallId - stable pre-step recall identifier.
   * @returns the stored diagnostic, or undefined when this user has no such recall.
   */
  readRecall(recallId: string): Promise<Bm25RecallTrace | undefined> {
    return this.read((db) => {
      const row = db.prepare(`
        SELECT recall_id, session_id, snapshot_version, payload_json, created_at
        FROM bm25_recall_traces WHERE user_id = ? AND recall_id = ?
      `).get(this.options.userPartition, recallId) as {
        recall_id: string
        session_id: IndexSource['sessionId']
        snapshot_version: number
        payload_json: string
        created_at: number
      } | undefined
      return row === undefined ? undefined : {
        recallId: row.recall_id, sessionId: row.session_id, snapshotVersion: row.snapshot_version,
        payloadJson: row.payload_json, createdAt: row.created_at,
      }
    })
  }

  /**
   * Distinguish a repeated attempt from an unknown commit. Never guesses: a
   * missing checkpoint or document reports `undefined`.
   * @param identities - any of writeId, attemptId or checkpoint id to look up.
   * @returns the stored document and its attribution, or `undefined`.
   */
  readback(identities: { writeId?: string; attemptId?: string; checkpointId?: string }): Promise<Bm25Readback | undefined> {
    return this.read(db => this.readbackRows(db, identities))
  }

  /**
   * Re-publish the durable snapshot version after checking that every document
   * row has its corpus statistics. Incompatible algorithm or schema refuses
   * instead of repairing.
   * @returns the verified snapshot version and the count of uncommitted checkpoints.
   */
  recover(): Promise<{ snapshotVersion: number; pending: number }> {
    return this.schedule(() => this.runRecover())
  }

  /**
   * Mark a fully verified recovery input and its exact source coverage.
   * @param manifestSha256 - digest of the deployment-approved manifest bytes.
   * @param coverageJson - exact Session/source ranges verified by the rebuild.
   * @returns resolves after the recovery marker commits; it does not bump the corpus snapshot.
   */
  markRecovery(manifestSha256: string, coverageJson: string): Promise<void> {
    return this.schedule(() => {
      const db = this.requireDb()
      this.transact(db, () => {
        db.prepare(`
          INSERT INTO bm25_recovery_runs (user_id, manifest_sha256, coverage_json, created_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET manifest_sha256 = excluded.manifest_sha256,
            coverage_json = excluded.coverage_json, created_at = excluded.created_at
        `).run(this.options.userPartition, manifestSha256, coverageJson, this.clock.now())
      })
    })
  }

  /**
   * Check that an existing target was fully built from this exact manifest.
   * @param manifestSha256 - digest of the manifest requested by this deployment.
   * @returns whether the target carries a settled marker for that same digest.
   */
  recoveryMatches(manifestSha256: string): Promise<boolean> {
    return this.read(db => db.prepare(
      'SELECT 1 FROM bm25_recovery_runs WHERE user_id = ? AND manifest_sha256 = ?',
    ).get(this.options.userPartition, manifestSha256) !== undefined)
  }

  /**
   * Stop accepting writes, wait for accepted work up to the closing budget, then
   * close the handle. Writes enqueued after this reject with `closed`.
   * @param drainMs - maximum wait for accepted writes before closing anyway.
   */
  close(drainMs = 5_000): Promise<void> {
    this.closing ??= this.runClose(drainMs)
    return this.closing
  }
  /** Current durable user state, opening the database when necessary.
   * @returns the user's durable snapshot and latest write identities.
   */
  async state(): Promise<Bm25UserState> {
    if (this.db === undefined) return this.open()
    return this.readUserState()
  }

  private schedule<T>(operation: () => T, pair?: Pick<QueuedWrite, 'document' | 'tag'>): Promise<T> {
    if (!this.accepting || this.closed) return Promise.reject(closedError())
    if (this.pending >= this.options.maxPendingWrites) {
      return Promise.reject(new Bm25StoreError(
        `BM25 write queue for "${this.options.userPartition}" is saturated at ${this.options.maxPendingWrites}`,
        'queue-saturated',
      ))
    }
    this.stateReads.clear()
    this.pending += 1
    if (this.collecting === undefined) {
      const batch: QueuedWrite[] = []
      this.collecting = batch
      const run = async () => {
        // Seal this group before executing callbacks. A read already queued in the meantime seals it earlier.
        await new Promise<void>(resolve => setImmediate(resolve))
        if (this.collecting === batch) this.collecting = undefined
        await this.runBatch(batch)
      }
      this.tail = this.tail.then(run, run)
    }
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    let settle: () => void
    this.collecting.push({
      ...pair,
      run: () => {
        try {
          const result = operation()
          settle = () => { resolve(result) }
        } catch (error: unknown) {
          if (error instanceof Error && fatalTransactionErrors.has(error)) throw error
          settle = () => { reject(error) }
        }
      },
      commit: () => { settle() },
      abort: reject,
    })
    return promise.finally(() => { this.pending -= 1 })
  }

  private read<T>(operation: (db: DatabaseSync) => T): Promise<T> {
    if (this.closed) return Promise.reject(closedError())
    this.collecting = undefined
    // Reads run against the same handle and wait for the write tail so a query
    // never observes a half-applied transaction on this connection.
    const run = async (): Promise<T> => {
      const db = await this.ensureOpen()
      let began = false
      try {
        db.exec('BEGIN')
        began = true
        const result = operation(db)
        db.exec('COMMIT')
        return result
      } catch (error: unknown) {
        if (began) db.exec('ROLLBACK')
        throw error
      }
    }
    const result = this.tail.then(run, run)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }

  private async runBatch(batch: readonly QueuedWrite[]): Promise<void> {
    let db: DatabaseSync
    try {
      db = await this.ensureOpen()
    } catch (error: unknown) {
      for (const task of batch) task.abort(error)
      return
    }
    const diagnostics = process.env.DSH_HISTORY_DIAGNOSTICS === '1'
    const waiting = diagnostics ? performance.now() : 0
    try {
      await this.waitForWriter(db)
    } catch (error: unknown) {
      for (const task of batch) task.abort(error)
      if (diagnostics) process.stderr.write(`DSH_HISTORY_DIAG_SQLITE ${JSON.stringify({
        phase: 'lock', operations: batch.length, lockMs: performance.now() - waiting, committed: false,
      })}\n`)
      return
    }
    const acquired = diagnostics || this.options.writeSliceMs ? performance.now() : 0
    const until = acquired + this.options.writeSliceMs
    this.sequenceTail = undefined
    this.batchDepth += 1
    let fatal: unknown
    let processed = 0
    try {
      for (const task of batch) {
        try {
          task.run()
          processed++
          if (this.options.writeSliceMs && performance.now() >= until) {
            const tag = batch[processed]?.tag
            if (!tag || tag.recordId !== task.document?.recordId || tag.revision !== task.document.revision) break
          }
        } catch (error: unknown) {
          // task.run only rethrows fatal transaction errors; normal per-write
          // failures are captured on the task and do not abort the batch.
          fatal = error
          break
        }
      }
    } finally {
      this.sequenceTail = undefined
      this.batchDepth -= 1
    }
    if (fatal !== undefined) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // The fatal transaction error remains the actionable cause.
      }
      for (const task of batch) task.abort(fatal)
      return
    }
    const committing = diagnostics ? performance.now() : 0
    try {
      db.exec('COMMIT')
    } catch (commitError: unknown) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // The commit failure remains the actionable cause.
      }
      for (const task of batch) task.abort(commitError)
      return
    }
    for (const task of processed === batch.length ? batch : batch.slice(0, processed)) task.commit()
    if (diagnostics) process.stderr.write(`DSH_HISTORY_DIAG_SQLITE ${JSON.stringify({
      phase: 'commit', operations: processed, lockMs: acquired - waiting, writeMs: committing - acquired,
      commitMs: performance.now() - committing, committed: true, pending: this.pending,
    })}\n`)
    if (processed < batch.length) {
      // Keep the original read barrier and release the write lock before yielding to pending I/O.
      await new Promise<void>(resolve => setImmediate(resolve))
      await this.runBatch(batch.slice(processed))
    }
  }

  private async ensureOpen(): Promise<DatabaseSync> {
    if (this.closed) throw closedError()
    if (this.db !== undefined) {
      if (this.options.historyBase) await assertHistoryUnchanged(this.options.historyBase, this.historyIdentity)
      return this.requireDb(closedError)
    }
    await this.open()
    return this.requireDb(closedError)
  }

  private readUserState(): Bm25UserState {
    const db = this.requireDb()
    const row = db.prepare(`
      SELECT snapshot_version, last_write_id, last_attempt_id, last_checkpoint
      FROM bm25_users WHERE user_id = ?
    `).get(this.options.userPartition) as {
      snapshot_version: number
      last_write_id: string | null
      last_attempt_id: string | null
      last_checkpoint: string | null
    }
    return {
      snapshotVersion: row.snapshot_version,
      ...(row.last_write_id === null ? {} : { lastWriteId: row.last_write_id }),
      ...(row.last_attempt_id === null ? {} : { lastAttemptId: row.last_attempt_id }),
      ...(row.last_checkpoint === null ? {} : { lastCheckpoint: row.last_checkpoint }),
    }
  }

  /** Record an incomplete contribution's failed range without applying any index contribution. */
  private rejectIncomplete(write: IndexWrite, contribution: DocumentContribution): never {
    this.assertWriteUser(write)
    const db = this.requireDb()
    this.transact(db, () => {
      const checkpointId = this.checkpointId(write)
      this.insertCheckpoint(db, write, contribution, dedupKeyFor(write), checkpointId)
      this.markCheckpoint(db, checkpointId, 'failed')
    })
    throw new Bm25StoreError('incomplete document contributions never enter BM25 statistics', 'incomplete-contribution')
  }

  private applyCreate(write: IndexWrite, contribution: DocumentContribution, verify?: () => boolean): Bm25WriteResult {
    this.assertWriteUser(write)
    this.assertContributionVersions(contribution)
    const db = this.requireDb()
    return this.transact(db, () => {
      requireCurrent(verify)
      const dedupKey = this.createDedupKey(db, write)
      const result = this.createDocument(db, write, contribution, dedupKey)
      if (!verify) return result
      const repaired = this.verifySources(db, write, dedupKey)
      requireCurrent(verify)
      return repaired && result.deduplicated
        ? { ...result, snapshotVersion: this.bumpSnapshot(db, undefined, undefined) } : result
    })
  }

  /** A repeated inherited fact still has its original scope and source session in the durable dedup key. */
  private createDedupKey(db: DatabaseSync, write: IndexWrite): string {
    const base = this.options.historyBase
    if (base) {
      const original = base.scopes.find(([, target]) => target === write.record.scope)?.[0]
      if (original) {
        const inherited = sourceDedupKey(write, original, base.sourceSessionId)
        if (db.prepare(`
          SELECT 1 FROM bm25_documents WHERE user_id=? AND scope=? AND dedup_key=? AND status='active'
        `).get(write.userPartition, write.record.scope, inherited)) return inherited
      }
    }
    return dedupKeyFor(write)
  }

  private createDocument(db: DatabaseSync, write: IndexWrite, contribution: DocumentContribution, dedupKey: string): Bm25WriteResult {
    const existing = db.prepare(`
      SELECT record_id, revision, supersedes FROM bm25_documents
      WHERE user_id = ? AND scope = ? AND dedup_key = ? AND status = 'active'
    `).get(this.options.userPartition, write.record.scope, dedupKey) as {
      record_id: string
      revision: number
      supersedes: string | null
    } | undefined
    if (existing !== undefined) {
      // The dedup key already covers user, scope, kind, sources, body and
      // attachment evidence. A correction link is not part of that key, so a
      // differing supersedes is a real conflict rather than a replay.
      if ((existing.supersedes ?? null) !== (write.record.supersedes ?? null)) {
        throw new Bm25StoreError(
          `dedup key for user "${write.userPartition}" scope "${write.record.scope}" already belongs to `
          + `${existing.record_id}@${existing.revision} with a different supersedes link`,
          'dedup-conflict',
        )
      }
      // An equivalent record proposed under another id returns the stored key;
      // the caller adopts it instead of creating a second revision.
      return {
        recordId: existing.record_id as MemoryId, revision: existing.revision,
        snapshotVersion: this.readUserState().snapshotVersion, deduplicated: true,
      }
    }
    const checkpointId = this.checkpointId(write)
    const priorCheckpoint = db.prepare(`
      SELECT record_id, revision, status FROM bm25_checkpoints
      WHERE user_id = ? AND checkpoint_id = ?
    `).get(this.options.userPartition, checkpointId) as {
      record_id: string
      revision: number
      status: string
    } | undefined
    if (priorCheckpoint !== undefined) {
      const existingRecord = db.prepare(`
        SELECT supersedes FROM bm25_documents WHERE user_id = ? AND record_id = ? AND revision = ?
      `).get(this.options.userPartition, priorCheckpoint.record_id, priorCheckpoint.revision) as {
        supersedes: string | null
      } | undefined
      if (existingRecord !== undefined) {
        if ((existingRecord.supersedes ?? null) !== (write.record.supersedes ?? null)) {
          throw new Bm25StoreError(
            `checkpoint for user "${write.userPartition}" already committed ${priorCheckpoint.record_id}@${priorCheckpoint.revision}`
            + ' with a different supersedes link',
            'dedup-conflict',
          )
        }
        return {
          recordId: priorCheckpoint.record_id as MemoryId, revision: priorCheckpoint.revision,
          snapshotVersion: this.readUserState().snapshotVersion, deduplicated: true,
        }
      }
    }
    const sameId = db.prepare(`
      SELECT revision, status FROM bm25_documents WHERE user_id = ? AND record_id = ?
    `).all(this.options.userPartition, write.record.id) as Array<{ revision: number; status: string }>
    if (sameId.length > 0) {
      throw new Bm25StoreError(
        `record ${write.record.id} already has revision(s) ${sameId.map(row => row.revision).join(', ')}`,
        'revision-conflict',
      )
    }
    this.insertCheckpoint(db, write, contribution, dedupKey, checkpointId)
    this.addContribution(db, write, contribution, dedupKey)
    const snapshotVersion = this.bumpSnapshot(db, write, checkpointId)
    this.markCheckpoint(db, checkpointId, 'committed')
    return { recordId: write.record.id, revision: write.record.revision, snapshotVersion, deduplicated: false }
  }

  /** The digest binds the body and source identities. Only absent source ordinals can be filled in-place. */
  private verifySources(db: DatabaseSync, write: IndexWrite, dedupKey: string): boolean {
    const record = write.record
    const document = db.prepare(`
      SELECT 1 FROM bm25_documents WHERE user_id = ? AND scope = ? AND algorithm_version = ?
        AND record_id = ? AND revision = ? AND status = 'active' AND complete = 1 AND dedup_key = ?
        AND kind = ? AND supersedes IS ? AND origin = ?
    `).get(this.options.userPartition, record.scope, this.options.algorithm.algorithmVersion,
      record.id, record.revision, dedupKey, record.kind, record.supersedes ?? null, write.attribution.origin)
    if (!document || record.status !== 'active') {
      throw new Bm25StoreError('The indexed revision does not match the active memory record', 'active-conflict')
    }
    const key = { recordId: record.id, revision: record.revision }
    const read = () => this.sourceRows(db, [record.scope], [key])
    let sources = read()
    const repair = sources.length < write.sources.length
    if (repair) {
      this.insertSources(db, write, true)
      sources = read()
    }
    if (sources.length !== write.sources.length || record.sourceRefs.length !== sources.length
      || sources.some((row, index) => {
        const ref = record.sourceRefs[index]
        const source = write.sources[index]
        return !ref || !source || row.sessionId !== ref.sessionId || row.eventSeq !== ref.eventSeq
          || row.sessionId !== source.sessionId || row.eventSeq !== source.eventSeq || row.time !== source.time
          || row.turn !== source.turn || row.step !== source.step || row.partition !== source.partition
          || row.rootSessionId !== source.rootSessionId
      })) throw new Bm25StoreError('Source readback does not match the authorized memory revision', 'source-missing')
    return repair
  }

  private applyTransition(
    write: IndexWrite,
    contribution: DocumentContribution | undefined,
    previous: RecordKey,
  ): Bm25WriteResult {
    this.assertWriteUser(write)
    if (contribution !== undefined) this.assertContributionVersions(contribution)
    const db = this.requireDb()
    return this.transact(db, () => {
      const prior = db.prepare(`
        SELECT status FROM bm25_documents WHERE user_id = ? AND record_id = ? AND revision = ?
      `).get(this.options.userPartition, previous.recordId, previous.revision) as { status: string } | undefined
      if (prior === undefined) {
        throw new Bm25StoreError(`previous revision ${previous.recordId}@${previous.revision} was not found`, 'not-found')
      }
      if (prior.status !== 'active') {
        throw new Bm25StoreError(
          `previous revision ${previous.recordId}@${previous.revision} is ${prior.status}`,
          'active-conflict',
        )
      }
      const nextExists = db.prepare(`
        SELECT 1 FROM bm25_documents WHERE user_id = ? AND record_id = ? AND revision = ?
      `).get(this.options.userPartition, write.record.id, write.record.revision)
      if (nextExists !== undefined) {
        return {
          recordId: write.record.id, revision: write.record.revision,
          snapshotVersion: this.readUserState().snapshotVersion, deduplicated: true,
        }
      }
      const dedupKey = dedupKeyFor(write)
      const checkpointId = this.checkpointId(write)
      this.insertCheckpoint(db, write, contribution, dedupKey, checkpointId)
      if (contribution !== undefined && write.record.status === 'active') this.preserveRetiredRevision(db, write, previous)
      if (!this.options.historyBase || db.prepare(`
        SELECT 1 FROM ${this.delta}bm25_documents WHERE user_id = ? AND record_id = ? AND revision = ?
      `).get(this.options.userPartition, previous.recordId, previous.revision)) {
        this.deductPrevious(db, previous, contribution === undefined ? 'deactivated' : 'superseded')
      }
      if (contribution === undefined) {
        db.prepare(`
          INSERT INTO ${this.delta}bm25_documents (
            user_id, scope, algorithm_version, record_id, revision, kind, status, dedup_key,
            write_id, attempt_id, origin, complete, unexamined_json,
            len_2, len_3, len_4, len_5, len_6, len_7, len_8, supersedes, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'deactivated', ?, ?, ?, ?, 1, '[]', 0, 0, 0, 0, 0, 0, 0, ?, ?)
        `).run(
          this.options.userPartition, write.record.scope, this.options.algorithm.algorithmVersion,
          write.record.id, write.record.revision, write.record.kind, dedupKey,
          write.attribution.writeId, write.attribution.attemptId, write.attribution.origin,
          write.record.supersedes ?? null, this.clock.now(),
        )
        this.insertSources(db, write)
      } else {
        this.addContribution(db, write, contribution, dedupKey)
      }
      const snapshotVersion = this.bumpSnapshot(db, write, checkpointId)
      this.markCheckpoint(db, checkpointId, 'committed')
      return { recordId: write.record.id, revision: write.record.revision, snapshotVersion, deduplicated: false }
    })
  }

  private writeTags(projection: MemoryTagProjection, verify?: () => boolean): { snapshotVersion: number } {
    if (projection.userPartition !== this.options.userPartition) {
      throw new Bm25StoreError(
        `label projection for user "${projection.userPartition}" cannot be written by "${this.options.userPartition}"`,
        'version-mismatch',
      )
    }
    const db = this.requireDb()
    return this.transact(db, () => {
      requireCurrent(verify)
      const row = db.prepare(`
        SELECT status, scope, algorithm_version, complete FROM bm25_documents WHERE user_id = ? AND record_id = ? AND revision = ?
      `).get(this.options.userPartition, projection.key.recordId, projection.key.revision)
      if (row === undefined) {
        throw new Bm25StoreError(
          `label projection names missing record ${projection.key.recordId}@${projection.key.revision}`,
          'not-found',
        )
      }
      if ((verify || this.options.historyBase) && (row['status'] !== 'active' || row['scope'] !== projection.scope || row['complete'] !== 1
        || row['algorithm_version'] !== this.options.algorithm.algorithmVersion || !projection.complete)) {
        throw new Bm25StoreError('Tags require a complete active document in the same scope', 'active-conflict')
      }
      const read = () => this.tagRows(db, [projection.scope], [projection.key])[0]
      const matches = (tags: MemoryTagProjection) => tags.complete && tags.taxonomy.version === projection.taxonomy.version
        && tags.taxonomy.sha256 === projection.taxonomy.sha256 && canonical(tags.tags) === canonical(projection.tags)
      if (verify) {
        const prior = read()
        if (prior && !matches(prior)) throw new Bm25StoreError('Stored classification differs from this replay', 'version-mismatch')
        if (prior) return { snapshotVersion: this.readUserState().snapshotVersion }
      } else {
        db.prepare(`DELETE FROM ${this.delta}bm25_tags WHERE user_id = ? AND record_id = ? AND revision = ?`)
          .run(this.options.userPartition, projection.key.recordId, projection.key.revision)
      }
      const insert = () => db.prepare(`
        INSERT INTO ${this.delta}bm25_tags (user_id, scope, record_id, revision, taxonomy_hash, taxonomy_version, tags_json, complete)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        this.options.userPartition, projection.scope, projection.key.recordId, projection.key.revision,
        projection.taxonomy.sha256, projection.taxonomy.version, JSON.stringify(projection.tags),
        projection.complete ? 1 : 0,
      )
      insert()
      if (verify) {
        let actual = read()
        if (!actual) {
          requireCurrent(verify)
          insert()
          actual = read()
        }
        if (!actual || !matches(actual)) throw new Bm25StoreError('Tag readback failed for the active revision', 'settle-failed')
        requireCurrent(verify)
      }
      const snapshotVersion = this.bumpSnapshot(db, undefined, undefined)
      return { snapshotVersion }
    })
  }

  private runRecover(): { snapshotVersion: number; pending: number } {
    const db = this.requireDb()
    return this.transact(db, () => {
      const state = this.readUserState()
      const documents = db.prepare(`
        SELECT scope, algorithm_version, revision, record_id FROM bm25_documents WHERE user_id = ?
      `).all(this.options.userPartition) as Array<{
        scope: string
        algorithm_version: string
        revision: number
        record_id: string
      }>
      for (const document of documents) {
        if (document.algorithm_version !== this.options.algorithm.algorithmVersion) {
          throw new Bm25StoreError(
            `document ${document.record_id}@${document.revision} was indexed by algorithm ${document.algorithm_version}`,
            'version-mismatch',
          )
        }
        const corpus = db.prepare(`
          SELECT COUNT(*) AS rows FROM bm25_corpus
          WHERE user_id = ? AND scope = ? AND algorithm_version = ?
        `).get(this.options.userPartition, document.scope, document.algorithm_version) as { rows: number }
        if (corpus.rows !== 1) {
          throw new Bm25StoreError(
            `document ${document.record_id}@${document.revision} is missing corpus statistics`,
            'corrupt',
          )
        }
      }
      const pending = db.prepare(`
        SELECT checkpoint_id FROM bm25_checkpoints WHERE user_id = ? AND status = 'pending'
      `).all(this.options.userPartition) as Array<{ checkpoint_id: string }>
      this.assertDocumentFrequencies(db)
      if (state.snapshotVersion < 0) {
        throw new Bm25StoreError('snapshot version is negative', 'corrupt')
      }
      return { snapshotVersion: state.snapshotVersion, pending: pending.length }
    })
  }

  /** Compare persisted document frequencies with an independent aggregate over active postings. */
  private assertDocumentFrequencies(db: DatabaseSync): void {
    type FrequencyRow = {
      scope: string
      algorithm_version: string
      window_order: number
      term: string
      document_count: number
    }
    const expected = db.prepare(`
      SELECT p.scope, p.algorithm_version, p.window_order, p.term, COUNT(*) AS document_count
      FROM bm25_postings p
      JOIN bm25_documents d ON d.user_id = p.user_id AND d.scope = p.scope
        AND d.algorithm_version = p.algorithm_version AND d.record_id = p.record_id AND d.revision = p.revision
      WHERE p.user_id = ? AND d.status = 'active'
      GROUP BY p.scope, p.algorithm_version, p.window_order, p.term
    `).all(this.options.userPartition) as FrequencyRow[]
    const actual = db.prepare(`
      SELECT scope, algorithm_version, window_order, term, document_count
      FROM bm25_doc_freq WHERE user_id = ?
    `).all(this.options.userPartition) as FrequencyRow[]
    const identity = (row: FrequencyRow): string => JSON.stringify([
      row.scope, row.algorithm_version, row.window_order, row.term,
    ])
    const counts = new Map(expected.map(row => [identity(row), row.document_count]))
    if (counts.size !== actual.length || actual.some(row => counts.get(identity(row)) !== row.document_count)) {
      throw new Bm25StoreError('document frequencies do not match active postings', 'corrupt')
    }
  }

  private async runClose(drainMs: number): Promise<void> {
    this.accepting = false
    if (drainMs > 0) {
      await Promise.race([
        this.tail,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, drainMs)
          timer.unref()
        }),
      ])
    }
    this.closed = true
    if (this.snapshotWorker) await this.snapshotWorker.terminate()
    const db = this.db
    this.db = undefined
    this.termWrites.clear()
    db?.close()
  }

  private requireDb(missing?: () => Bm25StoreError): DatabaseSync {
    if (this.db === undefined) {
      throw missing?.() ?? new Bm25StoreError('BM25 store is not open; call open() first', 'closed')
    }
    return this.db
  }

  /**
   * Reject a contribution produced under another algorithm, Unicode or regex
   * version before the transaction starts. Writing it under this store's
   * versions would mix statistics from two tokenizations.
   */
  private assertContributionVersions(contribution: DocumentContribution): void {
    if (!contribution.complete) {
      throw new Bm25StoreError('incomplete document contributions never enter BM25 statistics', 'incomplete-contribution')
    }
    const expected = this.options.algorithm
    if (contribution.algorithmVersion !== expected.algorithmVersion
      || contribution.unicodeVersion !== expected.unicodeVersion
      || contribution.regexVersion !== expected.regexVersion) {
      throw new Bm25StoreError(
        `contribution carries ${contribution.algorithmVersion}/${contribution.unicodeVersion}/${contribution.regexVersion},`
        + ` but this store writes ${expected.algorithmVersion}/${expected.unicodeVersion}/${expected.regexVersion}`,
        'version-mismatch',
      )
    }
  }

  private assertWriteUser(write: IndexWrite): void {
    const base = this.options.historyBase
    if (base && (!base.scopes.some(([, target]) => target === write.record.scope)
      || write.sources.some(source => source.sessionId !== base.sessionId)
      || write.record.sourceRefs.some(source => source.sessionId !== base.sessionId))) {
      throw new Bm25StoreError('Write does not belong to this history branch', 'identity-mismatch')
    }
    if (write.userPartition !== this.options.userPartition) {
      throw new Bm25StoreError(
        `write for user "${write.userPartition}" cannot enter the store for "${this.options.userPartition}"`,
        'version-mismatch',
      )
    }
  }

  private transact<T>(db: DatabaseSync, operation: () => T): T {
    if (this.batchDepth > 0) return this.transactSavepoint(db, operation)
    let began = false
    try {
      this.beginImmediate(db)
      began = true
      const result = operation()
      db.exec('COMMIT')
      return result
    } catch (error: unknown) {
      if (began) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // The original failure remains the actionable cause.
        }
      }
      throw error
    }
  }

  /**
   * Run one write inside a batch transaction. A normal failure rolls back only
   * this write's savepoint. A savepoint or rollback failure aborts the whole
   * batch so no partial state is committed.
   */
  private transactSavepoint<T>(db: DatabaseSync, operation: () => T): T {
    this.savepointCounter += 1
    const name = `bm25_sp_${this.savepointCounter}`
    try {
      db.exec(`SAVEPOINT ${name}`)
    } catch (error: unknown) {
      throw fatalTransactionError(error)
    }
    let result: T
    try {
      result = operation()
    } catch (error: unknown) {
      try {
        this.sequenceTail = undefined
        db.exec(`ROLLBACK TO SAVEPOINT ${name}`)
        db.exec(`RELEASE SAVEPOINT ${name}`)
      } catch (rollbackError: unknown) {
        throw fatalTransactionError(rollbackError)
      }
      throw error
    }
    try {
      db.exec(`RELEASE SAVEPOINT ${name}`)
    } catch (error: unknown) {
      throw fatalTransactionError(error)
    }
    return result
  }

  // Retry only acquisition, before a transaction or any user callback has run. Never retry COMMIT.
  private async waitForWriter(db: DatabaseSync): Promise<void> {
    const started = performance.now()
    const deadline = started + this.options.lockWaitMs
    let pause = 1
    db.exec('PRAGMA busy_timeout = 0')
    for (;;) {
      if (this.closed) throw closedError()
      try {
        db.exec('BEGIN IMMEDIATE')
        return
      } catch (error: unknown) {
        if (!isBusy(error)) throw error
        const remaining = deadline - performance.now()
        if (remaining <= 0) throw new Bm25StoreError('BM25 database stayed locked past the wait budget', 'busy-timeout', { cause: error })
        await new Promise<void>(resolve => setTimeout(resolve, Math.min(pause, remaining)))
        if (performance.now() >= deadline) throw new Bm25StoreError('BM25 writer wait deadline elapsed', 'busy-timeout')
        pause = Math.min(pause * 2, this.options.lockWaitMs / 8)
      }
    }
  }

  private beginImmediate(db: DatabaseSync): void {
    // One deadline-bound attempt: SQLite's busy handler waits up to lockWaitMs,
    // so a second retry loop would double the caller's budget.
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(this.options.lockWaitMs))}`)
    try {
      db.exec('BEGIN IMMEDIATE')
    } catch (error: unknown) {
      if (isBusy(error)) {
        throw new Bm25StoreError('BM25 database stayed locked past the wait budget', 'busy-timeout', { cause: error })
      }
      throw error
    }
  }

  private insertCheckpoint(
    db: DatabaseSync,
    write: IndexWrite,
    contribution: DocumentContribution | undefined,
    dedupKey: string,
    checkpointId: string,
  ): void {
    // Each status allowed by the schema has a separate tail in (user_id, status, source_seq).
    // Read all three under the write lock so rollbacks and other connections need no counter repair.
    const sourceSeq = this.sequenceTail === undefined ? (db.prepare(`
      WITH states(value) AS (VALUES ('pending'), ('committed'), ('failed'))
      SELECT COALESCE(MAX((
        SELECT source_seq FROM bm25_checkpoints WHERE user_id = ? AND status = states.value
        ORDER BY source_seq DESC LIMIT 1
      )), 0) + 1 AS next FROM states
    `).get(this.options.userPartition) as { next: number }).next : this.sequenceTail + 1
    db.prepare(`
      INSERT INTO bm25_checkpoints (
        user_id, checkpoint_id, write_id, attempt_id, dedup_key, record_id, revision,
        status, source_seq, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
      ON CONFLICT(user_id, checkpoint_id) DO UPDATE SET status = 'pending'
    `).run(
      this.options.userPartition, checkpointId, write.attribution.writeId, write.attribution.attemptId,
      dedupKey, write.record.id, write.record.revision, sourceSeq,
      JSON.stringify({
        algorithm: this.options.algorithm,
        complete: contribution?.complete ?? true,
        lengths: contribution?.lengths ?? null,
        unexamined: contribution?.unexamined ?? [],
        status: write.record.status,
      }),
      this.clock.now(),
    )
    if (this.batchDepth) this.sequenceTail = sourceSeq
  }

  private markCheckpoint(db: DatabaseSync, checkpointId: string, status: 'committed' | 'failed'): void {
    db.prepare('UPDATE bm25_checkpoints SET status = ? WHERE user_id = ? AND checkpoint_id = ?')
      .run(status, this.options.userPartition, checkpointId)
  }

  private checkpointId(write: IndexWrite): string {
    return `${write.attribution.writeId}\u0000${write.attribution.attemptId}\u0000${write.record.id}\u0000${write.record.revision}`
  }

  private addContribution(
    db: DatabaseSync,
    write: IndexWrite,
    contribution: DocumentContribution,
    dedupKey: string,
  ): void {
    db.prepare(`
      INSERT INTO ${this.delta}bm25_documents (
        user_id, scope, algorithm_version, record_id, revision, kind, status, dedup_key,
        write_id, attempt_id, origin, complete, unexamined_json,
        len_2, len_3, len_4, len_5, len_6, len_7, len_8, supersedes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      this.options.userPartition, write.record.scope, this.options.algorithm.algorithmVersion,
      write.record.id, write.record.revision, write.record.kind, write.record.status, dedupKey,
      write.attribution.writeId, write.attribution.attemptId, write.attribution.origin,
      contribution.complete ? 1 : 0, JSON.stringify(contribution.unexamined),
      ...lengthValues(contribution), write.record.supersedes ?? null, this.clock.now(),
    )
    this.insertSources(db, write)
    // Only the active revision contributes to corpus statistics and postings.
    // Retired revisions created by a transition keep their row and lengths so a
    // later deduction can locate them, but they are never scored.
    if (write.record.status !== 'active') return
    for (const order of WINDOW_ORDERS) {
      const length = contribution.lengths[order]
      if (!Number.isSafeInteger(length) || length < 0) {
        throw new Bm25StoreError(`window ${order} length must be a non-negative safe integer`, 'settle-failed')
      }
    }
    db.prepare(`
      INSERT INTO ${this.delta}bm25_corpus (
        user_id, scope, algorithm_version, document_count,
        total_len_2, total_len_3, total_len_4, total_len_5, total_len_6, total_len_7, total_len_8
      ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, scope, algorithm_version)
      DO UPDATE SET document_count = document_count + 1,
        total_len_2 = total_len_2 + excluded.total_len_2,
        total_len_3 = total_len_3 + excluded.total_len_3,
        total_len_4 = total_len_4 + excluded.total_len_4,
        total_len_5 = total_len_5 + excluded.total_len_5,
        total_len_6 = total_len_6 + excluded.total_len_6,
        total_len_7 = total_len_7 + excluded.total_len_7,
        total_len_8 = total_len_8 + excluded.total_len_8
    `).run(
      this.options.userPartition, write.record.scope, this.options.algorithm.algorithmVersion,
      ...lengthValues(contribution),
    )
    // Sixteen rows use at most 144 bindings. Keep both updates inside this document's savepoint.
    const { postings } = contribution
    const user = this.options.userPartition
    const { scope, id, revision } = write.record
    const version = this.options.algorithm.algorithmVersion
    for (let start = 0; start < postings.length; start += 16) {
      const count = Math.min(16, postings.length - start)
      let statements = this.termWrites.get(count)
      if (!statements) {
        statements = {
          postings: db.prepare(`
            INSERT INTO ${this.delta}bm25_postings (
              user_id, scope, algorithm_version, window_order, term, record_id, revision, tf, spans_json
            ) VALUES ${Array(count).fill('(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
          `),
          frequencies: db.prepare(`
            INSERT INTO ${this.delta}bm25_doc_freq (user_id, scope, algorithm_version, window_order, term, document_count)
            VALUES ${Array(count).fill('(?, ?, ?, ?, ?, 1)').join(', ')}
            ON CONFLICT(user_id, scope, algorithm_version, window_order, term)
            DO UPDATE SET document_count = document_count + 1
          `),
        }
        this.termWrites.set(count, statements)
      }
      const rows: Bindable[] = []
      const terms: Bindable[] = []
      for (const posting of postings.slice(start, start + count)) {
        if (!WINDOW_SET.has(posting.order)) {
          throw new Bm25StoreError(`posting window ${String(posting.order)} is outside 2..8`, 'settle-failed')
        }
        if (!Number.isSafeInteger(posting.tf) || posting.tf < 1) {
          throw new Bm25StoreError(`term "${posting.term}" must have a positive safe integer tf`, 'settle-failed')
        }
        rows.push(user, scope, version, posting.order, posting.term, id, revision, posting.tf, JSON.stringify(posting.spans))
        terms.push(user, scope, version, posting.order, posting.term)
      }
      statements.postings.run(...rows)
      statements.frequencies.run(...terms)
    }
  }

  /** Preserve the retired audit revision without adding its postings or statistics. */
  private preserveRetiredRevision(db: DatabaseSync, write: IndexWrite, previous: RecordKey): void {
    const retiredRevision = previous.revision + 1
    db.prepare(`
      INSERT INTO ${this.delta}bm25_documents (
        user_id, scope, algorithm_version, record_id, revision, kind, status, dedup_key,
        write_id, attempt_id, origin, complete, unexamined_json,
        len_2, len_3, len_4, len_5, len_6, len_7, len_8, supersedes, created_at
      )
      SELECT user_id, scope, algorithm_version, record_id, ?, kind, 'superseded', dedup_key,
        ?, ?, ?, complete, unexamined_json,
        len_2, len_3, len_4, len_5, len_6, len_7, len_8, supersedes, ?
      FROM bm25_documents WHERE user_id = ? AND record_id = ? AND revision = ?
    `).run(
      retiredRevision, write.attribution.writeId, write.attribution.attemptId, write.attribution.origin,
      this.clock.now(), this.options.userPartition, previous.recordId, previous.revision,
    )
    db.prepare(`
      INSERT INTO ${this.delta}bm25_sources (
        user_id, scope, record_id, revision, ordinal, session_id, event_seq, time,
        turn, step, root_session_id, partition
      )
      SELECT user_id, scope, record_id, ?, ordinal, session_id, event_seq, time,
        turn, step, root_session_id, partition
      FROM bm25_sources WHERE user_id = ? AND record_id = ? AND revision = ?
    `).run(retiredRevision, this.options.userPartition, previous.recordId, previous.revision)
  }

  private deductPrevious(db: DatabaseSync, previous: RecordKey, nextStatus: 'superseded' | 'deactivated'): void {
    const document = db.prepare(`
      SELECT scope, algorithm_version,
             len_2, len_3, len_4, len_5, len_6, len_7, len_8
      FROM ${this.delta}bm25_documents
      WHERE user_id = ? AND record_id = ? AND revision = ?
    `).get(this.options.userPartition, previous.recordId, previous.revision) as {
      scope: string
      algorithm_version: string
      len_2: number
      len_3: number
      len_4: number
      len_5: number
      len_6: number
      len_7: number
      len_8: number
    }
    const stats = db.prepare(`
      SELECT document_count FROM ${this.delta}bm25_corpus
      WHERE user_id = ? AND scope = ? AND algorithm_version = ?
    `).get(this.options.userPartition, document.scope, document.algorithm_version)
    if (stats === undefined) {
      throw new Bm25StoreError(
        `corpus statistics for scope "${document.scope}" are missing`,
        'corrupt',
      )
    }
    const priorLengths = [
      document.len_2, document.len_3, document.len_4, document.len_5,
      document.len_6, document.len_7, document.len_8,
    ]
    const postings = db.prepare(`
      SELECT window_order, term FROM ${this.delta}bm25_postings
      WHERE user_id = ? AND record_id = ? AND revision = ?
    `).all(this.options.userPartition, previous.recordId, previous.revision) as Array<{
      window_order: number
      term: string
    }>
    db.prepare(`
      UPDATE ${this.delta}bm25_corpus
      SET document_count = document_count - 1,
          total_len_2 = total_len_2 - ?, total_len_3 = total_len_3 - ?,
          total_len_4 = total_len_4 - ?, total_len_5 = total_len_5 - ?,
          total_len_6 = total_len_6 - ?, total_len_7 = total_len_7 - ?,
          total_len_8 = total_len_8 - ?
      WHERE user_id = ? AND scope = ? AND algorithm_version = ?
    `).run(
      ...priorLengths, this.options.userPartition, document.scope, document.algorithm_version,
    )
    const left = db.prepare(`
      SELECT document_count, total_len_2, total_len_3, total_len_4, total_len_5,
             total_len_6, total_len_7, total_len_8
      FROM ${this.delta}bm25_corpus
      WHERE user_id = ? AND scope = ? AND algorithm_version = ?
    `).get(this.options.userPartition, document.scope, document.algorithm_version) as {
      document_count: number
      total_len_2: number
      total_len_3: number
      total_len_4: number
      total_len_5: number
      total_len_6: number
      total_len_7: number
      total_len_8: number
    }
    if (left.document_count < 0
      || left.total_len_2 < 0 || left.total_len_3 < 0 || left.total_len_4 < 0 || left.total_len_5 < 0
      || left.total_len_6 < 0 || left.total_len_7 < 0 || left.total_len_8 < 0) {
      throw new Bm25StoreError(`deduction made corpus statistics negative in scope "${document.scope}"`, 'corrupt')
    }
    const decrementFrequency = db.prepare(`
      UPDATE ${this.delta}bm25_doc_freq SET document_count = document_count - 1
      WHERE user_id = ? AND scope = ? AND algorithm_version = ? AND window_order = ? AND term = ?
    `)
    const deletePosting = db.prepare(`
      DELETE FROM ${this.delta}bm25_postings
      WHERE user_id = ? AND record_id = ? AND revision = ? AND window_order = ? AND term = ?
    `)
    for (const posting of postings) {
      decrementFrequency.run(this.options.userPartition, document.scope, document.algorithm_version, posting.window_order, posting.term)
      deletePosting.run(this.options.userPartition, previous.recordId, previous.revision, posting.window_order, posting.term)
    }
    db.prepare(`
      DELETE FROM ${this.delta}bm25_doc_freq
      WHERE user_id = ? AND scope = ? AND algorithm_version = ? AND document_count <= 0
    `).run(this.options.userPartition, document.scope, document.algorithm_version)
    db.prepare(`DELETE FROM ${this.delta}bm25_sources WHERE user_id = ? AND record_id = ? AND revision = ?`)
      .run(this.options.userPartition, previous.recordId, previous.revision)
    db.prepare(`DELETE FROM ${this.delta}bm25_tags WHERE user_id = ? AND record_id = ? AND revision = ?`)
      .run(this.options.userPartition, previous.recordId, previous.revision)
    db.prepare(`
      UPDATE ${this.delta}bm25_documents SET status = ?
      WHERE user_id = ? AND record_id = ? AND revision = ?
    `).run(nextStatus, this.options.userPartition, previous.recordId, previous.revision)
  }

  private insertSources(db: DatabaseSync, write: IndexWrite, fillMissing = false): void {
    const insert = db.prepare(`
      INSERT INTO ${this.delta}bm25_sources (
        user_id, scope, record_id, revision, ordinal, session_id, event_seq, time,
        turn, step, root_session_id, partition
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ${fillMissing ? 'ON CONFLICT(user_id, record_id, revision, ordinal) DO NOTHING' : ''}
    `)
    write.sources.forEach((source, ordinal) => {
      insert.run(
        this.options.userPartition, write.record.scope, write.record.id, write.record.revision, ordinal,
        source.sessionId, source.eventSeq, source.time, source.turn ?? null, source.step ?? null,
        source.rootSessionId ?? null, source.partition ?? null,
      )
    })
  }

  private bumpSnapshot(db: DatabaseSync, write: IndexWrite | undefined, checkpointId: string | undefined): number {
    db.prepare(`
      UPDATE bm25_users
      SET snapshot_version = snapshot_version + 1,
          last_write_id = COALESCE(?, last_write_id),
          last_attempt_id = COALESCE(?, last_attempt_id),
          last_checkpoint = COALESCE(?, last_checkpoint)
      WHERE user_id = ?
    `).run(
      write?.attribution.writeId ?? null, write?.attribution.attemptId ?? null,
      checkpointId ?? null, this.options.userPartition,
    )
    return this.readUserState().snapshotVersion
  }

  private snapshotRows(db: DatabaseSync, scopes: readonly string[]): Bm25Snapshot {
    const snapshotVersion = this.readUserState().snapshotVersion
    if (scopes.length === 0) return { snapshotVersion, documents: [], corpus: [], postings: [], sources: [], tags: [] }
    const documents = selectChunked<{
      record_id: string
      revision: number
      scope: string
      kind: string
      status: string
      dedup_key: string
      complete: number
    }>(db, scopes, this.options.maxQueryTermsPerStatement, chunk => `
      SELECT record_id, revision, scope, kind, status, dedup_key, complete FROM bm25_documents
      WHERE user_id = ? AND algorithm_version = ? AND status = 'active' AND scope IN (${chunk.placeholders})
    `, [this.options.userPartition, this.options.algorithm.algorithmVersion]).map(row => ({
      key: { recordId: row.record_id as MemoryId, revision: row.revision },
      scope: row.scope, kind: row.kind, status: row.status as DocumentStatus,
      dedupKey: row.dedup_key, complete: row.complete === 1,
    }))
    const corpusRows = selectChunked<{
      scope: string
      document_count: number
      total_len_2: number
      total_len_3: number
      total_len_4: number
      total_len_5: number
      total_len_6: number
      total_len_7: number
      total_len_8: number
    }>(db, scopes, this.options.maxQueryTermsPerStatement, chunk => `
      SELECT scope, document_count,
             total_len_2, total_len_3, total_len_4, total_len_5,
             total_len_6, total_len_7, total_len_8
      FROM bm25_corpus
      WHERE user_id = ? AND algorithm_version = ? AND scope IN (${chunk.placeholders})
      ORDER BY scope
    `, [this.options.userPartition, this.options.algorithm.algorithmVersion])
    const corpus: Bm25CorpusRow[] = corpusRows.flatMap(row => WINDOW_ORDERS.map(order => ({
      scope: row.scope, order, documentCount: row.document_count,
      totalLength: row[`total_len_${order}` as const],
    })))
    const postings = selectChunked<{
      record_id: string
      revision: number
      scope: string
      window_order: number
      term: string
      tf: number
      spans_json: string
    }>(db, scopes, this.options.maxQueryTermsPerStatement, chunk => `
      SELECT p.record_id, p.revision, p.scope, p.window_order, p.term, p.tf, p.spans_json
      FROM bm25_postings p JOIN bm25_documents d
        ON d.user_id = p.user_id AND d.record_id = p.record_id AND d.revision = p.revision
      WHERE p.user_id = ? AND p.algorithm_version = ? AND d.status = 'active'
        AND p.scope IN (${chunk.placeholders})
    `, [this.options.userPartition, this.options.algorithm.algorithmVersion]).map(row => ({
      key: { recordId: row.record_id as MemoryId, revision: row.revision },
      scope: row.scope, order: row.window_order as WindowOrder, term: row.term,
      tf: row.tf, spans: JSON.parse(row.spans_json) as Array<{ start: number; end: number }>,
    }))
    const sources = selectChunked<{
      record_id: string
      revision: number
      scope: string
      session_id: string
      event_seq: number
      time: number
      turn: number | null
      step: number | null
      root_session_id: string | null
      partition: string | null
    }>(db, scopes, this.options.maxQueryTermsPerStatement, chunk => `
      SELECT s.record_id, s.revision, s.scope, s.session_id, s.event_seq, s.time, s.turn, s.step, s.root_session_id, s.partition
      FROM bm25_sources s JOIN bm25_documents d
        ON d.user_id = s.user_id AND d.scope = s.scope AND d.record_id = s.record_id AND d.revision = s.revision
      WHERE s.user_id = ? AND d.algorithm_version = ? AND d.status = 'active' AND s.scope IN (${chunk.placeholders})
      ORDER BY s.record_id, s.revision, s.ordinal
    `, [this.options.userPartition, this.options.algorithm.algorithmVersion]).map(row => ({
      key: { recordId: row.record_id as MemoryId, revision: row.revision }, scope: row.scope,
      sessionId: row.session_id as IndexSource['sessionId'], eventSeq: row.event_seq as IndexSource['eventSeq'], time: row.time,
      ...(row.turn === null ? {} : { turn: row.turn }), ...(row.step === null ? {} : { step: row.step }),
      ...(row.root_session_id === null ? {} : { rootSessionId: row.root_session_id as IndexSource['sessionId'] }),
      ...(row.partition === null ? {} : { partition: row.partition }),
    }))
    const tags = selectChunked<{
      record_id: string
      revision: number
      scope: string
      taxonomy_hash: string
      taxonomy_version: string
      tags_json: string
      complete: number
    }>(db, scopes, this.options.maxQueryTermsPerStatement, chunk => `
      SELECT t.record_id, t.revision, t.scope, t.taxonomy_hash, t.taxonomy_version, t.tags_json, t.complete
      FROM bm25_tags t JOIN bm25_documents d
        ON d.user_id = t.user_id AND d.scope = t.scope AND d.record_id = t.record_id AND d.revision = t.revision
      WHERE t.user_id = ? AND d.algorithm_version = ? AND d.status = 'active' AND t.scope IN (${chunk.placeholders})
    `, [this.options.userPartition, this.options.algorithm.algorithmVersion]).map(row => ({
      userPartition: this.options.userPartition, scope: row.scope,
      key: { recordId: row.record_id as MemoryId, revision: row.revision },
      taxonomy: { version: row.taxonomy_version, sha256: row.taxonomy_hash },
      tags: JSON.parse(row.tags_json) as string[], complete: row.complete === 1,
    }))
    return { snapshotVersion, documents, corpus, postings, sources, tags }
  }

  private postingRows(
    db: DatabaseSync,
    scopes: readonly string[],
    terms: readonly string[],
    order: WindowOrder,
  ): readonly Bm25PostingRow[] {
    const distinct = [...new Set(terms)]
    if (scopes.length === 0 || distinct.length === 0) return []
    const rows: Array<{
      record_id: string
      revision: number
      scope: string
      window_order: number
      term: string
      tf: number
      spans_json: string
    }> = []
    for (const termChunk of chunkValues(distinct, this.options.maxQueryTermsPerStatement)) {
      const termPlaceholders = termChunk.values.map(() => '?').join(', ')
      for (const scopeChunk of chunkValues(scopes, this.options.maxQueryTermsPerStatement)) {
        rows.push(...db.prepare(`
          SELECT p.record_id, p.revision, p.scope, p.window_order, p.term, p.tf, p.spans_json
          FROM bm25_postings p JOIN bm25_documents d
            ON d.user_id = p.user_id AND d.record_id = p.record_id AND d.revision = p.revision
          WHERE p.user_id = ? AND p.algorithm_version = ? AND p.window_order = ?
            AND d.status = 'active' AND p.scope IN (${scopeChunk.placeholders})
            AND p.term IN (${termPlaceholders})
        `).all(
          this.options.userPartition, this.options.algorithm.algorithmVersion, order,
          ...scopeChunk.values, ...termChunk.values,
        ) as typeof rows)
      }
    }
    return rows.map(row => ({
      key: { recordId: row.record_id as MemoryId, revision: row.revision },
      scope: row.scope, order: row.window_order as WindowOrder, term: row.term, tf: row.tf,
      spans: JSON.parse(row.spans_json) as Array<{ start: number; end: number }>,
    }))
  }

  private readbackRows(
    db: DatabaseSync,
    identities: { writeId?: string; attemptId?: string; checkpointId?: string },
  ): Bm25Readback | undefined {
    const checkpoint = db.prepare(`
      SELECT record_id, revision, write_id, attempt_id FROM ${this.options.historyBase
        ? '(SELECT * FROM main.bm25_checkpoints UNION ALL SELECT * FROM history.bm25_checkpoints)' : 'bm25_checkpoints'}
      WHERE user_id = ? AND (checkpoint_id = ? OR write_id = ? OR attempt_id = ?)
      ORDER BY source_seq DESC LIMIT 1
    `).get(
      this.options.userPartition, identities.checkpointId ?? '', identities.writeId ?? '', identities.attemptId ?? '',
    ) as { record_id: string; revision: number; write_id: string; attempt_id: string } | undefined
    const document = checkpoint === undefined
      ? db.prepare(`
        SELECT record_id, revision, scope, kind, status, dedup_key, complete FROM bm25_documents
        WHERE user_id = ? AND (write_id = ? OR attempt_id = ?)
        ORDER BY created_at DESC LIMIT 1
      `).get(this.options.userPartition, identities.writeId ?? '', identities.attemptId ?? '')
      : db.prepare(`
        SELECT record_id, revision, scope, kind, status, dedup_key, complete FROM bm25_documents
        WHERE user_id = ? AND record_id = ? AND revision = ?
      `).get(this.options.userPartition, checkpoint.record_id, checkpoint.revision)
    if (document === undefined) return undefined
    const row = document as {
      record_id: string
      revision: number
      scope: string
      kind: string
      status: string
      dedup_key: string
      complete: number
    }
    return {
      record: {
        key: { recordId: row.record_id, revision: row.revision },
        scope: row.scope, kind: row.kind, status: row.status as DocumentStatus,
        dedupKey: row.dedup_key, complete: row.complete === 1,
      },
      writeId: checkpoint?.write_id ?? identities.writeId ?? '',
      attemptId: checkpoint?.attempt_id ?? identities.attemptId ?? '',
    }
  }
}

const WINDOW_ORDERS: readonly WindowOrder[] = [2, 3, 4, 5, 6, 7, 8]
const WINDOW_SET = new Set<number>(WINDOW_ORDERS)

/** Seven window lengths in `len_2..len_8` order. */
function lengthValues(contribution: DocumentContribution): number[] {
  return WINDOW_ORDERS.map(order => contribution.lengths[order])
}

function requireCurrent(verify?: () => boolean): void {
  if (verify && !verify()) throw new Bm25StoreError('Index write is no longer authorized for this revision', 'active-conflict')
}

function closedError(): Bm25StoreError {
  return new Bm25StoreError('BM25 store is closed', 'closed')
}

function isBusy(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED'
    || /database is locked|database is busy/i.test(error.message)
}

/**
 * Stable dedup key for one record revision.
 *
 * The key covers the user, scope, kind, the full source list in canonical order,
 * the record body, and all attachment-derived evidence. Two writes that differ
 * in any of these never share a key; reordering the same sources does.
 * @param write - record and durable sources for the write.
 * @returns lowercase hex SHA-256 of the canonical bytes.
 */
export function dedupKeyFor(write: IndexWrite): string {
  return sourceDedupKey(write, write.record.scope)
}

function sourceDedupKey(write: IndexWrite, scope: string, sourceSessionId?: string): string {
  const sources = [...write.sources]
    .map(source => [sourceSessionId ?? String(source.sessionId), String(source.eventSeq)])
    .sort((left, right) => canonical(left).localeCompare(canonical(right)))
  const derivations = [...(write.record.attachmentDerivations ?? [])]
    .map(evidence => [
      sourceSessionId ?? String(evidence.source.sessionId), String(evidence.source.eventSeq), String(evidence.attachmentId),
      evidence.mediaType, evidence.bytes, evidence.sha256, evidence.text, evidence.producer.tool,
      evidence.producer.version, evidence.producer.model ?? null, evidence.generatedAt,
      evidence.verification.status, evidence.verification.checkedAt,
    ])
    .sort((left, right) => canonical(left).localeCompare(canonical(right)))
  const bytes = canonical([
    write.userPartition, scope, write.record.kind, sources, write.record.content, derivations,
  ])
  return createHash('sha256').update(bytes, 'utf8').digest('hex')
}

function canonical(value: unknown): string {
  const encoded: unknown = JSON.stringify(value)
  return typeof encoded === 'string' ? encoded : 'null'
}

type Bindable = string | number

interface Chunk {
  readonly placeholders: string
  readonly values: readonly Bindable[]
}

function chunkValues(values: readonly Bindable[], size: number): Chunk[] {
  const chunks: Chunk[] = []
  for (let offset = 0; offset < values.length; offset += size) {
    const slice = values.slice(offset, offset + size)
    chunks.push({ placeholders: slice.map(() => '?').join(', '), values: slice })
  }
  return chunks
}

function selectChunked<T>(
  db: DatabaseSync,
  scopes: readonly string[],
  size: number,
  sql: (chunk: Chunk) => string,
  head: readonly Bindable[],
  extras: readonly Bindable[] = [],
): T[] {
  const rows: T[] = []
  for (const chunk of chunkValues(scopes, size)) {
    rows.push(...(db.prepare(sql(chunk)).all(...head, ...chunk.values, ...extras) as T[]))
  }
  return rows
}

if (!isMainThread && (workerData as { continuumSnapshot?: boolean } | null)?.continuumSnapshot) {
  void ContinuumMemoryIndexStore.serveSnapshotReader()
}
