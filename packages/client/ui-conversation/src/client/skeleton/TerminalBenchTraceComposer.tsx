import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  TerminalBenchTraceClient, TerminalBenchTraceReceipt, TerminalBenchTraceSelection,
} from '../contract/terminalbench-trace.ts'
import css from './InputBar.module.css'

interface Props extends PropsLocale<'conversation'> {
  active: boolean
  client: TerminalBenchTraceClient
  close: () => void
}

/** Compose one free execution in the ordinary input area without involving the chat draft. */
export function TerminalBenchTraceComposer({ active, client, close, t }: Props) {
  const [query, setQuery] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [receipt, setReceipt] = useState<TerminalBenchTraceReceipt>()
  const [candidates, setCandidates] = useState<readonly TerminalBenchTraceSelection[]>([])
  const [error, setError] = useState<'submit' | 'status' | 'failed' | 'cancelled'>()
  const [statusAttempt, retryStatus] = useState(0)
  const inFlight = useRef(false)
  const request = useRef<{ query: string; id: string }>()
  const input = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (active) input.current?.focus() }, [active])

  useEffect(() => {
    if (!active || receipt === undefined) return
    const controller = new AbortController()
    const deadline = Date.now() + 60_000
    let timer: ReturnType<typeof setTimeout>
    const check = async (): Promise<void> => {
      try {
        const status = await client.status(receipt.traceId, controller.signal)
        if (controller.signal.aborted) return
        if (status.state === 'ready') {
          client.open(receipt.sessionId)
          request.current = undefined
          setReceipt(undefined)
          setQuery('')
          close()
        } else if (status.state === 'failed') {
          request.current = undefined
          setReceipt(undefined)
          setError('failed')
        } else if (Date.now() < deadline) timer = setTimeout(() => { void check() }, 2_000)
        else setError('status')
      } catch {
        if (!controller.signal.aborted) setError('status')
      }
    }
    void check()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [active, client, close, receipt, statusAttempt])

  const submit = useCallback(async (selection?: TerminalBenchTraceSelection) => {
    if (inFlight.current || receipt !== undefined || query.trim() === '') return
    inFlight.current = true
    setSubmitting(true)
    setError(undefined)
    try {
      let current = request.current
      if (current === undefined || current.query !== query) {
        const bytes = crypto.getRandomValues(new Uint8Array(16))
        current = { query, id: Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('') }
        request.current = current
      }
      const outcome = await client.submit(query, current.id, selection)
      if (outcome.kind === 'ambiguous') setCandidates(outcome.candidates)
      else {
        setCandidates([])
        setReceipt(outcome.receipt)
      }
    } catch {
      setError('submit')
    } finally {
      inFlight.current = false
      setSubmitting(false)
    }
  }, [client, query, receipt])

  if (!active) return null
  const locked = submitting || receipt !== undefined
  return (
    <form className={css.card} data-terminalbench-trace-composer onSubmit={(event: FormEvent<HTMLFormElement>) => {
      event.preventDefault(); void submit()
    }}>
      <textarea
        ref={input} className={css.terminalBenchInput} aria-label={t('terminalBenchTrace.query')}
        placeholder={t('terminalBenchTrace.placeholder')} value={query} readOnly={locked} rows={3}
        onChange={(event) => { setQuery(event.target.value); setCandidates([]) }}
        onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
          if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey
            || event.nativeEvent.isComposing || Reflect.get(event.nativeEvent, 'keyCode') === 229) return
          event.preventDefault()
          if (!event.repeat) void submit()
        }}
      />
      {candidates.length > 0 && (
        <div className={css.terminalBenchActions} role="group" aria-label={t('terminalBenchTrace.ambiguous')}>
          {candidates.map(candidate => (
            <button key={`${candidate.datasetVersion}/${candidate.caseId}`} type="button" className={css.terminalBenchAction}
              disabled={submitting} onClick={() => { void submit(candidate) }}>
              {t('terminalBenchTrace.select', { version: candidate.datasetVersion, caseId: candidate.caseId })}
            </button>
          ))}
        </div>
      )}
      <div className={css.terminalBenchActions}>
        <button type="button" className={css.terminalBenchAction} onClick={close} disabled={submitting}>
          {t('terminalBenchTrace.chat')}
        </button>
        {receipt !== undefined ? (
          <button type="button" className={css.terminalBenchAction} onClick={() => {
            void client.cancel(receipt.traceId).then(() => {
              request.current = undefined
              setReceipt(undefined)
              setError('cancelled')
            }).catch(() => { setError('status') })
          }}>{t('terminalBenchTrace.cancel')}</button>
        ) : error === 'status' ? (
          <button type="button" className={css.terminalBenchAction} onClick={() => {
            setError(undefined); retryStatus(value => value + 1)
          }}>{t('terminalBenchTrace.retryStatus')}</button>
        ) : (
          <button type="submit" className={css.terminalBenchAction} disabled={locked || query.trim() === ''}>
            {t('terminalBenchTrace.submit')}
          </button>
        )}
      </div>
      <div className={css.terminalBenchStatus} role={error ? 'alert' : 'status'}>
        {error ? t(`terminalBenchTrace.error.${error}`)
          : receipt ? t('terminalBenchTrace.waiting')
            : submitting ? t('terminalBenchTrace.submitting') : t('terminalBenchTrace.note')}
      </div>
    </form>
  )
}
