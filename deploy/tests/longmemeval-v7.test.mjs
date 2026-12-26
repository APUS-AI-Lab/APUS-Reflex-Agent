// Run with node --test after building the Cordis include and loader packages.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { load } from 'js-yaml'
import { applyEntryPatches, entryListSchema } from '../../vendor/include/lib/index.js'
import { interpolate } from '../../vendor/loader/lib/index.js'

function patch(name) {
  return load(readFileSync(new URL(`../${name}.patch.yml`, import.meta.url), 'utf8'), { schema: entryListSchema })
}

function assemble(layers, env = {}) {
  const base = ['llm-pi-ai', 'sdk-jsonrpc-server', 'session-telemetry-otel'].map(id => ({ id }))
  // Like app-boot, give each composition its own inserted rows: later patches mutate those rows.
  const rows = applyEntryPatches(base, structuredClone(layers.flat()), (message, id) => assert.fail(`${message}: ${id}`))
  const ctx = { process: { env: { JEV_PROTOCOL: 'openjev', CONTINUUM_MEMORY_USER_PARTITION: 'test-partition',
    CONTINUUM_MEMORY_INDEX_PATH: '/test/records.sqlite', ...env } } }
  return id => interpolate(ctx, rows.find(row => row.id === id).config)
}

test('the enabled SDK pairs evidence planning with working memory without changing the gateway timeout', () => {
  const config = assemble([patch('evaluation')], { LLM_REQUEST_TIMEOUT_MS: '2400000' })
  const memory = config('continuum-memory')
  assert.equal(memory.evidenceCoverageMode, 'active')
  assert.equal(memory.evidencePlan.mode, 'active')
  assert.equal(memory.workContext.mode, 'active')
  assert.deepEqual(memory.workContext.historyRetainRange, { min: 4096, max: 16384 })
  assert.equal(config('continuum-jev').workDecision.mode, 'active')
  assert.equal(config('continuum-jev').relevanceConcurrency, 2)
  assert.equal(config('jev').maxConcurrentPerSession, 2)
  assert.equal(config('jev').maxConcurrentRequests, 4)
  const gateway = config('llm-pi-ai').providers.gateway
  assert.equal(gateway.timeoutMs, 2400000)
  assert.deepEqual(gateway.defaultInput, ['text', 'image'])
  assert.deepEqual(gateway.models[0].input, gateway.defaultInput)
  const chat = assemble([patch('evaluation')], { JEV_PROTOCOL: 'chat-completions' })
  assert.equal(chat('jev').maxConcurrentPerSession, undefined)
})

test('the v7 layer bounds each instance and keeps the evaluation session isolated', () => {
  const base = patch('evaluation')
  const v7 = patch('longmemeval-v7')
  const config = assemble([base, v7])
  const memory = config('continuum-memory')
  assert.deepEqual(memory.sessionIndexPool, { maxOpen: 16, maxReaders: 8, maxWriters: 8 })
  assert.equal(memory.sharing, 'session')
  assert.equal(memory.userPartition, 'test-partition')
  assert.equal(memory.indexPath, '/test/records.sqlite')
  assert.equal(memory.historyReplayConcurrency, 16)
  assert.equal(memory.conflict.presentation, true)
  const standard = assemble([base])
  for (const key of ['workContext', 'evidencePlan', 'evidenceCoverageMode']) {
    assert.deepEqual(memory[key], standard('continuum-memory')[key])
  }
  const rank = config('continuum-normalization')
  assert.deepEqual([rank.workerCount, rank.reservedQueryWorkers, rank.maxPendingRequests], [40, 8, 192])
  assert.deepEqual([rank.queueTimeoutMs, rank.startupTimeoutMs, rank.timeoutMs, rank.requestTimeoutMs], [3000, 3000, 6000, 6000])
  const jev = config('jev')
  assert.deepEqual([jev.maxConcurrentRequests, jev.maxConcurrentPerSession, jev.questionsPerRequest], [16, 8, 4])
  assert.equal(jev.stopOnProviderFailure, true)
  const selector = config('continuum-jev')
  assert.deepEqual(selector.workDecision, standard('continuum-jev').workDecision)
  assert.deepEqual(selector.privacyPolicy, standard('continuum-jev').privacyPolicy)
  assert.equal(selector.noMatchTags, true)
  assert.equal(selector.singleQuestionTags, true)
  assert.equal(selector.batchTagScoring, true)
  assert.equal(standard('continuum-normalization').workerCount, 3)
  const limited = assemble([base, v7], { JEV_MAX_CONCURRENT_REQUESTS: '6', CONTINUUM_MEMORY_ENABLED: 'false', CONTINUUM_JEV_MODE: 'off' })
  assert.equal(limited('jev').maxConcurrentRequests, 6)
  assert.equal(limited('continuum-memory').enabled, false)
  assert.equal(limited('continuum-jev').mode, 'off')
})
