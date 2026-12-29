import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

// The deployed adapter is mounted separately. Exercise the same proxy with a private HTTP socket.
test('only a successful capabilities response reports current Jev readiness', async t => {
  const source = await readFile(process.env.TEST_BRIDGE_PATH || new URL('../web-sdk-bridge.mjs', import.meta.url), 'utf8')
  const start = source.indexOf('function proxy(')
  assert.notEqual(start, -1)
  const code = `import { request as httpRequest } from 'node:http'\n${source.slice(start)}\nexport { proxy }`
  const { proxy } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
  const dir = await mkdtemp(join(tmpdir(), 'jev-state-'))
  const path = join(dir, 'test.sock')
  let ready = true
  let jev = { isReady: () => ready, providerInfo: () => ({ id: 'fixture' }) }
  const ctx = { get: name => name === 'jev' ? jev : undefined }
  const sdk = createServer((req, res) => {
    res.writeHead(req.headers.authorization ? 200 : 401, { 'x-apus-jev-ready': '1', 'content-type': 'application/json' })
    res.end('{}')
  })
  const web = createServer((req, res) => proxy(req, res, path, ctx))
  t.after(async () => {
    for (const server of [web, sdk]) if (server.listening) {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    }
    await rm(dir, { recursive: true, force: true })
  })
  sdk.listen(path)
  await once(sdk, 'listening')
  web.listen(0, '127.0.0.1')
  await once(web, 'listening')
  const read = async (route, auth = true) => {
    const response = await fetch(`http://127.0.0.1:${web.address().port}/v1/${route}`, { headers: auth ? { authorization: 'fixture' } : {} })
    assert.equal(response.status, auth ? 200 : 401)
    assert.deepEqual(await response.json(), {})
    return response.headers.get('x-apus-jev-ready')
  }
  assert.equal(await read('capabilities'), '1')
  ready = false
  assert.equal(await read('capabilities'), '0')
  assert.equal(await read('capabilities', false), null)
  assert.equal(await read('runs'), null)
  jev = undefined
  assert.equal(await read('capabilities'), '0')
  jev = { isReady() { throw new Error('unavailable') }, providerInfo: () => ({ id: 'fixture' }) }
  assert.equal(await read('capabilities'), '0')
})
