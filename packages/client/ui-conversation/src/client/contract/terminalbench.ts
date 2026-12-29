import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** The job and authoritative Web session assigned by the pipeline. */
export interface TerminalBenchReceipt {
  readonly jobId: string
  readonly sessionId: SessionId
}

/** Readiness of the accepted job's Web session. */
export type TerminalBenchStatus = 'waiting' | 'ready' | 'failed'

/** Browser operations use the existing same-origin Web session, never a service token. */
export interface TerminalBenchClient {
  /** Submit official question text; reuse the request id after an uncertain receipt. */
  submit(query: string, requestId: string): Promise<TerminalBenchReceipt>
  /** Read an accepted job without starting it again. */
  status(jobId: string, signal: AbortSignal): Promise<TerminalBenchStatus>
  /** Open the authoritative Web session once it is readable. */
  open(sessionId: SessionId): void
}
