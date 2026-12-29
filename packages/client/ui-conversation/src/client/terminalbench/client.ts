/** Same-origin Web transport for an operator-approved TerminalBench run. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TerminalBenchReceipt, TerminalBenchStatus } from '../contract/terminalbench.ts'

const ROUTE = '/api/terminalbench'
const JOB_ID = /^[0-9a-f]{32}$/

function field(data: unknown, key: string): unknown {
  return typeof data === 'object' && data !== null && key in data
    ? (data as Record<string, unknown>)[key]
    : undefined
}

/**
 * Read the enabled TerminalBench dataset version without starting a job.
 * @param signal - Lifetime of the Web client's discovery request.
 * @returns The enabled dataset, if any.
 */
export async function getTerminalBenchVersion(signal: AbortSignal): Promise<string | undefined> {
  const response = await fetch(ROUTE, { signal, credentials: 'same-origin' })
  if (response.status !== 200) return undefined
  const version = field(await response.json(), 'version')
  return typeof version === 'string' && /^TB[1-9][0-9]*$/.test(version) ? version : undefined
}

/**
 * Submit official question text to the optional TerminalBench evaluation route.
 * @param query - Official question text without chat parsing or expansion.
 * @param requestId - Stable request id reused when the client cannot confirm receipt.
 * @returns The accepted job and its assigned Web session. Acceptance does not imply the session is readable yet.
 */
export async function submitTerminalBench(query: string, requestId: string): Promise<TerminalBenchReceipt> {
  const response = await fetch(ROUTE, {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(15_000), body: JSON.stringify({ query, requestId }),
  })
  if (response.status !== 202) throw new Error('TerminalBench submission not accepted')
  const data: unknown = await response.json()
  const jobId = field(data, 'jobId')
  const sessionId = field(data, 'sessionId')
  if (typeof jobId !== 'string' || !JOB_ID.test(jobId) || sessionId !== `session-${jobId}`) {
    throw new Error('Invalid TerminalBench job receipt')
  }
  return { jobId, sessionId: sessionId as SessionId }
}

/**
 * Read an accepted job's session readiness without starting it again.
 * @param jobId - Accepted job id.
 * @param signal - Lifetime of this lookup.
 * @returns The session readiness state.
 */
export async function getTerminalBenchStatus(jobId: string, signal: AbortSignal): Promise<TerminalBenchStatus> {
  const response = await fetch(`${ROUTE}?${new URLSearchParams({ jobId })}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]), credentials: 'same-origin',
  })
  if (response.status !== 200) throw new Error('TerminalBench status unavailable')
  const state = field(await response.json(), 'state')
  if (state === 'waiting' || state === 'ready' || state === 'failed') return state
  throw new Error('Invalid TerminalBench job status')
}
