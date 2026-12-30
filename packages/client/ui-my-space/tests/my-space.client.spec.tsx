// @vitest-environment jsdom
import type { Context } from '@deepseek-ai/cordis'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { cleanup, fireEvent, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import * as plugin from '../src/client/index.ts'
import * as host from '../src/index.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('has no default export or host side effects', () => {
  expect(plugin).not.toHaveProperty('default')
  expect(host).not.toHaveProperty('default')
  expect(host.apply).not.toThrow()
})

it.each(['zh', 'en'] as const)('follows the footer lifecycle and opens only the gateway route (%s)', async language => {
  const runtime = await SlotTestRuntime.create()
  try {
    const locale = new LocaleRuntime(runtime.ctx)
    locale.setLocale(language)
    await runtime.mount({
      inject: ['slots'],
      apply(ctx: Context) {
        ctx.provide('locale', locale)
        ctx.slots.installLocale(locale)
      },
    })
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const action = await runtime.mount(plugin)
    await runtime.declare({ 'sidebar.footer.action': { kind: 'list', scope: 'root' } })
    const { view, update } = runtime.renderSlot('sidebar.footer.action', { wide: true })
    const name = language === 'zh' ? '我的空间' : 'My space'
    expect(view.getByRole('button', { name }).textContent).toBe(name)
    expect(open).not.toHaveBeenCalled()
    update({ wide: false })
    const compact = view.getByRole('button', { name })
    expect(compact.textContent).toBe('')
    fireEvent.click(compact)
    expect(open).toHaveBeenCalledExactlyOnceWith('/spaces', '_blank', 'noopener,noreferrer')
    await action.dispose()
    await waitFor(() => expect(view.queryByRole('button', { name })).toBeNull())
    await runtime.mount(plugin)
    expect(view.getAllByRole('button', { name })).toHaveLength(1)
  } finally {
    await runtime.dispose()
  }
})
