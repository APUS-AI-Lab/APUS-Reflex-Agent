/** Pure data mapping for versioned observation pages, detail sections, and anchors. */

export type ObservationStatus =
  | 'executing'
  | 'awaiting_delivery'
  | 'nodes_generated'
  | 'langfuse_confirmed'

/** One versioned observation node returned by the Hub query endpoint. */
export interface ObservationNodeData {
  readonly node_id: string
  readonly parent_node_id: string | null
  readonly name: string
  readonly as_type?: string | null
  readonly session_seq: number | null
  readonly input?: unknown
  readonly output?: unknown
  readonly metadata: Record<string, unknown>
  readonly source_session_id?: string | null
  readonly source_session_seq?: number | null
  readonly source_time_ms?: number | null
  readonly model?: string | null
  readonly level?: string | null
  readonly ended?: boolean
  readonly end_time?: unknown
  readonly start_time_ns?: string | null
  readonly end_time_ns?: string | null
  readonly completion_start_time?: string | null
  readonly usage_details?: Record<string, unknown> | null
  readonly cost_details?: Record<string, unknown> | null
  readonly model_parameters?: Record<string, unknown> | null
  readonly status_message?: string | null
}

/** One page of versioned observation nodes with continuity cursor and four-state status. */
export interface ObservationPageData {
  readonly trace_id?: string | null
  readonly run_closed?: boolean
  readonly delivered_through?: number | null
  readonly delivery_run_id?: string | null
  /** Host-only receipt for the same run and trace, independent of the Hub acknowledgement. */
  readonly delivery?: {
    readonly phase: string
    readonly traceId: string
    readonly acceptedThrough: number
    readonly storedThrough?: number
    readonly finalEnqueued: boolean
  }
  readonly status: ObservationStatus
  readonly version: number
  readonly snapshot_id: string | null
  readonly offset: number
  readonly limit: number
  readonly total: number
  readonly has_more: boolean
  readonly last_known_session_seq: number | null
  readonly nodes: readonly ObservationNodeData[]
  readonly unavailable: boolean
}

/** Identity of a visible timeline row; never inferred from text or timestamps. */
export interface SourceAnchor {
  readonly sourceSeq?: number
  readonly callId?: string
}

/**
 * Match a row to a node only within the same native Session.
 * @param node - Shared observation.
 * @param session - Session displayed in this timeline.
 * @param row - Identity supplied by the native projection.
 * @returns Whether an exact source or tool identity matches.
 */
export function matchesSource(node: ObservationNodeData, session: string, row: SourceAnchor): boolean {
  if (node.source_session_id !== session) return false
  const call = node.metadata.tool_call_id ?? node.metadata.call_id ?? node.metadata.callId
  if (row.callId && call) return row.callId === call
  return row.sourceSeq !== undefined && node.source_session_seq === row.sourceSeq
}

/**
 * Read a prefix from the owner-only route. A new snapshot always replaces the previous prefix.
 * @param session - Local root Session.
 * @param prior - Previously verified prefix or null to refresh.
 * @param signal - Cancel on tab close or Session change.
 * @returns The joined prefix, or a denial that requires clearing all previously shown data.
 */
export async function readObservations(session: string, prior: ObservationPageData | null, signal: AbortSignal): Promise<ObservationPageData | 'denied'> {
  const previous = prior?.nodes ?? []
  const params = new URLSearchParams({ session_id: session, offset: String(previous.length), limit: '50' })
  if (prior?.snapshot_id) params.set('snapshot_id', prior.snapshot_id)
  const response = await fetch(`api/observation-tree?${params}`, { signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store' })
  if (response.status === 401 || response.status === 403) return 'denied'
  if (!response.ok) throw new Error('Observation query failed')
  const page = await response.json() as ObservationPageData
  if ((prior && page.trace_id !== prior.trace_id) || page.version !== 1 || page.offset !== previous.length || page.limit !== 50
    || !Number.isSafeInteger(page.total) || !Array.isArray(page.nodes) || page.nodes.length > page.limit
    || typeof page.unavailable !== 'boolean' || !['executing', 'awaiting_delivery', 'nodes_generated', 'langfuse_confirmed'].includes(page.status)
    || page.total < page.offset + page.nodes.length || page.has_more !== (page.total > page.offset + page.nodes.length)
    || (page.has_more && (!page.snapshot_id || !/^[a-f0-9]{64}$/u.test(page.snapshot_id) || page.nodes.length === 0))) {
    throw new Error('Invalid observation page')
  }
  const ids = new Set(previous.map(node => node.node_id))
  const sequences = new Set(previous.map(node => node.session_seq))
  for (const node of page.nodes) {
    if (!node || typeof node.node_id !== 'string' || !node.node_id || ids.has(node.node_id)
      || typeof node.name !== 'string' || !node.metadata || typeof node.metadata !== 'object'
      || (ids.size === 0 ? node.parent_node_id !== null || node.session_seq !== 0 : !node.parent_node_id || !ids.has(node.parent_node_id))
      || typeof node.session_seq !== 'number' || !Number.isSafeInteger(node.session_seq) || node.session_seq < 0 || sequences.has(node.session_seq)) {
      throw new Error('Invalid observation identity or parent')
    }
    ids.add(node.node_id)
    sequences.add(node.session_seq)
  }
  return { ...page, nodes: [...previous, ...page.nodes] }
}
