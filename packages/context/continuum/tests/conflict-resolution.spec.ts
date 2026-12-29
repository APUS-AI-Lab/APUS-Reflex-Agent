import { describe, expect, it } from 'vitest'
import { resolveForQuestion, type ResolutionThresholds } from '../src/conflict-resolution.ts'

const keys = ['sameMatter', 'sameAspect', 'coexist', 'correction', 'update', 'retelling', 'leftApplies', 'rightApplies'] as const
const thresholds: ResolutionThresholds = { noBelow: 0.2, yesAbove: 0.8 }

function probabilities(overrides: Partial<Record<(typeof keys)[number], number>> = {}): Record<string, number> {
  return Object.fromEntries(keys.map(key => [key, overrides[key] ?? 0.5]))
}

describe('resolveForQuestion', () => {
  it('keeps a near-now question on the current requirement when applicability is definite', () => {
    const result = resolveForQuestion(probabilities({
      sameMatter: 0.5, sameAspect: 0.5, coexist: 0.9, update: 0.9, correction: 0.1,
      leftApplies: 0.95, rightApplies: 0.05,
    }), thresholds)
    expect(result).toEqual({ kind: 'unknown' })
  })

  it('does not treat an ambiguous probability as a negative or pick by age', () => {
    expect(resolveForQuestion(probabilities({
      sameMatter: 0.9, sameAspect: 0.9, coexist: 0.5, update: 0.5, correction: 0.1,
      leftApplies: 0.9, rightApplies: 0.9,
    }), thresholds)).toEqual({ kind: 'unresolved' })
    expect(resolveForQuestion(probabilities({
      sameMatter: 0.9, sameAspect: 0.9, coexist: 0.1, correction: 0.1, update: 0.9, retelling: 0.1,
      leftApplies: 0.9, rightApplies: 0.9,
    }), thresholds)).toEqual({ kind: 'update' })
  })

  it('treats different fields or matters as independent evidence', () => {
    expect(resolveForQuestion(probabilities({ sameMatter: 0.95, sameAspect: 0.05 }), thresholds))
      .toEqual({ kind: 'independent' })
    expect(resolveForQuestion(probabilities({ sameMatter: 0.05, sameAspect: 0.95 }), thresholds))
      .toEqual({ kind: 'independent' })
  })

  it('prefers the left statement only when the right restates it and both can coexist', () => {
    expect(resolveForQuestion(probabilities({
      sameMatter: 0.9, sameAspect: 0.9, coexist: 0.9, retelling: 0.9, correction: 0.1, update: 0.1,
    }), thresholds)).toEqual({ kind: 'retelling', preferred: 'left' })
    expect(resolveForQuestion(probabilities({
      sameMatter: 0.9, sameAspect: 0.9, coexist: 0.1, retelling: 0.9, correction: 0.1, update: 0.1,
    }), thresholds)).toEqual({ kind: 'unresolved' })
  })

  it('leaves exact effective time without evidence and contradictory correction assumptions unresolved', () => {
    expect(resolveForQuestion(probabilities({
      sameMatter: 0.9, sameAspect: 0.9, coexist: 0.9, retelling: 0.5, correction: 0.5, update: 0.5,
    }), thresholds)).toEqual({ kind: 'unresolved' })
    expect(resolveForQuestion(probabilities({
      sameMatter: 0.9, sameAspect: 0.9, coexist: 0.1, retelling: 0.1, correction: 0.9, update: 0.9,
    }), thresholds)).toEqual({ kind: 'unresolved' })
  })

  it('returns correction or update as a recommendation without applying a single-sided applicability', () => {
    expect(resolveForQuestion(probabilities({
      sameMatter: 0.95, sameAspect: 0.95, coexist: 0.05, correction: 0.95, update: 0.05, retelling: 0.05,
      leftApplies: 0.95, rightApplies: 0.05,
    }), thresholds)).toEqual({ kind: 'correction', preferred: 'left' })
    expect(resolveForQuestion(probabilities({
      sameMatter: 0.95, sameAspect: 0.95, coexist: 0.05, correction: 0.05, update: 0.95, retelling: 0.05,
      leftApplies: 0.5, rightApplies: 0.95,
    }), thresholds)).toEqual({ kind: 'update' })
  })

  it('does not recommend an order when both or neither side applies', () => {
    expect(resolveForQuestion(probabilities({
      sameMatter: 0.95, sameAspect: 0.95, coexist: 0.05, correction: 0.95, update: 0.05, retelling: 0.05,
      leftApplies: 0.95, rightApplies: 0.95,
    }), thresholds)).toEqual({ kind: 'correction' })
  })

  it('returns unknown when a key is missing, outside range, or thresholds are malformed', () => {
    expect(resolveForQuestion({ sameMatter: 0.9 }, thresholds)).toEqual({ kind: 'unknown' })
    expect(resolveForQuestion(probabilities({ leftApplies: 1.2 }), thresholds)).toEqual({ kind: 'unknown' })
    expect(resolveForQuestion(probabilities(), { noBelow: 0.8, yesAbove: 0.2 })).toEqual({ kind: 'unknown' })
  })
})
