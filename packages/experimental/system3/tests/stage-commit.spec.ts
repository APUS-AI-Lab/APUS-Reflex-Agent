import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { afterEach, expect, it } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { installSystem3ProcessSupervision, type System3ProcessSupervisionConfig } from '../src/process-supervision.ts'
import { system3RuntimeProjection } from '../src/runtime-projection.ts'

const contexts: Context[] = []
afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.fiber.dispose() })

const config: System3ProcessSupervisionConfig = {
  mode: 'advise', repeatedError: 2, failedAttempts: 3, stalledSteps: 20, delegateFailures: 2,
  editTools: ['edit'], delegationTools: [], shellTools: ['bash'], progressTools: [],
  verifyPattern: '\\btrue\\b', failurePattern: '\\[exit code: [1-9]',
  autoCommit: { intervalSteps: 2, timeoutMs: 8000 },
}

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

it('creates real local checkpoint commits through the shell tool without touching remotes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'apus-stage-commit-'))
  try {
    git(root, ['init', '-q'])
    git(root, ['-c', 'user.name=Tester', '-c', 'user.email=t@example.test', 'commit', '--allow-empty', '-q', '-m', 'init'])
    // Remove local identity so the checkpoint must use its one-command fallback.
    writeFileSync(join(root, '.git/config'), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n')
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.sessionProjections.register(system3RuntimeProjection)
    installSystem3ProcessSupervision(ctx, config)
    ctx.tools.register(defineTool({
      name: 'bash', description: 'Run a shell command.', parameters: { command: { type: 'string', required: true } },
      output: { schema: { type: 'object', properties: { exitCode: { type: 'integer', required: true }, output: { type: 'string', required: true } }, additionalProperties: false },
        render: (_args, value) => [{ type: 'text', text: value.output }] },
      async execute(args) {
        const { spawnSync } = await import('node:child_process')
        const r = spawnSync('/bin/sh', ['-c', args.command], { cwd: root, encoding: 'utf8' })
        return { exitCode: r.status ?? 1, output: `${r.stdout ?? ''}${r.stderr ?? ''}` }
      },
    }))
    const adapter = new MockAdapter([
      toolCallResponse('a', 'bash', { command: "printf 'one\\n' >> notes.txt" }),
      toolCallResponse('b', 'bash', { command: "printf 'two\\n' >> notes.txt" }),
      toolCallResponse('c', 'bash', { command: "printf 'three\\n' >> notes.txt" }),
      textResponse('finished'),
    ])
    ctx.llm.registerAdapter(['mock'], adapter)
    const agent = await ctx.agentLoop.create(SessionId('real-git-checkpoint'), { provider: 'mock', model: 'mock' }, { cwd: root })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Append notes.' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(git(root, ['status', '--porcelain'])).toBe('')
    const subjects = git(root, ['log', '--format=%s']).split('\n')
    expect(subjects[0]).toContain('local checkpoint')
    expect(subjects).toHaveLength(3)
    expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toBe('one\ntwo\nthree\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
