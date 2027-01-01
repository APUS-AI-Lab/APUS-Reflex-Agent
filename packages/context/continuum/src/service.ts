import { isDeepStrictEqual } from 'node:util'
import { AsyncLocalStorage } from 'node:async_hooks'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { Context, Service, type Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-compaction'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { SessionSeq, SessionId, SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import z from '@deepseek-ai/schemastery'
import {
  ContinuumMemoryController, resolveContinuumMemorySwitch, type ContinuumMemoryReadTicket,
  type ContinuumMemorySwitch, type MemoryIndexObservation,
} from './policy.ts'
import {
  appendMemoryIndexEvent, appendMemoryIndexQueuedEvent, appendMemoryRecordEvent,
  appendMemoryWriteCandidatesEvent, appendMemoryWriteDecision,
  appendMemoryWriteResultEvent, executionSourceScan, foldMemoryRecordEvents, memorySourceText, readMemorySourceEvents,
  type MemoryAttemptResultFact, type MemoryCandidateResultFact, type MemoryIndexEventData, type MemoryWriteCandidateFact,
  type MemoryRecordRefFact, type MemoryTaxonomyIdentity, type MemoryWriteCandidatesEventData, type MemoryWriteDecisionEventData,
  type MemoryWriteExclusionFact,
  type MemoryWriteOrigin, type MemoryWriteResultEventData, type MemoryWriteTriggerRef, type MemoryWriteWindowFact,
} from './persistence.ts'
import {
  MemoryId as createMemoryId, MemoryRecordStore,
  type MemoryId, type MemoryRecord, type MemorySourceRef, type MemorySourceTime, type NewMemoryRecord,
} from './records.ts'
import {
  installContinuumMemoryControllerContext,
  type ContinuumAdmissionCandidate,
  type ContinuumExecutionCandidate,
  type ContinuumAdmittedMemory,
  type ContinuumMemoryContextConfig, type RecallProposal,
} from './context.ts'
import { MemoryAccess, type MemoryGrants, classifyStatement, memoryDomain, memoryPublication, sessionOnly, type MemoryPublication } from './sharing.ts'
import { ContinuumRequestHistory } from './request-history.ts'
import { resolveRecallBudgets, workProjection } from './work-context.ts'
import { WorkChain, type WorkChainView } from './work-chain.ts'
import { WorkJournal } from './work-persistence.ts'
import { matchTask, relateWork } from './work-selection.ts'
import { mergeEarlierWork, summarizeStep } from './work-summary.ts'
import type { VerifyFusion } from './work-integration.ts'
import { historyDisabled } from './round-history.ts'
import type { Assignment, Confirmation, WorkRelation } from './work-memory.ts'
import { indexedBody } from './memory-index.ts'
import { installLookupBudget, LookupProgress } from './lookup-budget.ts'
import { isIndexableSourceEvent, memorySources, observeMemorySource } from './memory-sources.ts'
import { appendReusedReplayEvidence as rebindReplayEvidence, type ReusedReplayEvidenceCounts } from './replay-reuse.ts'
import { assistantQuestionSeq, canReadAssistantExcerpt, executionRecordContent, MAX_EXECUTION_RECORD_CHARS } from './source-excerpt.ts'
import { rankedMemoryCandidate, retrieveMemoryWorkingSet, type MemoryCandidate, type MemoryCandidatePool } from './retrieval.ts'
import { compareAndSettle, comparisonOptions, comparisonStatement, makePairs, writeAlternatives, type ComparisonStatement } from './conflict.ts'
import { captureObservationEvidence } from './observation-evidence.ts'
import { observedJournal, observeRecall, scopeRefs, type RecallObservation } from './store-observation.ts'
import { ConflictWrites } from './conflict-writes.ts'
import { openConflictStore, type ConflictStore } from './conflict-store.ts'
import { MAX_RERANK_CANDIDATES, buildHybridDraft, completeHybridRecall, isSnapshotConflict, preferHybridPeer, toMemoryCandidates } from './recall-routes.ts'
import type { HybridRecallPlan, HybridRecallRequest, RoutedCandidateDrop, RoutedMemoryCandidate } from './recall-routes.ts'
import { metadataRequest } from './metadata-routes.ts'
import { sameService } from './service-identity.ts'
import { ContinuumL1Index, type ContinuumHybridTextRanker, type ContinuumTextRanker, type L1QueryCategories, type L1RouteEvidence } from './l1.ts'
import { SessionIndexPool, type IndexLease, type IndexPoolLimits } from './index-pool.ts'
import { Bm25StoreError, type Bm25JournalMode } from './bm25-schema.ts'
import { freezeHistoryIndex, openHistoryIndex, type HistoryMount } from './history-snapshot.ts'
import { ContinuumMemoryIndexStore, readBm25AlgorithmVersions, type Bm25Snapshot, type Bm25StoredSource, type Bm25WriteResult } from './bm25-store.ts'
import type {
  DocumentContribution, HybridDraft, HybridRankingLimits, IndexWrite, L1GateEvidence, MemoryTagProjection, RankedRouteRow, RecordKey,
} from './bm25-types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Session-backed Continuum memory service and explicit lifecycle API. */
    continuumMemory: ContinuumMemoryService
  }
}

/** Profile settings accepted by direct service consumers before Loader normalization. */
export interface ContinuumConfig extends ContinuumMemoryContextConfig {
  /** Offer source-bound references after final memory selection, off unless explicitly enabled. */
  readonly evidenceUse?: boolean | undefined
  readonly enabled: boolean
  readonly mode: 'off' | 'shadow' | 'active'
  readonly scopes: string[]
  /** Isolate each Session or share classified statements within a trusted single-user profile. */
  readonly sharing?: 'legacy' | 'session' | 'scoped' | undefined
  readonly accessPolicy?: MemoryGrants['accessPolicy']
  readonly projectGrant?: string | undefined
  readonly taskGrant?: string | undefined
  readonly sharedGrant?: string | undefined
  readonly evidenceRecall?: boolean | undefined
  /** Maximum history lookup steps in the first answer after an isolated replay. */
  readonly maxHistoryLookupSteps?: number
  /** End lookup after consecutive steps without new history text or a classified memory contribution. */
  readonly maxStalledLookups?: number
  /** Opt in to bounded local alternatives; one write still prepares at most one comparison. */
  readonly conflict?: ContinuumMemoryContextConfig['conflict'] & {
    readonly writeFallback?: boolean
    readonly maxWriteAlternatives?: number
    readonly minSharedRareTerms?: number
    readonly maxRareFraction?: number
  } | undefined
  /**
   * `explicit` admits only caller-created records. `user-message` admits every committed human message.
   * `compaction` indexes the human messages a compaction checkpoint replaces, as selected and tagged by the mounted
   * Reflex admitter; without that admitter it neither indexes nor recalls, so the Session behaves as without Continuum.
   */
  readonly admission?: ContinuumAdmissionMode
  /**
   * `off` records no execution facts. `verified` offers the assistant and tool text each closed step produced to the
   * mounted admitter's `judgeExecution`, which decides what becomes a record; without that method nothing is written.
   */
  readonly executionAdmission?: ContinuumExecutionAdmissionMode
  /** Explicit session-local grant to retain and index entire closed-step texts before semantic admission. */
  readonly fullTextSources?: readonly ('assistant' | 'tool')[]
  readonly candidatePool?: MemoryCandidatePool
  readonly maxPool?: number
  /** Trusted deployment identity shared by every Session in one BM25 corpus; required by `hybrid`. */
  readonly userPartition?: string | undefined
  /** Deployment-owned SQLite file for the derived hybrid index; required by `hybrid`. */
  readonly indexPath?: string | undefined
  /** Opt in to separate SQLite files for isolated sessions. Shared scopes keep the original user index. */
  readonly sessionIndexPool?: IndexPoolLimits | undefined
  /** Read-only recovery manifest and its expected digest; both must be supplied together. */
  readonly recoveryManifestPath?: string | undefined
  readonly recoveryManifestSha256?: string | undefined
  /** Independent target file for a verified rebuild; never the current or source file. */
  readonly recoveryIndexPath?: string | undefined
  readonly journalMode?: Bm25JournalMode
  readonly busyTimeoutMs?: number
  /** Target milliseconds per SQLite write transaction; a document and its adjacent tags stay together. */
  readonly writeSliceMs?: number
  readonly maxWriteBatch?: number
  readonly maxPendingWrites?: number
  readonly maxQueryTermsPerStatement?: number
  readonly queryCacheEntries?: number
  /** Maximum fused candidates sent to Jev (K1); defaults to 8. */
  readonly maxRerankCandidates?: number
  readonly routeAbove?: number
  readonly rrfK?: number
  readonly bm25K1?: number
  readonly bm25B?: number
  readonly maxPostingRows?: number
  readonly maxSourceSpansPerTerm?: number
  readonly protectLexicalRecall?: boolean
  /** Legacy profile field. The route capacity and output reservation determine available history space. */
  readonly historyRetainTokens?: number | undefined
  /** Maximum concurrent online or replay judgements per Agent; index commits remain ordered. */
  readonly historyReplayConcurrency?: number
  /** Byte allowance for overlapping online source text or encoded fresh replay turns. Zero disables overlap. */
  readonly historyReplayOverlapBytes?: number
  /** Record retrieval audit events; the schema supplies `false` when omitted. */
  readonly trace?: boolean
}

/** Which human messages become memory records without an explicit caller. */
export type ContinuumAdmissionMode = 'explicit' | 'user-message' | 'compaction'

/** Whether closed steps offer their executed facts to the admitter for verification. */
export type ContinuumExecutionAdmissionMode = 'off' | 'verified'

type ContinuumResolvedConfig = Omit<ContinuumConfig, 'enabled' | 'mode'> & {
  readonly enabled: Volatile<boolean>
  readonly mode: Volatile<'off' | 'shadow' | 'active'>
}

interface MemoryProjection {
  readonly controller: ContinuumMemoryController
  readonly store: MemoryRecordStore
  /** L1 index tags by record ID, derived from `continuum/memory-index` events. */
  readonly tags: ContinuumL1Index
}

interface OpenStep {
  readonly turn: number
  readonly step: number
  readonly seq: number
  readonly signal: AbortSignal
}

/** First hybrid recall stage and the exact request that must complete against the same snapshot. */
export interface ContinuumHybridDraftStage {
  readonly draft: HybridDraft
  /** One immutable allowance for both retrieval stages. */
  readonly maxExcerptBytes?: number
  readonly request: HybridRecallRequest
  /** Ensure this exact SQLite generation is still usable after a local supplement. */
  readonly currentSnapshot?: () => Promise<boolean>
  readonly verifiedSources?: (records: readonly MemoryRecord[]) => Promise<ReadonlySet<MemoryRecord>>
  readonly candidates: readonly MemoryCandidate[]
  readonly activeRecords: number
  readonly tags: readonly MemoryTagProjection[]
}

/** Completed nine-route recall ready for the mounted relevance selector. */
export interface ContinuumHybridCompletion {
  readonly plan: HybridRecallPlan
  /** Same-session category matches and related replies with verified SQLite sources. */
  readonly alternatives?: readonly MemoryRecord[]
  /** Only records with their own matching classification, never an unclassified reply. */
  readonly categoryMatches?: readonly MemoryRecord[]
  readonly candidates: readonly RoutedMemoryCandidate[]
  readonly dropped: readonly RoutedCandidateDrop[]
  readonly evidence: L1RouteEvidence
  readonly gateEvidence: L1GateEvidence
  readonly candidateKeys: readonly RecordKey[]
  readonly active: boolean
}

/** Exact record readback, or the reason no authorized revision could be verified. */
export interface ContinuumRecordResolution {
  readonly key: RecordKey
  readonly record?: MemoryRecord
  readonly unresolved?: 'missing-source' | 'source-unavailable' | 'revision-mismatch'
}

interface WindowIndex {
  readonly writeId: string
  labels?: MemoryIndexEventData
  count?: number
  preparation?: {
    readonly result: Promise<DocumentContribution>
    readonly current: () => boolean
    readonly release: () => void
  }
}

/** Identifies the historical source range owned by one SDK replay. */
export interface ReplayAdmissionScope {
  /** Optional request ceiling shared by both kinds of judgement, including during recovery. */
  readonly concurrency?: number
  /** Require every judgement to come from rebound evidence; never call a historical admitter for a miss. */
  readonly settledReuse?: true
  readonly replayId: string
  /** The replay intent's sequence; history starts strictly after it. */
  readonly afterSeq: SessionSeq
}

interface ReplayJudgement {
  readonly writeId: string
  readonly sourceScan: ReturnType<typeof scanExecutionWindow>
  originals?: Map<number, MemoryCreateAttempt>
  judge?: () => Promise<readonly ContinuumAdmittedMemory[]>
  candidatesPublished?: boolean
  readonly recoveryEvents?: readonly SessionEvent[]
  readonly recoveryWrites?: ReturnType<typeof replayWriteEvidence>
}

interface ReplayStep extends ReplayJudgement {
  readonly opened: OpenStep
  readonly stepEndSeq: number
  readonly candidates: readonly ContinuumExecutionCandidate[]
}

const summaryLimits = {
  maxCalls: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).required(),
  maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).required(),
  timeoutMs: z.number().step(1).min(1).max(2147483647).required(),
}

/** Typed schema fields reusable by profile providers with their own defaults. */
export const ContinuumConfigFields = {
  enabled: z.boolean().default(false).volatile(),
  mode: z.union([z.const('off'), z.const('shadow'), z.const('active')]).default('off').volatile(),
  scopes: z.array(z.string()).default([]),
  sharing: z.union([z.const('legacy'), z.const('session'), z.const('scoped')]).default('legacy'),
  accessPolicy: z.union([z.const(undefined), z.object({
    version: z.string().min(1).required(), expiresAt: z.number().step(1).min(1).required(),
    index: z.boolean().default(false), recall: z.boolean().default(false),
    readback: z.boolean().default(false), sendToJev: z.boolean().default(false),
  })]),
  projectGrant: z.string().min(1),
  taskGrant: z.string().min(1),
  sharedGrant: z.string().min(1),
  evidenceRecall: z.boolean().default(false),
  evidenceUse: z.union([z.const(undefined), z.boolean()]),
  evidencePlan: z.union([z.const(undefined), z.object({
    mode: z.union([z.const('off'), z.const('shadow'), z.const('active')]).default('off'),
    groupedEvidence: z.union([z.const(undefined), z.boolean()]),
    disabledEnhancements: z.union([z.const(undefined), z.array(z.union([
      z.const('historyGroups'), z.const('recallGroups'), z.const('directory'), z.const('relations'),
      z.const('profiles'), z.const('conditions'), z.const('reuse'), z.const('calendar'),
    ]))]),
    verifyPremises: z.union([z.const(undefined), z.boolean()]),
    supplementalCues: z.union([z.const(undefined), z.boolean()]),
    scanRefs: z.union([z.const(undefined), z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER)]),
    maxRetainedRefs: z.union([z.const(undefined), z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER)]),
    pageRows: z.union([z.const(undefined), z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER)]),
    pointBudget: z.union([z.const(undefined), z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER)]),
  })]),
  maxHistoryLookupSteps: z.number().step(1).min(1).default(16),
  maxStalledLookups: z.number().step(1).min(1).default(3),
  evidenceCoverageMode: z.union([z.const('off'), z.const('shadow'), z.const('active')]).default('off'),
  maxEvidencePasses: z.number().step(1).min(1).max(2).default(2),
  maxSourceReads: z.number().step(1).min(0).default(4),
  admission: z.union([z.const('explicit'), z.const('user-message'), z.const('compaction')]).default('explicit'),
  /** Execution-fact admission; `off` writes no judgement and no record. */
  fullTextSources: z.array(z.union([z.const('assistant'), z.const('tool')])).default([]),
  executionAdmission: z.union([z.const('off'), z.const('verified')]).default('off'),
  candidatePool: z.union([z.const('lexical'), z.const('all'), z.const('hybrid')]).default('lexical'),
  /** Refuse recall without the selector required by this deployment. */
  requireSelector: z.boolean().default(false),
  conflict: z.object({
    presentation: z.boolean().default(false),
    queryMode: z.union([z.const('off'), z.const('shadow'), z.const('active')]).default('off'),
    writeMode: z.union([z.const('off'), z.const('shadow'), z.const('active')]).default('off'),
    singleWriter: z.boolean().default(false),
    isolatedHistory: z.boolean().default(false),
    calibrationVersion: z.string().min(1),
    minChoiceConfidence: z.number().min(0).max(1),
    noBelow: z.number().min(0).max(1),
    yesAbove: z.number().min(0).max(1),
    writeFallback: z.boolean().default(false),
    maxWriteAlternatives: z.number().step(1).min(1).max(16).default(2),
    minSharedRareTerms: z.number().step(1).min(1).default(2),
    maxRareFraction: z.number().min(0).max(1).default(0.01),
    maxQueryPairs: z.number().step(1).min(1).max(16).default(3),
    maxPendingComparisons: z.number().step(1).min(1).default(32),
    writeConcurrency: z.number().step(1).min(1).default(1),
    comparisonTimeoutMs: z.number().step(1).min(1).max(2 ** 31 - 1).default(1000),
  }).default({ presentation: false, queryMode: 'off', writeMode: 'off', singleWriter: false, isolatedHistory: false, comparisonTimeoutMs: 1000,
    writeFallback: false, maxWriteAlternatives: 2, minSharedRareTerms: 2, maxRareFraction: 0.01,
    maxQueryPairs: 3, maxPendingComparisons: 32, writeConcurrency: 1 }),
  maxCandidates: z.number().step(1).min(1).default(8),
  maxExcerptBytes: z.number().step(1).min(1).default(2048),
  maxTotalBytes: z.number().step(1).min(1).default(8192),
  maxPool: z.number().step(1).min(1).default(8),
  /** Trusted user mapping and derived-index location; hybrid rejects either omission at service load. */
  userPartition: z.string().min(1),
  indexPath: z.string().min(1),
  sessionIndexPool: z.union([z.const(undefined), z.object({
    maxOpen: z.number().step(1).min(1).max(1024).required(),
    maxReaders: z.number().step(1).min(1).max(1024).required(),
    maxWriters: z.number().step(1).min(1).max(1024).required(),
  })]),
  recoveryManifestPath: z.union([z.string().min(1), z.const(undefined)]),
  recoveryManifestSha256: z.union([z.string().pattern(/^[0-9a-f]{64}$/u), z.const(undefined)]),
  recoveryIndexPath: z.union([z.string().min(1), z.const(undefined)]),
  journalMode: z.union([z.const('wal'), z.const('delete'), z.const('truncate'), z.const('persist')]).default('wal'),
  busyTimeoutMs: z.number().step(1).min(0).default(5_000),
  writeSliceMs: z.number().step(1).min(1).default(8),
  maxWriteBatch: z.number().step(1).min(1).default(1),
  maxPendingWrites: z.number().step(1).min(1).default(256),
  maxQueryTermsPerStatement: z.number().step(1).min(8).default(500),
  queryCacheEntries: z.number().step(1).min(1).default(256),
  maxRerankCandidates: z.number().step(1).min(1).max(MAX_RERANK_CANDIDATES).default(8),
  routeAbove: z.number().step(1).min(0).default(16),
  rrfK: z.number().step(1).min(0).default(60),
  bm25K1: z.number().min(0).default(1.2),
  bm25B: z.number().min(0).max(1).default(0.75),
  maxPostingRows: z.number().step(1).min(1).default(1_000),
  maxSourceSpansPerTerm: z.number().step(1).min(1).default(8),
  protectLexicalRecall: z.boolean().default(false),
  /** Bounded work references; disabled unless explicitly configured. */
  workContext: z.union([z.const(undefined), z.object({
    mode: z.union([z.const('off'), z.const('shadow'), z.const('active')]).default('off'),
    maxRefs: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).required(),
    maxBytes: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).required(),
    maxAgeMs: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).required(),
    advice: z.boolean().default(false),
    longTaskEvidence: z.union([z.const(undefined), z.boolean()]),
    turnMemory: z.union([z.const(undefined), z.object({
      mode: z.union([z.const('off'), z.const('shadow'), z.const('active')]).default('off'),
      revisitAfterSteps: z.union([z.const(undefined), z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER)]),
      recentTurnCount: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(5),
      matchTasks: z.boolean().default(false),
      summary: z.union([z.const(undefined), z.object({
        ...summaryLimits,
        maxCalls: z.union([summaryLimits.maxCalls, z.const('unlimited')]).required(),
        stepsPerCall: z.union([z.const(undefined), z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER)]),
      })]),
      merge: z.union([z.const(undefined), z.object(summaryLimits)]),
      root: z.string().min(1).required(),
    })]),
    recallBudgetRanges: z.union([z.const(undefined), z.const(true), z.dict(z.object({
      min: z.number().step(1).min(1).required(),
      base: z.union([z.const(undefined), z.number().step(1).min(1)]),
      max: z.number().step(1).min(1).required(),
    }))]),
    historyRetainRange: z.union([z.const(undefined), z.object({
      min: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).required(),
      max: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).required(),
    })]),
  })]),
  historyRetainTokens: z.union([z.const(undefined), z.number().step(1).min(1)]),
  /** Bounded parallelism for online and replay judgements; index commits stay in source order. */
  historyReplayConcurrency: z.number().step(1).min(1).default(4),
  historyReplayOverlapBytes: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(128 * 1024),
  /** Record retrieval audit events; configurable independently of the feature switch, never a numeric budget. */
  trace: z.boolean().default(false),
}

/** Schemastery validation for {@link ContinuumConfig}. */
export const ContinuumConfig = z.object(ContinuumConfigFields)

const RecoveryManifestSchema = z.object({
  schemaVersion: z.const(1),
  userPartition: z.string().min(1),
  algorithmVersion: z.string().min(1),
  unicodeVersion: z.string().min(1),
  regexVersion: z.string().min(1),
  sessions: z.array(z.object({
    sessionId: z.string().min(1),
    scopes: z.array(z.string().min(1)).min(1),
    logPath: z.string().min(1),
    sourceSha256: z.string().pattern(/^[0-9a-f]{64}$/u),
    throughEventSeq: z.number().step(1).min(0),
    rootSessionId: z.union([z.string().min(1), z.const(undefined)]),
    caseId: z.union([z.string().min(1), z.const(undefined)]),
  })).min(1),
})

/** Coverage of one bounded historical classification preparation call. */
export interface ContinuumTaxonomyPreparation {
  readonly taxonomy: MemoryTaxonomyIdentity
  readonly eligible: number
  readonly alreadyComplete: number
  readonly completed: number
  readonly missingSource: number
  readonly failed: number
  readonly pending: number
}

/** Public service seam used by profile consumers and tests. */
export type LessonVerifier = (input: {
  readonly agent: Agent
  readonly record: MemoryRecord
  readonly query: string
  readonly signal: AbortSignal
}) => {
  readonly id: MemoryId
  readonly revision: number
  readonly approval: string
  readonly validation: string
  readonly check: string
  readonly current: () => boolean
} | undefined

/** Trusted host decisions. A generated suggestion never becomes an authorization. */
export interface WorkAuthority {
  /** Certify a proposed presentation against all original items. No authority means no substitution. */
  verifyIntegration?: VerifyFusion
  /** @param input - The authorized human statement before the first dispatch.
   * @returns An explicit local task and its permitted links, or no host binding.
   */
  assign?(input: { agent: Agent; turn: number; text: string }): Assignment | undefined
  /** @param input - A closed step for which the host can verify native outcomes.
   * @returns Confirmed results with their source basis, not a prediction.
   */
  verify?(input: { agent: Agent; turn: number; step: number; taskId: string }): Confirmation | undefined
}

/** Access the active Session's source-backed memory. */
export interface ContinuumMemoryService {
  /** Track new evidence in completed lookups without changing the replay budget.
   * @returns A per-turn observer for tool names and already visible results. It retains only fingerprints.
   */
  createLookupObserver?(): (name: string, result: Pick<import('@deepseek-ai/dsh-llm').ToolResultMessage, 'content' | 'isError'>) => boolean
  /** @param authority - Exclusive trusted owner of task directives and verified outcomes.
   * @returns A disposer that revokes future updates.
   */
  registerWorkAuthority?(authority: WorkAuthority): () => void
  /** Inspect a detached, owner-bound Session work chain.
   * @param agent - Live owner of the requested Session.
   * @returns No view when the feature or its read grant is unavailable.
   */
  workChainSnapshot?(agent: Agent): WorkChainView | undefined
  /** Register the host's read-only verifier for reviewed lessons, never a model-generated approval.
   * @param verifier - Checks identity, applicability, approval and successful remediation for the current scope.
   * @returns A disposer that revokes the registration and any pending advice.
   */
  registerLessonVerifier?(verifier: LessonVerifier): () => void
  /**
   * Return the current switch decision for this profile.
   * @returns The effective feature switch decision.
   */
  state(): ReturnType<ContinuumMemoryController['state']>
  /**
   * Get the controller associated with one Agent, restoring it from Session events once.
   * @param agent - Agent whose Session owns the memory projection.
   * @returns The controller for the Agent's memory projection.
   */
  controller(agent: Agent): ContinuumMemoryController
  /**
   * Settle missing memory admission for recorded history before its current query.
   * @param agent - Agent whose Session contains the recorded turns.
   * @param scope - owner and lower sequence boundary of a resumable replay, if present.
   * @param write - optional native source writer; live admission is deferred while it appends replay sources.
   * @param signal - caller cancellation for the current replay, not the Agent's live queue.
   * @param nextWindow - optional second fresh source window within the SDK pair budget.
   * @returns a promise that settles after replay admissions have settled.
   */
  admitReplayedHistory(agent: Agent, scope?: ReplayAdmissionScope, write?: () => Promise<void>, signal?: AbortSignal,
    nextWindow?: () => Promise<void>): Promise<void>
  /** Rebind verified settled evidence without copying old lexical confirmations or invoking an admitter.
   * @param agent - Agent whose independent Session receives the rebound facts.
   * @param input - Verified old source prefix and its old-to-new native sequence mapping.
   * @returns Counts of current write, record, classification and candidate-result events.
   */
  appendReusedReplayEvidence(agent: Agent, input: {
    readonly sourceSessionId: SessionId
    readonly sourceEvents: readonly SessionEvent[]
    readonly sourceSeqs: readonly (readonly [SessionSeq, SessionSeq])[]
  }): ReusedReplayEvidenceCounts
  /** Measure the source-byte budget for paired fresh replay windows.
   * @returns The maximum combined encoded source bytes in two fresh windows, or zero to admit one at a time.
   */
  replayIndexOverlapBytes?(): number
  /** Publish one synchronous fresh turn and release its decision slots before its ordered index commit.
   * @param agent - Owner of the isolated replay.
   * @param scope - Source boundary and this turn's share of the session quota.
   * @param write - Appends the complete turn before returning its promise.
   * @param signal - Replay lifetime shared with the SDK.
   * @returns An index barrier and a one-shot readback for a transient gap after other turns settle.
   */
  admitReplayWindow(agent: Agent, scope: ReplayAdmissionScope, write: () => Promise<void>, signal: AbortSignal):
  Promise<{ indexed: Promise<void>; recheck?: () => Promise<boolean> }>
  /** Check whether the current mode and admitter support concurrent replay admission.
   * @returns Whether the service can publish and admit a fresh replay turn.
   */
  supportsReplayTurnAdmission?(): boolean
  /** Read the current shared upper bound for a replay with an explicit concurrency request.
   * @returns The admission limit, or undefined when either judgement path is unavailable.
   */
  replayAdmissionLimit?(): number | undefined
  /** Report provider batching separately from the caller's slot count.
   * @returns Same-role records per admission slot, independent of the request's concurrency ceiling.
   */
  replayBatchSize?(): number
  /**
   * Admit and persist one source-backed record in the Agent's Session.
   * @param agent - Agent whose Session receives the record event.
   * @param record - Source-backed record to admit.
   * @param publication - Optional host-confirmed classification, restricted to the configured audience.
   * @returns The created immutable record. Hybrid indexing is queued; use `whenSettled()` to await its terminal outcome.
   */
  create(agent: Agent, record: NewMemoryRecord, publication?: MemoryPublication): MemoryRecord
  /**
   * Supersede and persist one record correction.
   * @param agent - Agent whose Session receives the correction event.
   * @param id - Existing record identifier.
   * @param expectedRevision - Revision observed by the caller.
   * @param replacement - Source-backed successor record.
   * @returns The created successor record.
   */
  supersede(agent: Agent, id: MemoryId, expectedRevision: number, replacement: NewMemoryRecord): MemoryRecord
  /**
   * Deactivate and persist one record.
   * @param agent - Agent whose Session receives the deactivation event.
   * @param id - Existing record identifier.
   * @param expectedRevision - Revision observed by the caller.
   * @returns The deactivated immutable record.
   */
  deactivate(agent: Agent, id: MemoryId, expectedRevision: number): MemoryRecord
  /**
   * Wait for this Agent's queued admissions and hybrid index writes, without a cross-Session barrier.
   * @param agent - Agent whose queue to drain.
   * @returns a promise that settles when the Agent's current admissions have settled.
   */
  whenSettled(agent: Agent): Promise<void>
  /** Check replayed documents and tag projections independently after draining the writer.
   * @param agent - Owning replay agent.
   * @param events - Read-back events of that replay's Session.
   * @param signal - Cancellation of the original replay.
   * @returns Whether all required projections exist and whether the caller must flush fresh confirmations.
   */
  reconcileReplayIndexes?(
    agent: Agent, events: readonly SessionEvent[], signal: AbortSignal,
  ): Promise<{ complete: boolean; changed: boolean }>
  /**
   * Resolve exact hybrid record revisions from their durable source Sessions.
   * @param agent - requesting Agent whose configured user and scopes authorize the read.
   * @param keys - at most `maxPool` record identities selected by the current query.
   * @param signal - cancellation for source Session reads.
   * @returns one result per input key; unresolved results never substitute another revision.
   */
  resolveRecordKeys(agent: Agent, keys: readonly RecordKey[], signal: AbortSignal): Promise<readonly ContinuumRecordResolution[]>
  /** Build the metadata and seven-window draft from one pinned SQLite snapshot.
   * @param agent - Agent whose Session owns the recall.
   * @param ticket - Current read authorization for the requesting principal and scopes.
   * @param query - Text used to retrieve matching records.
   * @param turn - Turn requesting the draft.
   * @param step - Step within that turn.
   * @param signal - Cancellation for this recall.
   * @param readbacks - Optional candidates to recheck against the source and index snapshot.
   * @param maxExcerptBytes - Optional step allowance, bounded by the installed profile.
   * @returns A draft for category selection, or undefined if no authorized draft is available.
   */
  beginHybridRecall(agent: Agent, ticket: ContinuumMemoryReadTicket, query: string, turn: number, step: number,
    signal: AbortSignal, readbacks?: readonly MemoryCandidate[], maxExcerptBytes?: number): Promise<ContinuumHybridDraftStage | undefined>
  /** Filter and combine candidates from the draft, then project exact excerpts.
   * @param agent - Agent whose Session and readable scopes must still match the draft.
   * @param stage - Draft and request captured by beginHybridRecall.
   * @param categories - Settled L1 categories, if classification ran.
   * @param signal - Cancellation for this recall.
   * @returns Bounded candidates, route evidence and the selection plan for the same draft.
   */
  completeHybridRecall(agent: Agent, stage: ContinuumHybridDraftStage, categories: L1QueryCategories | undefined,
    signal: AbortSignal): Promise<ContinuumHybridCompletion>
  /** Record bounded hybrid route facts separately from the Session log.
   * @param agent - Agent that performed the recall.
   * @param input - Recall ID, snapshot version and serialized route facts.
   */
  recordHybridRecall(agent: Agent, input: {
    readonly recallId: string
    readonly snapshotVersion: number
    readonly payloadJson: string
    readonly observation?: RecallObservation
  }): Promise<void>
  /** Prepare a secondary classification without activating it or changing the source record.
   * @param agent - Agent whose Session owns the records and classifications.
   * @param maxRecords - Maximum original messages to judge in this call.
   * @param signal - Cancellation for preparation and its provider requests.
   * @returns Coverage of current in-scope records, including missing source or incomplete classifications.
   */
  prepareTaxonomy(agent: Agent, maxRecords: number, signal: AbortSignal): Promise<ContinuumTaxonomyPreparation>
}

/** Validate cross-field hybrid obligations that the field schemas cannot express independently. */
function assertHybridConfiguration(config: ContinuumConfig | ContinuumResolvedConfig): void {
  const pool = config.sessionIndexPool
  if (pool && (config.candidatePool !== 'hybrid' || config.indexPath === ':memory:' || config.recoveryIndexPath === ':memory:'
    || ![pool.maxOpen, pool.maxReaders, pool.maxWriters].every(n => Number.isSafeInteger(n) && n >= 1 && n <= 1024)
    || pool.maxReaders > pool.maxOpen || pool.maxWriters > pool.maxOpen)) {
    throw new TypeError('sessionIndexPool requires a file-backed hybrid index and reader and writer limits within maxOpen')
  }
  if (config.candidatePool !== 'hybrid') return
  if (config.userPartition === undefined || config.userPartition.length === 0 || config.userPartition.trim() !== config.userPartition) {
    throw new TypeError('candidatePool hybrid requires a nonblank, trimmed userPartition from the deployment')
  }
  if (config.indexPath === undefined || config.indexPath.length === 0 || config.indexPath.trim() !== config.indexPath) {
    throw new TypeError('candidatePool hybrid requires a nonblank, trimmed indexPath from the deployment')
  }
  const recoveryFields = [config.recoveryManifestPath, config.recoveryManifestSha256, config.recoveryIndexPath]
  if (recoveryFields.some(value => value !== undefined) && recoveryFields.some(value => value === undefined)) {
    throw new TypeError('recoveryManifestPath, recoveryManifestSha256 and recoveryIndexPath must be configured together')
  }
  if (config.recoveryIndexPath !== undefined && config.recoveryIndexPath === config.indexPath) {
    throw new TypeError('recoveryIndexPath must name an independent file, not the current index')
  }
  const k1 = config.maxRerankCandidates ?? 8
  if (!Number.isSafeInteger(k1) || k1 < 1 || k1 > MAX_RERANK_CANDIDATES) {
    throw new RangeError(`maxRerankCandidates must be between 1 and ${MAX_RERANK_CANDIDATES}`)
  }
  if (config.maxCandidates > k1) throw new RangeError('maxCandidates must not exceed maxRerankCandidates')
  const maxPool = config.maxPool ?? config.maxCandidates
  if (k1 > maxPool) throw new RangeError('maxRerankCandidates must not exceed maxPool')
  if (config.bm25K1 !== undefined && config.bm25K1 <= 0) throw new RangeError('bm25K1 must be positive')
}

/** Whether the optional ranker also implements the three hybrid worker operations. */
/** Compare a recovered snapshot with direct source traversal, not with the writer's own summary. */
function expectRecoveredRecords(
  actual: Bm25Snapshot,
  documents: ReadonlyMap<string, MemoryRecord>,
  corpus: ReadonlyMap<string, readonly [number, number]>,
  postings: ReadonlyMap<string, { readonly tf: number; readonly spans: readonly unknown[] }>,
): void {
  const actualDocuments = actual.documents.map(row => JSON.stringify([row.key.recordId, row.key.revision])).sort()
  const expectedDocuments = [...documents.keys()].sort()
  if (JSON.stringify(actualDocuments) !== JSON.stringify(expectedDocuments)) {
    throw new Bm25StoreError('recovered record identities do not match the manifest sources', 'corrupt')
  }
  for (const [key, expected] of corpus) {
    const row = actual.corpus.find(item => `${item.scope}:${item.order}` === key)
    if (row === undefined || row.documentCount !== expected[0] || row.totalLength !== expected[1]) {
      throw new Bm25StoreError(`recovered corpus mismatch at ${key}`, 'corrupt')
    }
  }
  for (const row of actual.corpus) {
    if ((row.documentCount !== 0 || row.totalLength !== 0) && !corpus.has(`${row.scope}:${row.order}`)) {
      throw new Bm25StoreError('recovered corpus contains an undeclared scope', 'corrupt')
    }
  }
  const actualPostings = new Map(actual.postings.map(row => [JSON.stringify([
    row.key.recordId, row.key.revision, row.order, row.term,
  ]), { tf: row.tf, spans: row.spans }]))
  if (actualPostings.size !== postings.size) throw new Bm25StoreError('recovered posting count differs from source traversal', 'corrupt')
  for (const [key, expected] of postings) {
    const actualRow = actualPostings.get(key)
    if (actualRow === undefined || actualRow.tf !== expected.tf
      || JSON.stringify(actualRow.spans) !== JSON.stringify(expected.spans)) {
      throw new Bm25StoreError('recovered posting content differs from source traversal', 'corrupt')
    }
  }
}

function isHybridRanker(ranker: ContinuumTextRanker | undefined): ranker is ContinuumHybridTextRanker {
  return ranker !== undefined && 'indexDocument' in ranker && typeof ranker.indexDocument === 'function'
    && 'rankStored' in ranker && typeof ranker.rankStored === 'function' && 'fuse' in ranker && typeof ranker.fuse === 'function'
}

function isCancelled(signal: AbortSignal): boolean {
  return signal.aborted
}

/** Verify derivation references and text without upgrading old availability into a current read claim. */
function attachmentEvidenceMatches(record: MemoryRecord, users: ReadonlyMap<SessionId, ReadonlyMap<SessionSeq, SessionEvent<'user/message'>>>): boolean {
  for (const evidence of record.attachmentDerivations ?? []) {
    if (!record.content.includes(evidence.text)) return false
    const source = users.get(evidence.source.sessionId)?.get(evidence.source.eventSeq)
    if (source === undefined) return false
    const file = source.data.content.find(block => block.type === 'file' && block.attachment.attachmentId === evidence.attachmentId)
    if (file?.type !== 'file' || file.attachment.bytes !== evidence.bytes) return false
  }
  return true
}

/**
 * Session-backed Continuum profile service. It owns one projection per Agent,
 * restores that projection from the Agent Session, and installs the explicit
 * same-step consumer when the profile switch resolves to a usable state.
 * Committed live config changes and Jev removal invalidate pending reads;
 * Agent and service disposal invalidate and release their controllers.
 */
export default class ContinuumMemory extends Service implements ContinuumMemoryService {
  static Config = ContinuumConfig

  private readonly config: ContinuumConfig | ContinuumResolvedConfig
  // Changing the environment after mounting cannot change a live session's read/write authority.
  private readonly sessionOnly = process.env.CONTINUUM_CROSS_SESSION_MEMORY !== 'true'

  private get scoped(): boolean {
    return this.config.sharing === 'session' || this.config.sharing === 'scoped'
      || (this.sessionOnly && this.config.candidatePool === 'hybrid')
  }
  private readonly projections = new Map<Agent, MemoryProjection>()
  private readonly agentsBySession = new Map<SessionId, Agent>()
  /** Compaction admissions in flight, chained per Agent in checkpoint order. */
  private readonly admissions = new Map<Agent, {
    readonly settled: Promise<void>
    readonly abort: AbortController
    /** The committed lexical source is readable before its trailing optional tag jobs finish. */
    readonly readable?: Promise<void>
  }>()
  /** Queue position immediately after user admission, before any later tool judgement. */
  private readonly inputIndex = new WeakMap<Agent, Promise<void>>()
  /** Derived SQLite stores shared by every Session of one user; values single-flight the open operation. */
  private readonly sharedIndex = new SessionIndexPool({ maxOpen: 1, maxReaders: 1, maxWriters: 1 })
  private readonly sessionIndexes?: SessionIndexPool
  private hybridPending = 0
  private readonly unindexed = new WeakSet<MemoryRecord>()
  /** The exact immutable revision can collect labels until its document enters the writer. */
  private readonly pendingDocuments = new WeakMap<MemoryRecord, WindowIndex>()
  /** Sequence of the `step/start` that opened each Agent's current step, and the turn signal that opened it. */
  private readonly stepLoad = new WeakMap<Agent, { count: number; bytes: number }>()
  private readonly openSteps = new Map<Agent, {
    readonly seq: number
    readonly turn: number
    readonly step: number
    readonly signal: AbortSignal
  }>()
  /** Agents whose projection was disposed; their Session may already be detached, so no event may be appended. */
  private lessonVerifier: LessonVerifier | undefined

  /** Install the sole authority for lesson approvals.
   * @param verifier - Trusted host's synchronous, scoped read of verified evidence.
   * @returns Disposer invalidating this authority's outstanding decisions.
   */
  registerLessonVerifier(verifier: LessonVerifier): () => void {
    if (this.lessonVerifier) throw new Error('A lesson verifier is already registered')
    let registered = true
    const registration: LessonVerifier = (input) => {
      const proof = verifier(input)
      if (!proof || !proof.approval.trim() || !proof.validation.trim() || !proof.check.trim()
        || proof.id !== input.record.id || proof.revision !== input.record.revision) return undefined
      return { ...proof, current: () => registered && proof.current() }
    }
    this.lessonVerifier = registration
    return () => {
      if (!registered) return
      registered = false
      this.lessonVerifier = undefined
    }
  }

  private readonly disposedAgents = new WeakSet<Agent>()
  /** Cancellation signal of each Agent's current turn, captured at its pre-step. */
  private readonly turnSignals = new WeakMap<Agent, AbortSignal>()
  /** Sessions whose native debug sources settle through admitReplayedHistory instead of live per-message admission. */
  private readonly accesses = new WeakMap<Session, MemoryAccess>()
  private readonly replayAdmissionSessions = new WeakSet<Session>()
  private readonly replaySourceTimes = new WeakMap<Session, (seq: SessionSeq) => Omit<MemorySourceTime, 'source'> | undefined>()

  /** Bind source times while an SDK replay owns a Session.
   * @param session - Session receiving the historical events.
   * @param lookup - source time indexed by the committed event sequence.
   * @returns a disposer for this replay's lookup.
   */
  bindReplaySourceTimes(session: Session, lookup: (seq: SessionSeq) => Omit<MemorySourceTime, 'source'> | undefined): () => void {
    if (this.replaySourceTimes.has(session)) throw new Error('replay source times are already bound')
    this.replaySourceTimes.set(session, lookup)
    return () => {
      if (this.replaySourceTimes.get(session) === lookup) this.replaySourceTimes.delete(session)
    }
  }

  private observeConflictWrite(session: Session, event: SessionEvent<'continuum/memory-record'>): void {
    const options = this.config.conflict
    if (!this.permitted('sendToJev') || !this.permitted('recall')) return
    if (options?.writeMode === undefined || options.writeMode === 'off' || options.singleWriter !== true
      || this.conflictWrites === undefined || !this.state().enabled) return
    const agent = this.agentsBySession.get(session.id)
    const record = event.data.record
    if (agent === undefined || record.status !== 'active' || record.sourceRefs.length !== 1
      || record.sourceRefs[0].sessionId !== session.id || !this.readable(session).includes(record.scope)) return
    const store = this.projections.get(agent)?.store
    if (store === undefined) return
    const through = record.sourceRefs[0].eventSeq
    const domain = memoryDomain(record)
    const snapshot = store.snapshot().filter(item => item.id !== record.id && item.status === 'active'
      && memoryDomain(item) === domain && item.sourceRefs.every(ref => ref.sessionId === session.id && ref.eventSeq < through))
    if (this.access(session)?.isolated === false && memoryPublication(record)?.audience !== 'session') {
      for (const [peer, projection] of this.projections) {
        if (peer === agent || this.access(peer.session)?.isolated !== false) continue
        for (const prior of projection.store.snapshot()) {
          if (prior.status === 'active' && prior.sourceRefs.length === 1 && prior.sourceRefs[0].sessionId === peer.session.id
            && memoryDomain(prior) === domain && prior.id !== record.id) snapshot.push(prior)
        }
      }
    }
    if (snapshot.length === 0) return
    if (!this.conflictWrites.enqueue(session, event.seq, { agent, event, snapshot })) {
      this.ctx.logger.warn('Skipped a duplicate or over-capacity memory comparison.')
    }
  }

  private async compareWrittenRecord(
    agent: Agent, event: SessionEvent<'continuum/memory-record'>, snapshot: readonly MemoryRecord[], ownerSignal: AbortSignal,
  ): Promise<void> {
    const options = this.config.conflict
    const selector = this.ctx.get('continuumMemorySelector')
    const persistence = this.ctx.get('sessionPersistence')
    const backend: unknown = this.ctx.get('storage.backend.json')
    const next = event.data.record
    if (options === undefined || selector?.compareEvidence === undefined || persistence === undefined || backend === undefined) return
    const compare = selector.compareEvidence.bind(selector)
    const route = selector.comparisonIdentity?.()
    const timeout = options.comparisonTimeoutMs ?? 1000
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 0x7fff_ffff) return
    const signal = AbortSignal.any([ownerSignal, this.comparisonLifetime.signal, AbortSignal.timeout(timeout)])
    const session = agent.session
    const current = (prior: MemoryRecord): boolean => {
      const projection = this.projections.get(agent)
      const source = prior.sourceRefs[0].sessionId
      const peer = source === session.id ? agent : this.agentsBySession.get(source)
      const previous = peer && this.projections.get(peer)?.store.get(prior.id)
      return !signal.aborted && this.state().enabled && sameService(this.ctx.get('continuumMemorySelector'), selector)
        && selector.comparisonIdentity?.() === route
        && projection?.store.get(next.id)?.revision === next.revision && projection.store.get(next.id)?.status === 'active'
        && previous === prior && this.readable(session).includes(prior.scope)
        && (source === session.id || (peer && this.access(peer.session)?.isolated === false) === true)
    }
    try {
      // Find older candidates from the new record's text, without any future question.
      const ranked = retrieveMemoryWorkingSet({ snapshot: () => snapshot }, {
        maxCandidates: 2, maxExcerptBytes: this.config.maxExcerptBytes, maxTotalBytes: this.config.maxTotalBytes,
      }, next.content)
      const first = ranked.candidates.find(item => item.score > 0 && item.record.sourceRefs.length === 1)?.record
      if (first === undefined || !current(first)) return
      // The scheduling notification runs in parallel with the log writer. Await the
      // store's durability barrier outside that notification before reading either log.
      const sessions = this.ctx.get('sessions')
      if (!sessions || !await sessions.flush(session) || !current(first)) return
      const priorAgent = this.agentsBySession.get(first.sourceRefs[0].sessionId)
      if (priorAgent && priorAgent !== agent && (!await sessions.flush(priorAgent.session) || !current(first))) return
      const pair = await (async () => {
        await using handle = await persistence.open(session.id, 'read', { signal })
        const { events: [durable] } = await handle.read(event.seq, 1, { signal })
        if (durable?.type !== 'continuum/memory-record' || durable.data.record.id !== next.id
          || durable.data.record.revision !== next.revision) return undefined
        const { events: [newer] } = await handle.read(next.sourceRefs[0].eventSeq, 1, { signal })
        const right = newer && comparisonStatement(next, newer)
        if (!right) return undefined
        const ref = first.sourceRefs[0]
        if (ref.sessionId !== session.id) {
          await using other = await persistence.open(ref.sessionId, 'read', { signal })
          return { older: (await other.read(ref.eventSeq, 1, { signal })).events[0], right }
        }
        const { events: [older] } = await handle.read(ref.eventSeq, 1, { signal })
        return { older, right }
      })()
      if (!pair || !pair.older || !current(first)) {
        this.ctx.logger.debug('Write comparison skipped before preparation: a source was unavailable or stale.')
        return
      }
      const { right } = pair
      const rightId = this.conflictRecordIdentity(next)
      const readAlternative = async (prior: MemoryRecord) => {
        await using handle = await persistence.open(session.id, 'read', { signal })
        return (await handle.read(prior.sourceRefs[0].eventSeq, 1, { signal })).events[0]
      }
      const attempt = async (prior: MemoryRecord): Promise<'done' | 'incomplete' | 'budget'> => {
        if (!current(prior)) return 'done'
        const source = prior === first ? pair.older : await readAlternative(prior)
        if (!source || !current(prior)) return 'done'
        const left = comparisonStatement(prior, source)
        if (prior.sourceRefs[0].sessionId !== session.id && (left?.role !== 'user' || right.role !== 'user')) return 'done'
        if (!left) {
          // Only a verified local execution excerpt can give way to another candidate.
          if (source.type !== 'assistant/message' || source.seq !== prior.sourceRefs[0].eventSeq
            || prior.sourceTimes?.some(t => t.role !== undefined && t.role !== 'assistant')
            || source.data.message.content.some(block => block.type !== 'text')) return 'done'
          const text = source.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
          return text.length > MAX_EXECUTION_RECORD_CHARS && executionRecordContent(text) === prior.content ? 'incomplete' : 'done'
        }
        this.comparisonStore ??= openConflictStore(backend)
        const store = await this.comparisonStore
        const leftId = this.conflictRecordIdentity(prior)
        const identity = JSON.stringify([session.id, event.seq, options.calibrationVersion, leftId, rightId])
        const local = prior.sourceRefs.every(ref => ref.sessionId === session.id)
          && next.sourceRefs.every(ref => ref.sessionId === session.id)
        const authorized = local && this.observationGeneration(agent, ['sendToJev', 'recall'])
        const metadata = { recordSeq: event.seq }
        const journal = authorized ? observedJournal(this.ctx, session, store, metadata, authorized) : store
        const result = await compareAndSettle(agent, identity, {
          purpose: 'write', left, right, isCurrent: () => current(prior), minChoiceConfidence: options.minChoiceConfidence,
        }, journal, compare, signal)
        if (result.kind === 'unknown') {
          if (result.beforePrepare && result.reason === 'request-budget' && current(prior)) return 'budget'
          if (result.reason === 'settlement-unavailable') this.ctx.logger.warn('Could not verify the write comparison receipt.')
          return 'done'
        }
        if (options.writeMode !== 'active' || !current(prior)) return 'done'
        const kind = result.relation
        if (kind !== 'independent' && kind !== 'unknown') {
          try {
            const committed = await store.link(leftId, rightId, kind)
            if (committed && authorized) captureObservationEvidence(this.ctx, session, 'memory_relation', () => ({ metadata,
              input: { left: { recordId: prior.id, revision: prior.revision }, right: { recordId: next.id, revision: next.revision } },
              output: { relation: kind, status: 'committed' },
            }), authorized)
          } catch (_error: unknown) {
            this.ctx.logger.warn('Write comparison settled but its relation could not be confirmed.')
          }
        }
        return 'done'
      }
      const reason = await attempt(first)
      if (reason === 'done') return
      this.ctx.logger.debug(`Primary write comparison skipped before preparation: ${reason}.`)
      if (!options.writeFallback || !current(first)) return
      const alternatives = writeAlternatives(next, first, snapshot, {
        depth: options.maxWriteAlternatives ?? 2, minShared: options.minSharedRareTerms ?? 2, maxFraction: options.maxRareFraction ?? 0.01,
      })
      for (const prior of alternatives) {
        if (!current(first) || await attempt(prior) === 'done') return
      }
      this.ctx.logger.debug(`No eligible write comparison after ${reason}; checked ${alternatives.length} alternatives.`)
    } catch (_error: unknown) {
      if (!signal.aborted) this.ctx.logger.warn('Continuum could not verify a write-side memory comparison.')
    }
  }

  private conflictRecordIdentity(record: MemoryRecord): string {
    const provider = this.ctx.get('continuumMemorySelector')?.comparisonIdentity?.()
    return JSON.stringify(['choice-v1', this.config.conflict?.calibrationVersion, record.id, record.revision, record.sourceRefs,
      record.scope, record.sourceTimes, provider, this.config.conflict?.minChoiceConfidence])
  }

  private async recallLinks(agent: Agent, records: readonly MemoryRecord[], signal: AbortSignal, seeds: readonly MemoryRecord[]) {
    const links = new Map<string, { id: string; kind: import('./conflict.ts').EvidenceRelation; newer: boolean }[]>()
    const backend: unknown = this.ctx.get('storage.backend.json')
    if (!backend) return links
    const local = records.filter(row => row.sourceRefs.length === 1 && row.sourceRefs[0].sessionId === agent.session.id)
    const byKey = new Map(local.map(row => [this.conflictRecordIdentity(row), row]))
    try {
      this.comparisonStore ??= openConflictStore(backend)
      const store = await this.comparisonStore
      const frontier = new Set(seeds.map(row => this.conflictRecordIdentity(row)))
      const limit = this.config.maxRerankCandidates ?? this.config.maxCandidates
      for (const key of frontier) {
        signal.throwIfAborted()
        const row = byKey.get(key)
        if (!row) continue
        const related = await store.lookupPeers(key)
        for (const { peer, relation } of related) {
          const other = byKey.get(peer)
          if (!other || other.scope !== row.scope || row.sourceRefs[0].eventSeq === other.sourceRefs[0].eventSeq) continue
          if (frontier.size < limit) frontier.add(peer)
          const entries = links.get(row.id) ?? []
          entries.push({ id: other.id, kind: relation, newer: row.sourceRefs[0].eventSeq > other.sourceRefs[0].eventSeq })
          links.set(row.id, entries)
        }
      }
    } catch (_error: unknown) {
      signal.throwIfAborted()
      links.clear()
      this.ctx.logger.warn('Cannot verify stored relations for this query.')
    }
    return links
  }

  private async relatedRecall(
    agent: Agent, query: string, selected: readonly MemoryCandidate[], authorized: readonly MemoryRecord[],
    current: () => boolean, signal: AbortSignal,
  ): Promise<MemoryCandidate | undefined> {
    const options = this.config.conflict
    const backend: unknown = this.ctx.get('storage.backend.json')
    const anchor = selected[0]?.record
    if (anchor === undefined || options?.writeMode !== 'active'
      || options.singleWriter !== true || options.calibrationVersion === undefined || backend === undefined
      || !current() || signal.aborted || anchor.sourceRefs.some(ref => ref.sessionId !== agent.session.id)) return undefined
    if (/\bas of\b|\bby then\b|截至|截止|当时已知/iu.test(query)) return undefined
    try {
      this.comparisonStore ??= openConflictStore(backend)
      const store = await this.comparisonStore
      const peers = new Set((await store.lookupPeers(this.conflictRecordIdentity(anchor))).map(item => item.peer))
      if (!current() || isCancelled(signal) || peers.size === 0) return undefined
      const known = new Set(selected.map(candidate => candidate.id))
      const eligible = authorized.filter(record => !known.has(record.id) && record.scope === anchor.scope
        && record.sourceRefs.every(ref => ref.sessionId === agent.session.id) && peers.has(this.conflictRecordIdentity(record)))
      if (eligible.length === 0) return undefined
      const ranks = retrieveMemoryWorkingSet({ snapshot: () => eligible }, {
        maxCandidates: 1, maxExcerptBytes: this.config.maxExcerptBytes, maxTotalBytes: this.config.maxTotalBytes,
      }, query)
      return ranks.candidates.find(candidate => candidate.score > 0)
    } catch (_error: unknown) {
      if (!isCancelled(signal)) this.ctx.logger.warn('Continuum could not verify a linked recall candidate.')
      return undefined
    }
  }

  private async compareRecall(
    agent: Agent, query: string, recallId: string, candidates: readonly MemoryCandidate[],
    current: () => boolean, signal: AbortSignal, recent: ReadonlyMap<MemoryRecord, string>, maxQueryPairs?: number,
  ): Promise<RecallProposal | undefined> {
    const options = this.config.conflict
    const selector = this.ctx.get('continuumMemorySelector')
    const backend: unknown = this.ctx.get('storage.backend.json')
    const persistence = this.ctx.get('sessionPersistence')
    const session = agent.session
    const mode = options?.queryMode
    if (options?.singleWriter !== true || (mode !== 'active' && mode !== 'shadow') || this.comparing.has(session)
      || selector?.compareEvidence === undefined || backend === undefined || persistence === undefined || !current()) return
    if (/\bas of\b|\bby then\b|截至|截止|当时已知/iu.test(query)) return
    const owner = session.id
    const allowed = new Set(this.readable(session))
    const eligible = (record: MemoryRecord) => {
      if (record.sourceRefs.length !== 1 || !allowed.has(record.scope)) return false
      if (record.sourceRefs[0].sessionId === owner) return true
      const publication = memoryPublication(record)
      return this.access(session)?.isolated === false && publication !== undefined && publication.audience !== 'session'
    }
    const selected = candidates.map(candidate => candidate.record).filter(eligible)
    const pairs = makePairs(query, selected, [...recent.keys()].filter(eligible), maxQueryPairs ?? 3)
    if (!pairs.length) return
    const cancel = AbortSignal.any([signal, this.comparisonLifetime.signal, AbortSignal.timeout(options.comparisonTimeoutMs ?? 1000)])
    const route = selector.comparisonIdentity?.()
    const valid = () => !cancel.aborted && current() && !this.disposedAgents.has(agent)
      && selector.comparisonIdentity?.() === route
      && sameService(this.ctx.get('continuumMemorySelector'), selector)
    this.comparing.add(session)
    try {
      const material = new Map<MemoryRecord, ComparisonStatement>()
      const sources = new Set(pairs.flat().map(record => record.sourceRefs[0].sessionId))
      for (const source of sources) {
        if (!valid()) return
        await using handle = await persistence.open(source, 'read', { signal: cancel })
        for (const record of new Set(pairs.flat())) {
          if (!valid()) return
          if (record.sourceRefs[0].sessionId !== source || !eligible(record)) continue
          const { events: [event] } = await handle.read(record.sourceRefs[0].eventSeq, 1, { signal: cancel })
          if (event === undefined) continue
          const statement = comparisonStatement(record, event)
          if (!statement || (source !== owner && statement.role !== 'user')) continue
          const messageId = recent.get(record)
          if (messageId !== undefined && (event.type !== 'user/message' || String(event.data.id) !== messageId)) continue
          material.set(record, statement)
        }
      }
      if (!valid()) return
      this.comparisonStore ??= openConflictStore(backend)
      const store = await this.comparisonStore
      const authorized = this.observationGeneration(agent, ['recall', 'sendToJev'])
      const local = (record: MemoryRecord) => record.sourceRefs.length > 0 && record.sourceRefs.every(ref => ref.sessionId === owner)
      const ordered = [...candidates]
      const touched = new Set<MemoryRecord>()
      const notes = new Map<MemoryId, { text: string; requires?: string }>()
      const decisions: { left: string; right: string; status: string; keys: string[]; relation?: string; reused?: boolean }[] = []
      const name = (record: MemoryRecord) => `${record.id}@${String(record.revision)}`
      for (const [left, right] of pairs) {
        if (!valid()) return
        const a = material.get(left)
        const b = material.get(right)
        const decision: typeof decisions[number] = { left: name(left), right: name(right), status: 'missing-source', keys: [] }
        decisions.push(decision)
        if (!a || !b) continue
        const leftId = this.conflictRecordIdentity(left)
        const rightId = this.conflictRecordIdentity(right)
        const relation = options.writeMode === 'active' && route !== undefined
          ? await store.lookupRelation(leftId, rightId) : undefined
        if (!valid()) return
        decision.reused = relation !== undefined
        const identity = JSON.stringify([owner, recallId, leftId, rightId])
        const journal = authorized && local(left) && local(right)
          ? observedJournal(this.ctx, session, store, { recallId }, authorized) : store
        const result = await compareAndSettle(agent, identity, {
          purpose: 'query', left: a, right: b, question: query, relation, isCurrent: valid, minChoiceConfidence: options.minChoiceConfidence,
        }, journal, selector.compareEvidence.bind(selector), cancel, (key) => { decision.keys.push(key) })
        if (!valid()) return
        if (result.kind !== 'answered') { decision.status = result.reason; continue }
        decision.relation = result.relation
        const crossSession = left.sourceRefs[0].sessionId !== right.sourceRefs[0].sessionId
        const uncertain = crossSession && (result.relation === 'unresolved' || result.relation === 'unknown'
          || ((result.relation === 'update' || result.relation === 'correction') && !a.time && !b.time
            && !/(?:previously|formerly|used to|actually|now|correct(?:ion)?|instead|以前|之前|现在|更正|改为)/iu.test(`${a.text} ${b.text}`)))
        const use = uncertain ? 'dispute' : result.use
        decision.status = use ?? result.relation
        if (mode !== 'active' || !use || use === 'unknown' || touched.has(left) || touched.has(right)) continue
        const preferred = use === 'right' ? right : left
        const other = preferred === left ? right : left
        const first = ordered.findIndex(item => item.record === preferred)
        const second = ordered.findIndex(item => item.record === other)
        const complete = (index: number, text: string) => index < 0 || ordered[index]?.excerpt === text
        if (!complete(first, preferred.content) || !complete(second, other.content)) {
          decision.status = 'incomplete-excerpt'
          continue
        }
        if (use === 'both' || use === 'dispute' || use === 'insufficient') {
          const requires = recent.get(first < 0 ? preferred : other)
          const target = first < 0 ? other : preferred
          const detail = use === 'both' ? 'Consider both accounts together for this question.'
            : use === 'dispute' ? 'These accounts disagree. Preserve the uncertainty rather than asserting a single value.'
              : 'These accounts alone do not establish the answer. Do not infer missing facts.'
          const peer = first < 0 ? preferred : other
          const reference = requires ? 'the related user statement in this conversation' : `memory ${JSON.stringify(peer.id)}`
          notes.set(target.id, { text: `Regarding this statement and ${reference}: ${detail}`, ...(requires ? { requires } : {}) })
        } else if (first >= 0 && second >= 0) {
          const preferredCandidate = ordered[first]
          const otherCandidate = ordered[second]
          if (first > second && preferredCandidate !== undefined && otherCandidate !== undefined) {
            ordered[first] = otherCandidate
            ordered[second] = preferredCandidate
          }
        } else {
          const requires = recent.get(first < 0 ? preferred : other)
          if (requires === undefined) continue
          notes.set((first < 0 ? other : preferred).id, { requires, text: first < 0
            ? 'For this question, prefer the original user statement already present in the conversation.'
            : 'For this question, this statement is more applicable than the related statement in the conversation.' })
        }
        touched.add(left)
        touched.add(right)
      }
      const ids = (items: readonly MemoryCandidate[]) => items.map(item => name(item.record))
      return { ordered, notes, confirm: async (text, requirements) => {
        if (!valid()) return false
        try {
          const application: Parameters<ConflictStore['recordApplication']>[0] = {
            sessionId: String(owner), recallId, mode, before: ids(candidates), proposed: ids(ordered), decisions,
            requiredMessageIds: requirements, reason: mode === 'shadow' ? 'observe' : touched.size ? 'question' : 'unchanged',
            digest: createHash('sha256').update(text).digest('hex'),
          }
          const confirmed = await store.recordApplication(application)
          if (confirmed && authorized && candidates.every(item => local(item.record)) && pairs.every(pair => pair.every(local))) {
            captureObservationEvidence(this.ctx, session, 'memory_order', () => {
              const { sessionId, recallId, mode, before, decisions, ...output } = application
              const statuses = new Set<string>([...Object.values(comparisonOptions).flat(), 'missing-source', 'incomplete-excerpt',
                'request-budget', 'timeout', 'cancelled', 'invalidated', 'invalid-response', 'settlement-unavailable',
                'missing-credential', 'transport', 'http', 'rate-limited', 'provider-error', 'comparison-unavailable',
                'invalid-question-scope', 'unprepared-response'])
              return { metadata: { recallId }, input: { sessionId, recallId, mode, before },
                output: { ...output, decisions: decisions?.map(({ status, ...decision }) => ({ ...decision,
                  status: statuses.has(status) ? status : 'comparison-unavailable' })) } }
            }, authorized)
          }
          return confirmed && valid()
        } catch (_error: unknown) {
          this.ctx.logger.warn('Continuum could not confirm the proposed recall order.')
          return false
        }
      } }
    } catch (_error: unknown) {
      if (!cancel.aborted) this.ctx.logger.warn('Continuum could not verify the private comparison.')
      return undefined
    } finally {
      this.comparing.delete(session)
    }
  }

  private sourceTimeFields(session: Session, source: MemorySourceRef): Pick<NewMemoryRecord, 'sourceTimes'> {
    const time = this.replaySourceTimes.get(session)?.(source.eventSeq)
    return time === undefined ? {} : { sourceTimes: [{ source, ...time }] }
  }

  private comparisonStore: Promise<ConflictStore> | undefined
  private readonly conflictWrites?: ConflictWrites<Session, {
    readonly agent: Agent
    readonly event: SessionEvent<'continuum/memory-record'>
    readonly snapshot: readonly MemoryRecord[]
  }>
  private readonly comparing = new WeakSet<Session>()
  private readonly comparisonLifetime = new AbortController()

  constructor(ctx: Context, config: ContinuumConfig | ContinuumResolvedConfig) {
    super(ctx, 'continuumMemory')
    this.config = config
    assertHybridConfiguration(config)
    const plan = config.evidencePlan
    if (plan?.mode === 'active') {
      if (ctx.get('requestHistory') !== undefined) throw new TypeError('evidencePlan requires Continuum request history')
      if (plan.pageRows !== undefined && (!plan.maxRetainedRefs || plan.pageRows > plan.maxRetainedRefs)) {
        throw new RangeError('evidencePlan.pageRows requires maxRetainedRefs and must not exceed it')
      }
    }
    const recallBudgets = resolveRecallBudgets(config.workContext, plan?.mode === 'active')
    const range = config.workContext?.historyRetainRange
    if ((range || recallBudgets) && ctx.get('requestHistory') !== undefined) {
      throw new TypeError('historyRetainRange and recallBudgetRanges require Continuum to provide the request history')
    }
    if (config.sessionIndexPool) this.sessionIndexes = new SessionIndexPool(config.sessionIndexPool)
    if (config.fullTextSources?.length && (config.executionAdmission !== 'verified'
      || (config.sharing !== 'session' && config.sharing !== 'scoped'))) {
      throw new TypeError('fullTextSources requires verified execution admission and session or scoped sharing')
    }
    if (config.accessPolicy && (!config.sharing || config.sharing === 'legacy')) {
      throw new TypeError('accessPolicy requires session or scoped sharing')
    }
    const comparison = config.conflict
    if ((comparison?.queryMode === 'active' || comparison?.writeMode === 'active') && (comparison.singleWriter !== true || !comparison.calibrationVersion
      || comparison.minChoiceConfidence === undefined || !Number.isFinite(comparison.minChoiceConfidence)
      || comparison.minChoiceConfidence <= 0 || comparison.minChoiceConfidence > 1)) {
      throw new TypeError('active memory comparison requires an isolated writer, calibration version and minChoiceConfidence in (0, 1]')
    }
    if (comparison?.singleWriter && (comparison.writeMode === 'shadow' || comparison.writeMode === 'active')) {
      this.conflictWrites = new ConflictWrites(comparison.maxPendingComparisons ?? 32, comparison.writeConcurrency ?? 1,
        (_session, item, signal) => this.compareWrittenRecord(item.agent, item.event, item.snapshot, signal),
        () => { ctx.logger.warn('The memory comparison worker failed.') })
    }
    ctx.effect(() => async () => {
      this.comparisonLifetime.abort()
      await this.conflictWrites?.close()
      try {
        await (await this.comparisonStore)?.close()
      } catch (error: unknown) {
        ctx.logger.warn(`Could not close the private memory comparison store: ${String(error)}`)
      }
    })
    if (process.env.DSH_HISTORY_DIAGNOSTICS === '1') {
      ctx.effect(() => {
        const histogram = monitorEventLoopDelay()
        histogram.enable()
        let previous = performance.now()
        const timer = setInterval(() => {
          const now = performance.now()
          process.stderr.write(`DSH_HISTORY_DIAG_LOOP ${JSON.stringify({
            at: Date.now(), intervalMs: now - previous, timerLagMs: Math.max(0, now - previous - 1000),
            samples: histogram.count, p99Ms: histogram.count ? histogram.percentile(99) / 1e6 : null,
            maxMs: histogram.count ? histogram.max / 1e6 : null, pendingIndexes: this.hybridPending,
          })}\n`)
          previous = now
          histogram.reset()
        }, 1000)
        timer.unref()
        return () => {
          clearInterval(timer)
          histogram.disable()
        }
      })
    }
    const scoped = this.scoped
    const work = config.workContext
    // A journal belongs to this exact permission epoch. Never resolve an old chain under a new grant.
    const workOwner = (session: Session) => JSON.stringify([config.userPartition, config.sharing,
      config.projectGrant, config.taskGrant, config.sharedGrant, new MemoryAccess(config, session.id, true).readable(config.scopes)])
    const lookupStepLimits = recallBudgets ? new WeakMap<Session, {
      readonly maxHistoryLookupSteps: number
      readonly maxStalledLookups: number
    }>() : undefined
    const lookupProgress = recallBudgets || (scoped && plan?.mode === 'active')
      ? new WeakMap<Session, { readonly steps: number; readonly stalled: number }>() : undefined
    if (work && work.mode !== 'off') {
      ctx.inject(['sessionProjections'], (scope) => {
        // Keep references up to the ceiling. The current step trims its own view, not the backing projection.
        scope.sessionProjections.register(workProjection({ ...work, maxRefs: recallBudgets?.maxRefs?.max ?? work.maxRefs }))
      })
    }
    const evidenceRecall = scoped || config.evidenceRecall === true || config.evidenceCoverageMode === 'active' || plan?.mode === 'active'
    const answerNotice = scoped && evidenceRecall ? installLookupBudget(ctx, () => {
      const state = this.state()
      return state.enabled && state.mode === 'active'
    }, recallBudgets?.maxHistoryLookupSteps?.base ?? config.maxHistoryLookupSteps ?? 16,
    recallBudgets?.maxStalledLookups?.base ?? config.maxStalledLookups ?? 3,
    lookupStepLimits, lookupProgress, plan?.mode === 'active', () => this.permitted('readback') && this.permitted('recall'),
    plan?.supplementalCues) : undefined
    if (ctx.get('requestHistory') === undefined) new ContinuumRequestHistory(ctx, this, {
      answerNotice, historyRetainRange: range, evidenceUse: config.evidenceUse,
      workInput: (session, turn, step, ref, visible) => {
        if (!work?.turnMemory || !this.canReadWork()) return
        if (ref !== undefined) {
          const reader = new WorkJournal(work.turnMemory.root, workOwner(session), session, true)
          try { return reader.input(turn, step, work.maxBytes, work.turnMemory.recentTurnCount, ref, visible) } finally { reader.close() }
        }
        if (work.mode !== 'active' || work.turnMemory.mode !== 'active') return
        return this.workChains.get(session)?.journal.input(turn, step, work.maxBytes, work.turnMemory.recentTurnCount, undefined, visible,
          work.turnMemory.revisitAfterSteps)
      },
      historyGeneration: (session: Session) => {
        const agent = this.agentsBySession.get(session.id)
        if (agent?.session === session) return this.observationGeneration(agent, ['readback', 'recall'])
        return undefined
      },
      evidenceRecall, evidencePlan: config.evidencePlan, historyAllowed: () => this.permitted('readback') && this.permitted('recall'),
      evidenceCoverageMode: config.evidenceCoverageMode, conflict: config.conflict,
      ...(config.historyRetainTokens === undefined ? {} : { historyRetainTokens: config.historyRetainTokens }),
    })
    // An empty selection cannot carry guidance. Keep it separate from source-backed memory and its byte budget.
    if (config.evidenceCoverageMode === 'active') ctx.inject(['systemPrompt', 'continuumMemorySelector'], (scope) => {
      scope.systemPrompt.section({
        name: 'continuum:history-guidance',
        order: scope.systemPrompt.getSectionOrder('TOOL_HISTORY_RECALL'),
        text: () => {
          const state = this.state()
          const selector = scope.continuumMemorySelector
          if (!state.enabled || state.mode !== 'active' || !this.reflexReady() || !selector?.assessCoverage
            || selector.runtimeConfiguration?.().mode !== 'active') return ''
          return 'For questions about earlier conversations, a search of archived excerpts does not cover the full history. '
            + 'If a missing fact could change the answer, check the original messages in this session when available. '
            + 'Stop when you have enough evidence or further searches yield no new facts. '
            + 'An earlier assistant suggestion or estimate establishes what was suggested, not what the user chose, paid, or experienced. '
            + 'For a personal calculation, verify that each input applies to the user. If a required value is missing, say which one; '
            + 'do not substitute a generic estimate unless the user asks for one. '
            + 'Give the supported answer, with conditional counts if scope is ambiguous. Never infer a missing identity or place from the question.'
        },
      })
    })
    if (scoped) ctx.on('tools/pre-execute', async (exec, next) => {
      if (['history_search', 'history_read', 'reflex_memory', 'search_shared_history'].includes(exec.name)
        && !(exec.agent ? this.checkOperation(exec.agent.session, 'readback') : this.permitted('readback'))) return { kind: 'deny' as const, reason: 'The current policy forbids source readback.' }
      // A grant covers individual records, not the complete log of their source Session.
      if (exec.name !== 'history_read' && exec.name !== 'history_search') return next()
      const args = exec.arguments
      const target = typeof args === 'object' && args !== null && 'session_id' in args ? args.session_id : undefined
      if (!exec.agent || (target !== undefined && target !== exec.agent.session.id)) {
        return { kind: 'deny' as const, reason: 'Only the current session can be read as raw history.' }
      }
      return next()
    })
    ctx.on('loader/volatile-update', () => { this.synchronizeControllers() })
    ctx.on('internal/service', (name) => {
      if (name === 'jev' || name === 'continuumMemoryAdmitter') this.synchronizeControllers()
    })
    ctx.effect(() => async () => {
      const pending = [...this.admissions.values()].map(entry => entry.settled)
      for (const { controller } of this.projections.values()) controller.setSwitch({ enabled: false, mode: 'off', reflexMounted: false })
      for (const { abort } of this.admissions.values()) abort.abort()
      if (config.candidatePool === 'hybrid') await Promise.allSettled(pending)
      await Promise.all([this.sharedIndex.close(), this.sessionIndexes?.close()])
      this.admissions.clear()
      this.projections.clear()
      this.agentsBySession.clear()
      this.openSteps.clear()
    })
    ctx.inject(['agents'], (ctx) => {
      const principal = {
        scopes: [...config.scopes],
        ...(config.userPartition === undefined ? {} : { userPartition: config.userPartition }),
      }
      const retrievalConfig = {
        workContext: work, recallBudgets, lookupStepLimits, lookupProgress,
        ...(config.maxHistoryLookupSteps === undefined ? {} : { maxHistoryLookupSteps: config.maxHistoryLookupSteps }),
        ...(config.maxStalledLookups === undefined ? {} : { maxStalledLookups: config.maxStalledLookups }),
        verifyLesson: (input: Parameters<LessonVerifier>[0]) => this.lessonVerifier?.(input),
        workAllowed: (agent: Agent) => this.state().enabled && this.state().mode === 'active'
          && !this.disposedAgents.has(agent) && this.permitted('readback') && this.permitted('recall'),
        pendingOriginal: (record: MemoryRecord) => this.unindexed.has(record) && this.permitted('readback'),
        ...(config.conflict?.writeMode === 'active' && config.conflict.singleWriter && config.conflict.calibrationVersion
          ? { linksFor: this.recallLinks.bind(this) } : {}),
        ...(scoped ? { memorySearchLimit: config.maxHistoryLookupSteps ?? 16 } : {}),
        maxCandidates: config.maxCandidates, maxExcerptBytes: config.maxExcerptBytes, maxTotalBytes: config.maxTotalBytes,
        evidenceCoverageMode: config.evidenceCoverageMode, maxSourceReads: config.maxSourceReads,
        maxEvidencePasses: config.maxEvidencePasses,
        evidenceRecall, evidencePlan: config.evidencePlan, candidatePool: config.candidatePool,
        maxPool: config.maxPool, maxRerankCandidates: config.maxRerankCandidates,
        admission: config.admission ?? 'explicit',
        trace: config.trace, requireSelector: config.requireSelector, conflict: config.conflict,
      }
      installContinuumMemoryControllerContext(ctx, agent => this.reflexReady() && this.checkOperation(agent.session, 'sendToJev') ? this.projectionFor(agent, {
        enabled: readSetting(config.enabled), mode: readSetting(config.mode), reflexMounted: ctx.get('jev') !== undefined,
      }).controller : undefined, () => principal, retrievalConfig, () => ctx.get('continuumMemorySelector'),
      (agent, lookup, afterInput) => {
        const pending = this.admissions.get(agent)
        if (lookup) return pending?.settled
        const ready = pending?.readable ?? pending?.settled
        const input = afterInput && this.inputIndex.get(agent)
        return input && input !== ready ? Promise.all([ready, input]).then(() => {}) : ready
      }, (agent, id, revision, taxonomy) => {
        const entry = this.projections.get(agent)?.tags.lookup(id, revision, taxonomy)
        if (entry === undefined) return { tags: [] }
        return { tags: entry.tags, ...(entry.facets ? { facets: entry.facets } : {}),
          ...(entry.taxonomy === undefined ? {} : { taxonomy: entry.taxonomy }) }
      }, (agent, categories) => this.projections.get(agent)?.tags.ids(categories),
      () => config.candidatePool === 'hybrid' ? this : undefined,
      config.conflict?.queryMode === undefined || config.conflict.queryMode === 'off' ? undefined
        : (...args) => this.compareRecall(...args),
      config.conflict?.writeMode === 'active'
        ? (agent, query, selected, authorized, current, signal) => this.relatedRecall(agent, query, selected, authorized, current, signal)
        : undefined)
    })
    ctx.on('agent/created', ({ agent }) => {
      this.agentsBySession.set(agent.session.id, agent)
      if (work && work.mode !== 'off' && work.turnMemory && work.turnMemory.mode !== 'off' && this.canReadWork()) {
        const journal = new WorkJournal(work.turnMemory.root, workOwner(agent.session), agent.session)
        try {
          this.workChains.set(agent.session, new WorkChain(agent.session.id, journal, work.turnMemory.recentTurnCount))
        } catch (error) {
          journal.close()
          throw error
        }
      }
    })
    if (work?.turnMemory && work.turnMemory.mode !== 'off') ctx.on('tools/result', (exec, result) => {
      if (exec.agent && !exec.parent && !result.isError && this.canReadWork() && !this.workAuthority?.verify) {
        this.workChains.get(exec.agent.session)?.observeMutation(exec.callId, exec.name, result.value)
      }
    })
    const finishWork = async (agent: Agent, signal: AbortSignal, final = false) => {
      const chain = this.workChains.get(agent.session)
      const limits = work?.turnMemory?.summary
      const current = () => this.canReadWork() && this.workChains.get(agent.session) === chain
      if (!work || !limits || !chain || !current()) return
      try {
        const timing = async (text: string, turn: number, step: number) => {
          const selector = ctx.get('continuumMemorySelector')
          const history: unknown = ctx.get('requestHistory')
          const allowed = () => current() && !signal.aborted && this.permitted('sendToJev')
            && sameService(selector, ctx.get('continuumMemorySelector'))
          if (work.mode !== 'active' || work.turnMemory?.mode !== 'active' || !allowed()
            || !selector?.judgeWork || !(history instanceof ContinuumRequestHistory)) return true
          const remaining = limits.maxCalls === 'unlimited' ? undefined : limits.maxCalls - (chain.latest()?.summaryAttempts ?? 0)
          const id = `summary:${turn}:${step}`
          const plan = { turn, step: final ? step : step + 1, current: allowed, groups: [{ ids: [id], priority: 1 }] }
          const answer = await selector.judgeWork(agent, { lane: 'summary', owner: selector, current: allowed,
            trajectory: remaining === undefined,
            query: final ? 'Will a later turn need this outcome beyond the reply itself?'
              : remaining === 1 ? 'Last opportunity: does this correct a reading, resolve a gap or establish a stable result worth recording now rather than waiting?'
                : 'Does this change what is known?',
            revision: id, rows: [{ ids: [id], text }],
            prepare: evidence => history.prepareWorkBatch(agent.session, plan, evidence) }, signal)
          if (!allowed()) return false
          const vote = answer?.evidence
          if (!answer?.applied || vote?.phase !== 'settled' || vote.groups.length !== 1 || vote.groups[0]?.length !== 1
            || vote.groups[0][0] !== id || vote.labels?.length !== 1 || vote.labels[0]?.length !== 1) {
            return !final && remaining !== undefined && remaining > 1
          }
          return vote.labels[0][0] === 'summarize'
        }
        return await summarizeStep(ctx, agent.session, chain, limits, work.maxBytes, signal, current, timing, final)
      } catch {
        signal.throwIfAborted()
        ctx.logger.warn('Continuum: work update unavailable; retaining the last accepted summary.')
      }
    }
    ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
      await finishWork(agent, signal, true)
      const chain = this.workChains.get(agent.session)
      const limits = work?.turnMemory?.merge
      const authority = this.workAuthority
      const verify = authority?.verifyIntegration
      if (!work || !limits || !chain || !verify) return
      const current = () => this.workAuthority === authority && this.canReadWork() && this.workChains.get(agent.session) === chain
      try {
        await mergeEarlierWork(ctx, agent.session, chain, limits, work.maxBytes, signal, current, verify)
      } catch {
        signal.throwIfAborted()
        ctx.logger.warn('Continuum: work integration unavailable; retaining the original statements.')
      }
    })
    ctx.on('agent/pre-step', async ({ agent, signal, turn, step }, next) => {
      const changed = step > 1 && await finishWork(agent, signal)
      // The turn signal outlives this pre-step; a step it opens is cancelled with the same signal.
      this.turnSignals.set(agent, signal)
      const decision = await next()
      const session = agent.session
      const chain = this.workChains.get(session)
      if (!chain || !work || decision.kind !== 'enter' || !this.canReadWork()) return decision
      const compare = async (readings: string[]): Promise<WorkRelation[]> => {
        if (!readings.length || work.mode !== 'active' || work.turnMemory?.mode !== 'active') return []
        const selector = ctx.get('continuumMemorySelector')
        const history: unknown = ctx.get('requestHistory')
        const current = () => !signal.aborted && this.workChains.get(session) === chain && this.canReadWork()
          && this.permitted('sendToJev') && sameService(selector, ctx.get('continuumMemorySelector'))
        if (!selector?.judgeWork || !(history instanceof ContinuumRequestHistory) || !current()) return []
        try {
          const view = history.preview(session, session.deriveMessages(), { turn, step }, decision.messages, true)
          const links = await relateWork({ agent, history, selector, current, turn, step, signal, view,
            readings, maxRefs: work.maxRefs, maxBytes: work.maxBytes })
          if (current()) return links
        } catch {
          signal.throwIfAborted()
          ctx.logger.warn('Continuum: evidence comparison unavailable; keeping original statements.')
        }
        return []
      }
      if (changed) chain.relate(changed.position, await compare(changed.readings))
      const message = decision.messages.find(m => m.source.kind === 'user')
      if (step === 1 && message && !historyDisabled(message.content.flatMap(b => b.type === 'text' ? b.text : []).join(' '))) {
        let assigned: Assignment | undefined
        try {
          assigned = this.workAuthority?.assign?.({ agent, turn,
            text: message.content.flatMap(b => b.type === 'text' ? b.text : []).join('\n') })
        } catch {
          ctx.logger.warn('Continuum: task assignment unavailable; keeping this turn isolated.')
          return decision
        }
        const goal = ctx.get('sessionProjections')?.stateOf(session, 'goal')?.current?.goal
        const history: unknown = ctx.get('requestHistory')
        const selector = ctx.get('continuumMemorySelector')
        let taskId = assigned?.taskId ?? (goal && `goal:${goal.id}`)
        if (!taskId && work.turnMemory?.matchTasks && selector?.judgeWork && history instanceof ContinuumRequestHistory) {
          const current = () => !signal.aborted && this.workChains.get(session) === chain && this.canReadWork()
            && this.permitted('sendToJev') && sameService(selector, ctx.get('continuumMemorySelector'))
          const tasks = chain.goals().filter(task => task.firstTurn < turn && task.currentObjectives.length)
          if (current()) taskId = await matchTask({ agent, message, signal, turn, tasks, current, selector, history,
            maxBytes: work.maxBytes, maxRefs: work.maxRefs })
          if (!current()) return decision
        }
        if (taskId) {
          const earlier = new Map<string, number>()
          for (const [text, slot] of chain.priorReadings(taskId)) {
            if (slot && slot.turn < turn) earlier.set(text, slot.turn)
            if (earlier.size >= work.maxRefs) break
          }
          const byDigest = new Map([...earlier].map(([text, n]) => [createHash('sha256').update(text).digest('hex'), n]))
          const links = await compare([...earlier.keys()])
          if (this.workChains.get(session) === chain && this.canReadWork() && !signal.aborted) {
            this.workBindings.set(session, { id: message.id, assignment: assigned ?? { taskId },
              relations: links.map(row => ({ ...row, priorTurn: byDigest.get(row.reading) })) })
          }
        }
      }
      return decision
    })
    ctx.effect(() => () => {
      for (const agent of this.agentsBySession.values()) this.releaseWork(agent.session)
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.releaseWork(agent.session)
      this.projections.get(agent)?.controller.setSwitch({ enabled: false, mode: 'off', reflexMounted: false })
      this.invalidateReaders(agent.session)
      this.projections.delete(agent)
      this.admissions.get(agent)?.abort.abort()
      this.admissions.delete(agent)
      this.openSteps.delete(agent)
      this.agentsBySession.delete(agent.session.id)
      this.replayAdmissionSessions.delete(agent.session)
      this.conflictWrites?.cancel(agent.session)
      this.disposedAgents.add(agent)
    })
    ctx.on('session/event', (session, event) => {
      const chain = this.workChains.get(session)
      if (chain && this.canReadWork()) {
        const bound = this.workBindings.get(session)
        const binding = event.type === 'user/message' && bound?.id === event.data.id ? bound.assignment : undefined
        if (binding || event.type === 'turn/end') this.workBindings.delete(session)
        try {
          chain.observe(event, binding, binding ? bound?.relations : undefined)
        } catch {
          this.releaseWork(session)
          ctx.logger.warn('Continuum: work update could not be confirmed. Reopen the Session to restore its last revision.')
          return
        }
        if (event.type === 'step/end' && this.workAuthority?.verify) {
          const owner = this.agentsBySession.get(session.id)
          const latest = chain.latest()
          if (owner?.session === session && latest && 'turn' in latest && latest.status === 'active'
            && latest.turn === event.data.turn && latest.steps === event.data.step) {
            const position = { turn: latest.turn, step: latest.steps, version: latest.version }
            try {
              const confirmation = this.workAuthority.verify({ agent: owner, ...position, taskId: latest.taskId })
              if (confirmation) chain.confirm(position, confirmation)
            } catch {
              ctx.logger.warn('Continuum: the host did not confirm this step; no result was inferred.')
            }
          }
        }
      }
    })
    // Count settlements in the observed turn, not provider attempts or replayed events from other turns.
    const counters = new WeakMap<Session, {
      dispatches: number
      workProjections: number
      automaticDecisions: number
      admissions: number
      admissionFailures: number
      rankingFailures: number
      rankingDecisions: number
      unscored: number
    }>()
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start' && process.env.DSH_HISTORY_DIAGNOSTICS === '1') {
        counters.set(session, { dispatches: 0, workProjections: 0, automaticDecisions: 0, admissions: 0, admissionFailures: 0,
          rankingFailures: 0, rankingDecisions: 0, unscored: 0 })
      }
      const counts = counters.get(session)
      if (!counts) return
      const kind: string = event.type
      if (kind === 'llm/dispatch') counts.dispatches++
      if (event.type === 'continuum/history-projection' && event.data.workInput) counts.workProjections++
      if (event.type === 'continuum/memory-recall-decision') counts.automaticDecisions++
      // The optional selector owns its event types; no dependency on the provider package.
      const data: unknown = event.data
      if (data && typeof data === 'object') {
        if (kind === 'continuum/memory-admission' && 'phase' in data && data.phase === 'settled') {
          counts.admissions++
          if ('failure' in data && data.failure) counts.admissionFailures++
        }
        if (kind === 'continuum/memory-decision' && 'evaluation' in data) {
          const vote = data.evaluation
          if (vote && typeof vote === 'object' && 'phase' in vote && vote.phase === 'settled'
            && !('stage' in vote && vote.stage === 'direction')) {
            counts.rankingDecisions++
            if ('failure' in data && data.failure) counts.rankingFailures++
            if ('unscoredIds' in vote && Array.isArray(vote.unscoredIds)) counts.unscored += vote.unscoredIds.length
          }
        }
      }
      if (event.type !== 'turn/end') return
      counters.delete(session)
      const turn = this.workChains.get(session)?.latest()
      const work = turn?.turn === event.data.turn ? { summaryAttempts: turn.summaryAttempts ?? 0,
        summaryFailures: turn.summaryFailures?.length ?? 0, interpretations: turn.summary.interpretations.length,
        pendingObservations: turn.pendingObservations?.length ?? 0 } : {}
      process.stderr.write(`DSH_MEMORY_TURN ${JSON.stringify({ ...counts, ...work })}\n`)
    })
    ctx.on('session/event', (session, event) => {
      this.freshSources.get(session)?.push(event)
      const replay = this.windowContext.getStore()
      if (replay?.agent.session === session && replay.evidence && (event.type === 'continuum/memory-record'
        || event.type === 'continuum/memory-index' || event.type === 'continuum/memory-index-queued'
        || event.type === 'continuum/memory-index-rebuilt')) replay.evidence.push(event)
      if (event.type === 'continuum/memory-index-rebuilt') this.repairReceipts.get(session)?.push(event)
      observeMemorySource(session, event)
      const type: string = event.type
      if (type === 'debug/history-replay-intent' && this.config.sharing === 'scoped') {
        this.isolateReplay(session)
      }
      if (event.type === 'continuum/memory-record' && (event.data.operation === 'create' || event.data.operation === 'supersede')) {
        this.observeConflictWrite(session, event)
      }
      if (this.replayAdmissionSessions.has(session)) return
      if (event.type === 'compaction/summary') {
        this.admitCompacted(session, event)
        return
      }
      if (event.type === 'assistant/message' || event.type === 'tool/result') {
        const owner = this.agentsBySession.get(session.id)
        const load = owner && this.stepLoad.get(owner)
        if (load) {
          load.count++
          load.bytes += Buffer.byteLength(sourceText(event))
        }
      }
      if (event.type === 'step/start' || event.type === 'step/end') {
        this.observeStep(session, event)
        return
      }
      if (event.type !== 'user/message') return
      // Session rejects re-entrant append calls while publishing this event;
      // defer admission until the source append has completed.
      queueMicrotask(() => {
        try {
          const agent = config.candidatePool === 'hybrid' && event.data.source.kind === 'user'
            ? this.agentsBySession.get(session.id) : undefined
          const before = agent && this.admissions.get(agent)?.settled
          this.admitUserMessage(session, event)
          const indexed = agent && this.admissions.get(agent)?.settled
          if (agent && indexed && indexed !== before) this.inputIndex.set(agent, indexed)
        } catch (error: unknown) {
          this.ctx.logger.warn(`continuum memory admission failed: ${String(error)}`)
        }
      })
    })
    // A flush is a scheduling hint. The worker still reads the exact recorded event before comparing.
    ctx.on('session/flush', (session) => {
      this.conflictWrites?.flush(session, Number(session.seq) - 1)
    })
    ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
      const pending = this.admissions.get(agent)
      if (!pending) return
      // A turn may finish after the native sources and recovery anchors are durable. Session release still drains all work.
      const handoff = this.onlineLoad.has(agent) && pending.readable
      await settledOrAborted(handoff || pending.settled, signal)
      if (handoff && !signal.aborted && ctx.get('sessionPersistence')) {
        const sessions = ctx.get('sessions')
        if (!sessions || !await sessions.flush(agent.session)) throw new Error('Memory handoff requires confirmed session sources')
      }
    })
  }

  private workAuthority?: WorkAuthority | undefined

  registerWorkAuthority(authority: WorkAuthority): () => void {
    if (this.workAuthority) throw new Error('Work authority is already registered')
    this.workAuthority = authority
    return () => { if (this.workAuthority === authority) this.workAuthority = undefined }
  }

  private readonly workChains = new WeakMap<Session, WorkChain>()
  private readonly workBindings = new WeakMap<Session, { id: string; assignment: Assignment; relations: WorkRelation[] }>()

  private releaseWork(session: Session): void {
    const chain = this.workChains.get(session)
    this.workChains.delete(session)
    chain?.journal.close()
  }

  private canReadWork(): boolean {
    const state = this.state()
    return state.enabled && state.mode === 'active' && this.permitted('readback') && this.permitted('recall')
  }

  workChainSnapshot(agent: Agent): WorkChainView | undefined {
    if (this.agentsBySession.get(agent.session.id) !== agent || !this.canReadWork()) return
    return this.workChains.get(agent.session)?.snapshot()
  }

  createLookupObserver(): ReturnType<NonNullable<ContinuumMemoryService['createLookupObserver']>> {
    // Supervision sees live tool completions before tool/result commits. Never consume the budget window's first hit here.
    const observed = new LookupProgress()
    return (name, result) => {
      if (!this.permitted('recall') || !this.permitted('readback')) return false
      const state = this.state()
      if (!state.enabled || state.mode !== 'active') return false
      return observed.gained(name, result)
    }
  }

  state(): ReturnType<ContinuumMemoryController['state']> {
    return resolveContinuumMemorySwitch(this.switchConfig())
  }

  /** Read the switch, admission and history settings currently used by this plugin.
   * @returns the effective feature switch and the settings a profile consumer can inspect.
   */
  runtimeConfiguration(): {
    enabled: boolean
    mode: 'off' | 'shadow' | 'active'
    admission: ContinuumAdmissionMode
    executionAdmission: ContinuumExecutionAdmissionMode
    historyRetainTokens: number | null
  } {
    const { enabled, mode } = this.state()
    return {
      enabled, mode,
      admission: this.config.admission ?? 'explicit',
      executionAdmission: this.config.executionAdmission ?? 'off',
      historyRetainTokens: null,
    }
  }

  controller(agent: Agent): ContinuumMemoryController {
    return this.projectionFor(agent, this.switchConfig()).controller
  }

  supportsReplayTurnAdmission(): boolean {
    return (this.replayAdmissionLimit() ?? 0) >= 2
  }

  replayBatchSize(): number {
    return this.ctx.get('continuumMemoryAdmitter')?.replayBatchSize ?? 1
  }

  replayAdmissionLimit(): number | undefined {
    const state = this.state()
    const admitter = this.ctx.get('continuumMemoryAdmitter')
    return state.enabled && state.mode === 'active' && this.config.admission === 'user-message'
      && this.config.executionAdmission === 'verified'
      && admitter?.classifyStoredMessage !== undefined && admitter.judgeExecution !== undefined
      ? this.config.historyReplayConcurrency ?? 4 : undefined
  }

  replayIndexOverlapBytes(): number {
    return this.config.candidatePool === 'hybrid' && this.scoped && !this.config.fullTextSources?.length
      ? this.config.historyReplayOverlapBytes ?? 0 : 0
  }

  // Only the first of two fresh windows gets a separate tail. The outer admission owns its lifetime.
  private readonly replayIndexTails = new WeakMap<Agent, { tail: Promise<void>; signal: AbortSignal }>()

  private readonly windowContext = new AsyncLocalStorage<{
    agent: Agent
    tail: Promise<void>
    signal: AbortSignal
    error?: unknown
    gaps?: Map<MemoryId, number>
    evidence?: SessionEvent[]
    recheck?: () => Promise<boolean>
  }>()
  private readonly windowSlots = new WeakMap<Agent, number>()
  private readonly freshSources = new WeakMap<Session, SessionEvent[]>()

  private readonly onlineLoad = new WeakMap<Agent, {
    count: number
    bytes: number
    waiting: { bytes: number; start: () => void }[]
  }>()

  // Waiting entries reference the existing Session sources. Only dispatch builds a candidate or reserves its bytes.
  private admitWaiting(agent: Agent): void {
    const load = this.onlineLoad.get(agent)
    if (!load) return
    for (;;) {
      const next = load.waiting[0]
      const used = this.windowSlots.get(agent) ?? 0
      if (!next || used >= (this.config.historyReplayConcurrency ?? 4)
        || load.bytes + next.bytes > (this.config.historyReplayOverlapBytes ?? 0)) break
      load.waiting.shift()
      load.bytes += next.bytes
      this.windowSlots.set(agent, used + 1)
      next.start()
    }
    if (process.env.DSH_HISTORY_DIAGNOSTICS === '1') {
      process.stderr.write(`DSH_HISTORY_DIAG_ONLINE ${JSON.stringify({
        slots: this.windowSlots.get(agent) ?? 0, records: load.count, bytes: load.bytes,
      })}\n`)
    }
    if (!load.count) this.onlineLoad.delete(agent)
  }

  private beginWindow(agent: Agent, slots: number, owner: { signal: AbortSignal } | { releaseLoad: () => void }) {
    const signal = 'signal' in owner ? owner.signal : undefined
    const previous = this.admissions.get(agent)
    const abort = previous?.abort ?? new AbortController()
    const operation = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
    operation.throwIfAborted()
    const release = Promise.withResolvers<undefined>()
    const ready = Promise.resolve(previous?.settled).then(() => release.promise)
    const window: NonNullable<ReturnType<typeof this.windowContext.getStore>> = {
      agent, tail: ready, signal: operation, ...(signal ? { evidence: [] } : {}),
    }
    const indexed = ready.then(async () => {
      await window.tail
      operation.throwIfAborted()
      if (window.error === undefined) return
      if (window.evidence && window.gaps && retryableIndexFailure(window.error)) {
        // The turn still owns its ordered slot. Later decisions may run, but their writes cannot pass it.
        const gaps = window.gaps
        const events = window.evidence.filter((event) => {
          if (event.type === 'continuum/memory-record') return gaps.get(event.data.record.id) === event.data.record.revision
          if (event.type === 'continuum/memory-index') return gaps.has(event.data.entry.id)
          if (event.type === 'continuum/memory-index-queued') return gaps.has(event.data.recordId)
          return event.type === 'continuum/memory-index-rebuilt'
            && event.data.appliedRecords?.some(row => gaps.has(row.recordId))
        })
        const evidence = replayWriteEvidence(agent.session.id, events)
        if (evidence.records.size === gaps.size) {
          const result = await this.scheduleRepair(agent, events, operation, false)
          if (result.complete) return
          if (result.transient) {
            window.recheck = async () => {
              operation.throwIfAborted()
              if (this.earlyRetry.has(agent)) return false
              this.earlyRetry.add(agent)
              return (await this.scheduleRepair(agent, events, operation, false)).complete
            }
          }
        }
      }
      throw new Error('Replay index is unconfirmed', { cause: window.error })
    })
    // Observe rejection immediately, even if the SDK is still waiting for an earlier window.
    const settled = ('releaseLoad' in owner ? indexed.finally(owner.releaseLoad) : indexed).catch(() => {})
    this.admissions.set(agent, signal ? { settled, abort } : {
      settled, abort, readable: previous?.readable ?? previous?.settled ?? Promise.resolve(),
    })
    if (signal) this.windowSlots.set(agent, (this.windowSlots.get(agent) ?? 0) + slots)
    const finish = () => {
      release.resolve(undefined)
      const remaining = (this.windowSlots.get(agent) ?? slots) - slots
      if (remaining) this.windowSlots.set(agent, remaining)
      else this.windowSlots.delete(agent)
    }
    return { window, indexed, finish }
  }

  private queueLiveAdmission(
    agent: Agent, origin: 'user-message' | 'execution', bytes: number, count: number,
    work?: (signal: AbortSignal, current: () => boolean) => Promise<void>,
  ): void {
    const online = this.config.admission === 'user-message' && this.scoped && this.state().mode === 'active'
      && !this.replayAdmissionSessions.has(agent.session) && !this.disposedAgents.has(agent)
    const load = this.onlineLoad.get(agent) ?? { count: 0, bytes: 0, waiting: [] }
    const limit = this.config.historyReplayOverlapBytes ?? 0
    const fits = online && limit > 0 && load.count + count <= (this.config.maxPendingWrites ?? 256) && bytes <= limit
    const releaseLoad = () => {
      load.count -= count
      load.bytes -= bytes
      this.admitWaiting(agent)
    }
    const previous = this.admissions.get(agent)
    if (!work) {
      // The local document is already queued. Account for it until settlement without claiming a Jev slot.
      if (!online || !previous) return
      if (!fits || load.waiting.length || load.bytes + bytes > limit) {
        this.admissions.set(agent, { ...previous, readable: previous.settled })
        return
      }
      this.onlineLoad.set(agent, load)
      load.count += count
      load.bytes += bytes
      this.admitWaiting(agent)
      void previous.settled.then(releaseLoad, releaseLoad)
      return
    }
    const fresh = online ? this.controller(agent).captureAdmissionGeneration() : undefined
    const current = () => !fresh || (!this.disposedAgents.has(agent) && this.permitted('index') && fresh())
    if (!fits) {
      const abort = previous?.abort ?? new AbortController()
      const settled = Promise.resolve(previous?.settled).then(async () => {
        if (origin === 'execution') await Promise.resolve() // Leave Session event publication before appending.
        if (current()) await work(abort.signal, current)
      }).catch((error: unknown) => {
        if (!abort.signal.aborted) this.ctx.logger.warn(`continuum ${origin} admission failed: ${errorMessage(error)}`)
      })
      const readable = origin === 'user-message' && !online && this.config.candidatePool !== 'hybrid'
        ? previous?.readable ?? previous?.settled ?? Promise.resolve() : settled
      this.admissions.set(agent, { settled, abort, readable })
      return
    }
    this.onlineLoad.set(agent, load)
    const { window, indexed, finish } = this.beginWindow(agent, 1, { releaseLoad })
    load.count += count
    const start = () => {
      // Do not re-enter Session.append during event publication.
      void Promise.resolve().then(() => {
        window.signal.throwIfAborted()
        if (!current()) return
        return this.windowContext.run(window, () => work(window.signal, current))
      }).catch((error: unknown) => { window.error = error }).finally(() => {
        finish()
        this.admitWaiting(agent)
      })
    }
    load.waiting.push({ bytes, start })
    this.admitWaiting(agent)
    void indexed.catch((error: unknown) => {
      if (!window.signal.aborted) this.ctx.logger.warn(`Background memory work is incomplete: ${errorMessage(error)}`)
    })
  }

  async admitReplayWindow(agent: Agent, scope: ReplayAdmissionScope, write: () => Promise<void>, signal: AbortSignal):
  Promise<{ indexed: Promise<void>; recheck?: () => Promise<boolean> }> {
    const slots = scope.concurrency ?? 0
    const used = this.windowSlots.get(agent) ?? 0
    if (this.onlineLoad.has(agent) || !this.replayIndexOverlapBytes() || !Number.isSafeInteger(slots)
      || slots < 1 || used + slots > (this.replayAdmissionLimit() ?? 0)) {
      throw new RangeError('Fresh replay exceeded the available admission limit')
    }
    const session = agent.session
    if (this.config.sharing === 'scoped') this.isolateReplay(session)
    const { window, indexed, finish } = this.beginWindow(agent, slots, { signal })
    const operation = window.signal
    this.replayAdmissionSessions.add(session)
    try {
      const sources: SessionEvent[] = []
      this.freshSources.set(session, sources)
      let written: Promise<void>
      try {
        written = write()
      } finally {
        this.freshSources.delete(session)
      }
      await written
      if (!sources.length || sources[0]?.seq !== Number(scope.afterSeq) + 1) throw new Error('Fresh replay source boundary changed')
      operation.throwIfAborted()
      await this.windowContext.run(window, () => this.replayHistory(agent, operation, scope, sources))
      return { indexed, recheck: async () => {
        const check = window.recheck
        delete window.recheck
        return check ? check() : false
      } }
    } finally {
      finish()
      if (!this.windowSlots.has(agent)) this.replayAdmissionSessions.delete(session)
    }
  }

  async admitReplayedHistory(agent: Agent, scope?: ReplayAdmissionScope, write?: () => Promise<void>, signal?: AbortSignal,
    nextWindow?: () => Promise<void>): Promise<void> {
    const concurrency = scope?.concurrency
    if (concurrency !== undefined && (!Number.isSafeInteger(concurrency) || concurrency < 1
      || concurrency > (this.replayAdmissionLimit() ?? 0))) {
      throw new RangeError('Requested history replay concurrency is not supported by this memory service')
    }
    if (this.config.sharing === 'scoped') this.isolateReplay(agent.session)
    const previous = this.admissions.get(agent)
    const abort = previous?.abort ?? new AbortController()
    const operation = signal === undefined ? abort.signal : AbortSignal.any([abort.signal, signal])
    const settled = Promise.resolve(previous?.settled).then(async () => {
      operation.throwIfAborted()
      if (write !== undefined) this.replayAdmissionSessions.add(agent.session)
      try {
        if (nextWindow === undefined) {
          await write?.()
          operation.throwIfAborted()
          await this.replayHistory(agent, operation, scope)
          return
        }
        if (!write || !scope?.concurrency || !this.replayIndexOverlapBytes()) {
          throw new Error('Paired replay requires two fresh windows and an isolated hybrid index')
        }
        const start = Promise.withResolvers<void>()
        const first = { tail: start.promise, signal: operation }
        try {
          this.replayIndexTails.set(agent, first)
          try {
            await write()
            operation.throwIfAborted()
            await this.replayHistory(agent, operation, scope)
          } finally {
            this.replayIndexTails.delete(agent)
            start.resolve()
          }
          // The second window uses the ordinary queue behind this admission. Only its judgements run ahead.
          operation.throwIfAborted()
          const afterSeq = SessionSeq(Number(agent.session.seq) - 1)
          await nextWindow()
          operation.throwIfAborted()
          await this.replayHistory(agent, operation, { ...scope, afterSeq })
        } finally {
          await first.tail
        }
      } finally {
        if (write !== undefined) this.replayAdmissionSessions.delete(agent.session)
      }
    })
    this.admissions.set(agent, { settled, abort })
    try {
      await settled
    } catch (error: unknown) {
      // Preserve the original error for this caller, not as the predecessor of a future recovery.
      if (this.admissions.get(agent)?.settled === settled) this.admissions.delete(agent)
      throw error
    }
  }

  appendReusedReplayEvidence(agent: Agent, input: {
    readonly sourceSessionId: SessionId
    readonly sourceEvents: readonly SessionEvent[]
    readonly sourceSeqs: readonly (readonly [SessionSeq, SessionSeq])[]
  }): ReusedReplayEvidenceCounts {
    if (!this.state().enabled || !this.permitted('index')) throw new Error('reused history has no authorized memory index')
    const baseScope = this.config.scopes[0]
    if (baseScope === undefined || this.config.scopes.length !== 1) {
      throw new Error('reused history requires exactly one configured base namespace')
    }
    return rebindReplayEvidence({
      session: agent.session, ...input, baseScope, hybrid: this.config.candidatePool === 'hybrid',
      place: (record, origin, publication) => this.place(agent.session, record, origin, publication), warn: warn(this.ctx),
    })
  }

  private async replayHistory(agent: Agent, signal: AbortSignal, scope?: ReplayAdmissionScope,
    captured?: readonly SessionEvent[]): Promise<void> {
    const session = agent.session
    // Constructor seeds do not publish session/event. Replay their source facts
    // through the same admission methods used by live events, before the current
    // query is delivered; memory events appended during replay are not sources.
    // oxlint-disable-next-line typescript/no-deprecated -- Replay reads the newly created Agent's durable seed.
    const sources = captured ?? session.snapshotEvents(scope === undefined ? undefined : SessionLogOffset(Number(scope.afterSeq) + 1))
    const writes = replayWriteEvidence(session.id, sources)
    if (scope?.settledReuse) writes.settledReuse = true
    // An interrupted pair may have committed both windows without publishing progress. Check the
    // current database, not just past completion events, before skipping its derived writes.
    if (writes.records.size && this.config.candidatePool === 'hybrid' && this.replayAdmissionSessions.has(session)
      && this.config.recoveryManifestPath === undefined && this.config.evidenceCoverageMode === 'active') {
      writes.verifiedHybrid = (await this.reconcileReplayIndexes(agent, sources, signal)).complete
    }
    const started = process.env.DSH_HISTORY_DIAGNOSTICS === '1' ? performance.now() : undefined
    const sample = started === undefined ? undefined : (phase: string, processed: number, total: number): void => {
      const { heapUsed, heapTotal, external, rss } = process.memoryUsage()
      process.stderr.write(`DSH_HISTORY_DIAG_ADMISSION ${JSON.stringify({
        phase, processed, total, elapsedMs: Math.round(performance.now() - started), heapUsed, heapTotal, external, rss,
      })}\n`)
    }
    const requestLimit = scope?.concurrency
    // Each turn can contribute both a user classification and an execution judgement. A
    // resumed window may contain many of each; never grant the full limit to both queues.
    const split = requestLimit !== undefined && requestLimit > 1 && writes.userSources.length > 0
      && sources.some(event => event.type === 'assistant/message')
    const userSlots = split ? Math.min(writes.userSources.length, Math.ceil(requestLimit / 2)) : requestLimit
    const executionSlots = split && userSlots !== undefined ? requestLimit - userSlots : requestLimit
    const rows = requestLimit === undefined ? 1 : this.replayBatchSize()
    const userAdmission = this.replayUserMessages(agent, session, sources, signal, sample, writes, scope,
      userSlots === undefined ? undefined : userSlots * rows)
    const overlap = requestLimit !== 1 && (this.config.admission ?? 'explicit') === 'user-message' && writes.userSources.length > 0
      && this.ctx.get('continuumMemoryAdmitter')?.classifyStoredMessage !== undefined
    if (!overlap) {
      await userAdmission
      await this.replayExecutionFacts(agent, sources, signal, sample, writes, scope)
      return
    }
    // A cancelled window still owns both judgements until they settle. Observe the original
    // promise immediately, even while the execution judge is not yet ready to commit.
    const results = await Promise.allSettled([
      userAdmission,
      this.replayExecutionFacts(agent, sources, signal, sample, writes, scope, userAdmission, executionSlots),
    ])
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }

  /** Admit replayed users while independent execution judgements may overlap. */
  private async replayUserMessages(
    agent: Agent,
    session: Session,
    sources: readonly SessionEvent[],
    signal: AbortSignal,
    sample: ((phase: string, processed: number, total: number) => void) | undefined,
    writes: ReturnType<typeof replayWriteEvidence>,
    scope?: ReplayAdmissionScope,
    limit = this.config.historyReplayConcurrency ?? 4,
  ): Promise<void> {
    sample?.('user_messages_start', 0, sources.length)
    const users = writes.userSources
    const current = scope?.concurrency !== undefined && users.length ? this.controller(agent).captureAdmissionGeneration() : undefined
    const admitter = this.ctx.get('continuumMemoryAdmitter')
    const checkGrant = () => {
      signal.throwIfAborted()
      if (current && (!current() || !this.permitted('index') || !sameService(this.ctx.get('continuumMemoryAdmitter'), admitter))) {
        throw new Error('Replay admission changed before the user batch could be confirmed')
      }
    }
    // Reserve a whole paired request at once. A completed suffix cannot pass an unsettled prefix.
    const width = scope?.concurrency === undefined ? limit : Math.min(limit, Math.max(1, this.replayBatchSize()))
    const slots = Math.max(1, Math.floor(limit / width))
    const pending: Promise<() => void>[] = []
    const start = async (offset: number) => {
      const group = users.slice(offset, offset + width).flatMap((event) => {
        const prior = writes.userMessages.get(event.seq)
        const writeId = prior?.writeId ?? replayWriteId(scope, event.seq) ?? randomUUID()
        try {
          if (prior !== undefined && replayWriteComplete(prior, writes.results)) {
            this.resumeSettledIndexes(agent, prior, writes)
          } else {
            this.admitUserMessage(session, event, writeId, writes)
          }
          return [{ event, writeId }]
        } catch (error: unknown) {
          this.ctx.logger.warn(`continuum replay admission failed: ${String(error)}`)
          return []
        }
      })
      const judged = await Promise.allSettled(group.map(({ event, writeId }) =>
        this.judgeReplayedUser(agent, event, writeId, writes, signal, sources)))
      return () => {
        checkGrant()
        for (const [index, item] of group.entries()) {
          const result = judged[index]
          if (result?.status === 'rejected') throw result.reason
          if (result?.value && this.permitted('index') && this.permitted('sendToJev')) {
            this.commitReplayedUserTags(agent, item.event, item.writeId, result.value, writes)
          }
        }
        sample?.('user_messages_progress', Math.min(offset + width, users.length), users.length)
      }
    }
    try {
      for (let offset = 0; offset < users.length; offset += width) {
        if (pending.length === slots) {
          const commit = await pending.shift()
          commit?.()
        }
        checkGrant()
        pending.push(start(offset))
      }
      for (const result of pending) (await result)()
    } finally {
      await Promise.allSettled(pending)
    }
    sample?.('user_messages_end', users.length, users.length)
  }

  /** Judge one replayed user without publishing its label ahead of earlier sources. */
  private async judgeReplayedUser(
    agent: Agent,
    event: SessionEvent<'user/message'>,
    writeId: string,
    writes: ReturnType<typeof replayWriteEvidence>,
    signal: AbortSignal,
    sources: readonly SessionEvent[],
  ): Promise<ContinuumAdmittedMemory | undefined> {
    const admitter = this.ctx.get('continuumMemoryAdmitter')
    if (!this.permitted('sendToJev') || !this.permitted('index')) return undefined
    const classify = admitter?.classifyStoredMessage?.bind(admitter)
    if (classify === undefined) return undefined
    const id = createMemoryId(`${String(agent.session.id)}:${String(event.seq)}`)
    const record = this.storeFor(agent).get(id)
    if (!record || record.status !== 'active' || record.revision !== 1 || record.content !== memorySourceText(event)
      || !this.readable(agent.session).includes(record.scope)) return undefined
    const existing = writes.l1.get(id)
    if (existing?.data.writeId === writeId && existing.data.entry.taxonomy !== undefined) return undefined
    if (writes.settledReuse) throw new Error('reused replay is missing its settled user classification')
    const isCurrent = (): boolean => !signal.aborted && !this.disposedAgents.has(agent) && this.state().enabled
      && this.permitted('sendToJev') && sameService(this.ctx.get('continuumMemoryAdmitter'), admitter) && this.storeFor(agent).get(id) === record
    try {
      const judged = await classify(agent, { id, content: record.content }, writeId, isCurrent, signal, sources)
      if (!isCurrent() || judged?.id !== id || judged.taxonomy === undefined) return undefined
      return judged
    } catch (error: unknown) {
      if (!signal.aborted) this.ctx.logger.warn(`continuum replay classification failed: ${errorMessage(error)}`)
      return undefined
    }
  }

  /** Commit replayed labels in source order and queue hybrid tags after their records. */
  private commitReplayedUserTags(
    agent: Agent,
    event: SessionEvent<'user/message'>,
    writeId: string,
    judged: ContinuumAdmittedMemory,
    writes: ReturnType<typeof replayWriteEvidence>,
  ): void {
    const id = createMemoryId(`${String(agent.session.id)}:${String(event.seq)}`)
    const record = this.storeFor(agent).get(id)
    if (!record || record.status !== 'active' || record.revision !== 1 || record.content !== memorySourceText(event)
      || !this.readable(agent.session).includes(record.scope) || judged.id !== id || judged.taxonomy === undefined) return
    try {
      const index = appendMemoryIndexEvent(agent.session, {
        id, scope: record.scope, source: { sessionId: agent.session.id, eventSeq: event.seq },
        ...indexClassification(record, judged),
      }, { source: 'user-message', tagSource: 'reflex' }, { writeId, origin: 'user-message' })
      this.projectionFor(agent, this.switchConfig()).tags.add(index.data.entry)
      writes.l1.set(id, index)
      this.queueHybridTagRecovery(agent, index.data)
    } catch (error: unknown) {
      this.ctx.logger.warn(`continuum replay label commit failed: ${errorMessage(error)}`)
    }
  }

  private async replayExecutionFacts(
    agent: Agent,
    sources: readonly SessionEvent[],
    signal: AbortSignal,
    sample: ((phase: string, processed: number, total: number) => void) | undefined,
    writes: ReturnType<typeof replayWriteEvidence>,
    replayScope?: ReplayAdmissionScope,
    commitAfter?: Promise<void>,
    limit = replayScope?.concurrency ?? this.config.historyReplayConcurrency ?? 4,
  ): Promise<void> {
    if ((this.config.executionAdmission ?? 'off') !== 'verified' || !this.state().enabled) {
      await commitAfter
      return
    }
    sample?.('execution_scan_start', 0, sources.length)
    const scope = this.config.scopes[0]
    const admitter = this.ctx.get('continuumMemoryAdmitter')
    const judgeExecution = this.permitted('sendToJev') && this.permitted('index') ? admitter?.judgeExecution?.bind(admitter) : undefined
    const batchSize = replayScope?.concurrency === undefined ? 1 : admitter?.replayBatchSize ?? 1
    const steps: ReplayStep[] = []
    let scannedSteps = 0
    let candidatesPublished = 0
    let judgedSteps = 0
    let committedSteps = 0
    let windowNumber = 0
    let firstStepReadyAt = 0
    let pendingCommit = commitAfter
    let commitFailure: { error: unknown } | undefined
    const settleWindow = async (): Promise<void> => {
      let judgementsStarted = 0
      let judgementsRejected = 0
      let judgementsCancelled = 0
      let dispatchAt = 0
      if (scope !== undefined && judgeExecution !== undefined) {
        const eligible = steps.filter(step => !signal.aborted && !step.opened.signal.aborted && step.candidates.length > 0)
        // Each candidate fact must precede its own prepared and settled receipts.
        for (const step of eligible) {
          if (step.candidatesPublished) continue
          const session = agent.session
          const triggerRef: MemoryWriteTriggerRef = {
            sessionId: session.id, eventSeq: SessionSeq(step.stepEndSeq), eventType: 'step/end',
          }
          const window: MemoryWriteWindowFact = {
            kind: 'execution', stepStartSeq: SessionSeq(step.opened.seq), stepEndSeq: SessionSeq(step.stepEndSeq),
          }
          step.candidatesPublished = this.writeExecutionCandidates(
            agent, session, step.writeId, triggerRef, window, 'candidates_ready', undefined,
            executionCandidateFacts(session, step.sourceScan), [], step.sourceScan,
          )
          if (++candidatesPublished % 256 === 0) sample?.('execution_candidates_progress', candidatesPublished, scannedSteps)
        }
        if (sample !== undefined) dispatchAt = performance.now()
        await Promise.all(eligible.map(async (step) => {
          const cancelled = () => signal.aborted || step.opened.signal.aborted
          if (cancelled()) return
          if (this.config.fullTextSources?.length) {
            step.originals = await this.indexOriginals(agent, scope, step.sourceScan, step.stepEndSeq, step.writeId, signal)
          }
          const resumed = this.indexOnlyJudgement(agent, step)
          if (resumed !== undefined) {
            step.judge = () => Promise.resolve(resumed)
            return
          }
          if (writes.settledReuse) throw new Error('reused replay is missing its settled execution judgement')
          judgementsStarted += 1
          try {
            const judged = await judgeExecution(agent, {
              candidates: step.candidates.filter(row => !step.sourceScan.readbacks.has(row.seq)),
              isCurrent: () => !cancelled()
                && !this.disposedAgents.has(agent) && this.state().enabled,
              writeId: step.writeId,
              ...(step.recoveryEvents === undefined ? {} : { recoveryEvents: step.recoveryEvents }),
            }, signal)
            step.judge = () => Promise.resolve(judged)
          } catch (error: unknown) {
            if (cancelled()) judgementsCancelled += 1
            else judgementsRejected += 1
            step.judge = () => Promise.reject(error instanceof Error ? error : new Error(String(error)))
          }
          if (++judgedSteps % 256 === 0) sample?.('execution_judges_progress', judgedSteps, scannedSteps)
        }))
      }
      const windowSteps = [...steps]
      steps.length = 0
      const commit = async (): Promise<void> => {
        const commitAt = sample === undefined ? 0 : performance.now()
        for (const step of windowSteps) {
          await this.admitStepFacts(agent, step.opened, step.stepEndSeq, scope, signal, step)
          if (++committedSteps % 256 === 0) sample?.('execution_commit_progress', committedSteps, scannedSteps)
        }
        if (sample !== undefined) {
          process.stderr.write(`DSH_HISTORY_DIAG_WINDOW ${JSON.stringify({
            window: ++windowNumber, steps: windowSteps.length, judgementsStarted, judgementsRejected, judgementsCancelled,
            preDispatchMs: judgementsStarted === 0 ? 0 : Math.round(dispatchAt - firstStepReadyAt),
            admitterMs: judgementsStarted === 0 ? 0 : Math.round(commitAt - dispatchAt),
            commitMs: Math.round(performance.now() - commitAt),
          })}\n`)
        }
      }
      if (pendingCommit === undefined) await commit()
      else {
        // This window can fail while the next judgement is pending. Stop later writes
        // at the first failure and return that failure to the replay caller.
        pendingCommit = pendingCommit.then(() => commitFailure ? undefined : commit())
          .catch((error: unknown) => { commitFailure = { error } })
      }
    }

    let opened: OpenStep | undefined
    let sourceStart = 0
    for (const [sourceIndex, event] of sources.entries()) {
      if (signal.aborted) break
      if (event.type === 'step/start') {
        sourceStart = sourceIndex
        opened = {
          seq: Number(event.seq), turn: event.data.turn, step: event.data.step,
          signal: this.turnSignals.get(agent) ?? new AbortController().signal,
        }
        continue
      }
      if (event.type !== 'step/end' || opened === undefined) continue
      const stepEndSeq = Number(event.seq)
      const prior = writes.execution.get(event.seq)
      if (prior !== undefined && replayWriteComplete(prior, writes.results)) {
        this.resumeSettledIndexes(agent, prior, writes)
        opened = undefined
        continue
      }
      const sourceScan = scanExecutionWindow(sources.slice(sourceStart, sourceIndex + 1), opened.seq, stepEndSeq)
      // A multi-output step can require several distinct provider calls. Do not count it as a single coalescible row.
      const standalone = batchSize > 1 && (sourceScan.candidates.length !== 1 || sourceScan.candidates[0]?.role !== 'assistant')
      if (standalone && steps.length) await settleWindow()
      if (steps.length === 0 && sample !== undefined) firstStepReadyAt = performance.now()
      steps.push({
        opened, stepEndSeq, writeId: prior?.writeId ?? replayWriteId(replayScope, event.seq) ?? randomUUID(),
        sourceScan, candidates: sourceScan.candidates,
        ...(prior?.status === 'candidates_ready' ? { candidatesPublished: true, recoveryEvents: sources, recoveryWrites: writes } : {}),
      })
      opened = undefined
      if (++scannedSteps % 256 === 0) sample?.('execution_scan_progress', scannedSteps, sources.length)
      if (standalone || steps.length === limit * batchSize) await settleWindow()
    }
    if (steps.length > 0 && !signal.aborted) await settleWindow()
    if (pendingCommit !== undefined) await pendingCommit
    if (commitFailure) throw commitFailure.error
    sample?.('execution_scan_end', scannedSteps, sources.length)
    sample?.('execution_candidates_end', candidatesPublished, scannedSteps)
    sample?.('execution_judges_end', judgedSteps, scannedSteps)
    sample?.('execution_commit_end', committedSteps, scannedSteps)
  }

  create(agent: Agent, record: NewMemoryRecord, publication?: MemoryPublication): MemoryRecord {
    // A caller-owned transition is its own trigger: no automatic entry, and no candidate or result event to write.
    const attempt = this.createAttempt(agent, record, { writeId: randomUUID(), origin: 'explicit', attemptId: randomUUID() }, false, publication)
    if (attempt.attempt.appendStatus !== 'accepted') throw new Error('Memory record append failed')
    return attempt.created
  }

  supersede(agent: Agent, id: MemoryId, expectedRevision: number, replacement: NewMemoryRecord): MemoryRecord {
    const store = this.storeFor(agent)
    const previous = store.get(id)
    const placed = this.place(agent.session, replacement, 'explicit', previous && memoryPublication(previous))
    const attribution = this.config.candidatePool === 'hybrid'
      ? { writeId: randomUUID(), attemptId: randomUUID(), origin: 'explicit' as const } : undefined
    const next = store.supersede(id, expectedRevision, placed, (draft) => {
      appendMemoryRecordEvent(agent.session, 'supersede', draft, previous, attribution)
    })
    this.invalidateReaders(agent.session, previous)
    if (attribution && previous) this.queueHybridTransition(agent, next, previous, attribution)
    else this.controller(agent).supersede(next)
    return next
  }

  deactivate(agent: Agent, id: MemoryId, expectedRevision: number): MemoryRecord {
    const store = this.storeFor(agent)
    const previous = store.get(id)
    const attribution = this.config.candidatePool === 'hybrid'
      ? { writeId: randomUUID(), attemptId: randomUUID(), origin: 'explicit' as const } : undefined
    const next = store.deactivate(id, expectedRevision, (draft) => {
      appendMemoryRecordEvent(agent.session, 'deactivate', draft, previous, attribution)
    })
    this.invalidateReaders(agent.session, previous)
    if (attribution && previous) this.queueHybridTransition(agent, next, previous, attribution)
    else {
      const controller = this.controller(agent)
      controller.observe(next)
      controller.invalidate()
    }
    return next
  }

  whenSettled(agent: Agent): Promise<void> {
    return this.admissions.get(agent)?.settled ?? Promise.resolve()
  }

  private readonly indexFailures = new WeakMap<Agent, Map<MemoryId, ReturnType<typeof indexFailureFact>>>()
  /** A deferred readback spends the extra final retry, never a second budget. */
  private readonly earlyRetry = new WeakSet<Agent>()
  private readonly repairReceipts = new WeakMap<Session, SessionEvent[]>()
  private readonly repairs = new WeakMap<Agent, {
    events: readonly SessionEvent[]
    done: Promise<{ complete: boolean; changed: boolean; transient?: boolean }>
  }>()

  async reconcileReplayIndexes(agent: Agent, events: readonly SessionEvent[], signal: AbortSignal) {
    const result = await this.scheduleRepair(agent, events, signal, true)
    const failures = this.indexFailures.get(agent)
    return failures?.size ? { ...result, indexFailures: Array.from(failures.values(), failure => ({ ...failure })) } : result
  }

  private async scheduleRepair(agent: Agent, events: readonly SessionEvent[], signal: AbortSignal, final: boolean) {
    signal.throwIfAborted()
    const prior = this.repairs.get(agent)
    if (prior?.events === events) {
      const result = await prior.done
      signal.throwIfAborted()
      return result
    }
    const done = Promise.resolve(prior?.done).then(async () => {
      signal.throwIfAborted()
      if (final) this.repairReceipts.set(agent.session, [])
      try {
        return await this.repairIndexes(agent, events, signal, final && !this.earlyRetry.has(agent))
      } finally {
        if (final) {
          this.repairReceipts.delete(agent.session)
          this.earlyRetry.delete(agent)
        }
      }
    })
    this.repairs.set(agent, { events, done })
    try {
      return await done
    } finally {
      if (this.repairs.get(agent)?.done === done) this.repairs.delete(agent)
    }
  }

  private async repairIndexes(
    agent: Agent, events: readonly SessionEvent[], signal: AbortSignal, retry: boolean,
  ): Promise<{ complete: boolean; changed: boolean; transient?: boolean }> {
    if (this.config.candidatePool !== 'hybrid') return { complete: true, changed: false }
    const evidence = replayWriteEvidence(agent.session.id, events)
    const projection = this.storeFor(agent)
    const scopes = this.readable(agent.session)
    const active = () => !signal.aborted && !this.disposedAgents.has(agent) && this.state().enabled && this.permitted('index')
    let changed = false
    const retryAllowed = (record: MemoryRecord) => {
      const failure = this.indexFailures.get(agent)?.get(record.id)
      return !failure || failure.revision !== record.revision
        || !['invalid', 'budget', 'cancelled', 'disposed', 'identity-mismatch', 'version-mismatch', 'revision-conflict',
          'dedup-conflict', 'schema-mismatch', 'source-missing', 'incomplete-contribution', 'corrupt'].includes(failure.kind)
    }
    const records = [...evidence.records.values()]
    const width = this.config.maxPool ?? this.config.maxCandidates
    try {
      for (let start = 0; start < records.length; start += width) {
        signal.throwIfAborted()
        if (!active()) return { complete: false, changed }
        const rows = records.slice(start, start + width)
        const keys = rows.map(({ data: { record } }) => ({ recordId: record.id, revision: record.revision }))
        let opened: IndexLease
        try {
          opened = await this.hybridStoreFor(agent, 'readers')
        } catch (error: unknown) {
          // No committed algorithm exists when the first document failed before opening SQLite.
          const seed = rows[0]?.data
          if (!(error instanceof Bm25StoreError) || error.code !== 'not-found' || this.config.recoveryManifestPath
            || !seed?.writeId || !seed.attemptId || !seed.origin || evidence.applied.size || !active()) throw error
          const record = projection.get(seed.record.id)
          if (!record || !retryAllowed(record) || record.status !== 'active' || record.revision !== seed.record.revision || record.content !== seed.record.content
            || !scopes.includes(record.scope) || record.scope !== seed.record.scope
            || !evidence.queued.has(recordIndexKey(record.id, record.revision))
            || record.sourceRefs.some(ref => ref.sessionId !== agent.session.id)) throw error
          const { writeId, attemptId, origin } = seed
          await this.indexHybridCreate(agent, record, { writeId, attemptId, origin }, signal)
          changed = true
          opened = await this.hybridStoreFor(agent, 'readers')
        }
        using lease = opened
        const { store } = lease
        const sources = await store.readSources(scopes, keys)
        const labels = new Map((await store.readTags(scopes, keys)).map(row => [row.key.recordId, row]))
        for (const { data } of rows) {
          const { id, revision } = data.record
          const { writeId, attemptId, origin } = data
          const record = projection.get(id)
          if (!active() || !record || record.status !== 'active' || record.revision !== revision || record.content !== data.record.content
            || !writeId || !attemptId || !origin || !scopes.includes(record.scope) || record.scope !== data.record.scope
            || record.sourceRefs.some(ref => ref.sessionId !== agent.session.id)) return { complete: false, changed }
          const key = recordIndexKey(id, revision)
          const applied = evidence.applied.get(key)
          const queued = evidence.queued.get(key)
          const refs = sources.filter(src => src.key.recordId === id && src.key.revision === revision && src.scope === record.scope)
          const projected = labels.get(id)
          const l1 = evidence.l1.get(id)?.data
          const taxonomy = l1?.entry.taxonomy
          const current = () => active() && projection.get(id) === record
          if (refs.length && (refs.length !== record.sourceRefs.length || !refs.every(src => record.sourceRefs.some(ref =>
            ref.sessionId === src.sessionId && ref.eventSeq === src.eventSeq)))) return { complete: false, changed }
          if (!refs.length && !queued) return { complete: false, changed }
          let confirmed = false
          if (!refs.length || !applied || (queued && applied.seq < queued.seq)) {
            const saved = await store.readback({ attemptId })
            if (!current()) return { complete: false, changed }
            if (saved) {
              if (!refs.length || !saved.record.complete || saved.record.scope !== record.scope || saved.record.key.recordId !== id
                || saved.record.key.revision !== revision || saved.writeId !== writeId || saved.attemptId !== attemptId
                || saved.record.status !== 'active') return { complete: false, changed }
            } else if (!refs.length) {
              if (!retryAllowed(record)) return { complete: false, changed }
              await this.indexHybridCreate(agent, record, { writeId, attemptId, origin }, signal)
              changed = confirmed = true
            } else return { complete: false, changed }
          }
          if (l1 && taxonomy) {
            if (!current() || l1.writeId !== writeId || l1.entry.scope !== record.scope || l1.entry.revision !== revision
              || !record.sourceRefs.some(ref => ref.sessionId === l1.entry.source.sessionId && ref.eventSeq === l1.entry.source.eventSeq)) {
              return { complete: false, changed }
            }
            if (projected) {
              if (projected.scope !== record.scope || projected.key.revision !== revision || !projected.complete
                || projected.taxonomy.sha256 !== taxonomy.sha256 || projected.taxonomy.version !== taxonomy.version
                || projected.tags.length !== l1.entry.tags.length || projected.tags.some(tag => !l1.entry.tags.includes(tag))) {
                return { complete: false, changed }
              }
            } else {
              if (!retryAllowed(record)) return { complete: false, changed }
              await this.indexHybridTags(agent, record, l1, signal)
              changed = confirmed = true
            }
          }
          if (!confirmed && (!applied || (queued && applied.seq < queued.seq))) {
            const snapshot = await store.readQueryState(scopes)
            if (!current()) return { complete: false, changed }
            agent.session.append('continuum/memory-index-rebuilt', {
              scope: 'bounded', indexedRecords: snapshot.activeRecords, pendingRecords: this.hybridPending, consumed: 1,
              appliedRecords: [{ recordId: id, revision }], startedAt: Date.now(), endedAt: Date.now(),
            })
            changed = true
          }
          const failure = this.indexFailures.get(agent)?.get(id)
          if (failure && failure.revision === revision) failure.recovered = true
        }
      }
      return { complete: active(), changed }
    } catch (error: unknown) {
      signal.throwIfAborted()
      if (retry && active() && retryableIndexFailure(error)) {
        // A failed acknowledgement is not proof of a missing document. Re-read before any retry.
        await new Promise<undefined>(resolve => setImmediate(resolve, undefined))
        signal.throwIfAborted()
        const applied = this.repairReceipts.get(agent.session) ?? []
        const result = await this.repairIndexes(agent, [...events, ...applied], signal, false)
        return { complete: result.complete, changed: changed || applied.length > 0 || result.changed }
      }
      this.ctx.logger.warn('Replay index reconciliation did not settle.')
      return { complete: false, changed, ...(retryableIndexFailure(error) ? { transient: true } : {}) }
    }
  }

  /** Resolve selected keys against both SQLite sources and complete durable Session logs. */
  async resolveRecordKeys(
    agent: Agent,
    keys: readonly RecordKey[],
    signal: AbortSignal,
  ): Promise<readonly ContinuumRecordResolution[]> {
    const chunkSize = this.config.maxPool ?? this.config.maxCandidates
    let opened: IndexLease
    try {
      opened = await this.hybridStoreFor(agent, 'readers')
    } catch (error) {
      signal.throwIfAborted()
      if (this.sessionIndexes && this.access(agent.session)?.isolated && error instanceof Bm25StoreError && error.code === 'not-found') {
        return keys.map(key => ({ key, unresolved: 'missing-source' as const }))
      }
      throw error
    }
    using lease = opened
    const { store } = lease
    const sources: Bm25StoredSource[] = []
    for (let offset = 0; offset < keys.length; offset += chunkSize) {
      signal.throwIfAborted()
      // maxPool bounds one route and one read, not the complete nine-route candidate union.
      const rows = await store.readSources(this.readable(agent.session), keys.slice(offset, offset + chunkSize))
      sources.push(...(this.access(agent.session)?.isolated ? rows.filter(row => row.sessionId === agent.session.id) : rows))
    }
    const users = new Map<SessionId, ReadonlyMap<SessionSeq, SessionEvent<'user/message'>>>()
    const projections = new Map<SessionId, MemoryRecordStore>()
    const failedSessions = new Set<SessionId>()
    const pending: MemorySourceRef[] = []
    const seenRefs = new Set<string>()
    for (const source of sources) {
      const refKey = JSON.stringify([source.sessionId, source.eventSeq])
      if (seenRefs.has(refKey)) continue
      seenRefs.add(refKey)
      const live = source.sessionId === agent.session.id ? agent.session : this.agentsBySession.get(source.sessionId)?.session
      if (live === undefined) pending.push({ sessionId: source.sessionId, eventSeq: source.eventSeq })
      else if (!users.has(source.sessionId)) {
        const facts = memorySources(live)
        users.set(live.id, new Map(facts.users))
        try {
          projections.set(live.id, facts.restore(live.id, undefined, this.historyMounts.get(live)))
        } catch {
          failedSessions.add(live.id)
        }
      }
    }
    if (pending.length > 0) {
      const persistence = this.ctx.get('sessionPersistence')
      if (persistence === undefined) {
        for (const ref of pending) failedSessions.add(ref.sessionId)
      } else {
        try {
          await readMemorySourceEvents(persistence, pending, signal, (sessionId, log) => {
            const messages = new Map<SessionSeq, SessionEvent<'user/message'>>()
            for (const event of log) if (event.type === 'user/message') messages.set(event.seq, event)
            users.set(sessionId, messages)
            try {
              projections.set(sessionId, foldMemoryRecordEvents(log, new MemoryRecordStore(), undefined, sessionId))
            } catch {
              failedSessions.add(sessionId)
            }
          })
        } catch {
          for (const ref of pending) failedSessions.add(ref.sessionId)
        }
      }
    }
    signal.throwIfAborted()
    const byRevision = Map.groupBy(sources, source => hybridRecordKey(source.key))
    return keys.map((key): ContinuumRecordResolution => {
      const matchedSources = byRevision.get(hybridRecordKey(key))
      if (!matchedSources) return { key, unresolved: 'missing-source' }
      for (const source of matchedSources) {
        if (failedSessions.has(source.sessionId)) continue
        const record = projections.get(source.sessionId)?.get(createMemoryId(key.recordId))
        if (record === undefined || record.revision !== key.revision || record.status !== 'active'
          || !this.readable(agent.session).includes(record.scope)) continue
        const complete = matchedSources.every(source => record.sourceRefs.some(ref =>
          ref.sessionId === source.sessionId && ref.eventSeq === source.eventSeq))
        if (this.access(agent.session) && (record.sourceRefs.length !== matchedSources.length
          || record.sourceRefs.some(ref => ref.sessionId !== source.sessionId))) continue
        if (complete && attachmentEvidenceMatches(record, users)) return { key, record }
      }
      return {
        key,
        unresolved: matchedSources.some(source => failedSessions.has(source.sessionId)) ? 'source-unavailable' : 'revision-mismatch',
      }
    })
  }

  /** Build the first hybrid stage without asking the selector to classify twice. */
  async beginHybridRecall(
    agent: Agent,
    ticket: ContinuumMemoryReadTicket,
    query: string,
    turn: number,
    step: number,
    signal: AbortSignal,
    readbacks: readonly MemoryCandidate[] = [],
    maxExcerptBytes = this.config.maxExcerptBytes,
  ): Promise<ContinuumHybridDraftStage | undefined> {
    const ranker = this.ctx.get('continuumTextRanker')
    if (!isHybridRanker(ranker)) throw new Error('Continuum hybrid recall requires a complete hybrid text ranker')
    const controller = this.controller(agent)
    const valid = controller.isCurrent(ticket) && ticket.principal.scopes.length > 0
    this.checkOperation(agent.session, 'recall', { ticket, turn, step, valid })
    if (!valid) return undefined
    const userPartition = ticket.principal.userPartition
    const indexPath = this.config.indexPath
    if (userPartition === undefined || indexPath === undefined) throw new Error('Continuum hybrid read has no trusted identity')
    let opened: IndexLease
    try {
      opened = await this.hybridStoreFor(agent, 'readers')
    } catch (error: unknown) {
      if (error instanceof Bm25StoreError && error.code === 'not-found') return undefined
      throw error
    }
    using lease = opened
    const { store } = lease
    // Rebuild only the local draft. Repeating selection would charge Jev again.
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted()
      if (!controller.isCurrent(ticket)) return undefined
      try {
        const stage = await this.readHybridDraft(store, ranker, agent, ticket, query, turn, step, signal, readbacks, maxExcerptBytes)
        if (stage) return stage
      } catch (error) {
        signal.throwIfAborted()
        if (!isSnapshotConflict(error)) throw error
      }
    }
    return undefined
  }

  private async readHybridDraft(
    store: ContinuumMemoryIndexStore, ranker: ContinuumHybridTextRanker, agent: Agent, ticket: ContinuumMemoryReadTicket,
    query: string, turn: number, step: number, signal: AbortSignal, readbacks: readonly MemoryCandidate[], maxExcerptBytes: number,
  ): Promise<ContinuumHybridDraftStage | undefined> {
    const controller = this.controller(agent)
    const userPartition = ticket.principal.userPartition
    if (userPartition === undefined) return undefined
    const snapshot = await store.readScopedQueryState(ticket.principal.scopes)
    const snapshotPath = store.path
    const currentSnapshot = async () => {
      if (!controller.isCurrent(ticket)) return false
      using current = await this.hybridStoreFor(agent, 'readers')
      return current.store.path === snapshotPath && await current.store.isQueryCurrent(ticket.principal.scopes, snapshot)
        && controller.isCurrent(ticket)
    }
    const configured = this.hybridRankingLimits()
    const policy = this.ctx.get('continuumMemorySelector')?.runtimeConfiguration?.()
    const limits = policy?.mode === 'active' && policy.selection === 'rank' && policy.evidenceSelection
      ? { ...configured, rankAll: true, maxPool: Math.max(configured.maxPool, snapshot.activeRecords) } : configured
    const rootSessionId = this.rootSessionFor(agent.session)
    const authorized = this.config.evidenceRecall || this.config.evidenceCoverageMode === 'active'
      || this.config.evidencePlan?.mode === 'active' || this.access(agent.session)
      ? controller.authorizedCorpus(ticket)?.filter(record => record.sourceRefs.every(ref => ref.sessionId === agent.session.id)) ?? []
      : undefined
    const verified: MemoryCandidate[] = []
    if (authorized && readbacks.length && step > 1 && limits.maxRerankCandidates > 1) {
      const offered = readbacks.slice(0, limits.maxRerankCandidates - 1).filter((candidate) => {
        const record = candidate.record
        if (candidate.id !== record.id || !authorized.includes(record) || record.sourceRefs.length !== 1) return false
        const source = memorySources(agent.session).users.get(record.sourceRefs[0].eventSeq)
        return source?.data.source.kind === 'user' && memorySourceText(source) === record.content
          && candidate.excerptStart >= 0 && candidate.excerptEnd <= record.content.length && candidate.excerpt.length > 0
          && record.content.slice(candidate.excerptStart, candidate.excerptEnd) === candidate.excerpt
      })
      const indexed = await store.readSources(ticket.principal.scopes,
        offered.map(({ id, record }) => ({ recordId: id, revision: record.revision })),
      )
      for (const candidate of offered) {
        const record = candidate.record
        if (indexed.some(row => row.key.recordId === record.id && row.key.revision === record.revision
          && row.scope === record.scope && row.sessionId === agent.session.id && row.eventSeq === record.sourceRefs[0].eventSeq)) {
          verified.push(candidate)
        }
      }
      if (!await currentSnapshot()) return undefined
    }
    const historyBase = this.historyMounts.get(agent.session)?.base
    const request: HybridRecallRequest = {
      ...(authorized ? { authorized } : {}),
      ...(verified.length ? { readbacks: verified } : {}),
      selector: {
        ...(historyBase && { historyBase }),
        userPartition, algorithmVersion: store.algorithmVersion, indexPath: store.path,
        scopes: [...ticket.principal.scopes], snapshotVersion: snapshot.snapshotVersion, scopeFingerprint: snapshot.scopeFingerprint,
        currentSessionId: agent.session.id,
        ...(rootSessionId === undefined ? {} : { rootSessionId }),
      },
      query,
      metadata: metadataRequest(query, {
        now: Date.now(), maxPool: limits.maxPool, currentSessionId: agent.session.id,
        ...(rootSessionId === undefined ? {} : { rootSessionId }),
        turn, step,
      }).groups,
      limits,
    }
    const draft = await buildHybridDraft(ranker, request, signal)
    const tags = await store.readTags(ticket.principal.scopes, draft.candidateKeys)
    const resolved = await this.resolveRecordKeys(agent, draft.candidateKeys, signal)
    const records = new Map<string, MemoryRecord>()
    for (const item of resolved) if (item.record !== undefined) records.set(hybridRecordKey(item.key), item.record)
    const best = new Map<string, RankedRouteRow>()
    for (const route of draft.directRoutes) {
      for (const row of route.rows) {
        const id = hybridRecordKey(row.key)
        const previous = best.get(id)
        if (!previous || row.rank < previous.rank || (row.rank === previous.rank && row.score > previous.score)) best.set(id, row)
      }
    }
    if (request.authorized) {
      for (const row of draft.metadataRoute.rows) {
        const id = hybridRecordKey(row.key)
        if (row.matchedTerms.length && !best.has(id)) best.set(id, row)
      }
    }
    const candidates = draft.candidateKeys.flatMap((key): MemoryCandidate[] => {
      const id = hybridRecordKey(key)
      const record = records.get(id)
      if (record === undefined) return []
      const match = best.get(id)
      const candidate = rankedMemoryCandidate(record, match?.score ?? 0, maxExcerptBytes, match?.sourceSpans[0])
      return candidate === undefined ? [] : [candidate]
    })
    if (!await currentSnapshot()) return undefined
    const verifiedSources = async (proposals: readonly MemoryRecord[]): Promise<ReadonlySet<MemoryRecord>> => {
      const found = new Set<MemoryRecord>()
      if (!authorized || signal.aborted || !controller.isCurrent(ticket)) return found
      const live = new Set(controller.authorizedCorpus(ticket))
      const own = new Set(authorized)
      const selected = new Map<string, MemoryRecord>()
      for (const record of proposals) {
        if (!own.has(record) || !live.has(record) || record.sourceRefs.length !== 1) continue
        const original = memorySources(agent.session).users.get(record.sourceRefs[0].eventSeq)
        if (original?.data.source.kind !== 'user' || memorySourceText(original) !== record.content
          || !isDeepStrictEqual(agent.session.deriveEventMessage(original), original.data)) continue
        selected.set(record.id, record)
      }
      if (!selected.size) return found
      using reader = await this.hybridStoreFor(agent, 'readers')
      if (reader.store.path !== snapshotPath) return found
      const rows = await reader.store.readSources(ticket.principal.scopes,
        [...selected.values()].map(record => ({ recordId: record.id, revision: record.revision })))
      for (const row of rows) {
        const record = selected.get(row.key.recordId)
        if (record && row.key.revision === record.revision && row.scope === record.scope && row.sessionId === agent.session.id
          && row.eventSeq === record.sourceRefs[0].eventSeq) found.add(record)
      }
      if (!await reader.store.isQueryCurrent(ticket.principal.scopes, snapshot) || !controller.isCurrent(ticket)) found.clear()
      signal.throwIfAborted()
      return found
    }
    return { draft, request, candidates, maxExcerptBytes, activeRecords: snapshot.activeRecords, tags, currentSnapshot, verifiedSources }
  }

  /** Complete one existing draft and project only the bounded Jev candidate list. */
  async completeHybridRecall(
    agent: Agent,
    stage: ContinuumHybridDraftStage,
    categories: L1QueryCategories | undefined,
    signal: AbortSignal,
  ): Promise<ContinuumHybridCompletion> {
    const ranker = this.ctx.get('continuumTextRanker')
    if (!isHybridRanker(ranker)) throw new Error('Continuum hybrid recall requires a complete hybrid text ranker')
    using lease = await this.hybridStoreFor(agent, 'readers')
    const { store } = lease
    const scopes = stage.request.selector.scopes
    if (stage.request.selector.indexPath !== store.path || stage.request.selector.currentSessionId !== agent.session.id
      || scopes.some(scope => !this.readable(agent.session).includes(scope))) {
      throw new Error('The memory scope changed before retrieval completed')
    }
    const tags = await store.readTags(scopes, stage.draft.candidateKeys, categories === undefined ? undefined : {
      ...categories, limit: stage.request.limits.maxPool,
    })
    let plan = await completeHybridRecall(ranker, stage.draft, {
      ...stage.request, tags, ...(categories === undefined ? {} : { categories }),
    }, signal)
    const options = this.config.conflict
    const first = plan.jevCandidates[0]
    if (first !== undefined && plan.active && plan.capacityDrops.length > 0 && options?.singleWriter === true
      && options.writeMode === 'active' && options.calibrationVersion
      && !/\bas of\b|\bby then\b|截至|截止|当时已知/iu.test(stage.request.query)) {
      const backend: unknown = this.ctx.get('storage.backend.json')
      const anchor = stage.candidates.find(candidate => hybridRecordKey(first) === hybridRecordKey({
        recordId: candidate.id, revision: candidate.record.revision,
      }))?.record
      if (backend !== undefined && anchor !== undefined && anchor.sourceRefs.every(ref => ref.sessionId === agent.session.id)) {
        try {
          this.comparisonStore ??= openConflictStore(backend)
          const links = await (await this.comparisonStore).lookupPeers(this.conflictRecordIdentity(anchor))
          const linked = new Set(links.map(link => link.peer))
          const peers = stage.candidates.flatMap(({ record }) => record.scope === anchor.scope && record.status === 'active'
            && record.sourceRefs.every(ref => ref.sessionId === agent.session.id) && linked.has(this.conflictRecordIdentity(record))
            ? [{ recordId: String(record.id), revision: record.revision }] : [])
          signal.throwIfAborted()
          if (peers.length > 0 && (stage.currentSnapshot ? await stage.currentSnapshot()
            : (await store.readQueryState(scopes)).snapshotVersion === plan.snapshotVersion)) {
            plan = preferHybridPeer(plan, first, peers, stage.request.limits)
          }
        } catch (_error: unknown) {
          signal.throwIfAborted()
          this.ctx.logger.warn('Continuum could not verify the linked hybrid candidate.')
        }
      }
    }
    const alternatives: MemoryRecord[] = []
    const categoryMatches: MemoryRecord[] = []
    if (this.config.evidenceCoverageMode === 'active' && plan.active && categories?.tags.length
      && (this.config.maxEvidencePasses ?? 2) > 1 && stage.request.authorized) {
      const excluded = new Set([...plan.gateEvidence.excludedKeys, ...plan.jevCandidates].map(hybridRecordKey))
      const selected = new Set(categories.tags)
      const available = new Map(stage.request.authorized.map(record => [String(record.id), record]))
      const matches = tags.filter(tag => tag.complete && tag.userPartition === stage.request.selector.userPartition
        && tag.taxonomy.version === categories.taxonomy.version && tag.taxonomy.sha256 === categories.taxonomy.sha256
        && tag.tags.some(id => selected.has(id)) && !excluded.has(hybridRecordKey(tag.key))
        && available.get(tag.key.recordId)?.scope === tag.scope && available.get(tag.key.recordId)?.revision === tag.key.revision)
        .slice(0, stage.request.limits.maxPool)
      const keys = new Map(matches.map(tag => [hybridRecordKey(tag.key), tag.key]))
      const classified = new Set(keys.keys())
      const questions = new Set(plan.jevCandidates.flatMap(key => available.get(key.recordId)?.sourceRefs.map(ref => ref.eventSeq) ?? []))
      const tagsByRevision = new Map(tags.map(tag => [hybridRecordKey(tag.key), tag]))
      for (const record of available.values()) {
        if (keys.size >= stage.request.limits.maxPool) break
        const key = { recordId: String(record.id), revision: record.revision }
        if (excluded.has(hybridRecordKey(key))) continue
        const question = assistantQuestionSeq(agent.session, record)
        if (question === undefined || !questions.has(question) || !canReadAssistantExcerpt(agent.session, record)) continue
        const tag = tagsByRevision.get(hybridRecordKey(key))
        if (tag && tag.complete && tag.tags.length && !tag.tags.some(id => selected.has(id))) continue
        keys.set(hybridRecordKey(key), key)
      }
      const sources = await store.readSources(scopes, [...keys.values()])
      for (const row of sources) {
        const record = available.get(row.key.recordId)
        if (record && record.status === 'active' && record.revision === row.key.revision && record.scope === row.scope
          && record.sourceRefs.length === 1 && row.sessionId === agent.session.id && row.eventSeq === record.sourceRefs[0].eventSeq) {
          alternatives.push(record)
          if (classified.has(hybridRecordKey(row.key))) categoryMatches.push(record)
        }
      }
      signal.throwIfAborted()
    }
    const resolved = await this.resolveRecordKeys(agent, plan.jevCandidates, signal)
    const records = new Map<string, MemoryRecord>()
    for (const item of resolved) if (item.record !== undefined) records.set(hybridRecordKey(item.key), item.record)
    const projected = toMemoryCandidates(plan, records, { maxExcerptBytes: stage.maxExcerptBytes ?? this.config.maxExcerptBytes })
    const originalTags = new Map<string, MemoryTagProjection>()
    if (categories && plan.l1Route.rows.length) {
      for (const item of stage.tags) {
        if (item.taxonomy.version !== categories.taxonomy.version || item.taxonomy.sha256 !== categories.taxonomy.sha256) continue
        const key = hybridRecordKey(item.key)
        if (!originalTags.has(key)) originalTags.set(key, item)
      }
    }
    const rows = plan.l1Route.rows.map((row) => {
      const projection = originalTags.get(hybridRecordKey(row.key))
      const matchedTags = categories === undefined ? [] : projection?.tags.filter(tag => categories.tags.includes(tag)) ?? []
      const sourceSpan = row.sourceSpans[0]
      return {
        recordId: row.key.recordId, revision: row.key.revision, fusedRank: row.rank, fusedScore: row.score,
        routeContributions: row.routeContributions ?? {}, matchedTags,
        compensation: categories !== undefined && categories.tags.length > 0 && projection === undefined,
        ...(sourceSpan === undefined ? {} : { matchSpan: sourceSpan }),
      }
    })
    return {
      plan, ...(alternatives.length ? { alternatives } : {}), ...(categoryMatches.length ? { categoryMatches } : {}),
      candidates: projected.candidates.map(candidate => ({ ...candidate, snapshotVersion: plan.snapshotVersion })),
      dropped: projected.dropped,
      evidence: {
        status: categories === undefined ? 'unavailable' : rows.length === 0 ? 'empty' : 'ranked',
        offered: rows.length, matched: rows.filter(row => row.matchedTags.length > 0).length,
        compensated: rows.filter(row => row.compensation).length, rows,
      },
      gateEvidence: plan.gateEvidence, candidateKeys: plan.candidateKeys, active: plan.active,
    }
  }

  async recordHybridRecall(agent: Agent, input: {
    readonly recallId: string
    readonly snapshotVersion: number
    readonly payloadJson: string
    readonly observation?: RecallObservation
  }): Promise<void> {
    using lease = await this.hybridStoreFor(agent, 'writers')
    const { store } = lease
    const { observation, ...trace } = input
    const session = agent.session
    const projection = this.projections.get(agent)
    await store.recordRecall({ ...trace, sessionId: session.id })
    if (!observation || !projection) return
    const { ticket } = observation
    const current = () => agent.session === session && this.projections.get(agent) === projection
      && !this.disposedAgents.has(agent) && projection.controller.isCurrent(ticket) && this.permitted('recall')
    observeRecall(this.ctx, session, trace, observation, current, (id, revision) => {
      const row = projection.store.get(createMemoryId(id))
      return row !== undefined && (revision === undefined || row.revision === revision) && ticket.principal.scopes.includes(row.scope)
        && row.sourceRefs.length > 0 && row.sourceRefs.every(ref => ref.sessionId === session.id)
    })
  }

  private hybridRankingLimits(): HybridRankingLimits {
    return {
      maxPool: this.config.maxPool ?? this.config.maxCandidates,
      maxRerankCandidates: this.config.maxRerankCandidates ?? 8,
      maxCandidates: this.config.maxCandidates,
      routeAbove: this.config.routeAbove ?? 16,
      rrfK: this.config.rrfK ?? 60,
      bm25K1: this.config.bm25K1 ?? 1.2,
      bm25B: this.config.bm25B ?? 0.75,
      maxQueryTermsPerStatement: this.config.maxQueryTermsPerStatement ?? 500,
      queryCacheEntries: this.config.queryCacheEntries ?? 256,
      maxPostingRows: this.config.maxPostingRows ?? 1_000,
      maxSourceSpansPerTerm: this.config.maxSourceSpansPerTerm ?? 8,
      protectLexicalRecall: this.config.protectLexicalRecall ?? false,
    }
  }

  async prepareTaxonomy(agent: Agent, maxRecords: number, signal: AbortSignal): Promise<ContinuumTaxonomyPreparation> {
    if (!Number.isSafeInteger(maxRecords) || maxRecords < 1) throw new RangeError('maxRecords must be a positive integer')
    signal.throwIfAborted()
    const previous = this.admissions.get(agent)
    const abort = previous?.abort ?? new AbortController()
    const operation = AbortSignal.any([signal, abort.signal])
    const done = Promise.resolve(previous?.settled).then(() => this.prepareHistoricalMessages(agent, maxRecords, operation))
    this.admissions.set(agent, { abort, settled: done.then(() => undefined, () => undefined) })
    return done
  }

  private async prepareHistoricalMessages(agent: Agent, maxRecords: number, signal: AbortSignal): Promise<ContinuumTaxonomyPreparation> {
    signal.throwIfAborted()
    const admitter = this.ctx.get('continuumMemoryAdmitter')
    if (!this.permitted('sendToJev') || !this.permitted('index')) throw new Error('Policy forbids memory classification')
    const taxonomy = admitter?.preparationTaxonomy?.()
    if (admitter === undefined || taxonomy === undefined || admitter.prepareStoredMessage === undefined) {
      throw new Error('Continuum has no prepared taxonomy configured')
    }
    const projection = this.projectionFor(agent, this.switchConfig())
    const ticket = projection.controller.beginRead({ scopes: this.config.scopes })
    const records = ticket === undefined ? undefined : projection.controller.authorizedCorpus(ticket)
    if (ticket === undefined || records === undefined || this.disposedAgents.has(agent)) throw new Error('Continuum memory is not available')
    const session = agent.session
    const sources = new Map(memorySources(session).users)
    const result = { taxonomy, eligible: records.length, alreadyComplete: 0, completed: 0, missingSource: 0, failed: 0, pending: 0 }
    let attempted = 0
    for (const record of records.toReversed()) {
      signal.throwIfAborted()
      if (!projection.controller.isCurrent(ticket) || !sameService(this.ctx.get('continuumMemoryAdmitter'), admitter)) {
        throw new Error('Continuum preparation lost its current taxonomy or read authorization')
      }
      const known = projection.tags.lookup(record.id, record.revision, taxonomy)?.taxonomy
      if (known?.version === taxonomy.version && known.sha256 === taxonomy.sha256) { result.alreadyComplete += 1; continue }
      const source = record.sourceRefs.find((ref) => {
        if (ref.sessionId !== session.id) return false
        const event = sources.get(ref.eventSeq)
        return event?.data.source.kind === 'user' && memorySourceText(event) === record.content
      })
      if (source === undefined) { result.missingSource += 1; continue }
      if (attempted >= maxRecords) { result.pending += 1; continue }
      attempted += 1
      const isCurrent = (): boolean => !signal.aborted && projection.controller.isCurrent(ticket)
        && sameService(this.ctx.get('continuumMemoryAdmitter'), admitter) && projection.store.get(record.id) === record
      try {
        const writeId = randomUUID()
        const classified = await admitter.prepareStoredMessage(
          agent, { id: record.id, content: record.content }, writeId, isCurrent, signal,
        )
        signal.throwIfAborted()
        if (!isCurrent() || classified?.id !== record.id || classified.taxonomy?.version !== taxonomy.version
          || classified.taxonomy.sha256 !== taxonomy.sha256) { result.failed += 1; continue }
        const event = appendMemoryIndexEvent(session, {
          id: record.id, scope: record.scope, source, ...indexClassification(record, classified),
        }, { source: 'user-message', tagSource: 'reflex' })
        projection.tags.add(event.data.entry)
        await this.projectHybridTags(agent, event.data, signal)
        result.completed += 1
      } catch (error: unknown) {
        signal.throwIfAborted()
        result.failed += 1
        this.ctx.logger.warn(`Continuum taxonomy preparation failed: ${errorMessage(error)}`)
      }
    }
    return result
  }

  private synchronizeControllers(): void {
    const switchConfig = this.switchConfig()
    for (const { controller } of this.projections.values()) controller.setSwitch(switchConfig)
  }

  private observationGeneration(agent: Agent, operations: readonly ('index' | 'readback' | 'recall' | 'sendToJev')[]) {
    const session = agent.session
    const projection = this.projections.get(agent)
    const fresh = projection?.controller.captureAdmissionGeneration()
    const allowed = () => operations.every(operation => this.permitted(operation))
    if (!fresh || !fresh() || !allowed() || this.disposedAgents.has(agent)) return undefined
    return () => fresh() && allowed() && !this.disposedAgents.has(agent) && agent.session === session
      && projection === this.projections.get(agent)
  }

  private checkOperation(session: Session, operation: 'index' | 'readback' | 'recall' | 'sendToJev',
    read?: { ticket: ContinuumMemoryReadTicket; valid: boolean; turn: number; step: number }): boolean {
    const policy = this.config.accessPolicy
    const checkedAt = Date.now()
    const allowed = (!policy || (policy[operation] && checkedAt < policy.expiresAt)) && (!read || read.valid)
    const agent = this.agentsBySession.get(session.id)
    if (agent && agent.session !== session) return allowed
    const projection = agent && this.projections.get(agent)
    const fresh = projection?.controller.captureAdmissionGeneration()
    const current = () => (!agent
      || (!this.disposedAgents.has(agent) && agent.session === session && this.projections.get(agent) === projection))
      && (!allowed || ((!fresh || fresh()) && this.permitted(operation)
        && (!read || projection?.controller.isCurrent(read.ticket) === true)))
    captureObservationEvidence(this.ctx, session, 'memory_access', () => {
      const opened = read ?? (agent && this.openSteps.get(agent))
      const accessPolicy = policy && { version: policy.version, expiresAt: policy.expiresAt, index: policy.index,
        recall: policy.recall, readback: policy.readback, sendToJev: policy.sendToJev }
      return { metadata: { checkedAt, operation, turn: opened?.turn, step: opened?.step, check: read ? 'ticket' : 'policy' },
        input: { operation, accessPolicy, sharing: this.config.sharing ?? 'legacy',
          scopes: scopeRefs(read?.valid ? read.ticket.principal.scopes : this.readable(session)),
          fullTextSources: this.config.fullTextSources },
        output: { allowed, generation: read?.ticket.generation,
          denialReason: allowed ? undefined : policy && checkedAt >= policy.expiresAt ? 'expired'
            : policy && !policy[operation] ? 'policy' : 'invalid-ticket-or-empty-scope' } }
    }, current)
    return allowed
  }

  private permitted(operation: 'recall' | 'readback' | 'sendToJev' | 'index'): boolean {
    const policy = this.config.accessPolicy
    return !policy || (policy[operation] && Date.now() < policy.expiresAt)
  }

  private switchConfig(): ContinuumMemorySwitch {
    return { enabled: readSetting(this.config.enabled), mode: readSetting(this.config.mode), reflexMounted: this.ctx.get('jev') !== undefined }
  }

  /**
   * One real create attempt: validate, append, publish, then index. Each stage keeps its own result
   * because they are not atomic — a later failure does not undo an earlier success.
   * @param agent - Agent whose Session receives the record and index events.
   * @param record - proposed record fields from the source-backed caller.
   * @param attribution - the write trigger and attempt this call belongs to.
   * @returns the created record, the append/index evidence, and any stage failure.
   */
  private createAttempt(
    agent: Agent,
    record: NewMemoryRecord,
    attribution: { readonly writeId: string; readonly origin: MemoryWriteOrigin; readonly attemptId: string },
    inlineHybrid = false, publication?: MemoryPublication, originalRole?: 'assistant' | 'tool',
  ): MemoryCreateAttempt {
    const store = this.storeFor(agent)
    const placed = this.place(agent.session, record, attribution.origin, publication)
    const originalScope = originalRole && this.access(agent.session)?.original(record.scope, originalRole)
    if (originalRole && !originalScope) throw new Error('Original text indexing is not authorized')
    let created: MemoryRecord
    let proposed: MemoryRecord | undefined
    let recordEvent: SessionEvent<'continuum/memory-record'> | undefined
    try {
      created = store.create(originalScope ? { ...placed, scope: originalScope } : placed, (draft) => {
        proposed = draft
        recordEvent = appendMemoryRecordEvent(agent.session, 'create', draft, undefined, attribution)
      })
    } catch (error: unknown) {
      if (!proposed) throw error
      created = proposed
      this.ctx.logger.warn(`continuum memory record event was not recorded: ${errorMessage(error)}`)
      return {
        created,
        attempt: {
          attemptId: attribution.attemptId, proposedRecordId: String(created.id), origin: attribution.origin,
          storeStatus: 'rejected', appendStatus: 'rejected', indexStatus: 'not_attempted', l1Status: 'unverifiable',
          failure: { stage: 'append', message: errorMessage(error) },
        },
        indexEvents: [],
      }
    }
    if (!recordEvent) throw new Error('Memory record was not published')
    let observed: MemoryIndexObservation = []
    let indexStatus: MemoryAttemptResultFact['indexStatus'] = this.config.candidatePool === 'hybrid' ? 'unverifiable' : 'observed'
    let failure: MemoryAttemptResultFact['failure']
    let completeHybrid: MemoryCreateAttempt['completeHybrid']
    try {
      if (this.config.candidatePool !== 'hybrid') {
        observed = this.controller(agent).observe(created, agent.session, attribution)
      } else if (inlineHybrid) {
        const queued = this.beginHybridOperation(agent, created, attribution.writeId)
        observed = [queued]
        completeHybrid = async (signal) => {
          try {
            const rebuilt = await this.indexHybridCreate(agent, created, attribution, signal)
            return {
              created, indexEvents: [queued, rebuilt],
              attempt: { ...attempt, indexStatus: 'observed' as const },
            }
          } catch (error: unknown) {
            this.ctx.logger.warn(`continuum hybrid index remained unsettled: ${errorMessage(error)}`)
            return {
              created, indexEvents: [queued],
              attempt: { ...attempt, failure: { stage: 'index', message: errorMessage(error) } },
            }
          } finally {
            this.hybridPending = Math.max(0, this.hybridPending - 1)
          }
        }
      } else {
        observed = [this.queueHybridCreate(agent, created, attribution)]
        indexStatus = 'queued'
      }
    } catch (error: unknown) {
      // The record and its log event already exist; the derived index did not observe this snapshot.
      indexStatus = 'unverifiable'
      failure = { stage: 'index', message: errorMessage(error) }
      this.ctx.logger.warn(`continuum memory index observation failed: ${errorMessage(error)}`)
    }
    const attempt: MemoryAttemptResultFact = {
      attemptId: attribution.attemptId, proposedRecordId: String(created.id), origin: attribution.origin,
      storeStatus: 'created', appendStatus: 'accepted', indexStatus, l1Status: 'unverifiable',
      recordEventRef: { sessionId: agent.session.id, seq: recordEvent.seq },
      ...(failure === undefined ? {} : { failure }),
    }
    return {
      created,
      attempt,
      // A cold-start `full` report describes the construction-time snapshot, not this record; it stays in the log
      // but is not attributed to this attempt.
      indexEvents: observed.filter(event => event.type !== 'continuum/memory-index-rebuilt' || event.data.scope !== 'full'),
      ...(completeHybrid === undefined ? {} : { completeHybrid }),
    }
  }

  // Hold the reservation through ordered submission: completed postings also consume memory.
  private readonly replayDocuments = new WeakMap<Agent, { count: number; bytes: number }>()
  private readonly documentWorkers = new WeakMap<Agent, Promise<void>>()

  // Keep the same worker concurrency as ordered indexing, even when preparation has reached its limit.
  private tokenizeReplayDocument(agent: Agent, record: MemoryRecord, signal: AbortSignal,
    ranker: ContinuumHybridTextRanker, current: () => boolean): Promise<DocumentContribution> {
    const previous = this.documentWorkers.get(agent) ?? Promise.resolve()
    const result = previous.then(() => {
      signal.throwIfAborted()
      if (!current()) throw new Error('Replay document is no longer authorized for indexing')
      return ranker.indexDocument({ ...record, content: indexedBody(record) }, signal)
    })
    // Observe failures immediately, but only the owning window can settle them.
    const release = () => {
      if (this.documentWorkers.get(agent) === tail) this.documentWorkers.delete(agent)
    }
    const tail = result.then(release, release)
    this.documentWorkers.set(agent, tail)
    return result
  }

  private prepareReplayDocument(agent: Agent, record: MemoryRecord, signal: AbortSignal): WindowIndex['preparation'] {
    const limit = Math.min(this.config.historyReplayConcurrency ?? 4, this.config.maxPendingWrites ?? 256)
    const load = this.replayDocuments.get(agent) ?? { count: 0, bytes: 0 }
    if (load.count >= limit) return undefined
    const bytes = Buffer.byteLength(record.content)
    if (load.bytes + bytes > this.replayIndexOverlapBytes()) return undefined
    const ranker = this.ctx.get('continuumTextRanker')
    if (!isHybridRanker(ranker)) return undefined
    const fresh = this.controller(agent).captureAdmissionGeneration()
    const authorized = this.indexGuard(agent, record, signal)
    const current = () => fresh() && authorized() && sameService(this.ctx.get('continuumTextRanker'), ranker)
    const result = this.tokenizeReplayDocument(agent, record, signal, ranker, current)
    load.count++
    load.bytes += bytes
    this.replayDocuments.set(agent, load)
    return { result, current, release: () => {
      load.count--
      load.bytes -= bytes
      if (!load.count) this.replayDocuments.delete(agent)
    } }
  }

  /** Queue one committed record for hybrid indexing without changing the synchronous create API. */
  private queueHybridCreate(
    agent: Agent,
    record: MemoryRecord,
    attribution: { readonly writeId: string; readonly origin: MemoryWriteOrigin; readonly attemptId: string },
  ): SessionEvent<'continuum/memory-index-queued'> {
    if (this.scoped && this.config.admission === 'user-message' && !this.replayAdmissionSessions.has(agent.session)) {
      this.unindexed.add(record)
    }
    const window = this.windowContext.getStore()
    const pair: WindowIndex | undefined = window?.agent === agent
      || (this.unindexed.has(record) && attribution.origin === 'user-message')
      ? { writeId: attribution.writeId } : undefined
    const queued = this.queueHybridOperation(agent, record, attribution.writeId, async (signal) => {
      try {
        await this.indexHybridCreate(agent, record, attribution, signal, pair)
      } finally {
        if (pair?.preparation) {
          pair.preparation.release()
          delete pair.preparation
        }
        if (pair && this.pendingDocuments.get(record) === pair) this.pendingDocuments.delete(record)
      }
    })
    if (pair) {
      this.pendingDocuments.set(record, pair)
      if (window?.agent === agent && window.evidence) {
        const preparation = this.prepareReplayDocument(agent, record, window.signal)
        if (preparation) pair.preparation = preparation
      }
    }
    return queued
  }

  /** Queue one atomic retirement-and-successor replacement, or a deactivation. */
  private queueHybridTransition(
    agent: Agent,
    record: MemoryRecord,
    previous: MemoryRecord,
    attribution: { readonly writeId: string; readonly origin: MemoryWriteOrigin; readonly attemptId: string },
  ): SessionEvent<'continuum/memory-index-queued'> {
    return this.queueHybridOperation(agent, record, attribution.writeId,
      signal => this.indexHybridTransition(agent, record, previous, attribution, signal))
  }

  /** Await a same-taxonomy projection inside the admission task that produced it. */
  private async projectHybridTags(agent: Agent, data: MemoryIndexEventData, signal: AbortSignal): Promise<void> {
    const entry = data.entry
    if (this.config.candidatePool !== 'hybrid' || entry.taxonomy === undefined || entry.revision === undefined) return
    const record = this.storeFor(agent).get(entry.id)
    if (record === undefined || record.revision !== entry.revision) return
    appendMemoryIndexQueuedEvent(agent.session, record.id, this.hybridPending + 1, {
      revision: record.revision, ...(data.writeId === undefined ? {} : { writeId: data.writeId }),
    })
    this.hybridPending += 1
    try {
      await this.indexHybridTags(agent, record, data, signal)
    } catch (error: unknown) {
      if (!signal.aborted) this.ctx.logger.warn(`continuum hybrid tag projection remained unsettled: ${errorMessage(error)}`)
    } finally {
      this.hybridPending = Math.max(0, this.hybridPending - 1)
    }
  }

  /** Queue historical tags after their record recovery; store dedup makes replay safe for the current SQLite file. */
  private queueHybridTagRecovery(agent: Agent, data: MemoryIndexEventData): SessionEvent<'continuum/memory-index-queued'> | undefined {
    const entry = data.entry
    if (this.config.candidatePool !== 'hybrid' || entry.taxonomy === undefined || entry.revision === undefined) return undefined
    const record = this.storeFor(agent).get(entry.id)
    if (record === undefined || record.revision !== entry.revision) return undefined
    const pair = this.pendingDocuments.get(record)
    if (pair && !pair.labels && pair.writeId === data.writeId && data.entry.scope === record.scope) {
      const queued = this.queueHybridOperation(agent, record, data.writeId, (signal) => {
        if (pair.count === undefined || !this.indexGuard(agent, record, signal)()) throw new Error('Label commit is unconfirmed')
        agent.session.append('continuum/memory-index-rebuilt', {
          scope: 'bounded', indexedRecords: pair.count, pendingRecords: Math.max(0, this.hybridPending - 1), consumed: 1,
          appliedRecords: [{ recordId: record.id, revision: record.revision }], startedAt: Date.now(), endedAt: Date.now(),
        })
        return Promise.resolve()
      })
      pair.labels = data
      return queued
    }
    return this.queueHybridOperation(agent, record, data.writeId, signal => this.indexHybridTags(agent, record, data, signal))
  }

  /** Publish the durable queued edge shared by queued and admission-local hybrid writes. */
  private beginHybridOperation(agent: Agent, record: MemoryRecord, writeId: string | undefined): SessionEvent<'continuum/memory-index-queued'> {
    const queued = appendMemoryIndexQueuedEvent(agent.session, record.id, this.hybridPending + 1, {
      revision: record.revision, ...(writeId === undefined ? {} : { writeId }),
    })
    this.hybridPending += 1
    return queued
  }

  /** Queue one shared operation and leave a durable queued fact until its rebuilt append succeeds. */
  private queueHybridOperation(
    agent: Agent,
    record: MemoryRecord,
    writeId: string | undefined,
    operation: (signal: AbortSignal) => Promise<void>,
  ): SessionEvent<'continuum/memory-index-queued'> {
    const queued = this.beginHybridOperation(agent, record, writeId)
    const previous = this.admissions.get(agent)
    const abort = previous?.abort ?? new AbortController()
    const rolling = this.windowContext.getStore()
    const first = rolling?.agent === agent ? rolling : this.replayIndexTails.get(agent)
    const signal = first?.signal ?? abort.signal
    const started = performance.now()
    const diagnostics = process.env.DSH_HISTORY_DIAGNOSTICS === '1'
    const settled = Promise.resolve(first?.tail ?? previous?.settled)
      .then(async () => {
        if (!diagnostics) return operation(signal)
        const acquired = performance.now()
        let completed = false
        try {
          await operation(signal)
          completed = true
        } finally {
          process.stderr.write(`DSH_HISTORY_DIAG_INDEX ${JSON.stringify({
            queuedSeq: queued.seq, queueMs: acquired - started, runMs: performance.now() - acquired, completed,
          })}\n`)
        }
      })
      .catch((error: unknown) => {
        if (rolling?.agent === agent) {
          rolling.error ??= error
          rolling.gaps ??= new Map()
          rolling.gaps.set(record.id, record.revision)
          if (rolling.evidence && !signal.aborted) {
            const failures = this.indexFailures.get(agent) ?? new Map<MemoryId, ReturnType<typeof indexFailureFact>>()
            if (failures.size < (this.config.maxPendingWrites ?? 256) && !failures.has(record.id)) {
              failures.set(record.id, indexFailureFact(record, error, performance.now() - started))
              this.indexFailures.set(agent, failures)
            }
          }
        }
        if (!signal.aborted) this.ctx.logger.warn('Continuum hybrid index remained unsettled.')
      })
      .finally(() => { this.hybridPending = Math.max(0, this.hybridPending - 1) })
    if (first) first.tail = settled
    else if (this.unindexed.has(record)) {
      this.admissions.set(agent, { settled, abort, readable: previous?.readable ?? previous?.settled ?? Promise.resolve() })
    } else this.admissions.set(agent, { settled, abort })
    return queued
  }

  private indexGuard(agent: Agent, record: MemoryRecord, signal: AbortSignal): () => boolean {
    return () => !signal.aborted && !this.disposedAgents.has(agent) && this.permitted('index') && this.storeFor(agent).get(record.id) === record
      && this.readable(agent.session).includes(record.scope)
  }

  private observeCommit(agent: Agent, record: MemoryRecord, attribution: { writeId: string; attemptId: string },
    result: Bm25WriteResult, indexSeq: number, current: (() => boolean) | undefined): void {
    if (!current || !record.sourceRefs.length || record.sourceRefs.some(ref => ref.sessionId !== agent.session.id)) return
    captureObservationEvidence(this.ctx, agent.session, 'index_commit', () => {
      const { recordId, revision, snapshotVersion, deduplicated } = result
      return { metadata: { indexSeq, writeId: attribution.writeId, attemptId: attribution.attemptId },
        output: { indexCommit: { recordId, revision, snapshotVersion, deduplicated } } }
    }, current)
  }

  /** Resolve, tokenize and commit one record before publishing its rebuilt fact. */
  private async indexHybridCreate(
    agent: Agent,
    record: MemoryRecord,
    attribution: { readonly writeId: string; readonly origin: MemoryWriteOrigin; readonly attemptId: string },
    signal: AbortSignal, pair?: WindowIndex,
  ): Promise<SessionEvent<'continuum/memory-index-rebuilt'>> {
    const current = this.observationGeneration(agent, ['index'])
    const startedAt = Date.now()
    const early = pair?.preparation
    const prepared = early && await early.result
    signal.throwIfAborted()
    if (early && !early.current()) throw new Error('Replay document changed before index submission')
    const write = this.indexWriteFor(agent, record, attribution)
    const ranker = this.ctx.get('continuumTextRanker')
    if (!isHybridRanker(ranker)) throw new Error('Continuum hybrid indexing requires a complete hybrid text ranker')
    const guard = early?.current ?? this.indexGuard(agent, record, signal)
    const active = this.windowContext.getStore()
    const contribution = prepared ?? await (active?.agent === agent && active.evidence
      ? this.tokenizeReplayDocument(agent, record, signal, ranker, guard)
      : ranker.indexDocument({ ...record, content: indexedBody(record) }, signal))
    signal.throwIfAborted()
    using lease = await this.hybridStoreFor(agent, 'writers', contribution)
    const { store } = lease
    // Seal the pair before submission. A later classification queues its own guarded write.
    if (pair && this.pendingDocuments.get(record) === pair) this.pendingDocuments.delete(record)
    const document = store.enqueue(write, contribution, guard)
    const entry = pair?.labels?.entry
    const tag = entry?.taxonomy && entry.revision === record.revision ? store.applyTags({
      userPartition: write.userPartition, scope: record.scope, key: { recordId: record.id, revision: record.revision },
      taxonomy: entry.taxonomy, tags: [...entry.tags], complete: true,
    }, guard) : undefined
    const [created, tagged] = await Promise.allSettled([document, tag])
    if (created.status === 'rejected') throw created.reason
    if (tagged.status === 'rejected') throw tagged.reason
    const committed = created.value
    if (committed.recordId !== record.id || committed.revision !== record.revision) {
      throw new Error('Continuum hybrid index resolved a different record identity; the Session fact remains unsettled')
    }
    const snapshot = await store.readQueryState(this.readable(agent.session))
    this.unindexed.delete(record)
    if (pair && tag) pair.count = snapshot.activeRecords
    const rebuilt = agent.session.append('continuum/memory-index-rebuilt', {
      scope: 'bounded', indexedRecords: snapshot.activeRecords,
      pendingRecords: Math.max(0, this.hybridPending - 1), consumed: 1,
      appliedRecords: [{ recordId: record.id, revision: record.revision }],
      startedAt, endedAt: Date.now(),
    })
    this.observeCommit(agent, record, attribution, committed, rebuilt.seq, current)
    return rebuilt
  }

  /** Retire one exact previous revision before its rebuilt fact is published. */
  private async indexHybridTransition(
    agent: Agent,
    record: MemoryRecord,
    previous: MemoryRecord,
    attribution: { readonly writeId: string; readonly origin: MemoryWriteOrigin; readonly attemptId: string },
    signal: AbortSignal,
  ): Promise<void> {
    const current = this.observationGeneration(agent, ['index'])
    const startedAt = Date.now()
    const write = this.indexWriteFor(agent, record, attribution)
    let contribution: DocumentContribution | undefined
    if (record.status === 'active') {
      const ranker = this.ctx.get('continuumTextRanker')
      if (!isHybridRanker(ranker)) throw new Error('Continuum hybrid transition requires a complete hybrid text ranker')
      signal.throwIfAborted()
      contribution = await ranker.indexDocument({ ...record, content: indexedBody(record) }, signal)
      signal.throwIfAborted()
    }
    using lease = await this.hybridStoreFor(agent, 'writers', contribution)
    const { store } = lease
    const committed = await store.transition(write, contribution, { recordId: previous.id, revision: previous.revision })
    if (committed.recordId !== record.id || committed.revision !== record.revision) {
      throw new Error('Continuum hybrid transition resolved a different record identity')
    }
    const snapshot = await store.readQueryState(this.readable(agent.session))
    const rebuilt = agent.session.append('continuum/memory-index-rebuilt', {
      scope: 'bounded', indexedRecords: snapshot.activeRecords,
      pendingRecords: Math.max(0, this.hybridPending - 1), consumed: 1,
      appliedRecords: [{ recordId: record.id, revision: record.revision }],
      startedAt, endedAt: Date.now(),
    })
    this.observeCommit(agent, record, attribution, committed, rebuilt.seq, current)
  }

  /** Persist one settled same-taxonomy projection after the exact record is committed. */
  private async indexHybridTags(agent: Agent, record: MemoryRecord, data: MemoryIndexEventData, signal: AbortSignal): Promise<void> {
    const startedAt = Date.now()
    const entry = data.entry
    if (entry.taxonomy === undefined || entry.revision === undefined || this.storeFor(agent).get(record.id) !== record) {
      throw new Error('Continuum hybrid tag projection is stale or incomplete')
    }
    const userPartition = this.config.userPartition
    if (userPartition === undefined) throw new Error('Continuum hybrid identity is not configured')
    signal.throwIfAborted()
    using lease = await this.hybridStoreFor(agent, 'writers')
    const { store } = lease
    await store.applyTags({
      userPartition, scope: record.scope, key: { recordId: record.id, revision: entry.revision },
      taxonomy: entry.taxonomy, tags: [...entry.tags], complete: true,
    }, this.indexGuard(agent, record, signal))
    const snapshot = await store.readQueryState(this.readable(agent.session))
    agent.session.append('continuum/memory-index-rebuilt', {
      scope: 'bounded', indexedRecords: snapshot.activeRecords,
      pendingRecords: Math.max(0, this.hybridPending - 1), consumed: 1,
      appliedRecords: [{ recordId: record.id, revision: entry.revision }],
      startedAt, endedAt: Date.now(),
    })
  }

  /** Build or reopen an independent recovery target without exposing a partial snapshot. */
  private async recoverHybridStore(targetPath: string, isolated?: SessionId): Promise<ContinuumMemoryIndexStore> {
    const userPartition = this.config.userPartition as string
    const manifestPath = this.config.recoveryManifestPath as string
    const expectedDigest = this.config.recoveryManifestSha256 as string
    const bytes = await readFile(manifestPath)
    const manifestDigest = createHash('sha256').update(bytes).digest('hex')
    if (manifestDigest !== expectedDigest) throw new Bm25StoreError('recovery manifest digest does not match deployment', 'corrupt')
    const parsed: unknown = JSON.parse(bytes.toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Bm25StoreError('recovery manifest must be an object', 'corrupt')
    }
    const manifest = RecoveryManifestSchema(parsed)
    if (manifest.userPartition !== userPartition) {
      throw new Bm25StoreError('recovery manifest belongs to another user', 'version-mismatch')
    }
    const sessions = isolated === undefined ? manifest.sessions : manifest.sessions.filter(entry => entry.sessionId === isolated)
    if (isolated !== undefined && sessions.length !== 1) {
      throw new Bm25StoreError('Recovery requires exactly one matching isolated session', 'source-missing')
    }
    const target = new ContinuumMemoryIndexStore({
      userPartition, path: targetPath, threadedReads: true, writeSliceMs: this.config.writeSliceMs ?? 8,
      algorithm: {
        algorithmVersion: manifest.algorithmVersion,
        unicodeVersion: manifest.unicodeVersion,
        regexVersion: manifest.regexVersion,
      },
      ...(this.config.journalMode === undefined ? {} : { journalMode: this.config.journalMode }),
      ...(this.config.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: this.config.busyTimeoutMs }),
      ...(this.config.maxPendingWrites === undefined ? {} : { maxPendingWrites: this.config.maxPendingWrites }),
      ...(this.config.maxQueryTermsPerStatement === undefined ? {} : { maxQueryTermsPerStatement: this.config.maxQueryTermsPerStatement }),
    })
    try {
      for (const entry of sessions) {
        const sourceBytes = await readFile(entry.logPath)
        if (createHash('sha256').update(sourceBytes).digest('hex') !== entry.sourceSha256) {
          throw new Bm25StoreError(`source digest mismatch for ${entry.sessionId}`, 'source-missing')
        }
      }
      const exists = await stat(targetPath).then(() => true).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      })
      if (exists) {
        await target.open()
        if (!await target.recoveryMatches(manifestDigest)) {
          throw new Bm25StoreError('recovery target was not settled by this manifest', 'corrupt')
        }
        await target.recover()
        return target
      }

      await target.open()
      const persistence = this.ctx.get('sessionPersistence')
      const ranker = this.ctx.get('continuumTextRanker')
      if (persistence === undefined) throw new Bm25StoreError('recovery requires the Session persistence service', 'source-missing')
      if (!isHybridRanker(ranker)) throw new Bm25StoreError('recovery requires the hybrid ranker', 'inactive')
      const expectedDocuments = new Map<string, MemoryRecord>()
      const expectedCorpus = new Map<string, [number, number]>()
      const expectedPostings = new Map<string, { tf: number; spans: readonly unknown[] }>()
      const coverage: Record<string, unknown>[] = []
      const restoredScopes = new Set<string>()
      const recoveryLogs = new Map<string, { readonly events: readonly SessionEvent[]; readonly rootSessionId?: string }>()
      for (const entry of sessions) {
        const handle = await persistence.open(SessionId(entry.sessionId), 'read')
        let log: readonly SessionEvent[]
        try {
          log = [...(await handle.read()).events]
        } finally {
          await handle.close()
        }
        const maxSeq = log.reduce((maximum, event) => Math.max(maximum, Number(event.seq)), 0)
        if (maxSeq !== entry.throughEventSeq) {
          throw new Bm25StoreError(`source coverage mismatch for ${entry.sessionId}`, 'source-missing')
        }
        recoveryLogs.set(entry.sessionId, {
          events: log, ...(entry.rootSessionId === undefined ? {} : { rootSessionId: entry.rootSessionId }),
        })
      }
      for (const entry of sessions) {
        const log = recoveryLogs.get(entry.sessionId)?.events
        if (log === undefined) throw new Bm25StoreError(`manifest omits source Session ${entry.sessionId}`, 'source-missing')
        const folded = foldMemoryRecordEvents(log, new MemoryRecordStore(), undefined, SessionId(entry.sessionId))
        const logical = entry.scopes.filter(scope => this.config.scopes.includes(scope))
        const access = this.scoped
          ? new MemoryAccess(this.config, SessionId(entry.sessionId), isolated !== undefined || this.sessionOnly
            || entry.caseId !== undefined || log.some(event => event.type.startsWith('debug/history-replay'))) : undefined
        const allowed = new Set(access?.readable(logical) ?? logical)
        for (const scope of allowed) restoredScopes.add(scope)
        const records = folded.snapshot().filter(record => record.status === 'active' && allowed.has(record.scope))
        const recordEvents = log.filter(event => event.type === 'continuum/memory-record')
        for (const record of records) {
          const recorded = recordEvents.find(event => event.data.record.id === record.id
            && event.data.record.revision === record.revision)
          if (recorded?.type !== 'continuum/memory-record' || recorded.data.attemptId === undefined
            || recorded.data.writeId === undefined || recorded.data.origin === undefined) {
            throw new Bm25StoreError(`record ${record.id} lacks its original write identity`, 'source-missing')
          }
          const sources = record.sourceRefs.map((ref) => {
            const source = recoveryLogs.get(ref.sessionId)
            if (source === undefined) throw new Bm25StoreError('manifest omits a source Session', 'source-missing')
            const sourceEvent = source.events.find(event => event.seq === ref.eventSeq)
            if (sourceEvent === undefined || !isIndexableSourceEvent(sourceEvent)) {
              throw new Bm25StoreError('record source is missing or not indexable', 'source-missing')
            }
            let opened: { turn: number; step: number } | undefined
            for (const event of source.events) {
              if (event.seq > ref.eventSeq) break
              if (event.type === 'step/start') opened = { turn: event.data.turn, step: event.data.step }
              if (event.seq === ref.eventSeq) break
              if (event.type === 'step/end') opened = undefined
            }
            return {
              ...ref, time: sourceEvent.time,
              ...(opened === undefined ? {} : { turn: opened.turn, step: opened.step }),
              ...(source.rootSessionId === undefined ? {} : { rootSessionId: SessionId(source.rootSessionId) }),
              partition: record.scope,
            }
          })
          const [firstSource, ...remainingSources] = sources
          if (firstSource === undefined) throw new Bm25StoreError('record has no source references', 'source-missing')
          const write: IndexWrite = {
            userPartition, record,
            attribution: {
              writeId: recorded.data.writeId, attemptId: recorded.data.attemptId, origin: recorded.data.origin,
            },
            sources: [firstSource, ...remainingSources],
          }
          const contribution = await ranker.indexDocument({ ...record, content: indexedBody(record) }, new AbortController().signal)
          await target.enqueue(write, contribution)
          const key = JSON.stringify([record.id, record.revision])
          if (expectedDocuments.has(key)) throw new Bm25StoreError('duplicate recovered record identity', 'corrupt')
          expectedDocuments.set(key, record)
          for (const order of [2, 3, 4, 5, 6, 7, 8] as const) {
            const corpusKey = `${record.scope}:${order}`
            const current = expectedCorpus.get(corpusKey) ?? [0, 0]
            expectedCorpus.set(corpusKey, [current[0] + 1, current[1] + contribution.lengths[order]])
          }
          for (const posting of contribution.postings) {
            expectedPostings.set(JSON.stringify([record.id, record.revision, posting.order, posting.term]), {
              tf: posting.tf, spans: posting.spans,
            })
          }
        }
        const recordKeys = new Set(records.map(record => record.id))
        for (const event of log) {
          if (event.type !== 'continuum/memory-index' || event.data.entry.taxonomy === undefined
            || event.data.entry.revision === undefined || !recordKeys.has(event.data.entry.id)) continue
          const record = records.find(item => item.id === event.data.entry.id && item.revision === event.data.entry.revision)
          if (record === undefined) continue
          await target.applyTags({
            userPartition, scope: record.scope,
            key: { recordId: record.id, revision: record.revision },
            taxonomy: event.data.entry.taxonomy, tags: [...event.data.entry.tags], complete: true,
          })
        }
        coverage.push({
          sessionId: entry.sessionId, sourceSha256: entry.sourceSha256,
          throughEventSeq: entry.throughEventSeq, recordCount: records.length,
          ...(entry.caseId === undefined ? {} : { caseId: entry.caseId }),
        })
      }
      const scopes = [...restoredScopes]
      const actual = await target.readSnapshot(scopes)
      expectRecoveredRecords(actual, expectedDocuments, expectedCorpus, expectedPostings)
      await target.markRecovery(manifestDigest, JSON.stringify(coverage))
      return target
    } catch (error: unknown) {
      await target.close(0)
      throw error
    }
  }

  private readonly historyMounts = new WeakMap<Session, HistoryMount>()

  /** @returns Whether this host can issue isolated read-only history indexes for explicit requests. */
  supportsHistorySnapshot(): boolean {
    return this.config.candidatePool === 'hybrid' && this.sessionIndexes !== undefined && this.scoped
      && !this.config.recoveryManifestPath && this.config.scopes.length > 0 && this.replayAdmissionLimit() !== undefined
      && this.permitted('index') && this.permitted('readback') && this.permitted('recall') && this.permitted('sendToJev')
  }

  private historyOwner(source: SessionId, prefixSha256: string) {
    const { indexPath, userPartition, scopes } = this.config
    if (!this.supportsHistorySnapshot() || !indexPath || !userPartition) throw new Error('History snapshots are not authorized')
    return { indexPath, userPartition, source, prefixSha256, scopes: new MemoryAccess(this.config, source, true).readable(scopes) }
  }

  /** Seal only the index of an isolated replay whose durable evidence has already been reconciled.
   * @param agent - Exclusive source replay owner.
   * @param events - Durable log immediately before the successful receipt.
   * @param prefixSha256 - Digest of the ordered event prefix.
   * @returns Content address of the verified read-only index.
   */
  async freezeHistorySnapshot(agent: Agent, events: readonly SessionEvent[], prefixSha256: string): Promise<string> {
    const session = agent.session
    const owner = this.historyOwner(session.id, prefixSha256)
    if (!this.access(session)?.isolated || session.header.isSeeded || session.seq !== events.length) {
      throw new Error('History snapshot requires a complete independent replay')
    }
    const evidence = replayWriteEvidence(session.id, events)
    const writes = [...evidence.records.values()].map(({ data }) => {
      const { writeId, attemptId, origin, record } = data
      const key = recordIndexKey(record.id, record.revision)
      const applied = evidence.applied.get(key)
      const queued = evidence.queued.get(key)
      if (!writeId || !attemptId || !origin || !applied || (queued && queued.seq > applied.seq)) {
        throw new Error('History snapshot requires committed record revisions')
      }
      return this.indexWriteFor(agent, record, { writeId, attemptId, origin })
    })
    const labels = new Map([...evidence.l1].flatMap(([id, event]) => event.data.entry.taxonomy ? [[id, event.data.entry] as const] : []))
    using lease = await this.hybridStoreFor(agent, 'readers')
    return await freezeHistoryIndex(owner, lease.store.path, writes, labels)
  }

  /** Check the source before publishing a fork or returning a persisted receipt. No implicit index repair.
   * @param source - Authorized source Session.
   * @param prefixSha256 - Digest through the event preceding the receipt.
   * @param id - Content address in the receipt.
   */
  async checkHistorySnapshot(source: SessionId, prefixSha256: string, id: string): Promise<void> {
    const owner = this.historyOwner(source, prefixSha256)
    await openHistoryIndex(owner, id, source, owner.scopes, 0)
  }

  /** Install a verified base before any live memory projection can be created.
   * @param agent - Child being prepared under the Session write claim.
   * @param source - Original replay identity verified by the SDK.
   * @param prefixSha256 - Digest of the inherited log before its final receipt.
   * @param id - Immutable index address.
   */
  async mountHistorySnapshot(agent: Agent, source: SessionId, prefixSha256: string, id: string): Promise<void> {
    const session = agent.session
    if (session.header.parentSession !== source || !session.inheritedEventCount || this.projections.has(agent)) {
      throw new Error('History mount requires a fresh snapshot fork')
    }
    this.isolateReplay(session)
    const mount = await openHistoryIndex(this.historyOwner(source, prefixSha256), id, session.id,
      this.readable(session), Number(session.inheritedEventCount) - 1)
    this.historyMounts.set(session, mount)
    using lease = await this.hybridStoreFor(agent, 'readers')
    const state = await lease.store.readScopedQueryState(this.readable(session))
    const active = memorySources(session).restore(session.id, undefined, mount).snapshot().filter(record => record.status === 'active')
    if (state.activeRecords !== active.length || !this.supportsHistorySnapshot()) {
      throw new Error('History snapshot does not cover the active Session records')
    }
  }

  /** Share only an authorized corpus. A reader may outlive a prior connection to its session file. */
  private hybridStoreFor(agent: Agent, kind: 'readers' | 'writers', contribution?: DocumentContribution): Promise<IndexLease> {
    const userPartition = this.config.userPartition
    const base = this.config.recoveryIndexPath ?? this.config.indexPath
    if (userPartition === undefined || base === undefined) throw new Error('Continuum hybrid identity is not configured')
    const isolated = this.sessionIndexes && this.access(agent.session)?.isolated ? agent.session.id : undefined
    const mount = this.historyMounts.get(agent.session)
    if (mount && (!isolated || !this.supportsHistorySnapshot())) throw new Error('History snapshot authorization expired')
    const identity = mount ? [userPartition, isolated, mount.id] : [userPartition, isolated]
    const indexPath = isolated === undefined ? base : join(`${base}.sessions`,
      `${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}.sqlite`)
    const pool = isolated === undefined ? this.sharedIndex : this.sessionIndexes ?? this.sharedIndex
    return pool.acquire(indexPath, kind, async () => {
      if (this.config.recoveryManifestPath !== undefined) return this.recoverHybridStore(indexPath, isolated)
      const algorithm = mount?.algorithm ?? contribution ?? await readBm25AlgorithmVersions(indexPath, userPartition)
      const store = new ContinuumMemoryIndexStore({
        ...(mount && { historyBase: mount.base }),
        userPartition, path: indexPath, algorithm, threadedReads: true, writeSliceMs: this.config.writeSliceMs ?? 8,
        ...(this.config.journalMode === undefined ? {} : { journalMode: this.config.journalMode }),
        ...(this.config.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: this.config.busyTimeoutMs }),
        ...(this.config.maxPendingWrites === undefined ? {} : { maxPendingWrites: this.config.maxPendingWrites }),
        ...(this.config.maxQueryTermsPerStatement === undefined
          ? {} : { maxQueryTermsPerStatement: this.config.maxQueryTermsPerStatement }),
      })
      await store.open()
      return store
    }, mount ? this.config.maxPendingWrites ?? 256 : 0)
  }

  /** Resolve every source to a real authorized event before any worker or database call. */
  private indexWriteFor(
    agent: Agent,
    record: MemoryRecord,
    attribution: { readonly writeId: string; readonly origin: MemoryWriteOrigin; readonly attemptId: string },
  ): IndexWrite {
    const userPartition = this.config.userPartition
    if (userPartition === undefined || !this.readable(agent.session).includes(record.scope) || record.content.trim().length === 0) {
      throw new Error('Continuum hybrid record is outside the authorized scopes or has no indexable text')
    }
    const sources = record.sourceRefs.map((ref) => {
      const session = ref.sessionId === agent.session.id ? agent.session : this.agentsBySession.get(ref.sessionId)?.session
      if (session === undefined) throw new Error('Continuum hybrid source Session is not authorized or open')
      const found = memorySources(session).positions.get(ref.eventSeq)
      if (found === undefined) throw new Error('Continuum hybrid source is missing or not an original message')
      const foundOpen = found.opened
      const rootSessionId = this.rootSessionFor(session)
      return {
        sessionId: ref.sessionId, eventSeq: ref.eventSeq, time: found.time,
        ...(foundOpen === undefined ? {} : { turn: foundOpen.turn, step: foundOpen.step }),
        ...(rootSessionId === undefined ? {} : { rootSessionId }), partition: record.scope,
      }
    })
    const [first, ...rest] = sources
    if (first === undefined) throw new Error('Continuum hybrid record has no source references')
    return { userPartition, record, attribution, sources: [first, ...rest] }
  }

  /** Follow only a complete live parent chain; an unknown parent is not guessed to be the root. */
  private rootSessionFor(session: Session): Session['id'] | undefined {
    if (this.historyMounts.has(session)) return session.id
    let current = session
    const visited = new Set<SessionId>()
    while (current.header.parentSession !== undefined) {
      if (visited.has(current.id)) return undefined
      visited.add(current.id)
      const parent = this.agentsBySession.get(current.header.parentSession)?.session
      if (parent === undefined) return undefined
      current = parent
    }
    return current.id
  }

  private access(session: Session): MemoryAccess | undefined {
    if (!this.scoped) return undefined
    let access = this.accesses.get(session)
    if (!access) {
      const replay = memorySources(session).replay
      access = new MemoryAccess(this.config, session.id, this.sessionOnly || replay)
      this.accesses.set(session, access)
    }
    return access
  }

  private readable(session: Session): readonly string[] {
    return this.access(session)?.readable(this.config.scopes) ?? this.config.scopes
  }

  private isolateReplay(session: Session): void {
    if (this.accesses.get(session)?.isolated) return
    this.invalidateReaders(session)
    this.accesses.set(session, new MemoryAccess(this.config, session.id, true))
  }

  /** The owner loses its old view. Only readers with a grant for withdrawn sources can lose a peer record. */
  private invalidateReaders(owner: Session, withdrawn?: MemoryRecord): void {
    const access = this.accesses.get(owner)
    if (!access) return
    const scopes = new Set<string>()
    for (const [agent, projection] of this.projections) {
      if (agent.session !== owner) continue
      projection.controller.invalidate()
      if (access.isolated && !withdrawn) continue
      for (const record of withdrawn ? [withdrawn] : projection.store.snapshot()) {
        if (record.status === 'active' && memoryPublication(record)?.audience !== 'session') scopes.add(record.scope)
      }
    }
    if (!scopes.size) return
    for (const [agent, { controller }] of this.projections) {
      if (agent.session === owner) continue
      const reader = this.accesses.get(agent.session)
      if (reader && !reader.isolated && reader.readable(this.config.scopes).some(scope => scopes.has(scope))) controller.invalidate()
    }
  }

  private place(session: Session, record: NewMemoryRecord, origin: MemoryWriteOrigin, publication?: MemoryPublication): NewMemoryRecord {
    if (!this.checkOperation(session, 'index')) throw new Error('This policy does not authorize a memory index')
    const access = this.access(session)
    if (!access) return record
    if (record.sourceRefs.some(ref => ref.sessionId !== session.id)) throw new Error('Memory sources must belong to the writing session')
    const source = record.sourceRefs[0]
    const event = memorySources(session).users.get(source.eventSeq)
    const direct = event?.data.source.kind === 'user' && event.seq === source.eventSeq
      && record.sourceRefs.length === 1 && memorySourceText(event) === record.content
    const inferred: MemoryPublication = origin === 'execution' || record.kind === 'task'
      ? { subject: 'execution', audience: 'session' }
      : direct ? classifyStatement(record.content) : { subject: 'context', audience: 'session' }
    if (publication && publication.audience !== 'session'
      && (!direct || publication.subject === 'context' || sessionOnly(record.content))) {
      throw new TypeError('Cross-session publication requires an unrestricted original human statement')
    }
    return { ...record, scope: access.place(record.scope, publication ?? inferred) }
  }

  private storeFor(agent: Agent): MemoryRecordStore {
    return this.projectionFor(agent, this.switchConfig()).store
  }

  private projectionFor(agent: Agent, switchConfig: ContinuumMemorySwitch): MemoryProjection {
    const existing = this.projections.get(agent)
    if (existing !== undefined) {
      existing.controller.setSwitch(switchConfig)
      return existing
    }
    const tags = new ContinuumL1Index()
    const store = memorySources(agent.session).restore(agent.session.id, (entry) => { tags.add(entry) },
      this.historyMounts.get(agent.session))
    const authority = this.access(agent.session) === undefined ? undefined : {
      current: () => this.permitted('recall') || this.checkOperation(agent.session, 'recall'),
      resolve: (requested: ContinuumMemoryReadTicket['principal']) => {
        const access = this.access(agent.session)
        if (!access || (requested.userPartition !== undefined && requested.userPartition !== access.principal)) return undefined
        return { scopes: access.readable(requested.scopes),
          ...(access.principal === undefined ? {} : { userPartition: access.principal }) }
      },
      visible: () => {
        const visible = [...store.snapshot()]
        if (this.access(agent.session)?.isolated === false) {
          for (const [peer, other] of this.projections) {
            if (peer === agent || this.access(peer.session)?.isolated !== false) continue
            for (const item of other.store.snapshot()) {
              if (memoryPublication(item)?.audience !== 'session' && item.sourceRefs.every(ref => ref.sessionId === peer.session.id)) {
                visible.push(item)
              }
            }
          }
        }
        return visible
      },
    }
    const controller = new ContinuumMemoryController(store, switchConfig, {
      legacyIndex: this.config.candidatePool !== 'hybrid', ...(authority ? { authority } : {}),
    })
    const projection = { controller, store, tags }
    this.projections.set(agent, projection)
    return projection
  }

  /**
   * Queue admission of the human messages one committed checkpoint replaced. The queue entry is registered before
   * this event's publication returns, so a read that follows the compaction waits for its records.
   */
  private admitCompacted(session: Session, event: SessionEvent<'compaction/summary'>): void {
    if (this.config.admission !== 'compaction' || !this.state().enabled || !this.reflexReady()) return
    if (!this.permitted('index') || !this.permitted('sendToJev')) return
    const agent = this.agentsBySession.get(session.id) ?? this.ctx.get('agents')?.currentInitiator()
    const scope = this.config.scopes[0]
    if (agent === undefined || agent.session.id !== session.id || scope === undefined) return
    const previous = this.admissions.get(agent)
    const abort = previous?.abort ?? new AbortController()
    const settled = (previous?.settled ?? Promise.resolve()).then(async () => {
      // Session rejects re-entrant append calls while publishing this event.
      await Promise.resolve()
      await this.admitCandidates(agent, event, scope, abort.signal)
    }).catch((error: unknown) => {
      if (!abort.signal.aborted) this.ctx.logger.warn(`continuum compaction admission failed: ${String(error)}`)
    })
    this.admissions.set(agent, { settled, abort })
  }

  private async admitCandidates(agent: Agent, event: SessionEvent<'compaction/summary'>, scope: string, signal: AbortSignal): Promise<void> {
    const session: Session = agent.session
    const writeId = randomUUID()
    const triggerRef: MemoryWriteTriggerRef = { sessionId: session.id, eventSeq: event.seq, eventType: 'compaction/summary' }
    const window: MemoryWriteWindowFact = {
      kind: 'compaction', summarySeq: event.seq, shadowedSeqs: [...event.data.shadowedSeqs],
    }
    const shadowed = new Set<number>(event.data.shadowedSeqs)
    const projection = this.projectionFor(agent, this.switchConfig())
    const store = projection.store
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const sourceEvents = session.snapshotEvents().filter(source => shadowed.has(source.seq))
    const candidates: (ContinuumAdmissionCandidate & { readonly seq: SessionEvent['seq'] })[] = []
    const exclusions: MemoryWriteExclusionFact[] = []
    for (const source of sourceEvents) {
      const content = memorySourceText(source)
      const id = `${String(session.id)}:${String(source.seq)}`
      if (content.length === 0) { exclusions.push({ sourceRefs: [sourceRefOf(session.id, source.seq)], reason: 'not-human-text' }); continue }
      if (store.get(createMemoryId(id)) !== undefined) {
        exclusions.push({ sourceRefs: [sourceRefOf(session.id, source.seq)], reason: 'existing-record' }); continue
      }
      candidates.push({ id, content, seq: source.seq })
    }
    const offered: MemoryWriteCandidateFact[] = candidates.map(candidate => ({
      candidateId: candidate.id,
      sourceRefs: [sourceRefOf(session.id, candidate.seq)],
      normalization: { textBlocksOnly: true, joinSeparator: '\n', trim: true, sourceChars: candidate.content.length, candidateChars: candidate.content.length, truncated: false },
      targetRecordId: candidate.id,
    }))
    appendMemoryWriteCandidatesEvent(session, {
      version: 1, writeId, origin: 'compaction',
      status: candidates.length === 0 ? 'skipped' : 'candidates_ready',
      ...(candidates.length === 0 ? { reason: 'no-candidates' } : {}),
      triggerRef, window, candidates: offered, exclusions,
      coverage: { sourceWindowComplete: true, candidateListComplete: true, missingEvidence: [] },
    }, warn(this.ctx))
    if (candidates.length === 0) {
      // The exclusions live on the candidates event; this result states that no attempt followed them.
      appendMemoryWriteResultEvent(session, writeResultOf(writeId, 'compaction', triggerRef, offered, [], [], [], [], []), warn(this.ctx))
      return
    }
    const judged = await this.admitted(agent, candidates, signal, writeId)
    const admitted = new Map(judged.admitted.map(memory => [memory.id, memory]))
    if (!this.state().enabled) {
      appendMemoryWriteResultEvent(session, writeResultOf(writeId, 'compaction', triggerRef, offered, [], [], [], [], ['consumer disabled before any record was written']), warn(this.ctx))
      return
    }
    const candidateResults: MemoryCandidateResultFact[] = []
    const attemptResults: MemoryAttemptResultFact[] = []
    const recordEventRefs: { sessionId: SessionId; seq: SessionSeq }[] = []
    const indexEventRefs: { sessionId: SessionId; seq: SessionSeq; kind: 'l1' | 'lexical' }[] = []
    for (const candidate of candidates) {
      const id = createMemoryId(candidate.id)
      const classification = admitted.get(candidate.id)
      if (classification === undefined) { candidateResults.push({ candidateId: candidate.id, status: 'rejected', reason: 'not-admitted' }); continue }
      if (store.get(id) !== undefined) { candidateResults.push({ candidateId: candidate.id, status: 'already_exists', reason: 'existing-record' }); continue }
      const source = { sessionId: session.id, eventSeq: candidate.seq }
      const attemptId = randomUUID()
      let attempt: MemoryCreateAttempt
      try {
        attempt = this.createAttempt(agent, { id, kind: 'fact', scope, content: candidate.content, sourceRefs: [source] }, { writeId, origin: 'compaction', attemptId }, true)
        if (attempt.completeHybrid !== undefined) attempt = await attempt.completeHybrid(signal)
      } catch (error: unknown) {
        // Storing one record can fail on its own. Letting it escape would abandon
        // the whole batch after its candidates were already logged, leaving a
        // write that says what it meant to do and never what happened.
        this.ctx.logger.warn(`continuum compaction record was not written: ${errorMessage(error)}`)
        candidateResults.push({ candidateId: candidate.id, status: 'failed', reason: 'store-rejected', attemptId })
        attemptResults.push({
          attemptId, proposedRecordId: String(id), candidateId: candidate.id, origin: 'compaction',
          storeStatus: 'rejected', appendStatus: 'unverifiable', indexStatus: 'not_attempted', l1Status: 'not_applicable',
          failure: { stage: 'store', message: errorMessage(error) },
        })
        continue
      }
      recordEventRefs.push(...(attempt.attempt.recordEventRef === undefined ? [] : [attempt.attempt.recordEventRef]))
      indexEventRefs.push(...attempt.indexEvents.map(event => indexRef(agent.session.id, event)))
      // The L1 entry is appended after the attempt, so its own outcome settles the candidate and the L1 status.
      let candidateResult: MemoryCandidateResultFact
      let l1Status: MemoryAttemptResultFact['l1Status'] = 'unverifiable'
      if (attempt.attempt.appendStatus !== 'accepted') {
        candidateResult = { candidateId: candidate.id, status: 'failed', reason: 'record-append-rejected', record: recordRefOf(attempt.created), attemptId }
      } else {
        try {
          const indexEvent = appendMemoryIndexEvent(session, {
            id, scope: attempt.created.scope, source, ...indexClassification(attempt.created, classification),
          },
          { source: 'compaction', tagSource: judged.tagSource }, { writeId, origin: 'compaction', attemptId })
          indexEventRefs.push({ sessionId: session.id, seq: indexEvent.seq, kind: 'l1' })
          projection.tags.add(indexEvent.data.entry)
          await this.projectHybridTags(agent, indexEvent.data, signal)
          l1Status = 'added'
          candidateResult = { candidateId: candidate.id, status: 'record_accepted', record: recordRefOf(attempt.created), attemptId }
        } catch (error: unknown) {
          this.ctx.logger.warn(`continuum L1 index entry was not written: ${String(error)}`)
          l1Status = 'failed'
          candidateResult = { candidateId: candidate.id, status: 'record_accepted', reason: 'l1-index-rejected', record: recordRefOf(attempt.created), attemptId }
        }
      }
      attemptResults.push({ ...attempt.attempt, candidateId: candidate.id, l1Status })
      candidateResults.push(candidateResult)
    }
    appendMemoryWriteResultEvent(session, writeResultOf(
      writeId, 'compaction', triggerRef, offered, candidateResults, attemptResults, recordEventRefs, indexEventRefs,
      writeStagesNotCompleted(attemptResults),
    ), warn(this.ctx))
  }

  /**
   * Track one step boundary. `step/start` records the window; `step/end` queues the execution-fact judgement for the
   * window it closes, so a read after the step waits for that judgement.
   */
  private observeStep(session: Session, event: SessionEvent<'step/start' | 'step/end'>): void {
    const agent = this.agentsBySession.get(session.id)
    if (agent === undefined || agent.session.id !== session.id) return
    if (event.type === 'step/start') {
      this.stepLoad.set(agent, { count: 0, bytes: 0 })
      this.openSteps.set(agent, {
        seq: Number(event.seq), turn: event.data.turn, step: event.data.step,
        signal: this.turnSignals.get(agent) ?? new AbortController().signal,
      })
      return
    }
    const opened = this.openSteps.get(agent)
    this.openSteps.delete(agent)
    if (opened === undefined) return
    this.admitExecutionFacts(agent, opened, Number(event.seq))
  }

  /** Submit one closed step with its source count and encoded text size. */
  private admitExecutionFacts(
    agent: Agent,
    opened: OpenStep,
    stepEndSeq: number,
  ): void {
    if ((this.config.executionAdmission ?? 'off') !== 'verified' || !this.state().enabled) return
    const scope = this.config.scopes[0]
    const weight = this.stepLoad.get(agent)
    this.stepLoad.delete(agent)
    this.queueLiveAdmission(agent, 'execution', weight?.bytes ?? 0, Math.max(1, weight?.count ?? 0),
      signal => this.admitStepFacts(agent, opened, stepEndSeq, scope, signal))
  }

  /** Publish one receipt for either a live or replayed execution step. */
  private writeExecutionCandidates(
    agent: Agent,
    session: Session,
    writeId: string,
    triggerRef: MemoryWriteTriggerRef,
    window: MemoryWriteWindowFact,
    status: MemoryWriteCandidatesEventData['status'],
    reason: string | undefined,
    candidateFacts: readonly MemoryWriteCandidateFact[],
    exclusions: readonly MemoryWriteExclusionFact[],
    scanned: ReturnType<typeof scanExecutionWindow> | undefined,
  ): boolean {
    // A disposed Agent's Session may already be detached; appending then would fork the log.
    if (this.disposedAgents.has(agent) || !this.agentsBySession.has(session.id)) return false
    // Coverage follows whether the scan ran, not the entry's status: a read window with no candidates is
    // complete, while a branch that returned before reading must not claim either list is complete.
    const unexamined = scanned?.unexaminedSourceSeqs ?? []
    const coverage = scanned === undefined
      ? { sourceWindowComplete: false, candidateListComplete: false, missingEvidence: [`${reason ?? status}: source window not inspected`] }
      : unexamined.length === 0
        ? { sourceWindowComplete: true, candidateListComplete: true, missingEvidence: [] }
        : {
          sourceWindowComplete: false, candidateListComplete: false,
          missingEvidence: ['execution candidate limit stopped the scan before the window ended'],
        }
    return appendMemoryWriteCandidatesEvent(session, {
      version: 1, writeId, origin: 'execution', status,
      ...(reason === undefined ? {} : { reason }),
      triggerRef, window, candidates: candidateFacts, exclusions,
      ...(unexamined.length === 0 ? {} : {
        unexaminedSourceRefs: unexamined.map(seq => sourceRefOf(session.id, SessionSeq(seq))),
      }),
      coverage,
    }, warn(this.ctx)) !== undefined
  }

  private async indexOriginals(
    agent: Agent, scope: string, scan: ReturnType<typeof scanExecutionWindow>, end: number, writeId: string, signal: AbortSignal,
  ): Promise<Map<number, MemoryCreateAttempt>> {
    const originals = new Map<number, MemoryCreateAttempt>()
    const grants = this.config.fullTextSources
    if (!grants?.length) return originals
    const session = agent.session
    const projection = this.projectionFor(agent, this.switchConfig())
    const fresh = projection.controller.captureAdmissionGeneration()
    for (const row of scan.authorizedOriginals(grants)) {
      signal.throwIfAborted()
      const grant = this.access(session)?.original(scope, row.role)
      if (!grant || !this.permitted('index') || !fresh()) break
      const id = createMemoryId(`${session.id}:execution:${end}:${row.id}`)
      if (projection.store.get(id)) continue
      const text = row.content
      const source = sourceRefOf(session.id, SessionSeq(row.seq))
      let attempt = this.createAttempt(agent, {
        id, scope, kind: 'fact', content: text, sourceRefs: [source], ...this.sourceTimeFields(session, source),
      }, { writeId, origin: 'execution', attemptId: randomUUID() }, true, undefined, row.role)
      if (attempt.completeHybrid) attempt = await attempt.completeHybrid(signal)
      originals.set(row.seq, attempt)
    }
    return originals
  }

  private async admitStepFacts(
    agent: Agent,
    opened: OpenStep,
    stepEndSeq: number,
    scope: string | undefined,
    signal: AbortSignal,
    replay?: ReplayJudgement,
  ): Promise<void> {
    const session: Session = agent.session
    const writeId = replay?.writeId ?? randomUUID()
    const triggerRef: MemoryWriteTriggerRef = { sessionId: session.id, eventSeq: SessionSeq(stepEndSeq), eventType: 'step/end' }
    const window: MemoryWriteWindowFact = { kind: 'execution', stepStartSeq: SessionSeq(opened.seq), stepEndSeq: SessionSeq(stepEndSeq) }
    // Defined before the closures so an early-return branch can never observe a binding in its temporal dead zone.
    // Reading stays lazy: a step that returns before offering has not inspected its window and must not claim it did.
    let scanned: ReturnType<typeof scanExecutionWindow> | undefined
    const sourceScan = (): ReturnType<typeof scanExecutionWindow> => {
      scanned ??= replay?.sourceScan ?? scanExecutionWindow(
        // oxlint-disable-next-line typescript/no-deprecated -- Limit the existing live read to its closed step.
        session.snapshotEvents(SessionLogOffset(opened.seq), SessionLogOffset(stepEndSeq + 1)), opened.seq, stepEndSeq)
      return scanned
    }
    const candidatesEvent = (
      status: MemoryWriteCandidatesEventData['status'],
      reason: string | undefined,
      candidateFacts: readonly MemoryWriteCandidateFact[],
      exclusions: readonly MemoryWriteExclusionFact[],
    ): void => {
      this.writeExecutionCandidates(agent, session, writeId, triggerRef, window, status, reason, candidateFacts, exclusions, scanned)
    }
    const finish = (
      decision: MemoryWriteDecisionEventData,
      result: Omit<MemoryWriteResultEventData, 'version' | 'writeId' | 'origin' | 'triggerRef' | 'nativeWriteDecisionRef' | 'reportedCounts'>,
    ): void => {
      if (this.disposedAgents.has(agent) || !this.agentsBySession.has(session.id)) return
      const decisionEvent = appendMemoryWriteDecision(session, decision, warn(this.ctx))
      appendMemoryWriteResultEvent(session, {
        version: 1, writeId, origin: 'execution', triggerRef, ...result,
        ...(decisionEvent === undefined ? {} : { nativeWriteDecisionRef: { sessionId: session.id, seq: decisionEvent.seq } }),
        reportedCounts: {
          candidateRecords: decision.candidateRecords,
          ...(decision.writtenRecords === undefined ? {} : { writtenRecords: decision.writtenRecords }),
        },
      }, warn(this.ctx))
    }
    const empty = {
      candidateResults: [], attemptResults: [], recordEventRefs: [], indexEventRefs: [],
      partialFailures: [], missingEvidence: [],
    }
    if (signal.aborted || opened.signal.aborted) {
      candidatesEvent('skipped', 'cancelled', [], [])
      finish({ turn: opened.turn, step: opened.step, outcome: 'failed', reason: 'cancelled', candidateRecords: 0 }, empty)
      return
    }
    if (scope === undefined) {
      candidatesEvent('skipped', 'no-scope', [], [])
      finish({ turn: opened.turn, step: opened.step, outcome: 'skipped', reason: 'no-scope', candidateRecords: 0 }, empty)
      return
    }
    const admitter = this.ctx.get('continuumMemoryAdmitter')
    if (admitter?.judgeExecution === undefined) {
      candidatesEvent('skipped', 'no-admitter', [], [])
      finish({ turn: opened.turn, step: opened.step, outcome: 'skipped', reason: 'no-admitter', candidateRecords: 0 }, empty)
      return
    }
    const candidates = sourceScan().candidates
    const offered: MemoryWriteCandidateFact[] = executionCandidateFacts(session, sourceScan())
    if (candidates.length === 0) {
      candidatesEvent('skipped', 'no-candidates', [], [])
      finish({ turn: opened.turn, step: opened.step, outcome: 'skipped', reason: 'no-new-facts', candidateRecords: 0 }, empty)
      return
    }
    if (replay?.candidatesPublished !== true) candidatesEvent('candidates_ready', undefined, offered, [])
    // The projection's generation invalidates a proposal judged across a disable and re-enable.
    const projection = this.projectionFor(agent, this.switchConfig())
    const fresh = projection.controller.captureAdmissionGeneration()
    const isCurrent = (): boolean => !signal.aborted && !opened.signal.aborted && fresh() && this.permitted('index')
    const originals = replay?.originals ?? await this.indexOriginals(agent, scope, sourceScan(), stepEndSeq, writeId, signal)
    let kept: readonly ContinuumAdmittedMemory[]
    try {
      kept = !this.permitted('sendToJev') || !isCurrent() ? [] : replay?.judge === undefined
        ? await admitter.judgeExecution(agent, {
          candidates: candidates.filter(row => !sourceScan().readbacks.has(row.seq)), isCurrent, writeId,
        }, signal)
        : await replay.judge()
    } catch (error: unknown) {
      if (isCurrent()) {
        this.ctx.logger.warn(`continuum execution judge failed: ${String(error)}`)
        finish(
          { turn: opened.turn, step: opened.step, outcome: 'failed', reason: 'error', candidateRecords: candidates.length },
          { ...empty, candidateResults: offered.map(entry => ({ candidateId: entry.candidateId, status: 'failed', reason: 'judge-error' })), partialFailures: ['judge-error'] },
        )
      } else {
        finish(
          { turn: opened.turn, step: opened.step, outcome: 'failed', reason: 'cancelled', candidateRecords: candidates.length },
          { ...empty, candidateResults: offered.map(entry => ({ candidateId: entry.candidateId, status: 'cancelled' })) },
        )
      }
      return
    }
    if (!isCurrent()) {
      finish(
        { turn: opened.turn, step: opened.step, outcome: 'skipped', reason: 'stale', candidateRecords: candidates.length },
        { ...empty, candidateResults: offered.map(entry => ({ candidateId: entry.candidateId, status: 'cancelled', reason: 'stale' })) },
      )
      return
    }
    // Fresh replay already queued the user's document. Execution must not overtake it.
    const deferHybrid = this.config.candidatePool === 'hybrid'
      && (this.replayAdmissionSessions.has(session) || this.windowContext.getStore()?.agent === agent)
    const keptById = new Map(kept.map(memory => [memory.id, memory]))
    const candidateResults: MemoryCandidateResultFact[] = []
    const attemptResults: MemoryAttemptResultFact[] = []
    const recordEventRefs: { sessionId: SessionId; seq: SessionSeq }[] = []
    const indexEventRefs: { sessionId: SessionId; seq: SessionSeq; kind: 'l1' | 'lexical' }[] = []
    for (const candidate of candidates) {
      if (sourceScan().readbacks.has(candidate.seq)) {
        candidateResults.push({ candidateId: candidate.id, status: 'rejected', reason: 'history-readback' })
        continue
      }
      const original = originals.get(candidate.seq)
      const memory = keptById.get(candidate.id)
      if (original && !memory) {
        const { attempt, created } = original
        if (attempt.recordEventRef) recordEventRefs.push(attempt.recordEventRef)
        indexEventRefs.push(...original.indexEvents.map(event => indexRef(session.id, event)))
        attemptResults.push({ ...attempt, candidateId: candidate.id, l1Status: 'not_applicable' })
        candidateResults.push({ candidateId: candidate.id, status: attempt.recordEventRef ? 'record_accepted' : 'failed',
          record: recordRefOf(created), attemptId: attempt.attemptId })
        continue
      }
      if (memory === undefined) {
        candidateResults.push({ candidateId: candidate.id, status: 'rejected', reason: 'judge-rejected' })
        continue
      }
      const id = createMemoryId(`${String(session.id)}:execution:${String(stepEndSeq)}:${candidate.id}`)
      if (!original && projection.store.get(id) !== undefined) {
        const recovered = replay?.recoveryWrites === undefined ? undefined : this.restoreRecordIndex(
          agent, id, writeId, 'execution', sourceRefOf(session.id, SessionSeq(candidate.seq)), memory, replay.recoveryWrites,
        )
        if (recovered === undefined) {
          candidateResults.push({ candidateId: candidate.id, status: 'already_exists', reason: 'existing-record' })
          continue
        }
        recordEventRefs.push(recovered.record)
        indexEventRefs.push(...recovered.indexes)
        attemptResults.push({ ...recovered.attempt, candidateId: candidate.id })
        candidateResults.push({ candidateId: candidate.id, status: 'record_accepted', record: recordRefOf(recovered.value),
          attemptId: recovered.attempt.attemptId })
        continue
      }
      const attemptId = original?.attempt.attemptId ?? randomUUID()
      let attempt: MemoryCreateAttempt
      try {
        attempt = original ?? this.createAttempt(agent, {
          id, kind: 'fact', scope,
          content: executionRecordContent(candidate.content),
          // The source is the message that carries the text, so history readback resolves it.
          sourceRefs: [sourceRefOf(session.id, SessionSeq(candidate.seq))],
          ...this.sourceTimeFields(session, sourceRefOf(session.id, SessionSeq(candidate.seq))),
        }, { writeId, origin: 'execution', attemptId }, !deferHybrid)
        if (attempt.completeHybrid !== undefined) attempt = await attempt.completeHybrid(signal)
      } catch (error: unknown) {
        this.ctx.logger.warn(`continuum execution record was not written: ${String(error)}`)
        candidateResults.push({ candidateId: candidate.id, status: 'failed', reason: 'store-rejected', attemptId })
        attemptResults.push({
          attemptId, proposedRecordId: String(id), candidateId: candidate.id, origin: 'execution',
          storeStatus: 'rejected', appendStatus: 'unverifiable', indexStatus: 'not_attempted', l1Status: 'not_applicable',
          failure: { stage: 'store', message: errorMessage(error) },
        })
        continue
      }
      recordEventRefs.push(...(attempt.attempt.recordEventRef === undefined ? [] : [attempt.attempt.recordEventRef]))
      indexEventRefs.push(...attempt.indexEvents.map(event => indexRef(session.id, event)))
      // The L1 entry is appended after the record attempt, so its own outcome settles the candidate and the L1 status.
      let candidateResult: MemoryCandidateResultFact
      let l1Status: MemoryAttemptResultFact['l1Status'] = attempt.attempt.l1Status
      if (attempt.attempt.appendStatus !== 'accepted') {
        candidateResult = { candidateId: candidate.id, status: 'failed', reason: 'record-append-rejected', record: recordRefOf(attempt.created), attemptId }
      } else {
        try {
          // `origin: 'execution'` names this path. The admission source union covers compaction and human messages
          // only, and execution has no untagged fallback because the admitter must return `judgeExecution`, so no
          // separate tag source is recorded here.
          const indexEvent = appendMemoryIndexEvent(session, {
            id, scope: attempt.created.scope, ...indexClassification(attempt.created, memory),
            source: { sessionId: session.id, eventSeq: SessionSeq(candidate.seq) },
          }, undefined, { writeId, origin: 'execution', attemptId })
          indexEventRefs.push({ sessionId: session.id, seq: indexEvent.seq, kind: 'l1' })
          projection.tags.add(indexEvent.data.entry)
          if (deferHybrid) this.queueHybridTagRecovery(agent, indexEvent.data)
          else await this.projectHybridTags(agent, indexEvent.data, signal)
          l1Status = 'added'
          candidateResult = { candidateId: candidate.id, status: 'record_accepted', record: recordRefOf(attempt.created), attemptId }
        } catch (error: unknown) {
          this.ctx.logger.warn(`continuum L1 index entry was not written: ${String(error)}`)
          l1Status = 'failed'
          candidateResult = { candidateId: candidate.id, status: 'record_accepted', reason: 'l1-index-rejected', record: recordRefOf(attempt.created), attemptId }
        }
      }
      attemptResults.push({ ...attempt.attempt, candidateId: candidate.id, l1Status })
      candidateResults.push(candidateResult)
    }
    const written = candidateResults.filter(entry => entry.status === 'record_accepted').length
    const partialFailures = writeStagesNotCompleted(attemptResults)
    // A zero-write batch that also failed a stage is not the same as one where the admitter kept nothing.
    const failed = written === 0 && partialFailures.length > 0
    finish(written === 0
      ? failed
        ? { turn: opened.turn, step: opened.step, outcome: 'failed', reason: 'error', candidateRecords: candidates.length }
        : { turn: opened.turn, step: opened.step, outcome: 'skipped', reason: 'no-new-facts', candidateRecords: candidates.length }
      : {
        turn: opened.turn, step: opened.step, outcome: 'admitted', reason: 'admitted',
        candidateRecords: candidates.length, writtenRecords: written,
      }, {
      candidateResults, attemptResults, recordEventRefs, indexEventRefs,
      partialFailures,
      missingEvidence: [],
    })
  }

  /** Compaction admission needs a mounted Reflex admitter; the other modes do not depend on it. */
  private reflexReady(): boolean {
    return this.config.admission !== 'compaction' || this.ctx.get('continuumMemoryAdmitter') !== undefined
  }

  /** Candidates the mounted admitter keeps, with tags; every candidate untagged when it fails, none when it was removed. */
  private async admitted(
    agent: Agent, candidates: readonly ContinuumAdmissionCandidate[], signal: AbortSignal, writeId?: string,
  ): Promise<{ readonly admitted: readonly ContinuumAdmittedMemory[]; readonly tagSource: 'reflex' | 'fallback-untagged' | 'unjudged' }> {
    const all = candidates.map(candidate => ({ id: candidate.id, tags: [] }))
    const admitter = this.ctx.get('continuumMemoryAdmitter')
    if (admitter === undefined) return { admitted: [], tagSource: 'unjudged' }
    try {
      const admission = await admitter.admit(agent, {
        candidates: candidates.map(({ id, content }) => ({ id, content })),
        isCurrent: () => !signal.aborted && this.state().enabled,
        ...(writeId === undefined ? {} : { writeId }),
      }, signal)
      return { admitted: admission.admitted, tagSource: 'reflex' }
    } catch (error: unknown) {
      signal.throwIfAborted()
      // Losing a compacted message is worse than keeping one that is not needed.
      this.ctx.logger.warn(`continuum admitter failed; admitting every compacted message: ${String(error)}`)
      return { admitted: all, tagSource: 'fallback-untagged' }
    } finally {
      signal.throwIfAborted()
    }
  }

  /** Reuse the persisted decision when only its derived indexes failed. */
  private indexOnlyJudgement(agent: Agent, step: ReplayStep): ContinuumAdmittedMemory[] | undefined {
    const writes = step.recoveryWrites
    const result = writes?.results.get(step.writeId)
    if (writes === undefined || result === undefined || result.partialFailures.length === 0
      || result.missingEvidence.length > 0 || result.candidateResults.length !== step.candidates.length
      || result.attemptResults.some(attempt => attempt.appendStatus !== 'accepted'
        || (attempt.failure !== undefined && attempt.failure.stage !== 'index'))) return undefined
    const byId = new Map(result.candidateResults.map(entry => [entry.candidateId, entry]))
    const kept: ContinuumAdmittedMemory[] = []
    for (const candidate of step.candidates) {
      const entry = byId.get(candidate.id)
      if (entry?.status === 'rejected') continue
      if (entry?.status !== 'record_accepted' || entry.record === undefined) return undefined
      const id = createMemoryId(entry.record.recordId)
      const stored = writes.records.get(id)
      if (stored === undefined || stored.data.writeId !== step.writeId || stored.data.origin !== 'execution'
        || !stored.data.record.sourceRefs.some(ref => ref.sessionId === agent.session.id && ref.eventSeq === candidate.seq)
      ) return undefined
      const indexed = writes.l1.get(id)
      if (indexed === undefined || indexed.data.writeId !== step.writeId) return undefined
      const { tags, taxonomy, judgementSeq, facets } = indexed.data.entry
      kept.push({ id: candidate.id, tags, ...(facets ? { facets } : {}), ...(taxonomy === undefined ? {} : { taxonomy }),
        ...(judgementSeq === undefined ? {} : { judgementSeq }) })
    }
    return kept
  }

  /** Rebuild missing lexical entries without repeating a settled admission. */
  private resumeSettledIndexes(
    agent: Agent, candidate: MemoryWriteCandidatesEventData, writes: ReturnType<typeof replayWriteEvidence>,
  ): void {
    if (writes.verifiedHybrid) return
    if (this.config.candidatePool === 'hybrid' && this.config.recoveryManifestPath === undefined
      && this.config.evidenceCoverageMode !== 'active') return
    const result = writes.results.get(candidate.writeId)
    for (const entry of result?.candidateResults ?? []) {
      if (entry.status !== 'record_accepted' || entry.record === undefined) continue
      const id = createMemoryId(entry.record.recordId)
      const stored = writes.records.get(id)
      if (stored === undefined || stored.data.writeId !== candidate.writeId || stored.data.origin !== candidate.origin
        || stored.data.attemptId === undefined || stored.data.record.revision !== entry.record.revision
        || (this.config.candidatePool !== 'hybrid' && writes.applied.has(recordIndexKey(id, entry.record.revision)))) continue
      const record = this.projectionFor(agent, this.switchConfig()).store.get(id)
      if (record === undefined || record.status !== 'active' || record.revision !== entry.record.revision) continue
      const attribution = { writeId: candidate.writeId, origin: candidate.origin, attemptId: stored.data.attemptId }
      if (this.config.candidatePool === 'hybrid') {
        this.queueHybridCreate(agent, record, attribution)
        const l1 = writes.l1.get(id)
        if (l1?.data.writeId === candidate.writeId) this.queueHybridTagRecovery(agent, l1.data)
        continue
      }
      this.controller(agent).observe(record, agent.session, attribution, writes.queued.has(recordIndexKey(id, record.revision)))
    }
  }

  /** Restore only the missing index facts of an accepted record. */
  private restoreRecordIndex(
    agent: Agent, id: MemoryId, writeId: string, origin: 'execution' | 'user-message',
    source: MemorySourceRef, classification: Omit<ContinuumAdmittedMemory, 'id'>, evidence: ReturnType<typeof replayWriteEvidence>,
  ) {
    if (this.config.candidatePool === 'hybrid' && this.config.recoveryManifestPath === undefined
      && this.config.evidenceCoverageMode !== 'active') return undefined
    const stored = evidence.records.get(id)
    if (stored === undefined || stored.data.writeId !== writeId || stored.data.origin !== origin
      || stored.data.attemptId === undefined || !stored.data.record.sourceRefs.some(ref =>
      ref.sessionId === source.sessionId && ref.eventSeq === source.eventSeq)) return undefined
    const session = agent.session
    const value = this.projectionFor(agent, this.switchConfig()).store.get(id)
    if (!value || value.status !== 'active' || value.revision !== stored.data.record.revision) return undefined
    const attemptId = stored.data.attemptId
    const attribution = { writeId, origin, attemptId }
    const key = recordIndexKey(id, value.revision)
    const queued = evidence.queued.get(key)
    const applied = evidence.applied.get(key)
    const indexes: { sessionId: SessionId; seq: SessionSeq; kind: 'l1' | 'lexical' }[] = []
    if (queued !== undefined) indexes.push(indexRef(session.id, queued))
    if (applied !== undefined) indexes.push(indexRef(session.id, applied))
    if (this.config.candidatePool === 'hybrid') {
      const recovered = this.queueHybridCreate(agent, value, attribution)
      indexes.push(indexRef(session.id, recovered))
    } else if (queued === undefined || applied === undefined) {
      const recovered = this.controller(agent).observe(value, session, attribution, queued !== undefined)
      indexes.push(...recovered.filter(event => event.type !== 'continuum/memory-index-rebuilt' || event.data.scope === 'bounded')
        .map(event => indexRef(session.id, event)))
    }
    const currentL1 = evidence.l1.get(id)
    const l1 = currentL1 !== undefined && currentL1.data.writeId === writeId ? currentL1 : appendMemoryIndexEvent(
      session, { id, scope: value.scope, source, ...indexClassification(value, classification) },
      origin === 'user-message' ? { source: 'user-message', tagSource: 'unjudged' } : undefined, attribution,
    )
    this.projectionFor(agent, this.switchConfig()).tags.add(l1.data.entry)
    const recoveredTags = this.queueHybridTagRecovery(agent, l1.data)
    if (recoveredTags !== undefined) indexes.push(indexRef(session.id, recoveredTags))
    indexes.push({ sessionId: session.id, seq: l1.seq, kind: 'l1' })
    const record = { sessionId: session.id, seq: stored.seq }
    const attempt: MemoryAttemptResultFact = {
      attemptId, origin, proposedRecordId: id, storeStatus: 'created', appendStatus: 'accepted',
      indexStatus: this.config.candidatePool === 'hybrid' ? 'queued' : 'observed', l1Status: 'added', recordEventRef: record,
    }
    return { record, value, indexes, attempt }
  }

  /** Admit one committed human message when the protected automatic mode is enabled. */
  private admitUserMessage(
    session: Session, event: SessionEvent, replayWrite?: string, recovery?: ReturnType<typeof replayWriteEvidence>,
  ): void {
    if ((this.config.admission ?? 'explicit') !== 'user-message' || !this.state().enabled || event.type !== 'user/message') return
    if (!this.permitted('index')) return
    // Recall output and runtime context ride the user role but no person wrote
    // them; admission only describes human input, so they get no candidate and
    // no writeId of their own.
    if (event.data.source.kind !== 'user') return
    const content = memorySourceText(event)
    const scope = this.config.scopes[0]
    const writeId = replayWrite ?? randomUUID()
    const triggerRef: MemoryWriteTriggerRef = { sessionId: session.id, eventSeq: event.seq, eventType: event.type }
    const sourceRefs: [MemorySourceRef, ...MemorySourceRef[]] = [sourceRefOf(session.id, event.seq)]
    if (content.length === 0 || scope === undefined) {
      appendMemoryWriteCandidatesEvent(session, {
        version: 1, writeId, origin: 'user-message', status: 'skipped',
        reason: scope === undefined ? 'no-scope' : 'empty-text', triggerRef,
        window: { kind: 'user-message', messageSeq: event.seq },
        candidates: [], exclusions: [{ sourceRefs, reason: scope === undefined ? 'not-human-text' : 'empty-text' }],
        coverage: { sourceWindowComplete: true, candidateListComplete: true, missingEvidence: [] },
      }, warn(this.ctx))
      return
    }
    const agent = this.agentsBySession.get(session.id) ?? this.ctx.get('agents')?.currentInitiator()
    if (agent === undefined || agent.session.id !== session.id) {
      appendMemoryWriteCandidatesEvent(session, {
        version: 1, writeId, origin: 'user-message', status: 'skipped', reason: 'no-agent', triggerRef,
        window: { kind: 'user-message', messageSeq: event.seq }, candidates: [],
        exclusions: [{ sourceRefs, reason: 'out-of-window' }],
        coverage: { sourceWindowComplete: true, candidateListComplete: true, missingEvidence: [] },
      }, warn(this.ctx))
      return
    }
    const id = createMemoryId(`${String(session.id)}:${String(event.seq)}`)
    const store = this.storeFor(agent)
    const candidateText = event.data.content
      .filter((block): block is { readonly type: 'text'; readonly text: string } => block.type === 'text')
      .map(block => block.text).join('\n')
    const offered: MemoryWriteCandidateFact[] = [{
      candidateId: String(id), sourceRefs,
      normalization: {
        textBlocksOnly: true, joinSeparator: '\n', trim: true,
        sourceChars: candidateText.length, candidateChars: content.length, truncated: false,
      },
      targetRecordId: String(id),
    }]
    if (store.get(id) !== undefined) {
      const recovered = recovery === undefined ? undefined : this.restoreRecordIndex(
        agent, id, writeId, 'user-message', sourceRefs[0], { tags: [] }, recovery,
      )
      if (recovered !== undefined) {
        appendMemoryWriteResultEvent(session, writeResultOf(
          writeId, 'user-message', triggerRef, offered, [{
            candidateId: id, status: 'record_accepted', record: recordRefOf(recovered.value), attemptId: recovered.attempt.attemptId,
          }], [{ ...recovered.attempt, candidateId: id }], [recovered.record], recovered.indexes, [],
        ), warn(this.ctx))
        return
      }
      appendMemoryWriteCandidatesEvent(session, {
        version: 1, writeId, origin: 'user-message', status: 'skipped', reason: 'existing-record', triggerRef,
        window: { kind: 'user-message', messageSeq: event.seq }, candidates: [],
        exclusions: [{ sourceRefs, reason: 'existing-record' }],
        coverage: { sourceWindowComplete: true, candidateListComplete: true, missingEvidence: [] },
      }, warn(this.ctx))
      appendMemoryWriteResultEvent(session, writeResultOf(writeId, 'user-message', triggerRef, [], [], [], [], [], []), warn(this.ctx))
      return
    }
    appendMemoryWriteCandidatesEvent(session, {
      version: 1, writeId, origin: 'user-message', status: 'candidates_ready', triggerRef,
      window: { kind: 'user-message', messageSeq: event.seq }, candidates: offered, exclusions: [],
      coverage: { sourceWindowComplete: true, candidateListComplete: true, missingEvidence: [] },
    }, warn(this.ctx))
    const attemptId = randomUUID()
    const attempt = this.createAttempt(agent, {
      id, kind: 'fact', scope, content, sourceRefs,
      ...this.sourceTimeFields(session, sourceRefs[0]),
    }, { writeId, origin: 'user-message', attemptId })
    const indexEventRefs: { sessionId: SessionId; seq: SessionSeq; kind: 'l1' | 'lexical' }[] =
      attempt.indexEvents.map(indexed => ({ sessionId: session.id, seq: indexed.seq, kind: 'lexical' as const }))
    let result: MemoryCandidateResultFact
    let l1Status: 'added' | 'failed' | 'unverifiable' = 'unverifiable'
    if (attempt.attempt.appendStatus !== 'accepted') {
      result = { candidateId: String(id), status: 'failed', reason: 'record-append-rejected', record: recordRefOf(attempt.created), attemptId }
    } else {
      // The record says the content was stored; the index says it became findable. `user-message` admission runs no
      // tag judgement, so the entry is written untagged rather than borrowing the compaction path's tags.
      try {
        const indexEvent = appendMemoryIndexEvent(session, {
          id, scope: attempt.created.scope, tags: [], source: { sessionId: session.id, eventSeq: event.seq },
        }, { source: 'user-message', tagSource: 'unjudged' }, { writeId, origin: 'user-message', attemptId })
        indexEventRefs.push({ sessionId: session.id, seq: indexEvent.seq, kind: 'l1' })
        this.projectionFor(agent, this.switchConfig()).tags.add(indexEvent.data.entry)
        l1Status = 'added'
        result = { candidateId: String(id), status: 'record_accepted', record: recordRefOf(attempt.created), attemptId }
      } catch (error: unknown) {
        this.ctx.logger.warn(`continuum L1 index entry was not written: ${String(error)}`)
        l1Status = 'failed'
        result = { candidateId: String(id), status: 'record_accepted', reason: 'l1-index-rejected', record: recordRefOf(attempt.created), attemptId }
      }
    }
    appendMemoryWriteResultEvent(session, writeResultOf(
      writeId, 'user-message', triggerRef, offered, [result], [{ ...attempt.attempt, candidateId: String(id), l1Status }],
      attempt.attempt.recordEventRef === undefined ? [] : [attempt.attempt.recordEventRef], indexEventRefs,
      writeStagesNotCompleted([{ ...attempt.attempt, candidateId: String(id), l1Status }]),
    ), warn(this.ctx))
    const admitter = this.ctx.get('continuumMemoryAdmitter')
    const classifyMessage = admitter?.classifyStoredMessage?.bind(admitter)
    if (recovery !== undefined || attempt.attempt.appendStatus !== 'accepted') return
    if (!this.permitted('sendToJev') || classifyMessage === undefined || l1Status !== 'added') {
      if (attempt.attempt.indexStatus === 'queued') this.queueLiveAdmission(agent, 'user-message', Buffer.byteLength(content), 1)
      return
    }
    const record = attempt.created
    this.queueLiveAdmission(agent, 'user-message', Buffer.byteLength(content), 1, async (signal, current) => {
      const isCurrent = (): boolean => current() && !signal.aborted && !this.disposedAgents.has(agent) && this.state().enabled
        && this.permitted('sendToJev') && sameService(this.ctx.get('continuumMemoryAdmitter'), admitter) && store.get(id) === record
      if (!isCurrent()) return
      const judged = await classifyMessage(agent, { id, content: record.content }, writeId, isCurrent, signal)
      if (!isCurrent() || judged?.id !== id || judged.taxonomy === undefined) return
      const index = appendMemoryIndexEvent(session, {
        id, scope: record.scope, source: sourceRefs[0], ...indexClassification(record, judged),
      },
      { source: 'user-message', tagSource: 'reflex' }, { writeId, origin: 'user-message', attemptId })
      this.projectionFor(agent, this.switchConfig()).tags.add(index.data.entry)
      if (this.windowContext.getStore()?.agent === agent) this.queueHybridTagRecovery(agent, index.data)
      else await this.projectHybridTags(agent, index.data, signal)
    })
  }
}

function indexClassification(record: MemoryRecord, classification: Omit<ContinuumAdmittedMemory, 'id'>) {
  const facets = classification.facets?.filter(span => span.start >= 0 && span.end > span.start && span.end <= record.content.length)
  return { tags: [...classification.tags], ...(facets?.length ? { facets } : {}),
    ...(classification.taxonomy === undefined ? {} : { revision: record.revision, taxonomy: classification.taxonomy }),
    ...(classification.judgementSeq === undefined ? {} : { judgementSeq: classification.judgementSeq }) }
}

function hybridRecordKey(key: RecordKey): string {
  return JSON.stringify([key.recordId, key.revision])
}

function recordIndexKey(id: MemoryId, revision: number): string {
  return JSON.stringify([id, revision])
}

function replayWriteEvidence(sessionId: SessionId, events: readonly SessionEvent[]) {
  const userMessages = new Map<SessionSeq, MemoryWriteCandidatesEventData>()
  const execution = new Map<SessionSeq, MemoryWriteCandidatesEventData>()
  const results = new Map<string, MemoryWriteResultEventData>()
  const userSources: SessionEvent<'user/message'>[] = []
  const records = new Map<MemoryId, SessionEvent<'continuum/memory-record'>>()
  const queued = new Map<string, SessionEvent<'continuum/memory-index-queued'>>()
  const applied = new Map<string, SessionEvent<'continuum/memory-index-rebuilt'>>()
  const l1 = new Map<MemoryId, SessionEvent<'continuum/memory-index'>>()
  for (const event of events) {
    if (event.type === 'continuum/memory-record' && event.data.operation === 'create') records.set(event.data.record.id, event)
    if (event.type === 'continuum/memory-index' && event.data.writeId !== undefined) l1.set(event.data.entry.id, event)
    if (event.type === 'continuum/memory-index-queued' && event.data.revision !== undefined) {
      queued.set(recordIndexKey(event.data.recordId, event.data.revision), event)
    }
    if (event.type === 'continuum/memory-index-rebuilt' && event.data.scope === 'bounded') {
      for (const record of event.data.appliedRecords ?? []) applied.set(recordIndexKey(record.recordId, record.revision), event)
    }
    if (event.type === 'user/message') userSources.push(event)
    if (event.type === 'continuum/memory-write-result') {
      if (event.data.triggerRef?.sessionId === sessionId) results.set(event.data.writeId, event.data)
      continue
    }
    if (event.type !== 'continuum/memory-write-candidates' || event.data.triggerRef?.sessionId !== sessionId) continue
    if (event.data.origin === 'user-message') userMessages.set(event.data.triggerRef.eventSeq, event.data)
    if (event.data.origin === 'execution') execution.set(event.data.triggerRef.eventSeq, event.data)
  }
  return { userMessages, userSources, execution, results, records, queued, applied, l1, verifiedHybrid: false, settledReuse: false }
}

function replayWriteComplete(candidate: MemoryWriteCandidatesEventData, results: ReadonlyMap<string, MemoryWriteResultEventData>): boolean {
  const result = results.get(candidate.writeId)
  if (!candidate.coverage.sourceWindowComplete || !candidate.coverage.candidateListComplete
    || candidate.coverage.missingEvidence.length > 0) return false
  if (candidate.origin === 'user-message' && candidate.status === 'skipped'
    && (candidate.reason === 'empty-text' || candidate.reason === 'no-scope')) return true
  if (result === undefined || result.partialFailures.length > 0 || result.missingEvidence.length > 0) return false
  const settled = new Set(result.candidateResults.filter(entry => entry.status === 'record_accepted'
    || entry.status === 'already_exists' || entry.status === 'rejected').map(entry => entry.candidateId))
  return result.candidateResults.length === settled.size && candidate.candidates.every(entry => settled.has(entry.candidateId))
}

function replayWriteId(scope: ReplayAdmissionScope | undefined, source: SessionSeq): string | undefined {
  if (scope === undefined) return undefined
  return createHash('sha256').update(JSON.stringify([scope.replayId, Number(source)])).digest('hex')
}

/** One create attempt's completed boundary, with the index events it appended. */
interface MemoryCreateAttempt {
  readonly created: MemoryRecord
  readonly attempt: MemoryAttemptResultFact
  readonly indexEvents: MemoryIndexObservation
  /** Internal admissions await this exact record commit before applying its tags, without queueing behind themselves. */
  readonly completeHybrid?: (signal: AbortSignal) => Promise<MemoryCreateAttempt>
}

/** Preserve the first local failure, not a later dependent tag failure or arbitrary provider text. */
function indexFailureFact(record: MemoryRecord, error: unknown, duration: number) {
  const detail = error instanceof Error && 'indexFailure' in error && error.indexFailure && typeof error.indexFailure === 'object'
    ? error.indexFailure : {}
  const safe = (value: unknown, allowed: readonly string[], fallback: string) =>
    typeof value === 'string' && allowed.includes(value) ? value : fallback
  const bytes = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  const phases = ['admission', 'queue', 'startup', 'execution', 'response', 'decode', 'request-rejected']
  const kinds = ['timeout', 'busy', 'cancelled', 'disposed', 'budget', 'transport', 'invalid', 'failed']
  const code = error instanceof Bm25StoreError ? error.code : error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'failed'
  return {
    recordId: record.id, revision: record.revision, recovered: false,
    phase: safe('phase' in detail ? detail.phase : undefined, phases, error instanceof Bm25StoreError ? 'sqlite' : 'index'),
    kind: safe('kind' in detail ? detail.kind : undefined, kinds, code),
    inputBytes: 'inputBytes' in detail && bytes(detail.inputBytes) ? detail.inputBytes : Buffer.byteLength(indexedBody(record)),
    ...('outputBytes' in detail && bytes(detail.outputBytes) ? { outputBytes: detail.outputBytes } : {}),
    elapsedMs: 'elapsedMs' in detail && typeof detail.elapsedMs === 'number' && Number.isFinite(detail.elapsedMs) && detail.elapsedMs >= 0
      ? detail.elapsedMs : Math.round(duration),
  }
}

/** Only local index work can be retried. A transport error needs explicit evidence from the document worker. */
function retryableIndexFailure(error: unknown): boolean {
  if (error instanceof Bm25StoreError) return error.code === 'queue-saturated' || error.code === 'busy-timeout'
  if (!(error instanceof Error)) return false
  if ('indexFailure' in error && error.indexFailure && typeof error.indexFailure === 'object' && 'kind' in error.indexFailure) {
    const detail = error.indexFailure
    return detail.kind === 'timeout' || detail.kind === 'busy'
      || (detail.kind === 'transport' && 'phase' in detail && detail.phase === 'execution')
  }
  return error.name === 'TimeoutError' || /^Continuum (?:ranker is busy|document indexing request .*?(?:timed out|overall deadline))/.test(error.message)
}

/** Message text of an error without assuming its concrete class. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Source reference for one Session event. */
function sourceRefOf(sessionId: SessionId, seq: SessionSeq): MemorySourceRef {
  return { sessionId, eventSeq: seq }
}

/** Record identity without an event reference; callers add the reference when they resolved it. */
function recordRefOf(record: MemoryRecord): MemoryRecordRefFact {
  return { recordId: String(record.id), revision: record.revision }
}

/** Index event reference plus its kind, so L1 and lexical events stay distinguishable. */
function indexRef(sessionId: SessionId, event: SessionEvent<'continuum/memory-index-rebuilt' | 'continuum/memory-index-queued'>): { sessionId: SessionId; seq: SessionSeq; kind: 'lexical' } {
  return { sessionId, seq: event.seq, kind: 'lexical' }
}

/** Warning sink from the service context. */
function warn(ctx: Context): (message: string) => void {
  return (message) => { ctx.logger.warn(message) }
}

/**
 * Stages a create left unfinished, named for the settlement's `partialFailures`.
 *
 * A record can be created while a later stage failed: the append did not land,
 * the index observer did not report, or the L1 entry was rejected. Every such
 * stage belongs in the summary — `l1Status: 'failed'` alone leaves the batch
 * reading as a clean success, and reconciliation reads that as a hidden
 * partial commit.
 * @param attempts - the attempts this write settled.
 * @returns one entry per attempt and unfinished stage, in attempt order.
 */
function writeStagesNotCompleted(attempts: readonly MemoryAttemptResultFact[]): string[] {
  const failures: string[] = []
  for (const attempt of attempts) {
    if (attempt.failure !== undefined) failures.push(`${attempt.proposedRecordId}: ${attempt.failure.stage}`)
    if (attempt.l1Status === 'failed') failures.push(`${attempt.proposedRecordId}: l1`)
  }
  return failures
}

/** One write result built from the candidate and attempt evidence collected so far. */
function writeResultOf(
  writeId: string,
  origin: MemoryWriteOrigin,
  triggerRef: MemoryWriteTriggerRef,
  offered: readonly MemoryWriteCandidateFact[],
  candidateResults: readonly MemoryCandidateResultFact[],
  attemptResults: readonly MemoryAttemptResultFact[],
  recordEventRefs: MemoryWriteResultEventData['recordEventRefs'],
  indexEventRefs: MemoryWriteResultEventData['indexEventRefs'],
  partialFailures: readonly string[],
): MemoryWriteResultEventData {
  const reported = candidateResults.map(result => result.candidateId)
  return {
    version: 1, writeId, origin, triggerRef,
    candidateResults, attemptResults, recordEventRefs, indexEventRefs,
    partialFailures,
    missingEvidence: offered.map(candidate => candidate.candidateId).filter(id => !reported.includes(id)),
  }
}

/** Normalize the execution candidates offered by either live or replay admission. */
function executionCandidateFacts(
  session: Session, scan: ReturnType<typeof scanExecutionWindow>,
): MemoryWriteCandidateFact[] {
  return scan.candidates.map((candidate) => {
    const seq = SessionSeq(candidate.seq)
    const sourceChars = scan.lengths.get(candidate.seq) ?? candidate.content.length
    return {
      candidateId: candidate.id,
      sourceRefs: [sourceRefOf(session.id, seq)],
      normalization: {
        textBlocksOnly: true, joinSeparator: '\n', trim: true,
        sourceChars, candidateChars: candidate.content.length,
        truncated: sourceChars > candidate.content.length,
      },
    }
  })
}

/** Match history readbacks against calls in the already supplied, contiguous step window. */
function scanExecutionWindow(events: readonly SessionEvent[], start: number, end: number) {
  const scan = executionSourceScan(events, start, end)
  const lengths = new Map<number, number>()
  const originals = new Map<number, string>()
  const readbacks = new Set<number>()
  const offset = Number(events[0]?.seq ?? 0)
  // A history lookup remains a readback when the tool runtime omits sourceEventSeqs.
  const archiveCalls = new Set(events.flatMap(event => event.type === 'tool/call' && ['search_shared_history', 'memory_search', 'history_read', 'history_search'].includes(event.data.name)
    && event.seq >= start && event.seq < end ? [event.data.callId] : []))
  for (const { seq } of scan.candidates) {
    const result = events[seq - offset]
    if (result?.seq === seq) {
      const text = sourceText(result)
      lengths.set(seq, text.length)
      originals.set(seq, text)
    }
    if (result?.type !== 'tool/result' || result.seq !== seq) continue
    if (archiveCalls.has(result.data.message.toolCallId)) readbacks.add(seq)
  }
  const candidates: ContinuumExecutionCandidate[] = scan.candidates.map((candidate) => {
    const source = events[candidate.seq - offset]
    if (source?.seq !== candidate.seq) return candidate
    if (source.type === 'assistant/message') return { ...candidate, role: 'assistant' }
    if (source.type === 'tool/result') return { ...candidate, role: 'tool' }
    return candidate
  })
  // The semantic window bounds calls to Jev, not separately authorized full-text indexing.
  function* authorizedOriginals(grants: readonly ('assistant' | 'tool')[]) {
    for (const row of candidates) {
      const content = originals.get(row.seq)
      if (content && row.role && grants.includes(row.role) && !readbacks.has(row.seq)) yield { ...row, role: row.role, content }
    }
    for (const seq of scan.unexaminedSourceSeqs) {
      const event = events[seq - offset]
      if (event?.seq !== seq) continue
      const role = event.type === 'assistant/message' && !event.data.interrupted ? 'assistant' as const
        : event.type === 'tool/result' && !archiveCalls.has(event.data.message.toolCallId) ? 'tool' as const : undefined
      if (!role || !grants.includes(role)) continue
      const content = sourceText(event)
      if (content) yield { id: String(seq), seq, role, content }
    }
  }
  return { ...scan, candidates, readbacks, lengths, authorizedOriginals }
}

/** Original text before limiting the semantic admission candidate. */
function sourceText(event: SessionEvent): string {
  const content = event.type === 'assistant/message'
    ? event.data.message.content
    : event.type === 'tool/result' ? event.data.message.content : []
  return content
    .filter((block): block is { readonly type: 'text'; readonly text: string } => block.type === 'text')
    .map(block => block.text).join('\n').trim()
}

function readSetting<T extends boolean | 'off' | 'shadow' | 'active'>(value: T | Volatile<T>): T {
  if (typeof value === 'object') return value.get() as T
  return value
}

/** Wait for a promise, or resolve early once the boundary signal aborts. */
async function settledOrAborted(settled: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return
  const aborted = Promise.withResolvers<never>()
  const cancel = (): void => { aborted.resolve(undefined as never) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    await Promise.race([settled, aborted.promise])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}
