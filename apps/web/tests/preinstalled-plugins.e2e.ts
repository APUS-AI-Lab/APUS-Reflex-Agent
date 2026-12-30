/** Exercise both installed workspaces without a model, SSH credentials or a plugin overlay. */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, vi } from 'vitest'
import { withDefaultWeb } from '../../cli/tests/profiles/web/tests/default-web-process.ts'
import { newEnglishPage, openSettings } from './support.ts'

it('edits a workspace and quotes a folder in the unsent draft while SSH remains unavailable', async (test) => {
  vi.stubEnv('HOME', tmpdir())
  test.onTestFinished(() => { vi.unstubAllEnvs() })
  await withDefaultWeb(test, async ({ url, root }) => {
    const workspace = join(root, 'workspace')
    const folder = join(workspace, 'project files')
    await mkdir(folder, { recursive: true })
    const file = join(workspace, 'sample.ts')
    await writeFile(file, 'const a = 1')
    const browser = await chromium.launch()
    test.onTestFinished(() => browser.close())
    const page = await newEnglishPage(browser)
    page.setDefaultTimeout(12000)
    const posts: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'POST') posts.push(new URL(request.url()).pathname)
    })
    await page.goto(url)
    await page.getByRole('tree', { name: 'Sessions' }).waitFor()
    const notice = page.getByRole('button', { name: 'Continue', exact: true })
    if (await notice.isVisible()) await notice.click()
    await page.getByRole('textbox', { name: 'Choose workspace' }).click()
    const dialog = page.getByRole('dialog', { name: 'Select Workspace Directory' })
    await dialog.getByRole('button', { name: basename(root), exact: true }).click()
    await dialog.getByRole('button', { name: 'workspace', exact: true }).click()
    await dialog.getByRole('button', { name: 'project files', exact: true }).waitFor()
    await dialog.getByRole('button', { name: 'Open', exact: true }).click()
    await page.locator('[data-composer-input][contenteditable="true"]').first().waitFor()
    await page.locator('.cdex-mode-tab', { hasText: 'code UI' }).click()
    await page.locator('.cdex-node').first().click()
    await page.locator('.cdex-node', { hasText: 'sample.ts' }).first().click()
    const editor = page.locator('textarea.cdex-code-ta').first()
    await expect.poll(() => editor.inputValue()).toBe('const a = 1')
    await editor.press('Control+a')
    await editor.pressSequentially('const a = 2')
    expect(await editor.inputValue()).toBe('const a = 2')
    await page.locator('button[title="保存 (Ctrl+S)"]').first().click()
    await expect.poll(() => readFile(file, 'utf8')).toBe('const a = 2')
    const draft = page.locator('[data-composer-input][contenteditable="true"]').first()
    await draft.pressSequentially('review')
    posts.length = 0
    await page.locator('.cdex-node', { hasText: 'project files' }).first().click({ button: 'right' })
    await page.locator('.cdex-menu-item', { hasText: '引用给 AI（文件夹）' }).click()
    await expect.poll(() => draft.textContent()).toContain(`@"${folder}/"`)
    expect(await draft.textContent()).toContain('review')
    expect(posts.filter(path => /list-dir|prompt|send-message/u.test(path))).toEqual([])
    await page.locator('.cdex-mode-tab', { hasText: 'dsh UI' }).click()
    await openSettings(page, 'en')
    await page.getByText('Remote workspace', { exact: true }).first().click()
    await page.getByText(/SSH access is not authorized/u).waitFor()
  }, { patches: [fileURLToPath(new URL('./pin-browse-picker.overlay.yml', import.meta.url))] })
})
