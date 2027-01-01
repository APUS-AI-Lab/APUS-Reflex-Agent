/** Reference-only observations for one verified request projection. */
import { isDeepStrictEqual } from 'node:util'
import type { Message, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { TaskEvidence } from './evidence-group.ts'
import type { EvidenceGrant } from './evidence-use.ts'
import { localReadbacks, memorySources, messageText } from './memory-sources.ts'

interface DeliveryEvidence {
  task: TaskEvidence
  versions: ReadonlyMap<string, string>
  receipt: string
  current: () => boolean
}
const evidence = new WeakMap<Session, DeliveryEvidence>()

/** Retain the current read's version index without copying the corpus or advancing task state.
 * @param session - Owner of this lookup window.
 * @param task - Live evidence assembled for the task.
 * @param versions - Authorized revisions and intervals on this read.
 * @param receipt - Original recall or lookup carrier.
 * @param current - The original read ticket's validity check.
 */
export function bindDeliveryEvidence(session: Session, task: TaskEvidence, versions: ReadonlyMap<string, string>,
  receipt: string, current: () => boolean): void {
  evidence.set(session, { task, versions, receipt, current })
}

/** @param session - Owner of the projection.
 * @returns The last read's authority, not a replacement ticket.
 */
export function deliveryEvidence(session: Session) { return evidence.get(session) }

/** @param session - Session whose task ended. */
export function clearDeliveryEvidence(session: Session): void { evidence.delete(session) }

/** @param binding - Original task and current versions, if the selection recorded them.
 * @param receipts - Verified carriers in the final projection.
 * @returns Only confirmed group members, missing targets and sufficient condition witnesses.
 */
export function deliveryOutput(binding: DeliveryEvidence | undefined, receipts: ReadonlySet<string>) {
  if (!binding || !binding.current()) return
  const copy = binding.task.snapshot()
  const present = (id: string) => receipts.has(id)
  const delivered = copy.dispatched(present, binding.versions).flatMap(({ identity, delivered: ids }) =>
    ids?.length ? [{ identity, ids }] : [])
  const gaps = copy.gaps()
  const bases = copy.requirements(present, binding.versions).flatMap(row =>
    (row.bases ?? row.ids.map(id => [id])).map(ids => ({ target: row.target, name: row.name, ids })))
  if (delivered.length || gaps.length || bases.length) return { delivered, gaps, bases }
}

/** @param session - Native session containing the quoted user statements.
 * @param original - Input preceding the original calls.
 * @param groups - Complete authorized exchanges present in the dispatch.
 * @param events - Source events from the projected prefix.
 * @param checks - Original grants for the exact rendered search pages.
 * @returns Verified UTF-16 intervals without copying any tool or source text.
 */
export function deliveryInput(session: Session, original: Message, groups: readonly { messages: readonly Message[] }[],
  events: readonly SessionEvent[], checks?: ReadonlyMap<ToolCallId, EvidenceGrant & {
    users: readonly string[]
    calls: readonly ToolCallId[]
    recall?: string | undefined
  }>) {
  const deliveredRefs: { messageId: string; callId: string; eventSeq: number }[] = []
  const required = new Set<string>()
  const visibleRanges: { messageId: string; callId: string; eventSeq: number; start: number; end: number }[] = []
  const users = memorySources(session).users
  for (const { messages } of groups) {
    const [assistant, ...tools] = messages
    if (!assistant) continue
    for (const tool of tools) {
      if (tool.role !== 'tool') continue
      const grant = checks?.get(tool.toolCallId)
      if (grant?.selection && grant.current() && grant.result && tool.content.length === 1
        && tool.content[0]?.type === 'text' && tool.content[0].text === grant.result) {
        for (const { record, excerpt, excerptStart: start, excerptEnd: end } of grant.selection.rows) {
          const { sessionId, eventSeq } = record.sourceRefs[0]
          if (sessionId !== session.id || record.sourceRefs.length !== 1 || record.status !== 'active') continue
          const event = events[eventSeq]
          const source = event?.type === 'user/message' && event.data.source.kind === 'user' ? event.data
            : event?.type === 'assistant/message' && !event.data.interrupted ? event.data.message : undefined
          if (!event || !source || !isDeepStrictEqual(session.deriveEventMessage(event), source)) continue
          const text = messageText(source.content)
          if (start < 0 || end <= start || end > text.length || text.slice(start, end) !== excerpt
            || !grant.result.includes(excerpt)
            || visibleRanges.some(r => r.eventSeq === eventSeq && r.start === start && r.end === end)) continue
          const ref = { messageId: tool.id, callId: tool.toolCallId, eventSeq, recordId: record.id, revision: record.revision }
          deliveredRefs.push(ref)
          visibleRanges.push({ ...ref, start, end })
          for (const member of messages) required.add(member.id)
          for (const id of grant.users) required.add(id)
          if (grant.recall) required.add(grant.recall)
          for (const prior of groups) if (prior.messages.some(m => m.role === 'tool' && grant.calls.includes(m.toolCallId))) {
            for (const member of prior.messages) required.add(member.id)
          }
        }
      }
      const seen = localReadbacks(session, [original, assistant, tool], original.id, Number.MAX_SAFE_INTEGER, 'dates')
      for (const [eventSeq, row] of seen) {
        const source = users.get(eventSeq)
        if (!source || row.messageId !== tool.id || !isDeepStrictEqual(session.deriveEventMessage(source), source.data)) continue
        const { start, end } = row.visible ?? { start: 0, end: row.text.length }
        if (end <= start || visibleRanges.some(r => r.eventSeq === eventSeq && r.start === start && r.end === end)) continue
        const ref = { messageId: tool.id, callId: tool.toolCallId, eventSeq }
        deliveredRefs.push(ref)
        visibleRanges.push({ ...ref, start, end })
        for (const member of messages) required.add(member.id)
      }
    }
  }
  if (deliveredRefs.length) return { deliveredRefs, requiredMessageIds: [...required], visibleRanges }
}
