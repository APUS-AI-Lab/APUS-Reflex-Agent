import { afterEach, expect, it, vi } from 'vitest'
import {
  cancelTerminalBenchTrace, getTerminalBenchTraceStatus, getTerminalBenchTraceVersions, submitTerminalBenchTrace,
} from '../src/client/terminalbench/trace-client.ts'

afterEach(() => { vi.unstubAllGlobals() })

const requestId = 'b'.repeat(32)
const traceId = 'a'.repeat(32)
const receipt = { traceId, sessionId: `trace-${requestId}`, datasetVersion: 'TB40', caseId: 'sample' }

it('uses the independent trace route for capabilities, submission and status', async () => {
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ versions: ['TB40', 'TB41'] }))
    .mockResolvedValueOnce(Response.json(receipt, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ state: 'ready', executionStatus: 'running' }))
  vi.stubGlobal('fetch', send)
  const signal = new AbortController().signal
  expect(await getTerminalBenchTraceVersions(signal)).toEqual(['TB40', 'TB41'])
  expect(await submitTerminalBenchTrace('Official query', requestId)).toEqual({ kind: 'accepted', receipt })
  expect(await getTerminalBenchTraceStatus(traceId, signal)).toEqual({ state: 'ready', executionStatus: 'running' })
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    '/api/terminalbench/trace', '/api/terminalbench/trace', `/api/terminalbench/trace?traceId=${traceId}`,
  ])
  expect(send.mock.calls.every(([, init]) => init?.credentials === 'same-origin')).toBe(true)
  expect(JSON.stringify(send.mock.calls)).not.toContain('evaluation')
})

it('returns ambiguity for an explicit version selection and cancels the original trace', async () => {
  const candidates = [{ datasetVersion: 'TB40', caseId: 'sample' }, { datasetVersion: 'TB41', caseId: 'sample' }]
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: 'ambiguous_query', candidates }, { status: 409 }))
    .mockResolvedValueOnce(Response.json(receipt, { status: 202 }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
  vi.stubGlobal('fetch', send)
  expect(await submitTerminalBenchTrace('same', requestId)).toEqual({ kind: 'ambiguous', candidates })
  expect(await submitTerminalBenchTrace('same', requestId, candidates[0])).toEqual({ kind: 'accepted', receipt })
  await cancelTerminalBenchTrace(traceId)
  const body = send.mock.calls[1]?.[1]?.body
  if (typeof body !== 'string') throw new TypeError('Expected a JSON request body')
  expect(JSON.parse(body)).toEqual({ query: 'same', requestId, selection: candidates[0] })
  expect(send.mock.calls[2]?.[1]?.method).toBe('DELETE')
})

it('rejects a session that does not use the trace identity', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ...receipt, sessionId: 'session-other' }, { status: 202 })))
  await expect(submitTerminalBenchTrace('query', requestId)).rejects.toThrow('Invalid TerminalBench trace receipt')
})
