import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '../../vendor/cordis/lib/index.js'
import AgentRegistry from '../../packages/core/agent/lib/index.js'
import AgentLoop from '../../packages/core/agent-loop/lib/index.js'
import SessionStore from '../../packages/core/session/lib/index.js'
import SystemPrompt from '../../packages/core/system-prompt/lib/index.js'
import ToolRuntime from '../../packages/core/tools/lib/index.js'
import LlmRuntime, { createUserMessage, LlmAdapter } from '../../packages/llm/llm/lib/index.js'
import SessionProjectionRegistry from '../../packages/session/session-projection/lib/index.js'

const pluginUrl = new URL('../web-release-history.mjs', import.meta.url)
const harness = new URL('../../', import.meta.url)
const prompt = '暖棕色染了三周发尾发干，朋友让用紫色洗发水，手头的护发素还能用吗？'
const search = 'search_shared_history'

async function fixture(t, config = {}, enabled = true) {
  const path = await mkdtemp(join(tmpdir(), 'apus-web-history-'))
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return next(specifier.startsWith('/workspace/')
        ? new URL(specifier.slice('/workspace/'.length), harness).href : specifier, context)
    },
  })
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    hooks.deregister()
    await rm(path, { recursive: true })
  })
  const samples = [
    { seq: 31, role: 'assistant', content: 'Clean the air conditioner filter to keep it running.' },
    { seq: 32, role: 'user', content: 'I chose warm brunette to blend my grey hairs. What hair care routine will maintain the color?' },
    { seq: 33, role: 'assistant', content: 'To maintain your new hair color, use a color-protecting shampoo and moisturizing conditioner.' },
  ]
  const archive = JSON.stringify([...samples, ...Array.from({ length: 476 }, (_, index) => ({
    seq: 34 + index, role: 'assistant', content: 'Next item on the reading list.',
  }))])
  const digest = createHash('sha256').update(archive).digest('hex')
  const code = (await readFile(pluginUrl, 'utf8')).replace(/(?<=const archiveDigest = ')[a-f0-9]{64}/u, digest)
  const file = join(path, 'plugin.mjs')
  await writeFile(file, code)
  if (enabled) await writeFile(join(path, 'history.json'), archive)
  for (const plugin of [LlmRuntime, SessionStore, SessionProjectionRegistry, SystemPrompt, ToolRuntime, AgentRegistry]) {
    await ctx.plugin(plugin, {})
  }
  await ctx.plugin(AgentLoop, { agents: [] })
  const requests = []
  let searchOnce
  ctx.llm.registerAdapter(['mock'], new class extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model } }
    async * stream(options) {
      requests.push(options)
      if (searchOnce) {
        searchOnce.steer(createUserMessage({ source: { ...web, rpcId: 'web-steer' }, content: [{ type: 'text', text: prompt }] }))
        searchOnce = undefined
        const args = JSON.stringify({ query: 'brunette', role: 'user' })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: 'lookup', name: search, argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'lookup', name: search, arguments: args } }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }())
  const previous = process.env.CONTINUUM_CROSS_SESSION_MEMORY
  if (enabled) process.env.CONTINUUM_CROSS_SESSION_MEMORY = 'true'
  else delete process.env.CONTINUUM_CROSS_SESSION_MEMORY
  let plugin
  try {
    plugin = await ctx.plugin(await import(pathToFileURL(file).href), config)
  } finally {
    if (previous === undefined) delete process.env.CONTINUUM_CROSS_SESSION_MEMORY
    else process.env.CONTINUUM_CROSS_SESSION_MEMORY = previous
  }
  async function open(sessionId, seed) {
    const { agent } = await ctx.agents.create({ sessionId, seed, agentOptions: { provider: 'mock', model: 'mock' } })
    return agent
  }
  async function ask(agent, source, text = prompt) {
    const before = requests.length
    agent.followup(createUserMessage({ source, content: [{ type: 'text', text }] }))
    await agent.whenIdle()
    assert.equal(requests.length, before + 1, '模型必须收到本轮请求')
    return requests[before]
  }
  async function expectBlocked(agent, source) {
    const before = requests.length
    let end
    const dispose = ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'turn/end') end = event.data
    })
    try {
      agent.followup(createUserMessage({ source, content: [{ type: 'text', text: 'continue' }] }))
      await agent.whenIdle()
      assert.equal(requests.length, before, '已有归档内容不得随未授权请求送至模型')
      assert.equal(end.reason.kind, 'blocked')
      assert.match(end.blockedReason, /新建.*会话/)
    } finally {
      dispose()
    }
  }
  async function lookup(agent) {
    const before = requests.length
    searchOnce = agent
    agent.followup(createUserMessage({ source: web, content: [{ type: 'text', text: '请回复 ZORPQUUXXYZ。' }] }))
    await agent.whenIdle()
    assert.equal(requests.length, before + 2)
    const continuation = requests.at(-1)
    assert.ok(continuation.tools.some(tool => tool.name === search))
    assert.ok(continuation.messages.some(m => m.source?.rpcId === 'web-steer'))
    assert.ok(!continuation.messages.some(m => m.source?.kind === 'shared-readonly-history'))
    const result = continuation.messages.find(m => m.role === 'tool' && m.toolCallId === 'lookup')
    assert.equal(result?.isError, false)
    assert.deepEqual(JSON.parse(result.content[0].text).matches.map(x => x.sourceSeq), [32])
  }
  return { ctx, plugin, open, ask, expectBlocked, lookup }
}

const web = { kind: 'user', entrypoint: 'web', rpcId: 'request-1' }
const sdk = { kind: 'user', entrypoint: 'sdk' }

function assertNoArchive(request) {
  assert.equal(request.tools?.some(tool => tool.name === search) ?? false, false, '非 Web 请求不应获得共享工具定义')
  assert.ok(!JSON.stringify(request.messages).includes(search), '非 Web 请求不应获得共享搜索提示')
  assert.ok(!request.messages.some(message => message.source?.kind === 'shared-readonly-history'), '非 Web 请求不应自动包含共享原文')
}

test('未开启共享时，独立的 Jev 许可也不能挂载归档或发布查询工具', async t => {
  const { ctx, open, ask } = await fixture(t, { allowArchiveJev: true }, false)
  assert.equal(ctx.tools.get(search), undefined)
  assertNoArchive(await ask(await open('default-off'), web))
  assertNoArchive(await ask(await open('isolated-sdk'), sdk))
})

for (const enabled of [false, true]) {
  test(`共享归档调用 Jev 必须有独立的显式授权：${enabled}`, async t => {
    const { ctx, open, ask } = await fixture(t, enabled ? { allowArchiveJev: true } : {})
    const calls = []
    ctx.provide('continuumMemorySelector', {
      runtimeConfiguration: () => ({ mode: 'active' }),
      async direct(agent, query) {
        calls.push('direct')
        return [{ text: query, purposes: ['fact'] }]
      },
      async select(agent, input) {
        assert.ok(input.isCurrent())
        assert.equal(input.targets[0].text, prompt)
        const selected = input.candidates.find(item => item.role === 'user')
        assert.ok(selected)
        calls.push('select')
        return { mode: 'active', outcome: 'jev', selectedIds: [selected.id], evaluation: {
          annotations: [{ target: 0, kind: 'direct', ids: [selected.id] }],
          phase: 'settled', strategy: 'batch-relevance', policy: { selection: 'rank', minRelevance: 0.7 },
          questionBindings: [{ key: 'm0', candidateId: selected.id, stage: 'relevance' }], unscoredIds: [],
          response: { answers: { m0: { type: 'noul', noul: 1 } } },
        } }
      },
    })
    const request = await ask(await open('archive-web'), web)
    const message = request.messages.find(row => row.source?.kind === 'shared-readonly-history')
    assert.deepEqual(calls, enabled ? ['direct', 'select'] : [])
    assert.ok(message)
    const matches = JSON.parse(message.content[0].text.split('\n')[1]).matches
    assert.deepEqual(matches.map(row => row.sourceSeq).sort((a, b) => a - b), enabled ? [32] : [32, 33])
    assertNoArchive(await ask(await open('archive-sdk'), sdk))
    assert.deepEqual(calls, enabled ? ['direct', 'select'] : [])
  })
}

test('首次 Web 请求补入染后护发的两个历史出处，不召回空调或向 SDK 注入', async t => {
  const { open, ask } = await fixture(t)
  const request = await ask(await open('web'), web)
  const recall = request.messages.find(m => m.source?.kind === 'shared-readonly-history')
  assert.ok(recall, '护发问题首次请求应收到共享历史')
  const evidence = JSON.parse(recall.content[0].text.split('\n')[1]).matches
  assert.deepEqual(evidence.map(match => match.sourceSeq).sort((a, b) => a - b), [32, 33])
  assert.ok(request.tools.some(tool => tool.name === search))
  assert.ok(request.messages.some(m => m.role === 'system' && JSON.stringify(m.content).includes(search)))
  const unrelated = await ask(await open('unrelated'), web, '请回复 ZORPQUUXXYZ。')
  assert.ok(!unrelated.messages.some(m => m.source?.kind === 'shared-readonly-history'))
  const evaluation = await ask(await open('evaluation'), sdk)
  assert.ok(!evaluation.messages.some(m => m.source?.kind === 'shared-readonly-history'))
  assertNoArchive(evaluation)
})

test('即使调用者保留了工具引用，非 Web、无 Agent 和轮次结束后的调用也不得读取归档', async t => {
  const { ctx, open, ask } = await fixture(t)
  const mixed = await open('mixed')
  const other = await open('other')
  const args = { query: 'brunette', role: 'user' }
  const tool = ctx.tools.get(search)
  const snapshots = []
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next()
    if (ctx.tools.get(search, agent)) {
      snapshots.push(await Promise.allSettled([
        tool.execute(args, { agent }), tool.execute(args, { agent: other }), tool.execute(args, {}),
      ]))
    }
    return decision
  })
  await ask(mixed, web, '请回复 ZORPQUUXXYZ。')
  const [[valid, unrelated, missing]] = snapshots
  assert.equal(valid.status, 'fulfilled')
  assert.deepEqual(JSON.parse(valid.value).matches.map(x => x.sourceSeq), [32])
  assert.equal(unrelated.status, 'rejected', '另一会话不得借用当前 Web 轮次的授权')
  assert.equal(missing.status, 'rejected')
  await assert.rejects(tool.execute(args, { agent: mixed }), /共享历史/)
  assertNoArchive(await ask(mixed, sdk))
  assertNoArchive(await ask(mixed, { ...sdk, rpcId: 'not-web' }))
  assertNoArchive(await ask(mixed, { kind: 'user' }))
  assertNoArchive(await ask(mixed, { kind: 'user', rpcId: '' }))
  assert.ok((await ask(mixed, { ...web, rpcId: 'request-2' })).tools.some(t => t.name === search))
  assert.equal(snapshots.length, 2)
})

test('同一会话已提交 Web 自动摘录后，SDK 不能借旧消息发送归档，原 Web 仍能继续', async t => {
  const { open, ask, expectBlocked } = await fixture(t)
  const agent = await open('archive-in-history')
  await ask(agent, web)
  await expectBlocked(agent, sdk)
  const continued = await ask(agent, { ...web, rpcId: 'web-continued' }, '继续')
  assert.ok(continued.tools.some(tool => tool.name === search))
  assertNoArchive(await ask(await open('clean'), sdk))
})

test('旧 Web 仅有 rpcId 的输入仍可查阅，显式 SDK 来源即使带 rpcId 也不授权', async t => {
  const { open, ask } = await fixture(t)
  const old = await open('legacy-web')
  assertNoArchive(await ask(old, { ...sdk, rpcId: 'sdk-request' }))
  const request = await ask(old, { kind: 'user', rpcId: 'legacy-request' })
  assert.ok(request.tools.some(tool => tool.name === search))
  assert.ok(request.messages.some(message => message.source?.kind === 'shared-readonly-history'))
})

test('Web 工具搜索的成功回执与自动摘录具有相同的使用范围', async t => {
  const { ctx, open, lookup, expectBlocked } = await fixture(t)
  const agent = await open('archive-in-tool')
  const seed = []
  const stop = ctx.on('session/event', (session, event) => {
    if (session === agent.session) seed.push(event)
  })
  await lookup(agent)
  stop()
  await expectBlocked(agent, sdk)
  await expectBlocked(await open('restored', seed), sdk)
  const disabled = await fixture(t, {}, false)
  await disabled.expectBlocked(await disabled.open('closed-after-restart', seed), web)
})

test('同一轮先领取 SDK 输入再领取 Web 输入时，不得把共享归档提供给这批混合请求', async t => {
  const { open, ask } = await fixture(t)
  const agent = await open('mixed-batch')
  agent.inject(createUserMessage({ source: sdk, content: [{ type: 'text', text: 'previous input' }] }))
  assertNoArchive(await ask(agent, web))
  const next = await ask(agent, { ...web, rpcId: 'new-request' })
  assert.ok(next.messages.some(m => m.source?.kind === 'shared-readonly-history'))
})

test('没有调用 Agent 的提示装配不发布共享工具定义', async t => {
  const { ctx } = await fixture(t)
  const assembly = await ctx.systemPrompt.assemble()
  assert.ok(!assembly.tools.some(tool => tool.name === search))
  assert.ok(!assembly.sections.some(section => section.text.includes(search)))
})

test('其他策略禁止共享搜索时，Web 不得解除禁用；卸载后不能使用旧定义', async t => {
  const { ctx, open, ask, plugin } = await fixture(t)
  const agent = await open('restricted')
  const tool = ctx.tools.get(search)
  const lift = agent.ctx.tools.restrict({ deny: [search] })
  assertNoArchive(await ask(agent, web))
  lift()
  await plugin.dispose()
  assert.equal(ctx.tools.get(search), undefined)
  assertNoArchive(await ask(agent, { ...web, rpcId: 'after-dispose' }))
  await assert.rejects(tool.execute({ query: 'brunette' }, { agent }), /共享历史/)
})
