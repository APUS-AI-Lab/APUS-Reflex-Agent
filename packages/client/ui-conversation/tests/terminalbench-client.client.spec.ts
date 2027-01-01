import { afterEach, expect, it, vi } from 'vitest'
import { getTerminalBenchStatus, getTerminalBenchVersion, submitTerminalBench } from '../src/client/terminalbench/client.ts'

afterEach(() => { vi.unstubAllGlobals() })

const jobId = 'f'.repeat(32)
const sessionId = `session-${jobId}`

it('uses same-origin authentication for discovery, submit and job status', async () => {
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ version: 'TB41' }))
    .mockResolvedValueOnce(Response.json({ jobId, sessionId }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ state: 'ready' }))
  vi.stubGlobal('fetch', send)
  const signal = new AbortController().signal
  expect(await getTerminalBenchVersion(signal)).toBe('TB41')
  expect(await submitTerminalBench('Official query', jobId)).toEqual({ jobId, sessionId })
  expect(await getTerminalBenchStatus(jobId, signal)).toBe('ready')
  expect(send.mock.calls.map(([url, options]) => [url, options?.credentials, options?.headers])).toEqual([
    ['/api/terminalbench', 'same-origin', undefined],
    ['/api/terminalbench', 'same-origin', { 'Content-Type': 'application/json' }],
    [`/api/terminalbench?jobId=${jobId}`, 'same-origin', undefined],
  ])
  expect(send.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ query: 'Official query', requestId: jobId }))
})

it('does not open a mismatched session or show an unadvertised version', async () => {
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ version: 'local' }))
    .mockResolvedValueOnce(Response.json({ jobId, sessionId: 'unrelated-session' }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ state: 'unknown' }))
  vi.stubGlobal('fetch', send)
  const signal = new AbortController().signal
  await expect(getTerminalBenchVersion(signal)).resolves.toBeUndefined()
  await expect(getTerminalBenchVersion(signal)).resolves.toBeUndefined()
  await expect(submitTerminalBench('Official query', jobId)).rejects.toThrow('Invalid TerminalBench job receipt')
  await expect(getTerminalBenchStatus(jobId, signal)).rejects.toThrow('Invalid TerminalBench job status')
})
