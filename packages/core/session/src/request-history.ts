/** Request-history views over an unchanged Session log. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { Session } from './index.ts'

/** Select the messages one model request uses without rewriting the Session log. */
export abstract class RequestHistory extends Service {
  constructor(ctx: Context) {
    super(ctx, 'requestHistory')
  }

  /**
   * Project one already-derived history into the request's view.
   * @param session - source Session; existing events and message objects must remain unchanged.
   * @param messages - messages derived from its current native history, in existing order.
   * @param position - current turn and step the request belongs to; providers may key per-step projection data by it.
   * @returns the messages this request uses, in their original relative order.
   */
  abstract project(
    session: Session,
    messages: readonly Message[],
    position: { readonly turn: number; readonly step: number },
  ): Message[]

  /**
   * Whether automatic pressure or overflow recovery may replace history with a summary.
   * @param session - Session whose current request-history policy decides.
   * @returns false when summary compaction would bypass the selected request-history policy.
   */
  abstract allowsSummaryCompaction(session: Session): boolean

  /**
   * Check the complete request before the provider stream starts.
   * @param request - exact messages, tools, route, and output reservation being dispatched.
   * @param contextWindow - adapter-owned combined input/output capacity, when known.
   * @throws when the selected policy proves the request cannot fit.
   */
  abstract assertRequestFits(request: GenerateOptions, contextWindow: number | undefined): void
}

/** Native provider: preserve the Session-derived history exactly as supplied. */
export class NativeRequestHistory extends RequestHistory {
  override project(_session: Session, messages: readonly Message[]): Message[] {
    return [...messages]
  }

  override allowsSummaryCompaction(_session: Session): boolean {
    return true
  }

  override assertRequestFits(_request: GenerateOptions, _contextWindow: number | undefined): void {
    // Native delivery keeps provider-owned overflow handling.
  }
}
