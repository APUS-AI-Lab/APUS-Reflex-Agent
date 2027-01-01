import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import type { Agent } from '@deepseek-ai/dsh-agent'
import LlmRuntime, { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as HistoryRecall from '@deepseek-ai/dsh-tool-history-recall'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { appendMemoryRecordEvent, foldMemoryRecordEvents, MemoryId, MemoryRecordStore } from '@deepseek-ai/dsh-continuum'

const root = await mkdtemp(join(tmpdir(), 'dsh-attachment-evidence-'))
const ctx = new Context()
try {
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(SessionQueryEngine)
  await ctx.plugin(HistoryRecall)
  await ctx.plugin(LocalAttachmentStore, { dshHome: root })
  const raw = Buffer.from(JSON.stringify({ status: 'settled', internal: 'raw-only-sentinel' }))
  const attachment = await ctx.attachments.saveFile({ data: raw, name: 'status.json' })
  const observed: Uint8Array[] = []
  for await (const bytes of ctx.attachments.readFileStream(attachment)) observed.push(bytes)
  const readback = Buffer.concat(observed)
  const digest = createHash('sha256').update(readback).digest('hex')
  assert.equal(attachment.attachmentId, `sha256:${digest}`)
  assert.equal(attachment.bytes, readback.length)
  const payload: unknown = JSON.parse(readback.toString('utf8'))
  assert(payload !== null && typeof payload === 'object' && 'status' in payload && typeof payload.status === 'string')
  const derived = `Item ${payload.status}.`
  const session = ctx.sessions.create(SessionId('attachment-fixture'))
  {
    await using writer = await ctx.sessionPersistence.create(session.header)
    session.append('turn/start', { turn: 1 })
    const message = session.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'file', attachment }] }), { surfaceOp: 'append' })
    const source = { sessionId: session.id, eventSeq: message.seq }
    const record = new MemoryRecordStore().create({ id: MemoryId('status-record'), kind: 'fact', scope: 'workspace',
      content: derived, sourceRefs: [source], attachmentDerivations: [{
        attachmentId: attachment.attachmentId, source, mediaType: 'application/json', bytes: attachment.bytes,
        sha256: digest, text: derived, producer: { tool: 'fixture-json-status', version: '1' },
        generatedAt: 100, verification: { status: 'verified', checkedAt: 99 },
      }] })
    appendMemoryRecordEvent(session, 'create', record)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    assert(await ctx.sessions.flush(session))
    void writer
  }
  await using reader = await ctx.sessionPersistence.open(session.id, 'read')
  const { events } = await reader.read()
  const restored = foldMemoryRecordEvents(events, new MemoryRecordStore()).get(MemoryId('status-record'))
  const source = events.find(event => event.type === 'user/message')
  const write = events.find(event => event.type === 'continuum/memory-record')
  assert(source?.type === 'user/message' && write?.type === 'continuum/memory-record')
  assert.equal(restored?.attachmentDerivations?.[0]?.source.eventSeq, source.seq)
  assert.equal(restored?.attachmentDerivations?.[0]?.text, 'Item settled.')
  assert.equal(restored?.attachmentDerivations?.[0]?.sha256, digest)
  const agent = { id: session.id, session } as Agent
  let calls = 0
  const historyRead = async () => {
    const result = await ctx.tools.execute({ name: 'history_read', arguments: { event: source.seq },
      callId: ToolCallId(`attachment-fixture-${++calls}`), signal: new AbortController().signal, agent })
    return JSON.stringify(result)
  }
  const current = await historyRead()
  assert(current.includes('(file): readable') && !current.includes('raw-only-sentinel'))
  const path = ctx.attachments.fileHostPath(attachment)
  assert(path?.startsWith(root + '/'))
  await writeFile(path, raw.subarray(0, raw.length - 1))
  assert((await historyRead()).includes('(file): unverified'))
  const changed = Buffer.from(raw)
  changed[0] = 0
  await writeFile(path, changed)
  assert((await historyRead()).includes('(file): unverified'))
  await rm(path)
  assert((await historyRead()).includes('(file): missing'))
  process.stdout.write(JSON.stringify({ source, write }) + '\n')
} finally {
  await ctx.fiber.dispose()
  await rm(root, { recursive: true, force: true })
}
