/** Replay the two recorded Bash failures through the shipped Web profile. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { withDefaultWeb } from '../../cli/tests/profiles/web/tests/default-web-process.ts'
import { seedSession, watchConsole } from './scaffold.ts'
import { connectLoopbackReplay, newEnglishPage } from './support.ts'

const SEED_ID = 'bash-abort-row-web-e2e'

it('locates the exact aborted call in the shared tree and returns to its row', async (test) => {
  await withDefaultWeb(test, async ({ url }) => {
    const browser = await chromium.launch()
    test.onTestFinished(() => browser.close())
    const page = await newEnglishPage(browser)
    page.setDefaultTimeout(10000)
    const tripwire = watchConsole(page)
    await page.goto(url)
    await connectLoopbackReplay(page)
    // A fresh profile finishes loading the Session list before showing its first-use dialog.
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    const session = page.locator('[data-row-key="session:bash-abort-row-web-e2e"]')
    const group = page.getByRole('treeitem').first()
    await group.waitFor()
    if (await group.getAttribute('aria-expanded') === 'false') await group.click()
    await session.click()
    const route = '**/api/observation-tree?*'
    const requests: string[] = []
    await page.route(route, async (match) => {
      const url = new URL(match.request().url())
      requests.push(url.searchParams.get('session_id') ?? '')
      await match.fulfill({ json: {
        version: 1, offset: 0, limit: 50, total: 3, has_more: false, unavailable: false,
        snapshot_id: 'a'.repeat(64), status: 'nodes_generated', last_known_session_seq: 2,
        nodes: [
          { node_id: 'root', name: 'run', session_seq: 0, parent_node_id: null, metadata: {} },
          ...['call_wait', 'call_skipped'].map((call, index) => ({
            node_id: call, parent_node_id: 'root', name: 'tool_result', session_seq: index + 1,
            metadata: { tool_call_id: call }, source_session_id: SEED_ID, source_session_seq: 15 + index * 2,
            output: index === 0 ? 'Error: tool call aborted' : 'Error: tool call aborted before dispatch',
          })),
        ],
      } })
    })
    try {
      await page.getByRole('tab', { name: 'Trajectory', exact: true }).click()
      const tools = page.locator('tr[data-kind="tool"][data-record-index]')
      await tools.nth(1).click()
      expect(requests).toEqual([])
      await page.getByRole('button', { name: 'Observation tree' }).click()
      const tree = page.getByRole('region', { name: 'Observation tree' })
      await tree.getByText('Error: tool call aborted before dispatch', { exact: true }).waitFor({ timeout: 8000 })
      expect(requests).toEqual([SEED_ID])
      await tree.getByRole('button', { name: '#1 tool_result' }).click()
      await tree.getByRole('button', { name: 'Show source' }).click()
      await expect.poll(() => tools.first().getAttribute('aria-selected')).toBe('true')
      expect(await tools.nth(1).getAttribute('aria-selected')).toBe('false')
      expect(tripwire.pageErrors).toEqual([])
    } finally {
      await page.unroute(route)
    }
  }, {
    prepare: async (root) => {
      const fixture = await readFile(new URL('../../../snapshots/acp/cancel-tool-calls/session.v3.jsonl', import.meta.url), 'utf8')
      const harnessHome = join(root, 'home')
      await seedSession({ workspaceCwd: root, harnessHome, persistenceRoot: join(harnessHome, 'sessions') }, fixture, SEED_ID)
    },
  })
})
