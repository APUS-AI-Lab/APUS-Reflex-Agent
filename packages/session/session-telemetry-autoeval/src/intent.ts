/** Durable producer identity for a monitored native run. */
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { SessionSeq, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { NativeRunIdentity } from './index.ts'

/** Immutable intent written before the registered producer can deliver work. */
export interface NativeMonitorRunIntent extends NativeRunIdentity {
  readonly version: 1
  readonly rootSessionId: SessionId
  /** Nearest earlier registered Web delivery; null starts an ordered chain. */
  readonly previousRunId?: string | null
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Producer identity retained for monitor recovery; never model-visible. */
    'monitor/run-intent': NativeMonitorRunIntent
  }
}

/** Read-back identity retained before the run's source events. */
export interface PersistedRunIntent {
  readonly seq: SessionSeq
  readonly data: NativeMonitorRunIntent
}

/**
 * Prove the run is new, append its original identity and read it back before capture.
 * @param ctx - host that owns Session persistence and the flush checkpoint.
 * @param session - live root Session whose producer has not delivered this run.
 * @param identity - immutable producer identity.
 * @param hasDelivery - verify that an earlier Web intent has a durable delivery obligation.
 * @returns the durable intent before its source events.
 */
export async function persistRunIntent(
  ctx: Context, session: Session, identity: NativeRunIdentity,
  hasDelivery?: (runId: string) => Promise<boolean>,
): Promise<PersistedRunIntent> {
  const persistence = ctx.get('sessionPersistence')
  const end = Number(session.seq)
  if (persistence === undefined || !await ctx.sessions.flush(session)) {
    throw new Error('native monitor run requires Session persistence')
  }
  const candidates: string[] = []
  {
    await using reader = await persistence.open(session.id, 'read')
    for (let offset = 0; offset < end;) {
      const { events } = await reader.read(SessionSeq(offset), Math.min(256, end - offset))
      if (events.length === 0) throw new Error('native monitor could not verify the existing Session prefix')
      for (const event of events) {
        if (event.type !== 'monitor/run-intent') continue
        if (event.data.runId === identity.runId) {
          throw new Error('native monitor run is already durably registered; recover its original intent')
        }
        if (identity.traceScope === 'session' && event.seq >= reader.inheritedEventCount
          && event.data.rootSessionId === session.id && event.data.traceScope === 'session'
          && event.data.previousRunId !== undefined) candidates.push(event.data.runId)
      }
      offset += events.length
    }
  }
  let previousRunId: string | null = null
  if (hasDelivery !== undefined) {
    for (const candidate of candidates.toReversed()) {
      if (await hasDelivery(candidate)) {
        previousRunId = candidate
        break
      }
    }
  }
  const data: NativeMonitorRunIntent = {
    version: 1, rootSessionId: session.id, runId: identity.runId,
    triggerKind: identity.triggerKind, traceUserId: identity.traceUserId,
    ...(identity.requestId === undefined ? {} : { requestId: identity.requestId }),
    ...(identity.traceUserIdSource === undefined ? {} : { traceUserIdSource: identity.traceUserIdSource }),
    ...(identity.traceScope === undefined ? {} : { traceScope: identity.traceScope, previousRunId }),
    ...(identity.benchmark === undefined ? {} : { benchmark: identity.benchmark }),
    ...(identity.datasetVersion === undefined ? {} : { datasetVersion: identity.datasetVersion }),
    ...(identity.datasetSha256 === undefined ? {} : { datasetSha256: identity.datasetSha256 }),
    ...(identity.runUser === undefined ? {} : { runUser: identity.runUser }),
    ...(identity.harness === undefined ? {} : { harness: identity.harness }),
    ...(identity.evaluationId === undefined ? {} : { evaluationId: identity.evaluationId }),
    ...(identity.caseId === undefined ? {} : { caseId: identity.caseId }),
  }
  const intent = session.append('monitor/run-intent', data, { ignorable: true })
  if (!await ctx.sessions.flush(session)) throw new Error('native monitor intent could not be flushed')
  await using reader = await persistence.open(session.id, 'read')
  const stored = (await reader.read(intent.seq, 1)).events[0]
  if (!isDeepStrictEqual(stored, intent)) throw new Error('native monitor intent could not be read back')
  return { seq: intent.seq, data }
}

/**
 * Locate one original run intent without opening a live Session.
 * @param ctx - host with the durable log reader.
 * @param id - root Session to read.
 * @param runId - exact persisted run identity.
 * @returns the matching intent; missing or competing records reject recovery.
 */
export async function readRunIntent(ctx: Context, id: SessionId, runId: string): Promise<NativeMonitorRunIntent> {
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) throw new Error('native monitor recovery requires Session persistence')
  await using reader = await persistence.open(id, 'read')
  let found: NativeMonitorRunIntent | undefined
  for (let offset = 0;;) {
    const { events } = await reader.read(SessionSeq(offset), 256)
    if (events.length === 0) break
    for (const event of events) {
      if (event.type !== 'monitor/run-intent' || event.data.runId !== runId) continue
      const version: number = event.data.version
      if (found !== undefined || event.data.rootSessionId !== id || version !== 1) {
        throw new Error('native monitor recovery found conflicting intent evidence')
      }
      found = event.data
    }
    offset += events.length
  }
  if (found === undefined) throw new Error('native monitor recovery found no matching intent')
  return found
}
