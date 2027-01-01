import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { longTaskRows, verify } from '../deepswe-memory.mjs'
import { test } from 'node:test'
import { load } from 'js-yaml'
import { applyEntryPatches, entryListSchema } from '../../vendor/include/lib/index.js'
import { interpolate } from '../../vendor/loader/lib/index.js'

const read = name => load(readFileSync(new URL(`../${name}.patch.yml`, import.meta.url), 'utf8'), { schema: entryListSchema })
const env = { CONTINUUM_MEMORY_ENABLED: 'true', CONTINUUM_MEMORY_MODE: 'active', CONTINUUM_JEV_MODE: 'active',
  APUS_LONG_TASK: '1', CONTINUUM_TURN_MEMORY: '1', CONTINUUM_TURN_MEMORY_ROOT: '/sdk-state/work-journal',
  CONTINUUM_MEMORY_INDEX_PATH: '/sdk-state/index/records.sqlite', CONTINUUM_MEMORY_USER_PARTITION: 'new-run',
  CONTINUUM_JEV_WORK_MAX_WAIT_MS: '12000', CONTINUUM_JEV_RECALL_CLOCK: 'active-time', CONTINUUM_JEV_MAX_RECALL_QUESTIONS: '4096' }
function compose(last) {
  const base = ['llm-pi-ai', 'sdk-jsonrpc-server', 'session-telemetry-otel'].map(id => ({ id }))
  return applyEntryPatches(base, [...read('evaluation'), ...last], () => assert.fail('Unknown plugin'))
}

test('the final SDK layer keeps long-task recall and trajectory summaries together', () => {
  const result = compose(longTaskRows())
  verify(result, env)
  const resolved = structuredClone(result)
  for (const row of resolved) if (row.name?.startsWith('/workspace/')) row.name = `file://${row.name}`
  verify(resolved, env)
  const cfg = id => interpolate({ process: { env } }, result.find(row => row.id === id).config)
  const selector = cfg('continuum-jev')
  assert.equal(selector.recallTimeoutMs, 60000)
  assert.equal(selector.recallClock, 'per-recall')
  assert.equal(selector.recallPacing, undefined)
  assert.equal(selector.workDecision.maxWaitMs, 12000)
  assert.equal(selector.maxRecallQuestions, 1024)
  assert.equal(cfg('jev').timeoutMs, 45000)
  assert.equal(cfg('continuum-memory').maxPostingRows, 32768)
  assert.equal(cfg('continuum-memory').sharing, 'session')
  assert.equal(cfg('continuum-memory').evidenceUse, true)
  const work = cfg('continuum-memory').workContext
  assert.equal(work.longTaskEvidence, true)
  assert.deepEqual(work.turnMemory.summary, { maxCalls: 'unlimited', maxTokens: 1024, timeoutMs: 60000 })
  assert.equal(work.turnMemory.revisitAfterSteps, 5)
})

test('requires timed delivery checks even without optional environment defaults', () => {
  const rows = compose(longTaskRows())
  const supervision = rows.find(r => r.id === 'system3').config.processSupervision
  assert.deepEqual(interpolate({ process: { env } }, supervision).longTask,
    { budgetMs: 10800000, reserveMs: 1800000 })
  assert.equal(rows.find(r => r.id === 'continuum-memory').config.workContext.historyRetainRange, undefined)
  for (const disabled of [false, { intervalSteps: 0, timeoutMs: 15000 }]) {
    supervision.autoCommit = disabled
    assert.throws(() => verify(rows, env), /配置/)
  }
  assert.throws(() => verify(compose(longTaskRows()), { ...env, SYSTEM3_LONG_TASK_BUDGET_MS: 'invalid' }), /配置/)
})

test('refuses a later layer that restores turn budgets, adds pacing or silently drops the work chain', () => {
  for (const mutate of [
    rows => { delete rows.find(r => r.id === 'continuum-jev').config.recallClock },
    rows => { rows.find(r => r.id === 'continuum-jev').config.recallPacing = { initialMs: 45000, refillMs: 600, minimumMs: 12000 } },
    rows => { rows.find(r => r.id === 'continuum-jev').config.recallClock = 'active-time' },
    rows => { rows.find(r => r.id === 'continuum-jev').config.recallTimeoutMs = 360000 },
    rows => { rows.find(r => r.id === 'continuum-jev').config.maxRecallQuestions = 4096 },
    rows => { rows.find(r => r.id === 'continuum-memory').config.workContext.turnMemory.summary.stepsPerCall = 20 },
    rows => { delete rows.find(r => r.id === 'continuum-memory').config.workContext.turnMemory },
    rows => { rows.find(r => r.id === 'continuum-memory').config.workContext.turnMemory.summary.maxCalls = 2 },
    rows => { rows.find(r => r.id === 'continuum-jev').config.workDecision.maxWaitMs = 4000 },
    rows => { rows.find(r => r.id === 'continuum-memory').name = 'incorrect-plugin' },
    rows => { rows.push(rows.find(r => r.id === 'jev')) },
  ]) {
    const rows = compose(longTaskRows())
    mutate(rows)
    assert.throws(() => verify(rows, env), /配置/)
  }
})

test('respects lower Jev concurrency limits and leaves the original profile alone', () => {
  const rows = compose(longTaskRows())
  const jev = interpolate({ process: { env: { ...env, JEV_MAX_CONCURRENT_REQUESTS: '3' } } }, rows.find(r => r.id === 'jev').config)
  assert.equal(jev.maxConcurrentRequests, 3)
  assert.equal(jev.maxConcurrentPerSession, 3)
  const ordinary = compose(read('longmemeval-v7'))
  assert.throws(() => verify(ordinary, env), /配置/)
  assert.equal(ordinary.find(r => r.id === 'continuum-jev').config.recallTimeoutMs, 450000)
})

test('rejects disabled memory or a missing private index even when the YAML matches', () => {
  const rows = compose(longTaskRows())
  for (const override of [{ CONTINUUM_MEMORY_ENABLED: 'false' }, { CONTINUUM_JEV_MODE: 'shadow' },
    { CONTINUUM_MEMORY_MODE: 'off' }, { CONTINUUM_MEMORY_INDEX_PATH: '' }, { CONTINUUM_MEMORY_USER_PARTITION: '  ' },
    { APUS_LONG_TASK: '0' }]) {
    assert.throws(() => verify(rows, { ...env, ...override }), /配置/)
  }
})
