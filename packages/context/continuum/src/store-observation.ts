/** Project committed memory operations without disclosing private statements or transport inputs. */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ContinuumMemorySelection } from './context.ts'
import type { MemoryRecordRefFact, MemoryRetrievalFacts } from './persistence.ts'
import type { ContinuumMemoryReadTicket } from './policy.ts'
import type { ComparisonJournal } from './conflict.ts'
import { digestOfIdentity, digestOfMaterial, stopped } from './conflict-store.ts'
import { captureObservationEvidence } from './observation-evidence.ts'
import { memoryPublication } from './sharing.ts'

/** Original read authority and query, never persisted with the diagnostic. */
export interface RecallObservation {
  readonly ticket: ContinuumMemoryReadTicket
  readonly turn: number
  readonly step: number
  readonly query: string
}

type Evaluation = NonNullable<ContinuumMemorySelection['evaluation']>
interface Diagnostic {
  version: number
  recallId: string
  retrievalFacts: MemoryRetrievalFacts
  excludedRecords: { recordId: string; revision: number; reason: string }[]
  coverage?: {
    mode: string
    missing: string[]
    nominated: string[]
    sourceReads: number
    recovered: { id: string; revision: number; from: number; to: number }[]
  }
  injectedIds: string[]
  dropped: { id: string; reason: string }[]
  selection: null | Pick<ContinuumMemorySelection, 'baselineIds' | 'selectedIds' | 'outcome'> & {
    judgedIds: string[]
    rankedIds: string[]
    unscoredIds: string[]
    questionBindings: NonNullable<Evaluation['questionBindings']>
    policy: Partial<Evaluation['policy']> & { maxCandidates: number; maxRerankCandidates?: number }
    l1Route?: Evaluation['l1Route']
    routing?: Evaluation['routing']
  }
}

/** @param scopes - Effective ticket scopes, possibly containing private legacy labels.
 * @returns Encoded references only, scoped labels are never expanded into owner data.
 */
export function scopeRefs(scopes: readonly string[]): string[] {
  return scopes.map(scope => memoryPublication({ scope }) ? scope : digestOfIdentity(scope))
}

function reference(r: MemoryRecordRefFact) {
  const { recordId, revision, recordSessionId, recordEventSeq, snapshotVersion, fusedRank, fusedScore } = r
  const routeContributions = r.routeContributions && Object.fromEntries(Object.entries(r.routeContributions)
    .filter(([key, score]) => /^(?:[2-8]|metadata|l1)$/u.test(key) && typeof score === 'number'))
  return { recordId, revision, recordSessionId, recordEventSeq, snapshotVersion, fusedRank, fusedScore, routeContributions }
}

/** @param ctx - Current monitor host.
 * @param session - Session owning the committed SQLite trace.
 * @param trace - Exact diagnostic sent to the successful transaction.
 * @param observation - Original read authority and invocation.
 * @param current - Rechecks the same ticket and controller.
 * @param local - Verifies a record against this Session's projection.
 */
export function observeRecall(ctx: Context, session: Session, trace: { recallId: string; snapshotVersion: number; payloadJson: string },
  observation: RecallObservation, current: () => boolean, local: (id: string, revision?: number) => boolean): void {
  const { turn, step, ticket, query } = observation
  const { recallId, snapshotVersion } = trace
  const metadata = { recallId, snapshotVersion, turn, step }
  const verified: { saved?: Diagnostic } = {}
  captureObservationEvidence(ctx, session, 'memory_retrieval', (allowText) => {
    const data: Diagnostic = JSON.parse(trace.payloadJson)
    const facts = data.retrievalFacts
    if (data.version !== 1 || data.recallId !== recallId
      || (facts.snapshotVersion !== undefined && facts.snapshotVersion !== snapshotVersion)) return
    const refs = [...facts.participants, ...facts.candidates].map(item => item.record).concat(facts.handoff)
    const known = new Map<string, number>()
    for (const ref of refs) {
      if ((ref.recordSessionId !== undefined && ref.recordSessionId !== session.id) || !local(ref.recordId, ref.revision)
        || (ref.snapshotVersion !== undefined && ref.snapshotVersion !== snapshotVersion)
        || (known.has(ref.recordId) && known.get(ref.recordId) !== ref.revision)) return
      known.set(ref.recordId, ref.revision)
    }
    const owned = (id: string, revision?: number) => known.has(id)
      ? revision === undefined || known.get(id) === revision
      : local(id, revision)
    const s = data.selection
    const ids = [...data.injectedIds, ...data.dropped.map(d => d.id), ...facts.excluded.map(e => e.recordId),
      ...(data.coverage?.nominated ?? []), ...(s ? [...s.selectedIds, ...s.baselineIds, ...s.rankedIds, ...s.unscoredIds,
        ...s.judgedIds, ...s.questionBindings.map(b => b.candidateId)] : [])]
    if (ids.some(id => !owned(id)) || data.excludedRecords.some(r => !owned(r.recordId, r.revision))
      || data.coverage?.recovered.some(r => !owned(r.id, r.revision)) || s?.l1Route?.rows.some(r => !owned(r.recordId, r.revision))) return
    const { matchRule, candidatePool, maxCandidates, maxExcerptBytes, maxTotalBytes, orderRule } = facts.retrievalPolicy
    const scopes = scopeRefs(ticket.principal.scopes)
    const retrievalFacts = {
      routes: facts.routes.map(({ routeId, method, index }) => ({ routeId, method, index })),
      participants: facts.participants.map(({ record, score }) => ({ record: reference(record), score })),
      candidates: facts.candidates.map(({ record, score, excerptStart, excerptEnd }) => ({
        record: reference(record), score, excerptStart, excerptEnd,
      })),
      handoff: facts.handoff.map(reference), excluded: facts.excluded.map(({ recordId, reason }) => ({ recordId, reason })),
      coverage: { complete: facts.coverage.complete, missingEvidence: facts.coverage.missingEvidence },
    }
    verified.saved = data
    return { metadata, input: { ...(allowText === true ? { query } : { queryDigest: digestOfIdentity(query) }), scopes, snapshotVersion,
      retrievalPolicy: { matchRule, candidatePool, maxCandidates, maxExcerptBytes, maxTotalBytes, orderRule } },
    output: { retrievalFacts, excludedRecords: data.excludedRecords.map(({ recordId, revision, reason }) => ({
      recordId, revision, reason,
    })) } }
  }, current)
  const { saved } = verified
  if (!saved) return
  const { retrievalFacts, coverage, selection, injectedIds, dropped } = saved
  captureObservationEvidence(ctx, session, 'memory_fusion', () => {
    const candidates = retrievalFacts.candidates.flatMap(({ record, excerptStart, excerptEnd }) => record.fusedRank === undefined
      && record.fusedScore === undefined && record.routeContributions === undefined
      ? []
      : [{ ...reference(record), excerptStart, excerptEnd }])
    return candidates.length ? { metadata, output: { candidates } } : undefined
  }, current)
  if (coverage) captureObservationEvidence(ctx, session, 'memory_coverage', allowText => ({ metadata, input: { mode: coverage.mode },
    output: {
      ...(allowText === true ? { missing: coverage.missing } : { missingDigests: coverage.missing.map(digestOfIdentity) }),
      nominated: coverage.nominated, sourceReads: coverage.sourceReads,
      recovered: coverage.recovered.map(({ id, revision, from, to }) => ({ id, revision, from, to })) } }), current)
  captureObservationEvidence(ctx, session, 'memory_select', () => {
    const output = { injectedIds, dropped: dropped.map(({ id, reason }) => ({ id, reason })) }
    if (selection === null) return { metadata, output: { ...output, selection: null } }
    const { baselineIds, selectedIds, rankedIds, unscoredIds, judgedIds, outcome, routing, l1Route, questionBindings } = selection
    const { evidenceRanking, minRelevance, evidenceSelection, maxCandidates, maxRerankCandidates } = selection.policy
    const policy = {
      evidenceRanking, minRelevance, evidenceSelection, maxCandidates, maxRerankCandidates,
      selection: selection.policy.selection,
    }
    const taxonomy = routing?.taxonomy
    return {
      metadata,
      input: { policy, questionBindings: questionBindings.map(({ key, stage, candidateId }) => ({ key, stage, candidateId })) },
      output: { ...output, selection: { baselineIds, selectedIds, rankedIds, unscoredIds, judgedIds, outcome,
        routing: routing && { tags: routing.tags, taxonomy: taxonomy && { version: taxonomy.version, sha256: taxonomy.sha256 } },
        l1Route: l1Route && { status: l1Route.status, offered: l1Route.offered, matched: l1Route.matched, compensated: l1Route.compensated,
          rows: l1Route.rows.map(r => ({ ...reference(r), compensation: r.compensation, matchedTags: r.matchedTags,
            matchSpan: r.matchSpan && { start: r.matchSpan.start, end: r.matchSpan.end } })) } } } }
  }, current)
}

/** @param ctx - Current observer host.
 * @param session - Owner of both versions.
 * @param journal - Private journal that verifies each write before returning.
 * @param source - Recall or native record identity.
 * @param current - Retained authorization, independent of the comparison timeout.
 * @returns A per-pair journal forwarding exactly the original operations and results.
 */
export function observedJournal(
  ctx: Context, session: Session, journal: ComparisonJournal, source: object, current: () => boolean,
): ComparisonJournal {
  const inputs = new Map<string, { identity: string; material: string; keys: readonly string[] }>()
  const report = (comparisonKey: string, output: object) => captureObservationEvidence(ctx, session, 'memory_comparison', () => {
    const input = inputs.get(comparisonKey)
    if (input) return { metadata: { ...source, comparisonKey }, input, output }
  }, current)
  return {
    async prepare(identity, request, keys) {
      const comparisonKey = await journal.prepare(identity, request, keys)
      if (comparisonKey) captureObservationEvidence(ctx, session, 'memory_comparison', () => {
        const input = { identity: digestOfIdentity(identity), material: digestOfMaterial(request), keys: [...keys] }
        if (digestOfMaterial([input.identity, input.material, input.keys]) !== comparisonKey) return
        inputs.set(comparisonKey, input)
        return { metadata: { ...source, comparisonKey }, input, output: { status: 'prepared' } }
      }, current)
      return comparisonKey
    },
    async stop(key, reason, verified) {
      const confirmed = await journal.stop(key, reason, verified)
      const input = inputs.get(key)
      if (confirmed && input) report(key, { status: 'prepared', stop: stopped(reason, input.keys.length, verified === true) })
      return confirmed
    },
    async settle(key, probabilities, selection) {
      const confirmed = await journal.settle(key, probabilities, selection)
      if (confirmed) report(key, { status: 'settled', probabilities, selection: selection && { choice: selection.choice, probabilities: selection.probabilities } })
      return confirmed
    },
  }
}
