/** V6 framing that reuses released V5 physical rows and native V5 admission. */

import { SessionFormatError, isSessionFormatJsonObject } from '@deepseek-ai/dsh-session-format'
import type { SessionFormatCodec, SessionFormatCurrentEncoder, SessionFormatEvent, SessionFormatHeader } from '@deepseek-ai/dsh-session-format'
import { releasedV5SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v4-to-v5'
import { assertReleasedV6Header } from './validation.ts'

function physicalV5(value: unknown): SessionFormatHeader {
  if (!isSessionFormatJsonObject(value) || value['version'] !== 6) throw new SessionFormatError('expected format v6 physical header')
  return { ...value, version: 5 } as SessionFormatHeader
}

/**
 * V6 physical encoder and decoder retain the released V5 row framing and
 * native V5 admission; this edge changes no physical representation.
 */
export const releasedV6SessionFormatCodec = Object.freeze({
  version: 6,
  decodeHeader(value: unknown) {
    return { ...releasedV5SessionFormatCodec.decodeHeader(physicalV5(value)), version: 6 }
  },
  createDecoder(value, recovery) {
    const decoder = releasedV5SessionFormatCodec.createDecoder(physicalV5(value), recovery)
    return {
      ...decoder,
      header: { ...decoder.header, version: 6 },
    }
  },
  encodeHeader(header, inheritedEventCount) {
    assertReleasedV6Header(header)
    return { ...releasedV5SessionFormatCodec.encodeHeader({ ...header, version: 5 }, inheritedEventCount), version: 6 }
  },
  encodeEvent(event: SessionFormatEvent) {
    return releasedV5SessionFormatCodec.encodeEvent(event)
  },
} satisfies SessionFormatCodec & SessionFormatCurrentEncoder)
