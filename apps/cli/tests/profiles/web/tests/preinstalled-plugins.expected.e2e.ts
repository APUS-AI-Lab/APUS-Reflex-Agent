/** Check the delivered Web profile without any user-installed packages. */
import { FiberState } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { webGet, withDefaultWeb } from './default-web-process.ts'

it.for([false, true])('ships both workspace plugins once on fresh Web startup (personal: %s)', async (personal, test) => {
  vi.stubEnv('APUS_PERSONAL_SPACES', personal ? '1' : undefined)
  vi.stubEnv('APUS_REMOTE_ACCESS', undefined)
  test.onTestFinished(() => { vi.unstubAllEnvs() })
  await withDefaultWeb(test, async ({ url, request }) => {
    const auth = await webGet(url, test.signal)
    const cookie = auth.headers['set-cookie']?.[0]?.split(';', 1)[0]
    if (!cookie) throw new Error('Web 测试进程没有返回会话凭据')
    const page = await webGet(new URL('/', url), test.signal, { cookie })
    expect(page.status).toBe(200)
    const boot = /globalThis\["__DSH_BOOT__"\] = ([\s\S]*?)<\/script>/u.exec(page.text)?.[1]
    if (!boot) throw new Error('Web 页面缺少客户端启动清单')
    const roster = await request('roster')
    expect(JSON.parse(boot)).toEqual(roster.client)
    const access = await webGet(new URL('/dsh-remote/access', url), test.signal, { cookie })
    expect(access.status).toBe(200)
    expect(JSON.parse(access.text)).toEqual({ authorized: false })
    const machines = await webGet(new URL('/dsh-remote/machines', url), test.signal, { cookie })
    expect(machines.status).toBe(403)
    const status = await webGet(new URL('/dsh-remote/update-check?statusOnly=1', url), test.signal, { cookie })
    expect(status.status).toBe(200)
    expect(JSON.parse(status.text)).toMatchObject({ updateMode: 'off' })
    for (const name of ['dsh-code-ui', 'dsh-remote']) {
      expect(roster.entries.filter(entry => entry.name === name).map(entry => entry.state), name).toEqual([FiberState.ACTIVE])
      const entries = roster.client.entries.filter(entry => entry.id === name)
      expect(entries, name).toHaveLength(1)
      const asset = new URL(entries[0]!.url, url)
      expect(asset.origin).toBe(new URL(url).origin)
      const script = await webGet(asset, test.signal, { cookie })
      expect(script.status, name).toBe(200)
      expect(script.text).toContain('__ModuleLoader__.load')
    }
  })
})
