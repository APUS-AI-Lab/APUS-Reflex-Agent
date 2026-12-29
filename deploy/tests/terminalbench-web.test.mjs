import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const jobId = 'a'.repeat(32)
const requestId = 'b'.repeat(32)
const query = 'Run the configured sample.'
const sha = 'fc36ff2db01ccc09eeb2b272959275612818c1e9797127c5b957777668ac3408'
const moduleUrl = new URL('../terminalbench-web.mjs', import.meta.url)
const at = 'http://web.example/api/terminalbench'

async function setup(t, reply = () => Response.json({ job_id: jobId }, { status: 202 }), options = {}) {
  assert.ok(existsSync(moduleUrl), 'the authenticated Web connection has no TerminalBench submission provider')
  const { createTerminalBenchRoute } = await import(moduleUrl.href)
  const directory = mkdtempSync(join(tmpdir(), 'tb-web-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const manifest = join(directory, 'cases.json')
  writeFileSync(manifest, JSON.stringify({ sample: sha }))
  const calls = []
  const route = createTerminalBenchRoute({
    DSH_ATTACHED_TB_VERSION: 'TB40', DSH_ATTACHED_TB_EXEC_ORIGIN: 'http://127.0.0.1:19144',
    DSH_ATTACHED_TB_CASE_MANIFEST: manifest, DSH_WEB_TB_HUB_ORIGIN: 'http://hub.example:8080',
    PIPELINE_API_TOKEN: 'pipeline-test-token', AUTOEVAL_CALLBACK_TOKEN: 'hub-test-token',
    ...options.env,
  }, options.sessionExists ?? (async () => false), async (url, init) => {
    calls.push({ url: String(url), ...init })
    return reply(String(url), init)
  })
  const submit = (body, init = {}) => route.fetch(new Request(at, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...init,
  }))
  return { route, calls, submit }
}

test('the approved query registers a single TB40 case and returns its Harbor session', async t => {
  const { route, calls, submit } = await setup(t)
  const capabilities = await route.fetch(new Request(at))
  assert.deepEqual(await capabilities.json(), { version: 'TB40' })
  const response = await submit({ query: `\n${query}\n`, requestId })
  assert.equal(response.status, 202)
  assert.deepEqual(await response.json(), { jobId, sessionId: `session-${jobId}` })
  assert.deepEqual(calls.map(call => call.url), ['http://hub.example:8080/v1/evaluations', 'http://127.0.0.1:19144/jobs'])
  const registered = JSON.parse(calls[0].body)
  const submitted = JSON.parse(calls[1].body)
  assert.equal(registered.dataset_version, 'TB40')
  assert.deepEqual(registered.expected_case_ids, ['sample'])
  assert.equal(registered.evaluation_id, submitted.evaluation_id)
  assert.equal(submitted.case_id, 'sample')
  assert.equal(submitted.request_id, `web-tb-${requestId}`)
  assert.equal(submitted.query, undefined)
  assert.equal(calls[0].headers.authorization, 'Bearer hub-test-token')
  assert.equal(calls[1].headers.authorization, 'Bearer pipeline-test-token')
  await submit({ query, requestId })
  assert.equal(calls[3].body, calls[1].body)
})

test('execution-only Web submit uses a separate Harbor path without contacting the Hub', async t => {
  const options = { env: { DSH_WEB_TB_EXECUTION_ONLY: 'true', DSH_WEB_TB_HUB_ORIGIN: '', AUTOEVAL_CALLBACK_TOKEN: '' } }
  const { route, calls, submit } = await setup(t, () => Response.json({ job_id: jobId }, { status: 202 }), options)
  assert.deepEqual(await (await route.fetch(new Request(at))).json(), { version: 'TB40' })
  const response = await submit({ query, requestId })
  assert.equal(response.status, 202)
  assert.deepEqual(await response.json(), { jobId, sessionId: `session-${jobId}` })
  assert.deepEqual(calls.map(call => call.url), ['http://127.0.0.1:19144/execution-jobs'])
  const job = JSON.parse(calls[0].body)
  assert.equal(job.case_id, 'sample')
  assert.equal(job.execution_only, true)
  assert.equal(job.query, undefined)
})

test('execution-only Web submit never falls back to the scored route', async t => {
  const { calls, submit } = await setup(t, () => new Response(null, { status: 404 }), {
    env: { DSH_WEB_TB_EXECUTION_ONLY: 'true' },
  })
  assert.equal((await submit({ query, requestId })).status, 502)
  assert.deepEqual(calls.map(call => call.url), ['http://127.0.0.1:19144/execution-jobs'])
})

test('copying the official Markdown with its leading canary selects the same task', async t => {
  const { calls, submit } = await setup(t)
  const withCanary = `<!-- harbor-canary GUID fixture -->\r\n\r\n${query}\r\n`
  assert.equal((await submit({ query: withCanary, requestId })).status, 202)
  assert.equal(JSON.parse(calls[1].body).case_id, 'sample')
  assert.equal((await submit({ query: `${query}\n<!-- harbor-canary GUID fixture -->`, requestId })).status, 422)
})

test('unrecognized or oversized input never reaches other services', async t => {
  const { calls, submit } = await setup(t)
  assert.equal((await submit({ query: 'Not an approved instruction.', requestId })).status, 422)
  assert.equal((await submit({ query, requestId, endpoint: 'http://not-approved.example' })).status, 400)
  assert.equal((await submit({ query: '字'.repeat(100_000), requestId })).status, 413)
  assert.equal((await submit({ query, requestId: 'different' })).status, 400)
  assert.equal(calls.length, 0)
})

test('registration failure does not create a Harbor job', async t => {
  const { calls, submit } = await setup(t, () => new Response(null, { status: 503 }))
  const response = await submit({ query, requestId })
  assert.equal(response.status, 502)
  assert.deepEqual(await response.json(), { error: 'registration_failed' })
  assert.equal(calls.length, 1)
})

test('job state waits for the actual Web Session and does not expose unrelated jobs', async t => {
  let ready = false
  let status = 'running'
  let owner = `web-tb-${requestId}`
  const { route, calls } = await setup(t, () => Response.json({
    job_id: jobId, session_id: `session-${jobId}`, status,
    request_id: owner, dataset_version: 'TB40', secret_fixture: 'not a browser field',
  }), { sessionExists: async id => id === `session-${jobId}` && ready })
  const read = () => route.fetch(new Request(`${at}?jobId=${jobId}`))
  assert.deepEqual(await (await read()).json(), { state: 'waiting' })
  ready = true
  assert.deepEqual(await (await read()).json(), { state: 'ready' })
  ready = false
  status = 'failed'
  assert.deepEqual(await (await read()).json(), { state: 'failed' })
  owner = 'not-a-web-job'
  assert.equal((await read()).status, 404)
  assert.equal((await route.fetch(new Request(`${at}?jobId=wrong`))).status, 400)
  assert.equal(calls.length, 4)
})

test('the Web broker rejects a non-loopback pipeline address at startup', async t => {
  await assert.rejects(setup(t, undefined, { env: { DSH_ATTACHED_TB_EXEC_ORIGIN: 'http://example.test:19144' } }), /loopback/)
})
