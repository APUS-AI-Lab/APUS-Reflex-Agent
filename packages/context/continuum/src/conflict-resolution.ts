/**
 * Pure ordering advice from settled comparison probabilities.
 * @module @deepseek-ai/dsh-continuum/conflict-resolution
 */

/** Resolution kind returned for a compared pair; ordering never removes either statement. */
export type ResolutionKind = 'unknown' | 'independent' | 'coexist' | 'unresolved' | 'retelling' | 'correction' | 'update'

/** Ordering advice for one question; preferred names the statement to show first. */
export interface Resolution {
  readonly kind: ResolutionKind
  readonly preferred?: 'left' | 'right'
}

/** Inclusive thresholds separating yes, unclear and no probability regions. */
export interface ResolutionThresholds {
  readonly noBelow: number
  readonly yesAbove: number
}

const relationKeys = ['sameMatter', 'sameAspect', 'coexist', 'correction', 'update', 'retelling'] as const
const queryKeys = [...relationKeys, 'leftApplies', 'rightApplies'] as const

type Answer = 'yes' | 'no' | 'unclear'

function validThresholds(thresholds: ResolutionThresholds): boolean {
  const { noBelow, yesAbove } = thresholds
  return Number.isFinite(noBelow) && Number.isFinite(yesAbove)
    && noBelow >= 0 && yesAbove <= 1 && noBelow < yesAbove
}

function classify(probabilities: Readonly<Record<string, number>>, key: (typeof queryKeys)[number]): number | undefined {
  const value = probabilities[key]
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined
}

function answer(value: number, thresholds: ResolutionThresholds): Answer {
  if (value >= thresholds.yesAbove) return 'yes'
  if (value <= thresholds.noBelow) return 'no'
  return 'unclear'
}

function relationKind(answers: Record<(typeof relationKeys)[number], Answer>): ResolutionKind {
  if (answers.sameMatter === 'no' || answers.sameAspect === 'no') return 'independent'
  if (answers.sameMatter !== 'yes' || answers.sameAspect !== 'yes') return 'unknown'
  const { coexist, correction, update, retelling } = answers
  if (retelling === 'yes') return coexist === 'yes' ? 'retelling' : 'unresolved'
  if (retelling === 'unclear' || (correction === 'yes' && update === 'yes')) return 'unresolved'
  if (correction === 'yes' && update === 'no') return 'correction'
  if (correction === 'no' && update === 'yes') return 'update'
  if (correction === 'unclear' || update === 'unclear') return 'unresolved'
  return coexist === 'yes' ? 'coexist' : 'unresolved'
}

/** Classify a relation without making either statement applicable to a future question.
 * @param probabilities - the six settled write-side comparison answers.
 * @param thresholds - calibrated inclusive decision cutoffs.
 * @returns the relationship supported by the answers, without an ordering recommendation.
 */
export function resolveRelationship(probabilities: Readonly<Record<string, number>>, thresholds: ResolutionThresholds): ResolutionKind {
  if (!validThresholds(thresholds)) return 'unknown'
  const entries: [(typeof relationKeys)[number], Answer][] = []
  for (const key of relationKeys) {
    const value = classify(probabilities, key)
    if (value === undefined) return 'unknown'
    entries.push([key, answer(value, thresholds)])
  }
  return relationKind(Object.fromEntries(entries) as Record<(typeof relationKeys)[number], Answer>)
}

function noPreferred(kind: ResolutionKind): Resolution {
  return { kind }
}

/**
 * Resolve one question's eight comparison probabilities into an ordering recommendation.
 * Probabilities between the thresholds remain unclear rather than counting as negative.
 * Relationship classification requires confident same-matter and same-aspect answers; different
 * matter or aspect is independent, while unclear equality evidence is unknown.
 * Applicability recommends an order only when exactly one side applies. Retelling prefers the
 * left statement only when the right restates it and both can coexist; correction and update
 * remain unresolved when contradictory or short of a definite counterpart answer.
 * @param probabilities - probabilities for the eight query keys from the comparison transport.
 * @param thresholds - inclusive no and yes cutoffs; probabilities strictly between them are unclear.
 * @returns the relationship kind and optional preferred statement; both statements stay evidence.
 */
export function resolveForQuestion(
  probabilities: Readonly<Record<string, number>>,
  thresholds: ResolutionThresholds,
): Resolution {
  if (!validThresholds(thresholds)) return noPreferred('unknown')
  const values = Object.fromEntries(queryKeys.map(key => [key, classify(probabilities, key)])) as
    Record<(typeof queryKeys)[number], number | undefined>
  if (queryKeys.some(key => values[key] === undefined)) return noPreferred('unknown')
  const answers = Object.fromEntries(queryKeys.map(key => [
    key, answer(values[key] as number, thresholds),
  ])) as Record<(typeof queryKeys)[number], Answer>

  const { coexist, correction, update, retelling, leftApplies, rightApplies } = answers
  const kind = relationKind(answers)
  if (kind === 'unknown' || kind === 'independent') return noPreferred(kind)

  if (kind === 'retelling') return { kind, preferred: 'left' }
  if (kind === 'unresolved' && (coexist !== 'no' || correction !== 'no' || update !== 'no' || retelling !== 'no')) {
    return noPreferred(kind)
  }
  const preferred = leftApplies === 'yes' && rightApplies === 'no' ? 'left'
    : leftApplies === 'no' && rightApplies === 'yes' ? 'right' : undefined
  return preferred === undefined ? noPreferred(kind) : { kind, preferred }
}
