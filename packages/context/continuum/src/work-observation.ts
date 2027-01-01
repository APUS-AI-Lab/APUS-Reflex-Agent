/** Reference-only observations of work ballots and page-local evidence. */
import type { ContinuumMemoryContextConfig, RecallBudgetKey, RecallBudgets } from './context.ts'
import { scopeRefs } from './store-observation.ts'
import type { EvidenceBatch } from './evidence-use.ts'
import type { WorkJudgement } from './persistence.ts'
import type { WorkPlan } from './request-history.ts'

/** Read only the dimensions offered on this ballot, after the host applied its ceilings.
 * @param ranges - The exact ranges sent to the selector.
 * @param settings - Settings handed to the consumer.
 * @returns Operative limits, not measured consumption.
 */
export function observedLimits(ranges: RecallBudgets, settings: ContinuumMemoryContextConfig & { lookupLimit?: number }) {
  const plan = settings.evidencePlan
  const values: Record<RecallBudgetKey, number | undefined> = {
    maxRefs: settings.workContext?.maxRefs, maxBytes: settings.workContext?.maxBytes,
    maxExcerptBytes: settings.maxExcerptBytes, maxTotalBytes: settings.maxTotalBytes,
    lookupLimit: settings.lookupLimit, maxSourceReads: settings.maxSourceReads, maxQueryPairs: settings.conflict?.maxQueryPairs,
    maxHistoryLookupSteps: settings.maxHistoryLookupSteps, memorySearchLimit: settings.memorySearchLimit,
    maxStalledLookups: settings.maxStalledLookups, maxEvidenceGroups: plan?.groupLimit, maxGroupMembers: plan?.groupMembers,
    maxGroupBytes: plan?.groupBytes, maxLinkDepth: plan?.linkDepth, maxPointQuestions: plan?.pointBudget,
    maxScanRefs: plan?.scanRefs, maxRankRows: plan?.rankRows, maxDeliveryRows: plan?.pageRows,
  }
  return Object.fromEntries((Object.keys(ranges) as RecallBudgetKey[]).flatMap(key => values[key] === undefined
    ? []
    : [[key, values[key]]]))
}

/** Keep the actual judgement identity, never the quoted request.
 * @param vote - Live or reused ballot.
 * @returns Its classification and local message membership.
 */
export function observedVote({ phase, ruleVersion, requestDigest, groups, labels, strengths, preparedSeq }: WorkJudgement) {
  return { phase, ruleVersion, requestDigest, groups, labels, strengths, preparedSeq }
}

/** Report the plan bound to request history, not a claim about dispatch.
 * @param plan - The plan after the host reconciled the votes.
 * @returns Reference-only plan data without executable read grants.
 */
export function observedPlan(plan: WorkPlan) {
  return { longTaskEvidence: plan.longTaskEvidence, shadow: plan.shadow, notice: plan.notice, budgetChoice: plan.budgetChoice,
    groups: plan.groups.map(({ readEvidence: _read, ...group }) => group),
    evidence: plan.evidence && observedVote(plan.evidence), historyVotes: plan.historyVotes?.map(observedVote),
    dates: plan.dates && { note: plan.dates.note.id, sources: plan.dates.sources.map(source => source.id) } }
}

/** Keep a page's exact links and version references without copying excerpts or record content.
 * @param batch - The advisory inputs for this page, including earlier page receipts.
 * @returns Only the evidence used to assemble this page.
 */
export function observedPage(batch: EvidenceBatch) {
  const version = ({ id, revision, scope, sourceRefs }: NonNullable<EvidenceBatch['corrections']>[number]['from']) => ({
    id, revision, scope: scopeRefs([scope])[0], sourceRefs: sourceRefs.map(({ sessionId, eventSeq }) => ({ sessionId, eventSeq })),
  })
  const rowRef = ({ id, record, excerptStart, excerptEnd }: EvidenceBatch['rows'][number]) => ({
    ...version(record), id, excerptStart, excerptEnd,
  })
  return { rows: batch.rows.map(rowRef), conditions: batch.conditions,
    corrections: batch.corrections?.map(({ from, to, kind }) => ({ from: version(from), to: version(to), kind })),
    related: batch.related?.map(({ row, receipt }) => ({ row: rowRef(row), receipt })), collections: batch.collections,
    joint: batch.links.filter(item => item.kind === 'joint').map(({ target, ids }) => ({ target, ids })) }
}
