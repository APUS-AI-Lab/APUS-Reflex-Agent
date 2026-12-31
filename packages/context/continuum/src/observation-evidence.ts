/** Optional, observation-only handoff. The monitor decides whether to evaluate the producer. */
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'

type Build = (allowRecallText?: boolean) => { input?: object; output?: object; metadata?: object } | undefined
interface EvidenceMonitor {
  captureObservationEvidence?(session: Session, kind: string, build: Build, current?: () => boolean): void
}

/**
 * Offer an operation's evidence while its owner can still verify the exact version.
 * @param ctx - Host containing the optional native monitor.
 * @param session - Actual source, not an ID supplied by a model.
 * @param kind - Dictionary evidence section.
 * @param build - Lazy capture of this operation's exportable facts.
 * @param current - Recheck the original permission or ticket before committing.
 */
export function captureObservationEvidence(ctx: Context, session: Session, kind: string, build: Build, current?: () => boolean): void {
  try {
    const monitor = ctx.get('sessionNativeMonitor') as EvidenceMonitor | undefined
    monitor?.captureObservationEvidence?.(session, kind, build, current)
  } catch {
    // The optional observer must never alter a memory decision or its settlement.
  }
}
