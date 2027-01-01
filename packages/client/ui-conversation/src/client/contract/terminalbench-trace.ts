import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Receipt for an accepted TerminalBench free-execution trace job. */
export interface TerminalBenchTraceReceipt {
  /** Accepted trace job identifier. */
  readonly traceId: string
  /** Native Web Session assigned to the trace. */
  readonly sessionId: SessionId
  /** TerminalBench dataset version that supplies the question. */
  readonly datasetVersion: string
  /** Selected TerminalBench case identifier. */
  readonly caseId: string
}

/** Explicit dataset version and case used to disambiguate a repeated TerminalBench question. */
export interface TerminalBenchTraceSelection {
  /** TerminalBench dataset version to run. */
  readonly datasetVersion: string
  /** TerminalBench case to run. */
  readonly caseId: string
}

/** Readiness of an accepted free-execution trace and the states reported by its job. */
export interface TerminalBenchTraceStatus {
  /** Whether the trace Session is waiting, ready to open, or failed. */
  readonly state: 'waiting' | 'ready' | 'failed'
  /** Execution job status reported by the executor, when present. */
  readonly executionStatus?: string
  /** Cleanup status reported by the executor, when present. */
  readonly cleanupStatus?: string
}

/** Outcome of a free-execution submission: an accepted trace receipt or the selections that resolve ambiguity. */
export type TerminalBenchTraceSubmission =
  | { readonly kind: 'accepted'; readonly receipt: TerminalBenchTraceReceipt }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly TerminalBenchTraceSelection[] }

/** Browser operations for free execution; no evaluation or score contract is exposed. */
export interface TerminalBenchTraceClient {
  submit(query: string, requestId: string, selection?: TerminalBenchTraceSelection): Promise<TerminalBenchTraceSubmission>
  status(traceId: string, signal: AbortSignal): Promise<TerminalBenchTraceStatus>
  cancel(traceId: string): Promise<void>
  open(sessionId: SessionId): void
}
