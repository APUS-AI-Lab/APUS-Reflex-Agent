/** The personal deployment adds a footer action without changing the default Web profile. */
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { expect, it, onTestFinished, vi } from 'vitest'
import { launchWebScaffold } from './scaffold.ts'
import { openSettings, ZH_BROWSER_LOCALE } from './support.ts'

it.each([true, false])('shows My Space only in personal deployments (enabled: %s)', async enabled => {
  vi.stubEnv('APUS_PERSONAL_SPACES', enabled ? '1' : undefined)
  onTestFinished(() => { vi.unstubAllEnvs() })
  const host = await launchWebScaffold()
  onTestFinished(() => host.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await browser.newPage({ locale: ZH_BROWSER_LOCALE, viewport: { width: 1440, height: 900 } })
  const context = page.context()
  const origin = new URL(host.authenticatedUrl).origin
  const settings = page.getByRole('button', { name: '设置', exact: true })
  const action = page.getByRole('button', { name: '我的空间', exact: true })
  await page.goto(host.authenticatedUrl)
  await settings.waitFor()
  expect(await action.count()).toBe(enabled ? 1 : 0)
  if (!enabled) return

  const button = await action.boundingBox()
  const gear = await settings.boundingBox()
  if (!button || !gear) throw new Error('Missing sidebar footer controls')
  expect(button.y + button.height).toBeLessThanOrEqual(gear.y)
  expect(button.x).toBeCloseTo(gear.x, 0)
  const conversation = page.url()
  // Only the external gateway is simulated. Render its actual page and copy handler.
  const portal = await readFile(new URL('../../../deploy/personal-spaces/portal.html', import.meta.url), 'utf8')
  const space = 'a'.repeat(32)
  let owner = space
  await context.route(`${origin}/spaces`, route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: portal.replace('@@SPACE@@', owner).replace('@@NONCE@@', 'test'),
  }))
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
  const next = context.waitForEvent('page')
  await action.click()
  const portalPage = await next
  await portalPage.waitForURL(`${origin}/u/${space}`)
  expect(await portalPage.getByLabel('我的专属网址').inputValue()).toBe(`${origin}/u/${space}`)
  expect(await portalPage.evaluate(() => window.opener === null)).toBe(true)
  await portalPage.getByRole('button', { name: '复制', exact: true }).click()
  await portalPage.getByText('已复制').waitFor()
  expect(await portalPage.evaluate(() => navigator.clipboard.readText())).toBe(`${origin}/u/${space}`)
  await portalPage.close()
  expect(page.url()).toBe(conversation)

  owner = ''
  await page.getByRole('button', { name: '收起侧边栏' }).click()
  await expect.poll(() => action.textContent()).toBe('')
  const expired = context.waitForEvent('page')
  await action.press('Enter')
  const unavailable = await expired
  await unavailable.getByRole('heading', { name: '需要邀请链接' }).waitFor()
  expect(await unavailable.getByRole('button', { name: '复制' }).count()).toBe(0)
  await unavailable.close()
  await openSettings(page, 'zh')
  await page.getByRole('dialog', { name: '设置' }).waitFor()
})
