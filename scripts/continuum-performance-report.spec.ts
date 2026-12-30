import { describe, expect, it } from 'vitest'
import { summarizeWorkComparison, summarizePerformance, type PerformanceSummary } from './continuum-performance-report.ts'

type Evidence = Parameters<typeof summarizePerformance>[0]
const row = (variant: string, task: string, latencyMs: number, selectedIds = ['invoice'], baselineIds = ['invoice']): Evidence['results'][number] => ({
  variant, task, latencyMs, selectedIds, baselineIds, matched: true, assertion: { status: 'pass' }, stopReason: 'end_turn', usage: { input_tokens: 2, output_tokens: 3 },
})
const evidence = (results: Evidence['results']): Evidence => ({ results, summary: { total: 20, applicable: 11, matched: 11, failed: 0 } })
const complete = (): Evidence => evidence(['A0', 'A1', 'B', 'C', 'U'].flatMap(variant => ['a', 'b', 'c', 'd'].map((task, index) => row(variant, task, index + 1))))

describe('continuum performance evidence', () => {
  it('computes nearest-rank latency and usage totals per variant', () => {
    const report = summarizePerformance(complete())
    expect(report).toHaveLength(5)
    expect(report[0]).toMatchObject<Partial<PerformanceSummary>>({ variant: 'A0', p50LatencyMs: 2, p95LatencyMs: 4, inputTokens: 8, outputTokens: 12, candidateAgreement: 1 })
  })

  it('rejects duplicate, failed, truncated, and incomplete evidence', () => {
    expect(() => summarizePerformance(evidence([...complete().results.slice(0, 19), complete().results[0]!]))).toThrow('duplicate')
    expect(() => summarizePerformance(evidence(complete().results.map(result => ({ ...result, assertion: { status: 'fail' } }))))).toThrow('incomplete')
    expect(() => summarizePerformance(evidence(complete().results.map(result => ({ ...result, stopReason: 'max_tokens' }))))).toThrow('incomplete')
  })
})

describe('work policy comparison', () => {
  const sample = { task: 't1', family: 'f1', split: 'holdout', input: 'history-1', conditions: 'budget-model-1',
    require: [['new', 'quote'], ['limit']], dependencies: [['old', 'new']] }
  const observation = { task: sample.task, input: sample.input, conditions: sample.conditions, status: 'complete',
    endToEndMs: 175, mainInput: 80, jevInput: 50, questions: 1, requests: 1, visible: ['quote', 'limit'] }
  const variants = ['local', 'targeted']
  const local = { ...observation, variant: 'local', mainInput: 105, jevInput: 0, questions: 0, requests: 0, visible: ['old'] }
  const targeted = { ...observation, variant: 'targeted' }
  const input = { variants, cases: [sample], observations: [local, targeted] }

  it('separates necessary evidence, stale claims and combined cost, preserving unreported usage', () => {
    expect(summarizeWorkComparison(input)).toMatchObject([
      { variant: 'local', sufficient: 0, stale: 1, totalInput: 105, questions: 0 },
      { variant: 'targeted', sufficient: 1, stale: 0, mainInput: 80, jevInput: 50, totalInput: 130, p95Ms: 175 },
    ])
    expect(summarizeWorkComparison({ ...input, observations: [local, { ...targeted, jevInput: null, status: 'unknown' }] })[1])
      .toMatchObject({ sufficient: 0, unknown: 1, totalInput: null })
  })

  it('rejects missing or double-counted cells, shifted inputs, and families reused across splits', () => {
    for (const observations of [[local], [local, local], [local, { ...targeted, input: 'different' }],
      [local, { ...targeted, conditions: 'larger' }], [local, { ...targeted, mainInput: -1 }]]) {
      expect(() => summarizeWorkComparison({ ...input, observations })).toThrow()
    }
    expect(() => summarizeWorkComparison({ ...input, cases: [sample, { ...sample, task: 't2', split: 'development' }] }))
      .toThrow('split')
  })
})
