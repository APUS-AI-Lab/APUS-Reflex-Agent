/** Exercise the same request projection at the model and on durable readback. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { buildRequestView, installRequestDispatchRecorder } from '@deepseek-ai/dsh-session-query'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import Jev from '@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin'
import { expect, it, onTestFinished } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import ContinuumMemory, { ContinuumRequestHistory, MemoryId, MemoryRecordStore, renderMemoryWorkingSet } from '../src/index.ts'
import type { ContinuumMemorySelector } from '../src/context.ts'
import { evidenceNotice, type EvidenceBatch } from '../src/evidence-use.ts'
import { thresholdEvidence, workVotes } from './threshold-evidence.ts'

it('keeps only verified quote links and resolves calendar offsets inside the actual excerpt', () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const session = new SessionStore(ctx).create(SessionId('evidence-range'))
  const content = 'Tomorrow is a draft. 🎯 Completed yesterday. Confirmed yesterday.'
  const source = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: content }] })
  const event = session.append('user/message', source, { surfaceOp: 'append' })
  const ref = { sessionId: session.id, eventSeq: event.seq }
  const record = new MemoryRecordStore().create({ id: MemoryId('source'), kind: 'fact', scope: 'workspace', content,
    sourceRefs: [ref], sourceTimes: [{ source: ref, sourceSessionIndex: 0, messageIndex: 0, rawMessageIndex: 0, role: 'user',
      statementTime: { value: '2028-03-01', raw: '2028/03/01', precision: 'day', zone: 'unspecified', granularity: 'session' } }] })
  const start = content.indexOf('Completed')
  const row = { id: MemoryId('slice'), record, score: 1, excerpt: content.slice(start), excerptStart: start, excerptEnd: content.length }
  const text = renderMemoryWorkingSet('Review', [row]).text
  const message = createUserMessage({ source: { kind: 'continuum-memory', form: 'recall', version: 1, recordIds: [record.id] },
    content: [{ type: 'text', text }] })
  const limits = { maxRefs: 8, maxBytes: 2048 }
  const selection = { message, rows: [row], links: [{ kind: 'direct', target: 0, ids: [row.id] }],
    targets: [{ text: 'Review', purposes: ['time'], inferredPurposes: ['collection'] }] }
  const proposal = (chosen = selection, bytes = limits.maxBytes) => evidenceNotice(session, [message], session.snapshotEvents(), [],
    { ...limits, maxBytes: bytes }, undefined, undefined, new Map([[message.id, { selection: chosen, current: () => true }]]))
  const note = proposal()?.note
  const body = note?.content[0]
  if (body?.type !== 'text') throw new Error('Missing source reference')
  expect(body.text).toContain(`[${start},${content.length})`)
  expect(body.text).toContain('yesterday=2028-02-29')
  for (const match of content.matchAll(/yesterday/gu)) {
    expect.soft(body.text).toContain(`[${match.index},${match.index + match[0].length})`)
  }
  expect(body.text).not.toContain('Tomorrow')
  expect(body.text).toContain('time')
  expect(body.text).not.toContain('collection')
  expect(proposal({ ...selection, rows: [{ ...row, excerpt: 'unrelated' }] })).toBeUndefined()
  expect(proposal({ ...selection, rows: [{ ...row, record: { ...record, revision: 10 } }] })).toBeUndefined()
  expect(proposal(selection, Buffer.byteLength(body.text) - 1)).toBeUndefined()
  expect(proposal(selection, Buffer.byteLength(body.text))).toBeDefined()
  const repeat = createUserMessage({ source: message.source, content: message.content })
  const grants = new Map([message, repeat].map(m => [m.id, { selection: { ...selection, message: m }, current: () => true }]))
  const repeated = evidenceNotice(session, [message, repeat], session.snapshotEvents(), [], limits, undefined, undefined, grants)
  const rendered = JSON.stringify(repeated?.note.content)
  expect(rendered.match(/yesterday=2028-02-29/gu)).toHaveLength(1)
  expect(rendered).toContain('2.1 repeats 1.1')
  expect(repeated?.matches([repeat, message])).toBe(false)
  expect(repeated?.matches([message, repeat])).toBe(true)
  const instruction = createUserMessage({ source: { kind: 'agent-instructions', form: 'instructions', changes: [] } as never,
    content: [{ type: 'text', text: 'Check workspace scope.' }] })
  const withInstruction = [message, instruction, repeat]
  expect(repeated?.matches(withInstruction)).toBe(false)
  session.append('user/message', instruction, { surfaceOp: 'append' })
  expect(repeated?.matches(withInstruction)).toBe(true)
  expect(repeated?.matches([message, instruction, instruction, repeat])).toBe(false)
  expect(repeated?.matches([{ ...message, content: [] }, instruction, repeat])).toBe(false)
  expect(repeated?.matches([message, { ...instruction, content: [] }, repeat])).toBe(false)
  expect(repeated?.matches([instruction, repeat, message])).toBe(false)

  const prior = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Earlier context.' }] })
  const priorEvent = session.append('user/message', prior, { surfaceOp: 'append' })
  const priorRef = { sessionId: session.id, eventSeq: priorEvent.seq }
  const priorRecord = new MemoryRecordStore().create({ id: MemoryId('prior'), kind: 'fact', scope: 'workspace', content: 'Earlier context.',
    sourceRefs: [priorRef], sourceTimes: [{ source: priorRef, sourceSessionIndex: 0, messageIndex: 3, rawMessageIndex: 3,
      role: 'user', statementTime: null }] })
  const peer = { id: priorRecord.id, score: 1, record: priorRecord, excerpt: priorRecord.content,
    excerptStart: 0, excerptEnd: priorRecord.content.length }
  const rows = [peer, row]
  const both = createUserMessage({ source: { kind: 'continuum-memory', form: 'recall', version: 1, recordIds: rows.map(r => r.record.id) },
    content: [{ type: 'text', text: renderMemoryWorkingSet('', rows).text }] })
  const linked = { ...selection, message: both, rows }
  const ordered = evidenceNotice(session, [both], session.snapshotEvents(), [], limits, undefined, undefined,
    new Map([[both.id, { selection: linked, current: () => true }]]))
  expect(JSON.stringify(ordered?.note.content)).toContain('Same conversation, in source order: 1.2, 1.1')

  const undated = { ...record, sourceTimes: [] }
  const entire = { ...row, record: undated, excerptStart: 0, excerpt: content }
  const labeled = renderMemoryWorkingSet('', [entire], new Map([[entire.id, 'User statement; original session date unknown.']]))
  const shown = createUserMessage({ source: message.source, content: [{ type: 'text', text: labeled.text }] })
  const only = { ...selection, message: shown, rows: [entire], links: [] }
  expect(evidenceNotice(session, [shown], session.snapshotEvents(), [], limits, undefined, undefined,
    new Map([[shown.id, { selection: only, current: () => true }]]))).toBeUndefined()
})

it('links an exact readback to its excerpt without equating a different range or completing a cut number', () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const session = new SessionStore(ctx).create(SessionId('evidence-readback'))
  const content = 'Recorded 12 days ago. Reviewed yesterday.'
  const source = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: content }] })
  const event = session.append('user/message', source, { surfaceOp: 'append' })
  const ref = { sessionId: session.id, eventSeq: event.seq }
  const record = new MemoryRecordStore().create({ id: MemoryId('entry'), kind: 'fact', scope: 'workspace', content,
    sourceRefs: [ref], sourceTimes: [{ source: ref, sourceSessionIndex: 1, messageIndex: 0, rawMessageIndex: 0, role: 'user',
      statementTime: { value: '2028-03-01', raw: '2028/03/01', precision: 'day', zone: 'unspecified', granularity: 'session' } }] })
  const start = content.indexOf('2 days')
  const row = { id: record.id, record, score: 1, excerpt: content.slice(start), excerptStart: start, excerptEnd: content.length }
  const input = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the dates.' }] })
  const recall = createUserMessage({ source: { kind: 'continuum-memory', form: 'recall', version: 1, recordIds: [record.id] },
    content: [{ type: 'text', text: renderMemoryWorkingSet('', [row]).text }] })
  const selection = { message: recall, rows: [row], links: [], targets: [] }
  const grants = new Map([[recall.id, { selection, current: () => true }]])
  const inspect = (from: number) => {
    const id = ToolCallId('read')
    const prefix = `#${event.seq} User: `
    const call = createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [{ type: 'tool-call', id,
      name: 'history_read', arguments: JSON.stringify({ event: event.seq, offset: prefix.length + from }) }] })
    const n = prefix.length + content.length
    const page = `Source event #${event.seq}, characters ${prefix.length + from}–${n} of ${n}:\n\n${content.slice(from)}\n\n[end of source event]`
    const result = createToolResultMessage({ callId: id, isError: false, content: [{ type: 'text', text: page }] })
    const group = { messages: [call, result], step: 1, lookup: true }
    const proposal = evidenceNotice(session, [input, recall, call, result], session.snapshotEvents(), [group],
      { maxRefs: 8, maxBytes: 2048 }, undefined, { corpus: [record], current: () => true }, grants)
    return JSON.stringify(proposal?.note.content)
  }
  const exact = inspect(start)
  expect.soft(exact).not.toContain('2 days ago=')
  expect.soft(exact.match(/yesterday=2028-02-29/gu)).toHaveLength(1)
  expect.soft(exact).toContain('repeats 1.1')
  const other = inspect(0)
  expect(other).not.toContain('repeats 1.1')
  expect(other).toContain('same source as 1.1')
  expect(other).toContain('12 days ago=2028-02-18')
})

it('keeps relation direction across authorized carriers, without joining a stale or missing source', () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const s = new SessionStore(ctx).create(SessionId('cross-source'))
  const make = (id: string, text: string) => {
    const value = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const event = s.append('user/message', value, { surfaceOp: 'append' })
    const record = new MemoryRecordStore().create({ id: MemoryId(id), kind: 'fact', scope: 'workspace', content: text,
      sourceRefs: [{ sessionId: s.id, eventSeq: event.seq }] })
    const row = { id: record.id, record, score: 1, excerpt: text, excerptStart: 0, excerptEnd: text.length }
    const message = createUserMessage({ source: { kind: 'continuum-memory', form: 'recall', version: 1, recordIds: [record.id] },
      content: [{ type: 'text', text: renderMemoryWorkingSet('', [row]).text }] })
    return { row, message }
  }
  const a = make('prior', 'Initial setting.')
  const b = make('new', 'Corrected setting.')
  const targets = [{ text: 'Check the setting.', purposes: ['current'] }]
  const ids = [a.row.id, b.row.id]
  const link = { target: 0, kind: 'effective', ids }
  const view = [a.message, b.message]
  let allowed = true
  const mapped = (peer = a.row, receipt = `recall:${a.message.id}`, links = [link], maxRefs = 12) => {
    const left = { rows: [a.row], message: a.message, targets, links: [] }
    const right = { rows: [b.row], message: b.message, targets, links, related: [{ row: peer, receipt }] }
    const grants = new Map(view.map(m => [m.id, { selection: m === a.message ? left : right,
      current: () => m !== a.message || allowed }]))
    return evidenceNotice(s, view, s.snapshotEvents(), [], { maxRefs, maxBytes: 4096 }, undefined, undefined, grants)
  }
  expect(JSON.stringify(mapped(a.row, `recall:${a.message.id}`, [link], 2)?.note.content)).toContain('2.1 may supersede 1.1')
  expect(JSON.stringify(mapped(a.row, `recall:${a.message.id}`, [link], 1)?.note.content ?? [])).not.toContain('supersede')
  const notice = mapped()
  expect(JSON.stringify(notice?.note.content)).toContain('2.1 may supersede 1.1')
  expect(JSON.stringify(notice?.note.content)).toContain('Lead with the best-supported conclusion')
  expect(JSON.stringify(notice?.note.content)).toContain('not proof of absence')
  const conflict = mapped(a.row, `recall:${a.message.id}`, [link, { ...link, kind: 'add', ids: [...ids].reverse() }])
  const warnings = JSON.stringify(conflict?.note.content)
  expect.soft(warnings).toContain('incompatible hints')
  expect.soft(warnings).not.toContain('may supersede')
  expect.soft(warnings).not.toContain('add:')
  const preference = mapped(a.row, `recall:${a.message.id}`, [{ ...link, kind: 'tendency' }])
  expect.soft(JSON.stringify(preference?.note.content)).toContain('tentative preference')
  expect(JSON.stringify(mapped({ ...a.row, record: { ...a.row.record, revision: 9 } })?.note.content ?? [])).not.toContain('supersede')
  expect(JSON.stringify(mapped(a.row, 'recall:wrong')?.note.content ?? [])).not.toContain('supersede')
  const revision = (to = b.row.record.revision) => {
    const corrections = [{ from: a.row.record, to: { ...b.row.record, revision: to }, kind: 'correction' as const }]
    const grants = new Map([a, b].map(({ row, message }) => [message.id, { current: () => true,
      selection: { message, rows: [row], targets, links: [], corrections } }]))
    return JSON.stringify(evidenceNotice(s, view, s.snapshotEvents(), [], { maxRefs: 2, maxBytes: 2048 },
      undefined, undefined, grants)?.note.content ?? [])
  }
  expect.soft(revision()).toContain('possible correction: 1.1 → 2.1')
  expect(revision()).toContain('latest applicable value')
  expect(revision(91)).not.toContain('possible correction')
  expect(notice?.matches(view)).toBe(true)
  allowed = false
  expect(notice?.matches(view)).toBe(false)
  expect(JSON.stringify(mapped()?.note.content ?? [])).not.toContain('supersede')
})

it('reviews only supported combinations and checks exact, compatible operands without promoting tentative members', () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const session = new SessionStore(ctx).create(SessionId('checked-combination'))
  function review(left: string, right: string, kind: string, pending: string[] = [], assistant = false, incomplete = false) {
    const rows = [left, right].map((content, i) => {
      const source = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: content }] })
      const event = assistant && i === 1
        ? session.append('assistant/message', { turn: 1, step: 1, stream: [],
          message: createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [{ type: 'text', text: content }] }) }, { surfaceOp: 'append' })
        : session.append('user/message', source, { surfaceOp: 'append' })
      const record = new MemoryRecordStore().create({ id: MemoryId(`unit${i}`), kind: 'fact', scope: 'workspace', content,
        sourceRefs: [{ sessionId: session.id, eventSeq: event.seq }] })
      return { record, id: record.id, score: 1, excerpt: content, excerptStart: 0, excerptEnd: content.length }
    })
    const ids = rows.map(r => r.id)
    const message = createUserMessage({ source: { kind: 'continuum-memory', form: 'recall', version: 1, recordIds: ids },
      content: [{ type: 'text', text: renderMemoryWorkingSet('', rows).text }] })
    const links = [{ target: 0, kind, ids }, ...incomplete ? [{ target: 0, kind: 'range-incomplete', ids: [] }] : []]
    const selection = { message, rows, links, targets: [{ text: 'Check', purposes: ['collection'] }],
      collections: [{ target: 0, matched: ids, pending }],
      conditions: [{ target: 0, name: 'completed events and scope', state: 'supported' as const, ids, supplied: false },
        { target: 0, name: 'paired basis', state: 'supported' as const, ids, bases: [ids], supplied: false }] }
    const note = evidenceNotice(session, [message], session.snapshotEvents(), [], { maxRefs: 8, maxBytes: 2048 }, undefined, undefined,
      new Map([[message.id, { selection, current: () => true }]]))
    return JSON.stringify(note?.note.content ?? [])
  }
  expect.soft(review('0.1 kg', '0.2 kg', 'add')).toContain('0.3 kg')
  expect.soft(review('1.2 kg', '0.2 kg', 'split')).toContain('1 kg')
  expect.soft(review('2028-02-28', '2028-03-01', 'interval')).toContain('2 calendar days')
  expect(review('0.1 kg', '0.2 kg', 'add', [], false, true)).toContain('search range incomplete')
  const partial = review('0.1 kg', '0.2 kg', 'add', ['unit1'])
  expect.soft(partial).toContain('membership unconfirmed')
  expect.soft(partial).not.toContain('add:')
  expect.soft(partial).not.toContain('0.3 kg')
  const advice = review('I logged one visit.', 'You should schedule another visit.', 'add', [], true)
  expect.soft(advice).toContain('1.2 assistant')
  expect.soft(advice).toContain('1.2: assistant context')
  for (const text of [partial, advice]) {
    expect.soft(text.match(/completed events and scope: [^;\\]+/gu)).toEqual(['completed events and scope: 1.1'])
    expect.soft(text).not.toContain('paired basis: 1.')
    expect.soft(text).not.toContain('combine 1.1 and 1.2')
  }
  expect.soft(review('1 kg', '2 kg', 'split', ['unit1'])).not.toContain('remainder')
  expect(review('0.1 kg', '0.2 g', 'add')).not.toContain('0.3')
  expect(review('About 0.1 kg', '0.2 kg', 'add')).not.toContain('0.3')
  expect(review('2028-03-01', '2028-02-28', 'interval')).not.toContain('2 calendar days')
})

function paired(first: string, second: string, query: string, kind: string, purposes: string[] = ['time'],
  conditions: EvidenceBatch['conditions'] = []) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const session = new SessionStore(ctx).create(SessionId('retained-and-recalled'))
  const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const entry = (content: string, day: string, i: number) => {
    const message = user(content)
    const event = session.append('user/message', message, { surfaceOp: 'append' })
    const source = { sessionId: session.id, eventSeq: event.seq }
    const record = new MemoryRecordStore().create({ id: MemoryId(`ref${i}`), content, kind: 'fact', scope: 'workspace',
      sourceRefs: [source], sourceTimes: [{ source, role: 'user', sourceSessionIndex: i, messageIndex: 0, rawMessageIndex: 0,
        statementTime: { value: day, raw: day, precision: 'day', granularity: 'session', zone: 'unspecified' } }] })
    return { message, row: { id: record.id, record, score: 1, excerpt: content, excerptStart: 0, excerptEnd: content.length } }
  }
  const a = entry(first, '2028-03-01', 0)
  const b = entry(second, '2028-03-09', 1)
  const input = user(query)
  const rows = [b.row]
  const message = createUserMessage({ source: { kind: 'continuum-memory', form: 'recall', version: 1, recordIds: [b.row.id] },
    content: [{ type: 'text', text: renderMemoryWorkingSet('', rows).text }] })
  const selection = { message, rows, conditions, targets: [{ text: query, purposes }],
    links: kind ? [{ target: 0, kind, ids: [a.row.id, b.row.id] }] : [],
    related: [{ row: a.row, receipt: `message:${a.message.id}` }] }
  const view = [a.message, input, message]
  const notice = evidenceNotice(session, view, session.snapshotEvents(), [], { maxRefs: 8, maxBytes: 4096 }, undefined,
    { corpus: [a.row.record, b.row.record], current: () => true }, new Map([[message.id, { selection, current: () => true }]]))
  const body = notice?.note.content[0]
  if (body?.type !== 'text') throw new Error('Expected the visible source references')
  expect(notice?.matches(view.slice(1))).toBe(false)
  return body.text
}

it('locates consultation and estimate cues without qualifying a separate historical statement', () => {
  const fact = 'I installed the device yesterday, '
  const question = 'should I check if it needs servicing?'
  const note = paired('I asked about the manual.', fact + question, 'Review the device.', 'compare')
  expect.soft(note).not.toMatch(/\bestimate(?:\/| \[)/u)
  expect.soft(note).not.toMatch(/(?:condition|hypothesis|question|suggestion)[^;\n]*?\[0,/u)
  expect.soft(note).toContain(`question [${fact.length},${fact.length + question.length})`)
  const mixed = paired('I installed it; I may need about 8 hours.', 'If it fails, I will replace it.', 'Check.', 'compare')
  expect.soft(mixed).toMatch(/estimate \[16,/u)
  expect.soft(mixed).toMatch(/condition[^;\n]*\[0,/u)
})

it('checks a directed interval using each visible event expression, never the statement or request dates', () => {
  const query = 'How many days passed between the initial inspection and the final delivery?'
  const start = 'I completed the initial inspection yesterday.'
  const end = 'Final delivery was two days ago.'
  const note = paired(start, end, query, 'interval')
  expect.soft(note).toContain('interval U1 to 1.1')
  expect.soft(note).toContain('2028-02-29 → 2028-03-07')
  expect.soft(note).toContain('7 calendar days')
  expect.soft(paired('The inspection was on 2028/02/29.', 'It ended on 2028-03-07.', query, 'interval')).toContain('7 calendar days')
  for (const other of ['It was approximately two days ago.', 'If it arrived two days ago, it qualifies.',
    'It arrived last month.', 'It arrived yesterday or today.', 'It arrived on 2028-02-30.', 'I made a delivery.']) {
    expect.soft(paired(start, other, query, 'interval')).not.toContain('calendar days')
  }
  expect.soft(paired(start, 'It ended on 2028-02-28.', query, 'interval')).not.toContain('calendar days')
})

it('compares uniquely located date expressions conditionally when there is no interval ballot', () => {
  const query = 'How many days elapsed between the initial inspection and the final delivery?'
  const early = 'I completed the initial inspection yesterday. What should I record?'
  const late = 'The final delivery arrived two days ago.'
  const note = paired(early, late, query, '')
  expect.soft(note).toContain('Possible date pair U1 → 1.1')
  expect.soft(note).toContain('if these are the endpoints: 2028-02-29 → 2028-03-07, 7 calendar days')
  expect.soft(paired(early, late, 'How long after the initial inspection was the final delivery?', '')).toContain('7 calendar days')
  expect.soft(paired(early, late, 'How many days before the initial inspection was the final delivery?', '')).not.toContain('calendar days')
  for (const other of ['I asked about the final delivery. A different parcel arrived yesterday.',
    'The initial inspection and final delivery were yesterday.', 'The final delivery may have arrived yesterday.',
    'The final delivery arrived yesterday. We checked today.']) {
    expect.soft(paired(early, other, query, '')).not.toContain('calendar days')
  }
  expect.soft(paired(early, late, query, 'dispute')).not.toContain('calendar days')
  expect.soft(paired(early, late, 'Describe the initial inspection and final delivery.', '')).not.toContain('calendar days')
})

it('binds exact amounts to operations, using the target minus the current amount only for a shortfall', () => {
  const query = 'How much more do I need to reach my goal?'
  const current = 'I currently have 12.75 kg.'
  const target = 'My target is 20 kg.'
  for (const [a, b] of [[current, target], [target, current]] as const) {
    const note = paired(a, b, query, 'compare', ['compare'])
    expect.soft(note).toContain(a === current ? 'shortfall 1.1 minus U1' : 'shortfall U1 minus 1.1')
    expect.soft(note).toContain('if applicable: 7.25 kg')
  }
  expect.soft(paired('I paid $10.15.', 'The second payment was $1.05.', 'Total?', 'add')).toContain('if applicable: $11.2')
  expect.soft(paired('The total was 5.5 kg.', 'I used 1.25 kg.', 'Remaining mass?', 'split')).toContain('if applicable: 4.25 kg')
  expect.soft(paired('I measured 1.20 kg.', 'I measured 1.25 kg.', 'Mean mass?', 'average')).toContain('if applicable: 1.225 kg')
  for (const second of ['My target is about 20 kg.', 'My target is 10 kg or 20 kg.', 'My target is 20 lb.',
    'My target is at least 20 kg.', 'My target is 20 kg/day.', 'My target is 1,200 kg.', 'I have 20 kg.']) {
    expect.soft(paired(current, second, query, 'compare')).not.toContain('if applicable:')
  }
  expect.soft(paired(current, target, 'Compare the weights.', 'compare')).not.toContain('if applicable:')
})

it('keeps missing conditions distinct from denials and checks complementary inputs on the same goal', () => {
  const query = 'How much more do I need to reach my goal?'
  const current = { target: 0, name: 'current amount', state: 'supported' as const, ids: ['ref0'], supplied: false }
  const target = { ...current, name: 'target amount', ids: ['ref1'] }
  const amount = (conditions: EvidenceBatch['conditions']) => paired('I have 4 kg.', 'My target is 8 kg.', query, '', ['compare'], conditions)
  expect.soft(amount([current, target])).toContain('shortfall 1.1 minus U1; if applicable: 4 kg')
  expect.soft(amount([current, { ...target, target: 1 }])).not.toContain('shortfall')
  const gap = { ...target, state: 'unknown' as const, ids: [] }
  const note = amount([gap])
  expect.soft(note).toContain('unverified here: target amount')
  expect.soft(note).toContain('Lead with the best-supported conclusion')
  expect.soft(note).not.toContain('explicit denial')
  const assumed = amount([current, { ...target, supplied: true, ids: [] }])
  expect(assumed).toContain('unverified here: target amount')
  expect(assumed).not.toContain('shortfall')
  expect.soft(amount([gap, target, current])).not.toContain('unverified here: target amount')
  const denied = paired('No deliveries.', 'Another topic.', 'Were there any deliveries?', '', ['fact'],
    [{ ...current, name: 'reported activity', state: 'negative' }])
  expect(denied).toContain('reported activity: U1 (explicit denial; check scope)')
})

it('compares a source calendar range with a rolling request without assigning an exact event date', () => {
  const source = 'The pressure readings were high last month.'
  const header = 'Current Date: 2028/03/15\n'
  const note = paired('Notes.', source, header + 'How many pressure readings were high in the past month?', '', ['collection'])
  expect.soft(note).toContain('rolling month')
  expect.soft(note).toContain('2028-02-15..2028-03-15')
  expect.soft(note).toContain('1.1: 2028-02-01..2028-02-29 overlaps only in part')
  expect.soft(note).toContain('Lead with the best-supported conclusion')
  expect.soft(paired('Notes.', source, header + 'Show pressure readings last month.', '')).not.toContain('overlaps only in part')
  expect.soft(paired('Notes.', source, 'Show pressure readings in the past month.', '')).not.toContain('2028-02-15')
  const end = paired('Notes.', source, 'Current Date: 2028-03-31\nPressure readings over the past month?', '')
  expect.soft(end).toContain('2028-02-29..2028-03-31')
})

it('highlights applicable first-hand constraints for advice without requiring a preference ballot', () => {
  const source = 'I use a portable gauge for pressure readings.'
  const note = paired('Notes.', source, 'What should I use for pressure readings?', '', ['fact'])
  expect.soft(note).toContain('verify access and applicability')
  expect.soft(note).toContain('Lead with the best-supported conclusion')
  expect.soft(paired('Notes.', source, 'Where did I record my pressure readings?', '', ['fact'])).not.toContain('before acting')
})

it('organizes relevant visible statements by request and date without treating overlap as an update', () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const session = new SessionStore(ctx).create(SessionId('dated-views'))
  const messages = ['# Setting\n- The outlet pressure was about 12 kPa yesterday.', 'The branch name is provisional.',
    'Session Date: 2028/04/14\nThe outlet pressure is 15 kPa.', 'What is the outlet pressure?']
    .map(text => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
  const [older, other, newer, request] = messages
  if (!older || !other || !newer || !request) throw new Error('Missing user statement')
  const corpus = messages.map((message, i) => {
    const event = session.append('user/message', message, { surfaceOp: 'append' })
    const ref = { sessionId: session.id, eventSeq: event.seq }
    const block = message.content[0]
    if (block?.type !== 'text') throw new Error('Missing text')
    const day = `2028-04-${12 + i}`
    return new MemoryRecordStore().create({ id: MemoryId(`record${i}`), content: block.text, sourceRefs: [ref], kind: 'fact',
      scope: 'workspace', sourceTimes: [{ source: ref, sourceSessionIndex: i, messageIndex: 0, rawMessageIndex: 0, role: 'user',
        statementTime: { value: day, raw: day, precision: 'day', granularity: 'session', zone: 'unspecified' } }] })
  })
  const record = corpus[0]!
  const row = { id: record.id, record, score: 1, excerptStart: 0, excerptEnd: record.content.length, excerpt: record.content }
  const message = createUserMessage({ source: { kind: 'continuum-memory', form: 'recall', version: 1, recordIds: [record.id] },
    content: [{ type: 'text', text: renderMemoryWorkingSet('', [row]).text }] })
  const selection = { message, rows: [row], targets: [], links: [] }
  const grants = new Map([[message.id, { current: () => true, selection }]])
  const view = [other, newer, request, message]
  const hint = (active: boolean, maxRefs = 8) => evidenceNotice(session, view, session.snapshotEvents(), [],
    { maxRefs, maxBytes: 4096 }, undefined, { corpus, current: () => active }, grants)
  const text = JSON.stringify(hint(true)?.note.content)
  expect.soft(text).toContain('1.1 → U2')
  expect.soft(text).toContain('verify identity')
  expect.soft(text).toContain('heading [0,9)')
  expect.soft(text).toContain('estimate')
  expect.soft(text).toContain('yesterday=2028-04-11 at [')
  expect.soft(text).not.toContain('2028-04-13')
  expect(text).not.toContain('provisional')
  expect(JSON.stringify(hint(true, 1)?.note.content ?? [])).not.toContain('→ U2')
  expect(JSON.stringify(hint(false)?.note.content ?? [])).not.toContain('→ U2')
})

it('keeps status, scope and prerequisites with each original operation, never with a summary', () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const s = new SessionStore(ctx).create(SessionId('operation-receipt'))
  const point = { turn: 1, step: 1 }
  const id = ToolCallId('inspect-target')
  const args = JSON.stringify({ instance: 'private-host', version: 'new-revision' })
  const call = createAssistantMessage({ source: { provider: 'test', model: 'test' },
    content: [{ type: 'tool-call', id, name: 'inspect', arguments: args }] })
  s.append('tool/call', { ...point, callId: id, name: 'inspect', arguments: args })
  const result = createToolResultMessage({ callId: id, isError: false,
    content: [{ type: 'text', text: JSON.stringify({ instance: 'private-host', version: 'other-revision', status: 'accepted' }) }] })
  s.append('tool/result', { ...point, message: result }, { surfaceOp: 'append' })
  const view = [call, result]
  const ids = view.map(m => m.id)
  const notice = evidenceNotice(s, view, s.snapshotEvents(), [{ messages: view, step: 1, lookup: false }],
    { maxRefs: 4, maxBytes: 2048 }, { ...point, current: () => true, groups: [{ ids, priority: 1, uncertain: true }],
      evidence: { phase: 'settled', ruleVersion: '1', requestDigest: 'a', groups: [ids], labels: [['condition', 'result', 'verified']] } })
  const body = JSON.stringify(notice?.note.content)
  expect.soft(body).toContain('accepted, completion unconfirmed')
  expect.soft(body).toContain('version differs')
  expect.soft(body).toContain('instance matches')
  expect.soft(body).toContain('coverage uncertain')
  expect(body).toContain('condition')
  expect(body).toContain('verify access and applicability')
  expect(body).not.toContain('private-host')
  expect(body).not.toContain('other-revision')
  expect(body).not.toContain('verified success')
})

it('does not turn a previous evidence index into a member of an optional history ballot', () => {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  const session = new SessionStore(ctx).create(SessionId('advisory-restore'))
  const history = new ContinuumRequestHistory(ctx, { state: () => ({ enabled: true, mode: 'active', reason: 'ready' }) }, {
    historyRetainTokens: 1024, historyAllowed: () => true, evidencePlan: { mode: 'active', groupedEvidence: true },
  })
  const prompt = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Locate the sensor.' }] })
  const note = createUserMessage({ source: { kind: 'continuum-work', form: 'notice', summary: 'Evidence references' },
    content: [{ type: 'text', text: 'Prior source references.' }] })
  const replies = []
  session.append('turn/start', { turn: 1 })
  for (let step = 1; step <= 6; step++) {
    const point = { turn: 1, step }
    session.append('step/start', point)
    if (step === 1) for (const m of [prompt, note]) session.append('user/message', m, { surfaceOp: 'append' })
    const retainedMessageIds = step === 1 ? [prompt.id, note.id] : [prompt.id]
    const projection = session.append('continuum/history-projection', { ...point, version: 1, retainedMessageIds,
      retainedCount: retainedMessageIds.length, omittedCount: 0, historyRetainTokens: 1024 })
    const dispatch = session.append('llm/dispatch', { ...point, prefixEnd: projection.seq, sessionId: session.id })
    const message = createAssistantMessage({ source: { provider: 'test', model: 'test' }, content: [{ type: 'text', text: 'Checked.' }] })
    const reply = session.append('assistant/message', { ...point, prefixEnd: projection.seq, message, stream: [] }, { surfaceOp: 'append' })
    session.append('llm/dispatch-settled', { sessionId: session.id, dispatchSeq: dispatch.seq, settlementSeq: reply.seq })
    session.append('step/end', point)
    replies.push(message.id)
  }
  const older = history.olderEvidence(session, session.deriveMessages(), { turn: 1, step: 7 })
  expect(older.map(group => group.ids)).toContainEqual([prompt.id, replies[0]])
  expect(older.flatMap(group => group.ids)).not.toContain(note.id)
})

class Adapter extends MockAdapter {
  window = 32768
  override async resolveModel(provider: string, model: string) {
    return { ...await super.resolveModel(provider, model), context: { contextWindow: this.window }, defaultMaxTokens: 2048 }
  }
}

async function load(mode: 'active' | 'off' | 'no-space' | 'failed' | 'review' | 'shared') {
  const enabled = mode !== 'off'
  const root = await mkdtemp(join(tmpdir(), 'evidence-use-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'cordis.yml')
  await writeFile(path, JSON.stringify([
    { id: 'projection', name: 'cordis:projection' }, { id: 'llm', name: 'cordis:llm' }, { id: 'sessions', name: 'cordis:sessions' },
    { id: 'persistence', name: 'cordis:persistence', config: { root: join(root, 'sessions'), compression: 'none' } },
    { id: 'prompt', name: 'cordis:prompt' }, { id: 'tools', name: 'cordis:tools' }, { id: 'agents', name: 'cordis:agents' },
    { id: 'loop', name: 'cordis:loop', config: { agents: [] } },
    { id: 'jev', name: 'cordis:jev', config: { endpoint: 'http://127.0.0.1:1', model: 'fixture' } },
    { id: 'memory', name: 'cordis:memory', config: {
      enabled: true, mode: 'active', admission: mode === 'review' ? 'user-message' : 'explicit', scopes: ['workspace'], evidenceUse: enabled,
      evidencePlan: { mode: 'active', groupedEvidence: mode === 'review' }, historyRetainTokens: mode === 'no-space' ? 1 : mode === 'shared' ? 100 : 2048,
      workContext: { mode: 'active', maxRefs: 32, maxBytes: 4096, maxAgeMs: 60000, advice: false,
        ...(mode === 'shared' ? { turnMemory: { mode: 'active', root: join(root, 'journal') } } : {}) },
    } },
  ]))
  const ctx = await boot('test', path, [], (context) => {
    if (mode === 'review') context.provide('continuumMemorySelector', {
      direct: async (_, text) => [{ text, purposes: ['collection'] }],
      judgeWork: workVotes(() => ({})),
      runtimeConfiguration: () => ({ mode: 'active', selection: 'rank', minRelevance: 0.7, evidenceSelection: true }),
      select: async (_, input) => {
        const ids = input.candidates.map(c => c.id)
        return { mode: 'active', outcome: 'jev', baselineIds: ids, selectedIds: ids, evaluation: {
          ...thresholdEvidence(ids), annotations: ids.map(id => ({ target: 0, kind: 'direct', ids: [id] })),
          collections: [{ target: 0, matched: ids, pending: ids.slice(0, 1) }],
        } }
      },
    } satisfies ContinuumMemorySelector)
    Object.assign(context.loader.builtins, {
      projection: SessionProjectionRegistry, llm: LlmRuntime, sessions: SessionStore, persistence: JsonlSessionPersistence,
      prompt: SystemPrompt, tools: ToolRuntime, agents: AgentRegistry, loop: AgentLoop, jev: Jev, memory: ContinuumMemory,
    })
  })
  onTestFinished(() => ctx.fiber.dispose())
  const recorder = installRequestDispatchRecorder(ctx)
  onTestFinished(() => { recorder() })
  return { ctx, recorder }
}

it('delivers the pending member as a lead, not as a completed count, and rebuilds the actual request', async () => {
  const { ctx, recorder } = await load('review')
  const adapter = new Adapter([textResponse('Noted.'), textResponse('Done.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId('evidence-count')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const old = user('I recorded a pressure test. I installed the gauge, should I check if it works?')
  agent.followup(old)
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const source = agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.id === old.id)
  if (!source) throw new Error('Missing original user statement')
  agent.session.append('user/message', user('Earlier notes.'), { surfaceOp: { op: 'replace', startSeq: source.seq, endSeq: source.seq },
    sourceEventSeqs: [source.seq] })
  agent.followup(user('How many pressure tests did I record?'))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const dispatch = agent.session.snapshotEvents().findLast(e => e.type === 'llm/dispatch')
  if (!dispatch) throw new Error('No dispatch')
  const actual = adapter.requests[1]?.messages
  expect((await buildRequestView(ctx, { sessionId, dispatchSeq: dispatch.seq })).messages).toEqual(actual)
  expect(actual?.some(m => m.source?.kind === 'continuum-memory')).toBe(true)
  const note = actual?.find(m => m.source?.kind === 'continuum-work' && m.source.summary === 'Evidence references')
  const body = JSON.stringify(note?.content)
  expect(body).toContain('1.1: membership unconfirmed')
  expect(body).toContain('Lead with the best-supported conclusion')
  expect(body).not.toContain('completed events and scope: 1.1')
  expect(body).not.toContain('1.1 possible direct support')
  expect(body).toContain('question [51,78)')
})

it.each(['set', 'remove'] as const)('keeps source references when an independent instruction arrives after preparation: %s', async (action) => {
  const { ctx, recorder } = await load('active')
  ctx.tools.register(defineContentToolFixture({ name: 'sample', description: 'Read.', parameters: {},
    async execute() { return [{ type: 'text', text: '32' }] },
  }))
  const adapter = new Adapter([toolCallResponse('probe', 'sample', {}), textResponse('Done.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  const sessionId = SessionId(`instruction-${action}`)
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  const instruction = createUserMessage({ source: { kind: 'agent-instructions', form: 'instructions',
    changes: [{ action, scope: 'workspace' }] } as never, content: [{ type: 'text', text: `Workspace instruction: ${action}` }] })
  ctx.on('agent/pre-step', async ({ step }, next) => {
    const result = await next()
    if (result.kind !== 'enter' || step !== 2) return result
    expect(result.messages.some(m => m.source.kind === 'continuum-work')).toBe(true)
    return { ...result, messages: [instruction, ...result.messages] }
  }, true)
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the reading.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const messages = adapter.requests[1]!.messages
  expect(messages.some(m => m.id === instruction.id)).toBe(true)
  expect(messages.some(m => m.role === 'tool')).toBe(true)
  expect(messages.filter(m => m.source?.kind === 'continuum-work' && m.source.summary === 'Evidence references')).toHaveLength(1)
})

it.each(['active', 'off', 'no-space', 'failed'] as const)('keeps call results and rebuilds the final notice: %s', async (mode) => {
  const enabled = mode !== 'off'
  const delivered = enabled && mode !== 'no-space'
  const { ctx, recorder } = await load(mode)
  ctx.tools.register(defineContentToolFixture({ name: 'inspect', description: 'Read a measurement.',
    parameters: { sensor: { type: 'string', required: true } },
    async execute() {
      if (mode === 'failed') throw new Error('The sensor is unavailable.')
      return [{ type: 'text', text: 'Measured sample' }]
    },
  }))
  const adapter = new Adapter([toolCallResponse('entry-A', 'inspect', { sensor: 'opaque argument' }), textResponse('end'), textResponse('new')])
  ctx.llm.registerAdapter(['recording'], adapter)
  if (mode === 'no-space') adapter.window = 2200
  const sessionId = SessionId('evidence-use')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  for (const text of ['Check the reading.', 'New task.']) {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
    await recorder.whenSettled(sessionId)
  }
  const events = agent.session.snapshotEvents()
  const calls = events.filter(e => e.type === 'llm/dispatch')
  expect(calls).toHaveLength(3)
  const second = adapter.requests[1]!.messages
  expect(second.some(m => m.role === 'tool')).toBe(true)
  const notes = adapter.requests.map(r => r.messages.filter(m => m.source?.kind === 'continuum-work' && m.source.summary === 'Evidence references'))
  expect(notes.map(rows => rows.length)).toEqual([0, delivered ? 1 : 0, 0])
  expect(events.filter(e => e.type === 'user/message' && e.data.source.kind === 'continuum-work'
    && e.data.source.summary === 'Evidence references')).toHaveLength(enabled ? 1 : 0)
  if (delivered) {
    const receipt = events.find(e => e.type === 'tool/result')
    if (!receipt || receipt.type !== 'tool/result') throw new Error('The call has no recorded result.')
    const status = mode === 'failed' ? 'failed attempt' : 'returned; not proof of the intended effect'
    const reference = `Tool result 1: step ${receipt.data.step}, event #${receipt.seq}, ${status}.`
    const expected = 'Evidence references only. Check conditions before combining sources. Distinguish reports, assumptions and inferences.'
      + ' Repeated quotes are not independent evidence.'
    expect(notes[1]![0]!.content).toEqual([{ type: 'text', text: `${expected}\n${reference}` }])
    const text = JSON.stringify(notes[1]![0]!.content)
    expect(text).toContain('Tool result 1')
    expect(text).toContain(mode === 'failed' ? 'failed attempt' : 'not proof')
    expect(text).not.toContain('Measured sample')
    expect(text).not.toContain('opaque argument')
  }
  for (const [i, call] of calls.entries()) {
    const visible = (await buildRequestView(ctx, { sessionId, dispatchSeq: call.seq })).messages
    expect(visible).toEqual(adapter.requests[i]?.messages)
    const projection = events[call.data.prefixEnd]
    expect(projection?.type).toBe('continuum/history-projection')
    if (projection?.type === 'continuum/history-projection') expect(projection.data.omittedCount).toBeGreaterThanOrEqual(0)
  }
})

it('charges the evidence notice before adding a task note to the same allowance', async () => {
  const { ctx, recorder } = await load('shared')
  ctx.tools.register(defineContentToolFixture({ name: 'sample', description: 'Read.', parameters: {},
    async execute() { return [{ type: 'text', text: '32' }] },
  }))
  const adapter = new Adapter([toolCallResponse('a', 'sample', {}), textResponse('Done.')])
  ctx.llm.registerAdapter(['recording'], adapter)
  adapter.window = 2240
  const sessionId = SessionId('shared-allowance')
  const agent = await ctx.agentLoop.create(sessionId, { provider: 'recording', model: 'recording' })
  ctx.continuumMemory.registerWorkAuthority?.({ verify: () => ({ facts: ['Calibrated.'], basis: 'Report' }) })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check.' }] }))
  await agent.whenIdle()
  await recorder.whenSettled(sessionId)
  const notes = adapter.requests[1]!.messages.filter(m => m.source?.kind === 'continuum-work')
  expect(notes.map(m => m.source?.kind === 'continuum-work' && m.source.summary)).toEqual(['Evidence references'])
})
