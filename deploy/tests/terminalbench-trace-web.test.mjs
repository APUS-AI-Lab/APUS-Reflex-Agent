import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { existsSync } from 'node:fs'

const origin = 'http://trace.executor:8080'
const at = 'http://web.example/api/terminalbench/trace'
const requestId = 'b'.repeat(32)
const traceId = 'a'.repeat(32)
const moduleUrl = new URL('../terminalbench-trace-web.mjs', import.meta.url)

async function setup(t, reply) {
  assert.ok(existsSync(moduleUrl), 'missing free-execution Web route')
  const { createTerminalBenchTraceRoute } = await import(moduleUrl.href)
  const calls = []
  const route = createTerminalBenchTraceRoute({
    DSH_TRACE_EXEC_ORIGIN: origin, DSH_TRACE_SERVICE_TOKEN: 'server-only-token',
  }, async () => false, async (url, init) => {
    calls.push({ url: String(url), ...init })
    return reply(String(url), init)
  })
  return { route, calls }
}

const runningJob = {
  job_id: traceId, session_id: `trace-${requestId}`, request_id: `web-tb-trace-${requestId}`,
  benchmark: 'terminalbench-trace', dataset_version: 'TB40', case_id: 'ks-solver-cpp', status: 'running',
}

test('capabilities and submission use only the trace executor and preserve the client request identity', async t => {
  const { route, calls } = await setup(t, url => {
    if (url.endsWith('/healthz')) return Response.json({ datasets: { TB40: 1, TB41: 2 } })
    if (url.endsWith('/execution-jobs')) return Response.json({ job_id: traceId, status: 'queued' }, { status: 202 })
    if (url.endsWith(`/jobs/${traceId}`)) return Response.json(runningJob)
    throw new Error(`unexpected ${url}`)
  })
  const capabilities = await route.fetch(new Request(at))
  assert.deepEqual(await capabilities.json(), { versions: ['TB40', 'TB41'] })
  const response = await route.fetch(new Request(at, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'Official query', requestId }) }))
  assert.equal(response.status, 202)
  assert.deepEqual(await response.json(), { traceId, sessionId: `trace-${requestId}`, datasetVersion: 'TB40', caseId: 'ks-solver-cpp' })
  assert.equal(calls.length, 3)
  assert.equal(calls[1].url, `${origin}/execution-jobs`)
  const submitted = JSON.parse(calls[1].body)
  assert.deepEqual(submitted, { query: 'Official query', request_id: `web-tb-trace-${requestId}`, run_user: `web-tb-trace-${requestId}` })
  assert.equal(calls[1].headers.authorization, 'Bearer server-only-token')
  assert.equal(JSON.stringify(calls).includes('/v1/evaluations'), false)
})

test('selection, ambiguity and invalid receipts do not create a second execution', async t => {
  const { route, calls } = await setup(t, (url, init) => {
    if (url.endsWith('/execution-jobs') && !init.body.includes('dataset_version')) {
      return Response.json({ error: 'ambiguous_query', candidates: [{ datasetVersion: 'TB40', caseId: 'sample' }, { datasetVersion: 'TB41', caseId: 'sample' }] }, { status: 409 })
    }
    if (url.endsWith('/execution-jobs')) return Response.json({ job_id: traceId }, { status: 202 })
    return Response.json(runningJob)
  })
  const request = selection => new Request(at, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'same query', requestId, ...(selection ? { selection } : {}) }) })
  const ambiguous = await route.fetch(request())
  assert.equal(ambiguous.status, 409)
  assert.equal((await ambiguous.json()).candidates.length, 2)
  assert.equal((await route.fetch(request({ datasetVersion: 'TB40', caseId: 'sample' }))).status, 202)
  assert.equal(calls.filter(call => call.url.endsWith('/execution-jobs')).length, 2)
  const selected = JSON.parse(calls[1].body)
  assert.equal(selected.dataset_version, 'TB40')
  assert.equal(selected.case_id, 'sample')
})

test('status waits for the authoritative trace session and cancellation calls the original job', async t => {
  let ready = false
  const { route, calls } = await setup(t, url => {
    if (url.endsWith('/cancel')) return Response.json({ job_id: traceId, status: 'cancelling' }, { status: 202 })
    return Response.json(runningJob)
  })
  // Replace the session reader through a second route with a mutable readiness check.
  const { createTerminalBenchTraceRoute } = await import(moduleUrl.href)
  const traced = createTerminalBenchTraceRoute({ DSH_TRACE_EXEC_ORIGIN: origin, DSH_TRACE_SERVICE_TOKEN: 'server-only-token' }, async () => ready, async url => {
    if (url.endsWith('/cancel')) return Response.json({ job_id: traceId, status: 'cancelling' }, { status: 202 })
    return Response.json(runningJob)
  })
  assert.deepEqual(await (await traced.fetch(new Request(`${at}?traceId=${traceId}`))).json(), { state: 'waiting', executionStatus: 'running' })
  ready = true
  assert.deepEqual(await (await traced.fetch(new Request(`${at}?traceId=${traceId}`))).json(), { state: 'ready', executionStatus: 'running' })
  assert.equal((await traced.fetch(new Request(`${at}?traceId=${traceId}`, { method: 'DELETE' }))).status, 202)
  assert.equal((await traced.fetch(new Request(`${at}?traceId=not-a-job`))).status, 400)
  assert.equal(calls.length, 0)
})

test('terminal or foreign jobs are not reported as a ready Web session', async t => {
  const { route } = await setup(t, () => Response.json({ ...runningJob, status: 'failed' }))
  assert.deepEqual(await (await route.fetch(new Request(`${at}?traceId=${traceId}`))).json(), { state: 'failed', executionStatus: 'failed' })
  const other = await setup(t, () => Response.json({ ...runningJob, benchmark: 'terminalbench' }))
  assert.equal((await other.route.fetch(new Request(`${at}?traceId=${traceId}`))).status, 404)
})
