import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { describe, expect, it } from 'vitest'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'
import { logPath } from '../src/format.ts'
import { decompressZstdFrame, scanZstdFrames } from '../src/zstd.ts'

const source = meta('history-source', '/work')
const branch = { ...meta('branch-a', '/work'), parentSession: source.id, isSeeded: true }
const history = oneTurnLog()
const through = SessionSeq(5)
const digest = createHash('sha256').update(history.map(event => JSON.stringify(event) + '\n').join('')).digest('hex')

async function lines(path: string, compression: 'none' | 'zstd'): Promise<string[]> {
  const data = await readFile(path)
  const bytes = compression === 'none' ? data : Buffer.concat(await Promise.all(scanZstdFrames(data).frames
    .map(({ start, end }) => decompressZstdFrame(data.subarray(start, end)))))
  return bytes.toString().trimEnd().split('\n')
}

describe.each(['none', 'zstd'] as const)('explicit history fork (%s)', (compression) => {
  it('publishes only a reference and an inherited marker, then recovers isolated child writes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-fork-'))
    const ctx = new Context()
    const restarted = new Context()
    try {
      await ctx.plugin(JsonlSessionPersistence, { root, compression })
      const persistence = ctx.sessionPersistence
      const parent = await persistence.create(source)
      await parent.append(history)
      await parent.append([{ type: 'session/end-seed', time: 7, seq: SessionSeq(6), data: {} }])
      await parent.close()
      expect(typeof persistence.createHistoryFork).toBe('function')
      const sibling = { ...branch, id: SessionId('branch-b') }
      await Promise.all([branch, sibling].map(header => persistence.createHistoryFork!(header, source.id, through, digest)))
      const path = logPath(root, branch.cwd, branch.id, compression)
      const physical = await lines(path, compression)
      expect(physical).toHaveLength(2)
      expect(physical[0]).toContain(digest)
      expect(physical.join('\n')).not.toContain('one-turn-user')
      expect(physical[1]).toContain('session/end-seed')
      expect((await persistence.stat(branch.id))?.header).toMatchObject(branch)
      expect((await persistence.list()).map(row => row.header.id).sort()).toEqual([branch.id, sibling.id, source.id])
      const first = await persistence.open(branch.id, 'write')
      expect(first.inheritedEventCount).toBe(6)
      const view = await first.read()
      expect(view.eventState).toBe('shared-frozen')
      expect(view.events.slice(0, 6)).toEqual(history)
      expect(view.events[6]).toMatchObject({ seq: 6, type: 'session/end-seed', data: { inherited: true } })
      const own: SessionEvent = { type: 'session/end-seed', time: 42, seq: SessionSeq(7), data: {} }
      await first.append([own])
      await first.close()
      expect(await lines(path, compression)).toHaveLength(3)
      await using other = await persistence.open(sibling.id, 'read')
      const otherView = await other.read()
      expect(otherView.events[1]).toBe(view.events[1])
      expect(otherView.events).toHaveLength(7)
      await other.close()
      await expect(persistence.createHistoryFork!(
        { ...branch, id: SessionId('nested'), parentSession: branch.id }, branch.id, through, digest,
      )).rejects.toThrow(/fork/)
      await using late = await persistence.open(source.id, 'write')
      await late.append([{ type: 'session/end-seed', time: 51, seq: SessionSeq(7), data: {} }])
      await late.close()
      await ctx.fiber.dispose()
      await restarted.plugin(JsonlSessionPersistence, { root, compression })
      await using restored = await restarted.sessionPersistence.open(branch.id, 'read')
      expect(restored.inheritedEventCount).toBe(6)
      expect((await restored.read(5)).events).toEqual([...view.events.slice(5), own])
      const src = logPath(root, source.cwd, source.id, compression)
      await rm(src)
      await expect(restarted.sessionPersistence.open(branch.id, 'write')).rejects.toThrow(/history|fork|source/i)
    } finally {
      await ctx.fiber.dispose()
      await restarted.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})

it('rejects a wrong digest, scope, source, cut, duplicate target and altered source after warm read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-refusal-'))
  const ctx = new Context()
  try {
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const db = ctx.sessionPersistence
    await using parent = await db.create(source)
    await parent.append(history)
    await parent.close()
    const fork = db.createHistoryFork!.bind(db)
    await expect(fork(branch, source.id, through, '0'.repeat(64))).rejects.toThrow(/digest/i)
    await expect(fork({ ...branch, cwd: '/other' }, source.id, through, digest)).rejects.toThrow(/source/i)
    await expect(fork({ ...branch, id: source.id }, source.id, through, digest)).rejects.toThrow(/source/i)
    await expect(fork(branch, source.id, SessionSeq(6), digest)).rejects.toThrow(/prefix/i)
    expect(await db.stat(branch.id)).toBeUndefined()
    await fork(branch, source.id, through, digest)
    await expect(fork(branch, source.id, through, digest)).rejects.toThrow(/already exists/i)
    await using reader = await db.open(branch.id, 'read')
    expect((await reader.read(0, 6)).events).toEqual(history)
    const path = logPath(root, source.cwd, source.id, 'none')
    const before = (await db.stat(branch.id))?.revision
    await writeFile(path, (await readFile(path, 'utf8')).replace('one-turn-user', 'one-turn-fake'))
    await expect(reader.read()).rejects.toThrow(/digest/i)
    const after = (await db.stat(branch.id))?.revision
    expect(after).toBeDefined()
    expect(after).not.toBe(before)
    expect((await db.list()).find(row => row.header.id === branch.id)?.revision).toBe(after)
    const child = logPath(root, branch.cwd, branch.id, 'none')
    const original = await readFile(child, 'utf8')
    await writeFile(child, original.replace('"jsonlHistoryFork":1', '"jsonlHistoryFork":2'))
    await expect(db.open(branch.id, 'read')).rejects.toThrow(/history fork reference/)
    expect((await db.list()).map(row => row.header.id)).toEqual([source.id])
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
