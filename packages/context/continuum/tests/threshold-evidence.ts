import type { ContinuumMemorySelection, ContinuumMemorySelector } from '../src/context.ts'

export function thresholdEvidence(ids: readonly string[]): NonNullable<ContinuumMemorySelection['evaluation']> {
  const questionBindings = [...new Set(ids)].map((candidateId, index) => ({ key: `m${index}`, candidateId, stage: 'relevance' }))
  return {
    strategy: 'batch-relevance', phase: 'settled', policy: { selection: 'threshold', minRelevance: 0.75 }, unscoredIds: [],
    questionBindings,
    response: { answers: Object.fromEntries(questionBindings.map(({ key }) => [key, { type: 'noul', noul: 0.75 }])) },
  }
}

type Judge = NonNullable<ContinuumMemorySelector['judgeWork']>
type Vote = NonNullable<Awaited<ReturnType<Judge>>>['recallChoices']

/** Supply resource votes through the same work decision that owns the source groups. */
export function workVotes(choose: (input: Parameters<Judge>[1]) => Vote): Judge {
  return async (_, input) => ({ applied: true,
    evidence: { phase: 'settled', groups: input.rows.map(row => row.ids), labels: input.rows.map(() => []),
      requestDigest: 'a'.repeat(64), ruleVersion: 'test' },
    recallChoices: input.recallBudgets ? choose(input) : undefined,
  })
}
