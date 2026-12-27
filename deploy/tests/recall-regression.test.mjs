import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareRuns } from '../check-recall-regression.mjs'

function run(benchmark, name, answers) {
  const ids = answers.map((_, n) => `case-${n}`)
  const id = key => `${benchmark}-${name}-${key}`
  const cases = ids.map((key, n) => ({ case_id: key, missing: false, resolved: answers[n],
    reward: Number(answers[n]), trace_id: id(`trace-${key}`),
    scorer: { entrypoint: 'fixture', version: 'test' } }))
  return {
    benchmark, evaluation_id: id('run'), target: 'APUS', dataset_version: 'test', dataset_sha256: 'a'.repeat(64),
    complete: true, pending_scores: [], pending_cases: [], expected_case_ids: ids, cases,
    case_identities: Object.fromEntries(ids.map(key => [key, { request_id: id(`req-${key}`), session_id: id(`sid-${key}`) }])),
    score_receipts: Object.fromEntries(cases.map(row => [row.case_id, { status: 'confirmed', config_id: 'fixture',
      score_id: id(`score-${row.case_id}`), trace_closed: 'true', trace_id: row.trace_id }])),
  }
}

function pair(benchmark, count) {
  const old = Array.from({ length: count }, (_, i) => i > 1)
  return [run(benchmark, 'old', old), run(benchmark, 'new', old.map((v, i) => v || i < 2))]
}

test('a higher total cannot hide a lost pass on either benchmark', () => {
  const [before, after] = pair('deepswe', 113)
  const [memory, next] = pair('longmemeval', 500)
  after.cases.reverse()
  assert.equal(compareRuns(before, after, memory, next).pass, true)
  next.cases[3].resolved = false
  next.cases[3].reward = 0
  const result = compareRuns(before, after, memory, next)
  assert.equal(result.pass, false)
  assert.deepEqual(result.memory.lost, ['case-3'])
  assert.deepEqual(result.coding.gained, ['case-0', 'case-1'])
  next.cases[3].resolved = true
  next.cases[3].reward = 1
  after.cases[0].resolved = false
  after.cases[0].reward = 0
  assert.deepEqual(compareRuns(before, after, memory, next).coding.lost, ['case-112'])
  assert.equal(compareRuns(before, after, memory, next).pass, false)
  const unchanged = run('deepswe', 'same', before.cases.map(row => row.resolved))
  assert.equal(compareRuns(before, unchanged, memory, next).pass, false)
})

test('incomplete, mismatched and reused evidence fails closed', () => {
  const [before, after] = pair('deepswe', 113)
  const [memory, next] = pair('longmemeval', 500)
  for (const damage of [
    x => { x.cases[0].missing = true },
    x => { x.cases[0].reward = null },
    x => { x.complete = false },
    x => { x.pending_scores.push('case-1') },
    x => { x.cases[2] = x.cases[1] },
    x => { x.cases.pop() },
    x => { x.cases[0].resolved = 'false' },
    x => { x.score_receipts['case-0'].status = 'pending' },
    x => { x.score_receipts['case-0'].trace_closed = 'false' },
    x => { x.score_receipts['case-0'].trace_id = 'other' },
    x => { x.cases[1].scorer.version = 'other' },
    x => { x.dataset_sha256 = 'b'.repeat(64) },
    x => { x.evaluation_id = memory.evaluation_id },
    x => { x.case_identities['case-0'].session_id = memory.case_identities['case-2'].session_id },
  ]) {
    const copy = structuredClone(next)
    damage(copy)
    assert.throws(() => compareRuns(before, after, memory, copy), Error, String(damage))
  }
  after.cases[0].reward = 0
  assert.throws(() => compareRuns(before, after, memory, next), /判决/)
})

test('the CLI distinguishes improvement, regression and incomplete evidence', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'recall-compare-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL('../check-recall-regression.mjs', import.meta.url))
  const reports = [...pair('deepswe', 113), ...pair('longmemeval', 500)]
  const invoke = () => {
    const files = reports.map((report, i) => {
      const path = join(dir, `${i}.json`)
      writeFileSync(path, JSON.stringify(report))
      return path
    })
    return spawnSync(process.execPath, [cli, ...files], { encoding: 'utf8' })
  }
  const success = invoke()
  assert.equal(success.status, 0, success.stderr)
  assert.equal(JSON.parse(success.stdout).pass, true)
  Object.assign(reports[3].cases[4], { resolved: false, reward: 0 })
  assert.equal(invoke().status, 1)
  reports[3].cases[4].missing = true
  assert.equal(invoke().status, 2)
})
