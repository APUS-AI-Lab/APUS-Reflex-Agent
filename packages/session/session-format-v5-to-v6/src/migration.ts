/** V5-to-V6 admission widening with released V5 physical framing. */

import { defineSessionFormatMigration, SessionFormatError, isSessionFormatJsonObject, sessionFormatCount } from '@deepseek-ai/dsh-session-format'
import type {
  SessionFormatEvent,
  SessionFormatEventRun,
  SessionFormatMigration,
  SessionFormatMigrationContext,
  SessionFormatMigrationStage,
  SessionFormatMigrationStageInput,
} from '@deepseek-ai/dsh-session-format'
import { assertReleasedV5Header } from '@deepseek-ai/dsh-session-format-v4-to-v5'
import { assertReleasedV6Header } from './validation.ts'

/** Header-only declaration; the body stage preserves every event unchanged. */
export const sessionFormatV5ToV6: SessionFormatMigration = defineSessionFormatMigration({
  name: '@deepseek-ai/dsh-session-format-v5-to-v6',
  fromVersion: 5,
  toVersion: 6,
  migrateHeader(header) {
    assertReleasedV5Header(header)
    return { ...header, version: 6 }
  },
  createStage(input) {
    return new ReleasedV5ToV6Stage(input)
  },
  validateTargetHeader: assertReleasedV6Header,
})

/**
 * One artifact's V5-to-V6 state. V6 changes no event representation and adds no
 * event, so the stage forwards each source event unchanged; only the inherited
 * cut needs re-establishing, because a seeded V5 artifact can leave it unknown
 * until the last inherited end-seed marker.
 */
class ReleasedV5ToV6Stage implements SessionFormatMigrationStage {
  readonly headerInheritedEventCount?: number
  private cut: number | undefined
  private nextSeq = 0

  constructor(private readonly input: SessionFormatMigrationStageInput) {
    this.cut = input.sourceHeader.isSeeded ? input.sourceInheritedEventCount : 0
    if (!input.sourceHeader.isSeeded) this.headerInheritedEventCount = 0
  }

  transformEvent(event: SessionFormatEvent, context: SessionFormatMigrationContext): void {
    const targetSeq = this.nextSeq++
    if (event.type === 'session/end-seed' && isSessionFormatJsonObject(event.data) && event.data['inherited'] === true) {
      if (!this.input.sourceHeader.isSeeded) throw new SessionFormatError('unseeded format v5 Session contains an inherited end-seed marker')
      this.cut = targetSeq
    }
    context.emitEvent(event)
  }

  transformRun(run: SessionFormatEventRun, context: SessionFormatMigrationContext): void {
    for (const event of run.expand()) this.transformEvent(event, context)
  }

  finish(): number {
    const cut = sessionFormatCount(this.cut, 'V5 inherited event count')
    if (this.input.sourceInheritedEventCount !== undefined && this.input.sourceInheritedEventCount !== cut) {
      throw new SessionFormatError('format v5 inherited cut disagrees with its source marker')
    }
    return cut
  }
}
