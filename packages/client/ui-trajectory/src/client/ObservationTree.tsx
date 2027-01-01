/** Read-only view of the same versioned nodes that the Hub sends to Langfuse. */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { TrajectoryTranslate } from './locales.ts'
import { matchesSource, readObservations, type ObservationNodeData, type ObservationPageData, type SourceAnchor } from './observations.ts'
import css from './views.module.css'

interface Props {
  session: string
  anchor: SourceAnchor | undefined
  t: TrajectoryTranslate
  onSource: (node: ObservationNodeData) => void
}

function rowsOf(nodes: readonly ObservationNodeData[], folded: ReadonlySet<string>) {
  const children = new Map<string | null, ObservationNodeData[]>()
  for (const node of nodes) {
    const siblings = children.get(node.parent_node_id) ?? []
    siblings.push(node)
    children.set(node.parent_node_id, siblings)
  }
  const rows = []
  const pending = (children.get(null) ?? []).map(node => ({ node, depth: 0 }))
  while (pending.length) {
    const row = pending.pop()
    if (!row) break
    const id = row.node.node_id
    const branch = children.get(id)
    rows.push({ ...row, expanded: branch ? !folded.has(id) : undefined })
    if (branch && !folded.has(id)) {
      for (const node of [...branch].reverse()) pending.push({ node, depth: row.depth + 1 })
    }
  }
  return rows
}

function detail(value: unknown, t: TrajectoryTranslate) {
  if (value === undefined || value === null) return t('observation.absent')
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

/**
 * Display one root Session. The caller keys the component by Session to isolate in-flight reads.
 * @param props - Local selection and timeline navigation supplied by the owning view.
 * @returns Node hierarchy, delivery state and the selected node's original fields.
 */
export function ObservationTree({ session, anchor, t, onSource }: Props) {
  const [page, setPage] = useState<ObservationPageData | null>(null)
  const [state, setState] = useState<'loading' | 'denied' | 'offline' | 'ready'>('loading')
  const [selected, select] = useState<string>()
  const [folded, fold] = useState<ReadonlySet<string>>(new Set())
  const [query, request] = useState<{ prior: ObservationPageData | null }>({ prior: null })
  const [filter, setFilter] = useState('')
  const active = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setState('loading')
    async function load() {
      let prior = query.prior
      do {
        const result = await readObservations(session, prior, signal)
        if (signal.aborted) return
        if (result === 'denied') {
          setPage(null)
          select(undefined)
          setState('denied')
          return
        }
        setPage(result)
        const match = anchor && result.nodes.find(node => matchesSource(node, session, anchor))
        if (!query.prior) {
          fold(new Set())
          select(match?.node_id ?? (anchor ? undefined : result.nodes[0]?.node_id))
        }
        if (result.unavailable || !anchor || match || !result.has_more || query.prior) {
          setState(result.unavailable ? 'offline' : 'ready')
          return
        }
        prior = result
      } while (!signal.aborted)
    }
    void load().catch(() => { if (!signal.aborted) setState('offline') })
    return () => controller.abort()
  }, [session, anchor, query])
  useEffect(() => { active.current?.scrollIntoView?.({ block: 'nearest' }) }, [selected])
  const rows = useMemo(() => rowsOf(page?.nodes ?? [], folded), [page, folded])
  const visible = useMemo(() => {
    const term = filter.trim().toLowerCase()
    if (!term) return rows
    return rows.filter(({ node }) => JSON.stringify(node).toLowerCase().includes(term))
  }, [filter, rows])
  const current = page?.nodes.find(node => node.node_id === selected)
  return <section className={css.observations} aria-label={t('observation.tree')}>
    <div className={css.actions} role="status">
      {state !== 'ready' && <span>{t(`observation.${state}`)}</span>}
      {page && <><span>{t(`observation.${page.status}`)}</span>
        <span>{t('observation.range', { count: page.nodes.length, total: page.total })}</span></>}
      <button type="button" disabled={state === 'loading'} onClick={() => request({ prior: null })}>{t('observation.refresh')}</button>
      {page?.has_more && <button type="button" disabled={state === 'loading'} onClick={() => request({ prior: page })}>{t('observation.more')}</button>}
    </div>
    <div className={css.panes}>
      <div className={css.branch}>
        <input type="search" aria-label={t('observation.search')} placeholder={t('observation.search')} value={filter}
          onChange={(event) => { setFilter(event.currentTarget.value); fold(new Set()) }} />
        {visible.map(({ node, depth, expanded }) => <div key={node.node_id} style={{ paddingInlineStart: `${depth}em` }}>
          {expanded !== undefined && <button type="button" aria-label={node.name} aria-expanded={expanded} onClick={() => {
            const next = new Set(folded)
            if (expanded) next.add(node.node_id)
            else next.delete(node.node_id)
            fold(next)
          }}>{expanded ? '▾' : '▸'}</button>}
          <button type="button" ref={node === current ? active : undefined} aria-pressed={node === current}
            data-matched={anchor && matchesSource(node, session, anchor) || undefined}
            onClick={() => select(node.node_id)}>#{node.session_seq} {node.name}</button>
        </div>)}
      </div>
      <div className={css.detail}>
        {!current && state === 'ready' && t('observation.noMatch')}
        {current && <>
          <h2>{current.name}</h2>
          {typeof current.metadata.description === 'string' && <p>{current.metadata.description}</p>}
          {current.status_message != null && <p className={css.outcome}>{current.status_message}</p>}
          <h3>{t('observation.input')}</h3><pre>{detail(current.input, t)}</pre>
          <h3>{t('observation.output')}</h3><pre>{detail(current.output, t)}</pre>
          <h3>{t('observation.metadata')}</h3>
          <pre>{detail({ node_id: current.node_id, parent_node_id: current.parent_node_id, session_seq: current.session_seq,
            as_type: current.as_type, level: current.level, model: current.model, ended: current.ended,
            start_time_ns: current.start_time_ns, end_time_ns: current.end_time_ns,
            end_time: current.end_time_ns == null ? current.end_time : undefined, completion_start_time: current.completion_start_time,
            model_parameters: current.model_parameters, usage_details: current.usage_details, cost_details: current.cost_details,
            metadata: current.metadata }, t)}</pre>
          <h3>{t('observation.evidence')}</h3>
          <pre>{detail({ source_session_id: current.source_session_id, source_session_seq: current.source_session_seq,
            trace_id: page?.trace_id, version: page?.version, run_closed: page?.run_closed,
            delivered_through: page?.delivered_through, delivery_run_id: page?.delivery_run_id,
            delivery: current.parent_node_id === null && page?.delivery_run_id && page.delivery?.traceId === page.trace_id
              ? page.delivery : undefined,
            source_time_ms: current.source_time_ms,
            event_key: current.metadata.event_key, source_range: current.metadata.source_range }, t)}</pre>
          {current.source_session_id === session && current.source_session_seq != null
            && <button type="button" onClick={() => onSource(current)}>{t('observation.source')}</button>}
        </>}
      </div>
    </div>
  </section>
}
