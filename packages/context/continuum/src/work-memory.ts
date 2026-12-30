/** Field permissions are checked before a proposal can change the current turn. */
import { z } from 'zod'

/** Only the host binds a reading to an exact visible original. No source text enters this index. */
export const workRelation = z.object({ reading: z.string(), source: z.string(), digest: z.string(),
  kind: z.enum(['equivalent', 'complement', 'conflict', 'distinct']) }).strict()
export type WorkRelation = z.infer<typeof workRelation>

const list = z.array(z.string().trim().min(1))
const planned = z.object({ approach: list, ongoing: list, pending: list, blockers: list, nextActions: list, openIssues: list })
const learnings = z.object({ hypotheses: list, lessons: list, revisions: list })
const intent = z.object({ objectives: list, constraints: list, acceptance: list })

/** A change in overall scope must be explicit, even when the same task continues. */
export const directive = z.object({ basis: z.string().trim().min(1), currentObjectives: list.optional(),
  sessionConstraints: list.optional(), taskConstraints: list.optional(), acceptance: list.optional(), decisions: list.optional(),
  status: z.enum(['active', 'waiting', 'paused', 'completed', 'cancelled', 'archived']).optional(),
}).strict()
export type Directive = z.infer<typeof directive>
export const scopedDirective = z.object({ turn: z.number().int().positive(), taskId: z.string().min(1), change: directive }).strict()
export type ScopedDirective = z.infer<typeof scopedDirective>

/** Host-only assignments; neither the model nor quoted user content can pass an authority flag. */
export const assignment = intent.partial().extend({ taskId: z.string().trim().min(1), relatedTaskIds: list.optional(),
  directive: directive.optional() }).strict()
export type Assignment = z.input<typeof assignment>

const findings = z.object({ facts: list, conclusions: list, ruledOut: list, completed: list, achievements: list })
export const confirmation = findings.partial().extend({ basis: z.string().trim().min(1) }).strict()
export type Confirmation = z.input<typeof confirmation>

export const summarySchema = planned.extend(learnings.shape).extend(intent.shape).extend(findings.shape)
  .extend({ requirements: list, receipts: list.default([]), resolvedIssues: list.default([]), interpretations: list.default([]) }).strict()
export type Summary = z.infer<typeof summarySchema>
export type WorkPosition = { turn: number; step: number; version: number }

/** @returns An independent local summary with no inherited tasks or global requirements. */
export function emptySummary(): Summary {
  return { requirements: [], receipts: [], resolvedIssues: [], interpretations: [], objectives: [], constraints: [], acceptance: [],
    facts: [], conclusions: [],
    hypotheses: [], ruledOut: [], openIssues: [], approach: [], completed: [], ongoing: [], pending: [],
    achievements: [], lessons: [], revisions: [], blockers: [], nextActions: [] }
}

const proposal = planned.extend(learnings.shape).extend({ interpretations: list, resolvedIssues: list }).partial().strict()

/** Only host-supplied records are allowed to attest results or reject a prior hypothesis.
 * @param previous - Current summary, never mutated in place.
 * @param value - A scoped confirmation with an explicit basis.
 * @returns Accepted evidence and the resulting state; previous versions remain in the journal.
 */
export function applyConfirmation(previous: Summary, value: Confirmation): Summary {
  const verified = confirmation.parse(value)
  const next = { ...previous }
  const changed: string[] = []
  for (const name of findings.keyof().options) {
    const additions = verified[name]
    if (!additions?.length) continue
    next[name] = [...previous[name], ...additions]
    changed.push(`${name}[${previous[name].length}:${next[name].length}]`)
  }
  if (!changed.length) return previous
  next.hypotheses = previous.hypotheses.filter(item => !next.ruledOut.includes(item))
  for (const key of ['pending', 'ongoing', 'openIssues', 'blockers', 'nextActions'] as const) {
    next[key] = previous[key].filter(item => !next.completed.includes(item))
  }
  next.revisions = [...previous.revisions, `${changed.join(', ')}: ${verified.basis}`]
  return next
}

/** Suggestions can replace the current plan or add a hypothesis. They cannot attest success.
 * @param previous - Last accepted local business fields.
 * @param value - Untrusted incremental proposal; unknown fields reject the whole change.
 * @param separate - A new observation batch can describe another occurrence with identical wording.
 * @returns A new validated summary, or the original object for a no-op.
 */
export function applyProposal(previous: Summary, value: unknown, separate = false): Summary {
  const changes = proposal.parse(value)
  // A suggested resolution may retire only a previously raised question, never an acceptance condition.
  const resolved = changes.resolvedIssues ?? []
  if (resolved.some(item => !previous.openIssues.includes(item)) || (resolved.length && !changes.interpretations?.length)) {
    throw new Error('A resolution needs a prior question and an explanation')
  }
  const next = { ...previous }
  let changed = false
  for (const name of proposal.keyof().options) {
    const items = changes[name]
    if (!items) continue
    const active = Object.hasOwn(planned.shape, name)
      ? items.filter(item => !previous.completed.includes(item) && !previous.resolvedIssues.includes(item))
      : name === 'hypotheses' ? items.filter(item => !previous.ruledOut.includes(item)) : items
    const append = Object.hasOwn(learnings.shape, name) || name === 'interpretations' || name === 'resolvedIssues'
    // Identical wording in a new batch is not evidence that two reports describe one occurrence.
    const additions = name === 'interpretations' && separate ? active : [...new Set(active)]
    const merged = append ? [...previous[name], ...additions.filter(item =>
      (name === 'interpretations' && separate) || !previous[name].includes(item))] : additions
    if (merged.length === previous[name].length && merged.every((item, i) => previous[name][i] === item)) continue
    next[name] = merged
    changed = true
  }
  if (resolved.length) for (const key of ['openIssues', 'ongoing', 'pending', 'nextActions', 'blockers'] as const) {
    next[key] = next[key].filter(item => !resolved.includes(item))
  }
  return changed || resolved.length ? next : previous
}
