import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  TerminalBenchTraceReceipt, TerminalBenchTraceSelection, TerminalBenchTraceStatus, TerminalBenchTraceSubmission,
} from '../contract/terminalbench-trace.ts'

const ROUTE = '/api/terminalbench/trace'
const ID = /^[0-9a-f]{32}$/

function field(data: unknown, key: string): unknown {
  return typeof data === 'object' && data !== null && key in data ? (data as Record<string, unknown>)[key] : undefined
}

function receiptOf(data: unknown): TerminalBenchTraceReceipt {
  const traceId = field(data, 'traceId')
  const sessionId = field(data, 'sessionId')
  const datasetVersion = field(data, 'datasetVersion')
  const caseId = field(data, 'caseId')
  if (typeof traceId !== 'string' || !ID.test(traceId) || typeof sessionId !== 'string' ||
      typeof datasetVersion !== 'string' || typeof caseId !== 'string' || !sessionId.startsWith('trace-')) {
    throw new Error('Invalid TerminalBench trace receipt')
  }
  return { traceId, sessionId: sessionId as SessionId, datasetVersion, caseId }
}

/**
 * Read enabled dataset versions without starting a run.
 * @param signal - Lifetime of the Web client's discovery request.
 * @returns Enabled dataset versions, or an empty list when unavailable or invalid.
 */
export async function getTerminalBenchTraceVersions(signal: AbortSignal): Promise<readonly string[]> {
  const response = await fetch(ROUTE, { signal, credentials: 'same-origin' })
  if (response.status !== 200) return []
  const versions = field(await response.json(), 'versions')
  return Array.isArray(versions) && versions.every(
    (version: unknown): version is string => typeof version === 'string' && /^TB[1-9][0-9]*$/.test(version),
  ) ? versions : []
}

/**
 * Submit official text or an explicit disambiguation; never submit evaluation coordinates.
 * @param query - Official question text without chat parsing or expansion.
 * @param requestId - Stable request id reused when receipt confirmation is uncertain.
 * @param selection - Explicit dataset version and case chosen to disambiguate a repeated question.
 * @returns The accepted trace receipt or the candidate selections for an ambiguous query.
 */
export async function submitTerminalBenchTrace(
  query: string, requestId: string, selection?: TerminalBenchTraceSelection,
): Promise<TerminalBenchTraceSubmission> {
  const response = await fetch(ROUTE, {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(20_000), body: JSON.stringify({ query, requestId, ...(selection ? { selection } : {}) }),
  })
  const data: unknown = await response.json()
  if (response.status === 202) return { kind: 'accepted', receipt: receiptOf(data) }
  if (response.status === 409 && field(data, 'error') === 'ambiguous_query') {
    const candidates = field(data, 'candidates')
    if (Array.isArray(candidates)) return { kind: 'ambiguous', candidates: candidates as TerminalBenchTraceSelection[] }
  }
  throw new Error('TerminalBench trace submission not accepted')
}

/**
 * Read execution/session state without starting another run.
 * @param traceId - Accepted trace job id.
 * @param signal - Lifetime of this status lookup.
 * @returns The trace readiness state and any reported execution and cleanup statuses.
 */
export async function getTerminalBenchTraceStatus(traceId: string, signal: AbortSignal): Promise<TerminalBenchTraceStatus> {
  const response = await fetch(`${ROUTE}?${new URLSearchParams({ traceId })}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]), credentials: 'same-origin',
  })
  if (response.status !== 200) throw new Error('TerminalBench trace status unavailable')
  const data: unknown = await response.json()
  const state = field(data, 'state')
  if (state !== 'waiting' && state !== 'ready' && state !== 'failed') throw new Error('Invalid TerminalBench trace status')
  return {
    state,
    ...(typeof field(data, 'executionStatus') === 'string' ? { executionStatus: field(data, 'executionStatus') as string } : {}),
    ...(typeof field(data, 'cleanupStatus') === 'string' ? { cleanupStatus: field(data, 'cleanupStatus') as string } : {}),
  }
}

/**
 * Request cancellation of the original execution, not a replacement.
 * @param traceId - Accepted trace job id whose original execution is cancelled.
 */
export async function cancelTerminalBenchTrace(traceId: string): Promise<void> {
  const response = await fetch(`${ROUTE}?${new URLSearchParams({ traceId })}`, {
    method: 'DELETE', credentials: 'same-origin', signal: AbortSignal.timeout(8_000),
  })
  if (response.status !== 202) throw new Error('TerminalBench trace cancellation failed')
}
