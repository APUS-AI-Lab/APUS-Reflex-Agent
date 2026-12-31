import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionStore, type Session } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished } from 'vitest'
import { ContinuumRequestHistory } from '../src/request-history.ts'
import { bindEvidenceGroup, TaskEvidence } from '../src/evidence-group.ts'
import { bindDeliveryEvidence } from '../src/request-delivery.ts'
import { MemoryId, MemoryRecordStore } from '../src/records.ts'
import { renderMemoryWorkingSet } from '../src/retrieval.ts'

function fixture(corrupt = false, search = false) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const captured: unknown[] = []
  let allowed = true
  let epoch = 0
  let check: (() => boolean) | undefined
  ctx.provide('sessionNativeMonitor', {
    captureObservationEvidence(_session: Session, kind: string, build: () => unknown, current: () => boolean) {
      check = current
      const data = current() && build()
      if (data) captured.push({ kind, data })
    },
  } as never)
  const session = new SessionStore(ctx).create(SessionId('delivery'))
  const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
    historyGeneration: () => { const original = epoch; return () => original === epoch },
    evidenceUse: search, historyRetainTokens: 2048, historyAllowed: () => allowed, evidencePlan: { mode: 'active', groupedEvidence: true },
  })
  const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const source = session.append('user/message', user('excerpt hidden'), { surfaceOp: 'append' })
  const point = { turn: 1, step: 1 }
  session.append('turn/start', { turn: 1 })
  session.append('step/start', point)
  const input = user('read')
  session.append('user/message', input, { surfaceOp: 'append' })
  const callId = ToolCallId('page')
  const name = search ? 'memory_search' : 'history_read'
  const args = JSON.stringify(search ? { query: 'excerpt' } : { event: source.seq })
  const assistant = createAssistantMessage({ source: { provider: 'test', model: 'test' },
    content: [{ type: 'tool-call', id: callId, name, arguments: args }] })
  session.append('assistant/message', { ...point, stream: [], message: assistant }, { surfaceOp: 'append' })
  session.append('tool/call', { ...point, callId, name, arguments: args })
  const part = `#${source.seq} User: excerpt`
  let text = `Source event #${source.seq}, characters 0–${part.length} of ${part.length + 7}:\n\n${corrupt ? 'wrong' : part}`
    + `\n\n[continue with history_read event ${source.seq} offset ${part.length}]`
  if (search) {
    const record = new MemoryRecordStore().create({ id: MemoryId('item'), scope: 'workspace', kind: 'fact',
      content: 'excerpt hidden', sourceRefs: [{ sessionId: session.id, eventSeq: source.seq }] })
    const rows = [{ record, id: record.id, score: 1, excerpt: 'excerpt', excerptStart: 0, excerptEnd: 7 }]
    text = renderMemoryWorkingSet('excerpt', rows).text
    history.guardLookup(session, callId, () => allowed, [], undefined, text, [], [], [], { rows, links: [], targets: [] })
  }
  const tool = createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text }] })
  session.append('tool/result', { ...point, message: tool }, { surfaceOp: 'append' })
  session.append('step/end', point)
  const next = { turn: 1, step: 2 }
  session.append('step/start', next)
  const project = () => {
    expect(history.project(session, session.deriveMessages(), next).map(m => m.id)).toContain(tool.id)
    return session.snapshotEvents().at(-1)!.seq
  }
  const dispatch = (prefixEnd = project()) => session.append('llm/dispatch', { ...next, prefixEnd, sessionId: session.id })
  return { session, history, input, tool, assistant, captured, project, dispatch, source, check: () => check?.(),
    revoke: () => { allowed = false }, renew: () => { epoch++ } }
}

it('binds the visible excerpt only to the matched dispatch and retains the original authorization check', () => {
  const h = fixture()
  h.project()
  h.dispatch(h.source.seq)
  expect(h.captured).toEqual([])
  const prefixEnd = h.project()
  expect(h.captured).toEqual([])
  const dispatch = h.dispatch(prefixEnd)
  const ref = { messageId: h.tool.id, callId: 'page', eventSeq: h.source.seq }
  expect(h.captured).toEqual([{ kind: 'request_delivery', data: {
    metadata: { dispatchSeq: dispatch.seq, turn: 1, step: 2, prefixEnd },
    input: { deliveredRefs: [ref], requiredMessageIds: [h.assistant.id, h.tool.id], visibleRanges: [{ ...ref, start: 0, end: 7 }] },
  } }])
  h.revoke()
  expect(h.check()).toBe(false)
})

it('rejects a replacement grant between projection and dispatch', () => {
  const h = fixture()
  const prefixEnd = h.project()
  h.renew()
  h.dispatch(prefixEnd)
  expect(h.captured).toEqual([])
})

it('rechecks each witness without mutating the live task on a stale revision', () => {
  const h = fixture()
  const task = new TaskEvidence()
  const ids = ['first', 'second']
  const versions = new Map(ids.map(id => [id, 'v1']))
  const receipts = new Map([['first', `user:${h.input.id}`], ['second', 'call:page']])
  const group = bindEvidenceGroup(ids, 'v1', [2], 'keep', 0.9)!
  task.stage(group, ids, versions, receipts, 4)
  task.assess([{ target: 2, name: 'quantity', ids, bases: [ids], state: 'supported', supplied: false }], versions, receipts, 4)
  bindDeliveryEvidence(h.session, task, versions, 'call:page', () => true)
  h.dispatch()
  expect(h.captured[0]).toMatchObject({ data: { output: { delivered: [{ identity: group.identity, ids }], gaps: [],
    bases: [{ target: 2, name: 'quantity', ids }] } } })
  bindDeliveryEvidence(h.session, task, new Map(versions).set('second', 'v2'), 'call:page', () => true)
  h.dispatch()
  expect(h.captured[1]).toMatchObject({ data: { output: { delivered: [], gaps: [2], bases: [] } } })
  expect(task.dispatched(() => true, versions)).toMatchObject([{ delivered: ids }])
  expect(task.requirements(() => true, versions)).toMatchObject([{ bases: [ids] }])
})

it('binds actual retained IDs and budget to the recent vote only after dispatch', () => {
  const h = fixture()
  h.history.bindRecent(h.session, { turn: 1, step: 2, current: () => true, groups: [] })
  const prefixEnd = h.project()
  expect(h.captured).toEqual([])
  const call = h.dispatch(prefixEnd)
  const projection = h.session.snapshotEvents().find(event => event.seq === prefixEnd)
  if (projection?.type !== 'continuum/history-projection') throw new Error('Missing request projection')
  expect(h.captured[0]).toMatchObject({ kind: 'history_selection', data: {
    metadata: { dispatchSeq: call.seq, prefixEnd, turn: 1, step: 2, lane: 'recent', phase: 'dispatched' },
    output: { retainedMessageIds: projection.data.retainedMessageIds, historyRetainTokens: 2048 },
  } })
})

it('does not promote an altered page to a source reference', () => {
  const h = fixture(true)
  h.dispatch()
  expect(h.captured).toEqual([])
})

it('identifies only the authorized page of a memory search', () => {
  const h = fixture(false, true)
  h.dispatch()
  const ref = { messageId: h.tool.id, callId: 'page', eventSeq: h.source.seq, recordId: 'item', revision: 1 }
  expect(h.captured[0]).toMatchObject({ data: { input: { deliveredRefs: [ref],
    requiredMessageIds: [h.assistant.id, h.tool.id], visibleRanges: [{ ...ref, start: 0, end: 7 }] } } })
  expect(JSON.stringify(h.captured)).not.toContain('excerpt')
})
