// Offline comparison only. Never load these reports in an agent session.
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

function check(condition, message) {
  if (!condition) throw new Error(message)
}

const text = value => typeof value === 'string' && value.trim().length > 0

function indexRun(run, size, seen) {
  const ids = new Set(run.expected_case_ids)
  check(text(run.evaluation_id) && run.target === 'APUS' && text(run.dataset_version)
    && /^[0-9a-f]{64}$/.test(run.dataset_sha256), '缺少评测身份或数据版本')
  check(run.complete === true && Array.isArray(run.pending_cases) && !run.pending_cases.length
    && Array.isArray(run.pending_scores) && !run.pending_scores.length, '评测未完成或仍有待确认分数')
  check(Array.isArray(run.expected_case_ids) && run.expected_case_ids.length === size && ids.size === size
    && Array.isArray(run.cases) && run.cases.length === size && Object.keys(run.score_receipts).length === size
    && Object.keys(run.case_identities).length === size, '题目、身份或分数回执数量不完整')
  const rows = new Map()
  for (const row of run.cases) {
    const id = row.case_id
    check(text(id) && ids.delete(id) && Object.hasOwn(run.case_identities, id)
      && Object.hasOwn(run.score_receipts, id), '发现重复、未登记或缺少回执的题目')
    const receipt = run.score_receipts[id]
    const owner = run.case_identities[id]
    check(row.missing === false && typeof row.resolved === 'boolean'
      && row.reward === Number(row.resolved) && text(row.scorer?.entrypoint), `判决缺失或冲突：${id}`)
    check(receipt.status === 'confirmed' && [true, 'true'].includes(receipt.trace_closed)
      && text(receipt.config_id) && receipt.trace_id === row.trace_id, `分数或轨迹未确认：${id}`)
    for (const [kind, value] of Object.entries({ trace: row.trace_id, score: receipt.score_id,
      request: owner.request_id, session: owner.session_id })) {
      const key = `${kind}:${value}`
      check(text(value) && !seen.has(key), `缺少或复用了 ${kind} 身份：${id}`)
      seen.add(key)
    }
    rows.set(id, row)
  }
  return rows
}

function compare(before, after, benchmarks, size) {
  check(benchmarks.includes(before.benchmark) && before.benchmark === after.benchmark, '评测基准不一致')
  check(before.evaluation_id !== after.evaluation_id, '不能将同一次评测作为新旧对照')
  for (const key of ['dataset_version', 'dataset_sha256', 'dataset_key', 'judge_mode', 'expected_case_ids']) {
    check(isDeepStrictEqual(before[key], after[key]), `两次评测的 ${key} 不一致`)
  }
  const seen = new Set()
  const baseline = indexRun(before, size, seen)
  const candidate = indexRun(after, size, seen)
  const gained = []
  const lost = []
  for (const [id, row] of baseline) {
    const next = candidate.get(id)
    check(isDeepStrictEqual(row.scorer, next.scorer)
      && before.score_receipts[id].config_id === after.score_receipts[id].config_id, `评分来源缺失或不同：${id}`)
    if (row.resolved && !next.resolved) lost.push(row.case_id)
    if (!row.resolved && next.resolved) gained.push(row.case_id)
  }
  return { gained, lost }
}

/** Compare complete, independently verified Hub exports without calculating new verdicts. */
export function compareRuns(oldCoding, newCoding, oldMemory, newMemory) {
  const coding = compare(oldCoding, newCoding, ['deepswe'], 113)
  const memory = compare(oldMemory, newMemory, ['longmemeval', 'longmemevalv2'], 500)
  return { coding, memory, pass: coding.gained.length > 0 && !coding.lost.length && !memory.lost.length }
}

if (import.meta.main) {
  try {
    const files = process.argv.slice(2)
    check(files.length === 4, '请依次提供 DeepSWE 旧版、新版和 LongMemEval 旧版、新版四份 Hub 导出文件。')
    const result = compareRuns(...files.map(file => JSON.parse(readFileSync(file, 'utf8'))))
    console.log(JSON.stringify(result))
    if (!result.pass) process.exitCode = 1
  } catch (error) {
    console.error(error instanceof SyntaxError ? '无法解析评测导出文件。' : error.message)
    process.exitCode = 2
  }
}
