// Run with node --test after building the Cordis include and loader packages.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseEnv } from 'node:util'
import { load } from 'js-yaml'
import { applyEntryPatches, entryListSchema } from '../../vendor/include/lib/index.js'
import { interpolate } from '../../vendor/loader/lib/index.js'

function patch(name) {
  return load(readFileSync(new URL(`../${name}.patch.yml`, import.meta.url), 'utf8'), { schema: entryListSchema })
}

function assemble(layers, env = {}, extra = []) {
  const base = [...extra, 'llm-pi-ai', 'sdk-jsonrpc-server', 'session-telemetry-otel'].map(id => ({ id }))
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
  assert.equal(memory.workContext.historyRetainRange, undefined)
  assert.equal(memory.historyRetainTokens, undefined)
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

test('the isolated slow-stream pair covers 64K at 10 tokens/s and keeps a finite idle limit', () => {
  const env = parseEnv(readFileSync(new URL('../long-stream.env.example', import.meta.url), 'utf8'))
  const diff = readFileSync(new URL('../smg-long-stream.patch', import.meta.url), 'utf8')
  const gatewaySeconds = Number(/^\+  --request-timeout-secs (\d+) /m.exec(diff)?.[1])
  assert.equal(gatewaySeconds, 7200)
  assert.ok(gatewaySeconds >= 65536 / 10 + 300)
  for (const name of ['evaluation', 'evaluation-cjoff']) {
    const gateway = assemble([patch(name)], env)('llm-pi-ai').providers.gateway
    assert.equal(gateway.streamIdleTimeoutMs, 300_000)
    assert.equal(gateway.timeoutMs, (gatewaySeconds + 600) * 1000)
  }
})

test('both evaluation arms keep the idle deadline independent of the overall request limit', () => {
  for (const name of ['evaluation', 'evaluation-cjoff']) {
    const gateway = env => assemble([patch(name)], env)('llm-pi-ai').providers.gateway
    assert.equal(gateway({}).timeoutMs, 2_400_000)
    assert.equal(gateway({}).streamIdleTimeoutMs, 300_000)
    const slow = gateway({ LLM_REQUEST_TIMEOUT_MS: '7800000', LLM_STREAM_IDLE_TIMEOUT_MS: '240000' })
    assert.equal(slow.timeoutMs, 7_800_000)
    assert.equal(slow.streamIdleTimeoutMs, 240_000)
  }
})

test('a slower work decision can finish without extending provider or model deadlines', () => {
  for (const layers of [[patch('evaluation')], [patch('evaluation'), patch('longmemeval-v7')]]) {
    const original = assemble(layers)
    const extended = assemble(layers, { CONTINUUM_JEV_WORK_MAX_WAIT_MS: '12000' })
    const before = original('continuum-jev')
    assert.equal(before.workDecision.maxWaitMs, 4000)
    assert.deepEqual(extended('continuum-jev'), {
      ...before, workDecision: { ...before.workDecision, maxWaitMs: 12000 },
    })
    for (const id of ['jev', 'llm-pi-ai', 'continuum-memory']) assert.deepEqual(extended(id), original(id))
  }
})

test('a larger index read keeps the original evidence filters and request limits', () => {
  for (const layers of [[patch('evaluation')], [patch('evaluation'), patch('longmemeval-v7')]]) {
    const original = assemble(layers)('continuum-memory')
    const config = assemble(layers, { CONTINUUM_MEMORY_MAX_POSTING_ROWS: '32768' })('continuum-memory')
    assert.equal(original.maxPostingRows ?? 1000, 1000)
    assert.deepEqual(config, { ...original, maxPostingRows: 32768 })
    assert.equal(config.evidenceCoverageMode, 'active')
    assert.equal(config.sharing, 'session')
  }
})

test('the long-task preset counts only active recall time and bounds the whole turn', () => {
  const env = parseEnv(readFileSync(new URL('../long-task.env.example', import.meta.url), 'utf8'))
  for (const layers of [[patch('evaluation')], [patch('evaluation'), patch('longmemeval-v7')]]) {
    const original = assemble(layers)
    const candidate = assemble(layers, env)
    const selector = original('continuum-jev')
    assert.equal(selector.recallClock, 'elapsed')
    assert.equal(selector.maxRecallQuestions, undefined)
    assert.deepEqual(candidate('continuum-jev'), {
      ...selector, workDecision: { ...selector.workDecision, maxWaitMs: 12000 },
      recallClock: 'active-time', maxRecallQuestions: 4096,
    })
    assert.deepEqual(candidate('continuum-memory'), { ...original('continuum-memory'), maxPostingRows: 32768 })
    for (const id of ['jev', 'llm-pi-ai', 'continuum-normalization']) assert.deepEqual(candidate(id), original(id))
  }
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
    const original = standard('continuum-memory')[key]
    assert.deepEqual(memory[key], key === 'evidencePlan' ? { ...original, supplementalCues: false, verifyPremises: true,
      groupedEvidence: true, disabledEnhancements: undefined, scanRefs: 512, pageRows: 200 } : original)
    if (key === 'evidencePlan') {
      const legacy = assemble([patch('evaluation'), patch('longmemeval-v7')], { CONTINUUM_GROUPED_EVIDENCE: '0' })
      assert.deepEqual(legacy('continuum-memory')[key], { ...original, supplementalCues: false, verifyPremises: true,
        groupedEvidence: false, disabledEnhancements: undefined })
    }
  }
  const rank = config('continuum-normalization')
  assert.deepEqual([rank.workerCount, rank.reservedQueryWorkers, rank.maxPendingRequests], [40, 8, 192])
  assert.deepEqual([rank.queueTimeoutMs, rank.startupTimeoutMs, rank.timeoutMs, rank.requestTimeoutMs], [3000, 3000, 6000, 6000])
  const jev = config('jev')
  assert.deepEqual([jev.maxConcurrentRequests, jev.maxConcurrentPerSession, jev.questionsPerRequest], [16, 8, 4])
  assert.equal(jev.stopOnProviderFailure, true)
  const selector = config('continuum-jev')
  assert.deepEqual(selector.workDecision, { ...standard('continuum-jev').workDecision, historyWaitMs: 60000 })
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

test('only the explicit long-run overlay paces reads, carries work and reserves delivery time', () => {
  const settings = parseEnv(readFileSync(new URL('../long-task-progress.env.example', import.meta.url), 'utf8'))
  for (const layers of [[patch('evaluation')], [patch('evaluation'), patch('longmemeval-v7')]]) {
    const standard = assemble(layers)
    const candidate = assemble(layers, settings)
    assert.equal(standard('continuum-jev').recallPacing, undefined)
    assert.notEqual(standard('continuum-memory').workContext.longTaskEvidence, true)
    assert.deepEqual(candidate('continuum-jev').recallPacing, { initialMs: 45000, refillMs: 600, minimumMs: 12000 })
    assert.equal(candidate('continuum-memory').workContext.longTaskEvidence, true)
    assert.equal(candidate('jev').timeoutMs, 45000)
    assert.deepEqual(candidate('system3').processSupervision.longTask, { budgetMs: 10800000, reserveMs: 1800000 })
  }
})

test('task work and paired replay do not require long-task pacing or a larger provider budget', () => {
  for (const layers of [[patch('evaluation')], [patch('evaluation'), patch('longmemeval-v7')]]) {
    const base = assemble(layers)
    const enabled = assemble(layers, { CONTINUUM_WORK_CHAIN: '1', CONTINUUM_JEV_COMPACT_BATCH_ROWS: '2' })
    assert.equal(enabled('continuum-memory').workContext.longTaskEvidence, true)
    assert.equal(enabled('continuum-jev').compactBatchRows, 2)
    assert.equal(enabled('continuum-jev').recallPacing, undefined)
    assert.deepEqual(enabled('jev'), base('jev'))
    assert.deepEqual(enabled('system3'), base('system3'))
    const single = assemble(layers, { CONTINUUM_WORK_CHAIN: '0', CONTINUUM_JEV_COMPACT_BATCH_ROWS: '1', APUS_LONG_TASK: '1' })
    assert.equal(single('continuum-memory').workContext.longTaskEvidence, false)
    assert.equal(single('continuum-jev').compactBatchRows, 1)
    assert.ok(single('continuum-jev').recallPacing)
  }
  assert.equal(assemble([patch('evaluation'), patch('longmemeval-v7')])('continuum-jev').compactBatchRows, 1)
})

test('the replay profile keeps single-row writes unless explicitly opted into batching', () => {
  const replay = env => assemble([patch('evaluation'), patch('longmemeval-v7')], env)
  assert.equal(replay({ CONTINUUM_GROUPED_EVIDENCE: '0' })('continuum-memory').evidencePlan.groupedEvidence, false)
  assert.equal(replay({ CONTINUUM_JEV_HISTORY_MAX_WAIT_MS: '9000' })('continuum-jev').workDecision.historyWaitMs, 9000)
  const split = replay({ CONTINUUM_JEV_NATIVE_WRITE_FACETS: '0' })
  assert.equal(replay({})('continuum-jev').nativeWriteFacets, false)
  assert.equal(replay({ CONTINUUM_JEV_NATIVE_WRITE_FACETS: '1' })('continuum-jev').nativeWriteFacets, true)
  assert.equal(replay({ CONTINUUM_SUPPLEMENTAL_CUES: '1' })('continuum-memory').evidencePlan.supplementalCues, true)
  assert.equal(replay({ CONTINUUM_VERIFY_PREMISES: '0' })('continuum-memory').evidencePlan.verifyPremises, false)
  assert.equal(replay({})('continuum-memory').evidencePlan.pointBudget, 16)
  assert.equal(replay({})('continuum-memory').evidencePlan.maxRetainedRefs, 200)
  assert.equal(replay({})('continuum-jev').recallTimeoutMs, 450000)
  assert.equal(replay({})('continuum-jev').timeoutMs, 180000)
  assert.equal(assemble([patch('evaluation')])('continuum-jev').recallTimeoutMs, 360000)
  assert.equal(replay({})('continuum-jev').relevanceConcurrency, 2)
  assert.equal(split('continuum-jev').nativeWriteFacets, false)
  assert.equal(assemble([patch('evaluation')])('continuum-jev').nativeWriteFacets, undefined)
  assert.deepEqual(replay({})('jev'), split('jev'))
  assert.equal(replay({})('jev').questionsPerRequest, 4)
})

test('an isolated replay can turn off specific enhancements without changing scope or extending deadlines', () => {
  const layers = [patch('evaluation'), patch('longmemeval-v7')]
  const baseline = assemble(layers)
  const selected = assemble(layers, { CONTINUUM_DISABLED_ENHANCEMENTS: 'relations, profiles,historyGroups' })
  const memory = selected('continuum-memory')
  assert.deepEqual(memory.evidencePlan.disabledEnhancements, ['relations', 'profiles', 'historyGroups'])
  assert.equal(memory.evidencePlan.groupedEvidence, true)
  assert.equal(memory.sharing, 'session')
  assert.deepEqual(selected('continuum-jev'), baseline('continuum-jev'))
  assert.deepEqual(selected('jev'), baseline('jev'))
})

test('both evaluation profiles require explicit option families even with a custom page size', () => {
  for (const layers of [[patch('evaluation')], [patch('evaluation'), patch('longmemeval-v7')]]) {
    const base = assemble(layers)
    const enabled = assemble(layers, { CONTINUUM_JEV_CANDIDATE_OPTION_ROWS: '64' })
    assert.equal(base('continuum-jev').candidateOptionRows, 32)
    assert.deepEqual(base('continuum-jev').candidateOptionKinds, [])
    assert.deepEqual(enabled('continuum-jev').candidateOptionKinds, [])
    const selected = assemble(layers, { CONTINUUM_JEV_CANDIDATE_OPTION_KINDS: 'member,role' })
    assert.deepEqual(selected('continuum-jev').candidateOptionKinds, ['member', 'role'])
    assert.deepEqual(assemble(layers, { CONTINUUM_JEV_CANDIDATE_OPTION_KINDS: '' })('continuum-jev').candidateOptionKinds, [])
    assert.equal(enabled('continuum-jev').candidateOptionRows, 64)
    assert.deepEqual(enabled('jev'), base('jev'))
  }
})

test('adaptive evidence routing is opt-in across Web and both SDK overlays', () => {
  for (const layers of [[patch('system3/runtime')], [patch('evaluation')], [patch('evaluation'), patch('longmemeval-v7')]]) {
    const extra = layers[0][0].id === 'webserver' ? ['webserver', 'session-log-deepseek', 'ui-settings-models', 'llm-deepseek', 'agent-default-model'] : []
    const current = assemble(layers, {}, extra)('continuum-jev')
    assert.equal(current.evidenceRanking, 'legacy')
    assert.equal(current.rankConcurrency, 8)
    assert.equal(current.nativeEvidenceClassification, false)
    const native = assemble(layers, { CONTINUUM_JEV_NATIVE_EVIDENCE_CLASSIFICATION: '1' }, extra)('continuum-jev')
    assert.equal(native.nativeEvidenceClassification, true)
    assert.equal(native.evidenceRanking, 'legacy')
    const tiered = assemble(layers, { CONTINUUM_JEV_EVIDENCE_RANKING: 'tiered', CONTINUUM_JEV_RANK_CONCURRENCY: '3' }, extra)
    assert.equal(tiered('continuum-jev').evidenceRanking, 'tiered')
    assert.equal(tiered('continuum-jev').rankConcurrency, 3)
    assert.equal(tiered('continuum-memory').evidencePlan.groupedEvidence, true)
    const active = assemble(layers, { CONTINUUM_JEV_EVIDENCE_RANKING: 'adaptive', CONTINUUM_JEV_RANK_PAGE_BYTES: '16000' }, extra)('continuum-jev')
    assert.equal(active.evidenceRanking, 'adaptive')
    assert.equal(active.rankPageBytes, 16000)
    assert.deepEqual(active.candidateOptionKinds, current.candidateOptionKinds)
  }
})

test('tiered SDK supports eight native pages without overriding explicit host ceilings', () => {
  const select = env => assemble([patch('evaluation')], { CONTINUUM_JEV_EVIDENCE_RANKING: 'tiered', ...env })('jev')
  assert.equal(select({}).maxConcurrentRequests, 8)
  assert.equal(select({}).maxConcurrentPerSession, 8)
  assert.ok(select({}).maxInFlightBytes >= 3 * 32768 * 8)
  const limited = select({ JEV_MAX_CONCURRENT_REQUESTS: '3', JEV_MAX_IN_FLIGHT_BYTES: '65536' })
  assert.equal(limited.maxConcurrentPerSession, 3)
  assert.equal(limited.maxInFlightBytes, 65536)
})

test('turn summaries use a private root and bounded calls only when explicitly enabled', () => {
  for (const layers of [[patch('evaluation')], [patch('evaluation'), patch('longmemeval-v7')]]) {
    const legacy = assemble(layers, { CONTINUUM_WORK_CHAIN: '1' })('continuum-memory')
    assert.equal(legacy.workContext.turnMemory, undefined)
    const active = assemble(layers, { CONTINUUM_WORK_CHAIN: '1', CONTINUUM_TURN_MEMORY: '1',
      CONTINUUM_TURN_MEMORY_ROOT: '/private/work' })('continuum-memory')
    assert.deepEqual(active.workContext.turnMemory, { mode: 'active', root: '/private/work', recentTurnCount: 5,
      matchTasks: true, summary: { maxCalls: 2, maxTokens: 1024, timeoutMs: 60000 } })
    assert.equal(active.evidenceUse, true)
    assert.equal(active.workContext.longTaskEvidence, true)
  }
})
