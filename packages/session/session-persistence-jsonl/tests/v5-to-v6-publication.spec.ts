import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { SessionFormatUnsupportedError } from '@deepseek-ai/dsh-session-persistence'
import { describe, expect, it } from 'vitest'
import JsonlSessionPersistence from '../src/index.ts'
import { generationLogPath } from '../src/format.ts'
import { compressZstdFrame } from '../src/zstd.ts'

const id = SessionId('v5-history')
const header = { type: 'session', version: 5, id, createdAt: 1, isSeeded: false, delegationDepth: 0 }
const events = [
  { type: 'turn/start', seq: 0, time: 2, data: { turn: 1 } },
  { type: 'step/start', seq: 1, time: 3, data: { turn: 1, step: 1 } },
  { type: 'user/message', seq: 2, time: 4, surfaceOp: 'append', data: {
    id: 'original-web-input', role: 'user', source: { kind: 'user', rpcId: 'request-1', entrypoint: 'web' },
    content: [{ type: 'text', text: 'Keep the first statement.' }],
  } },
  { type: 'step/end', seq: 3, time: 5, data: { turn: 1, step: 1 } },
  { type: 'turn/end', seq: 4, time: 6, data: { turn: 1, reason: { kind: 'completed' } } },
]

describe.each(['none', 'zstd'] as const)('V5 JSONL (%s)', (compression) => {
  it('preserves the V5 bytes, publishes only on write, and never falls back past a newer generation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-v5-to-v6-'))
    const context = new Context()
    try {
      await context.plugin(JsonlSessionPersistence, { root, compression })
      const path = (version: number) => generationLogPath(root, undefined, id, version, compression)
      const encode = async (line: string) => compression === 'none' ? Buffer.from(line) : compressZstdFrame(line)
      const old = Buffer.concat([await encode(`${JSON.stringify(header)}\n`),
        await encode(events.map(row => JSON.stringify(row) + '\n').join(''))])
      await mkdir(dirname(path(5)), { recursive: true })
      await writeFile(path(5), old)
      const storage = context.sessionPersistence
      {
        await using reader = await storage.open(id, 'read')
        expect(reader.header.version).toBe(SESSION_FORMAT_VERSION)
        expect((await reader.read()).events).toEqual(events)
      }
      expect(await readdir(dirname(path(5)))).toEqual([basename(path(5))])
      expect(await readFile(path(5))).toEqual(old)
      const added = [
        { type: 'turn/start' as const, seq: SessionSeq(5), time: 7, data: { turn: 2 } },
        { type: 'turn/end' as const, seq: SessionSeq(6), time: 8, data: { turn: 2, reason: { kind: 'completed' as const } } },
      ]
      {
        await using writer = await storage.open(id, 'write')
        expect(writer.header.version).toBe(6)
        expect((await writer.read()).events).toEqual(events)
        await writer.append(added)
      }
      const published = await readFile(path(6))
      expect(await readFile(path(5))).toEqual(old)
      {
        await using reopened = await storage.open(id, 'read')
        expect(reopened.header.version).toBe(6)
        expect((await reopened.read()).events).toEqual([...events, ...added])
      }
      const future = await encode(`${JSON.stringify({ ...header, version: 42 })}\n`)
      await writeFile(path(42), future)
      for (const mode of ['read', 'write'] as const) {
        await expect(storage.open(id, mode)).rejects.toBeInstanceOf(SessionFormatUnsupportedError)
      }
      expect(await readFile(path(42))).toEqual(future)
      expect(await readFile(path(6))).toEqual(published)
      expect(await readFile(path(5))).toEqual(old)
    } finally {
      try { await context.fiber.dispose() } finally { await rm(root, { recursive: true, force: true }) }
    }
  })
})
