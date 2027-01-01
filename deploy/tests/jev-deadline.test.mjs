// Run with node --import tsx/esm --test after building both plugins, as in the Web deployment.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '../../vendor/cordis/lib/index.js'
import Jev from '../../packages/experimental/apus-dsh-jev-plugin/lib/index.js'
import { admitContinuumMemory } from '../../packages/experimental/continuum-jev/lib/index.js'

const model = 'APUS-Reflex2.1'
const config = {
  tagsPath: fileURLToPath(new URL('../../packages/experimental/continuum-jev/config/l1-memory-tags-interface-children.json', import.meta.url)),
  mode: 'active', selection: 'rank', timeoutMs: 180000, maxRequestBytes: 131072, sessionDataClasses: ['workspace'],
  privacyPolicy: { mode: 'controlled', approvedRemoteIds: ['fixture'], approvedRemoteDataClasses: ['workspace'] },
  singleQuestionTags: true, compactNativeTags: true, batchTagScoring: true, noMatchTags: true, batchTagConcurrency: 4,
}

async function setup(t) {
  const ctx = new Context()
  const pending = Promise.withResolvers()
  const calls = []
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    assert.equal(req.url, '/v1/systemone')
    assert.equal(body.model, model)
    calls.push(body)
    if (body.questions.intent) { pending.resolve(); return }
    const keys = Object.keys(body.questions.m0.criteria)
    assert.equal(keys.length, 51)
    if (text.includes('unavailable')) { res.writeHead(503).end(); return }
    const probabilities = Object.fromEntries(keys.map(k => [k, k === 'no_match' ? 0.5 : 0.01]))
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ model, object: 'structured_decision', answers: {
      m0: { type: 'choice', choice: 'no_match', confidence: 0.5, probabilities },
    }, usage: { input_tokens: 1800, output_tokens: 0 } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await ctx.fiber.dispose()
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  await ctx.plugin(Jev, { endpoint: `http://127.0.0.1:${server.address().port}/v1`, model, protocol: 'openjev', providerId: 'fixture',
    strictStructuredDecision: true, stopOnProviderFailure: true, maxConcurrentRequests: 128, maxConcurrentPerSession: 4,
    maxInFlightBytes: 67108864, maxRequestBytes: 131072, questionsPerRequest: 4 })
  const admit = (id, agent) => admitContinuumMemory(ctx.jev, config,
    { candidates: [{ id, content: `Synthetic record: ${id}` }], writeId: id, preserveRecord: true }, undefined, async () => 1, agent)
  return { ctx, pending, calls, admit }
}

test('the Web loader preserves HTTP status and distinguishes a stopped client from the original gateway error', async t => {
  const { ctx, calls, admit } = await setup(t)
  const failed = await admit('unavailable', {})
  assert.equal(failed.reason, 'provider-error')
  assert.equal(failed.failure, 'http')
  assert.equal(failed.httpStatus, 503)
  assert.equal(ctx.jev.isReady(), false)
  const blocked = await admit('next', {})
  assert.equal(blocked.failure, 'rate-limited')
  assert.equal(blocked.httpStatus, undefined)
  assert.equal(calls.length, 1)
})

test('a skill deadline leaves all sixteen Web sessions able to score four independent messages', { timeout: 15000 }, async t => {
  const { ctx, calls, pending, admit } = await setup(t)
  const deadline = new AbortController()
  const reason = new DOMException('System3 Skill deadline exceeded', 'TimeoutError')
  const first = ctx.jev.decide({ model, state: { input: 'Synthetic task.' }, questions: { intent: {
    type: 'choice', instructions: 'Select a task.', criteria: { a: 'A', b: 'B', c: 'C', d: 'D', e: 'E', f: 'F' },
  } } }, deadline.signal)
  await Promise.race([pending.promise, first.then(() => assert.fail('missing skill request'))])
  const timer = setTimeout(() => deadline.abort(reason), 3000)
  try { await assert.rejects(first, error => error === reason) } finally { clearTimeout(timer) }
  assert.equal(ctx.jev.isReady(), true)
  const owners = Array.from({ length: 16 }, () => ({}))
  const results = await Promise.all(owners.flatMap((agent, i) => Array.from({ length: 4 }, (_, k) => admit(`record-${i}-${k}`, agent))))
  assert.equal(calls.length, 65)
  for (const row of results) {
    assert.equal(row.reason, 'judged')
    assert.equal(row.request.state.protocol, 'systemone_choice_no_match_v2')
    assert.equal(Object.keys(row.response.answers.m0.probabilities).length, 51)
  }
})
