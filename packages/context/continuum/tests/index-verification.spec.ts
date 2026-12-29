import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { ContinuumMemoryIndexStore } from '../src/bm25-store.ts'
import type { DocumentContribution, IndexWrite } from '../src/bm25-types.ts'
import { MemoryId } from '../src/records.ts'

const algorithm = { algorithmVersion: 'algorithm', unicodeVersion: 'unicode', regexVersion: 'regex' }
const source = { sessionId: SessionId('session'), eventSeq: SessionSeq(2), time: 17, turn: 1 }
const key = { recordId: MemoryId('record'), revision: 1 }
const write: IndexWrite = {
  userPartition: 'owner',
  record: { id: key.recordId, revision: 1, kind: 'fact', scope: 'local', content: 'two words', sourceRefs: [source], status: 'active' },
  sources: [source], attribution: { writeId: 'write', attemptId: 'attempt', origin: 'user-message' },
}
const projection = {
  userPartition: 'owner', scope: 'local', key, taxonomy: { version: 'v1', sha256: 'e'.repeat(64) }, tags: ['event'], complete: true,
}
const contribution: DocumentContribution = {
  ...algorithm, lengths: { 2: 1, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0, 8: 0 }, complete: true, unexamined: [],
  postings: [{ order: 2, term: 'two words', tf: 1, spans: [{ start: 0, end: 9 }] }],
}
let root: string
let store: ContinuumMemoryIndexStore
let db: DatabaseSync

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'continuum-verify-'))
  const path = join(root, 'index.sqlite')
  store = new ContinuumMemoryIndexStore({ path, userPartition: 'owner', algorithm })
  await store.open()
  db = new DatabaseSync(path)
})

afterEach(async () => {
  db.close()
  await store.close(200)
  await rm(root, { recursive: true, force: true })
})

it('repairs a missing source on authorized replay without reapplying postings or frequency counts', async () => {
  await store.enqueue(write, contribution, () => true)
  db.exec('DELETE FROM bm25_sources')
  await expect(store.readSources(['local'], [key])).resolves.toEqual([])
  await expect(store.enqueue(write, contribution, () => true)).resolves.toMatchObject({ deduplicated: true, snapshotVersion: 2 })
  await expect(store.readSources(['local'], [key])).resolves.toEqual([{ key, scope: 'local', ...source }])
  await expect(store.enqueue(write, contribution, () => true)).resolves.toMatchObject({ deduplicated: true, snapshotVersion: 2 })
  const snapshot = await store.readSnapshot(['local'])
  expect(snapshot.postings).toHaveLength(1)
  expect(snapshot.corpus.map(row => row.documentCount)).toEqual([1, 1, 1, 1, 1, 1, 1])
})

it('restores one missing label write and refuses a second missing readback without committing', async () => {
  await store.enqueue(write, contribution, () => true)
  db.exec(`CREATE TABLE omissions (n INTEGER); INSERT INTO omissions VALUES (1);
    CREATE TRIGGER omit_tag BEFORE INSERT ON bm25_tags WHEN (SELECT n FROM omissions) > 0 BEGIN
      UPDATE omissions SET n = n - 1; SELECT RAISE(IGNORE);
    END`)
  await store.applyTags(projection, () => true)
  await expect(store.readTags(['local'], [key])).resolves.toEqual([projection])
  db.exec('DELETE FROM bm25_tags; UPDATE omissions SET n = 2')
  await expect(store.applyTags(projection, () => true)).rejects.toMatchObject({ code: 'settle-failed' })
  expect((await store.state()).snapshotVersion).toBe(2)
})

it('refuses stale, mismatched and retired revisions without altering prior state', async () => {
  await expect(store.enqueue(write, contribution, () => false)).rejects.toMatchObject({ code: 'active-conflict' })
  expect((await store.state()).snapshotVersion).toBe(0)
  await store.enqueue(write, contribution, () => true)
  const changed = { ...write, record: { ...write.record, content: 'changed' } }
  await expect(store.enqueue(changed, contribution, () => true)).rejects.toMatchObject({ code: 'active-conflict' })
  await store.applyTags(projection, () => true)
  await expect(store.applyTags({ ...projection, scope: 'foreign' }, () => true)).rejects.toMatchObject({ code: 'active-conflict' })
  const other = { ...projection, taxonomy: { ...projection.taxonomy, version: 'v2' } }
  await expect(store.applyTags(other, () => true)).rejects.toMatchObject({ code: 'version-mismatch' })
  await expect(store.readTags(['local'], [key])).resolves.toEqual([projection])
  expect((await store.state()).snapshotVersion).toBe(2)
  await store.transition({ ...write, record: { ...write.record, status: 'deactivated', revision: 2 } }, undefined, key)
  await expect(store.enqueue(write, contribution, () => true)).rejects.toMatchObject({ code: 'active-conflict' })
  await expect(store.applyTags(projection, () => true)).rejects.toMatchObject({ code: 'active-conflict' })
  await expect(store.readSources(['local'], [key])).resolves.toEqual([])
  await expect(store.readTags(['local'], [key])).resolves.toEqual([])
})
