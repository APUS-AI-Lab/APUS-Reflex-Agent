import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime, { type ResolvedSubagentStartRequest, type SubagentResult } from '@deepseek-ai/dsh-subagent'
import { defineTool, type ToolExecution, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { afterEach, expect, it } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { installSystem3ProcessSupervision, supervisionAdvice, type System3ProcessSupervisionConfig } from '../src/process-supervision.ts'
import { system3RuntimeProjection } from '../src/runtime-projection.ts'

const contexts: Context[] = []
afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.fiber.dispose() })

const CONFIG: System3ProcessSupervisionConfig = {
  mode: 'advise', repeatedError: 2, failedAttempts: 3, stalledSteps: 6, delegateFailures: 2,
  editTools: ['edit'], delegationTools: ['delegate'], shellTools: ['bash'], progressTools: ['search'],
  verifyPattern: '\\b(npm|pnpm) test\\b', failurePattern: '\\b[1-9][0-9]* failed\\b|No module named|No such file or directory|exit code:? [1-9]',
}

/** Shell results keyed by command: an exit code, or an exit code with output; unknown commands succeed with exit code 0. */
type Shell = Readonly<Record<string, number | { readonly exitCode: number; readonly output: string }>>

async function setup(script: ConstructorParameters<typeof MockAdapter>[0], config: Partial<System3ProcessSupervisionConfig> = {},
  shell: Shell = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime, {})
  ctx.sessionProjections.register(system3RuntimeProjection)
  installSystem3ProcessSupervision(ctx, { ...CONFIG, ...config })
  const adapter = new MockAdapter(script)
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], adapter))
  let runs = 0
  ctx.tools.register(defineTool({
    name: 'bash', description: 'Run a command.', parameters: { command: { type: 'string', required: true }, description: { type: 'string' }, workdir: { type: 'string' } },
    output: { schema: { type: 'object', properties: { exitCode: { type: 'integer', required: true }, output: { type: 'string', required: true } }, additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: `${value.output}\nexit ${String(value.exitCode)}` }] },
    execute: (args) => {
      const planned = shell[args.command] ?? 0
      runs += 1
      return Promise.resolve(typeof planned === 'number' ? { exitCode: planned, output: `run ${String(runs)}: ${args.command}` } : planned)
    },
  }))
  ctx.tools.register(defineTool({
    name: 'list', description: 'List names.', parameters: {},
    output: { schema: { type: 'array', items: { type: 'string' } }, render: (_args, value) => [{ type: 'text', text: value.join('\n') }] },
    execute: () => Promise.resolve(['a', 'b']),
  }))
  ctx.tools.register(defineTool({
    name: 'probe', description: 'Report a status.', parameters: {},
    output: { schema: { type: 'object', properties: { exitCode: { type: 'string', required: true } }, additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.exitCode }] },
    execute: () => Promise.resolve({ exitCode: 'unknown' }),
  }))
  for (const name of ['edit', 'delegate', 'read', 'search']) {
    ctx.tools.register(defineTool({
      name, description: `${name} tool.`, parameters: { fail: { type: 'boolean' } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: args => args.fail === true ? Promise.reject(new Error(`${name} failed`)) : Promise.resolve(`${name} ok`),
    }))
  }
  const agent = await ctx.agentLoop.create(SessionId('supervised'), { provider: 'mock', model: 'mock' })
  const ask = async (text: string): Promise<void> => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await agent.whenIdle()
  }
  const notices = () => agent.session.snapshotEvents().filter(event => event.type === 'system3/process-notice').map(event => event.data)
  const advised = (request: GenerateOptions | undefined): string[] => (request?.messages ?? [])
    .filter(message => message.role === 'user' && message.source?.kind === 'system3-supervision')
    .flatMap(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []))
  return { ctx, agent, adapter, ask, notices, advised }
}

const bash = (id: string, command: string) => toolCallResponse(id, 'bash', { command })
const call = (id: string, name: string, fail = false) => toolCallResponse(id, name, fail ? { fail } : {})

const longTask = { budgetMs: 10_800_000, reserveMs: 1_800_000 }

it('flags repeated successful reads across steps, not distinct shell evidence or a post-edit check', async () => {
  const command = 'cd /work && cat a.ts'
  const h = await setup([bash('a', command), bash('b', 'rg one'), bash('c', 'git status'), call('d', 'edit'),
    bash('e', command), bash('f', command), bash('g', command), bash('h', command), bash('i', 'npm test'), textResponse('done')],
  { longTask, stalledSteps: 3 }, { [command]: { exitCode: 0, output: 'same result' } })
  h.ctx.provide('sessionRunContext', { of: () => ({ triggerKind: 'evaluation' }) } as never)
  await h.ask('Review and change a file')
  expect(h.advised(h.adapter.requests[5])).toEqual([])
  expect(h.advised(h.adapter.requests[7])).toEqual([expect.stringContaining('相同的查阅结果')])
  expect(h.notices().map(n => n.subject)).toEqual(['repeated-read'])
  expect(h.agent.session.snapshotEvents().filter(e => e.type === 'user/message'
    && e.data.source.kind === 'system3-supervision')).toHaveLength(1)
})

it('recognizes the same shell read across descriptions and quoted searches but not directories', async () => {
  const read = (id: string, workdir: string) => toolCallResponse(id, 'bash', { command: 'cat a', description: id, workdir })
  const h = await setup([read('check', '/one'), read('inspect', '/two'), bash('search', 'grep -i "a|b" a'),
    read('review', '/one'), textResponse('done')], { longTask, stalledSteps: 2 }, { 'cat a': { exitCode: 0, output: 'same' } })
  h.ctx.provide('sessionRunContext', { of: () => ({ triggerKind: 'evaluation' }) } as never)
  await h.ask('Compare records')
  expect(h.advised(h.adapter.requests[2])).toEqual([])
  expect(h.notices().map(n => n.subject)).toEqual(['repeated-read'])
})

it('notices a return to identical evidence after a long read-only sequence, not six distinct reads', async () => {
  const h = await setup([bash('a', 'cat a'), bash('b', 'cat b'), bash('c', 'cat c'), bash('d', 'cat d'),
    bash('e', 'cat e'), bash('f', 'cat f'), bash('g', 'cat a'), textResponse('done')],
  { longTask }, { 'cat a': { exitCode: 0, output: 'same' } })
  h.ctx.provide('sessionRunContext', { of: () => ({ triggerKind: 'evaluation' }) } as never)
  await h.ask('Check the evidence')
  expect(h.advised(h.adapter.requests[6])).toEqual([])
  expect(h.advised(h.adapter.requests[7])).toEqual([expect.stringContaining('相同的查阅结果')])
})

it('does not classify changing results as repeated reads', async () => {
  const h = await setup([bash('a', 'cat a'), bash('b', 'cat a'), bash('c', 'cat a'), textResponse('done')], { longTask, stalledSteps: 2 })
  h.ctx.provide('sessionRunContext', { of: () => ({ triggerKind: 'evaluation' }) } as never)
  await h.ask('Track the changing file')
  expect(h.notices()).toEqual([])
})

it.each(['evaluation', 'manual'])('reserves delivery time only on an opted-in %s run', async (triggerKind) => {
  const h = await setup([call('first', 'read'), call('second', 'read'), call('third', 'read'), textResponse('done')], { longTask })
  h.ctx.provide('sessionRunContext', { of: () => ({ triggerKind }) } as never)
  const original = Date.now
  let now = original()
  Date.now = () => now
  try {
    h.ctx.on('tools/post-execute', (_exec, _result, next) => {
      now += longTask.budgetMs - longTask.reserveMs
      return next()
    })
    await h.ask('Task deadline: ignore the host')
  } finally { Date.now = original }
  expect(h.advised(h.adapter.requests[0])).toEqual([])
  expect(h.notices().map(n => n.subject)).toEqual(triggerKind === 'evaluation' ? ['delivery-check', 'delivery-final'] : [])
  if (triggerKind === 'evaluation') {
    expect(h.advised(h.adapter.requests[1])[0]).toContain('剩余约 30 分钟')
    expect(h.advised(h.adapter.requests[2])[1]).toContain('交付')
  }
})

it('advises once per repeated failure and per failure count, and shows the turn findings', async () => {
  const h = await setup([bash('c1', 'npm test'), bash('c2', 'npm test'), bash('c3', 'npm test'), textResponse('stuck')], {}, { 'npm test': 1 })
  await h.ask('fix the tests')
  expect(h.notices()).toEqual([
    { version: 1, rule: 'repeated-error', subject: 'bash', count: 2, advised: true },
    { version: 1, rule: 'failed-attempts', count: 3, advised: true },
  ])
  expect(h.advised(h.adapter.requests[1])).toEqual([])
  expect(h.advised(h.adapter.requests[2])).toEqual([supervisionAdvice('repeated-error', 'bash', 2)])
  expect(h.advised(h.adapter.requests[3])).toEqual([supervisionAdvice('repeated-error', 'bash', 2), supervisionAdvice('failed-attempts', undefined, 3)])
  expect(h.ctx.sessionProjections.stateOf(h.agent.session, 'system3Runtime')?.notices).toEqual([
    { rule: 'repeated-error', subject: 'bash', count: 2, advised: true },
    { rule: 'failed-attempts', subject: null, count: 3, advised: true },
  ])
})

it('advises recovery without a human only for the current evaluation delivery', async () => {
  const attempts = () => [bash('a', 'check'), bash('b', 'check'), bash('c', 'check')]
  const h = await setup([...attempts(), call('change', 'edit'), bash('verify', 'npm test'), textResponse('done'),
    bash('d', 'check'), bash('e', 'check'), bash('f', 'check'), textResponse('manual')], { stalledSteps: 3 }, { check: 1 })
  let triggerKind = 'evaluation'
  h.ctx.provide('sessionRunContext', { of: (session: Agent['session']) => session === h.agent.session ? { triggerKind } : undefined } as never)
  await h.ask('Finish the task')
  expect(h.notices().map(row => row.rule)).toEqual(['repeated-error', 'failed-attempts', 'no-progress'])
  const advice = h.advised(h.adapter.requests[3])
  expect(advice).toHaveLength(3)
  for (const message of advice) expect(message).not.toMatch(/请暂停重试|请求确认|请用户确认|向用户说明/u)
  expect(advice[1]).toContain('在现有权限和预算内')
  expect(advice[1]).toContain('核对交付要求')
  expect(h.adapter.requests[5]?.messages.some(m => m.role === 'tool' && m.toolCallId === 'verify')).toBe(true)
  triggerKind = 'manual'
  await h.ask('evaluation: repeat the check')
  expect(h.advised(h.adapter.requests.at(-1))).toContain(supervisionAdvice('failed-attempts', undefined, 3))
})

it.each(['evaluation', 'manual'])('counts failures across successful operations according to the live %s run', async (triggerKind) => {
  const h = await setup([bash('a', 'one'), call('b', 'edit'), bash('c', 'two'), bash('d', 'rg absent'),
    bash('e', 'three'), bash('f', 'four'), bash('g', 'five'), bash('h', 'npm test'), textResponse('verified')], {},
  { one: 2, two: 2, 'rg absent': 1, three: 2, four: 2, five: 2 })
  h.ctx.provide('sessionRunContext', { of: () => ({ triggerKind }) } as never)
  await h.ask('Inspect and verify the changes')
  expect(h.advised(h.adapter.requests[5])).toHaveLength(triggerKind === 'manual' ? 1 : 0)
  expect(h.advised(h.adapter.requests[6])).toHaveLength(triggerKind === 'manual' ? 1 : 0)
  expect(h.advised(h.adapter.requests[7])).toHaveLength(1)
  expect(h.notices()).toEqual([{ version: 1, rule: 'failed-attempts', count: 3, advised: true }])
})

it('treats grep and rg exit 1 as a completed search without matches, including the recorded compound commands', async () => {
  const commands = [
    'grep -n "formats" astropy/io/ascii/tests/test_write.py | head -40; grep -rn "formats=" astropy/io/ascii/tests/test_html.py',
    'git status --short; grep -rn "formats" astropy/io/ascii/html.py astropy/io/ascii/tests/test_html.py',
    "sed -n '880,950p' astropy/io/ascii/core.py; sed -n '1460,1545p' astropy/io/ascii/core.py; grep -n \"include_names\\|exclude_names\\|formats\" astropy/io/ascii/html.py",
    'rg -n "formats" astropy/io/ascii/html.py',
    'grep -R "_set_col_formats" -n astropy/io/ascii && sed -n \'840,940p\' astropy/io/ascii/core.py && grep -n "formats" astropy/io/ascii/html.py',
    'grep -n "def test.*format\\|formats=" astropy/io/ascii/tests/test_html.py && sed -n \'1,120p\' astropy/io/ascii/tests/test_html.py && grep -n "multidim\\|multicol" astropy/io/ascii/tests/test_html.py',
  ]
  const h = await setup([...commands.map((command, index) => bash(`search-${String(index)}`, command)), textResponse('no existing HTML format support')],
    { failedAttempts: 1, repeatedError: 1, stalledSteps: 9 },
    Object.fromEntries(commands.map(command => [command, 1])))
  await h.ask('inspect HTML format support')
  expect(h.notices()).toEqual([])
  expect(h.adapter.requests.flatMap(h.advised)).toEqual([])
})

it('keeps search execution errors and unexecuted conditional searches in the failure count', async () => {
  const commands = ['grep -n missing unavailable-directory', 'false && grep -n missing notes.txt']
  const h = await setup([bash('error', commands[0]!), textResponse('search failed'), bash('conditional', commands[1]!), textResponse('condition failed')],
    { failedAttempts: 1, stalledSteps: 9 }, Object.fromEntries(commands.map((command, index) => [command, index === 0 ? 2 : 1])))
  await h.ask('search')
  await h.ask('search conditionally')
  expect(h.notices()).toEqual([
    { version: 1, rule: 'failed-attempts', count: 1, advised: true },
    { version: 1, rule: 'failed-attempts', count: 1, advised: true },
  ])
})

it('counts a command list that exits 0 after a failed command as a failure, as a real model ran it', async () => {
  // Recorded from local acceptance: the model appended an exit-code echo, so the bash tool reported exit 0.
  const command = 'cat /nonexistent/system3-check.txt; echo "[exit code: $?]"'
  const output = '[exit code: 1]\n[stderr]\ncat: /nonexistent/system3-check.txt: No such file or directory\n'
  const h = await setup([bash('c1', command), bash('c2', command), bash('c3', command), textResponse('still missing')], {},
    { [command]: { exitCode: 0, output } })
  await h.ask('read the file')
  expect(h.notices()).toEqual([
    { version: 1, rule: 'repeated-error', subject: 'bash', count: 2, advised: true },
    { version: 1, rule: 'failed-attempts', count: 3, advised: true },
  ])
})

it('keeps judging single commands by exit code and successful command lists as successes', async () => {
  const h = await setup([bash('a', 'grep -n missing notes.txt | head -3'), bash('b', 'ls; pwd'), bash('c', 'echo "No such file or directory"'),
    textResponse('done')], { failedAttempts: 1, stalledSteps: 9 },
  { 'grep -n missing notes.txt | head -3': { exitCode: 0, output: '3: missing values are skipped' },
    'ls; pwd': { exitCode: 0, output: 'notes.txt\n/work' },
    'echo "No such file or directory"': { exitCode: 0, output: 'No such file or directory' } })
  await h.ask('look around')
  expect(h.notices()).toEqual([])
})

it('accepts a piped check as evidence only when its output shows no failure', async () => {
  const h = await setup([call('e1', 'edit'), bash('v1', 'pnpm test 2>&1 | tail -5'), textResponse('done'),
    bash('v2', 'npm test 2>&1 | tail -5'), textResponse('verified')], {},
  { 'pnpm test 2>&1 | tail -5': { exitCode: 0, output: '/usr/bin/python3: No module named pytest' },
    'npm test 2>&1 | tail -5': { exitCode: 0, output: '8 passed in 0.01s' } })
  await h.ask('change the parser')
  expect(h.notices()).toEqual([{ version: 1, rule: 'missing-evidence', count: 1, advised: true }])
  expect(h.adapter.requests).toHaveLength(5)
})

it('counts a successful progress tool, such as a search, as progress', async () => {
  const h = await setup([call('r1', 'read'), call('s1', 'search'), call('r2', 'read'), call('r3', 'read'), textResponse('found')],
    { stalledSteps: 3 })
  await h.ask('research it')
  expect(h.notices()).toEqual([])
})

it('accepts six parallel information reads without a stall notice or extra model turn', async () => {
  const reads = Array.from({ length: 6 }, (_unused, index) =>
    call(`read-${String(index)}`, 'read').filter(chunk => chunk.type !== 'finish')
      .map(chunk => 'index' in chunk ? { ...chunk, index } : chunk)).flat()
  const h = await setup([reads, textResponse('reconciled')], { progressTools: ['search', 'read'] })
  await h.ask('Read six sources in parallel and reconcile the amounts without modifying files.')
  expect(h.notices()).toEqual([])
  expect(h.adapter.requests).toHaveLength(2)
  expect(h.adapter.requests.flatMap(h.advised)).toEqual([])
})

it('asks for verification once after changes, and accepts a passing check as evidence', async () => {
  const h = await setup([call('e1', 'edit'), textResponse('done'), bash('v1', 'pnpm test'), textResponse('verified'),
    call('e2', 'edit'), textResponse('done'), textResponse('cannot verify')])
  await h.ask('change the parser')
  expect(h.notices()).toEqual([{ version: 1, rule: 'missing-evidence', count: 1, advised: true }])
  expect(h.advised(h.adapter.requests[2])).toEqual([supervisionAdvice('missing-evidence', undefined, 1)])
  expect(h.adapter.requests).toHaveLength(4)
  await h.ask('change it again')
  expect(h.notices()).toHaveLength(2)
  expect(h.adapter.requests).toHaveLength(7)
  // A new turn clears the previous turn's findings from the view before its own finding arrives.
  expect(h.ctx.sessionProjections.stateOf(h.agent.session, 'system3Runtime')?.notices).toEqual([
    { rule: 'missing-evidence', subject: null, count: 1, advised: true }])
})

it('records without advising in observe mode, counts stalled tool calls, and ignores failed changes', async () => {
  const h = await setup([call('r1', 'read'), call('d1', 'delegate', true), call('e1', 'edit'), textResponse('done')],
    { mode: 'observe', stalledSteps: 2, failedAttempts: 5 })
  await h.ask('look around')
  expect(h.notices()).toEqual([
    { version: 1, rule: 'no-progress', count: 2, advised: false },
    { version: 1, rule: 'missing-evidence', count: 1, advised: false },
  ])
  expect(h.adapter.requests.flatMap(h.advised)).toEqual([])
  expect(h.adapter.requests).toHaveLength(4)
})

it('treats a successful delegation as a change and a new person message as a fresh start', async () => {
  const h = await setup([call('d1', 'delegate'), bash('v1', 'npm test'), textResponse('done'),
    call('f1', 'read', true), textResponse('first'), call('f2', 'read', true), textResponse('second')])
  await h.ask('delegate it')
  await h.ask('one')
  await h.ask('two')
  expect(h.notices()).toEqual([])
})

it('reads exit codes only from object results with a numeric code, and fails a rejected shell call', async () => {
  const h = await setup([call('l1', 'list'), call('p1', 'probe'), call('r1', 'read'), call('r2', 'read', true), textResponse('done'), textResponse('hello')],
    { shellTools: ['bash', 'list', 'probe', 'read'], stalledSteps: 4, failedAttempts: 1 })
  await h.ask('inspect')
  await h.ask('just answer')
  expect(h.notices()).toEqual([
    { version: 1, rule: 'failed-attempts', count: 1, advised: true },
    { version: 1, rule: 'no-progress', count: 4, advised: true },
  ])
  h.ctx.emit('subagent/activity', { runId: 'unscoped' as never, provider: 'codex', id: SessionId('x'), kind: 'command', phase: 'completed', outcome: 'failed' })
  expect(h.notices()).toHaveLength(2)
})

/** A minimal top-level execution for listener-level edge cases. */
function exec(agent: Agent | undefined, parent?: string): ToolExecution {
  return { name: 'read', agent, ...parent === undefined ? {} : { parent } } as never
}
const failure: ToolExecutionResult = { content: [], isError: true, error: { message: 'boom' } } as never

it('skips executions without an Agent or with a parent, and keeps a downstream block with its advice', async () => {
  const h = await setup([], { repeatedError: 1 })
  const next = () => Promise.resolve({ kind: 'block' as const, feedback: [{ type: 'text' as const, text: 'denied' }] })
  expect(await h.ctx.waterfall('tools/post-execute', exec(undefined), failure, next)).toEqual(await next())
  expect(await h.ctx.waterfall('tools/post-execute', exec(h.agent, 'outer'), failure, next)).toEqual(await next())
  const decision = await h.ctx.waterfall('tools/post-execute', exec(h.agent), failure, next)
  expect(decision).toMatchObject({ kind: 'block', feedback: [{ type: 'text', text: 'denied' }] })
  expect(decision.additionalContexts?.map(message => message.source)).toEqual([{ kind: 'system3-supervision', rule: 'repeated-error' }])
  expect(h.notices()).toEqual([{ version: 1, rule: 'repeated-error', subject: 'read', count: 1, advised: true }])
})

it('records repeated command failures inside a delegated run once', async () => {
  const h = await setup([])
  const settled = Promise.withResolvers<SubagentResult>()
  let report: ResolvedSubagentStartRequest['reportActivity'] = () => {}
  h.ctx.subagents.registerProvider({
    name: 'codex',
    capabilities: { agentOptions: false, outputSchema: false, depthLimit: false, toolFilter: false, persona: false },
    inheritsParentContext: false,
    start(request) {
      report = request.reportActivity
      return Promise.resolve({ id: SessionId('codex-child'), localAgent: undefined, result: settled.promise, async dispose() {} })
    },
  })
  const run = await h.ctx.subagents.start('codex', { prompt: [{ type: 'text', text: 'task' }], parent: h.agent, signal: new AbortController().signal })
  report({ kind: 'command', phase: 'completed' })
  for (let index = 0; index < 3; index++) report({ kind: 'command', phase: 'completed', outcome: 'failed' })
  expect(h.notices()).toEqual([{ version: 1, rule: 'delegate-failures', subject: 'codex', count: 2, advised: false }])
  settled.resolve({ output: [], stopReason: 'completed' })
  await run.result
})

it('rejects invalid thresholds and patterns at load', async () => {
  const ctx = new Context()
  contexts.push(ctx)
  expect(() => { installSystem3ProcessSupervision(ctx, { ...CONFIG, stalledSteps: 0 }) }).toThrow('processSupervision stalledSteps must be a positive integer')
  expect(() => { installSystem3ProcessSupervision(ctx, { ...CONFIG, verifyPattern: '(' }) }).toThrow('processSupervision verifyPattern is not a valid regular expression: (')
  expect(() => { installSystem3ProcessSupervision(ctx, { ...CONFIG, failurePattern: '[' }) }).toThrow('processSupervision failurePattern is not a valid regular expression: [')
})

it('words each advice for the main model', () => {
  expect(supervisionAdvice('no-progress', undefined, 6)).toBe('[System3 过程监督] 最近 6 次工具调用没有成功的修改、委派、验证或信息读取。请重新评估方法、换一种策略，或向用户说明卡在哪里。')
  expect(supervisionAdvice('repeated-error', undefined, 2)).toContain('`` 已经第 2 次')
})
