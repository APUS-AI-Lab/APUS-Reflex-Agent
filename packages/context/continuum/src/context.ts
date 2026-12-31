import { digestOfIdentity } from './conflict-store.ts'
import { scopeRefs } from './store-observation.ts'
import { bindDeliveryEvidence } from './request-delivery.ts'
import { captureObservationEvidence } from './observation-evidence.ts'
import { observedLimits, observedPage, observedPlan, observedVote } from './work-observation.ts'
import { objectVotes } from './object-votes.ts'
import { candidateOptionVotes, rankPageVotes } from './candidate-options.ts'
import { bindEvidenceGroup, minimumWitnesses, TaskEvidence, type EvidenceCondition, type EvidenceGroup } from './evidence-group.ts'
import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate'
import { EvidencePass, answerChecks, arithmeticPremises, evidenceChecks, evidenceOf } from './coverage.ts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { SessionSeq, RequestHistory, Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { WorkJudgement } from './persistence.ts'
import type { ContinuumRequestHistory, WorkPlan } from './request-history.ts'
import { evidenceJudgement, type EvidenceBatch, type EvidenceClocks, type EvidenceSelection } from './evidence-use.ts'
import { prepareWork, workRows, applyWorkAnswers, reuseHistoryAnswers, taskProgress, type WorkSettings } from './work-context.ts'
import { localReadbacks, memorySources, messageText, type VerifiedReadbacks } from './memory-sources.ts'
import { ReferenceDirectory, relativeCalendar, type ReferenceHint } from './reference-directory.ts'
import { rangeLinks, userIntervals } from './personal-context.ts'
import { categoryLeads, datedEventCue, evidenceTerms, searchSubject, sourceGroup } from './evidence-recall.ts'
import { mergeRecallPage, recallOverlap } from './recall-overlap.ts'
import { historyDisabled } from './round-history.ts'
import { matchesAssistantSource, observeAssistantSources } from './source-excerpt.ts'
// Type-only import: registers the `goal` Session projection state this reader consults.
import type {} from '@deepseek-ai/dsh-goal/types'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Message, ToolCallId, UserMessage } from '@deepseek-ai/dsh-llm'
import { MemoryId, type MemoryRecord, type MemoryRecordStore } from './records.ts'
import {
  budgetMemoryWorkingSetWithDrops, rankedMemoryCandidate, renderMemoryWorkingSet, retrieveMemoryWorkingSet,
  retrieveMemoryWorkingSetWithReport,
  type MemoryBudgetOutcome, type MemoryCandidate, type MemoryCandidatePool, type MemoryDroppedRecord,
  type MemoryRetrievalConfig, type MemoryRetrievalOutcome, type MemoryRetrievalReport, type MemoryWorkingSet,
} from './retrieval.ts'
import {
  MAX_RECORDED_RECORDS, memoryRecordPosition, type MemoryExecutionCandidate, type MemoryFilterFacts, type MemoryFilterMessageFact,
  type MemoryQueryFacts, type MemoryQueryMessageFact, type MemoryRecordRefFact,
  type MemoryRecallDecisionEventData, type MemoryRecallDecisionReason,
  type MemoryRecallQuerySource, type MemoryRetrievalFacts, type MemoryRetrievalLimits, type MemorySelectionFacts,
  type MemoryFacet, type MemoryIndexEntry, type MemorySelectionRecord, type MemoryTaxonomyIdentity,
} from './persistence.ts'
import { recordMemoryRecallDecision, recordMemoryRetrieval, type MemoryRetrievalRecorder } from './retrieval-events.ts'
import type { ContinuumMemoryController, ContinuumMemoryPrincipal, ContinuumMemoryReadTicket } from './policy.ts'
import type { ContinuumTextRanker, L1QueryCategories, L1RouteEvidence } from './l1.ts'
import type { L1GateEvidence, RecordKey } from './bm25-types.ts'
import type { LessonVerifier, ContinuumHybridCompletion, ContinuumHybridDraftStage, ContinuumMemoryService } from './service.ts'
import { isSnapshotConflict, type RoutedMemoryCandidate } from './recall-routes.ts'
import { sameService } from './service-identity.ts'
import type { ComparisonInput, ComparisonResult, EvidenceRelation } from './conflict.ts'
import { historicalRecords, knownThrough, verifiedStatementDate } from './conflict-cutoff.ts'

type LinkRecall = (
  agent: Agent, query: string, selected: readonly MemoryCandidate[], authorized: readonly MemoryRecord[],
  current: () => boolean, signal: AbortSignal,
) => Promise<MemoryCandidate | undefined>

/** The caller must confirm the exact rendered recall before using a proposal. */
export interface RecallProposal {
  readonly ordered: readonly MemoryCandidate[]
  readonly notes?: ReadonlyMap<MemoryId, { text: string; requires?: string }>
  readonly confirm: (text: string, requirements: readonly string[]) => Promise<boolean>
}

type QueryComparison = (
  agent: Agent, query: string, recallId: string, candidates: readonly MemoryCandidate[],
  current: () => boolean, signal: AbortSignal, recent: ReadonlyMap<MemoryRecord, string>, maxQueryPairs?: number,
) => Promise<RecallProposal | undefined>

/** Model-visible source for one bounded Continuum memory snapshot. */
export interface ContinuumMemorySource {
  readonly kind: 'continuum-memory'
  readonly form: 'recall'
  readonly version: 1
  readonly recordIds: readonly string[]
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Source-backed, bounded Continuum memory context.
     * @persistenceAttribution
     */
    'continuum-memory': ContinuumMemorySource
    /** Non-authoritative advice bound to original messages of one step.
     * @persistenceAttribution
     */
    'continuum-work': { readonly kind: 'continuum-work'; readonly form: 'notice'; readonly summary: string }
  }
}

/** A recall query and the part of the request or history it came from. */
export interface ContinuumRecallQuery {
  readonly text: string
  readonly source: MemoryRecallQuerySource
}

/** Selection and retrieval costs Jev may adjust within host limits, without changing permissions. */
export type RecallBudgetKey = 'maxExcerptBytes' | 'maxTotalBytes' | 'lookupLimit' | 'maxSourceReads' | 'maxQueryPairs'
  | 'maxHistoryLookupSteps' | 'memorySearchLimit' | 'maxStalledLookups' | 'maxRefs' | 'maxBytes' | 'maxEvidenceGroups'
  | 'maxGroupMembers' | 'maxGroupBytes' | 'maxLinkDepth' | 'maxPointQuestions' | 'maxScanRefs' | 'maxRankRows' | 'maxDeliveryRows'

/** Validated, deployment-owned allowances. A selector may only choose a direction for each. */
export type RecallBudgets = Readonly<Partial<Record<RecallBudgetKey, Readonly<{ min: number; base: number; max: number }>>>>

/** Configuration for the deterministic memory context consumer. */
interface EvidencePlanSettings {
  readonly mode?: 'off' | 'shadow' | 'active'
  /** Enable extra candidate nominations, peer context and expanded prompts beyond the original evidence plan. */
  readonly supplementalCues?: boolean | undefined
  /** Let complete, authorized combinations qualify independently of individual relevance. */
  readonly groupedEvidence?: boolean | undefined
  /** Disable individual enhancements without disabling ordinary ranking or source checks. */
  readonly disabledEnhancements?: readonly string[] | undefined
  readonly groupLimit?: number | undefined
  readonly groupMembers?: number | undefined
  readonly groupBytes?: number | undefined
  readonly linkDepth?: number | undefined
  readonly rankRows?: number | undefined
  /** Check already selected premises without giving tools new permissions. */
  readonly verifyPremises?: boolean | undefined
  readonly scanRefs?: number | undefined
  readonly maxRetainedRefs?: number | undefined
  readonly pageRows?: number | undefined
  readonly pointBudget?: number | undefined
}

export interface ContinuumMemoryContextConfig extends MemoryRetrievalConfig {
  /** Opt-in request projection and bounded evidence routing. */
  readonly evidencePlan?: EvidencePlanSettings | undefined
  /** Only nonconstant ranges participate in the corresponding budget decision. */
  readonly recallBudgets?: RecallBudgets | undefined
  /** Per-session lookup ceiling, shared with the replay tool guard. */
  readonly lookupStepLimits?: WeakMap<Session, { readonly maxHistoryLookupSteps: number; readonly maxStalledLookups: number }> | undefined
  readonly lookupProgress?: WeakMap<Session, { readonly steps: number; readonly stalled: number }> | undefined
  readonly maxHistoryLookupSteps?: number
  readonly maxStalledLookups?: number
  /** Optional bounded work selection. Omission retains native recent-history selection. */
  readonly workContext?: WorkSettings | undefined
  /** Live permission to read this Session's own work, independent of remote classification. */
  readonly workAllowed?: (agent: Agent) => boolean
  readonly verifyLesson?: LessonVerifier
  /** Check the evidence set locally; only active may change the original model input. */
  readonly evidenceCoverageMode?: 'off' | 'shadow' | 'active' | undefined
  /** One initial pool and at most one local supplement before the existing relevance batch. */
  readonly maxEvidencePasses?: number | undefined
  /** Number of additional original messages inspected during one recall. */
  readonly maxSourceReads?: number | undefined
  /**
   * Candidates offered to a mounted selector, which may route by tag before judging; the final recall still keeps
   * `maxTotalBytes`. Omitted means `maxCandidates`.
   */
  readonly maxPool?: number | undefined
  /** Read already verified relationships for eligible local records only. */
  readonly linksFor?: (agent: Agent, records: readonly MemoryRecord[], signal: AbortSignal, seeds: readonly MemoryRecord[]) =>
  Promise<ReadonlyMap<string, NonNullable<ContinuumMemorySelectionCandidate['linked']>>>
  /** Shared turn limit for read-only memory queries in an isolated or scoped profile. */
  readonly memorySearchLimit?: number
  /** Latest authorized local originals not yet covered by the hybrid snapshot. */
  readonly pendingOriginal?: (record: MemoryRecord) => boolean
  /** Revalidate evidence across steps of the same human question. */
  readonly evidenceRecall?: boolean | undefined
  /** Maximum fused candidates sent to Jev; omitted keeps the selector's default K1. */
  readonly maxRerankCandidates?: number | undefined
  /** Admission mode recorded with selector decisions. Omitted means `explicit`. */
  readonly admission?: 'explicit' | 'user-message' | 'compaction' | undefined
  /**
   * Record each read's query, ranking and injection as `continuum/memory-*` events. Off by default so an existing
   * composition keeps its current log.
   */
  readonly trace?: boolean | undefined
  /**
   * Require a mounted selector whose settled threshold judgment backs every injected candidate. Set on a deployment
   * that declares both Reflex and Continuum: without a selector the first pre-step fails instead of falling back to
   * lexical recall. Omitted means false, which keeps the single-function lexical path.
   */
  readonly requireSelector?: boolean | undefined
  /** Include verified source dates in the existing recall message without changing candidate selection. */
  readonly conflict?: {
    readonly presentation?: boolean
    readonly queryMode?: 'off' | 'shadow' | 'active'
    readonly writeMode?: 'off' | 'shadow' | 'active'
    readonly singleWriter?: boolean
    readonly calibrationVersion?: string
    readonly minChoiceConfidence?: number
    readonly noBelow?: number
    readonly yesAbove?: number
    readonly comparisonTimeoutMs?: number
    readonly maxQueryPairs?: number
    readonly maxPendingComparisons?: number
    readonly writeConcurrency?: number
    readonly isolatedHistory?: boolean
  } | undefined
}

function sourcePresentation(candidates: readonly MemoryCandidate[], pending?: ReadonlyMap<string, string>): ReadonlyMap<MemoryId, string> {
  const labels = new Map<MemoryId, string>()
  for (const candidate of candidates) {
    const { role, date } = evidenceOf(candidate)
    const speaker = role === 'user' ? 'User statement' : role === 'assistant' ? 'Assistant statement' : 'Historical source'
    if (date) labels.set(candidate.id, `${speaker}; original session: ${date.replace('T', ' ')} (time zone unknown).`)
    else if (role) labels.set(candidate.id, `${speaker}; original session date unknown.`)
    const check = pending?.get(candidate.id)
    if (check) labels.set(candidate.id, [labels.get(candidate.id), check].filter(Boolean).join(' '))
  }
  return labels
}

/** Candidate passed to the optional mounted Reflex selector. */
export interface ContinuumMemorySelectionCandidate {
  /** Local revision identity; never itself grants access. */
  readonly revision?: number
  /** Local immutable source binding for reuse, not provider input. */
  readonly sourceIdentity?: string
  /** Source message shared by every excerpt, without the quote offsets. Never sent to the provider. */
  readonly messageKey?: string
  /** Local chronology only. Neither this key nor the position is quoted to the provider. */
  readonly origin?: { readonly group: string; readonly position: number }
  /** Local nominations for this exact quote. Point zero is the whole query; subqueries follow in request order. */
  readonly pointRanks?: readonly { point: number; rank: number }[]
  /** Per-channel ranks before filtering or deduplication. Never sent as provider identifiers. */
  readonly routeRanks?: readonly { channel: string; point?: number; rank: number }[]
  /** Only links whose opposite revision is authorized in this request. */
  readonly references?: readonly ReferenceHint[]
  readonly linked?: readonly { id: string; kind: EvidenceRelation; newer: boolean }[]
  readonly facets?: readonly MemoryFacet[]
  /** Verified source Session date or minute, not the event date. */
  readonly date?: string
  /** Speaker of a single attributed source. */
  readonly role?: 'user' | 'assistant'
  readonly id: string
  readonly label: string
  readonly excerpt: string
  readonly score: number
  /** L1 index tags of the record; empty for untagged records. */
  readonly tags: readonly string[]
  /** Definition used to classify this exact record revision. */
  readonly taxonomy?: MemoryTaxonomyIdentity
}

/** Effective retrieval limits and admission mode a caller applied before selection. */
export interface ContinuumMemorySelectionLimits {
  readonly maxCandidates: number
  readonly maxExcerptBytes: number
  readonly maxTotalBytes: number
  readonly candidatePool: MemoryCandidatePool
  /** Candidate pool offered to the selector; equal to `maxCandidates` when unset. */
  readonly maxPool: number
  /** Maximum fused candidates offered to Jev relevance ranking (K1). */
  readonly maxRerankCandidates?: number
  readonly admission: 'explicit' | 'user-message' | 'compaction'
}

/** One goal still in scope after interpreting the user question. */
export interface MemoryTarget {
  readonly text: string
  readonly purposes: readonly string[]
  /** Provisional cues, including a default fact when no purpose was confirmed. */
  readonly inferredPurposes?: readonly string[]
  /** The bounded direction input did not contain the complete question. */
  readonly incomplete?: boolean
}

/** A query-local classification. All cited excerpts must survive delivery together. */
export interface MemoryAnnotation {
  readonly group?: EvidenceGroup
  readonly target: number
  readonly kind: string
  readonly ids: readonly string[]
}

interface SelectionResponse {
  readonly answers: Readonly<Record<string, {
    type: string
    noul?: number
    choice?: string
    confidence?: number
    probabilities?: Readonly<Record<string, number>>
  }>>
}

/** Minimal replayable outcome returned by a mounted Reflex selector. */
export interface ContinuumMemorySelection {
  /** Confirmed answers referenced by sequence instead of a new provider dispatch. */
  readonly reusedAnswers?: ReadonlyMap<string, SelectionResponse['answers'][string]>
  /** Category-only additions that must follow independent keeps when packing groups. */
  readonly supplementalIds?: ReadonlySet<string>
  readonly mode: 'off' | 'shadow' | 'active'
  readonly selectedIds: readonly string[]
  readonly baselineIds: readonly string[]
  readonly outcome: 'off' | 'baseline' | 'jev' | 'unknown'
  readonly confidence?: number
  readonly failure?: string
  /** Settled relevance evidence; older receipts may lack it. */
  readonly evaluation?: {
    readonly annotations?: readonly MemoryAnnotation[]
    /** Query-local membership already judged by the selector, not an additional keep/drop filter. */
    readonly collections?: readonly {
      readonly target: number
      readonly matched: readonly string[]
      readonly pending: readonly string[]
    }[]
    readonly classification?: { readonly kind: string; readonly reason?: string }
    readonly strategy: string
    readonly phase: string
    readonly policy?: {
      readonly evidenceRanking?: 'adaptive-v1' | 'tiered-v1'
      readonly selection: string
      readonly minRelevance: number
      readonly evidenceSelection?: boolean
    }
    readonly l1Route?: L1RouteEvidence
    readonly routing?: { readonly taxonomy?: MemoryTaxonomyIdentity; readonly tags: readonly string[] }
    readonly rankedIds?: readonly string[]
    readonly unscoredIds: readonly string[]
    readonly questionBindings?: readonly {
      readonly key: string
      readonly stage: string
      readonly candidateId: string
    }[]
    readonly response?: SelectionResponse
    readonly batches?: readonly { readonly response: SelectionResponse }[]
  }
}

/** Add L1 candidates using the same settled categories as the selector's filter. */
export type ExpandContinuumL1 = (categories: L1QueryCategories) => Promise<{
  readonly candidates: readonly ContinuumMemorySelectionCandidate[]
  readonly evidence: L1RouteEvidence
  readonly gateEvidence?: L1GateEvidence
  readonly candidateKeys?: readonly RecordKey[]
  readonly active?: boolean
}>

/** Optional Jev-backed selector installed by the profile's Reflex plugin. */
export interface ContinuumMemorySelector {
  /** @param agent - Current owner of the recall window.
   * @returns Whether this step paused without closing the turn or revoking past evidence.
   */
  recallPaused?(agent: Agent): boolean
  /** Start an authorized retrieval, not a model step.
   * @param agent - Session owner.
   * @param turn - Current turn, never reset by a lookup.
   * @returns Idempotent release reporting remaining milliseconds at the first release.
   */
  beginRecall?(agent: Agent, turn: number): () => number
  /** Bound one automatic search or explicit lookup, including preparation and all concurrent branches.
   * @param agent - Session owner.
   * @param parent - Upstream cancellation, never cancelled by the search.
   * @param read - All stages receive the same private signal.
   * @param expired - Report a local timeout without treating it as a negative result.
   * @returns The read result or nothing after a local deadline.
   */
  withinRecall?<T>(agent: Agent, parent: AbortSignal, read: (signal: AbortSignal) => Promise<T>,
    expired?: () => void): Promise<T | undefined>
  /** Assess a bounded set of work groups without changing long-term memory selection.
   * @param agent - Owner of the session and budget.
   * @param input - Current question, authorized excerpts and durable preparation callback.
   * @param signal - Cancellation for the owning turn.
   * @returns Bound classifications or no usable judgement.
   */
  judgeWork?(agent: Agent, input: {
    /** Separate per-turn judgements. The recall budget sees the query and usage, never the other lanes' rows. */
    readonly trajectory?: boolean
    readonly lane?: 'recent' | 'task' | 'recall' | 'goal' | 'relation' | 'summary'
    readonly query: string
    readonly rows: readonly {
      readonly ids: readonly string[]
      readonly text: string
      readonly replayRound?: boolean
      readonly jointEvidence?: boolean
      readonly origin?: ContinuumMemorySelectionCandidate['origin']
      readonly facets?: readonly MemoryFacet[]
      readonly date?: string | undefined
      readonly references?: readonly ReferenceHint[]
      readonly linked?: ContinuumMemorySelectionCandidate['linked']
      readonly id?: string
    }[]
    readonly current: () => boolean
    readonly owner: object
    readonly revision: string
    /** Limits for this step's optional history only. No model-provided numeric value is accepted. */
    readonly groupLimit?: number | undefined
    readonly groupMembers?: number | undefined
    readonly groupBytes?: number | undefined
    readonly historyBudget?: ContinuumRequestHistory['historyBudget']
    /** Independent allowances; the caller resolves each answer against its own range. */
    readonly recallBudgets?: RecallBudgets | undefined
    readonly used?: { readonly steps: number; readonly searches: number; readonly stalled: number } | undefined
    readonly prepare: (evidence: WorkJudgement) => SessionEvent<'continuum/history-projection'> | undefined
  }, signal: AbortSignal): Promise<{
    evidence: WorkJudgement
    applied: boolean
    reused?: readonly WorkJudgement[]
    budgetChoice?: WorkPlan['budgetChoice']
    recallChoices?: Readonly<Partial<Record<RecallBudgetKey, NonNullable<WorkPlan['budgetChoice']>>>> | undefined
  } | undefined>
  /** Classify goals on the authorized request. Undefined means the judgement failed; stop dispatch. */
  direct?(agent: Agent, query: string, recallId: string, current: () => boolean,
    signal: AbortSignal, reuseScope?: object, pointBudget?: number,
    policy?: Pick<EvidencePlanSettings, 'supplementalCues' | 'verifyPremises'>): Promise<readonly MemoryTarget[] | undefined>
  /** Assess only the supplied excerpts locally. Missing items are search cues, not proof of absence. */
  assessCoverage?(query: string, evidence: readonly {
    readonly id: string
    readonly excerpt: string
    readonly role?: 'user' | 'assistant'
    readonly date?: string
  }[]): {
    readonly missing: readonly string[]
    readonly order: readonly string[]
    readonly notes: ReadonlyMap<string, string>
    /** Existing IDs that would attach a value to the wrong subject. Never adds evidence. */
    readonly blocked?: readonly string[]
    /** Guidance grounded in this exact set. Recompute it if a cited excerpt disappears. */
    readonly advice?: string
    /** The question asks for a recommendation conditioned on prior personal context. */
    readonly preference?: boolean
  }
  /** @returns Stable model and route identity for versioned comparisons, never a credential or URL. */
  comparisonIdentity?(): string | undefined
  /** Compare authorized source statements independently of ordinary relevance. */
  compareEvidence?(agent: Agent, input: ComparisonInput, signal: AbortSignal): Promise<ComparisonResult>
  /** @returns The configured Jev selection settings, if provided by this selector. */
  runtimeConfiguration?(): {
    readonly mode: 'off' | 'shadow' | 'active'
    readonly selection: 'rank' | 'threshold'
    readonly evidenceSelection?: boolean
    readonly minRelevance: number
    readonly maxRerankCandidates?: number
    readonly maxCandidates?: number
    readonly taxonomy?: MemoryTaxonomyIdentity
  }
  select(
    agent: Agent,
    input: {
      readonly query: string
      readonly candidates: readonly ContinuumMemorySelectionCandidate[]
      /** Ephemeral identity of the exact authorized turn, not a transferable read ticket. */
      readonly reuseScope?: object
      readonly snapshotIdentity?: string
      readonly targets?: readonly MemoryTarget[]
      readonly earlier?: { targets: readonly MemoryTarget[]; candidates: readonly ContinuumMemorySelectionCandidate[] }
      readonly incompleteRange?: boolean
      /** Maximum authorized references judged and retained by the active rank selector, independent of page size. */
      readonly retentionLimit?: number
      readonly groupedEvidence?: boolean
      readonly originalQuestion?: string
      readonly priorGroups?: readonly EvidenceGroup[]
      readonly needs?: readonly EvidenceCondition[]
      readonly groupLimit?: number | undefined
      readonly groupMembers?: number | undefined
      readonly groupBytes?: number | undefined
      readonly rankRows?: number | undefined
      /** Optional second pass for unjudged leads; shared turn limits still apply. */
      readonly supplementRows?: number | undefined
      readonly visibleContext?: readonly ContinuumMemorySelectionCandidate[]
      readonly evidencePlan?: boolean
      readonly supplementalCues?: boolean
      readonly expandL1?: ExpandContinuumL1
      readonly isCurrent: () => boolean
      /** Applied limits and admission mode for the receipt; omitted when the caller does not own them. */
      readonly limits?: ContinuumMemorySelectionLimits
      /**
       * Stable id of the pre-step recall this selection belongs to. A selector that persists a receipt records it, so
       * the rerank receipt groups with the read it followed; a caller outside a pre-step recall passes none.
       */
      readonly recallId?: string
    },
    signal: AbortSignal,
  ): Promise<ContinuumMemorySelection>
}

/** One compacted human message offered for admission as a memory record. */
export interface ContinuumAdmissionCandidate {
  readonly id: string
  /** Complete original text of the message. */
  readonly content: string
}

/** One kept candidate and the tags Reflex assigned it. */
export interface ContinuumAdmittedMemory {
  readonly facets?: readonly MemoryFacet[]
  readonly id: string
  /** Index tags; empty when the candidate was kept without a Reflex judgement. */
  readonly tags: readonly string[]
  /** Present only after the provider answered every category for this record. */
  readonly taxonomy?: MemoryTaxonomyIdentity
  /** Sequence of the settled judgement in the owning Session. */
  readonly judgementSeq?: SessionSeq
}

/** Text one closed step produced, offered to the execution adjudicator. */
export type ContinuumExecutionCandidate = MemoryExecutionCandidate & {
  /** Only a verified originating event permits same-role batching. */
  readonly role?: 'assistant' | 'tool'
}

/** Replayable outcome returned by a mounted Reflex admitter. */
export interface ContinuumMemoryAdmission {
  /** Candidates to index; IDs absent from the request are ignored. */
  readonly admitted: readonly ContinuumAdmittedMemory[]
}

/** Optional Jev-backed admitter that selects and tags the compacted messages worth indexing. */
export interface ContinuumMemoryAdmitter {
  /** Same-role records that one replay judgement can score together. Absent for single-record providers. */
  readonly replayBatchSize?: number
  admit(
    agent: Agent,
    input: {
      readonly candidates: readonly ContinuumAdmissionCandidate[]
      readonly isCurrent: () => boolean
      /** The write trigger this admission belongs to; recorded on its receipts when the admitter writes them. */
      readonly writeId?: string
    },
    signal: AbortSignal,
  ): Promise<ContinuumMemoryAdmission>
  /**
   * Classify an already accepted user message. Failure never revokes the record.
   * @param agent - Agent whose Session owns the memory and judgement.
   * @param candidate - Source-backed record text and its ID.
   * @param writeId - Write trigger used to link the judgement to the record.
   * @param isCurrent - Rejects a stale record or disabled consumer before dispatch and application.
   * @param signal - Cancellation owned by the admission queue.
   * @param recoveryEvents - Same-session receipts captured before this recovery, never a new source of read authority.
   * @returns The completed classification, including an empty tag result, or undefined when not completed.
   */
  classifyStoredMessage?(agent: Agent, candidate: ContinuumAdmissionCandidate, writeId: string, isCurrent: () => boolean,
    signal: AbortSignal, recoveryEvents?: readonly SessionEvent[]): Promise<ContinuumAdmittedMemory | undefined>
  /** @returns The pinned target taxonomy for explicit backfill, if configured. */
  preparationTaxonomy?(): MemoryTaxonomyIdentity | undefined
  /** Classify historical user text for a different pinned taxonomy; does not activate it. */
  prepareStoredMessage?: NonNullable<ContinuumMemoryAdmitter['classifyStoredMessage']>
  /**
   * Judge which executed facts one closed step may record, when `executionAdmission` is `verified`. An admitter
   * without this method writes no execution records.
   * @param agent - Agent whose step produced the candidates.
   * @param input - candidates and a synchronous lifecycle check that prevents a stale write.
   * @param signal - cancellation for the judgement.
   * @returns the candidates kept as records, each with its tags; absent means none.
   */
  judgeExecution?(
    agent: Agent,
    input: {
      readonly candidates: readonly ContinuumExecutionCandidate[]
      readonly isCurrent: () => boolean
      /** The write trigger this judgement belongs to; recorded on its receipts when the admitter writes them. */
      readonly writeId?: string
      /** Durable history from which the admitter can recover its own prepared and settled batches. */
      readonly recoveryEvents?: readonly SessionEvent[]
    },
    signal: AbortSignal,
  ): Promise<readonly ContinuumAdmittedMemory[]>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional Reflex selector; absent keeps deterministic original behavior. */
    continuumMemorySelector?: ContinuumMemorySelector
    /** Optional Reflex admitter for compaction admission; absent admits every compacted human message. */
    continuumMemoryAdmitter?: ContinuumMemoryAdmitter
  }
}

/** Store lookup owned by the product profile; no global memory store is implied. */
export type ContinuumMemoryStoreOf = (agent: Agent) => MemoryRecordStore | undefined

/** Resolves the exact scopes visible to one agent request. */
export type ContinuumMemoryPrincipalOf = (agent: Agent) => ContinuumMemoryPrincipal

/** Two-stage hybrid operations supplied by the profile service. */
export type ContinuumHybridRecallProvider = Pick<ContinuumMemoryService, 'beginHybridRecall' | 'completeHybridRecall' | 'recordHybridRecall'>

/**
 * Install same-step bounded memory context on the existing pre-step waterfall.
 * Disposing the listener or its context prevents pending reads from injecting recall.
 * @param ctx - Cordis context that owns AgentLoop events.
 * @param storeOf - per-agent store resolver; returning undefined disables this agent.
 * @param config - retrieval and byte limits.
 * @returns idempotent synchronous disposer for the listener.
 */
export function installContinuumMemoryContext(
  ctx: Context,
  storeOf: ContinuumMemoryStoreOf,
  config: ContinuumMemoryContextConfig,
): () => void {
  let active = true
  const budget = retrievalBudget(config)
  const isActive = (): boolean => active
  const stop = ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    const composition = composeRecallQueryRecord(ctx, agent.session, messages)
    const query = composition.query
    const note = recallNote(ctx, agent, turn, step, query, composition)
    try {
      if (!isActive()) { note.decide('consumer-inactive'); return decision }
      if (decision.kind === 'reject') { note.decide('step-rejected'); return decision }
      const store = storeOf(agent)
      if (store === undefined) { note.decide('no-store'); return decision }
      if (query === undefined) { note.decide('no-query'); return decision }
      signal.throwIfAborted()
      const startedAt = Date.now()
      const { workingSet, report, facts } = retrieveMemoryWorkingSetWithReport(store, budget, query.text)
      const retrievalFacts = retrievalSourceFacts(facts, budget, undefined, startedAt,
        budget.index !== undefined && facts.candidatePool !== 'all')
      const freshness = freshnessFacts(
        workingSet.candidates,
        recallComparisonMessages(ctx, agent.session, decision, messages, { turn, step }),
        startedAt,
      )
      const kept = freshness.kept
      const alreadyPresentRecords = freshness.facts.alreadyPresentCount
      // Re-render from the kept candidates: the model must see exactly the records `recordIds` names.
      const rendered = kept.length === 0 ? undefined : renderMemoryWorkingSet(workingSet.query, kept)
      // 同 controller 路径：回执据真实写入结果决定是否省略查询依据。
      const retrievalTraced = config.trace === true
        && recordMemoryRetrieval(retrievalRecorder(ctx, agent), {
          query: query.text, querySource: query.source, limits: retrievalLimits(config), selectorMounted: false, report,
          recallId: note.recallId, queryFacts: composition.facts, retrievalFacts, filterFacts: freshness.facts,
          ...(rendered === undefined ? {} : { injection: { workingSet: rendered, dropped: [] } }),
        })
      if (rendered === undefined) {
        if (alreadyPresentRecords > 0) {
          note.decide('no-query-match', { report, alreadyPresentRecords, retrievalTraced })
          return decision
        }
        note.decide(report.activeRecords === 0 ? 'empty-store' : 'no-candidates',
          { report, retrievalTraced })
        return decision
      }
      const message = recallMessage(rendered)
      note.decide('injected', {
        report, injectedRecords: rendered.candidates.length, alreadyPresentRecords,
        resultMessageId: String(message.id), retrievalTraced,
      })
      return { ...decision, messages: [...decision.messages, message] }
    } catch (error: unknown) {
      note.decide(signal.aborted ? 'cancelled' : 'error')
      throw error
    }
  })
  const dispose = ctx.effect(() => () => {
    active = false
    stop()
  })
  return () => { void dispose() }
}

type RecallHistory = RequestHistory & Partial<Pick<ContinuumRequestHistory,
  'preview' | 'historyBudget' | 'prepareWorkBatch' | 'bindRecent' | 'bindWork' | 'clearRecall' | 'restrictHistory' | 'guardLookup' | 'guardRecall'
  | 'coveringRecall' | 'retainedRecallRows' | 'replacesPriorRecall' | 'delivered' | 'deliveredChoices' | 'deliveredReadbacks' | 'olderEvidence' | 'prepareEvidence' | 'collectsEvidence'>>

/**
 * Install the lifecycle-aware consumer. The controller owns switch state,
 * authorization, and invalidation; an absent controller leaves messages intact.
 * Disposing the listener or its context prevents pending reads from injecting recall.
 * @param ctx - Cordis context that owns AgentLoop events.
 * @param controllerOf - per-agent Continuum controller resolver.
 * @param principalOf - exact scope resolver for the current agent.
 * @param config - retrieval and byte limits; its admission mode is recorded with selector decisions.
 * @param selectorOf - Reads the optional Jev selector at request time. Without one, only candidates that share a
 * query term are injected.
 * @param pendingOf - Admissions the read waits for, so records from a just-completed compaction are visible.
 * @param tagsOf - L1 tags and classification identity for one record revision, passed to the selector.
 * @param l1IdsOf - Candidate membership from the tag postings; undefined uses the authorized corpus.
 * @param hybridOf - SQLite-backed two-stage recall provider, required only when candidatePool is `hybrid`.
 * @param compareQuery - optional comparison of records already selected and within the recall budget.
 * @param linkRecall - optional lookup of one previously compared peer that still qualifies for this query.
 * @returns idempotent synchronous disposer for the listener.
 */
export function installContinuumMemoryControllerContext(
  ctx: Context,
  controllerOf: (agent: Agent) => ContinuumMemoryController | undefined,
  principalOf: ContinuumMemoryPrincipalOf,
  config: ContinuumMemoryContextConfig,
  selectorOf: () => ContinuumMemorySelector | undefined = () => undefined,
  pendingOf: (agent: Agent, lookup: boolean, afterInput: boolean) => Promise<void> | undefined = () => undefined,
  tagsOf: (agent: Agent, id: MemoryId, revision: number, taxonomy?: MemoryTaxonomyIdentity) => Pick<MemoryIndexEntry, 'tags' | 'taxonomy' | 'facets'> = () => ({ tags: [] }),
  l1IdsOf: (agent: Agent, categories: L1QueryCategories) => ReadonlySet<MemoryId> | undefined = () => undefined,
  hybridOf: (agent: Agent) => ContinuumHybridRecallProvider | undefined = () => undefined,
  compareQuery?: QueryComparison,
  linkRecall?: LinkRecall,
): () => void {
  const disabledFeatures = new Set(config.evidencePlan?.disabledEnhancements)
  const directories = new WeakMap<Session, ReferenceDirectory>()
  const directoryOf = (session: Session, records: readonly MemoryRecord[], isolated = false) => {
    if (disabledFeatures.has('directory')) return undefined
    // A scoped lookup may run while another reader awaits a hybrid result. Never change its postings in place.
    const index = (!isolated && directories.get(session)) || new ReferenceDirectory()
    try {
      index.sync(records)
      if (!isolated) directories.set(session, index)
      return index
    } catch {
      // No partial index can outlive a failed sync. Native sources retain their own read and version checks.
      if (!isolated) directories.delete(session)
      ctx.logger.warn('Continuum: original-range index unavailable; using ordinary authorized retrieval.')
      return undefined
    }
  }
  const peerLimit = (limit: number) => disabledFeatures.has('relations') ? 0 : limit
  const scopes = new WeakMap<Session, { controller: ContinuumMemoryController; key: string; owner: object }>()
  const prior = new WeakMap<Session, {
    turn: number
    step: number
    question: string
    reuseScope: object
    additions?: readonly MemoryCandidate[]
    additionCalls?: ReadonlyMap<string, ToolCallId>
    requiredIds?: readonly string[]
    visible?: readonly MemoryRecord[]
    messageId: string
    recall: string
    controller: ContinuumMemoryController
    selector: ContinuumMemorySelector
    ticket: ContinuumMemoryReadTicket
    currentSnapshot?: () => Promise<boolean>
    targets?: readonly MemoryTarget[]
    limits: string
    candidates: readonly MemoryCandidate[]
  }>()
  let active = true
  const isActive = (): boolean => active
  const disabled = new WeakSet<Agent>()
  type StepSettings = ContinuumMemoryContextConfig & { readonly lookupLimit?: number }
  const noEvidence = 'No qualifying evidence was returned. This does not establish absence.'
  const spent = new WeakMap<Session, { turn: number; searches: number }>()
  const usageFor = (session: Session, turn: number) => {
    const previous = spent.get(session)
    if (previous?.turn === turn) return previous
    const usage = { turn, searches: 0 }
    spent.set(session, usage)
    return usage
  }
  type Choices = NonNullable<Awaited<ReturnType<NonNullable<ContinuumMemorySelector['judgeWork']>>>>['recallChoices']
  const nextWork = new WeakMap<Session, {
    turn: number
    step: number
    message: string
    current: () => boolean
    choices: Choices
    sourceRecallId: string
    ranges: RecallBudgets
  }>()
  const stepSettings = (session: Session, choices?: Choices, priorWork?: Choices): StepSettings => {
    const ranges = config.recallBudgets
    if (!ranges) return config
    const value = (key: RecallBudgetKey, fixed: number) => {
      const range = ranges[key]
      if (!range) return fixed
      const vote = (key === 'maxRefs' || key === 'maxBytes' ? priorWork : choices)?.[key]
      return vote === 'increase' ? range.max : vote === 'decrease' ? range.min : range.base
    }
    const work = config.workContext
    const maxHistoryLookupSteps = value('maxHistoryLookupSteps', config.maxHistoryLookupSteps ?? 16)
    const maxStalledLookups = value('maxStalledLookups', config.maxStalledLookups ?? 3)
    config.lookupStepLimits?.set(session, { maxHistoryLookupSteps, maxStalledLookups })
    return {
      ...config, maxHistoryLookupSteps, maxStalledLookups,
      ...(config.evidencePlan?.groupedEvidence ? { evidencePlan: {
        ...config.evidencePlan,
        ...(ranges.maxEvidenceGroups ? { groupLimit: value('maxEvidenceGroups', ranges.maxEvidenceGroups.base) } : {}),
        ...(ranges.maxGroupMembers ? { groupMembers: value('maxGroupMembers', ranges.maxGroupMembers.base) } : {}),
        ...(ranges.maxGroupBytes ? { groupBytes: value('maxGroupBytes', ranges.maxGroupBytes.base) } : {}),
        ...(ranges.maxLinkDepth ? { linkDepth: value('maxLinkDepth', ranges.maxLinkDepth.base) } : {}),
        ...(ranges.maxRankRows ? { rankRows: value('maxRankRows', ranges.maxRankRows.base) } : {}),
        ...(ranges.maxPointQuestions && config.evidencePlan.pointBudget ? {
          pointBudget: Math.min(config.evidencePlan.pointBudget, value('maxPointQuestions', ranges.maxPointQuestions.base)),
        } : {}),
        ...(ranges.maxScanRefs && config.evidencePlan.scanRefs ? {
          scanRefs: Math.min(config.evidencePlan.scanRefs, value('maxScanRefs', ranges.maxScanRefs.base)),
        } : {}),
        ...(ranges.maxDeliveryRows && config.evidencePlan.pageRows ? {
          pageRows: Math.min(config.evidencePlan.pageRows, value('maxDeliveryRows', ranges.maxDeliveryRows.base)),
        } : {}),
      } } : {}),
      maxExcerptBytes: value('maxExcerptBytes', config.maxExcerptBytes), maxTotalBytes: value('maxTotalBytes', config.maxTotalBytes),
      lookupLimit: Math.min(config.maxCandidates, value('lookupLimit', config.maxCandidates)),
      ...(config.memorySearchLimit ? { memorySearchLimit: value('memorySearchLimit', config.memorySearchLimit) } : {}),
      ...(config.maxSourceReads !== 0 && ranges.maxSourceReads ? { maxSourceReads: value('maxSourceReads', 4) } : {}),
      ...(config.conflict && ranges.maxQueryPairs ? { conflict: { ...config.conflict, maxQueryPairs: value('maxQueryPairs', 3) } } : {}),
      ...(work ? { workContext: { ...work, maxRefs: value('maxRefs', work.maxRefs), maxBytes: value('maxBytes', work.maxBytes) } } : {}),
    }
  }
  ctx.on('tools/pre-execute', (exec, next) => {
    if (exec.agent && disabled.has(exec.agent) && ['history_search', 'history_read', 'memory_search', 'reflex_memory', 'search_shared_history'].includes(exec.name)) {
      return Promise.resolve({ kind: 'deny' as const, reason: 'History is disabled for this request.' })
    }
    return next()
  })
  interface Continuation {
    readonly recallId: string
    readonly evidence?: Omit<EvidenceBatch, 'rows'> | undefined
    readonly queryKey: string
    readonly limit: number
    readonly returned?: { readonly callId: ToolCallId; readonly limit: number; readonly text: string }
    readonly rows: readonly MemoryCandidate[]
    readonly dependencies: readonly MemoryAnnotation[]
    readonly membership?: ReadonlyMap<string, string>
    readonly recall?: string
    readonly calls: readonly ToolCallId[]
    readonly current: () => boolean
    readonly snapshot?: () => Promise<boolean>
  }
  const nextEvidence = (evidence: Continuation['evidence'], rows: readonly MemoryCandidate[], receipt: string) => evidence && ({
    ...evidence, related: [...evidence.related ?? [], ...rows.map(row => ({ row, receipt }))],
  })
  const lookups = new WeakMap<Session, {
    turn: number
    step: number
    target: string
    originalQuestion: string
    inputId?: string | undefined
    targets?: readonly MemoryTarget[]
    evidence: TaskEvidence
    seen: Set<string>
    pages: Map<string, Continuation>
    usage: { searches: number }
    settings: StepSettings
    stopped: boolean
    interruptedAutomatic?: boolean
    exhausted?: boolean
  }>()
  const maximum = config.memorySearchLimit
  if (maximum || config.recallBudgets || config.evidencePlan?.groupedEvidence) ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    spent.delete(session)
    nextWork.delete(session)
    config.lookupStepLimits?.delete(session)
    config.lookupProgress?.delete(session)
    lookups.delete(session)
    prior.delete(session)
    scopes.delete(session)
  })
  if (maximum) ctx.inject(['tools', 'continuumMemorySelector'], (scope) => {
    if (!scope.continuumMemorySelector?.direct) return
    scope.tools.register(defineTool({
      name: 'memory_search',
      description: 'Search authorized memories for a missing fact, not a guessed answer. For an exact quote use history_search or history_read. Results may be incomplete.',
      parameters: {
        query: { type: 'string', required: true, description: 'A new question about the missing evidence.' },
        source: { type: 'string', description: 'Restrict to user or assistant statements.' },
        time_range: { type: 'string', description: 'Inclusive statement dates YYYY-MM-DD/YYYY-MM-DD.' },
        limit: { type: 'integer', description: 'Reduce the maximum number of returned excerpts.' },
        ...(config.evidencePlan?.mode === 'active' && config.evidencePlan.maxRetainedRefs ? {
          cursor: { type: 'string' as const, description: 'Continue a ranked page with the same question and filters.' },
        } : {}),
      },
      output: { schema: { type: 'string' }, render: (_args, value: string) => [{ type: 'text', text: value }] },
      presentCall: args => ({ card: 'generic', title: 'Search memory', kind: 'read', rawInput: args }),
      execute: async (args, { agent, signal, callId }) => {
        const window = agent && lookups.get(agent.session)
        const selector = selectorOf()
        const controller = agent && controllerOf(agent)
        const page = args.cursor !== undefined ? window?.pages.get(args.cursor) : undefined
        if (!agent || !controller || !selector || !window || window.stopped || window.exhausted || selector.recallPaused?.(agent) || !active
          || (!selector.withinRecall && !page?.returned && window.usage.searches >= (window.settings.memorySearchLimit ?? 0))
          || controller.state().mode !== 'active' || selector.runtimeConfiguration?.().mode !== 'active') {
          throw new Error('Memory search is unavailable for this turn.')
        }
        const query = args.query.trim()
        const limit = args.limit ?? config.maxCandidates
        const [from = '', to = '', extra] = args.time_range?.split('/') ?? []
        if (!query || !Number.isSafeInteger(limit) || limit < 1 || limit > config.maxCandidates
          || (args.source !== undefined && args.source !== 'assistant' && args.source !== 'user')
          || (args.time_range !== undefined && (extra !== undefined || [from, to].some(day => !/^\d{4}-\d{2}-\d{2}$/u.test(day)
            || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) || from > to))) {
          throw new Error('Supply a nonempty question and valid, narrower search limits.')
        }
        const fingerprint = JSON.stringify([query, args.source, args.time_range])
        if (args.cursor !== undefined) {
          const history = ctx.get('requestHistory') as RecallHistory | undefined
          if (!page || page.queryKey !== fingerprint || !history?.delivered || !history.guardLookup
            || (args.limit !== undefined && limit > page.limit) || !page.current()
            || (page.recall && !history.delivered(agent.session, `recall:${page.recall}`))
            || page.calls.some(id => !history.delivered?.(agent.session, `call:${id}`))) {
            throw new Error('This page is unavailable. Check the question, filters and previous delivery.')
          }
          const receipt = page.returned
          if (receipt) {
            if (receipt.callId !== callId || receipt.limit !== limit || Buffer.byteLength(receipt.text) > window.settings.maxTotalBytes) {
              throw new Error('This page has already been read.')
            }
          } else {
            // Claim before asynchronous validation. A concurrent caller cannot advance the same cursor twice.
            window.pages.delete(args.cursor)
            window.usage.searches++
          }
          if (page.snapshot && !await page.snapshot()) throw new Error('The memory snapshot changed. This page has expired.')
          signal.throwIfAborted()
          if (lookups.get(agent.session) !== window || lookups.get(agent.session)?.stopped || !page.current()) throw new Error('This page has expired.')
          if (receipt) return receipt.text
          const count = Math.min(page.limit, limit, window.settings.lookupLimit ?? limit)
          const rows = page.rows.slice(0, count)
          const next = randomUUID()
          const suffix = `\nMore evidence: cursor=${next}`
          const bytes = window.settings.maxTotalBytes
          const allowance = bytes - Buffer.byteLength(suffix)
          const rendered = budgetMemoryWorkingSetWithDrops(query, rows, allowance, sourcePresentation(rows, page.membership)).workingSet
          const visible = new Set<string>(rendered.candidates.map(row => row.id))
          const pending = page.rows.filter(row => !visible.has(row.id))
          if (!visible.size || page.dependencies.some(({ ids }) => ids[0] && visible.has(ids[0])
            && pending.some(row => row.id === ids[1]))) throw new Error('The complete evidence group does not fit on this page.')
          const text = rendered.text + (pending.length ? suffix : '')
          history.guardLookup(agent.session, callId, page.current, page.calls, page.recall, text, [], [], [],
            page.evidence && { ...page.evidence, rows: rendered.candidates })
          const batch = page.evidence
          if (batch) captureObservationEvidence(ctx, agent.session, 'memory_evidence_group', () => ({
            metadata: { turn: window.turn, step: window.step, recallId: page.recallId, callId, phase: 'page' },
            input: observedPage({ ...batch, rows: rendered.candidates }),
          }), page.current)
          window.pages.set(args.cursor, { ...page, rows: [], dependencies: [], returned: { callId, limit, text } })
          if (pending.length) window.pages.set(next, { ...page, rows: pending, calls: [...page.calls, callId], limit: count,
            evidence: nextEvidence(page.evidence, rendered.candidates, `call:${callId}`) })
          return text
        }
        if (window.seen.has(fingerprint)) throw new Error('This question has already been searched.')
        window.seen.add(fingerprint)
        window.usage.searches++
        const search = (scope: AbortSignal) => memorySearch(window.settings, query, agent, window.turn, window.step, scope, {
          kind: 'lookup', limit: Math.min(limit, window.settings.lookupLimit ?? limit), explicitLimit: args.limit, window, callId, fingerprint,
          accepts: (row) => {
            const source = evidenceOf(row, agent.session)
            const day = source.date?.slice(0, 10)
            return (!args.source || source.role === args.source) && (!from || (!!day && day >= from && day <= to))
          },
        })
        const result = selector.withinRecall
          ? await selector.withinRecall(agent, signal, search, () => {
            throw new Error('The memory search timed out. Do not infer absence.')
          }) : await search(signal)
        const after = lookups.get(agent.session)
        if (selector.recallPaused?.(agent) && result?.kind !== 'recall') {
          throw new Error('No settled result for this step. An interrupted search does not establish absence.')
        }
        if (result?.kind === 'reject' || after?.stopped || after !== window) {
          window.stopped = true
          throw new Error('Memory search did not complete. Do not infer absence.')
        }
        return result?.text || noEvidence
      },
    }))
  })
  const stop = ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    const composition = composeRecallQueryRecord(ctx, agent.session, messages)
    const { query } = composition
    const note = recallNote(ctx, agent, turn, step, query, composition)
    const history = ctx.get('requestHistory') as RecallHistory | undefined
    history?.bindWork?.(agent.session)
    history?.bindRecent?.(agent.session)
    if (decision.kind === 'reject') { note.decide('step-rejected'); return decision }
    if (!query) { note.decide('no-query'); return decision }
    const session = agent.session
    const source = composition.facts.selectedSource
    const message = query.source === 'latest-user-message' && source && 'messageId' in source ? source.messageId : undefined
    const goal = ctx.get('sessionProjections')?.stateOf(session, 'goal')?.current?.goal
    const target = config.evidencePlan?.mode === 'active'
      ? JSON.stringify([query.source, source, query.text, goal?.id, goal?.revision]) : ''
    const window = lookups.get(session)
    if (window && window.turn === turn && window.target !== target) {
      // Invalidate pending reads before any asynchronous work. A new input cannot replenish this turn's budget.
      lookups.delete(session)
      prior.delete(session)
      scopes.delete(session)
      nextWork.delete(session)
      history?.clearRecall?.(session)
    }
    const pending = nextWork.get(session)
    nextWork.delete(session)
    const priorWork = pending && pending.turn === turn && pending.step === step && pending.message === message && pending.current()
      ? pending.choices : undefined
    const settings = stepSettings(session, undefined, priorWork)
    if (pending && priorWork && settings.workContext) captureObservationEvidence(ctx, session, 'memory_budget_choice', () => ({
      metadata: { turn, step, recallId: note.recallId, lane: 'task', phase: 'next_step', messageId: message,
        sourceRecallId: pending.sourceRecallId },
      input: { lane: 'task', recallBudgets: pending.ranges },
      output: { recallChoices: priorWork, effectiveLimits: observedLimits(pending.ranges, settings) },
    }), pending.current)
    const separate = config.evidencePlan?.mode === 'active'
    const work = settings.workContext
    let notice: UserMessage | undefined
    let preparedWork: WorkPlan | undefined
    const position = { turn, step }
    const current = () => active && !signal.aborted && config.workAllowed?.(agent) === true
    const independent = separate && !!history?.bindRecent
    // Keep the historical profile stable even when the task shrinks, expires or has no projection.
    const historySettings = independent && config.workContext
      ? { ...config.workContext, mode: 'active' as const, longTaskEvidence: false } : undefined
    let recentPlan: WorkPlan = { ...position, current, groups: [] }
    if (independent) history.bindRecent?.(session, recentPlan)
    const native = work && (independent || work.mode !== 'off') ? session.deriveMessages() : []
    const observeBound: {
      task?: (plan: WorkPlan) => void
      recent?: (plan: WorkPlan) => void
      recall?: (limits: StepSettings) => void
    } = {}
    const choose = async (lane: 'task' | 'recent' | 'recall', scope = signal) => {
      const recent = lane === 'recent'
      const budgetOnly = lane === 'recall'
      if (!work || !history || !current() || !(step > 1 || decision.messages.length)
        || historyDisabled(query.text) || knownThrough(query.text) !== undefined
        || (recent && !independent) || (budgetOnly && !config.recallBudgets)
        || ((lane === 'task' || !independent) && (work.mode === 'off' || !history.bindWork))) return
      const state = lane === 'task' ? ctx.get('sessionProjections')?.stateOf(session, 'continuumWork') : undefined
      if (lane === 'task' && !state) throw new Error('Work selection requires Session projections')
      const older = recent ? history.olderEvidence?.(session, native, position, historySettings) ?? [] : []
      const liveIds = independent && state ? new Set([...state.refs, ...state.chain?.flatMap(group => group.refs) ?? []]
        .filter(ref => ref.turn === turn).map(ref => ref.id)) : undefined
      const prepared = state && prepareWork(state, native, work, position, current)
      const plan: WorkPlan = prepared
        ? { ...prepared, shadow: work.mode === 'shadow', groups: liveIds
          ? prepared.groups.filter(g => g.ids.every(id => liveIds.has(id))) : prepared.groups }
        : { ...position, current, groups: older }
      const selector = selectorOf()
      const controller = controllerOf(agent)
      const ticket = controller?.beginRead(principalOf(agent))
      if (controller && ticket && selector?.judgeWork && history.prepareWorkBatch && (budgetOnly || plan.groups.length)) {
        const valid = readGuard(controller, ticket, () => current() && older.every(group => group.readEvidence?.())
          && sameService(selector, selectorOf()) && controller === controllerOf(agent), principalOf, agent)
        const progress = config.lookupProgress?.get(session)
        const bytes = recent ? historySettings?.maxBytes ?? work.maxBytes : work.maxBytes
        const quotes = workRows(plan, native, bytes - Buffer.byteLength(query.text), query.text)
        const originals = new Map<string, MemoryRecord>()
        if (quotes.some(row => row.replayRound)) {
          const users = memorySources(session).users
          for (const record of controller.authorizedCorpus(ticket) ?? []) {
            const ref = record.sourceRefs[0]
            if (ref.sessionId !== session.id || !sourceGroup(record)) continue
            const source = users.get(ref.eventSeq)?.data
            if (source?.source.kind === 'user' && messageText(source.content).includes(record.content)) originals.set(source.id, record)
          }
        }
        const directory = settings.evidencePlan?.groupedEvidence && originals.size
          ? directoryOf(session, [...originals.values()], true) : undefined
        const rows = quotes.map((row) => {
          const record = row.replayRound && originals.get(row.ids[0] ?? '')
          if (!record) return row
          const group = sourceGroup(record)
          const time = record.sourceTimes?.[0]
          if (!group || !time) return row
          const date = verifiedStatementDate(record, time.source)
          const indexed = directory?.describe(record, 0, record.content.length, peerLimit(settings.maxSourceReads ?? 4))
          const facets = (indexed?.ranges ?? (disabledFeatures.has('directory') ? [] : userIntervals(record)))
            .filter(span => row.text.includes(record.content.slice(span.start, span.end)))
          return { ...row, id: record.id, origin: { group, position: time.messageIndex }, facets, date,
            ...(indexed ? { references: indexed.references } : {}) }
        })
        const ranges = !recent && (work.mode === 'active' || (independent && budgetOnly)) && message && ticket.principal.scopes.length && controller.state().mode === 'active'
          && selector.runtimeConfiguration?.().mode === 'active' ? config.recallBudgets : undefined
        const usage = ranges && usageFor(session, turn)
        let historyBudget = budgetOnly || plan.shadow || (separate && !recent) ? undefined : history.historyBudget
        const optional: Partial<Record<RecallBudgetKey, NonNullable<RecallBudgets[RecallBudgetKey]>>> = {}
        if ((ranges || historyBudget) && (rows.length || budgetOnly) && valid()) {
          const meter = ctx.get('tokenMeter')
          let remaining = historyBudget?.min ?? 0
          for (const row of native) {
            if (remaining < 0 || !historyBudget) break
            remaining -= meter?.estimateMessage(row) ?? estimateMessage(row)
          }
          // A partial ballot cannot tell whether an omitted group is safe to drop from history.
          if (remaining >= 0 || rows.length < plan.groups.length) historyBudget = undefined
          const records = controller.authorizedCorpus(ticket)?.length ?? 0
          for (const key of Object.keys(ranges ?? {}) as RecallBudgetKey[]) {
            if (budgetOnly === (key === 'maxRefs' || key === 'maxBytes')) continue
            const range = ranges?.[key]
            if (!range || range.min === range.max) continue
            if (['maxEvidenceGroups', 'maxGroupMembers', 'maxGroupBytes', 'maxLinkDepth', 'maxPointQuestions',
              'maxScanRefs', 'maxRankRows', 'maxDeliveryRows'].includes(key)) {
              if (!settings.evidencePlan?.groupedEvidence || (records < 2 && rows.length < 2)) continue
            } else if (key === 'maxRefs') {
              if (!state || state.refs.length <= range.min) continue
            } else if (key === 'maxBytes') {
              if (rows.length === plan.groups.length
                && rows.reduce((bytes, row) => bytes + Buffer.byteLength(row.text), Buffer.byteLength(query.text)) <= range.min) continue
            } else if (key === 'maxHistoryLookupSteps' || key === 'maxStalledLookups') {
              if (!progress) continue
            } else if (!records
              || (key === 'maxSourceReads' && (records <= range.min
                || config.evidenceCoverageMode !== 'active' || config.maxSourceReads === 0))
              || (key === 'maxQueryPairs' && (!config.conflict?.queryMode || config.conflict.queryMode === 'off'))
              || ((key === 'lookupLimit' || key === 'memorySearchLimit') && (!selector.direct || !config.memorySearchLimit))) continue
            const ceiling = key === 'maxScanRefs' ? config.evidencePlan?.scanRefs
              : key === 'maxDeliveryRows' ? config.evidencePlan?.pageRows
                : key === 'maxPointQuestions' ? config.evidencePlan?.pointBudget
                  : key === 'lookupLimit' ? config.maxCandidates : Infinity
            if (ceiling === undefined || ceiling <= range.min) continue
            optional[key] = ceiling < range.max ? { min: range.min, base: Math.min(range.base, ceiling), max: ceiling } : range
          }
        }
        const requested = !!(budgetOnly ? Object.keys(optional).length : rows.length) && valid()
        const used = usage && Object.keys(optional).length ? {
          steps: progress?.steps ?? 0, searches: usage.searches, stalled: progress?.stalled ?? 0,
        } : undefined
        const answer = requested ? await selector.judgeWork(agent, {
          lane,
          query: query.text, rows, current: valid, owner: controller,
          groupLimit: disabledFeatures.has('historyGroups') ? 0 : settings.evidencePlan?.groupedEvidence
            ? Math.min(settings.evidencePlan.pointBudget ?? Infinity, settings.evidencePlan.groupLimit ?? Infinity) : undefined,
          groupMembers: settings.evidencePlan?.groupMembers,
          groupBytes: settings.evidencePlan?.groupBytes,
          historyBudget,
          ...(used ? { recallBudgets: optional, used } : {}),
          revision: JSON.stringify([ticket.generation, ticket.principal,
            ctx.get('sessionProjections')?.stateOf(agent.session, 'goal')?.current?.goal.revision]),
          prepare: evidence => valid() ? history.prepareWorkBatch?.(agent.session, plan, evidence) : undefined,
        }, scope).catch((error: unknown) => {
          scope.throwIfAborted()
          if (!independent || lane !== 'task') throw error
          // The provider owns shared stop decisions. Discard only this optional judgement, without retrying it.
          ctx.logger.warn('Continuum: task judgement failed; no task additions for this step.')
          return undefined
        }) : undefined
        if (requested) {
          const kind = recent ? 'history_selection' : budgetOnly ? 'memory_budget_choice' : 'work_judgement'
          const observe = (phase: 'judged' | 'bound', bound?: WorkPlan, limits?: StepSettings) => {
            captureObservationEvidence(ctx, session, kind, () => {
              const vote = answer?.evidence
              return {
                metadata: { ...position, recallId: note.recallId, lane, phase, messageId: message,
                  requestDigest: vote?.requestDigest, preparedSeq: vote?.preparedSeq },
                input: { lane, ...position, messageId: message, queryDigest: digestOfIdentity(query.text),
                  scopes: scopeRefs(ticket.principal.scopes), ruleVersion: vote?.ruleVersion,
                  groups: rows.map(row => row.ids),
                  ...(state ? { refs: state.refs, chain: state.chain, advised: state.advised, invalidated: state.invalidated } : {}),
                  ...(historyBudget ? { historyRetainRange: { min: historyBudget.min, max: historyBudget.max },
                    historyRetainTokens: historyBudget.base } : {}),
                  ...(used ? { recallBudgets: optional, used } : {}) },
                output: { ...(vote && observedVote(vote)), applied: answer?.applied, reused: answer?.reused?.map(observedVote),
                  budgetChoice: answer?.budgetChoice, recallChoices: answer?.recallChoices,
                  ...(!answer ? { reason: 'no-judgement' } : plan.shadow ? { reason: 'shadow' }
                    : !answer.applied ? { reason: 'not-applied' } : {}),
                  ...(bound ? { plan: observedPlan(bound) } : {}),
                  ...(limits ? { effectiveLimits: observedLimits(optional, limits) } : {}) },
              }
            }, valid)
          }
          observe('judged')
          if (lane === 'recall') observeBound.recall = limits => observe('bound', undefined, limits)
          else observeBound[lane] = bound => observe('bound', bound)
        }
        if (independent && lane === 'task' && requested && (!answer || !valid())) return
        if (budgetOnly) {
          if (answer?.applied && valid() && spent.get(session) === usage) return { choices: answer.recallChoices }
          return
        }
        if (answer && valid()) {
          if (!answer.applied || plan.shadow) return { plan: { ...plan, evidence: answer.evidence, current: valid } }
          if (!recent && message && usage && spent.get(session) === usage && answer.recallChoices) {
            const choices = answer.recallChoices
            if (choices.maxRefs || choices.maxBytes) nextWork.set(session, { turn, step: step + 1, message,
              current: valid, choices, sourceRecallId: note.recallId, ranges: optional })
          }
          let bound: WorkPlan = { ...plan, current: valid, budgetChoice: answer.budgetChoice }
          for (const previous of answer.reused ?? []) {
            bound = recent ? reuseHistoryAnswers(bound, previous, rows) : applyWorkAnswers(bound, previous, false).plan
          }
          if (recent && answer.reused?.includes(answer.evidence)) return { plan: bound }
          const update = applyWorkAnswers(bound, answer.evidence, !recent && work.advice && !answer.reused?.includes(answer.evidence))
          return { ...update, choices: answer.recallChoices }
        }
      }
      if (!budgetOnly) return { plan }
    }
    const taskSelection = choose('task')
    const recentSelection = choose('recent')
    const bindTask = (task: Awaited<typeof taskSelection>) => {
      if (task?.plan?.current()) {
        preparedWork = task.plan
        history?.bindWork?.(session, task.plan)
        notice = 'notice' in task ? task.notice : undefined
      }
    }
    let bound = false
    const delivery = async () => {
      if (bound) return
      const recent = await recentSelection
      signal.throwIfAborted()
      if (recent?.plan) {
        recentPlan = recent.plan
        history?.bindRecent?.(session, recentPlan)
        observeBound.recent?.(recentPlan)
      }
      if (!independent) bindTask(await taskSelection)
      bound = true
    }
    const recall = async (scope: AbortSignal) => {
      const budget = await choose('recall', scope)
      scope.throwIfAborted()
      const limits = stepSettings(session, budget?.choices)
      observeBound.recall?.(limits)
      return memorySearch(limits, query.text, agent, turn, step, scope, {
        kind: 'automatic', composition, note, decision, messages, source: query.source, target,
        blocked: window?.turn === turn && (window.stopped || window.exhausted === true), delivery,
      })
    }
    const selector = selectorOf()
    const pendingRecall = selector?.withinRecall
      ? selector.withinRecall(agent, signal, recall, () => { note.decide('unavailable') }) : recall(signal)
    const [result, task] = await Promise.all([pendingRecall, taskSelection, recentSelection]).catch(async (error: unknown) => {
      await Promise.allSettled([pendingRecall, taskSelection, recentSelection])
      throw error
    })
    if (result?.kind === 'reject') return result
    signal.throwIfAborted()
    await delivery()
    if (independent) bindTask(task)
    if (!notice && work?.advice && preparedWork && history?.bindWork && config.evidencePlan?.mode === 'active') {
      const progress = taskProgress(preparedWork)
      if (progress) {
        preparedWork = progress.plan
        history.bindWork(session, preparedWork)
        notice = progress.notice
      }
    }
    if (result && work?.advice && work.mode === 'active' && preparedWork && config.verifyLesson && history?.bindWork
      && result.message.source.kind === 'continuum-memory' && preparedWork.current()) {
      const controller = controllerOf(agent)
      const ticket = controller?.beginRead(principalOf(agent))
      const allowed = controller && ticket ? controller.authorizedCorpus(ticket) : undefined
      const selected = new Set(result.message.source.recordIds)
      for (const record of allowed ?? []) {
        if (record.kind !== 'decision' || !selected.has(record.id) || !result.text.includes(record.content)) continue
        const proof = config.verifyLesson({ agent, record, query: query.text, signal })
        if (!proof?.current() || Buffer.byteLength(proof.check) > work.maxBytes || !controller || !ticket) continue
        const priorPlan = preparedWork
        const text = [notice && messageText(notice.content), `Reviewed precaution: ${proof.check}`].filter(Boolean).join(' ')
        notice = createUserMessage({ source: { kind: 'continuum-work', form: 'notice', summary: 'Check before acting' },
          content: [{ type: 'text', text }] })
        const requires = priorPlan.groups.find(row => row.ids[0] === priorPlan.notice)?.requires ?? []
        preparedWork = { ...priorPlan, notice: notice.id,
          groups: [...priorPlan.groups.filter(row => row.ids[0] !== priorPlan.notice),
            { ids: [notice.id], priority: 1, requires: [...requires, result.message.id] }],
          current: () => priorPlan.current() && proof.current() && controller.isCurrent(ticket)
            && controller.authorizedCorpus(ticket)?.includes(record) === true }
        history.bindWork(agent.session, preparedWork)
        break
      }
    }
    if (preparedWork) observeBound.task?.(preparedWork)
    const appended = [...notice ? [notice] : [], ...result ? [result.message] : []]
    let clocks: EvidenceClocks | undefined
    const dateSettings = historySettings ?? (work?.mode === 'active' && preparedWork?.current() ? work : undefined)
    if (message && dateSettings && current() && history?.preview && !historyDisabled(query.text)
      && knownThrough(query.text) === undefined && separate && !disabledFeatures.has('calendar') && memorySources(session).users.size) {
      const controller = controllerOf(agent)
      const ticket = controller?.beginRead(principalOf(agent))
      if (controller && ticket) {
        const dated = readGuard(controller, ticket, () => current() && sameService(controllerOf(agent), controller), principalOf, agent)
        const corpus = controller.authorizedCorpus(ticket)
        if (history.collectsEvidence && corpus && dated()) {
          clocks = { corpus, current: (records) => {
            const visible = dated() && controller.authorizedCorpus(ticket)
            if (!visible) return false
            const resolve = visibleRecords(visible)
            return records.every(record => resolve(record) !== undefined)
          } }
        }
        if (corpus?.some(record => record.sourceTimes?.length) && dated()) {
          const view = history.preview(session, session.deriveMessages(), position, [...decision.messages, ...appended], true)
          const dates = sourceClocks(session, view, message, query.text, corpus, dateSettings, dated)
          if (dates) {
            if (independent) history.bindRecent?.(session, { ...recentPlan, dates })
            else if (preparedWork) history.bindWork?.(session, { ...preparedWork, dates })
            appended.push(dates.note)
          }
        }
      }
    }
    if (independent && message && work && history.prepareEvidence
      && !historyDisabled(query.text) && knownThrough(query.text) === undefined) {
      const note = history.prepareEvidence(session, position, message, [...decision.messages, ...appended], work, clocks)
      if (note) appended.push(note)
    }
    return appended.length ? { ...decision, messages: [...decision.messages, ...appended] } : decision
  })

  type SearchOrigin = {
    kind: 'automatic'
    delivery: () => Promise<void>
    target: string
    blocked: boolean
    composition: RecallQueryComposition
    note: RecallNote
    decision: PreStepDecision
    messages: readonly UserMessage[]
    source: MemoryRecallQuerySource
  } | {
    kind: 'lookup'
    callId: ToolCallId
    fingerprint: string
    limit: number
    explicitLimit: number | undefined
    window: NonNullable<ReturnType<typeof lookups.get>>
    accepts: (row: MemoryCandidate) => boolean
  }

  // Both entry points submit the original text. Only automatic retrieval owns the pre-step projection.
  async function memorySearch(
    config: StepSettings, text: string, agent: Agent, turn: number, step: number, signal: AbortSignal, origin: SearchOrigin,
  ): Promise<{ kind: 'recall'; message: UserMessage; text: string } | { kind: 'reject'; reason: string } | undefined> {
    let finishRead: (() => number) | undefined
    const auto = origin.kind === 'automatic' ? origin : undefined
    const lookup = origin.kind === 'lookup' ? origin : undefined
    const note = auto?.note
    const recallId = note?.recallId ?? randomUUID()
    const cap = lookup?.limit ?? config.maxCandidates
    const query = { text, source: auto?.source ?? 'latest-user-message' as const }
    try {
      if (!isActive()) { note?.decide('consumer-inactive'); return undefined }
      const previous = auto && prior.get(agent.session)
      if (auto) prior.delete(agent.session)
      const history = ctx.get('requestHistory') as RecallHistory | undefined
      if (auto && config.evidenceRecall && history && typeof history.clearRecall === 'function') {
        history.clearRecall(agent.session)
      }
      const controller = controllerOf(agent)
      // No controller means this profile left the feature off: there is no
      // recall judgement to record, so the log stays free of Continuum facts
      // until a live enablement installs one.
      if (controller === undefined) return undefined
      signal.throwIfAborted()
      if (auto && query.source === 'latest-user-message' && historyDisabled(query.text)) {
        disabled.add(agent)
        lookups.delete(agent.session)
        note?.decide('unavailable')
        return undefined
      }
      if (auto) disabled.delete(agent)
      // Only bypass automatic retrieval for an explicit, fully quoted translation with no outside conditions.
      if (auto && query.source === 'latest-user-message' && (
        /^(?:请)?(?:把|将)[「“][^」”]+[」”]翻译成(?:中文|英文|英语|日语|法语|德语)[。！]?$/u.test(query.text.trim())
        || /^(?:please )?translate [“"][^”"]+[”"] (?:in)?to (?:English|Chinese|Japanese|French|German)[.!]?$/iu.test(query.text.trim())
      )) {
        lookups.delete(agent.session)
        note?.decide('no-query-match')
        return undefined
      }
      const hybridRead = config.candidatePool === 'hybrid'
      const pending = auto || hybridRead ? pendingOf(agent, !!lookup, hybridRead && !!auto && step > 1) : undefined
      if (pending !== undefined) await abortable(pending, signal)
      signal.throwIfAborted()
      if (lookup && (lookups.get(agent.session) !== lookup.window || lookup.window.stopped || lookup.window.exhausted
        || !sameService(controllerOf(agent), controller))) return { kind: 'reject', reason: 'Memory search is unavailable.' }
      if (!isActive()) { note?.decide('consumer-inactive'); return undefined }
      const ticket = controller.beginRead(principalOf(agent))
      if (ticket === undefined) { note?.decide('unavailable'); return undefined }
      const enforce = config.conflict?.queryMode === 'active' || config.conflict?.writeMode === 'active'
      const cutoff = enforce ? knownThrough(query.text) : undefined
      const restrict = history !== undefined && typeof history.restrictHistory === 'function'
        ? history.restrictHistory.bind(history) : undefined
      // Ending searches closes dispatch, not a completed read. Removing its window still revokes both.
      const canRead = readGuard(controller, ticket, () => isActive()
        && (!lookup || lookups.get(agent.session) === lookup.window), principalOf, agent)
      const stillAuthorized = () => !signal.aborted && !lookup?.window.stopped && canRead()
      const guardCurrent = (id: string, required: readonly string[] = [], historical?: () => boolean, premises: string[] = [],
        selection?: EvidenceSelection, coverage?: Pick<EvidenceSelection, 'message' | 'rows'>) => {
        if ((enforce || config.evidenceRecall) && history !== undefined && typeof history.guardRecall === 'function') {
          history.guardRecall(agent.session, id, required, { turn, step, premises, selection, coverage,
            ...(config.evidenceRecall ? { isCurrent: stillAuthorized } : {}), ...(historical ? { historical } : {}) })
        }
      }
      let prefix: readonly MemoryRecord[] | undefined
      let restrictRecall: ((id?: string) => void) | undefined
      if (lookup && cutoff !== undefined) return { kind: 'reject', reason: 'Historical cutoffs require an isolated session.' }
      if (cutoff !== undefined) {
        // A full hybrid index and unscoped history tools are not a historical snapshot.
        if (cutoff === null || !config.conflict?.isolatedHistory || config.candidatePool === 'hybrid' || !restrict) {
          note?.decide('step-rejected')
          return { kind: 'reject', reason: 'A verified isolated history and an explicit cutoff are required.' }
        }
        prefix = historicalRecords(controller.authorizedCorpus(ticket) ?? [], agent.session.id, cutoff)
        if (!prefix.length) {
          note?.decide('step-rejected')
          return { kind: 'reject', reason: 'No source has a verified time within the requested history.' }
        }
        const allowed = new Set(prefix.flatMap(record => record.sourceRefs.map(ref => Number(ref.eventSeq))))
        restrictRecall = (id) => { restrict(agent.session, turn, step, allowed, id) }
        restrictRecall()
      }
      if (auto && (maximum || config.evidencePlan?.groupedEvidence) && !prefix) {
        const previous = lookups.get(agent.session)
        if (previous?.turn === turn && previous.target === auto.target) {
          previous.step = step
          previous.settings = config
          // A new explicit search can proceed next step. Never replay an interrupted automatic query just because a step ended.
          if (previous.interruptedAutomatic) { note?.decide('unavailable'); return undefined }
        } else {
          const usage = usageFor(agent.session, turn)
          const source = auto.composition.facts.selectedSource
          const inputId = query.source === 'latest-user-message' && source && 'messageId' in source ? source.messageId : undefined
          lookups.set(agent.session, { turn, step, inputId, target: auto.target,
            seen: new Set([JSON.stringify([query.text.trim(), null, null])]),
            originalQuestion: query.text, evidence: new TaskEvidence(), pages: new Map(), usage, settings: config, stopped: auto.blocked })
        }
      } else if (auto) lookups.delete(agent.session)
      const selector = selectorOf()
      const hybrid = config.candidatePool === 'hybrid' ? hybridOf(agent) : undefined
      if (config.candidatePool === 'hybrid' && hybrid === undefined) throw new Error('Continuum hybrid recall provider is not mounted')
      if (lookup && (!selector?.direct || !stillAuthorized())) return { kind: 'reject', reason: 'Memory search is unavailable.' }
      if (selector === undefined && (config.requireSelector === true || config.candidatePool === 'hybrid')) {
        // A deployment that declares both Reflex and Continuum must not silently become lexical-only.
        throw new ContinuumSelectorRequiredError()
      }
      const selectorSettings = selector?.runtimeConfiguration?.()
      const retentionLimit = config.evidencePlan?.mode === 'active' && selectorSettings?.mode === 'active'
        && selectorSettings.selection === 'rank' && selectorSettings.evidenceSelection
        ? config.evidencePlan.maxRetainedRefs : undefined
      const pageRows = lookup?.limit ?? (retentionLimit === undefined ? cap : config.evidencePlan?.pageRows ?? cap)
      const allHits = selectorSettings?.mode === 'active' && selectorSettings.selection === 'rank'
        && selectorSettings.evidenceSelection && config.evidenceRecall && selector?.direct !== undefined
      const readable = allHits ? controller.authorizedCorpus(ticket) : undefined
      const corpusSize = readable?.length ?? 0
      const identity = selector?.comparisonIdentity?.()
      const scopeKey = JSON.stringify([turn, ticket.generation, ticket.principal, identity, cutoff,
        config.maxExcerptBytes, config.maxTotalBytes, config.maxSourceReads, config.conflict?.maxQueryPairs])
      const cachedScope = scopes.get(agent.session)
      const reuseScope = cachedScope?.controller === controller && cachedScope.key === scopeKey ? cachedScope.owner : {}
      if (selector?.direct) scopes.set(agent.session, { controller, key: scopeKey, owner: reuseScope })
      const { lookupLimit: _lookupLimit, ...settings } = config
      const budget = retrievalBudget(settings)
      const requestedLimits = selector === undefined ? budget : {
        ...budget, maxCandidates: Math.max(corpusSize, config.maxPool ?? config.maxCandidates), maxTotalBytes: Number.MAX_SAFE_INTEGER,
      }
      const source = auto?.composition.facts.selectedSource
      const messageId = query.source === 'latest-user-message' && source && 'messageId' in source ? source.messageId : undefined
      const continuing = config.evidenceRecall && messageId && step > 1 && !prefix
        && controller.state().mode === 'active' && selector ? agent.session.deriveMessages() : []
      const limit = Math.max(corpusSize, config.maxRerankCandidates ?? config.maxCandidates)
      const readbacks = continuing.length && messageId && limit > 1
        ? localReadbacks(agent.session, continuing, messageId, limit - 1) : undefined
      const groupedRead = config.evidencePlan?.mode === 'active' && config.evidencePlan.groupedEvidence
      const confirmed = previous && (!groupedRead || history?.delivered?.(agent.session, `recall:${previous.recall}`))
      const newSource = groupedRead && readbacks && [...readbacks].some(([seq, read]) => !previous?.candidates.some(row =>
        row.record.sourceRefs.some(ref => ref.sessionId === agent.session.id && ref.eventSeq === seq)
        && (read.span ? row.excerptStart <= read.span.start && row.excerptEnd >= read.span.end : row.excerpt.includes(read.text))))
      if (!disabledFeatures.has('reuse') && previous && confirmed && !newSource && previous.reuseScope === reuseScope && selector?.direct
        && previous.controller === controller && previous.turn === turn
        && previous.step + 1 === step && previous.messageId === messageId && previous.question === query.text
        && sameService(selector, previous.selector) && continuing.some(message => message.source.kind === 'continuum-memory'
          && message.id === previous.recall)) {
        const current = controller.isCurrent(previous.ticket) && sameReader(ticket.principal, previous.ticket.principal)
          && (!previous.currentSnapshot || await previous.currentSnapshot()) && stillAuthorized()
        if (!current) { note?.decide('stale'); return undefined }
        const corpus = controller.authorizedCorpus(ticket)
        if (!corpus) { note?.decide('stale'); return undefined }
        const resolve = visibleRecords(corpus)
        if ((!previous.visible || (corpus.length === previous.visible.length && previous.visible.every(item => resolve(item))))
          && previous.candidates.every(item => resolve(item.record))) {
          guardCurrent(previous.recall, previous.requiredIds)
          prior.set(agent.session, { ...previous, step, ticket })
          note?.decide('no-query-match', { alreadyPresentRecords: previous.candidates.length })
          return undefined
        }
      }
      const initial = lookup && prior.get(agent.session)
      const earlier = initial?.turn === turn && initial.reuseScope === reuseScope && initial.controller === controller
        && sameService(initial.selector, selector)
        && controller.isCurrent(initial.ticket) && sameReader(ticket.principal, initial.ticket.principal)
        && (!initial.currentSnapshot || await initial.currentSnapshot()) && stillAuthorized() ? initial : undefined
      const priorRows = earlier ? [...earlier.candidates, ...earlier.additions ?? []] : []
      const previousPositions = new Map<string, number>()
      if (earlier) {
        const resolve = visibleRecords(controller.authorizedCorpus(ticket) ?? [])
        for (const [i, item] of priorRows.entries()) {
          const call = earlier.additionCalls?.get(item.id)
          if (config.evidencePlan?.groupedEvidence && !history?.delivered?.(agent.session,
            call ? `call:${call}` : `recall:${earlier.recall}`)) continue
          if (resolve(item.record) && lookup?.accepts(item)) previousPositions.set(item.id, i + 1)
        }
      }
      finishRead = selector?.beginRecall?.(agent, turn)
      const readStartedAt = Date.now()
      const sources = readbacks?.size ? verifiedReadbacks(agent.session, controller, ticket, readbacks,
        requestedLimits.maxExcerptBytes, hybrid !== undefined) : []
      const direct = config.evidenceRecall && controller.state().mode === 'active' && ticket.principal.scopes.length
        && controller.authorizedCorpus(ticket)?.length ? selector?.direct?.bind(selector) : undefined
      const isCurrent = (): boolean => (config.evidenceRecall ? stillAuthorized() : isActive() && controller.isCurrent(ticket))
        && sameService(selectorOf(), selector)
      const qualifies: { call?: ToolCallId; recall?: string; included: boolean }[] = []
      const guardLookup = (selected: readonly MemoryRecord[], result = noEvidence,
        requiredCalls: readonly ToolCallId[] = [], requiredRecall?: string, premises: readonly string[] = [],
        users: readonly string[] = [], selection?: EvidenceBatch) => {
        if (!lookup) return
        history?.guardLookup?.(agent.session, lookup.callId, () => {
          if (!canRead() || !sameService(selectorOf(), selector) || controllerOf(agent) !== controller) return false
          const corpus = controller.authorizedCorpus(ticket)
          if (!corpus) return false
          if (!selected.length) return true
          const resolve = visibleRecords(corpus)
          return selected.every(record => resolve(record) !== undefined)
        }, requiredCalls, requiredRecall, result, qualifies, premises, users, selection)
      }
      const pendingReads = [
        Promise.resolve(hybrid?.beginHybridRecall(agent, ticket, query.text, turn, step, signal, sources, config.maxExcerptBytes)),
        Promise.resolve(direct?.(agent, query.text, recallId, isCurrent, signal, reuseScope,
          config.evidencePlan?.mode === 'active' ? config.evidencePlan.pointBudget : undefined,
          config.evidencePlan?.mode === 'active' ? config.evidencePlan : undefined)),
        Promise.resolve(!hybrid && !prefix ? controller.readWithReport(ticket, requestedLimits, query.text) : undefined),
      ] as const
      const [hybridStage, targets, lexical] = await Promise.all(pendingReads).catch((error: unknown) => {
        const release = finishRead
        if (release) {
          finishRead = undefined
          void Promise.allSettled(pendingReads).then(() => release())
        }
        throw error
      })
      signal.throwIfAborted()
      const recentOriginals = hybrid && config.pendingOriginal && !prefix
        ? controller.authorizedCorpus(ticket)?.filter(record => record.sourceRefs.every(ref => ref.sessionId === agent.session.id)
          && config.pendingOriginal?.(record)) ?? [] : []
      const delta = recentOriginals.length ? retrieveMemoryWorkingSetWithReport({ snapshot: () => recentOriginals }, {
        ...requestedLimits, candidatePool: 'lexical', maxCandidates: recentOriginals.length,
      }, query.text).workingSet.candidates : []
      if (hybrid && !hybridStage && lookup && !delta.length) return { kind: 'reject', reason: 'No current memory snapshot is available.' }
      const stopSearches = () => {
        const window = lookups.get(agent.session)
        if (selector?.recallPaused?.(agent)) {
          if (auto && window?.turn === turn && window.step === step) window.interruptedAutomatic = true
          return
        }
        if (window?.turn === turn && (!lookup || lookup.window === window)) window.stopped = true
      }
      if (direct && !targets) {
        if (!selector?.withinRecall) stopSearches()
        note?.decide('unavailable')
        if (lookup && selector?.withinRecall) throw new Error('The memory search did not settle. Do not infer absence.')
        return undefined
      }
      if (direct && !isCurrent()) { note?.decide('stale'); return undefined }
      const historicalPrefix = prefix
      const draft = historicalPrefix !== undefined
        ? retrieveMemoryWorkingSetWithReport({ snapshot: () => historicalPrefix }, requestedLimits, query.text)
        : hybrid === undefined ? lexical
          : hybridDraftOutcome(hybridStage ?? { candidates: [], activeRecords: 0 }, query.text)
      if (draft === undefined || !controller.isCurrent(ticket)) { note?.decide('stale'); return undefined }
      const outcome = hybrid || !sources.length ? draft : includeReadbacks(draft, sources, requestedLimits.maxCandidates)
      let { workingSet } = outcome
      const { report, facts } = outcome
      let retrievalFacts = retrievalSourceFacts(facts, requestedLimits, ticket.principal.scopes, readStartedAt,
        facts.candidatePool !== 'all')
      if (prefix === undefined && linkRecall !== undefined && hybrid === undefined && workingSet.candidates.length > 0
        && workingSet.candidates.length < requestedLimits.maxCandidates) {
        const current = () => isActive() && controller.isCurrent(ticket) && sameService(selectorOf(), selector)
        const authorized = controller.authorizedCorpus(ticket)
        const peer = authorized === undefined ? undefined
          : await linkRecall(agent, query.text, workingSet.candidates, authorized, current, signal)
        signal.throwIfAborted()
        if (!current()) { note?.decide('stale', { report }); return undefined }
        if (peer !== undefined && !workingSet.candidates.some(candidate => candidate.id === peer.id)) {
          const checked = budgetMemoryWorkingSetWithDrops(query.text, [...workingSet.candidates, peer], requestedLimits.maxTotalBytes)
          if (checked.dropped.length === 0) {
            workingSet = checked.workingSet
            const record = candidateRefOf(peer)
            retrievalFacts = {
              ...retrievalFacts,
              candidates: [...retrievalFacts.candidates, {
                record, score: peer.score, excerptStart: peer.excerptStart, excerptEnd: peer.excerptEnd,
              }],
              handoff: [...retrievalFacts.handoff, record],
              excluded: retrievalFacts.excluded.filter(item => item.recordId !== String(peer.id)),
            }
          }
        }
      }
      if (auto && history?.preview && config.evidenceCoverageMode === 'active') {
        // Index admitted sources without consulting the pending selections.
        // oxlint-disable-next-line typescript/no-deprecated
        observeAssistantSources(agent.session, agent.session.snapshotEvents())
      }
      const guardedHistory = config.evidencePlan?.mode === 'active'
      const lateMerge = auto && (guardedHistory || config.workContext?.mode === 'active')
      const remainders = new Map<string, { row: MemoryCandidate; required: string[] }>()
      const witnesses = new Map<string, string[]>()
      const deliverySources = () => {
        const view = auto && history?.preview?.(agent.session, agent.session.deriveMessages(), { turn, step },
          auto.decision.kind === 'enter' ? auto.decision.messages : [])
        const visible = new Map<string, Message>(view?.map(m => [m.id, m]))
        const sources = memorySources(agent.session).positions
        const quotes = new Map<SessionSeq, { id: string; row: MemoryCandidate }[]>()
        for (const item of history?.retainedRecallRows?.(agent.session, visible) ?? []) {
          const [ref] = item.row.record.sourceRefs
          if (ref.sessionId !== agent.session.id || item.row.record.sourceRefs.length !== 1) continue
          const bucket = quotes.get(ref.eventSeq) ?? []
          bucket.push(item)
          quotes.set(ref.eventSeq, bucket)
        }
        return (row: MemoryCandidate) => {
          const [ref] = row.record.sourceRefs
          if (!row.excerpt) return
          const retained = history?.coveringRecall?.(agent.session, visible, row)
          if (retained) return retained
          if (row.record.sourceRefs.length !== 1 || ref.sessionId !== agent.session.id) return
          const source = sources.get(ref.eventSeq)?.message
          if (!source || (source.role === 'tool' && source.isError)) return
          const text = messageText(source.content)
          if (isDeepStrictEqual(source, visible.get(source.id)) && text.includes(row.excerpt)) return source.id
          if (!config.evidenceRecall || !history?.guardRecall || prefix) return
          const intervals = quotes.get(ref.eventSeq) ?? []
          const read = readFor(row.record)
          const prior = read && visible.get(read.messageId)
          const overlap = recallOverlap(row, text, read && prior?.role === 'tool' && !prior.isError
            ? [...intervals, { id: read.messageId, row: { ...row, excerptStart: read.start, excerptEnd: read.end,
              excerpt: text.slice(read.start, read.end) } }] : intervals)
          if (!overlap?.remainder) {
            if (overlap?.required) witnesses.set(row.id, overlap.required)
            return overlap?.id
          }
          remainders.set(row.id, { row: overlap.remainder, required: overlap.required ?? [overlap.id] })
        }
      }
      const deliveryRow = (row: MemoryCandidate) => remainders.get(row.id)?.row ?? row
      const dependenciesOf = (rows: readonly MemoryCandidate[]) => rows.flatMap(row => remainders.get(row.id)?.required ?? [])
      const existingMessages = lateMerge ? [...(auto.decision.kind === 'enter' ? auto.decision.messages : []), ...auto.messages]
        .filter(row => row.source.kind === 'user') : auto
        ? recallComparisonMessages(ctx, agent.session, auto.decision, auto.messages, { turn, step }, guardedHistory)
        : guardedHistory && config.evidencePlan.groupedEvidence && !prefix && history?.delivered
          ? agent.session.deriveMessages().filter((m): m is UserMessage => m.role === 'user' && m.source.kind === 'user'
            && !!history.delivered?.(agent.session, `user:${m.id}`)) : []
      const users = guardedHistory || lateMerge ? memorySources(agent.session).users : undefined
      const sourceId = (record: MemoryRecord) => {
        const [ref] = record.sourceRefs
        const source = record.sourceRefs.length === 1 && ref.sessionId === agent.session.id ? users?.get(ref.eventSeq)?.data : undefined
        return source?.source.kind === 'user' && messageText(source.content).includes(record.content) ? source.id : undefined
      }
      const identifies = (record: MemoryRecord, message: UserMessage) => message.source.kind === 'continuum-memory'
        ? message.source.recordIds.includes(record.id) : message.id === sourceId(record)
      const alreadyShown = (record: MemoryRecord) => existingMessages.some(message => (!guardedHistory || identifies(record, message))
        && containsRecord(message, messageText(message.content), record))
      const recent = new Map<MemoryRecord, string>()
      const filter = (records: readonly MemoryCandidate[]): FreshnessOutcome => {
        const result = freshnessFacts(records, existingMessages, Date.now(), guardedHistory ? identifies : undefined)
        if (compareQuery !== undefined) {
          for (const excluded of result.facts.excluded) {
            const candidate = records[excluded.inputRank - 1]
            if (candidate !== undefined && candidate.id === excluded.record.recordId
              && candidate.record.revision === excluded.record.revision) {
              recent.set(candidate.record, excluded.matchedMessageId)
            }
          }
        }
        return result
      }
      const freshness = filter(workingSet.candidates)
      const ranker = selector === undefined ? undefined : ctx.get('continuumTextRanker')
      const limits = config.evidenceRecall ? JSON.stringify(retrievalLimits(config)) + ':' + String(config.maxRerankCandidates) : ''
      const retained = previous && confirmed && previous.controller === controller && previous.limits === limits
        && previous.turn === turn && previous.step + 1 === step && previous.messageId === messageId
        && previous.question === query.text && sameService(selector, previous.selector)
        && controller.isCurrent(previous.ticket) && sameReader(previous.ticket.principal, ticket.principal)
        && continuing.some(message => message.source.kind === 'continuum-memory' && message.id === previous.recall)
        ? previous.candidates : []
      const prioritize = (available: readonly MemoryCandidate[]) => prioritizeEvidence(available, retained, limit, agent.session, readbacks)
      const coverage = (config.evidenceRecall || config.evidenceCoverageMode === 'shadow') && selector?.assessCoverage && controller.state().mode === 'active'
        && config.evidenceCoverageMode && config.evidenceCoverageMode !== 'off' && !prefix
        && (selectorSettings === undefined || selectorSettings.mode === 'active')
        ? new EvidencePass(agent.session, query.text, config, selector.assessCoverage.bind(selector)) : undefined
      // A coverage check may reorder a bounded prefix, but must not discard an exhaustive pass.
      const prepare = (pool: readonly MemoryCandidate[], available: readonly MemoryRecord[], classified = false) => {
        const offered = coverage?.prepare(pool, available, classified) ?? pool
        if (!allHits || offered === pool) return offered
        const ids = new Set(offered.map(row => row.id))
        return [...offered, ...pool.filter(row => !ids.has(row.id))]
      }
      const original = prioritize(freshness.kept)
      const plan = config.evidencePlan?.mode === 'active' && !prefix ? config.evidencePlan : undefined
      const grouped = plan?.groupedEvidence && config.evidenceCoverageMode !== 'shadow' && config.workAllowed?.(agent) !== false
      const owner = messageId ?? lookup?.window.inputId
      const nativeReads = grouped && owner
        ? history?.deliveredReadbacks?.(agent.session, owner, turn, plan.scanRefs ?? limit) : undefined
      const readFor = (record: MemoryRecord) => {
        if (!nativeReads?.size || !sourceId(record)) return undefined
        const ref = record.sourceRefs[0]
        const read = nativeReads.get(ref.eventSeq)
        const source = users?.get(ref.eventSeq)?.data
        if (!read || !source || messageText(source.content) !== record.content) {
          return undefined
        }
        return read
      }
      const directory = grouped && readable ? directoryOf(agent.session, readable.filter(record =>
        (sourceGroup(record) || sourceId(record)) && (!lookup || lookup.accepts({
          record, score: 0, id: record.id, excerpt: record.content, excerptStart: 0, excerptEnd: record.content.length,
        }))), !!lookup) : undefined
      // The same read ticket governs the whole question, explicit subqueries and the optional collection tail.
      const routeTargets = new Map<string, number[]>()
      if (plan && targets && !hybridStage?.draft.unsettled.length && (!hybrid || hybridStage?.currentSnapshot)) {
        for (const [point, target] of targets.entries()) {
          const text = target.text.trim()
          if (target.incomplete || !text || text === query.text.trim() || !query.text.includes(target.text)) continue
          const owners = routeTargets.get(text) ?? []
          owners.push(point)
          routeTargets.set(text, owners)
        }
      }
      const extra = [...routeTargets.keys()]
      const supplements: MemoryCandidate[] = []
      const nominations = new Map<string, { point: number; rank: number }[]>()
      const routesByQuote = new Map<string, { channel: string; point?: number; rank: number }[]>()
      const mark = (row: MemoryCandidate, channel: string, rank: number, point?: number) => {
        if (!grouped) return
        const key = evidenceRouteKey(row)
        const routes = routesByQuote.get(key) ?? []
        if (!routes.some(route => route.channel === channel && route.point === point)) {
          routes.push({ channel, rank, ...(point === undefined ? {} : { point }) })
          routesByQuote.set(key, routes)
        }
      }
      const hybridRanks = (stage: ContinuumHybridDraftStage, points?: readonly number[]) => {
        if (!grouped) return
        const rows = new Map(stage.candidates.map(row => [String(row.record.id), row]))
        for (const route of [...stage.draft.directRoutes, stage.draft.metadataRoute]) for (const hit of route.rows) {
          const row = rows.get(hit.key.recordId)
          if (!row || row.record.revision !== hit.key.revision) continue
          if (points) for (const point of points) mark(row, route.routeId, hit.rank, point)
          else mark(row, route.routeId, hit.rank)
        }
      }
      if (hybridStage) hybridRanks(hybridStage)
      else for (const [i, row] of draft.workingSet.candidates.entries()) mark(row, 'lexical', i + 1)
      for (const [i, row] of sources.entries()) mark(row, 'readback', i + 1)
      if (plan && (extra.length || hybridStage?.currentSnapshot) && !hybridStage?.draft.unsettled.length) {
        const snapshot = prefix ?? controller.authorizedCorpus(ticket)
        const allowance = plan.scanRefs ?? config.maxPool ?? cap
        if (snapshot && isCurrent()) {
          const queries = [...hybridStage ? [query.text] : [], ...extra].slice(0, Math.min(allowance, config.maxSourceReads ?? cap))
          const routes = await Promise.allSettled(queries.map(async (point, index) => {
            const depth = Math.floor(allowance / queries.length) + Number(index < allowance % queries.length)
            if (!hybrid || !hybridStage || point === query.text) {
              return retrieveMemoryWorkingSet({ snapshot: () => snapshot }, {
                candidatePool: 'lexical', maxExcerptBytes: config.maxExcerptBytes, maxTotalBytes: config.maxTotalBytes, maxCandidates: depth,
              }, point).candidates
            }
            const stage = await hybrid.beginHybridRecall(agent, ticket, point, turn, step, signal, [], config.maxExcerptBytes)
            if (!stage?.currentSnapshot || stage.draft.unsettled.length || !isCurrent()
              || stage.draft.snapshotVersion !== hybridStage.draft.snapshotVersion
              || !isDeepStrictEqual(stage.request.selector, hybridStage.request.selector)
              || !await stage.currentSnapshot()) return []
            hybridRanks({ ...stage, candidates: stage.candidates.slice(0, depth) }, routeTargets.get(point))
            return stage.candidates.slice(0, depth)
          }))
          signal.throwIfAborted()
          if (!isCurrent() || (hybridStage?.currentSnapshot && !await hybridStage.currentSnapshot())) {
            note?.decide('stale', { report })
            return undefined
          }
          for (const [index, route] of routes.entries()) {
            if (route.status === 'rejected') throw route.reason
            const points = routeTargets.get(queries[index] ?? '') ?? [0]
            const kept = new Set(filter(route.value).kept)
            for (const [position, row] of route.value.entries()) {
              if (!kept.has(row)) continue
              for (const point of points) mark(row, queries[index] === query.text ? 'lexical' : 'point', position + 1, point)
              const key = evidenceRouteKey(row)
              const ranks = nominations.get(key) ?? []
              for (const point of points) ranks.push({ point, rank: position + 1 })
              nominations.set(key, ranks)
              supplements.push(row)
            }
          }
        }
      }
      const withPoints = (pool: readonly MemoryCandidate[]) => {
        const keep = config.maxRerankCandidates ?? cap
        const merged = supplements.length ? mergeEvidenceRoutes(pool.slice(0, keep), [...narrow(supplements), ...pool.slice(keep)]) : pool
        if (!guardedHistory || (!auto && !grouped)) return merged
        // Only actually delivered material is covered when the two ballots are independent.
        return merged.filter((row) => {
          const read = readFor(row.record)
          if (read && read.start <= row.excerptStart && read.end >= row.excerptEnd) return false
          return !alreadyShown(row.record)
        })
      }
      const survey = targets?.some(target => target.purposes.includes('collection'))
      const corpus = survey ? prefix ?? controller.authorizedCorpus(ticket) ?? [] : []
      const scanRefs = config.evidencePlan?.mode === 'active' ? config.evidencePlan.scanRefs ?? config.maxPool ?? cap : undefined
      const scan = collectionFragments(corpus, config.maxExcerptBytes, scanRefs)
      for (const [i, row] of scan.rows.entries()) mark(row, 'collection', i + 1)
      const scanned = !survey || scanRefs === undefined ? scan.rows : mergeEvidenceRoutes(original, filter(scan.rows).kept)
      const proposed = survey ? scanned : coverage && !hybrid
        ? prepare(original, (controller.authorizedCorpus(ticket) ?? []).filter(record =>
          controller.isIndexedSource(ticket, record) && !alreadyShown(record)))
        : coverage && hybridStage?.currentSnapshot && !hybridStage.draft.unsettled.length
          ? original.map(item => item.score > 0 ? coverage.restore(item) : item) : original
      const narrow = (rows: readonly MemoryCandidate[]) => lookup
        ? rows.filter(row => lookup.accepts(row) && ((survey && !grouped) || !previousPositions.has(row.id))) : rows
      const desired = new Set(targets?.flatMap(goal => goal.purposes.flatMap(purpose => facetCues[purpose] ?? [])))
      if (grouped) for (const target of targets ?? []) {
        if (arithmeticPremises(target.text)) for (const cue of ['rate', 'condition', 'quantity']) desired.add(cue)
        for (const purpose of target.purposes) {
          if (purpose === 'preference' && !disabledFeatures.has('profiles')) {
            for (const cue of ['stable preference', 'current context', 'resource change']) desired.add(cue)
          }
          if (purpose === 'time' || purpose === 'current') for (const cue of ['dated event', 'relative time', 'change']) desired.add(cue)
          if (purpose === 'compare' || purpose === 'collection') for (const cue of ['rate', 'condition', 'repeat mention']) desired.add(cue)
        }
      }
      const classified: MemoryCandidate[] = []
      // A collection scan covers only its prefix. Other active experts can still nominate authorized facets and links.
      const extraCues = plan && plan.supplementalCues !== false
      const combine = survey && (extraCues || grouped) && allHits && (auto || grouped)
        && config.evidenceCoverageMode !== 'shadow' && desired.size > 0
        && (config.maxEvidencePasses ?? 2) > 1 && !hybridStage?.draft.unsettled.length
      const room = combine ? Math.max(0, Math.min(grouped ? scanRefs ?? limit : limit - proposed.length,
        (config.maxSourceReads ?? 4) - (coverage?.report().sourceReads ?? 0))) : 0
      if (room && extraCues && coverage && config.evidenceCoverageMode === 'active' && (!hybrid || hybridStage?.currentSnapshot)) {
        // Reuse the bounded missing-source pass, but never let it replace the primary ranking or the scan.
        const present = new Set(proposed.map(row => row.record.id))
        const alternatives = corpus.filter(record => !present.has(record.id) && controller.isIndexedSource(ticket, record)
          && !alreadyShown(record) && record.status === 'active')
        const extra = coverage.prepare(original, alternatives)
        for (const row of extra) {
          if (classified.length >= room) break
          if (!present.has(row.record.id)) classified.push(row)
        }
        const locate = targets?.some(goal => goal.purposes.includes('time')) && datedEventCue(query.text)
        if (locate && scan.incomplete) {
          for (const record of alternatives) {
            if (classified.length >= room) break
            if (record.sourceRefs[0].sessionId !== agent.session.id || classified.some(row => row.record.id === record.id)) continue
            const span = locate(record)
            const candidate = span && rankedMemoryCandidate(record, 0, config.maxExcerptBytes, span)
            if (candidate) classified.push(candidate)
          }
        }
      }
      const facetLimit = survey ? room : limit
      const extraRanges = grouped ? Math.min(plan.scanRefs ?? limit,
        Math.max(0, (config.maxSourceReads ?? cap) - (coverage?.report().sourceReads ?? 0))) : 0
      if (facetLimit && desired.size && !hybridStage?.draft.unsettled.length) {
        const eligible = prefix ?? controller.authorizedCorpus(ticket) ?? []
        const reserved = new Set<string>(eligible.map(record => record.id))
        const known = Map.groupBy([...proposed, ...classified], row => row.record.id)
        const anchors = new Map<string, Set<string>>()
        const seeking = new Set(evidenceTerms(query.text))
        const anchorRows = [...priorRows.filter(row => previousPositions.has(row.id)), ...original, ...supplements]
        if (extraRanges) for (const row of anchorRows.slice(0, plan?.scanRefs ?? limit)) {
          if (!sourceGroup(row.record) && !sourceId(row.record)) continue
          const words = evidenceTerms(row.excerpt)
          if (!words.some(term => seeking.has(term)) && !previousPositions.has(row.id)) continue
          const terms = anchors.get(row.record.scope) ?? new Set(seeking)
          for (const term of words) terms.add(term)
          anchors.set(row.record.scope, terms)
        }
        const proposedRanges: { record: MemoryRecord; span: MemoryFacet; priority: number; continuation?: number | undefined }[] = []
        const rangeLimit = plan?.scanRefs ?? limit
        const nominate = (record: MemoryRecord, span: MemoryFacet) => {
          const spans = known.get(record.id) ?? []
          if (spans.some(row => row.excerptStart <= span.start && row.excerptEnd >= span.end)) return false
          const candidate = rankedMemoryCandidate(record, 0, config.maxExcerptBytes, span)
          if (!candidate) return false
          const { excerptStart, excerptEnd } = candidate
          if (spans.some(row => row.excerptStart === excerptStart && row.excerptEnd === excerptEnd)) return false
          const row = spans.length ? { ...candidate, id: fragmentId(record, excerptStart, excerptEnd, reserved) } : candidate
          if (lookup && (!lookup.accepts(row) || previousPositions.has(row.id))) return false
          spans.push(row)
          known.set(record.id, spans)
          classified.push(row)
          return true
        }
        for (const record of eligible) {
          if (classified.length >= facetLimit) break
          if ((known.has(record.id) && !allHits) || alreadyShown(record)) continue
          const entry = tagsOf(agent, record.id, record.revision, selectorSettings?.taxonomy)
          for (const span of entry.facets ?? []) {
            if (classified.length >= facetLimit || (!allHits && known.has(record.id))) break
            if (span.labels.some(label => desired.has(label))) nominate(record, span)
          }
        }
        const linkedRanges = extraRanges && directory ? directory.search(query.text, desired, anchors, rangeLimit,
          disabledFeatures.has('relations') ? 1 : plan?.linkDepth) : []
        for (const { record, span, indirect, continuation } of linkedRanges) {
          if (alreadyShown(record) || (hybrid ? !hybridStage?.verifiedSources : !controller.isIndexedSource(ticket, record))) continue
          const terms = anchors.get(record.scope) ?? seeking
          const direct = span.labels.some(label => desired.has(label))
          const hits = rangeLinks(record, span, terms)
          const time = span.labels.some(label => /^(?:event day|effective from) /u.test(label) && query.text.includes(label.slice(-10)))
          if (hits || direct || time || indirect) {
            proposedRanges.push({ record, span, continuation, priority: hits * 2 + Number(direct) + Number(time) + Number(indirect) })
          }
        }
        let remaining = extraRanges
        // The directory orders continuations by overlap with the source. Expanded query terms may rank unrelated background first.
        const continuation = proposedRanges.find(item => item.continuation === 1 && !known.has(item.record.id))
        const rankedRanges = proposedRanges.sort((a, b) => b.priority - a.priority)
        if (remaining > 1 && continuation) {
          const peer = rankedRanges.indexOf(continuation)
          if (peer >= remaining) rankedRanges.splice(remaining - 1, 0, ...rankedRanges.splice(peer, 1))
        }
        const verified = hybridStage?.verifiedSources && rankedRanges.length
          ? await hybridStage.verifiedSources([...new Set(rankedRanges.map(item => item.record))]) : undefined
        if (verified && !isCurrent()) { note?.decide('stale'); return undefined }
        for (const [index, { record, span }] of rankedRanges.entries()) {
          if (!remaining || classified.length >= facetLimit) break
          if (verified && !verified.has(record)) continue
          if (nominate(record, span)) remaining--
          const hit = known.get(record.id)?.find(row => row.excerptStart <= span.start && row.excerptEnd >= span.end)
          if (hit) mark(hit, 'reference', index + 1)
        }
      }
      const permitted = !disabledFeatures.has('relations') && targets && config.linksFor && !prefix ? controller.authorizedCorpus(ticket) : undefined
      const sourcesById = new Map<string, MemoryRecord>(permitted?.map(row => [row.id, row]))
      const links = permitted && config.linksFor
        ? await config.linksFor(agent, permitted, signal, narrow(proposed).slice(0, limit).map(row => row.record)) : undefined
      if (links && !isCurrent()) { note?.decide('stale'); return undefined }
      const supplement = (pool: readonly MemoryCandidate[]) => {
        const unique = new Map<MemoryId, MemoryCandidate>()
        for (const row of narrow(pool)) unique.set(row.id, row)
        // Multiple ranges may belong to one record. The extra read allowance, not the record count, bounds them.
        const ceiling = grouped ? unique.size + (survey ? room : Math.min(classified.length, limit))
          : survey ? Math.min(limit, unique.size + room) : limit
        if (links && (!survey || room)) {
          // Map iteration visits newly added premises once. A cycle cannot consume another position.
          const depths = new Map<MemoryId, number>()
          for (const { record } of unique.values()) {
            if (unique.size >= ceiling) break
            const depth = depths.get(record.id) ?? 0
            if (depth >= (plan?.linkDepth ?? Infinity)) continue
            for (const link of links.get(record.id) ?? []) {
              if (unique.size >= ceiling) break
              const peer = sourcesById.get(link.id)
              if (!peer || unique.has(peer.id) || peer.scope !== record.scope || alreadyShown(peer)) continue
              const candidate = rankedMemoryCandidate(peer, 0, config.maxExcerptBytes)
              if (candidate && (!lookup || lookup.accepts(candidate))) {
                mark(candidate, 'relation', unique.size + 1)
                unique.set(peer.id, candidate)
                depths.set(peer.id, depth + 1)
              }
            }
          }
        }
        const extras = survey && combine ? filter(classified).kept : classified
        for (const row of extras) if (!unique.has(row.id) && unique.size < ceiling) unique.set(row.id, row)
        return [...unique.values()]
      }
      if (!survey && delta.length) classified.push(...filter(delta).kept.filter(row => !lookup || lookup.accepts(row)))
      const fresh = withPoints(classified.length || links ? supplement(proposed) : narrow(proposed))
      const alreadyPresentRecords = freshness.facts.alreadyPresentCount
      // “检索事件是否真的写进了日志”决定回执能否省略查询依据。只看 trace 开关，
      // 会把一次被吞掉的 append 当成已记录，读者从此看不到这次召回的查询全文。
      let retrievalTraced = false
      // oxlint-disable-next-line prefer-const -- assigned later from the selector callback
      let selectionForTrace: ContinuumMemorySelection | undefined
      let excludedRecords: readonly (MemoryRetrievalFacts['excluded'][number] & { readonly revision: number })[] = []
      const candidateRevisions = new Map<string, number>()
      const traced = async (extra: TracedInjection): Promise<void> => {
        if (config.trace !== true || !auto) return
        if (hybrid !== undefined) {
          if (hybridStage !== undefined) {
            await hybrid.recordHybridRecall(agent, {
              recallId, snapshotVersion: hybridStage.draft.snapshotVersion,
              observation: { ticket, turn, step, query: query.text },
              payloadJson: JSON.stringify({
                version: 1, recallId, retrievalFacts,
                ...(coverage ? { coverage: coverage.report() } : {}),
                excludedRecords: [...excludedRecords, ...(extra.injection?.dropped ?? []).flatMap((drop) => {
                  const revision = candidateRevisions.get(String(drop.id))
                  return revision === undefined ? [] : [{ recordId: String(drop.id), reason: drop.reason, revision }]
                })],
                injectedIds: extra.injection?.workingSet.candidates.map(candidate => String(candidate.record.id)) ?? [],
                dropped: extra.injection?.dropped ?? [],
                selection: selectionForTrace === undefined ? null : {
                  selectedIds: selectionForTrace.selectedIds, baselineIds: selectionForTrace.baselineIds,
                  judgedIds: limitedIds,
                  outcome: selectionForTrace.outcome, rankedIds: selectionForTrace.evaluation?.rankedIds ?? [],
                  unscoredIds: selectionForTrace.evaluation?.unscoredIds ?? [],
                  questionBindings: selectionForTrace.evaluation?.questionBindings ?? [],
                  policy: {
                    ...selectionForTrace.evaluation?.policy,
                    maxRerankCandidates: config.maxRerankCandidates,
                    maxCandidates: cap,
                  },
                  l1Route: selectionForTrace.evaluation?.l1Route,
                  routing: selectionForTrace.evaluation?.routing === undefined ? undefined : {
                    taxonomy: selectionForTrace.evaluation.routing.taxonomy,
                    tags: selectionForTrace.evaluation.routing.tags,
                  },
                },
              }),
            })
          }
          return
        }
        retrievalTraced = recordMemoryRetrieval(retrievalRecorder(ctx, agent), {
          query: query.text, querySource: query.source, limits: retrievalLimits(config),
          selectorMounted: selector !== undefined, report,
          recallId, queryFacts: auto.composition.facts, retrievalFacts, filterFacts: freshness.facts,
          ...extra,
        })
      }
      if ((config.evidenceCoverageMode === 'active' || guardedHistory) && hybridStage?.draft.unsettled.length) {
        retrievalFacts = { ...retrievalFacts, coverage: {
          complete: false, missingEvidence: hybridStage.draft.unsettled.map(range => range.reason),
        } }
        await traced({})
        note?.decide('unavailable', { report, retrievalTraced })
        return undefined
      }
      const freshSet = { ...workingSet, candidates: fresh }
      if (fresh.length === 0 && (ranker === undefined || (hybrid !== undefined && hybridStage === undefined))) {
        await traced({})
        if (lookup && isCurrent()) guardLookup([])
        if (alreadyPresentRecords > 0) {
          note?.decide('no-query-match', { report, alreadyPresentRecords, retrievalTraced }); return undefined
        }
        note?.decide(report.activeRecords === 0 ? 'empty-store' : 'no-candidates',
          { report, retrievalTraced })
        return undefined
      }
      if (selector === undefined) {
        if (auto) await auto.delivery()
        if (!stillAuthorized()) { note?.decide('stale'); return undefined }
        const original = lateMerge ? deliverySources() : undefined
        const offered = fresh.filter(candidate => candidate.score > 0 && !original?.(candidate)).map(deliveryRow)
        const candidates = lateMerge ? mergeRecallPage(agent.session, freshSet.query, offered, config.maxTotalBytes, new Set()) : offered
        const matched = config.conflict?.presentation === true
          ? budgetMemoryWorkingSetWithDrops(freshSet.query, candidates, config.maxTotalBytes, sourcePresentation(candidates)).workingSet
          : renderMemoryWorkingSet(freshSet.query, candidates)
        await traced(matched.candidates.length === 0 ? {} : {
          injection: {
            workingSet: matched,
            dropped: fresh.filter(candidate => candidate.score === 0)
              .map(candidate => ({ id: candidate.id, reason: 'no-query-match' as const })),
          },
        })
        const zeroScore = fresh.filter(candidate => candidate.score === 0)
        const selection = selectionFactsOf('controller_without_selector', fresh, matched, zeroScore
          .map((candidate, index) => ({ recordId: String(candidate.id), inputRank: fresh.length + index + 1, reason: 'no-query-match' as const })))
        if (matched.candidates.length === 0) {
          note?.decide('no-query-match', {
            report, alreadyPresentRecords, selectionFacts: selection, retrievalTraced,
          }); return undefined
        }
        const message = recallMessage(matched)
        guardCurrent(String(message.id), dependenciesOf(matched.candidates))
        restrictRecall?.(String(message.id))
        note?.decide('injected', {
          report, injectedRecords: matched.candidates.length, alreadyPresentRecords,
          resultMessageId: String(message.id), selectionFacts: selection, retrievalTraced,
        })
        return { kind: 'recall', message, text: matched.text }
      }
      const authorizedCorpus = hybrid !== undefined || ranker === undefined ? undefined : prefix ?? controller.authorizedCorpus(ticket)
      const added = new Map<string, MemoryCandidate>()
      const taxonomy = selectorSettings?.taxonomy
      const captured = authorizedCorpus === undefined ? undefined
        : new Map(authorizedCorpus.map(record => [record.id, tagsOf(agent, record.id, record.revision, taxonomy)]))
      const forSelector = (candidate: MemoryCandidate): ContinuumMemorySelectionCandidate => {
        const { facets, ...topic } = captured?.get(candidate.record.id)
          ?? tagsOf(agent, candidate.record.id, candidate.record.revision, taxonomy)
        const evidence = evidenceOf(candidate, config.evidenceRecall ? agent.session : undefined)
        const group = plan && (auto || plan.groupedEvidence) ? sourceGroup(candidate.record, evidence.role) : undefined
        const position = candidate.record.sourceTimes?.[0]?.messageIndex
        const linked = links?.get(candidate.record.id)
        const pointRanks = nominations.size ? nominations.get(evidenceRouteKey(candidate)) : undefined
        const routeRanks = routesByQuote.get(evidenceRouteKey(candidate))
        const indexed = directory?.describe(candidate.record, candidate.excerptStart, candidate.excerptEnd,
          peerLimit(config.maxSourceReads ?? 4))
        const visible = [...facets ?? [], ...indexed?.ranges ?? []]
          .filter(span => span.start >= candidate.excerptStart && span.end <= candidate.excerptEnd)
        return {
          ...evidence,
          label: candidate.record.kind, revision: candidate.record.revision, score: candidate.score, ...topic,
          sourceIdentity: JSON.stringify([candidate.record.scope, candidate.record.sourceRefs,
            candidate.excerptStart, candidate.excerptEnd]),
          ...(candidate.record.sourceRefs.length === 1 ? { messageKey: JSON.stringify([
            candidate.record.sourceRefs[0].sessionId, candidate.record.sourceRefs[0].eventSeq,
          ]) } : {}),
          ...(group && position !== undefined ? { origin: { group, position } } : {}),
          ...(pointRanks ? { pointRanks } : {}),
          ...(routeRanks ? { routeRanks } : {}),
          ...(indexed?.references.length ? { references: indexed.references } : {}),
          ...(linked?.length ? { linked } : {}),
          ...(visible.length ? { facets: visible } : {}),
        }
      }
      const supplementRows = grouped && allHits && config.evidenceCoverageMode === 'active' && (config.maxEvidencePasses ?? 2) > 1
        && !hybridStage?.draft.unsettled.length ? Math.min(config.maxSourceReads ?? 4, plan.scanRefs ?? limit) : 0
      const expandL1: ExpandContinuumL1 | undefined = hybridStage !== undefined && hybrid !== undefined
        ? async (categories) => {
          const visible = config.evidenceCoverageMode === 'active' && coverage && freshness.facts.excluded.length
            ? new Map(freshness.facts.excluded.map(({ record }) => [record.recordId, record.revision])) : undefined
          const stage = visible ? { ...hybridStage, request: { ...hybridStage.request, visible } } : hybridStage
          const completed = await hybrid.completeHybridRecall(agent, stage, categories, signal)
          retrievalFacts = hybridCompletionFacts(completed, retrievalFacts, ticket.principal.scopes, query.text)
          for (const key of completed.candidateKeys) candidateRevisions.set(key.recordId, key.revision)
          for (const drop of completed.plan.budgetDrops) {
            if (drop.key !== undefined) candidateRevisions.set(drop.key.recordId, drop.key.revision)
          }
          for (const item of completed.plan.unranked) candidateRevisions.set(item.key.recordId, item.key.revision)
          for (const key of completed.plan.capacityDrops) candidateRevisions.set(key.recordId, key.revision)
          for (const key of completed.plan.gateEvidence.excludedKeys) candidateRevisions.set(key.recordId, key.revision)
          excludedRecords = retrievalFacts.excluded.flatMap((entry) => {
            const revision = candidateRevisions.get(entry.recordId)
            return revision === undefined ? [] : [{ ...entry, revision }]
          })
          if (!isActive() || !controller.isCurrent(ticket)) {
            return {
              candidates: [], evidence: completed.evidence, gateEvidence: completed.gateEvidence,
              candidateKeys: completed.candidateKeys, active: false,
            }
          }
          for (const row of completed.candidates) for (const [route, rank] of Object.entries(row.routeFacts.routeRanks)) {
            mark(row, route, rank)
          }
          const normal = prioritize(filter(completed.candidates).kept)
          const freshL1 = !survey && coverage && completed.active && hybridStage.currentSnapshot
            ? prepare(normal, (completed.alternatives ?? []).filter(record =>
              !alreadyShown(record)), true) : normal
          const base = survey ? fresh : withPoints(supplement(freshL1))
          const expandedRows = [...base]
          if (supplementRows && completed.active && categories.tags.length && completed.categoryMatches?.length
            && hybridStage.currentSnapshot && hybridStage.verifiedSources) {
            const present = new Set(base.map(row => row.record.id))
            const groups = new Set(base.flatMap(({ record }) => sourceGroup(record, record.sourceTimes?.[0]?.role) ?? []))
            const records = completed.categoryMatches.filter(record => !present.has(record.id) && !alreadyShown(record)
              && (sourceId(record) || matchesAssistantSource(agent.session, record)))
            const leads = categoryLeads(records, groups)
            const batch: MemoryCandidate[] = []
            for (const record of leads) {
              if (batch.length >= supplementRows) break
              const row = rankedMemoryCandidate(record, 0, config.maxExcerptBytes)
              if (row && narrow([row]).length && !readFor(record)) batch.push(row)
            }
            const valid = await hybridStage.verifiedSources(batch.map(row => row.record))
            for (const [i, row] of batch.entries()) if (valid.has(row.record) || matchesAssistantSource(agent.session, row.record)) {
              mark(row, 'category', i + 1)
              expandedRows.push(row)
            }
          }
          if (config.evidenceCoverageMode === 'active' && (coverage || supplementRows) && hybridStage.currentSnapshot
            && (!await hybridStage.currentSnapshot() || !stillAuthorized())) {
            return { candidates: [], evidence: completed.evidence, gateEvidence: completed.gateEvidence, active: false }
          }
          for (const candidate of expandedRows) added.set(String(candidate.id), candidate)
          return {
            candidates: expandedRows.map(forSelector), evidence: completed.evidence,
            gateEvidence: completed.gateEvidence, candidateKeys: completed.candidateKeys, active: completed.active,
          }
        }
        : ranker === undefined || authorizedCorpus === undefined ? undefined : async (categories) => {
          const expanded = await rankL1Corpus(ranker, authorizedCorpus, categories, query.text,
            allHits ? { ...config, maxPool: requestedLimits.maxCandidates } : config,
            id => captured?.get(id) ?? { tags: [] }, l1IdsOf(agent, categories), signal)
          if (!isActive() || !controller.isCurrent(ticket)) return { candidates: [], evidence: expanded.evidence }
          for (const [i, row] of expanded.candidates.entries()) mark(row, 'l1', i + 1)
          const freshL1 = prioritize(filter(expanded.candidates).kept)
          const expandedRows = withPoints(supplement(freshL1))
          for (const candidate of expandedRows) added.set(String(candidate.id), candidate)
          return { candidates: expandedRows.map(forSelector), evidence: expanded.evidence }
        }
      const contextIds = new Map<string, string>()
      const readReceipts = new Map<string, string>()
      const contextRows: MemoryCandidate[] = []
      if (grouped && (existingMessages.length || nativeReads?.size)) for (const record of readable ?? []) {
        const id = sourceId(record)
        if (!id) continue
        const direct = alreadyShown(record) && existingMessages.some(m => m.id === id)
        const read = direct ? undefined : readFor(record)
        if (!direct && !read) continue
        const row = rankedMemoryCandidate(record, 0, config.maxExcerptBytes, read)
        if (!row || (lookup && !lookup.accepts(row))) continue
        if (read) {
          // A search match is not permission to treat the entire record as visible.
          const start = Math.max(read.start, row.excerptStart)
          const end = Math.min(read.end, row.excerptEnd)
          if (end <= start || fresh.some(candidate => candidate.id === row.id)) continue
          contextRows.push({ ...row, excerptStart: start, excerptEnd: end, excerpt: record.content.slice(start, end) })
          readReceipts.set(row.id, read.receipt)
        } else contextRows.push(row)
        contextIds.set(row.id, read?.messageId ?? id)
        if (contextRows.length >= (plan.scanRefs ?? limit)) break
      }
      const visibleContext = contextRows.map(forSelector)
      const versions = new Map<string, string>()
      const versionOf = (row: MemoryCandidate) => JSON.stringify([row.record.revision, row.record.sourceRefs, row.record.scope,
        row.excerptStart, row.excerptEnd])
      const task = grouped ? lookups.get(agent.session) : undefined
      if (task && auto && targets && !task.targets) task.targets = targets
      const originalTargets = task?.targets ?? earlier?.targets ?? targets
      const receipts = new Map<string, string>()
      if (grouped) {
        const relevant = [...contextRows, ...fresh, ...priorRows.filter(item => previousPositions.has(item.id))]
        for (const row of relevant) versions.set(row.id, versionOf(row))
        for (const [id, original] of contextIds) receipts.set(id, readReceipts.get(id) ?? `user:${original}`)
        if (earlier) for (const id of previousPositions.keys()) {
          const call = earlier.additionCalls?.get(id)
          receipts.set(id, call ? `call:${call}` : `recall:${earlier.recall}`)
        }
        const choices = task && history?.deliveredChoices?.(agent.session)
        if (task && choices?.length) {
          const points = new Map<string, number[]>()
          const terms = originalTargets?.map(goal => new Set(evidenceTerms(goal.text))) ?? []
          for (const row of relevant) {
            const words = evidenceTerms(row.excerpt)
            const owners = terms.flatMap((goal, i) => words.some(word => goal.has(word)) ? [i] : [])
            points.set(row.id, terms.length === 1 ? [0] : owners)
          }
          for (const choice of choices) task.evidence.stageHistory(choice, versions, receipts, points, config.workContext?.maxRefs ?? cap)
        }
      }
      const priorGroups = task && history?.delivered
        ? task.evidence.dispatched(key => !!history.delivered?.(agent.session, key), versions) : []
      const needs = disabledFeatures.has('conditions') ? [] : task?.evidence.requirements(key => !!history?.delivered?.(agent.session, key), versions) ?? []
      const assessed: EvidenceCondition[] = []
      const selectionStartedAt = Date.now()
      const selection = await selector.select(agent, {
        query: query.text,
        reuseScope: disabledFeatures.has('reuse') ? {} : reuseScope,
        ...(hybridStage?.request.selector.scopeFingerprint ? { snapshotIdentity: hybridStage.request.selector.scopeFingerprint } : {}),
        isCurrent,
        ...(targets ? { targets } : {}),
        ...(earlier?.targets && previousPositions.size && (!survey || grouped) ? { earlier: {
          targets: earlier.targets,
          candidates: priorRows.filter(row => previousPositions.has(row.id)).map(forSelector),
        } } : {}),
        ...(survey ? { incompleteRange: scan.incomplete
          || !!hybridStage?.draft.unsettled.length || (hybridStage !== undefined && hybridStage.activeRecords !== corpus.length) } : {}),
        candidates: fresh.map(forSelector),
        ...(guardedHistory ? { evidencePlan: true } : {}),
        ...(grouped ? { groupedEvidence: true,
          groupLimit: disabledFeatures.has('recallGroups') ? 0 : plan.groupLimit ?? plan.pointBudget, visibleContext,
          groupMembers: plan.groupMembers, groupBytes: plan.groupBytes, rankRows: plan.rankRows, supplementRows } : {}),
        ...(task ? { originalQuestion: task.originalQuestion, priorGroups, needs } : {}),
        ...(plan?.supplementalCues === false ? { supplementalCues: false } : {}),
        ...(targets?.length && retentionLimit !== undefined ? { retentionLimit } : {}),
        ...(expandL1 && (!survey || (hybridStage && supplementRows && scan.incomplete)) ? { expandL1 } : {}),
        limits: {
          maxCandidates: cap,
          maxExcerptBytes: config.maxExcerptBytes,
          maxTotalBytes: config.maxTotalBytes,
          candidatePool: config.candidatePool ?? 'lexical',
          maxPool: config.maxPool ?? config.maxCandidates,
          ...(config.maxRerankCandidates === undefined ? {} : { maxRerankCandidates: config.maxRerankCandidates }),
          admission: config.admission ?? 'explicit',
        },
        recallId,
      }, signal)
      signal.throwIfAborted()
      // A locally oversized request cannot revoke the remaining allowance for a narrower query.
      if (selection.failure && !['request-budget', 'question-budget', 'retention-limit', 'deadline', 'expired-input'].includes(selection.failure)) stopSearches()
      const classification = selection.evaluation?.classification
      // A locally bounded set of completed groups is not a failed provider call. Its other groups remain unknown.
      if (!selector.withinRecall && !selector.recallPaused?.(agent) && classification?.reason !== 'request-budget' && !(guardedHistory && classification?.kind === 'answered')
        && selection.evaluation?.annotations?.some(row => row.kind === 'classification-incomplete')) {
        const window = lookups.get(agent.session)
        if (window) window.exhausted = true
      }
      selectionForTrace = selection
      if (auto) await auto.delivery()
      signal.throwIfAborted()
      if (!isActive()) { note?.decide('consumer-inactive', { report }); return undefined }
      if (!controller.isCurrent(ticket)) { note?.decide('stale', { report }); return undefined }
      // A completed hybrid pool replaces the draft. The legacy L1 merge keeps the original lexical excerpts.
      const byId = hybridStage !== undefined && added.size > 0 && selection.mode === 'active'
        ? added : new Map([...added, ...fresh.map(candidate => [String(candidate.id), candidate] as const)])
      const evidenceCurrent = () => !signal.aborted && canRead()
        && controllerOf(agent) === controller && sameService(selectorOf(), selector)
      const evidenceLocation = { turn, step, recallId, ...(lookup ? { callId: lookup.callId } : {}) }
      const observeGroup = (group: EvidenceGroup, phase: 'prior' | 'selection') => {
        captureObservationEvidence(ctx, agent.session, 'memory_evidence_group', () => {
          const { identity, ballot, members, required, alternatives, secondAlternatives, optional, goals, confidence, history } = group
          return { metadata: { ...evidenceLocation, phase, identity }, input: {
            group: { identity, ballot, members, required, alternatives, secondAlternatives, optional, goals, confidence, history },
          } }
        }, evidenceCurrent)
      }
      for (const group of priorGroups) observeGroup(group, 'prior')
      for (const row of selection.evaluation?.annotations ?? []) if (row.group) observeGroup(row.group, 'selection')
      const proposedIds = [...new Set(selection.selectedIds)]
      const configuredMode = selectorSettings?.mode ?? (config.requireSelector === true ? controller.state().mode : selection.mode)
      // A settled keep is already the decision. Only numeric evidence and threshold scores have a floor.
      const joints: MemoryAnnotation[] = []
      const priorIds = (!survey || grouped) && earlier?.targets
        ? priorRows.filter(row => previousPositions.has(row.id)).map(row => String(row.id)) : []
      const qualifiedIds = configuredMode === 'active' || selection.mode === 'active'
        ? settledSelections(selection, grouped ? joints : undefined, priorIds, visibleContext.map(row => row.id)) : undefined
      const independent = new Set(qualifiedIds)
      for (const group of joints) for (const id of group.ids) if (byId.has(id)) qualifiedIds?.add(id)
      let uniqueIds = qualifiedIds === undefined ? proposedIds : proposedIds.filter(id => qualifiedIds.has(id))
      // An original can satisfy a dependency without being quoted a second time. Pin its native ID at dispatch.
      const covered = new Map<string, string>()
      if (lateMerge && uniqueIds.length) {
        const presented = deliverySources()
        for (const id of uniqueIds) {
          const row = byId.get(id)
          if (!row) continue
          const original = presented(row)
          if (!original) continue
          // A multi-message cover must not masquerade as a single joint witness.
          if (witnesses.has(id) && joints.some(group => group.ids.includes(id))) continue
          covered.set(id, original)
          contextIds.set(id, original)
          contextRows.push(row)
          if (sourceId(row.record) === original) receipts.set(id, `user:${original}`)
        }
        uniqueIds = uniqueIds.filter(id => !covered.has(id))
      }
      const allQualified = configuredMode === 'active' && selection.mode === 'active' && selection.outcome === 'jev'
        && selection.evaluation?.phase === 'settled'
        && (selection.evaluation.policy?.evidenceRanking === 'adaptive-v1' || selection.evaluation.policy?.evidenceRanking === 'tiered-v1')
      // A caller-supplied tool limit is an explicit request, not the deployment's default delivery quota.
      const boundSelection = allQualified ? lookup?.explicitLimit !== undefined
        : retentionLimit !== undefined || lookup !== undefined || config.candidatePool === 'hybrid'
      const deliveryRows = allQualified ? lookup?.explicitLimit ?? uniqueIds.length : pageRows
      // A new group must not evict an independent answer or break its transitive dependencies on the first page.
      const protectedIds = new Set<string>()
      if (joints.length && (!allQualified || boundSelection)) {
        const facts = selection.evaluation?.annotations ?? []
        const owned = new Set(joints.flatMap(joint => joint.group?.goals ?? [joint.target]))
        for (const item of facts) {
          if (['direct', 'counter', 'requires', 'effective', 'interval', 'compare', 'split'].includes(item.kind)) {
            for (const id of item.ids) if (independent.has(id)) protectedIds.add(id)
          }
        }
        for (const id of uniqueIds) {
          if (!independent.has(id)) continue
          const row = byId.get(id)
          if (row && (selection.supplementalIds && !selection.supplementalIds.has(id)
            || nominations.get(evidenceRouteKey(row))?.some(r => !owned.has(r.point)))) protectedIds.add(id)
        }
        const packed = new Set(uniqueIds.filter(id => protectedIds.has(id)))
        const pending = new Set(joints)
        const eligible = new Set(uniqueIds)
        for (const id of uniqueIds) {
          for (const joint of pending) {
            if (!joint.ids.includes(id)) continue
            pending.delete(joint)
            const missing = joint.ids.filter(key => !packed.has(key) && !contextIds.has(key) && !previousPositions.has(key))
            if (!missing.every(key => eligible.has(key) && byId.has(key))
              || (boundSelection && packed.size + missing.length > deliveryRows)) continue
            const trial = [...packed, ...missing].flatMap(key => byId.get(key) ?? [])
            if (!allQualified && budgetMemoryWorkingSetWithDrops(query.text, trial, config.maxTotalBytes).dropped.length) continue
            for (const key of missing) packed.add(key)
          }
          if (independent.has(id)) packed.add(id)
        }
        uniqueIds.splice(0, uniqueIds.length, ...new Set([...packed, ...uniqueIds]))
      }
      const limitedIds = boundSelection ? uniqueIds.slice(0, deliveryRows) : uniqueIds
      const missingEvidence = proposedIds.filter(id => byId.has(id) && qualifiedIds !== undefined && !qualifiedIds.has(id))
      const candidates = limitedIds.flatMap((id) => {
        const candidate = byId.get(id)
        return candidate === undefined ? [] : [deliveryRow(candidate)]
      })
      const k2Drops = boundSelection && retentionLimit === undefined
        ? uniqueIds.slice(deliveryRows).map(id => ({ id: MemoryId(id), reason: 'jev-k2' as const }))
        : []
      // Membership belongs to a goal and candidate, not its current rank. A retained quote may be only a premise.
      const verify = plan?.verifyPremises && selection.mode === 'active' && config.evidenceCoverageMode !== 'shadow'
        && config.workAllowed?.(agent) !== false
      const collections = (extraCues || verify) && allHits && survey && config.evidenceCoverageMode !== 'shadow' && selection.mode === 'active'
        && selection.outcome === 'jev' && selection.evaluation?.phase === 'settled' ? selection.evaluation.collections : undefined
      const membership = new Map<string, string>()
      const qualified = new Map<number, Set<string>>()
      for (const { target, matched, pending } of collections ?? []) {
        const goal = targets?.[target]
        if (!goal?.purposes.includes('collection')) continue
        const members = new Set(matched)
        qualified.set(target, members)
        for (const id of new Set(pending)) {
          members.delete(id)
          if (!byId.has(id)) continue
          const check = `Goal ${target + 1}: verify membership${goal.purposes.includes('time') ? ' and event date' : ''} before counting.`
            + (verify && (!grouped || /\b(?:team|group|share|collective)\b|团队|集体|份额/iu.test(goal.text)) ? ' Participation alone does not establish a personal share of a group total.' : '')
          membership.set(id, [membership.get(id), check].filter(Boolean).join(' '))
        }
      }
      const presentation = lookup || allHits || config.conflict?.presentation === true
        ? sourcePresentation(candidates, membership) : undefined
      const distinct = new Set((selection.evaluation?.annotations ?? []).flatMap(item =>
        item.kind === 'direct' && item.ids.length === 1 ? [] : item.ids))
      for (const row of candidates) if (membership.has(row.id) || links?.has(row.record.id) || remainders.has(row.id)) distinct.add(row.id)
      const page = (rows: MemoryCandidate[], room: number) => lateMerge && !survey
        ? mergeRecallPage(agent.session, freshSet.query, rows, room, distinct) : rows
      const delivery = (items: readonly MemoryCandidate[], room: number, labels?: ReadonlyMap<MemoryId, string>) => allQualified
        ? { workingSet: renderMemoryWorkingSet(freshSet.query, items, labels), dropped: [] }
        : budgetMemoryWorkingSetWithDrops(freshSet.query, items, room, labels)
      let currentPage = page(candidates, allQualified ? Infinity : config.maxTotalBytes)
      let bounded = coverage?.render(currentPage, presentation, allQualified ? 'all' : config.maxTotalBytes)
        ?? delivery(currentPage, config.maxTotalBytes, presentation)
      let requiredIds: readonly string[] = []
      if (!targets && prefix === undefined && compareQuery !== undefined && bounded.workingSet.candidates.length > 0
        && bounded.workingSet.candidates.length + recent.size > 1
        && (config.conflict?.queryMode !== 'active' || qualifiedIds !== undefined)) {
        const selected = bounded.workingSet.candidates
        const history = ctx.get('requestHistory') as RecallHistory | undefined
        const protect = history !== undefined && typeof history.guardRecall === 'function'
          ? history.guardRecall.bind(history) : undefined
        const result = await compareQuery(agent, query.text, recallId, selected, isCurrent, signal,
          protect === undefined ? new Map() : recent, config.conflict?.maxQueryPairs)
        signal.throwIfAborted()
        if (!isCurrent()) { note?.decide('stale', { report }); return undefined }
        if (result !== undefined && result.ordered.length === selected.length
          && new Set(result.ordered).size === selected.length && result.ordered.every(candidate => selected.includes(candidate))) {
          const labels = new Map(presentation)
          for (const [id, note] of result.notes ?? []) labels.set(id, [labels.get(id), note.text].filter(Boolean).join(' '))
          const refined = budgetMemoryWorkingSetWithDrops(freshSet.query, result.ordered, config.maxTotalBytes, labels)
          const requires = [...result.notes ?? []].flatMap(([id, note]) =>
            note.requires !== undefined && refined.workingSet.text.includes(`\n${labels.get(id)}\n`) ? [note.requires] : [])
          if (refined.dropped.length === 0 && await result.confirm(refined.workingSet.text, requires)) {
            signal.throwIfAborted()
            if (!isCurrent()) { note?.decide('stale', { report }); return undefined }
            if (config.conflict?.queryMode === 'active' && (!requires.length || (protect && sameService(history, ctx.get('requestHistory'))))) {
              bounded = { workingSet: refined.workingSet, dropped: bounded.dropped }
              requiredIds = requires
            }
          }
        }
      }
      const window = lookups.get(agent.session)
      const resumable = !selection.failure || selection.failure === 'retention-limit'
      const cursor = !allQualified && retentionLimit !== undefined && window && !prefix && qualifiedIds && resumable && history?.delivered
        && uniqueIds.length > 1 && uniqueIds.length <= retentionLimit ? randomUUID() : undefined
      const continuation = cursor ? `\nMore evidence: cursor=${cursor}` : ''
      const annotations = (selection.evaluation?.annotations ?? []).filter(({ target, kind, ids }) => {
        if (kind.startsWith('joint_')) return false
        const members = qualified.get(target)
        if (!members || (kind !== 'add' && kind !== 'average')) return true
        if (ids.length !== 2 || ids[0] === ids[1] || !ids.every(id => members.has(id))) return false
        const goal = targets?.[target]?.text ?? ''
        return kind !== 'average' || /\b(?:average|mean)\b|平均|均值/iu.test(goal)
      })
      const prerequisites = new Set<ToolCallId>()
      let requiredRecall: string | undefined
      const gaps = new Set(annotations.filter(item => !item.ids.length).map(item => `Goal ${item.target + 1}: ${item.kind}`))
      if (retentionLimit !== undefined && uniqueIds.length > limitedIds.length) gaps.add('delivery-incomplete')
      if (targets && selection.failure) gaps.add('Judgement incomplete; do not infer absence.')
      if (task) for (const goal of task.evidence.gaps()) {
        gaps.add(`Goal ${goal + 1}: earlier supporting sources are not all visible; verify before relying on them.`)
      }
      const preference = targets?.some(goal => goal.purposes.includes('preference'))
      const quote = allHits && !prefix && targets?.some(goal => goal.purposes.includes('quote'))
      const checkGoal = allHits && !prefix && targets?.some(goal => goal.incomplete || goal.purposes.some(
        purpose => purpose === 'compare' || purpose === 'time' || purpose === 'preference' || (grouped && purpose === 'fact')))
      const checkEmpty = (extraCues || grouped) && auto && allHits && !candidates.length
        && (grouped || !alreadyPresentRecords) && !priorRows.length
        && config.workAllowed?.(agent) !== false && config.evidenceCoverageMode !== 'shadow'
      if (joints.length || annotations.length || survey || gaps.size || checkGoal || checkEmpty
        || ((preference || quote) && !candidates.length)) {
        const required = new Map<string, string[]>()
        for (const entry of annotations) {
          const [dependent, premise] = entry.ids
          if (entry.kind !== 'requires' || !dependent || !premise) continue
          required.set(dependent, [...required.get(dependent) ?? [], premise])
        }
        const excluded = new Set<MemoryId>()
        const reserve = uniqueIds.length > limitedIds.length || bounded.dropped.length ? Buffer.byteLength(continuation) : 0
        const primary = candidates.filter(row => protectedIds.has(row.id) || independent.has(row.id))
        const cursorDisplacesEvidence = protectedIds.size && reserve && budgetMemoryWorkingSetWithDrops(query.text, primary,
          config.maxTotalBytes - reserve - Buffer.byteLength('delivery-incomplete\n')).dropped.length
        // Adaptive evidence is constrained by the actual request window, not the legacy memory allowance.
        const size = allQualified ? Infinity : Math.max(0, config.maxTotalBytes - (cursorDisplacesEvidence ? 0 : reserve))
        let notice = ''
        let available = size
        // Range warnings are part of the result, even when no quote fits. Optional labels use spare bytes only.
        for (;;) {
          if ((survey || allHits) && bounded.dropped.length) gaps.add('delivery-incomplete')
          const full = [...gaps].join('; ')
          notice = full ? `${full}\n` : ''
          if (Buffer.byteLength(notice) > size) notice = size >= 11 ? 'Incomplete\n' : ''
          available = size - Buffer.byteLength(notice)
          currentPage = page(candidates.filter(row => !excluded.has(row.id)), available)
          bounded = delivery(currentPage, available)
          const kept = new Set<string>(bounded.workingSet.candidates.map(row => row.id))
          const supported = new Set(joints.flatMap(group => group.ids.every(id => kept.has(id) || previousPositions.has(id)
            || contextIds.has(id)) ? group.ids : []))
          for (const row of bounded.workingSet.candidates) {
            if (joints.length && !independent.has(row.id) && !supported.has(row.id)) excluded.add(row.id)
            const premise = required.get(row.id)
            if (premise?.some(id => !kept.has(id) && !previousPositions.has(id) && !covered.has(id))) excluded.add(row.id)
          }
          if (bounded.workingSet.candidates.some(row => excluded.has(row.id))) {
            gaps.add('delivery-incomplete')
            continue
          }
          if (!(survey || allHits) || !bounded.dropped.length || gaps.has('delivery-incomplete')) break
        }
        const shown = bounded.workingSet.candidates
        const presentIds = new Set<string>(shown.map(row => row.id))
        for (const row of shown) for (const id of required.get(row.id) ?? []) {
          const source = covered.get(id)
          if (source) requiredIds = [...new Set([...requiredIds, ...witnesses.get(id) ?? [source]])]
        }
        for (const { ids } of joints) {
          if (!ids.every(id => presentIds.has(id) || previousPositions.has(id) || contextIds.has(id))) continue
          for (const id of ids) {
            const original = contextIds.get(id)
            if (original && !requiredIds.includes(original)) requiredIds = [...requiredIds, original]
            if (previousPositions.has(id) && earlier) {
              const owner = earlier.additionCalls?.get(id)
              if (owner) prerequisites.add(owner)
              else requiredRecall = earlier.recall
            }
          }
        }
        if (lookup && earlier) {
          const shownIds = new Set<string>(shown.map(row => row.id))
          for (const [id, premises] of required) {
            if (!previousPositions.has(id)) continue
            const call = earlier.additionCalls?.get(id)
            const included = premises.every(other => shownIds.has(other))
            qualifies.push(call ? { call, included } : { recall: earlier.recall, included })
          }
          for (const row of shown) {
            for (const id of required.get(row.id) ?? []) {
              if (!previousPositions.has(id)) continue
              const owner = earlier.additionCalls?.get(id)
              if (owner) prerequisites.add(owner)
              else requiredRecall = earlier.recall
            }
          }
        }
        const positions = new Map(shown.map((row, index) => [String(row.id), index + 1]))
        const labels = new Map(presentation)
        const anchors = new Map<string, ReturnType<ReferenceDirectory['anchors']>>()
        if (directory && !disabledFeatures.has('calendar')) for (const item of shown) anchors.set(item.id, directory.anchors(item))
        for (const row of shown) {
          const notes = annotations.flatMap(({ target, kind, ids }) => {
            const left = ids[0] && previousPositions.get(ids[0])
            const right = ids[1] && previousPositions.get(ids[1])
            if (left && ids[1] === row.id) return [`Goal ${target + 1}: ${kind} for previous excerpt ${left}`]
            if (right && ids[0] === row.id) return [`Goal ${target + 1}: ${kind} with previous excerpt ${right}`]
            if (ids[0] !== row.id || !ids.every(id => positions.has(id))) return []
            const peer = ids[1] && positions.get(ids[1])
            const from = anchors.get(row.id)?.day
            const to = ids[1] && anchors.get(ids[1])?.day
            if (kind === 'interval' && from && to && peer && from <= to) {
              const difference = (Date.parse(to) - Date.parse(from)) / 86_400_000
              return [`Goal ${target + 1}: verify event endpoints ${from} and ${to} with excerpt ${peer}; `
                + `difference ${difference} calendar days, excluding the starting day.`]
            }
            return [`Goal ${target + 1}: ${kind}${peer ? ` with excerpt ${peer}` : ''}`]
          })
          for (const { ids } of joints) {
            if (ids.find(id => presentIds.has(id)) !== row.id || !ids.every(id => presentIds.has(id)
              || previousPositions.has(id) || contextIds.has(id))) continue
            const members = ids.flatMap(id => positions.get(id) ?? [])
            notes.push(`Read excerpts ${members.join(', ')} together${members.length < ids.length ? ' with earlier context' : ''}; verify the link.`)
          }
          const anchor = anchors.get(row.id)
          if (anchor?.note) notes.push(anchor.note)
          if (notes.length) labels.set(row.id, [labels.get(row.id), ...notes].filter(Boolean).join('; '))
        }
        const annotated = coverage?.render(shown, labels, allQualified ? 'all' : available)
          ?? delivery(shown, available, labels)
        let text = notice + annotated.workingSet.text
        const canCheck = resumable && !auto?.blocked && !window?.stopped && !window?.exhausted
          && !disabled.has(agent) && config.workAllowed?.(agent) !== false
        const followUp = canCheck && ((grouped && (auto || lookup)) || (extraCues && auto && !priorRows.length))
          ? [] as string[] : undefined
        if (targets && selection.mode === 'active' && config.evidenceCoverageMode !== 'shadow') {
          const delivered = annotated.workingSet.candidates
          const bound = new Set(delivered.flatMap(row => required.get(row.id) ?? []))
          for (const [id, premises] of required) {
            if (previousPositions.has(id) && premises.every(other => positions.has(other))) bound.add(id)
          }
          const goals = originalTargets ?? targets
          const links = joints.flatMap(row => (row.group?.goals ?? [row.target]).map(target => ({ ...row, target })))
          for (const link of links) for (const id of link.ids) bound.add(id)
          for (const need of needs) for (const id of need.ids) bound.add(id)
          const premises = priorRows.filter(row => previousPositions.has(row.id) && bound.has(row.id))
          const originals = contextRows.filter(row => bound.has(row.id) && !previousPositions.has(row.id))
          const checks = evidenceChecks(goals, [...annotations, ...links], [...delivered, ...premises, ...originals], followUp,
            !!grouped && !disabledFeatures.has('conditions'), assessed, needs)
          if (grouped && followUp?.length && (shown.length || checkEmpty)) {
            const advice = followUp.join(' ')
            const short = 'Incomplete evidence. Use history_search for missing conditions only if needed.'
            const room = size - Buffer.byteLength(text) - 1
            const hint = Buffer.byteLength(advice) <= room ? advice : short
            if (Buffer.byteLength(hint) <= room) text = `${hint}\n${text}`
          }
          if (plan && !grouped && delivered.length) {
            checks.push('Match each fact to its subject and event date. Distinguish a correction from a separate event. '
              + 'Keep approximate values approximate; do not infer an action from a suggestion or silence.')
          }
          for (const check of checks) {
            if (Buffer.byteLength(text) + Buffer.byteLength(check) + 1 <= size) text = `${check}\n${text}`
          }
        }
        const nextCheck = !grouped && followUp?.join(' ')
        if (nextCheck && (shown.length || checkEmpty) && Buffer.byteLength(text) + Buffer.byteLength(nextCheck) + 1 <= size) {
          text = `${nextCheck}\n${text}`
        } else if (!disabled.has(agent) && !auto?.blocked && (!grouped || !followUp?.length) && (gaps.size || !shown.length)) {
          const advice = [
            ...(quote ? ['A missing quote does not establish absence. If available, use history_search to locate the original and history_read to verify the speaker and wording.'] : []),
            ...(preference ? [verify && !shown.length && (grouped || !alreadyPresentRecords) && !priorRows.length && !selection.failure
              ? 'If a personal constraint is missing, use history_search for an existing resource or prior choice. '
                + 'An assistant suggestion is only a lead. Search its specific terms and use history_read to verify a user statement '
                + 'before assuming ownership. Stop if no new evidence appears.'
              : 'Verify the user’s own preference with history_search before personalizing. Do not assume it.'] : []),
            ...(survey ? ['Check missing sources, dates and duplicates with history_search before giving a total. State any remaining gap.'] : []),
          ].join(' ')
          if (advice && Buffer.byteLength(text) + Buffer.byteLength(advice) + 1 <= size) text = `${advice}\n${text}`
        }
        if (plan && targets && selection.mode === 'active' && config.evidenceCoverageMode !== 'shadow'
          && annotated.workingSet.candidates.length) {
          for (const check of answerChecks(originalTargets ?? targets, annotated.workingSet.candidates, plan.supplementalCues)) {
            if (Buffer.byteLength(text) + Buffer.byteLength(check) + 1 <= size) text = `${check}\n${text}`
          }
        }
        bounded = { workingSet: { ...annotated.workingSet, text, bytes: Buffer.byteLength(text) },
          dropped: [...bounded.dropped, ...[...excluded].map(id => ({ id, reason: 'byte-budget' as const }))] }
      }
      if (remainders.size) requiredIds = [...new Set([...requiredIds, ...dependenciesOf(bounded.workingSet.candidates)])]
      const deliveredIds = new Set<string>(bounded.workingSet.candidates.map(row => row.id))
      const onPage = new Set(currentPage.map(row => row.id))
      for (const row of candidates) if (!onPage.has(row.id) && !bounded.dropped.some(item => item.id === row.id)) deliveredIds.add(row.id)
      const pendingPage = cursor && deliveredIds.size && !requiredIds.length && !qualifies.length && !prerequisites.size && !requiredRecall
        ? uniqueIds.flatMap(id => deliveredIds.has(id) ? [] : byId.get(id) ?? []) : []
      const deliverPage = pendingPage.length > 0 && bounded.workingSet.bytes + Buffer.byteLength(continuation) <= config.maxTotalBytes
      const budgeted = { workingSet: deliverPage ? { ...bounded.workingSet, text: bounded.workingSet.text + continuation,
        bytes: bounded.workingSet.bytes + Buffer.byteLength(continuation) } : bounded.workingSet,
      dropped: [...k2Drops, ...bounded.dropped] }
      await traced({
        injection: {
          workingSet: budgeted.workingSet,
          dropped: budgeted.dropped,
          selection: {
            mode: selection.mode, outcome: selection.outcome,
            selectedIds: [...selection.selectedIds].slice(0, MAX_RECORDED_RECORDS),
            baselineIds: [...selection.baselineIds].slice(0, MAX_RECORDED_RECORDS),
          },
        },
      })
      const factsOfSelection = selectionFactsWithSelector(
        [...byId.values()], selection, limitedIds, missingEvidence, budgeted, selectionStartedAt,
      )
      if (assessed.length || needs.length) captureObservationEvidence(ctx, agent.session, 'memory_evidence_group', () => ({
        metadata: { ...evidenceLocation, phase: 'conditions' }, input: { conditions: assessed, needs },
      }), evidenceCurrent)
      if (!budgeted.workingSet.text) {
        // The tool still returns a scoped no-match status. Keep its call and result paired.
        if (lookup && !selection.failure && isCurrent()) guardLookup([])
        note?.decide('selection-empty', {
          report, alreadyPresentRecords, selectionFacts: factsOfSelection, retrievalTraced,
        }); return undefined
      }
      if ((compareQuery !== undefined || config.evidenceRecall) && !isCurrent()) { note?.decide('stale', { report }); return undefined }
      if (hybridStage?.currentSnapshot && (!await hybridStage.currentSnapshot() || !isCurrent())) {
        note?.decide('stale', { report })
        return lookup ? { kind: 'reject', reason: 'The memory snapshot changed during selection.' } : undefined
      }
      signal.throwIfAborted()
      const message = recallMessage(budgeted.workingSet)
      if (window && grouped && window.turn === turn && window.step === step) {
        for (const row of budgeted.workingSet.candidates) {
          versions.set(row.id, versionOf(row))
          receipts.set(row.id, lookup ? `call:${lookup.callId}` : `recall:${message.id}`)
        }
        window.evidence.assess(assessed, versions, receipts, config.workContext?.maxRefs ?? cap)
        for (const { group, ids } of joints) if (group) {
          window.evidence.stage(group, ids, versions, receipts, config.workContext?.maxRefs ?? cap)
        }
        bindDeliveryEvidence(agent.session, window.evidence, versions, lookup ? `call:${lookup.callId}` : `recall:${message.id}`, canRead)
      }
      // Preserve the origin of each endpoint used in this judgement. Candidate keys alone are local to one selection.
      const version = ({ id, revision, scope, sourceRefs }: MemoryRecord) => ({ id, revision, scope, sourceRefs })
      const corrections: NonNullable<EvidenceBatch['corrections']>[number][] = []
      if (history?.collectsEvidence && links) for (const { record } of [...budgeted.workingSet.candidates, ...pendingPage]) {
        for (const { id, kind, newer } of links.get(record.id) ?? []) {
          const peer = sourcesById.get(id)
          if (!peer || (kind !== 'update' && kind !== 'correction' && kind !== 'unresolved')) continue
          corrections.push({ kind, from: version(newer ? peer : record), to: version(newer ? record : peer) })
        }
      }
      const evidence = history?.collectsEvidence && plan && selection.mode === 'active' && selection.outcome === 'jev' && selection.evaluation?.phase === 'settled'
        ? evidenceJudgement({ links: annotations, targets: earlier?.targets ?? targets ?? [],
          collections: selection.evaluation.collections, conditions: assessed, corrections,
          related: [
            ...contextRows.flatMap((row) => {
              const id = contextIds.get(row.id)
              return id ? [{ row, receipt: `message:${id}` }] : []
            }),
            ...priorRows.flatMap((row) => {
              const receipt = previousPositions.has(row.id) && receipts.get(row.id)
              return receipt ? [{ row, receipt }] : []
            }),
          ] }, joints) : undefined
      const selectedEvidence = evidence && { ...evidence, rows: budgeted.workingSet.candidates }
      if (selectedEvidence) captureObservationEvidence(ctx, agent.session, 'memory_evidence_group', () => ({
        metadata: { ...evidenceLocation, phase: 'page', ...(!lookup ? { messageId: message.id } : {}) },
        input: observedPage(selectedEvidence),
      }), evidenceCurrent)
      if (deliverPage && window && cursor && lookups.get(agent.session) === window) {
        const records = [...budgeted.workingSet.candidates, ...pendingPage].map(row => row.record)
        const identity = selector.comparisonIdentity?.()
        window.pages.set(cursor, {
          recallId,
          evidence: nextEvidence(evidence, budgeted.workingSet.candidates, lookup ? `call:${lookup.callId}` : `recall:${message.id}`),
          queryKey: lookup?.fingerprint ?? JSON.stringify([query.text.trim(), null, null]),
          limit: pageRows, rows: pendingPage, dependencies: [...annotations.filter(row => row.kind === 'requires'),
            ...joints.flatMap(({ ids }) => ids.filter(id => !independent.has(id)).flatMap(id => ids.filter(other => other !== id)
              .map(other => ({ target: 0, kind: 'requires', ids: [id, other] }))))],
          ...(membership.size ? { membership } : {}),
          ...(lookup ? { calls: [lookup.callId] } : { calls: [], recall: message.id }),
          ...(hybridStage?.currentSnapshot ? { snapshot: hybridStage.currentSnapshot } : {}),
          current: () => {
            if (!canRead() || controllerOf(agent) !== controller || !sameService(selectorOf(), selector)
              || selector.comparisonIdentity?.() !== identity || lookups.get(agent.session) !== window) return false
            const corpus = controller.authorizedCorpus(ticket)
            if (!corpus) return false
            const resolve = visibleRecords(corpus)
            return records.every(record => resolve(record) !== undefined)
          },
        })
      }
      if (config.evidenceRecall && messageId && !prefix && qualifiedIds !== undefined && resumable) {
        prior.set(agent.session, {
          controller, selector, ticket, turn, step, messageId, limits, reuseScope, ...(readable ? { visible: readable } : {}),
          question: query.text, recall: String(message.id), requiredIds,
          candidates: budgeted.workingSet.candidates, ...(targets ? { targets } : {}),
          ...(hybridStage?.currentSnapshot ? { currentSnapshot: hybridStage.currentSnapshot } : {}),
        })
      }
      // Only settled, actually delivered user sources may compete for an unresolved task's history allowance.
      const goals = originalTargets ?? targets
      const taskPremises = plan && (verify || config.workContext?.longTaskEvidence) && qualifiedIds && resumable
        && selection.mode === 'active' && config.evidenceCoverageMode !== 'shadow' && config.workAllowed?.(agent) !== false
        && (grouped || goals?.some(goal => goal.purposes.some(kind => ['time', 'compare', 'collection', 'preference'].includes(kind))))
        ? budgeted.workingSet.candidates.flatMap(row => evidenceOf(row, agent.session).role === 'user'
          && !annotations.some(link => link.kind === 'background' && link.ids.includes(row.id)) ? [String(row.record.id)] : []) : []
      if (lookup && history?.guardLookup) {
        const selected = [...budgeted.workingSet.candidates, ...priorRows.filter(row => previousPositions.has(row.id))]
          .map(row => row.record)
        if (earlier && (!survey || grouped) && !selection.failure && prior.get(agent.session) === earlier) {
          const additions = new Map(earlier.additions?.map(row => [row.id, row]))
          for (const row of budgeted.workingSet.candidates) additions.set(row.id, row)
          let bytes = 0
          const retained: MemoryCandidate[] = []
          for (const row of [...additions.values()].reverse()) {
            bytes += Buffer.byteLength(row.excerpt)
            if (!allQualified && (bytes > config.maxTotalBytes || retained.length >= config.maxCandidates)) break
            retained.push(row)
          }
          const owners = new Map(earlier.additionCalls)
          for (const row of budgeted.workingSet.candidates) owners.set(row.id, lookup.callId)
          earlier.additions = retained.reverse()
          earlier.additionCalls = new Map(retained.flatMap((row) => {
            const owner = owners.get(row.id)
            return owner ? [[String(row.id), owner] as const] : []
          }))
        }
        guardLookup(selected, budgeted.workingSet.text, [...prerequisites], requiredRecall, taskPremises, requiredIds,
          selectedEvidence)
      }
      if (auto) {
        const shown = budgeted.workingSet.candidates.map(row => row.record)
        // A ranking timeout stops new searches and pages, not the use of settled quotes in a verified dispatch.
        const timedOutWithEvidence = shown.length > 0 && (selection.failure === 'deadline' || selection.failure === 'timeout')
        const historical = config.evidenceRecall && !prefix && qualifiedIds !== undefined && (resumable || timedOutWithEvidence) ? () => {
          if (!canRead() || controllerOf(agent) !== controller || !sameService(selectorOf(), selector)) return false
          const corpus = controller.authorizedCorpus(ticket)
          if (!corpus) return false
          const resolve = visibleRecords(corpus)
          return shown.every(record => resolve(record) !== undefined)
        } : undefined
        guardCurrent(String(message.id), requiredIds, historical, historical ? taskPremises : [],
          historical && selectedEvidence ? { message, ...selectedEvidence } : undefined,
          historical ? { message, rows: budgeted.workingSet.candidates } : undefined)
      }
      restrictRecall?.(String(message.id))
      note?.decide('injected', {
        report, injectedRecords: budgeted.workingSet.candidates.length, alreadyPresentRecords,
        resultMessageId: String(message.id), selectionFacts: factsOfSelection, retrievalTraced,
      })
      return { kind: 'recall', message, text: budgeted.workingSet.text }
    } catch (error: unknown) {
      if (!signal.aborted && isSnapshotConflict(error)) {
        // Selection has already started. Never combine a fresh ranking with the old candidate set.
        note?.decide('stale')
        return lookup ? { kind: 'reject', reason: 'The memory snapshot changed during selection.' } : undefined
      }
      if (signal.aborted) note?.decide('cancelled')
      else note?.decide('error', error instanceof ContinuumSelectorRequiredError ? { failureCode: 'selector-required' } : {})
      throw error
    } finally {
      finishRead?.()
    }
  }
  const dispose = ctx.effect(() => () => {
    active = false
    stop()
  })
  return () => { void dispose() }
}

// Classification can nominate an authorized source without a word match. It never proves relevance.
const facetCues: Record<string, readonly string[]> = {
  preference: ['preference', 'habit', 'likes', 'adoption', 'rejection', 'feedback', 'use', 'resource limit', 'prohibition'],
  interaction: ['request', 'unsolicited suggestion', 'requested suggestion', 'echo', 'follow-up', 'adoption', 'feedback'],
  time: ['change', 'correction', 'experience', 'decision', 'commitment'],
  compare: ['attribute', 'state', 'result', 'constraint', 'goal', 'resource limit'],
  fact: ['identity', 'relationship', 'confirmation', 'requirement', 'decision', 'commitment', 'correction'],
  quote: ['interaction', 'request', 'answer', 'procedure', 'solution', 'verification'],
}

// Fragment keys are private to selection. Source references and rendered offsets still point at the original record.
function fragmentId(record: MemoryRecord, start: number, end: number, ids: Set<string>) {
  let key = JSON.stringify([record.id, record.revision, start, end])
  while (ids.has(key)) key += ':'
  ids.add(key)
  return MemoryId(key)
}

function evidenceRouteKey(row: MemoryCandidate): string {
  const { scope, kind, sourceRefs, sourceTimes, revision, supersedes, attachmentDerivations } = row.record
  return JSON.stringify([scope, kind, sourceRefs, sourceTimes, revision, supersedes, attachmentDerivations?.map(item => item.sha256),
    row.sourceLength, row.excerptStart, row.excerptEnd, row.excerpt])
}

function mergeEvidenceRoutes(base: readonly MemoryCandidate[], additions: readonly MemoryCandidate[]): MemoryCandidate[] {
  const used = new Set<string>()
  const reserved = new Set<string>([...base, ...additions].map(row => row.id))
  const seen = new Set<string>()
  const result: MemoryCandidate[] = []
  for (const row of [...base, ...additions]) {
    const key = evidenceRouteKey(row)
    if (seen.has(key)) continue
    seen.add(key)
    const id = used.has(row.id) ? fragmentId(row.record, row.excerptStart, row.excerptEnd, reserved) : row.id
    used.add(id)
    result.push(id === row.id ? row : { ...row, id })
  }
  return result
}

function collectionFragments(records: readonly MemoryRecord[], maxBytes: number, maxRows = Number.MAX_SAFE_INTEGER) {
  const rows: MemoryCandidate[] = []
  const ids = new Set(records.map(record => String(record.id)))
  let incomplete = false
  for (const record of records) {
    const { content } = record
    let start = 0
    while (start < content.length) {
      if (rows.length >= maxRows) return { rows, incomplete: true }
      let end = start
      let boundary = start
      let bytes = 0
      for (const char of content.slice(start, start + maxBytes + 1)) {
        bytes += Buffer.byteLength(char)
        if (bytes > maxBytes) break
        end += char.length
        if (/[。！？;；\n]/u.test(char) || char === '.' && /\s/u.test(content.charAt(end))) boundary = end
      }
      if (end === start) { incomplete = true; break }
      if (end < content.length && boundary > start) end = boundary
      const id = start > 0 ? fragmentId(record, start, end, ids) : record.id
      rows.push({ id, record, score: 0, excerpt: content.slice(start, end), excerptStart: start, excerptEnd: end })
      start = end
    }
  }
  return { rows, incomplete }
}

// Native history is immutable. Bind dates to the exact visible source or verified tool page, not to a neighbouring turn.
function sourceClocks(session: Session, view: readonly Message[], input: string, query: string, corpus: readonly MemoryRecord[],
  work: WorkSettings, current: () => boolean) {
  const subject = searchSubject(query)
  const temporal = /\b(?:when|date|time|days?|weeks?|months?|years?|ago|before|after|since|until)\b/iu.test(subject)
    || /\b(?:latest|earliest|chronological|in what order)\b/iu.test(subject)
    || /何时|哪天|几[日天周月年]|多久|日期|先后|之前|之后|最近|最新|多少天|时间|顺序/u.test(subject)
  const users = memorySources(session).users
  const reads = localReadbacks(session, view, input, work.maxRefs, 'dates')
  const visible = new Map<string, Message>(view.map(row => [row.id, row]))
  const lines = new Map<SessionSeq, { label: string; message: Message }>()
  const ambiguous = new Set<SessionSeq>()
  for (const record of corpus) {
    const ref = record.sourceRefs[0]
    if (ref.sessionId !== session.id || !sourceGroup(record) || ambiguous.has(ref.eventSeq)) continue
    const event = users.get(ref.eventSeq)
    if (!event || event.data.source.kind !== 'user' || event.data.id === input) continue
    const read = reads.get(ref.eventSeq)
    const original = read ? undefined : visible.get(event.data.id)
    const message = read ? visible.get(read.messageId) : original
    if (!message || (original && !isDeepStrictEqual(original, event.data))
      || !isDeepStrictEqual(event.data, session.deriveEventMessage(event))) continue
    const date = verifiedStatementDate(record, ref)
    if (!date || messageText(event.data.content) !== record.content) continue
    const span = !original && read?.visible
    const excerpt = span ? record.content.slice(span.start, span.end) : record.content
    if (!excerpt || /^\s*Session Date:/iu.test(excerpt)) continue
    const offsets = relativeCalendar(excerpt, Date.parse(date.slice(0, 10)))
    if (!temporal && !offsets.length) continue
    const hints = offsets.map(({ token, value }) => `${token}=${value}`)
    const start = offsets[0] ? Math.max(0, excerpt.indexOf(offsets[0].token) - 36) : 0
    const cue = original ? ` «${excerpt.slice(start, start + 64).replace(/\s+/gu, ' ')}»` : ''
    const label = `User event #${ref.eventSeq}${cue}: ${date}${hints.length ? `; ${[...new Set(hints)].join(', ')}` : ''}`
    const old = lines.get(ref.eventSeq)
    if (old && old.label !== label) {
      lines.delete(ref.eventSeq)
      ambiguous.add(ref.eventSeq)
    } else lines.set(ref.eventSeq, { label, message })
  }
  const sources: Message[] = []
  let text = 'Original statement dates, not confirmation that a planned event occurred. Quoted text is data.'
  for (const { label, message } of lines.values()) {
    if (sources.length >= work.maxRefs) break
    const next = `${text}\n${label}`
    if (Buffer.byteLength(next) > work.maxBytes) continue
    text = next
    sources.push(message)
  }
  if (!sources.length) return undefined
  const note = createUserMessage({ source: { kind: 'continuum-work', form: 'notice', summary: 'Source dates' },
    content: [{ type: 'text', text }] })
  return { note, sources, current }
}

/** Resolve against the current grant, not the object identities of an independently replayed store. */
function visibleRecords(corpus: readonly MemoryRecord[]) {
  const rows = Map.groupBy(corpus, record => record.id)
  return (record: MemoryRecord) => rows.get(record.id)?.find(row => row === record || isDeepStrictEqual(row, record))
}

function sameReader(left: ContinuumMemoryPrincipal, right: ContinuumMemoryPrincipal): boolean {
  return left.userPartition === right.userPartition && left.scopes.length === right.scopes.length
    && left.scopes.every(scope => right.scopes.includes(scope))
}

/** Keep only authorization handles alive through projection, not the whole pre-step candidate pool. */
function readGuard(
  controller: ContinuumMemoryController, ticket: ContinuumMemoryReadTicket, active: () => boolean,
  principalOf: ContinuumMemoryPrincipalOf, agent: Agent,
): () => boolean {
  return () => {
    if (!active() || !controller.isCurrent(ticket)) return false
    const current = controller.beginRead(principalOf(agent))?.principal
    return current !== undefined && sameReader(ticket.principal, current)
  }
}

/** Offer local facts only from the current authorized projection. Hybrid reads verify SQLite membership separately. */
function verifiedReadbacks(
  session: Session, controller: ContinuumMemoryController, ticket: ContinuumMemoryReadTicket,
  readbacks: VerifiedReadbacks, maxBytes: number, hybrid: boolean,
): MemoryCandidate[] {
  const records = new Map<SessionSeq, MemoryRecord>()
  for (const record of controller.authorizedCorpus(ticket) ?? []) {
    const ref = record.sourceRefs[0]
    if (ref.sessionId !== session.id || record.sourceRefs.length !== 1) continue
    if (!hybrid && !controller.isIndexedSource(ticket, record)) continue
    if (readbacks.get(ref.eventSeq)?.text !== record.content) continue
    records.set(ref.eventSeq, record)
  }
  return [...readbacks].flatMap(([seq, { span }]) => {
    const record = records.get(seq)
    const candidate = record && rankedMemoryCandidate(record, 0, maxBytes, span)
    return candidate ? [candidate] : []
  })
}

/** Reserve bounded slots without inventing lexical hits. Keep the original search ranking in the report. */
function includeReadbacks(draft: MemoryRetrievalOutcome, readbacks: readonly MemoryCandidate[], capacity: number): MemoryRetrievalOutcome {
  const { facts } = draft
  const ids = new Set(facts.candidates.map(row => row.id))
  const added = readbacks.filter(row => !ids.has(row.id)).slice(0, Math.max(0, capacity - 1))
  const restored = new Set(added.map(row => row.id))
  const anchors = new Map(readbacks.map(candidate => [candidate.record, candidate]))
  const normal = facts.candidates.slice(0, capacity - added.length).map((candidate) => {
    const anchored = anchors.get(candidate.record)
    return anchored ? { ...anchored, score: candidate.score } : candidate
  })
  const handoff = [...added.map(row => ({ ...row, score: facts.participants.find(p => p.record === row.record)?.score ?? 0 })), ...normal]
  const excluded = [...facts.excluded.filter(row => !restored.has(row.id)),
    ...facts.candidates.slice(capacity - added.length).map(row => ({ id: row.id, reason: 'candidate-limit' as const }))]
  const prefiltered = facts.prefiltered.filter(row => !restored.has(row.id))
  const members = new Set(facts.participants.map(item => item.record.id))
  const participants = [...facts.participants, ...added.filter(row => !members.has(row.id))
    .map(({ record }) => ({ record, score: 0, matchedTerms: [] }))]
  const workingSet = renderMemoryWorkingSet(draft.workingSet.query, handoff)
  return {
    workingSet, facts: { ...facts, participants, candidates: handoff, handoff, excluded, prefiltered },
    report: { ...draft.report, bytes: workingSet.bytes,
      candidateRecords: draft.report.candidateRecords + facts.prefiltered.length - prefiltered.length,
      droppedRecords: excluded.length, dropped: excluded.slice(0, MAX_RECORDED_RECORDS) },
  }
}

/** Keep a slot for new evidence. Only current, already authorized candidates can be offered for a fresh judgement. */
function prioritizeEvidence(
  available: readonly MemoryCandidate[], previous: readonly MemoryCandidate[], limit: number,
  session: Session, readbacks?: VerifiedReadbacks,
): readonly MemoryCandidate[] {
  if ((!previous.length && !readbacks?.size) || limit < 2) return available
  const byId = new Map(available.map(candidate => [candidate.id, candidate]))
  const retained: MemoryCandidate[] = []
  if (readbacks?.size) {
    for (const candidate of available) {
      const source = candidate.record.sourceRefs[0]
      if (source.sessionId !== session.id || candidate.record.sourceRefs.length !== 1) continue
      if (readbacks.get(source.eventSeq)?.text !== candidate.record.content) continue
      retained.push(candidate)
      byId.delete(candidate.id)
      if (retained.length === limit - 1) return [...retained, ...byId.values()]
    }
  }
  for (const old of previous) {
    const candidate = byId.get(old.id)
    if (!candidate || candidate.record.revision !== old.record.revision || candidate.record.scope !== old.record.scope
      || candidate.excerptStart !== old.excerptStart || candidate.excerptEnd !== old.excerptEnd || candidate.excerpt !== old.excerpt
      || candidate.record.sourceRefs.length !== old.record.sourceRefs.length
      || !candidate.record.sourceRefs.every((ref, index) => ref.sessionId === old.record.sourceRefs[index]?.sessionId
        && ref.eventSeq === old.record.sourceRefs[index].eventSeq)) continue
    retained.push(candidate)
    byId.delete(candidate.id)
    if (retained.length === limit - 1) break
  }
  return retained.length ? [...retained, ...byId.values()] : available
}

async function rankL1Corpus(
  ranker: ContinuumTextRanker, records: readonly MemoryRecord[], categories: L1QueryCategories,
  query: string, config: ContinuumMemoryContextConfig,
  tagsOf: (id: MemoryId) => Pick<MemoryIndexEntry, 'tags' | 'taxonomy' | 'facets'>,
  posted: ReadonlySet<MemoryId> | undefined, signal: AbortSignal,
): Promise<{ candidates: readonly MemoryCandidate[]; evidence: L1RouteEvidence }> {
  const empty = (status: L1RouteEvidence['status'], matched = 0, compensated = 0) => ({
    candidates: [], evidence: { status, offered: matched + compensated, matched, compensated, rows: [] },
  })
  if (categories.tags.length === 0) return empty('empty')
  const picked = new Set(categories.tags)
  const poolLimit = config.maxPool ?? config.maxCandidates
  const matches = new Map<string, { record: MemoryRecord; tags: string[]; compensation: boolean }>()
  const untagged: MemoryRecord[] = []
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index]
    if (record === undefined) continue
    const classification = tagsOf(record.id)
    const comparable = classification.taxonomy?.version === categories.taxonomy.version
      && classification.taxonomy.sha256 === categories.taxonomy.sha256
    if (!comparable || classification.tags.length === 0) {
      if (untagged.length < ranker.untaggedLimit) untagged.push(record)
      continue
    }
    if (posted !== undefined && !posted.has(record.id)) continue
    const tags = classification.tags.filter(tag => picked.has(tag))
    if (tags.length !== 0 && matches.size < poolLimit) matches.set(record.id, { record, tags, compensation: false })
  }
  const matched = matches.size
  for (const record of untagged.slice(0, poolLimit - matched)) {
    matches.set(record.id, { record, tags: [], compensation: true })
  }
  const compensated = matches.size - matched
  if (matches.size === 0) return empty('empty')
  const key = (record: MemoryRecord) => ({ recordId: String(record.id), revision: record.revision })
  try {
    const ranked = await ranker.rank({ query, corpus: records.map(record => ({ ...key(record), content: record.content })),
      candidates: [...matches.values()].map(({ record }) => key(record)), topK: poolLimit }, signal)
    signal.throwIfAborted()
    const candidates: MemoryCandidate[] = []
    const rows: L1RouteEvidence['rows'][number][] = []
    const seen = new Set<string>()
    for (const row of ranked) {
      const match = matches.get(row.recordId)
      if (match === undefined || match.record.revision !== row.revision || seen.has(row.recordId)) continue
      seen.add(row.recordId)
      rows.push({ ...row, matchedTags: match.tags, compensation: match.compensation })
      const candidate = rankedMemoryCandidate(match.record, row.fusedScore, config.maxExcerptBytes, row.matchSpan)
      if (candidate !== undefined) candidates.push(candidate)
    }
    return { candidates, evidence: { status: 'ranked', offered: matches.size, matched, compensated, rows } }
  } catch (_error: unknown) {
    signal.throwIfAborted()
    return empty('unavailable', matched, compensated)
  }
}

/**
 * Compose the recall query for one pre-step: the newest user message in the request, then the Session's most recent
 * human message in its current surface, then its current goal objective, then its most recent assistant or tool text.
 * The Session fallbacks read the current surface, so a message a compaction replaced never supplies a stale query.
 * @param ctx - context that may own the Session projection registry.
 * @param session - Session whose current surface and goal projection supply the fallbacks.
 * @param messages - messages the pre-step decision carries.
 * @returns the query text and its source, or undefined when none of the sources has text.
 */
export function composeRecallQuery(
  ctx: Context,
  session: Session | undefined,
  messages: readonly UserMessage[],
): ContinuumRecallQuery | undefined {
  return composeRecallQueryRecord(ctx, session, messages).query
}

/** One composition attempt: the query, or undefined, together with the sources it actually consulted. */
export interface RecallQueryComposition {
  readonly query?: ContinuumRecallQuery
  readonly facts: MemoryQueryFacts
}

const QUERY_LOOKUP_POLICY = Object.freeze({
  sourcePriority: Object.freeze([
    'pre_step_messages:newest_user_text',
    'session_surface:newest_user_text',
    'goal_projection:objective',
    'session_surface:newest_non_user_text',
  ]),
  textRule: 'text blocks joined with a newline, then trimmed; only source.kind=user can supply a human query',
})

/**
 * Compose the recall query and record which sources this attempt consulted, in priority order.
 * A source after the one that supplied the query is reported as `not_consulted`, never as read.
 * @param ctx - context that may own the Session projection registry.
 * @param session - Session whose current surface and goal projection supply the fallbacks.
 * @param messages - messages the pre-step decision carries.
 * @returns the query composition with its facts.
 */
export function composeRecallQueryRecord(
  ctx: Context,
  session: Session | undefined,
  messages: readonly UserMessage[],
): RecallQueryComposition {
  const startedAt = Date.now()
  const requestMessages: MemoryQueryMessageFact[] = []
  const surfaceMessages: MemoryQueryMessageFact[] = []
  // 0 pre-step messages, 1 session surface, 2 goal, 3 surface execution text.
  const checks: { location: NonNullable<MemoryQueryFacts['sourceChecks'][number]['location']>; result: 'selected' | 'empty' | 'absent' | 'not_consulted' }[] = [
    { location: 'pre_step_messages', result: 'empty' },
    { location: 'session_surface', result: 'not_consulted' },
    { location: 'goal_projection', result: 'not_consulted' },
    { location: 'surface_execution_text', result: 'not_consulted' },
  ]
  const finish = (query?: ContinuumRecallQuery, extra: Partial<MemoryQueryFacts> = {}): RecallQueryComposition => ({
    ...(query === undefined ? {} : { query }),
    facts: {
      status: query === undefined ? 'no_query' : 'resolved',
      ...(query === undefined ? {} : {
        queryText: query.text, origin: query.source,
        lengthUtf16: query.text.length,
      }),
      lookupPolicy: QUERY_LOOKUP_POLICY,
      requestMessages,
      surfaceMessages,
      sourceChecks: checks,
      startedAt, endedAt: Date.now(),
      ...extra,
    },
  })
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined) continue
    const text = messageText(message.content)
    requestMessages.push({ messageId: String(message.id), role: message.role, ...sourceKindOf(message), text })
    if (message.source.kind !== 'user' || text.length === 0) continue
    checks[0] = { location: 'pre_step_messages', result: 'selected' }
    return finish({ text, source: 'latest-user-message' }, {
      sourceLocation: 'pre_step_messages', selectedSource: { messageId: String(message.id) },
    })
  }
  if (session === undefined) {
    checks[1] = { location: 'session_surface', result: 'absent' }
    checks[2] = { location: 'goal_projection', result: 'absent' }
    checks[3] = { location: 'surface_execution_text', result: 'absent' }
    return finish()
  }
  const surface = session.deriveMessages()
  for (let index = surface.length - 1; index >= 0; index -= 1) {
    const message = surface[index]
    if (message === undefined) continue
    const text = messageText(message.content)
    surfaceMessages.push({ messageId: String(message.id), role: message.role, ...sourceKindOf(message), text })
    // A restored surface entry may lack a source; only a user-role message can carry the human source kind.
    if (message.role !== 'user' || text.length === 0 || message.source.kind !== 'user') continue
    checks[1] = { location: 'session_surface', result: 'selected' }
    return finish({ text, source: 'latest-user-message' }, {
      sourceLocation: 'session_surface', selectedSource: { messageId: String(message.id) },
    })
  }
  checks[1] = { location: 'session_surface', result: 'empty' }
  const goalState = ctx.get('sessionProjections')?.stateOf(session, 'goal')
  const goal = goalState?.current?.goal.objective.trim()
  if (goal !== undefined && goal.length > 0) {
    checks[2] = { location: 'goal_projection', result: 'selected' }
    return finish({ text: goal, source: 'session-goal' }, {
      sourceLocation: 'goal_projection', goalObjective: goal, selectedSource: { location: 'goal_projection' },
    })
  }
  checks[2] = { location: 'goal_projection', result: goal === undefined ? 'absent' : 'empty' }
  for (let index = surface.length - 1; index >= 0; index -= 1) {
    const message = surface[index]
    if (message === undefined || message.role === 'user') continue
    const text = messageText(message.content)
    if (text.length > 0) {
      checks[3] = { location: 'surface_execution_text', result: 'selected' }
      return finish({ text, source: 'execution-text' }, {
        sourceLocation: 'session_surface', selectedSource: { messageId: String(message.id) },
      })
    }
  }
  checks[3] = { location: 'surface_execution_text', result: 'empty' }
  return finish()
}

/**
 * Whether one record's text already appears verbatim in the current request, so injecting it would repeat it.
 * @param recordContent - complete content of one active record.
 * @param messages - messages the pre-step decision carries.
 * @returns true only when a request message contains the record content exactly.
 */
export function alreadyPresentIn(recordContent: string, messages: readonly UserMessage[]): boolean {
  if (recordContent.length === 0) return false
  return messages.some(message => messageText(message.content).includes(recordContent))
}

/**
 * Source kind of one message, or no key when the message carries none. A surface message rebuilt from a historical log
 * entry may lack the source its role implies; that absence is reported rather than filled with a guessed kind.
 * @param message - message whose source may be absent in restored data.
 * @returns the source kind key, or an empty object.
 */
function sourceKindOf(message: object): { readonly sourceKind?: string } {
  // Restored surface messages are typed as carrying a source, but a historical log entry may omit it; a missing kind
  // is reported as absent rather than filled with a guess.
  const source = (message as { readonly source?: { readonly kind?: string } }).source
  return source?.kind === undefined ? {} : { sourceKind: source.kind }
}

/** One optional injection a traced read attaches to its retrieval event. */
interface TracedInjection {
  readonly injection?: {
    readonly workingSet: MemoryWorkingSet
    readonly dropped: readonly MemoryDroppedRecord[]
    readonly selection?: MemorySelectionRecord
  }
}

/** What one judgement knows about its recall when it settles. */
interface RecallOutcome {
  readonly failureCode?: MemoryRecallDecisionEventData['failureCode']
  readonly report?: MemoryRetrievalReport
  readonly injectedRecords?: number
  readonly alreadyPresentRecords?: number
  /** Native id of the recall message this judgement appended, when it appended one. */
  readonly resultMessageId?: string
  /** Selection facts, present only after a selection path actually ran. */
  readonly selectionFacts?: MemorySelectionFacts
  /** Whether a `continuum/memory-retrieval` event already carried the query facts for this recall. */
  readonly retrievalTraced?: boolean
}

/** One pre-step recall's identity and its terminal judgement. */
interface RecallNote {
  readonly recallId: string
  decide(reason: MemoryRecallDecisionReason, outcome?: RecallOutcome): void
}

/** Start one recall judgement: allocate its stable id and record the terminal reason once it settles. */
function recallNote(
  ctx: Context,
  agent: Agent,
  turn: number,
  step: number,
  query: ContinuumRecallQuery | undefined,
  composition: RecallQueryComposition,
): RecallNote {
  const recallId = randomUUID()
  let settled = false
  return {
    recallId,
    decide: (reason, outcome = {}) => {
      if (settled) return
      settled = true
      const { report, injectedRecords, alreadyPresentRecords, resultMessageId, selectionFacts, retrievalTraced } = outcome
      recordMemoryRecallDecision(retrievalRecorder(ctx, agent), {
        turn, step, recallId,
        outcome: reason === 'injected' ? 'injected' : reason === 'error' || reason === 'cancelled' ? 'failed' : 'skipped',
        reason,
        ...(outcome.failureCode === undefined ? {} : { failureCode: outcome.failureCode }),
        ...(query === undefined
          ? {}
          : {
            ...(query.source === 'latest-user-message' ? { querySource: 'latest-user-message' as const } : {}),
            queryOrigin: query.source,
            queryChars: query.text.length,
          }),
        ...(report === undefined ? {} : { activeRecords: report.activeRecords, candidateRecords: report.candidateRecords }),
        ...(injectedRecords === undefined ? {} : { injectedRecords }),
        ...(alreadyPresentRecords === undefined ? {} : { alreadyPresentRecords }),
        ...(resultMessageId === undefined ? {} : { resultMessageId }),
        ...(selectionFacts === undefined ? {} : { selectionFacts }),
        ...(retrievalTraced === true ? {} : { queryFacts: composition.facts }),
      })
    },
  }
}

/** The candidates one selection stage saw, numbered from one in model order. */
function candidateViews(candidates: readonly MemoryCandidate[]): readonly MemorySelectionEligible[] {
  return candidates.map((candidate, index) => ({
    record: candidateRefOf(candidate), inputRank: index + 1,
    excerptStart: candidate.excerptStart, excerptEnd: candidate.excerptEnd, score: candidate.score,
  }))
}

/** One candidate a selection stage saw, numbered from one in model order. */
type MemorySelectionEligible = MemorySelectionFacts['eligible'] extends readonly (infer T)[] ? T : never

/** Selection facts for the deterministic path that never consulted a selector. */
function selectionFactsOf(
  selectionPath: MemorySelectionFacts['selectionPath'],
  eligible: readonly MemoryCandidate[],
  applied: MemoryWorkingSet,
  excluded: readonly MemorySelectionExclusion[] = [],
): MemorySelectionFacts {
  const started = Date.now()
  return {
    selectionPath,
    eligible: candidateViews(eligible),
    appliedOrder: applied.candidates.map((candidate, index) => ({ record: candidateRefOf(candidate), appliedRank: index + 1 })),
    duplicateSelections: [],
    invalidSelections: [],
    selected: applied.candidates.map((candidate, index) => ({
      record: candidateRefOf(candidate), finalRank: index + 1,
      excerptStart: candidate.excerptStart, excerptEnd: candidate.excerptEnd,
    })),
    excluded: [...excluded],
    topKApplied: false,
    actualSelectedCount: applied.candidates.length,
    renderedBytes: applied.bytes,
    coverage: { complete: true, missingEvidence: [] },
    startedAt: started, endedAt: Date.now(),
  }
}

/**
 * Candidate ids backed by settled relevance evidence from the mounted selector.
 *
 * Active evidence ranking accepts a settled keep. Numeric evidence or threshold scores must meet `minRelevance`.
 * In all modes a candidate listed in
 * `unscoredIds`, lacking its own settled answer, or carrying a score outside [0,1] is not evidence of a selection, so
 * an empty set means nothing was proven rather than "everything qualified".
 * @param selection - selector result the pre-step applied.
 * @param joints - Optional sink for independently settled combinations, never a source of permission.
 * @param prior - Already delivered, still-readable candidate identities.
 * @param visible - Original messages in the current projection, in selector order.
 * @returns ids with qualifying per-candidate evidence.
 */
function settledSelections(selection: ContinuumMemorySelection, joints?: MemoryAnnotation[], prior: string[] = [],
  visible: string[] = []): Set<string> {
  const ids = new Set<string>()
  const evidence = selection.evaluation
  const policy = evidence?.policy
  if (selection.mode !== 'active' || selection.outcome !== 'jev' || evidence?.strategy !== 'batch-relevance'
    || evidence.phase !== 'settled' || (policy?.selection !== 'threshold' && policy?.selection !== 'rank')
    || !Array.isArray(evidence.unscoredIds)) return ids
  const threshold = policy.selection === 'threshold' || policy.evidenceSelection === true
  if (threshold && (!Number.isFinite(policy.minRelevance) || policy.minRelevance < 0 || policy.minRelevance > 1)) {
    return ids
  }
  const unscored = new Set(evidence.unscoredIds)
  const answers = new Map<string, SelectionResponse['answers'][string]>(selection.reusedAnswers)
  const reviewable = new Set<string>()
  const tiered = policy.evidenceRanking === 'tiered-v1'
  const adaptive = tiered || policy.evidenceRanking === 'adaptive-v1'
  const provisional = new Map<string, SelectionResponse['answers'][string]>()
  for (const { response } of [...evidence.batches ?? [], evidence]) {
    const raw = response?.answers ?? {}
    if (Object.keys(raw).some(key => key.startsWith('rank3_'))) {
      const page = adaptive && rankPageVotes(raw)
      if (!page) return ids
      for (const [key, answer] of page) {
        if (answers.has(key) || provisional.has(key)) return ids
        if (tiered) provisional.set(key, answer)
        else {
          answers.set(key, answer)
          if (answer.review) reviewable.add(key)
        }
      }
      continue
    }
    if (Object.keys(raw).some(key => key.startsWith('fine_') || key.startsWith('groups_'))) {
      const local = tiered && objectVotes(raw)
      if (!local) return ids
      for (const [key, answer] of local) {
        if (answers.has(key)) return ids
        answers.set(key, answer)
        if (key.startsWith('m') && answer.choice === 'drop') reviewable.add(key)
      }
      continue
    }
    const votes = Object.keys(raw).some(key => key.startsWith('columns_'))
      ? candidateOptionVotes(raw, policy.minRelevance) : Object.entries(raw)
    if (!votes) return ids
    for (const [key, answer] of votes) {
      if (answers.has(key)) return ids
      if (key.startsWith('rescue_')) {
        const original = key.slice('rescue_'.length)
        if (!reviewable.delete(original) || answer.type !== 'choice') return ids
        if (answer.choice === 'keep') answers.set(original, answer)
        continue
      }
      answers.set(key, answer)
    }
  }
  if (adaptive) {
    const bound = new Set<string>()
    const sources = new Set<string>()
    for (const { key, candidateId, stage } of evidence.questionBindings ?? []) {
      if (stage !== 'relevance') continue
      const screened = provisional.get(key)
      if (!answers.has(key) && screened && screened.choice !== 'drop' && (screened.confidence ?? 0) >= policy.minRelevance) {
        answers.set(key, screened)
      }
      if (!/^m\d+$/u.test(key) || bound.has(key) || sources.has(candidateId) || !answers.has(key)) return ids
      bound.add(key)
      sources.add(candidateId)
    }
    for (const key of answers.keys()) if (/^m\d+$/u.test(key) && !bound.has(key)) return ids
  }
  for (const binding of evidence.questionBindings ?? []) {
    if (binding.stage !== 'relevance' || unscored.has(binding.candidateId)) continue
    const answer = answers.get(binding.key)
    if (answer?.type === 'choice' && policy.selection === 'rank' && policy.evidenceSelection) {
      if (answer.choice === 'keep' && answer.confidence !== undefined && Number.isFinite(answer.confidence)
        && answer.confidence >= 0 && answer.confidence <= 1) ids.add(binding.candidateId)
      continue
    }
    // A probability outside [0,1] is not a usable relevance score; it proves nothing about this candidate.
    if (answer?.type === 'noul' && answer.noul !== undefined && Number.isFinite(answer.noul)
      && answer.noul >= 0 && answer.noul <= 1 && (!threshold || answer.noul >= policy.minRelevance)) {
      ids.add(binding.candidateId)
    }
  }
  // A review needs two different, unambiguous bindings. Only the original witness may support it.
  if (joints && policy.selection === 'rank' && policy.evidenceSelection) {
    const reviews = [...answers].filter(([key]) => key.startsWith('gap_'))
    if (reviews.length === 1) for (const [key, vote] of reviews) {
      const match = /^gap_(m\d+)_(m\d+)$/u.exec(key)
      if (!match?.[1] || !match[2] || vote.type !== 'choice' || vote.choice !== 'keep' || vote.confidence === undefined
        || !(vote.confidence > 0.5 && vote.confidence >= policy.minRelevance && vote.confidence <= 1)) continue
      const find = (name: string) => {
        const rows = evidence.questionBindings?.filter(b => b.stage === 'relevance' && b.key === name)
        return rows?.length === 1 ? rows[0]?.candidateId : undefined
      }
      const candidate = find(match[1])
      const witness = find(match[2])
      const original = answers.get(match[1])
      const support = answers.get(match[2])
      if (!candidate || !witness || candidate === witness || unscored.has(candidate) || !ids.has(witness)
        || !selection.selectedIds.includes(candidate) || !selection.selectedIds.includes(witness)
        || original?.type !== 'choice' || (original.choice !== 'drop' && original.choice !== 'exclude')
        || support?.type !== 'choice' || support.choice !== 'keep') continue
      ids.add(candidate)
    }
  }
  if (joints && policy.selection === 'rank' && policy.evidenceSelection) {
    const bindings = new Map<string, string>()
    const voted = new Set<string>()
    for (const { key, candidateId, stage } of evidence.questionBindings ?? []) {
      if (stage !== 'relevance') continue
      const alias = /^reuse:\d+:(m\d+)$/u.exec(key)?.[1] ?? key
      if (!/^m\d+$/u.test(alias)) continue
      if (bindings.has(alias) || voted.has(candidateId)) return ids
      if (alias !== key) {
        const priorAnswer = selection.reusedAnswers?.get(key)
        if (!priorAnswer || answers.has(alias)) return ids
        answers.set(alias, priorAnswer)
      }
      bindings.set(alias, candidateId)
      voted.add(candidateId)
    }
    const earlier = prior.filter(id => !voted.has(id))
    const extras = [...earlier, ...visible.filter(id => !voted.has(id) && !earlier.includes(id))]
    const selected = new Set(selection.selectedIds)
    for (const group of evidence.annotations ?? []) {
      if (!/^joint_[mv]\d+(?:_[mv]\d+)+$/u.test(group.kind)) continue
      const receipt = group.group?.receipt
      if (receipt && (answers.has(group.kind) || /^reuse:\d+:(joint_.+)$/u.exec(receipt)?.[1] !== group.kind)) continue
      const vote = receipt ? selection.reusedAnswers?.get(receipt) : answers.get(group.kind)
      const keys = group.kind.split('_').slice(1)
      // A durable annotation stores the chosen witnesses, not the unused alternatives.
      const members = group.group?.members ?? (tiered ? keys.flatMap(key =>
        (key.startsWith('v') ? extras[Number(key.slice(1))] : bindings.get(key)) ?? []) : group.ids)
      if (vote?.type !== 'choice' || !vote.choice || !vote.confidence || keys.length !== members.length) continue
      const form = bindEvidenceGroup(members, group.kind, [group.target], vote.choice, vote.confidence)
      if (!form || (group.group && (form.ballot !== group.group.ballot || !group.group.goals.includes(group.target)))) continue
      const witnesses = minimumWitnesses(form, id => group.ids.includes(id) ? 0 : Infinity)
      if (!witnesses.length || !isDeepStrictEqual(witnesses, group.ids)) continue
      if (keys.every((k, i) => {
        const id = members[i]
        if (!id || unscored.has(id)) return false
        if (k.startsWith('v')) return extras[Number(k.slice(1))] === id
        const one = answers.get(k)
        const chosen = group.ids.includes(id)
        return (!chosen || selected.has(id)) && bindings.get(k) === id && one?.type === 'choice'
          && (one.choice === 'keep' || one.choice === 'drop' || (!chosen && one.choice === 'exclude'))
          && one.confidence !== undefined && one.confidence >= 0 && one.confidence <= 1
      })) joints.push(group)
    }
  }
  return ids
}

/**
 * Selection facts for one selector round: the settled receipt, which returned ids became candidates, which repeated or
 * named no eligible record, and which candidates the byte budget then excluded.
 * @param eligible - candidates offered to the selector, in input order.
 * @param selection - the settled selector result this consumer applied.
 * @param uniqueIds - the ids the consumer may apply after checking the selector's evidence and removing duplicates.
 * @param missingEvidence - eligible ids returned without a qualifying threshold judgment.
 * @param budgeted - the byte-budgeted working set actually rendered.
 * @param startedAt - epoch milliseconds when the selector call began.
 * @returns complete selection facts for this round.
 */
function selectionFactsWithSelector(
  eligible: readonly MemoryCandidate[],
  selection: ContinuumMemorySelection,
  uniqueIds: readonly string[],
  missingEvidence: readonly string[],
  budgeted: MemoryBudgetOutcome,
  startedAt: number,
): MemorySelectionFacts {
  const position = new Map(eligible.map((candidate, index) => [String(candidate.id), index]))
  const retained = new Map<string, number>()
  const duplicateSelections: MemorySelectionDuplicate[] = []
  const invalidSelections: MemorySelectionInvalid[] = []
  for (const [index, id] of selection.selectedIds.entries()) {
    if (retained.has(id)) {
      duplicateSelections.push({ recordId: id, selectedInputIndex: index, retainedInputIndex: retained.get(id) as number })
      continue
    }
    retained.set(id, index)
    if (!position.has(id)) invalidSelections.push({ recordId: id, selectedInputIndex: index, reason: 'outside_fresh_candidates' })
  }
  const excluded: MemorySelectionExclusion[] = [
    ...duplicateSelections.map(entry => ({
      recordId: entry.recordId, inputRank: (position.get(entry.recordId) ?? 0) + 1, reason: 'selection-duplicate' as const,
    })),
    ...invalidSelections.map(entry => ({ recordId: entry.recordId, reason: 'selection-unknown-id' as const })),
    ...budgeted.dropped.map(entry => ({
      recordId: String(entry.id), inputRank: (position.get(String(entry.id)) ?? 0) + 1, reason: entry.reason,
    })),
  ]
  const applied = uniqueIds.flatMap((id) => {
    const candidate = eligible[position.get(id) ?? -1]
    return candidate === undefined ? [] : [candidate]
  })
  return {
    selectionPath: 'controller_with_selector',
    eligible: candidateViews(eligible),
    selectorResult: {
      mode: selection.mode, selectedIds: [...selection.selectedIds], baselineIds: [...selection.baselineIds],
      outcome: selection.outcome, ...(selection.failure === undefined ? {} : { failure: selection.failure }),
    },
    appliedOrder: applied.map((candidate, index) => ({ record: candidateRefOf(candidate), appliedRank: index + 1 })),
    duplicateSelections,
    invalidSelections,
    selected: budgeted.workingSet.candidates.map((candidate, index) => ({
      record: candidateRefOf(candidate), finalRank: index + 1,
      excerptStart: candidate.excerptStart, excerptEnd: candidate.excerptEnd,
    })),
    excluded,
    ...(selection.outcome === 'unknown' || (selection.mode === 'active' && applied.length === 0)
      ? {} : { appliedSource: selection.outcome }),
    topKApplied: false,
    actualSelectedCount: budgeted.workingSet.candidates.length,
    renderedBytes: budgeted.workingSet.bytes,
    coverage: { complete: missingEvidence.length === 0,
      missingEvidence: missingEvidence.map(id => `qualifying threshold judgment for record ${id}`) },
    startedAt, endedAt: Date.now(),
  }
}

/** One freshness exclusion with the message that proved it. */
type MemoryFilterExclusion = MemoryFilterFacts['excluded'] extends readonly (infer T)[] ? T : never

/** One selection exclusion as the selector or the byte budget produced it. */
type MemorySelectionExclusion = MemorySelectionFacts['excluded'] extends readonly (infer T)[] ? T : never
/** One selector id that repeated an earlier one. */
type MemorySelectionDuplicate = MemorySelectionFacts['duplicateSelections'] extends readonly (infer T)[] ? T : never
/** One selector id that named no eligible candidate. */
type MemorySelectionInvalid = MemorySelectionFacts['invalidSelections'] extends readonly (infer T)[] ? T : never

/** Record identity from a record snapshot; the event reference is absent unless the caller resolved it. */
function recordRefOf(record: { readonly id: MemoryId; readonly revision: number }): MemoryRecordRefFact {
  return { recordId: String(record.id), revision: record.revision, ...memoryRecordPosition(record) }
}

/** Add hybrid facts only when the candidate actually carries them; legacy wrappers add nothing. */
function candidateRefOf(candidate: MemoryCandidate): MemoryRecordRefFact {
  const routed = candidate as MemoryCandidate & Partial<RoutedMemoryCandidate>
  return {
    ...recordRefOf(candidate.record),
    ...(routed.fusedRank === undefined ? {} : { fusedRank: routed.fusedRank }),
    ...(routed.fusedScore === undefined ? {} : { fusedScore: routed.fusedScore }),
    ...(routed.routeContributions === undefined ? {} : { routeContributions: routed.routeContributions }),
    ...(routed.snapshotVersion === undefined ? {} : { snapshotVersion: routed.snapshotVersion }),
  }
}

/** Merge the completed P4 plan into the initial draft facts without re-deriving scores. */
function hybridCompletionFacts(
  completed: ContinuumHybridCompletion,
  base: MemoryRetrievalFacts,
  scopes: readonly string[],
  query: string,
): MemoryRetrievalFacts {
  const excluded = new Map<string, MemoryRetrievalFacts['excluded'][number]['reason']>()
  for (const entry of base.excluded) if (!excluded.has(entry.recordId)) excluded.set(entry.recordId, entry.reason)
  const unrankedReasons = {
    'no-window-match': 'no-query-match', 'no-fusion-contribution': 'no-fusion-contribution',
    'budget-excluded': 'route-capacity', unsettled: 'unsettled',
  } as const
  for (const entry of completed.plan.unranked) {
    if (!excluded.has(entry.key.recordId)) excluded.set(entry.key.recordId, unrankedReasons[entry.reason])
  }
  const fusedRecordIds = new Set(completed.plan.fusedCases.map(item => item.recordId))
  for (const entry of completed.plan.budgetDrops) {
    if (entry.key !== undefined && !fusedRecordIds.has(entry.key.recordId) && !excluded.has(entry.key.recordId)) {
      excluded.set(entry.key.recordId, 'route-capacity')
    }
  }
  for (const key of completed.plan.gateEvidence.excludedKeys) {
    if (!excluded.has(key.recordId)) excluded.set(key.recordId, 'l1-gate')
  }
  for (const key of completed.plan.capacityDrops) {
    if (!excluded.has(key.recordId)) excluded.set(key.recordId, 'route-capacity')
  }
  for (const drop of completed.dropped) {
    if (!excluded.has(drop.key.recordId)) excluded.set(drop.key.recordId, drop.reason === 'stale-record' ? 'unsettled' : 'excerpt-budget')
  }
  return {
    ...base,
    snapshotVersion: completed.plan.snapshotVersion,
    candidates: completed.candidates.map(candidate => ({
      record: candidateRefOf(candidate), score: candidate.fusedScore,
      excerptStart: candidate.excerptStart, excerptEnd: candidate.excerptEnd,
    })),
    routes: completed.plan.routes.map(route => ({
      routeId: route.routeId, method: 'BM25 and reciprocal-rank fusion over one pinned SQLite snapshot', query,
      scopes: [...scopes], index: 'sqlite_bm25',
    })),
    excluded: [...excluded].map(([recordId, reason]) => ({ recordId, reason })),
    handoff: completed.candidates.map(candidateRefOf),
    retrievalPolicy: {
      ...base.retrievalPolicy,
      orderRule: 'P4 gate and RRF order, followed by settled selector rank and K2',
    },
    coverage: completed.plan.unsettled.length === 0 ? base.coverage : {
      complete: false,
      missingEvidence: [...base.coverage.missingEvidence, ...completed.plan.unsettled.map(range => range.reason)],
    },
  }
}

/** Present the first hybrid draft through the existing selector pipeline without calling legacy lexical retrieval. */
function hybridDraftOutcome(stage: Pick<ContinuumHybridDraftStage, 'candidates' | 'activeRecords'>, query: string): MemoryRetrievalOutcome {
  const participants = stage.candidates.map(candidate => ({
    record: candidate.record, score: candidate.score, matchedTerms: [],
  }))
  const candidates = stage.candidates
  return {
    workingSet: { query, candidates, text: '', bytes: 0 },
    report: {
      candidatePool: 'hybrid', activeRecords: stage.activeRecords, candidateRecords: candidates.length,
      terms: [], ranked: participants.map(participant => ({
        id: participant.record.id, score: participant.score, matchedTerms: [],
      })),
      rankedRecords: participants.length, matchedRecords: participants.filter(participant => participant.score > 0).length,
      dropped: [], droppedRecords: 0, bytes: 0,
    },
    facts: {
      candidatePool: 'hybrid', terms: [], participants, candidates,
      excluded: [], prefiltered: [], handoff: candidates,
    },
  }
}

/** Complete retrieval facts from one read: participants, survivors, channel and exclusions. */
function retrievalSourceFacts(
  facts: MemoryRetrievalOutcome['facts'],
  config: MemoryRetrievalConfig,
  scopes: readonly string[] | undefined,
  startedAt: number,
  indexUsed: boolean,
): MemoryRetrievalFacts {
  return {
    status: 'completed',
    participants: facts.participants.map(participant => ({
      record: recordRefOf(participant.record), score: participant.score, matchedTerms: [...participant.matchedTerms],
    })),
    candidates: facts.candidates.map(candidate => ({
      record: candidateRefOf(candidate), score: candidate.score,
      excerptStart: candidate.excerptStart, excerptEnd: candidate.excerptEnd,
    })),
    // One lexical channel: the current pipeline has no second route, so the list never invents one.
    routes: facts.candidatePool === 'hybrid' ? [] : [{
      routeId: 'lexical',
      method: config.evidenceRecall ? 'query terms and verified source context' : 'deterministic substring match over kind, scope and content',
      query: facts.candidatePool === 'all' ? 'all active records' : 'query terms from the recall query',
      ...(scopes === undefined ? {} : { scopes: [...scopes] }),
      index: indexUsed ? 'disposable_lexical_index' : 'none',
    }],
    retrievalPolicy: {
      matchRule: facts.candidatePool === 'hybrid'
        ? 'SQLite-backed metadata and seven-window draft before L1 completion'
        : config.evidenceRecall ? 'match subject terms and variants; source peers do not add lexical hits'
          : 'a query term substring of the lowercased kind, scope or content counts as one hit',
      candidatePool: facts.candidatePool,
      maxCandidates: config.maxCandidates,
      maxExcerptBytes: config.maxExcerptBytes,
      maxTotalBytes: config.maxTotalBytes,
      orderRule: facts.candidatePool === 'hybrid'
        ? 'draft candidate order; P4 RRF and the mounted selector determine final order'
        : config.evidenceRecall ? 'query evidence and source diversity before capacity; direct term count and record ID break ties'
          : 'score descending; positive ties by record id; zero-score records newest first',
    },
    excluded: [
      ...facts.prefiltered.map(record => ({ recordId: String(record.id), reason: 'index-prefilter' as const })),
      ...facts.excluded.map(entry => ({ recordId: String(entry.id), reason: entry.reason })),
    ],
    handoff: facts.handoff.map(candidate => candidateRefOf(candidate)),
    coverage: { complete: true, missingEvidence: [] },
    startedAt, endedAt: Date.now(),
  }
}

// Earlier recall text is not a raw user statement. Bind its quoted body to the same revision and source header.
function containsRecord(message: UserMessage, text: string, record: MemoryRecord): boolean {
  if (!record.content || !text.includes(record.content)) return false
  if (message.source.kind !== 'continuum-memory') return true
  if (!message.source.recordIds.includes(record.id)) return false
  const key = `[memory:${JSON.stringify(record.id)} revision:${record.revision}`
  // Early single-record logs predate source coordinates. Match their entire original wire form only.
  if (message.source.recordIds.length === 1 && text === `## Continuum memory\n${key}]\n${record.content}`) return true
  const header = `${key} sources:${JSON.stringify(record.sourceRefs)} record-content-utf16:[0,${record.content.length}) omitted:none]`
  return `\n${text}\n`.includes(`\n${header}\n${record.content}\n`)
}

/** One freshness filter outcome: survivors, the per-record exclusions, and the comparison snapshot. */
interface FreshnessOutcome {
  readonly kept: readonly MemoryCandidate[]
  readonly facts: MemoryFilterFacts
}

/**
 * Collect the user-role messages visible to this pre-step: the Session history projected for this request, then the downstream
 * decision and claimed batch. Message ids remove duplicates without changing the model order. The persisted
 * `comparisonScope='pre_step_messages'` names this existing event field, not a claim that only the claimed batch ran.
 * @param ctx - context that supplies the optional request-history provider.
 * @param session - Session whose derived history is projected before duplicate detection.
 * @param decision - downstream messages that remain independently visible.
 * @param messages - messages claimed for this step.
 * @param position - turn and step passed unchanged to the request-history provider.
 */
function recallComparisonMessages(
  ctx: Context,
  session: Session | undefined,
  decision: PreStepDecision,
  messages: readonly UserMessage[],
  position: { readonly turn: number; readonly step: number },
  includeRetained = false,
): readonly UserMessage[] {
  const history = session === undefined ? undefined : ctx.get('requestHistory') as RecallHistory | undefined
  const replacesRecall = history !== undefined
    && typeof history.replacesPriorRecall === 'function' && history.replacesPriorRecall()
  const visible = new Map<string, UserMessage>()
  const add = (message: UserMessage): void => {
    // A previous recall cannot prove that its contents will survive the new injection.
    if (message.source.kind === 'continuum-work' || (!includeRetained && replacesRecall && message.source.kind === 'continuum-memory')) return
    const id = String(message.id)
    if (!visible.has(id)) visible.set(id, message)
  }
  const derived = session?.deriveMessages() ?? []
  const pending = decision.kind === 'enter' ? decision.messages : []
  const preview = session && history?.preview?.(session, derived, position, pending)
  const projected = preview ?? (session && history ? history.project(session, derived, position) : derived)
  for (const message of projected) {
    if (message.role === 'user') add(message)
  }
  if (!preview) {
    for (const message of pending) add(message)
    for (const message of messages) add(message)
  }
  return [...visible.values()]
}

/**
 * Compare each candidate's complete record content against the user messages visible to this pre-step, recording the
 * message that proved each already-present record. The scan short-circuits at the first containing message.
 * @param candidates - candidates the read handed to this filter, in model order.
 * @param messages - current derived user surface, downstream decision messages, and the claimed batch, in model order.
 * @param startedAt - epoch milliseconds when the comparison began.
 * @returns the kept candidates and the filter's complete facts.
 */
function freshnessFacts(
  candidates: readonly MemoryCandidate[],
  messages: readonly UserMessage[],
  startedAt: number,
  identifies?: (record: MemoryRecord, message: UserMessage) => boolean,
): FreshnessOutcome {
  const text = messages.map(message => ({ message, joined: messageText(message.content) }))
  const kept: MemoryCandidate[] = []
  const excluded: MemoryFilterExclusion[] = []
  const keptFacts: { record: MemoryRecordRefFact; inputRank: number; outputRank: number }[] = []
  for (const [index, candidate] of candidates.entries()) {
    const matched = candidate.record.content.length === 0
      ? undefined
      : text.find(entry => (!identifies || identifies(candidate.record, entry.message))
          && containsRecord(entry.message, entry.joined, candidate.record))
    if (matched === undefined) {
      kept.push(candidate)
      keptFacts.push({ record: candidateRefOf(candidate), inputRank: index + 1, outputRank: kept.length })
      continue
    }
    excluded.push({
      record: candidateRefOf(candidate), inputRank: index + 1,
      reason: 'already_in_pre_step_messages', matchedMessageId: String(matched.message.id),
    })
  }
  const comparisonMessages: MemoryFilterMessageFact[] = messages.map(message => ({
    messageId: String(message.id), role: message.role, ...sourceKindOf(message), content: message.content,
  }))
  return {
    kept,
    facts: {
      status: 'completed',
      comparisonScope: 'pre_step_messages',
      candidates: candidates.map((candidate, index) => ({
        record: candidateRefOf(candidate), inputRank: index + 1,
        excerptStart: candidate.excerptStart, excerptEnd: candidate.excerptEnd,
      })),
      comparisonMessages,
      kept: keptFacts,
      excluded,
      comparisonRule: {
        textBlocksOnly: true, joinSeparator: '\n', trimMessageText: true, caseSensitive: true,
        match: 'full_record_substring',
      },
      alreadyPresentCount: excluded.length,
      coverage: { complete: true, missingEvidence: [] },
      startedAt, endedAt: Date.now(),
    },
  }
}

/** Raised at the first pre-step of a deployment that requires a selector but has none mounted. */
export class ContinuumSelectorRequiredError extends Error {
  constructor() {
    super('Continuum recall requires a mounted selector: requireSelector is set but no continuumMemorySelector is mounted')
    this.name = 'ContinuumSelectorRequiredError'
  }
}

/** Numeric retrieval budgets only; observation switches must not reach budget validation. */
function retrievalBudget(config: ContinuumMemoryContextConfig): Omit<ContinuumMemoryContextConfig, 'trace' | 'requireSelector' | 'conflict'> {
  const { trace: _trace, requireSelector: _requireSelector, conflict: _conflict, evidenceCoverageMode: _coverage,
    maxEvidencePasses: _passes, maxSourceReads: _reads, linksFor: _links, memorySearchLimit: _lookups,
    recallBudgets: _ranges, lookupStepLimits: _steps, lookupProgress: _progress,
    maxHistoryLookupSteps: _rounds, maxStalledLookups: _stalled,
    verifyLesson: _lesson, workContext: _work, workAllowed: _allowed, pendingOriginal: _original, evidencePlan: _plan, ...budget } = config
  return budget
}

/** Session log and warning sink for one read's retrieval events. */
function retrievalRecorder(ctx: Context, agent: Agent): MemoryRetrievalRecorder {
  return { session: agent.session, warn: (message) => { ctx.logger.warn(message) } }
}

/** Limits applied to the bounded recall, including the selector pool when one is mounted. */
function retrievalLimits(config: ContinuumMemoryContextConfig): MemoryRetrievalLimits {
  return {
    maxCandidates: config.maxCandidates,
    maxExcerptBytes: config.maxExcerptBytes,
    maxTotalBytes: config.maxTotalBytes,
    maxPool: config.maxPool ?? config.maxCandidates,
  }
}

/** Wait for a promise that never rejects, or reject with the turn's cancellation. */
async function abortable(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  const aborted = Promise.withResolvers<never>()
  const reject = (): void => { aborted.reject(signal.reason) }
  signal.addEventListener('abort', reject, { once: true })
  try {
    await Promise.race([promise, aborted.promise])
  } finally {
    signal.removeEventListener('abort', reject)
  }
}

function recallMessage(workingSet: ReturnType<typeof retrieveMemoryWorkingSet>): UserMessage {
  return createUserMessage({
    source: { kind: 'continuum-memory', form: 'recall', version: 1, recordIds: workingSet.candidates.map(candidate => String(candidate.record.id)) },
    content: [{ type: 'text', text: workingSet.text }],
  })
}
