/** Rule-driven local checkpoint commits for Agent turns, using the model's own shell tool. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'

/** Host-configured cadence and bound for automatic local checkpoint commits. */
export interface AutoCommitConfig {
  /** Minimum inference steps between checkpoint attempts, also reset by a manual commit. */
  readonly intervalSteps: number
  /** Per-command timeout in milliseconds for checkpoint Git commands. */
  readonly timeoutMs: number
}

interface CommitState {
  ticks: number
  lastAttemptTick: number
  busy: boolean
}

const identityFlags = ['-c', 'user.name=APUS', '-c', 'user.email=checkpoint@localhost']
const identityMissing = /Author identity unknown|Please tell me who you are|unable to auto-detect email/u
/** Direct `git commit` at the start of a command line, not an echo or a script string. */
const manualCommit = /^\s*git(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))?\s+commit(?:\s|$)/u

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function exitCode(result: Readonly<ToolExecutionResult>): number | null {
  const value = result.value
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const code = (value as { exitCode?: unknown }).exitCode
  return typeof code === 'number' ? code : null
}

function textOf(result: Readonly<ToolExecutionResult>): string {
  const value = result.value
  if (typeof value === 'object' && value !== null && 'output' in value && typeof (value as { output?: unknown }).output === 'string') {
    return (value as { output: string }).output
  }
  const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  return text.replace(/\n?(?:exit \d+|\[exit code: \d+\])\s*$/u, '')
}

/**
 * Create a checkpoint committer owned by the plugin lifetime.
 * @param ctx - Plugin context used to reach tools and the logger.
 * @param config - Validated cadence and timeout settings.
 * @param shellTool - Model shell tool name (for example `bash`) through which commands run.
 * @param report - Callback persisting a supervision notice for an automatic commit or failure.
 * @returns The committer hooks.
 */
export function createAutoCommitter(ctx: Context, config: AutoCommitConfig, shellTool: string,
  report: (agent: Agent, subject: string) => void) {
  if (!Number.isSafeInteger(config.intervalSteps) || config.intervalSteps < 1
    || !Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1) {
    throw new Error('processSupervision autoCommit requires positive integer intervalSteps and timeoutMs')
  }
  const states = new WeakMap<Agent, CommitState>()
  const internalCalls = new Set<string>()
  let counter = 0

  const stateOf = (agent: Agent): CommitState => {
    let state = states.get(agent)
    if (state === undefined) {
      state = { ticks: 0, lastAttemptTick: 0, busy: false }
      states.set(agent, state)
    }
    return state
  }

  const run = async (agent: Agent, args: readonly string[]): Promise<{ code: number | null; text: string }> => {
    const cwd = agent.session.header.cwd
    const quoted = args.map(arg => /^[A-Za-z0-9_.=-]+$/.test(arg) || arg === '-c' ? arg : shellQuote(arg)).join(' ')
    const command = `git${cwd === undefined ? '' : ` -C ${shellQuote(cwd)}`} ${quoted}`
    const callId = ToolCallId(`system3-auto-commit-${String(++counter)}`)
    internalCalls.add(callId)
    try {
      const result = await ctx.tools.execute({
        agent, name: shellTool, arguments: { command, description: 'Save a local checkpoint commit' },
        callId, signal: AbortSignal.timeout(config.timeoutMs),
      })
      return { code: exitCode(result), text: textOf(result) }
    } catch (error: unknown) {
      ctx.logger.info(`System3 auto-commit command did not complete: ${error instanceof Error ? error.message : String(error)}`)
      return { code: null, text: '' }
    } finally {
      internalCalls.delete(callId)
    }
  }

  const attemptCommit = async (agent: Agent): Promise<{ ok: boolean; detail: string }> => {
    const staged = await run(agent, ['add', '-A'])
    if (staged.code !== 0) return { ok: false, detail: 'git add failed' }
    const message = 'chore: local checkpoint (automatic)'
    const first = await run(agent, ['commit', '-m', message])
    if (first.code === 0) return { ok: true, detail: first.text.trim().split('\n')[0]?.slice(0, 120) ?? '' }
    if (identityMissing.test(first.text)) {
      const retry = await run(agent, [...identityFlags, 'commit', '-m', message])
      if (retry.code === 0) return { ok: true, detail: retry.text.trim().split('\n')[0]?.slice(0, 120) ?? '' }
      return { ok: false, detail: retry.text.trim().slice(0, 160) }
    }
    return { ok: false, detail: first.text.trim().slice(0, 160) }
  }

  const commitIfDirty = async (agent: Agent): Promise<UserMessage | undefined> => {
    const state = stateOf(agent)
    if (state.busy) return undefined
    state.busy = true
    try {
      const status = await run(agent, ['status', '--porcelain'])
      // Non-Git directories and unstarted repositories do not block the Agent.
      if (status.code !== 0) {
        state.lastAttemptTick = state.ticks
        return undefined
      }
      if (!status.text.trim()) return undefined
      const outcome = await attemptCommit(agent)
      state.lastAttemptTick = state.ticks
      if (!outcome.ok) {
        ctx.logger.info(`System3 auto-commit skipped: ${outcome.detail}`)
        report(agent, 'auto-commit-failed')
        return undefined
      }
      report(agent, 'auto-commit')
      return createUserMessage({
        source: { kind: 'system3-supervision', rule: 'missing-evidence' },
        content: [{ type: 'text', text: `[System3 过程监督] 宿主已按规则自动创建一次本地阶段性提交（${outcome.detail}），未推送远端。请基于当前工作区继续实现和验证；收尾前核对任务交付要求。` }],
      })
    } finally {
      state.busy = false
    }
  }

  return {
    /** True when this tool execution belongs to the committer itself, not the model. */
    isInternal(exec: ToolExecution): boolean {
      return internalCalls.has(String(exec.callId))
    },
    /** Record a successful direct model commit so the next checkpoint waits a full interval. */
    noteManualCommit(exec: ToolExecution, result: Readonly<ToolExecutionResult>): void {
      if (exec.agent === undefined || exec.name !== shellTool) return
      const command = (exec.arguments as { command?: unknown } | null)?.command
      if (typeof command === 'string' && manualCommit.test(command) && !/[;&|\n]/u.test(command.trim())
        && !result.isError && exitCode(result) === 0) stateOf(exec.agent).lastAttemptTick = stateOf(exec.agent).ticks
    },
    /** Commit dirty work once `intervalSteps` model steps have passed without a checkpoint. */
    async onStep(agent: Agent): Promise<UserMessage | undefined> {
      const state = stateOf(agent)
      state.ticks += 1
      if (state.ticks - state.lastAttemptTick < config.intervalSteps) return undefined
      return commitIfDirty(agent)
    },
    /** Best-effort checkpoint before a turn stops. Never starts another model turn by itself. */
    async onTurnStopping(agent: Agent): Promise<void> {
      const state = stateOf(agent)
      if (state.busy) return
      state.busy = true
      try {
        const status = await run(agent, ['status', '--porcelain'])
        if (status.code !== 0 || !status.text.trim()) return
        const outcome = await attemptCommit(agent)
        if (outcome.ok) report(agent, 'auto-commit')
      } finally {
        state.busy = false
      }
    },
  }
}
