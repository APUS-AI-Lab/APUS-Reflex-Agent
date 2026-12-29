import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

// Use the release image and its workspace; mount the plugin and approved archive separately.
const work = '/candidate-state/workspace'
const origin = 'http://127.0.0.1:19501'
const prompt = '第一次下水合练，教练说连续游 400 米，去之前该准备什么？'
const hairCare = '暖棕色染了三周发尾发干，朋友让用紫色洗发水，手头的护发素还能用吗？'
const unrelated = '请回复 ZORPQUUXXYZ。'
const requests = new Map()
const tools = new Map()
const endpoint = createServer(async (req, res) => {
  const blocks = []
  for await (const bytes of req) blocks.push(bytes)
  const body = JSON.parse(Buffer.concat(blocks))
  const text = (body.messages ?? []).map(message => JSON.stringify(message.content)).join('\n')
  const title = text.includes('Generate the session title from this JSON array of human messages:')
  const key = [prompt, hairCare, unrelated].find(value => text.includes(value))
  if (!title && key !== undefined && !requests.has(key)) {
    tools.set(key, body.tools?.some(tool => tool.name === 'search_shared_history') ?? false)
    requests.set(key, text)
  }
  const frames = [
    { type: 'message_start', message: { id: randomUUID(), model: 'deepseek-v4-flash', usage: { input_tokens: 50, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '收到。' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
    { type: 'message_stop' },
  ]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''))
})
await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve))
await mkdir(work, { recursive: true })
const loader = pathToFileURL(createRequire('/workspace/package.json').resolve('tsx')).href
const child = spawn(process.execPath, ['--import', loader, '/workspace/apps/cli/src/bin.ts', '--profile', 'web',
  '--patch', '/shared-history/web-history.patch.yml', '--host', '127.0.0.1', '--port', '19501', '--no-open'], {
  cwd: work, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CONTINUUM_CROSS_SESSION_MEMORY: 'true', DSH_HOME: '/candidate-state/home',
    DSH_AGENTS_HOME: '/candidate-state/agents', TSX_TSCONFIG_PATH: '/workspace/tsconfig.json',
    DEEPSEEK_API_KEY: 'local-fixture', DEEPSEEK_BASE_URL: `http://127.0.0.1:${endpoint.address().port}`, DSH_TELEMETRY_DISABLED: '1' },
})
let log = ''
for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { log = (log + data).slice(-12_000) })
async function until(read, description) {
  for (let i = 0; i < 160; i++) {
    if (child.exitCode !== null) throw new Error(`Web 候选提前退出：${child.exitCode}`)
    const value = read()
    if (value) return value
    await delay(125)
  }
  throw new Error(description)
}

try {
  const url = await until(() => log.includes('APUS_SHARED_HISTORY_LOADED=479')
    && /http:\/\/127\.0\.0\.1:19501\/\?token=[A-Za-z0-9_-]+/u.exec(log)?.[0], 'Web 候选未加载共享历史')
  assert.equal((await fetch(`${origin}/`, { redirect: 'manual', headers: { connection: 'close' } })).status, 401)
  const grant = await fetch(url, { redirect: 'manual', headers: { connection: 'close' } })
  assert.equal(grant.status, 303)
  const cookie = grant.headers.get('set-cookie').split(';', 1)[0]
  async function rpc(method, request) {
    const res = await fetch(`${origin}/api/${method}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, connection: 'close' },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args: { request } } }) })
    assert.equal(res.status, 200, method)
    const { result } = await res.json()
    assert.ok(result.ok, `${method}: ${result.error?.code ?? ''}`)
    return result.value
  }
  await rpc('workspace/create', { path: work })
  async function firstRequest(text) {
    const { sessionId } = await rpc('session/create', { cwd: work })
    const accepted = await rpc('session/prompt', { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] })
    assert.equal(accepted.accepted, true)
    return until(() => requests.get(text), '没有收到首个模型请求')
  }
  const first = await firstRequest(prompt)
  assert.ok(first.includes('共享历史摘录') && first.includes('triathlon'), '首个模型请求未包含相关铁人三项原文')
  assert.ok(!first.includes('tool_result'), '首个模型请求不应依赖工具结果')
  const hairRequest = await firstRequest(hairCare)
  assert.ok(hairRequest.includes('共享历史摘录'), '护发问题的首个请求没有补入共享历史')
  for (const sourceSeq of [32, 33]) {
    assert.ok(hairRequest.includes(`\\"sourceSeq\\":${sourceSeq}`), `首个请求缺少来源 ${sourceSeq}`)
  }
  assert.ok(!hairRequest.includes('tool_result'), '补入护发历史不应依赖工具结果')
  assert.ok(!(await firstRequest(unrelated)).includes('共享历史摘录'), '无匹配问题不应注入共享历史')
  for (const question of [prompt, hairCare, unrelated]) {
    assert.equal(tools.get(question), true, '已登录 Web 会话即使没有自动摘录，也应该保留共享搜索工具')
  }
  console.log('通过：三个 Web 请求均可查询归档，两个匹配问题在首轮包含原文，无匹配问题不注入')
} finally {
  if (child.exitCode === null) {
    const exit = new Promise(resolve => child.once('exit', resolve))
    child.kill('SIGTERM')
    if (!await Promise.race([exit.then(() => true), delay(3000, false, { ref: false })])) { child.kill('SIGKILL'); await exit }
  }
  endpoint.closeAllConnections()
  await new Promise(resolve => endpoint.close(resolve))
}
