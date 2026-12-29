/** Strict knowledge-time restrictions for an isolated history. Never infer a timezone or a missing date. */
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { MemoryRecord, MemorySourceRef } from './records.ts'

/** Extract one unambiguous knowledge cutoff. Null means a cutoff was requested but cannot be established.
 * @param query - current question, not a retrieved passage.
 * @returns inclusive day or minute, null for an unsupported scope, or undefined for an ordinary question.
 */
export function knownThrough(query: string): string | null | undefined {
  const markers = [...query.matchAll(/\bas of\b|\bby then\b|\bknown by\b|截至|截止(?:到)?|当时已知/giu)]
  if (!markers.length) return undefined
  const [marker] = markers
  if (markers.length !== 1 || marker === undefined) return null
  const suffix = query.slice(marker.index + marker[0].length).trimStart()
  const match = /^(\d{4})[-/](\d{2})[-/](\d{2})(?:[T ](\d{2}):(\d{2}))?(?![\d:T+Z-]|\s*\d+:|\s*(?:UTC|GMT)\b)/iu.exec(suffix)
  if (!match) return null
  const [, year, month, day, hour, minute] = match
  const value = `${year}-${month}-${day}${hour === undefined ? '' : `T${hour}:${minute}`}`
  const date = new Date(`${value.length === 10 ? value + 'T00:00' : value}:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, value.length) === value ? value : null
}

/** Select a time-bounded corpus before ranking, without borrowing dates from other messages.
 * @param records - currently authorized, active records only.
 * @param owner - current Session, the only source of trusted historical positions.
 * @param cutoff - verified original local day or minute.
 * @returns the authorized prefix, excluding undated, ambiguous or mixed-source records.
 */
export function historicalRecords(records: readonly MemoryRecord[], owner: SessionId, cutoff: string): readonly MemoryRecord[] {
  return records.filter(record => record.status === 'active' && record.sourceRefs.length > 0 && record.sourceRefs.every((ref) => {
    if (ref.sessionId !== owner) return false
    const value = verifiedStatementDate(record, ref)
    if (value === undefined) return false
    if (value.slice(0, 10) !== cutoff.slice(0, 10)) return value.slice(0, 10) < cutoff.slice(0, 10)
    return cutoff.length === 10 || (value.length === 16 && value <= cutoff)
  }))
}

/** Verify a source's own statement time; this does not establish when a claimed fact became effective.
 * @param record - Authorized record being compared or considered for a cutoff.
 * @param ref - Exact reference in that record.
 * @returns A canonical day or minute, or undefined for absent or ambiguous time evidence.
 */
export function verifiedStatementDate(record: MemoryRecord, ref: MemorySourceRef): string | undefined {
  const times = record.sourceTimes?.filter(t => t.source.sessionId === ref.sessionId && t.source.eventSeq === ref.eventSeq)
  const time = times?.length === 1 ? times[0]?.statementTime : undefined
  if (!time?.value || time.precision === 'unknown' || !Object.is(time.zone, 'unspecified')) return undefined
  if (time.value.length !== (time.precision === 'minute' ? 16 : 10) || knownThrough(`as of ${time.value}`) !== time.value) return undefined
  const raw = time.raw.replace(/ \([A-Za-z]+\)/u, '').replaceAll('/', '-').replace(' ', 'T')
  if (raw !== time.value) return undefined
  return time.value
}
