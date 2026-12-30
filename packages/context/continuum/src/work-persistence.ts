/** Host-owned revisions of Turn memory. Never write these into the conversation or its search index. */
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { scopedDirective, workRelation, summarySchema, type Directive, type ScopedDirective } from './work-memory.ts'
import { isAbsolute, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Session } from '@deepseek-ai/dsh-session'
import { MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { TurnMemory } from './work-chain.ts'
import { selectWork } from './work-selection.ts'
import { fusionSchema, type Fusion } from './work-integration.ts'

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

const storedTurn = z.object({
  turn: z.number().int().positive(), taskId: z.string().min(1), relatedTaskIds: z.array(z.string().min(1)).default([]),
  steps: z.number().int().nonnegative(),
  version: z.number().int().positive(), createdAt: z.number().int().nonnegative(), updatedAt: z.number().int().nonnegative(),
  status: z.enum(['active', 'completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked']),
  readingSources: z.array(z.object({ index: z.number().int().nonnegative(), events: z.array(z.number().int().nonnegative()) })).optional(),
  summary: summarySchema, relations: z.array(workRelation).optional(),
}).strict()

const reference = z.object({ version: z.literal(1), revision: z.number().int().positive(), maxBytes: z.number().int().positive(),
  fusions: z.number().int().nonnegative(), recent: z.number().int().positive(), digest: z.string().regex(/^[0-9a-f]{64}$/u) }).strict()
export type WorkInputReference = z.infer<typeof reference>

/** Single Session authority. The partition and original header are never chosen by the model. */
export class WorkJournal {
  private readonly db: DatabaseSync
  private readonly owner: string
  private revision = 0
  private failed = false

  constructor(root: string, partition: string, private readonly session: Session, readOnly = false) {
    if (!isAbsolute(root)) throw new TypeError('Turn memory requires an absolute private root')
    if (!readOnly) mkdirSync(root, { recursive: true, mode: 0o700 })
    const dir = lstatSync(root)
    if (!dir.isDirectory() || (dir.mode & 0o077)) throw new Error('Turn memory requires a private directory')
    this.owner = digest(JSON.stringify([partition, session.id, session.header.createdAt, session.header.cwd]))
    const path = join(root, `${this.owner}.sqlite`)
    const file = lstatSync(path, { throwIfNoEntry: false })
    if (file && (!file.isFile() || file.nlink !== 1)) throw new Error('Invalid turn memory path')
    // Load only for an explicitly enabled host. The legacy profile needs no SQLite runtime.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    this.db = new DatabaseSync(path, { readOnly })
    try {
      if (!readOnly) this.db.exec(`PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS work_turns (
          revision INTEGER PRIMARY KEY, turn INTEGER NOT NULL, seq INTEGER NOT NULL,
          data TEXT NOT NULL, digest TEXT NOT NULL, UNIQUE(turn, seq)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS work_directives (
          revision INTEGER PRIMARY KEY REFERENCES work_turns(revision), data TEXT NOT NULL, digest TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS work_attempts (digest TEXT PRIMARY KEY) STRICT;
        CREATE TABLE IF NOT EXISTS work_phrasings (
          id INTEGER PRIMARY KEY, data TEXT NOT NULL, digest TEXT NOT NULL UNIQUE
        ) STRICT;`)
      this.revision = Number(this.db.prepare('SELECT COALESCE(MAX(revision),0) AS n FROM work_turns').get()?.['n'])
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  /** Append a sealed or in-progress revision before exposing it to a dispatch.
   * @param turn - Current local summary, never an entire model request.
   * @param change - Optional, explicit scope change committed atomically with the turn.
   */
  save(turn: TurnMemory, change?: Directive): void {
    if (this.failed) throw new Error('Reopen the work chain after an uncertain write')
    const data = JSON.stringify(storedTurn.parse(turn))
    const hash = digest(data)
    const scope = change && JSON.stringify(scopedDirective.parse({ turn: turn.turn, taskId: turn.taskId, change }))
    const prior = this.db.prepare(`SELECT t.data,t.digest,d.data AS directive FROM work_turns t
      LEFT JOIN work_directives d ON d.revision=t.revision WHERE t.turn=? AND t.seq=?`).get(turn.turn, turn.version)
    if (prior) {
      if (prior['digest'] !== hash || prior['data'] !== data || prior['directive'] !== (scope ?? null)) {
        throw new Error('Work revision conflict')
      }
      return
    }
    const latest = this.db.prepare('SELECT turn,seq,data,revision FROM work_turns ORDER BY revision DESC LIMIT 1').get()
    if (latest && latest['revision'] !== this.revision) throw new Error('Stale work writer')
    if (latest && latest['turn'] === turn.turn) {
      if (turn.version !== Number(latest['seq']) + 1 || typeof latest['data'] !== 'string'
        || storedTurn.parse(JSON.parse(latest['data'])).status !== 'active') throw new Error('Sealed or out-of-order work revision')
    } else if (turn.version !== 1 || (latest && Number(latest['turn']) >= turn.turn)) {
      throw new Error('Invalid initial work revision')
    }
    const rev = this.revision + 1
    try {
      this.db.exec('BEGIN IMMEDIATE')
      this.db.prepare('INSERT INTO work_turns VALUES (?,?,?,?,?)').run(rev, turn.turn, turn.version, data, hash)
      if (scope) this.db.prepare('INSERT INTO work_directives VALUES (?,?,?)').run(rev, scope, digest(scope))
      this.db.exec('COMMIT')
      const row = this.db.prepare('SELECT data,digest FROM work_turns WHERE revision=?').get(rev)
      const directive = scope ? this.db.prepare('SELECT data FROM work_directives WHERE revision=?').get(rev) : undefined
      if (row?.['digest'] !== hash || row['data'] !== data || (scope && directive?.['data'] !== scope)) {
        throw new Error('Work revision readback failed')
      }
      this.revision = rev
    } catch (error) {
      this.failed = true
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** @param revision - Never apply later authorizations to an earlier dispatch.
   * @returns Explicit host directives, with their authorizing turns and reasons.
   */
  directives(revision = this.revision): ScopedDirective[] {
    if (this.failed || revision > this.revision) throw new Error('Unconfirmed work revision')
    return this.db.prepare('SELECT data,digest FROM work_directives WHERE revision<=? ORDER BY revision').all(revision).map((row) => {
      const data = row['data']
      if (typeof data !== 'string' || row['digest'] !== digest(data)) throw new Error('Corrupt work directive')
      return scopedDirective.parse(JSON.parse(data))
    })
  }

  /** @param revision - Inclusive immutable cutoff.
   * @returns Each turn once in chronological order, without replaying tools or a model.
   */
  read(revision = this.revision): TurnMemory[] {
    if (this.failed || revision > this.revision) throw new Error('Work revision unavailable')
    const rows = this.db.prepare(`SELECT turn,revision,data,digest FROM work_turns WHERE revision IN
      (SELECT MAX(revision) FROM work_turns WHERE revision <= ? GROUP BY turn) ORDER BY turn`).all(revision)
    if (revision && !rows.some(row => row['revision'] === revision)) throw new Error('Missing work revision')
    return rows.map((row) => {
      const data = row['data']
      if (typeof data !== 'string' || digest(data) !== row['digest']) throw new Error('Corrupt work revision')
      const turn = storedTurn.parse(JSON.parse(data))
      if (turn.turn !== row['turn']) throw new Error('Mismatched work turn')
      return turn
    })
  }

  /** @param input - Original, ordered task members before the optional model call.
   * @returns True only for the first attempt, even if the last result was invalid or lost.
   */
  reserveFusion(input: object): boolean {
    return !this.failed && this.db.prepare('INSERT INTO work_attempts VALUES (?) ON CONFLICT DO NOTHING')
      .run(digest(JSON.stringify(input))).changes === 1
  }

  /** Keep original items in the turn journal. A display alias has an independent append-only sequence.
   * @param fusion - Verified same-task phrasing, bound to its exact original positions.
   */
  saveFusion(fusion: Fusion): void {
    if (this.failed) throw new Error('Unconfirmed work journal')
    const data = JSON.stringify(fusionSchema.parse(fusion))
    const hash = digest(data)
    this.db.prepare('INSERT INTO work_phrasings(data,digest) VALUES (?,?) ON CONFLICT(digest) DO NOTHING').run(data, hash)
    if (this.db.prepare('SELECT data FROM work_phrasings WHERE digest=?').get(hash)?.['data'] !== data) {
      throw new Error('Work phrasing readback failed')
    }
  }

  /** @param count - Exact number available at a prior dispatch; omitted reads the current prefix.
   * @returns Only checked aliases in original order.
   */
  fusions(count?: number): Fusion[] {
    const rows = this.db.prepare('SELECT id,data,digest FROM work_phrasings ORDER BY id LIMIT ?').all(count ?? -1)
    if (count !== undefined && rows.length !== count) throw new Error('Missing work phrasing')
    return rows.map((row, i) => {
      const data = row['data']
      if (row['id'] !== i + 1 || typeof data !== 'string' || digest(data) !== row['digest']) throw new Error('Corrupt work phrasing')
      return fusionSchema.parse(JSON.parse(data))
    })
  }

  /** @param turn - Owner of the requested summary.
   * @param step - Exact request position, including retry attempts.
   * @param limit - Host byte limit; saved requests use the original allowance.
   * @param keep - Size of the verbatim suffix at dispatch.
   * @param saved - For readback, require the old revision and the exact original rendering.
   * @param visible - Independent originals that survived this projection.
   * @returns The detached message and its log-only reference, or no useful additions.
   */
  input(turn: number, step: number, limit: number, keep: number,
    saved?: unknown, visible: readonly import('@deepseek-ai/dsh-llm').Message[] = []): { message: UserMessage; ref: WorkInputReference } | undefined {
    const expected = saved === undefined ? undefined : reference.parse(saved)
    const revision = expected?.revision ?? this.revision
    const maxBytes = expected?.maxBytes ?? limit
    const recent = expected?.recent ?? keep
    const turns = this.read(revision)
    const current = turns.at(-1)
    if (current?.turn !== turn || current.status !== 'active' || current.steps !== step) return
    const aliases = this.fusions(expected?.fusions)
    const fusions = aliases.length
    // Replay the exact earlier format only if its original digest matches. Never infer freshness from wall time.
    const directives = this.directives(revision)
    const fingerprint = (body: string) => digest(JSON.stringify([this.owner, turn, step, revision, maxBytes, recent, fusions, body]))
    const start = step > 1 ? this.db.prepare(`SELECT revision FROM work_turns
      WHERE turn=? AND revision<=? AND json_extract(data,'$.steps')=? ORDER BY revision LIMIT 1`).get(turn, revision, step - 1) : undefined
    const prior = start ? this.read(Number(start['revision'])).at(-1)?.summary : undefined
    // oxlint-disable-next-line typescript/no-deprecated -- Only events in the accepted step may identify a quoted receipt.
    const events = this.session.snapshotEvents()
    const originals = new Map<number, string>()
    for (const binding of current.readingSources ?? []) {
      if (binding.events.length !== 1) continue
      const event = events[binding.events[0] ?? -1]
      const text = current.summary.interpretations[binding.index]
      if (event?.type !== 'tool/result' || !text || event.data.turn !== turn || event.data.message.isError) continue
      const result = event.data.message
      if (result.content.length === 1 && result.content[0]?.type === 'text'
        && visible.some(m => m.id === result.id && isDeepStrictEqual(m, result))) {
        originals.set(binding.index, result.id)
      }
    }
    let text = selectWork(turns, maxBytes, recent, aliases, this.session.id, directives, { prior, visible, originals })
    if (expected && (!text || fingerprint(text) !== expected.digest)) {
      text = selectWork(turns, maxBytes, recent, aliases, this.session.id, directives)
    }
    if (!text) return
    const hash = fingerprint(text)
    if (expected && hash !== expected.digest) throw new Error('Work input identity changed')
    return { ref: { version: 1, revision, maxBytes, recent, fusions, digest: hash }, message: {
      id: MessageId(`work-${hash}`), role: 'user', source: { kind: 'continuum-work', form: 'notice', summary: 'Turn work' },
      content: [{ type: 'text', text }],
    } }
  }

  /** Release the Session writer. */
  close(): void { this.db.close() }
}
