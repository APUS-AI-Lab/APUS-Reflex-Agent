/** Declarations for the checked-in hybrid evaluation runner tool (`hybrid-eval-runner.mjs`). */

/** Stop-the-batch error raised when a shared evaluation budget is exhausted. */
export class BudgetError extends Error {
  constructor(name: string, limit: number)
  readonly budgetName: string
  readonly limit: number
}

/** Durable per-case record persisted by `createRunStore`. */
export interface HybridEvalCaseRecord {
  caseId: string
  sessionId?: string
  phase: string
  answerPath?: string | null
  error?: string | null
  evidence?: any
  score?: number | null
  judgeMode?: string | null
}

/** Manifest entry selected for one evaluation case. */
export interface HybridEvalManifestEntry {
  id: string
  path: string
  sha256: string
  historyMessages: number
}

/** Normalized deployment endpoints required before the runtime starts. */
export interface RunnerConfigResult {
  baseURL: string
  protocol: string
}

/** SQLite-backed store of per-case terminal state and cumulative counters. */
export interface HybridEvalRunStore {
  getCase(caseId: string): HybridEvalCaseRecord
  listCases(): HybridEvalCaseRecord[]
  saveCase(record: HybridEvalCaseRecord): void
  getCounter(name: string): number
  bumpCounter(name: string, delta: number, limit?: number): number
  close(): void
}

/** Action chosen for one case from its durable state. */
export type HybridEvalCaseAction = 'skip' | 'resume' | 'create'

/** Outcome of one attempted case in a batch. */
export interface HybridEvalCaseOutcome {
  caseId: string
  phase: string
  error?: string
}

/** Case identity handed to `resumeOrCreateAgent`; `phase` is only used by the batch store. */
export type HybridEvalResumeInput = Pick<HybridEvalCaseRecord, 'caseId'>
  & Partial<HybridEvalCaseRecord> & { seed?: unknown[] }

export function normalizeOpenAIBaseUrl(raw: unknown): string
export function normalizeProtocol(raw: unknown): string
export function assertRunnerConfig(config: Record<string, unknown>): RunnerConfigResult
export function preflightCases(entries: readonly HybridEvalManifestEntry[], inputRoot: string): void
export function resumeOrCreateAgent(ctx: any, record: HybridEvalResumeInput, agentOptions: unknown): Promise<any>
export function mergePriorEvidence(store: HybridEvalRunStore, stateRoot: string): void
export function scoreCompletedCases(store: HybridEvalRunStore, options: {
  caseDataById: Map<string, any>
  judgeUrl: string
  judgeToken: string | undefined
  stateRoot: string
  bumpJudge: () => void
}): Promise<unknown[]>
export function createRunStore(path: string): HybridEvalRunStore
export function selectCaseAction(record: HybridEvalCaseRecord): HybridEvalCaseAction
export function runBatch(
  records: readonly (Partial<HybridEvalCaseRecord> & { id?: string })[],
  handlers: {
    create?: (entry: HybridEvalCaseRecord) => Promise<Partial<HybridEvalCaseRecord>>
    resume?: (entry: HybridEvalCaseRecord) => Promise<Partial<HybridEvalCaseRecord>>
  },
  store: HybridEvalRunStore,
): Promise<HybridEvalCaseOutcome[]>
