import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { TerminalBenchClient, TerminalBenchReceipt } from '../contract/terminalbench.ts'
import css from './InputBar.module.css'

interface Props extends PropsLocale<'conversation'> {
  active: boolean
  client: TerminalBenchClient
  close: () => void
}

/**
 * Use an independent plain-text draft inside the composer so chat commands, attachments,
 * and the ordinary draft never enter the benchmark request.
 * @param props - Mode visibility and the registered Web operations.
 * @returns The active benchmark controls, or null while composing ordinary chat.
 */
export function TerminalBenchComposer({ active, client, close, t }: Props) {
  const [query, setQuery] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [receipt, setReceipt] = useState<TerminalBenchReceipt | undefined>()
  const [error, setError] = useState<'submit' | 'status' | 'failed' | undefined>()
  const [statusAttempt, retryStatus] = useState(0)
  const inFlight = useRef(false)
  const request = useRef<{ query: string; id: string } | undefined>(undefined)
  const input = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (active) input.current?.focus() }, [active])

  useEffect(() => {
    if (!active || receipt === undefined) return
    const controller = new AbortController()
    const deadline = Date.now() + 60_000
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = async (): Promise<void> => {
      try {
        const state = await client.status(receipt.jobId, controller.signal)
        if (controller.signal.aborted) return
        if (state === 'ready') {
          client.open(receipt.sessionId)
          request.current = undefined
          setReceipt(undefined)
          setQuery('')
          close()
        } else if (state === 'failed') {
          request.current = undefined
          setReceipt(undefined)
          setError('failed')
        } else if (Date.now() < deadline) {
          timer = setTimeout(() => { void check() }, 2_000)
        } else {
          setError('status')
        }
      } catch {
        if (!controller.signal.aborted) setError('status')
      }
    }
    void check()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [active, client, close, receipt, statusAttempt])

  const submit = useCallback(async () => {
    if (inFlight.current || receipt !== undefined || query.trim() === '') return
    inFlight.current = true
    setSubmitting(true)
    setError(undefined)
    try {
      let current = request.current
      if (current === undefined || current.query !== query) {
        const bytes = crypto.getRandomValues(new Uint8Array(16))
        const id = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
        current = { query, id }
        request.current = current
      }
      setReceipt(await client.submit(query, current.id))
    } catch {
      setError('submit')
    } finally {
      inFlight.current = false
      setSubmitting(false)
    }
  }, [client, query, receipt])

  if (!active) return null
  const locked = submitting || receipt !== undefined
  const onSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    void submit()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey
      || event.nativeEvent.isComposing || Reflect.get(event.nativeEvent, 'keyCode') === 229) return
    event.preventDefault()
    if (!event.repeat) void submit()
  }
  return (
    <form className={css.card} data-terminalbench-composer onSubmit={onSubmit}>
      <textarea
        ref={input}
        className={css.terminalBenchInput}
        aria-label={t('terminalBench.query')}
        placeholder={t('terminalBench.placeholder')}
        value={query}
        readOnly={locked}
        rows={3}
        onChange={(event) => { setQuery(event.target.value) }}
        onKeyDown={onKeyDown}
      />
      <div className={css.terminalBenchActions}>
        <button type="button" className={css.terminalBenchAction} onClick={close} disabled={submitting}>
          {t('terminalBench.chat')}
        </button>
        {receipt !== undefined && error === 'status' ? (
          <button type="button" className={css.terminalBenchAction} onClick={() => {
            setError(undefined)
            retryStatus(value => value + 1)
          }}>{t('terminalBench.retryStatus')}</button>
        ) : (
          <button type="submit" className={css.terminalBenchAction} disabled={locked || query.trim() === ''}>
            {t('terminalBench.submit')}
          </button>
        )}
      </div>
      {error !== undefined ? (
        <div className={css.terminalBenchStatus} role="alert">{t(`terminalBench.error.${error}`)}</div>
      ) : receipt !== undefined || submitting ? (
        <div className={css.terminalBenchStatus} role="status">
          {t(receipt !== undefined ? 'terminalBench.waiting' : 'terminalBench.submitting')}
        </div>
      ) : null}
    </form>
  )
}
