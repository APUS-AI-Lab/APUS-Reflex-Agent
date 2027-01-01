import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'

interface Options {
  readonly workspacePaths?: boolean
  readonly executionAliases?: readonly { digest: string; label: string }[]
}
interface Recorder {
  summary(id: string, seq: number): { turn: number; total: number; files: { path: string }[] } | undefined
}

/** Return only approved public labels and in-workspace paths; never mutate the Session log.
 * @param host - Owner of the live workspace recorder.
 * @param options - Explicit receiver permissions.
 * @param source - Session that actually emitted the event.
 * @param seq - Original event sequence, independent of delivery position.
 * @param type - Native event name.
 * @param body - Reviewed ledger payload.
 * @param approve - Recheck extensions against the mounted ledger review chain.
 * @returns Filtered transport copy or the unchanged payload for unrelated events.
 */
export function reviewedLedgerBody(host: Context, options: Options, source: string, seq: number, type: string, body: unknown,
  approve: (value: object) => boolean = () => true): unknown {
  if (type !== 'exec/endpoint' && type !== 'workspace/changes') return body
  if (!body || typeof body !== 'object') return {}
  if (type === 'exec/endpoint') {
    const request = 'requestId' in body && typeof body.requestId === 'string' ? { requestId: body.requestId } : {}
    if (!options.executionAliases || !('endpoint' in body) || typeof body.endpoint !== 'string' || /[?#@]/u.test(body.endpoint)) return request
    const digest = createHash('sha256').update(body.endpoint).digest('hex')
    const matches = options.executionAliases.filter(item => item.digest === digest)
    const label = matches.length === 1 && matches[0]?.label
    if (!label || !/^[A-Za-z0-9_-]{1,64}$/u.test(label)) return request
    const projected = { ...request, endpointLabel: label }
    return approve(projected) ? projected : request
  }
  if (!('turn' in body) || !Number.isSafeInteger(body.turn)) return {}
  const base = { turn: body.turn }
  if (options.workspacePaths !== true) return base
  try {
    const recorder = host.get('workspaceChanges') as Recorder | undefined
    const snapshot = recorder?.summary(source, seq)
    if (!snapshot || snapshot.turn !== body.turn || snapshot.total < snapshot.files.length) return base
    const files = snapshot.files.map(file => file.path)
    // A recorder emits zero files only to supersede its earlier summary in the same turn.
    if (!files.length && snapshot.total !== 0) return base
    if (files.some(path => !path.trim() || /[\\:\x00-\x1f]/u.test(path) || path.startsWith('~')
      || path.split('/').some(part => !part || part === '..' || part === '.'))) return base
    const projected = { ...base, files, ...(!files.length ? { clearedPrevious: true } : {}) }
    return approve(projected) ? projected : base
  } catch {
    return base
  }
}
