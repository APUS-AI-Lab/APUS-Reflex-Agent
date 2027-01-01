/** Attach only measured Jev counters to the Session that authorized the decision. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import { captureObservationEvidence } from '@deepseek-ai/dsh-continuum'
import { bindJevDispatch } from '@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin'
import type { ContinuumJevConfig } from './index.ts'

/** Link the dispatch to its durable preparations without touching the provider payload or queue owner.
 * @param agent - Original queue owner.
 * @param signal - Unique signal for this decision only.
 * @param preparedSeqs - All source preparations in row order, never inferred from adjacent events.
 * @param current - Original source and permission check.
 * @param batch - Existing joint tag request identity when one request serves several writes.
 */
export function observeDecision(agent: Agent | undefined, signal: AbortSignal, preparedSeqs: readonly SessionSeq[],
  current: () => boolean, batch?: { batchRef: string; writeIds?: string[] }) {
  if (process.env.DSH_HISTORY_DIAGNOSTICS !== '1' || !agent?.ctx || !preparedSeqs.length) return
  const { ctx, session } = agent
  const metadata = decisionMetadata(preparedSeqs)
  bindJevDispatch(signal, (input, output, identity) => {
    captureObservationEvidence(ctx, session, 'jev_dispatch', () => ({ input, output,
      metadata: { ...metadata, ...identity, ...batch } }), () => agent.session === session && current())
  })
}

/** Session-local identity for a single or joint preparation.
 * @param preparedSeqs - Ordered native receipt sequences.
 * @returns No decision reference when there is no preparation.
 */
export function decisionMetadata(preparedSeqs: readonly SessionSeq[]) {
  return preparedSeqs.length ? { decisionRef: `prepared:${preparedSeqs.join(',')}`,
    ...(preparedSeqs.length === 1 ? { preparedSeq: preparedSeqs[0] } : { preparedSeqs }) } : {}
}

type Blocked = {
  recallId: string
  reason: 'stopped' | 'deadline' | 'question-budget' | 'step-timeout' | 'refill'
  remainingMs?: number
  remainingQuestions?: number
  reserveMs?: number
  trigger?: string
}

/** Keep query measurements and configuration on their originating recall, including cache hits.
 * @param ctx - Plugin host.
 * @param config - Resolved settings before deducting per-request credits.
 * @param session - Original Session.
 * @param recallId - Explicit recall identity, if supplied.
 * @param current - Original authorization check.
 * @returns A reporter scoped to one direction or selection call.
 */
export function queryTrace(ctx: Context, config: ContinuumJevConfig, session: Session,
  recallId: string | undefined, current: () => boolean) {
  return (stage: string, started: number, cached: boolean, blocked?: Blocked, settledSeq?: SessionSeq, selection?: object) => {
    if (process.env.DSH_HISTORY_DIAGNOSTICS !== '1') return
    const result = { stage, cached, elapsedMs: performance.now() - started }
    process.stderr.write(`DSH_MEMORY_QUERY ${JSON.stringify({ ...result, ...blocked })}\n`)
    if (!recallId && settledSeq === undefined) return
    const metadata = { ...(recallId ? { recallId } : {}), ...(settledSeq === undefined ? {} : { settledSeq }) }
    captureObservationEvidence(ctx, session, 'jev_query', () => {
      const { recallPacing, maxRecallQuestions, workDecision } = config
      const { reason, remainingMs, remainingQuestions, reserveMs, trigger } = blocked ?? {}
      return { metadata, input: { recallClock: config.recallClock ?? 'elapsed', maxRecallQuestions,
        ...(workDecision && { workDecision: { maxQuestions: workDecision.maxQuestions } }),
        ...(recallPacing && { recallPacing: { initialMs: recallPacing.initialMs, refillMs: recallPacing.refillMs,
          minimumMs: recallPacing.minimumMs } }) },
      output: { ...result, ...(blocked && { reason, remainingMs, remainingQuestions, reserveMs, trigger }) } }
    }, current)
    if (selection) captureObservationEvidence(ctx, session, 'jev_selection', () => ({ metadata, output: selection }), current)
  }
}
