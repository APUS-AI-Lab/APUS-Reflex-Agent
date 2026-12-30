/** Resolve intersecting quotes against a single original event without changing stored records. */
import { isDeepStrictEqual } from 'node:util'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import { memorySources, messageText } from './memory-sources.ts'
import { budgetMemoryWorkingSetWithDrops, type MemoryCandidate } from './retrieval.ts'

interface Overlap {
  readonly id: string
  readonly required?: string[]
  readonly remainder?: MemoryCandidate
}

interface Quote {
  readonly id: string
  readonly row: MemoryCandidate
}

// A derived record may be a summary or quote a passage that occurs twice. Neither identifies an original offset.
function origin(row: MemoryCandidate, source: string): number | undefined {
  const text = row.sourceLength === undefined ? row.record.content : source
  if (!text || !row.excerpt || (row.sourceLength !== undefined && row.sourceLength !== source.length)
    || row.excerptStart < 0 || row.excerptEnd > text.length || text.slice(row.excerptStart, row.excerptEnd) !== row.excerpt) return
  const offset = source.indexOf(text)
  if (offset >= 0 && offset === source.lastIndexOf(text)) return offset + row.excerptStart
}

/** Keep original UTF-16 coordinates for a contiguous remainder. Never split a condition or stitch across a gap.
 * @param candidate - Authorized selection before rendering.
 * @param source - Original text of its sole event in this session.
 * @param retained - Intact authorized excerpts still present in the history preview.
 * @returns The covering message, with the uncovered edge if a complete line remains to be delivered.
 */
export function recallOverlap(candidate: MemoryCandidate, source: string, retained: readonly Quote[]): Overlap | undefined {
  const first = coveredEdge(candidate, source, retained)
  if (!first?.remainder) return first
  const required = new Set([first.id])
  let rest = first.remainder
  // Each cut consumes an entire edge. A union is not a single witness for a joint decision.
  while (true) {
    const edge = coveredEdge(rest, source, retained)
    if (!edge) break
    if (!edge.remainder) return { id: first.id, required: [...new Set([...required, edge.id])] }
    required.add(edge.id)
    rest = edge.remainder
  }
  return { id: first.id, required: [...required], remainder: rest }
}

function coveredEdge(candidate: MemoryCandidate, source: string, retained: readonly Quote[]): Overlap | undefined {
  const record = candidate.record
  if (record.sourceRefs.length !== 1 || record.attachmentDerivations?.length || record.supersedes || !retained.length) return
  const start = origin(candidate, source)
  if (start === undefined) return
  const end = start + candidate.excerpt.length
  let best: Overlap | undefined
  for (const { id, row } of retained) {
    const prior = row.record
    if (prior.revision !== record.revision || prior.kind !== record.kind || prior.scope !== record.scope || prior.supersedes
      || prior.attachmentDerivations?.length || prior.status !== 'active' || record.status !== 'active'
      || !isDeepStrictEqual(prior.sourceRefs, record.sourceRefs) || !isDeepStrictEqual(prior.sourceTimes, record.sourceTimes)) continue
    const from = origin(row, source)
    if (from === undefined) continue
    const to = from + row.excerpt.length
    if (from <= start && to >= end) return { id }
    if (to <= start || from >= end) continue
    let left = start, right = end
    if (from <= start) {
      left = to
      if (source[left] === '\n') left++
      if (source[left - 1] !== '\n') continue
    } else if (to >= end) {
      right = from
      if (source[right - 1] === '\n') right--
      if (source[right] !== '\n') continue
    } else continue
    const excerpt = source.slice(left, right)
    if (!excerpt.trim() || (best?.remainder && best.remainder.excerpt.length <= excerpt.length)) continue
    best = { id, remainder: { ...candidate, excerpt, excerptStart: candidate.excerptStart + left - start,
      excerptEnd: candidate.excerptStart + right - start } }
  }
  return best
}

/** Prefer the more complete quote in a single delivery. Only combine quotes if the entire set still fits.
 * @param session - Reader with the original source events.
 * @param query - The same query used for the final byte count.
 * @param rows - Selected quotes on this page, in ranking order.
 * @param available - Bytes remaining after mandatory notices and continuation text.
 * @param protectedIds - Endpoints with distinct roles in an evidence judgement.
 * @returns Original ranking with covered quotes removed, or the unmodified page when coverage is uncertain.
 */
export function mergeRecallPage(session: Session, query: string, rows: MemoryCandidate[], available: number,
  protectedIds: ReadonlySet<string>): MemoryCandidate[] {
  if (rows.length < 2) return rows
  const buckets = new Map<SessionSeq, MemoryCandidate[]>()
  for (const row of rows) {
    const [ref] = row.record.sourceRefs
    if (row.record.sourceRefs.length !== 1 || ref.sessionId !== session.id || protectedIds.has(row.id)) continue
    const bucket = buckets.get(ref.eventSeq) ?? []
    bucket.push(row)
    buckets.set(ref.eventSeq, bucket)
  }
  const changes = new Map<MemoryCandidate, MemoryCandidate | undefined>()
  for (const [seq, bucket] of buckets) {
    if (bucket.length < 2) continue
    const original = memorySources(session).positions.get(seq)?.message
    if (!original || (original.role === 'tool' && original.isError)) continue
    const source = messageText(original.content)
    const seen: Quote[] = []
    for (const row of bucket.sort((a, b) => b.excerpt.length - a.excerpt.length)) {
      const overlap = recallOverlap(row, source, seen)
      if (overlap) changes.set(row, overlap.remainder)
      if (!overlap || overlap.remainder) seen.push({ id: row.id, row: overlap?.remainder ?? row })
    }
  }
  if (!changes.size) return rows
  const page = rows.flatMap(row => changes.has(row) ? changes.get(row) ?? [] : row)
  return budgetMemoryWorkingSetWithDrops(query, page, available).dropped.length ? rows : page
}
