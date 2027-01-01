import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

type Result = {
  readonly variant: string
  readonly task: string
  readonly selectedIds: readonly string[]
  readonly baselineIds: readonly string[]
  readonly latencyMs: number
  readonly matched: boolean
  readonly assertion: { readonly status: string }
  readonly usage?: Readonly<Record<string, number>>
  readonly stopReason?: string
}

type Evidence = {
  readonly results: readonly Result[]
  readonly summary: { readonly total: number; readonly applicable: number; readonly matched: number; readonly failed: number }
}

export type PerformanceSummary = {
  readonly variant: string
  readonly requests: number
  readonly p50LatencyMs: number
  readonly p95LatencyMs: number
  readonly inputTokens: number | null
  readonly outputTokens: number | null
  readonly selectedCandidateCount: number
  readonly baselineCandidateCount: number
  readonly candidateAgreement: number
  readonly matched: number
}

export function summarizePerformance(evidence: Evidence): readonly PerformanceSummary[] {
  validateEvidence(evidence)
  return [...new Set(evidence.results.map(result => result.variant))].sort().map((variant) => {
    const rows = evidence.results.filter(result => result.variant === variant)
    const latencies = rows.map(result => result.latencyMs).sort((a, b) => a - b)
    const input = sumUsage(rows, 'input_tokens')
    const output = sumUsage(rows, 'output_tokens')
    const agreement = rows.filter(result => sameIds(result.selectedIds, result.baselineIds)).length
    return Object.freeze({
      variant, requests: rows.length, p50LatencyMs: percentile(latencies, 0.5), p95LatencyMs: percentile(latencies, 0.95),
      inputTokens: input, outputTokens: output,
      selectedCandidateCount: rows.reduce((total, row) => total + row.selectedIds.length, 0),
      baselineCandidateCount: rows.reduce((total, row) => total + row.baselineIds.length, 0),
      candidateAgreement: agreement / rows.length,
      matched: rows.filter(row => row.matched).length,
    })
  })
}

function validateEvidence(evidence: Evidence): void {
  if (evidence.results.length !== 20 || evidence.summary.total !== 20 || evidence.summary.failed !== 0) throw new Error('performance evidence must contain 20 requests and zero failures')
  const cells = new Set<string>()
  for (const result of evidence.results) {
    const cell = `${result.variant}/${result.task}`
    if (cells.has(cell)) throw new Error(`duplicate evidence cell: ${cell}`)
    cells.add(cell)
    if (!Number.isFinite(result.latencyMs) || result.latencyMs < 0) throw new Error(`invalid latency: ${cell}`)
    if (result.stopReason !== 'end_turn' || result.assertion.status === 'fail') throw new Error(`incomplete evidence cell: ${cell}`)
    for (const value of [result.usage?.input_tokens, result.usage?.output_tokens]) if (value !== undefined && (!Number.isFinite(value) || value < 0)) throw new Error(`invalid usage: ${cell}`)
  }
}

function sumUsage(rows: readonly Result[], key: 'input_tokens' | 'output_tokens'): number | null {
  const values = rows.map(row => row.usage?.[key]).filter((value): value is number => value !== undefined)
  return values.length === rows.length ? values.reduce((sum, value) => sum + value, 0) : null
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

function percentile(sorted: readonly number[], quantile: number): number {
  if (sorted.length === 0) throw new Error('cannot calculate percentile of empty data')
  const value = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * quantile) - 1)]
  if (value === undefined) throw new Error('percentile index is out of range')
  return value
}

function list(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected an array of work evidence')
  return value
}

function key(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Missing evidence identity')
  return value
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an evidence record')
  return Object.fromEntries(Object.entries(value))
}

function count(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid usage counter')
  return value
}

/** Compare matched observations without inferring task completion from evidence visibility.
 * @param input - Frozen case definitions, variants and one observed dispatch per case and variant.
 * @returns One summary per split and variant. Missing usage stays unknown, including in totals.
 */
export function summarizeWorkComparison(input: unknown) {
  const data = object(input)
  const variants = list(data.variants).map(key)
  const families = new Map<string, string>()
  const tasks = new Map<string, string>()
  const cases = list(data.cases).map((item) => {
    const row = object(item)
    const task = key(row.task)
    const split = key(row.split)
    const family = key(row.family)
    if (families.has(family) && families.get(family) !== split) throw new Error('A family crosses the split boundary')
    families.set(family, split)
    if (tasks.has(task)) throw new Error('Duplicate work case')
    tasks.set(task, split)
    const required = list(row.require).map(group => list(group).map(key))
    const dependencies = list(row.dependencies).map(pair => list(pair).map(key))
    if (!required.length || required.some(g => !g.length) || dependencies.some(pair => pair.length !== 2)) {
      throw new Error('Incomplete evidence requirements')
    }
    return { task, split, input: key(row.input), conditions: key(row.conditions), required, dependencies }
  })
  if (!cases.length || variants.length < 2 || new Set(variants).size !== variants.length) throw new Error('Missing comparison')
  const cells = new Map<string, Record<string, unknown>>()
  for (const value of list(data.observations)) {
    const row = object(value)
    const id = JSON.stringify([key(row.variant), key(row.task)])
    if (cells.has(id)) throw new Error('Duplicate observation')
    cells.set(id, row)
  }
  if (cells.size !== cases.length * variants.length) throw new Error('Unmatched observation count')
  return [...new Set(tasks.values())].flatMap(split => variants.map((variant) => {
    const times: number[] = []
    let sufficient = 0
    let failed = 0
    let unknown = 0
    let stale = 0
    const totals: Record<'mainInput' | 'jevInput' | 'questions' | 'requests', number | null> = {
      mainInput: 0, jevInput: 0, questions: 0, requests: 0,
    }
    for (const sample of cases) {
      if (sample.split !== split) continue
      const row = cells.get(JSON.stringify([variant, sample.task]))
      if (!row || row.input !== sample.input || row.conditions !== sample.conditions) throw new Error('Unmatched input or conditions')
      const visible = new Set(list(row.visible).map(key))
      if (typeof row.endToEndMs !== 'number' || !Number.isFinite(row.endToEndMs) || row.endToEndMs < 0) {
        throw new Error('Invalid end-to-end duration')
      }
      times.push(row.endToEndMs)
      for (const field of ['mainInput', 'jevInput', 'questions', 'requests'] as const) {
        const n = count(row[field])
        const prior = totals[field]
        totals[field] = n === null || prior === null ? null : count(prior + n)
      }
      const unsupported = sample.dependencies.some(pair => visible.has(key(pair[0])) && !visible.has(key(pair[1])))
      if (unsupported) stale++
      if (row.status === 'unknown') unknown++
      else if (row.status === 'failed') failed++
      else if (row.status !== 'complete') throw new Error('Invalid observation status')
      else if (!unsupported && sample.required.every(group => group.some(id => visible.has(id)))) sufficient++
    }
    times.sort((a, b) => a - b)
    const totalInput = totals.mainInput === null || totals.jevInput === null ? null : count(totals.mainInput + totals.jevInput)
    return { variant, split, cases: times.length, sufficient, stale, failed, unknown, ...totals, totalInput,
      meanMs: times.reduce((sum, n) => sum + n, 0) / times.length, p50Ms: percentile(times, 0.5), p95Ms: percentile(times, 0.95) }
  }))
}

const launched = process.argv[1] !== undefined && resolve(process.argv[1]).endsWith('continuum-performance-report.ts')
if (launched && process.argv[2] === '--work') {
  const path = process.argv[3]
  if (!path) throw new Error('Supply a local work comparison file')
  console.log(JSON.stringify(summarizeWorkComparison(JSON.parse(await readFile(resolve(path), 'utf8'))), null, 2))
} else if (launched) {
  const inputPath = resolve('docs/feat-continuum-memory/continuum-evaluation-results.json')
  const outputPath = resolve('docs/feat-continuum-memory/continuum-performance-report.json')
  const evidence = JSON.parse(await readFile(inputPath, 'utf8')) as Evidence
  const report = { version: 1, generatedAt: new Date().toISOString(), source: 'continuum-evaluation-results.json', semantics: 'provider usage only; Jev/local/cache costs unknown', variants: summarizePerformance(evidence) }
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`)
  console.log(`continuum-performance-report: wrote ${outputPath}`)
}
