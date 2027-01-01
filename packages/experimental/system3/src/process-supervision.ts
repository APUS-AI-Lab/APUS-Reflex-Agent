/** Deterministic process supervision: stall rules and acceptance-evidence checks over the live agent loop. */
import { createHash } from 'node:crypto'
import { symbols, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, isAgentLoopRequest, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { SubagentActivityInfo, SubagentRunEndInfo } from '@deepseek-ai/dsh-subagent'
import { delegatingAgent } from './delegation-progress.ts'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createAutoCommitter, type AutoCommitConfig } from './stage-commit.ts'

/** Thresholds and tool classes the supervision rules use; deployment-owned. */
export interface System3ProcessSupervisionConfig {
  /** `observe` records notices only; `advise` also tells the main model what to do next. */
  readonly mode: 'observe' | 'advise'
  /** Optional dedicated evaluation budget and time to reserve for checks and delivery. */
  readonly longTask?: false | {
    /** Total elapsed milliseconds allowed for the unattended task. */
    readonly budgetMs: number
    /** Milliseconds reserved for final checks and delivery within the task budget. */
    readonly reserveMs: number
  }
  /** Occurrences of the same tool failure in one turn that raise `repeated-error`. */
  readonly repeatedError: number
  /** Failed tool calls in one turn that raise `failed-attempts`. */
  readonly failedAttempts: number
  /** Consecutive calls without an edit, delegation, new check result or successful progress tool that raise `no-progress`. */
  readonly stalledSteps: number
  /** Failed commands inside one delegated run that raise `delegate-failures`. */
  readonly delegateFailures: number
  /** Tools whose successful call changes files. */
  readonly editTools: readonly string[]
  /** Successful handoffs count as progress, not proof that files changed. */
  readonly delegationTools: readonly string[]
  /** Shell tools whose command text and exit code are inspected. */
  readonly shellTools: readonly string[]
  /** Information tools, such as web search, whose successful call counts as progress. */
  readonly progressTools: readonly string[]
  /** Automatic local checkpoint commits on a step cadence. Disabled by default; never pushes. */
  readonly autoCommit?: false | AutoCommitConfig | undefined
  /** Case-insensitive candidate command pattern. A build alone cannot confirm behavior. */
  readonly verifyPattern: string
  /** Regular expression for failure output; a command list or pipeline that exits 0 with matching output counts as failed. */
  readonly failurePattern: string
}

/** Which rule a notice reports. */
export type System3ProcessRule = 'repeated-error' | 'failed-attempts' | 'no-progress' | 'missing-evidence' | 'delegate-failures'

/** One supervision finding recorded in the Session of the supervised Agent. */
export interface System3ProcessNotice {
  readonly version: 1
  readonly rule: System3ProcessRule
  /** Tool or delegate provider the finding concerns, when one applies. */
  readonly subject?: string
  /** The count that reached the threshold. */
  readonly count: number
  /** Whether the main model was told what to do next. */
  readonly advised: boolean
}

/** Model-visible advice attributed to System3 process supervision. */
export interface System3SupervisionSource {
  readonly kind: 'system3-supervision'
  readonly rule: System3ProcessRule
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** A process supervision rule fired for this Session's Agent; not model-visible by itself. */
    'system3/process-notice': System3ProcessNotice
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Advice System3 process supervision gave the main model after a rule fired.
     * Readers preserve the content without this producer.
     * @persistenceAttribution
     */
    'system3-supervision': System3SupervisionSource
  }
}

/** A command list or pipeline (`;`, `&&`, `||`, `|`) reports only the exit code of its last command. */
const COMPOUND = /;|&&|\|/u
/** A direct or final semicolon-separated grep/rg command; conditional searches may not have executed. */
const FINAL_SEARCH = /(?:^|;)\s*(?:grep|rg)\b(?:(?!&&|\|\|)[^;])*$/u
const CONDITIONAL_READ = /^(?:grep|rg|sed)\b[^;]*$/u

/** Recognize a final search, including && chains made solely of searches and source views. */
function isSearchCommand(command: string): boolean {
  if (FINAL_SEARCH.test(command)) return true
  const parts = command.split('&&').map(part => part.trim())
  const last = parts.at(-1) ?? ''
  return parts.length > 1
    && parts.slice(0, -1).every(part => CONDITIONAL_READ.test(part) && !part.includes('||'))
    && /^(?:grep|rg)\b/u.test(last) && !last.includes('||') && !last.includes(';')
}

// Recognize only ordinary read commands. Unrecognized shell operations invalidate earlier evidence.
function readOnlyShell(command: string): boolean {
  // This is only a supervision hint, never a permission decision. Unknown syntax resets the comparison.
  if (/[`$\n]|\\\n/u.test(command)) return false
  const plain = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/gu, 'quoted')
  if (/['"<>\\()]|\|\||(^|[^&])&([^&]|$)/u.test(plain)) return false
  const parts = plain.split(/&&|;|\|/u).map(s => s.trim())
  return parts.every((part, index) => {
    if (index < parts.length - 1 && /^cd\s+\S+$/u.test(part)) return true
    if (/\s--(?:pre|output|ext-diff|textconv)(?:=|\s|$)/u.test(part)) return false
    if (/^sed\s+-n\s+/u.test(part)) return !/\s-(?:-[^\s]*in-place|\w*i)/u.test(part)
    return /^(?:cat|head|tail|rg|grep|ls|wc|pwd|nl|cut|git\s+(?:status|diff|log|show))(?:\s|$)/u.test(part)
  })
}

function readKey(exec: ToolExecution, shell: boolean): string {
  const args = exec.arguments
  const identity = shell && args && typeof args === 'object' && !Array.isArray(args)
    ? Object.entries(args).filter(([name]) => name !== 'description').sort(([a], [b]) => a.localeCompare(b))
    : args
  return createHash('sha256').update(JSON.stringify([exec.name, identity])).digest('hex')
}

type LookupObserver = (name: string, result: Pick<ToolExecutionResult, 'content' | 'isError'>) => boolean
interface LookupSource {
  readonly [symbols.original]?: LookupSource
  createLookupObserver?(): LookupObserver
}

interface TurnState {
  lookup?: { owner: LookupSource; observe: LookupObserver }
  readonly reads: Map<string, { digest: string; step: number; count: number }>
  step: number
  readSteps: number
  progressStep: number
  remindedAt: number | undefined
  lastReadStep?: number
  readonly failures: Map<string, { count: number; operation: string }>
  failed: number
  streak: number
  modified: boolean
  /** Passing one command cannot close a different failed check in the same workspace. */
  readonly pendingChecks: Set<string>
  /** Most recent execution result for each check since the last observed change. */
  readonly checkResults: Map<string, string>
  readonly observations: Map<string, string>
  checked: boolean
  nudged: boolean
  readonly fired: Set<string>
}

/**
 * Render the advice the main model receives when a rule fires.
 * @param rule - The rule that fired.
 * @param subject - The tool the finding concerns, when one applies.
 * @param count - The count that reached the threshold.
 * @returns Model-visible advice text.
 */
export function supervisionAdvice(rule: Exclude<System3ProcessRule, 'delegate-failures'>, subject: string | undefined, count: number): string {
  switch (rule) {
    case 'repeated-error':
      return `[System3 过程监督] \`${subject ?? ''}\` 已经第 ${String(count)} 次以同样的错误失败。不要再原样重试：先分析原因换一种做法，或向用户说明情况并请求确认。`
    case 'failed-attempts':
      return `[System3 过程监督] 本轮已有 ${String(count)} 次工具调用失败。请暂停重试，向用户简要说明遇到的问题，并请用户确认下一步。`
    case 'no-progress':
      return `[System3 过程监督] 最近 ${String(count)} 次工具调用没有成功的修改、委派、验证或信息读取。请重新评估方法、换一种策略，或向用户说明卡在哪里。`
    case 'missing-evidence':
      return '[System3 过程监督] 本轮观察到文件变化，但尚未确认相关行为已通过验证。请核对实际差异和测试结果；构建成功不能代替行为验证。若无法验证，请说明限制。'
  }
}

function evaluationAdvice(rule: 'repeated-error' | 'failed-attempts' | 'no-progress', subject: string | undefined, count: number): string {
  switch (rule) {
    case 'repeated-error':
      return `[System3 过程监督] \`${subject ?? ''}\` 已出现 ${String(count)} 次相同错误。先查明原因，不要原样重试。在授权范围内换一种做法。`
    case 'failed-attempts':
      return `[System3 过程监督] 已有 ${String(count)} 次工具调用失败。保留已完成的工作，检查错误，在现有权限和预算内换一种方法继续。`
        + '结束前核对交付要求并验证结果。无人提供确认；需要额外授权时停止相关操作，说明阻塞，不得绕过限制。'
    case 'no-progress':
      if (subject === 'review-progress') return `[System3 过程监督] 已有 ${String(count)} 个推理步骤没有确认新的修改或验证结果。复用已查明的事实，选择一个尚未满足的要求，先做最小实现或验证。仍需调查时只补能改变决定的证据。`
      if (subject === 'repeated-read') return `[System3 过程监督] 已有 ${String(count)} 个步骤得到相同的查阅结果。复用已有证据，找出尚未满足的要求，改用能推进实施或验证的操作。`
      return `[System3 过程监督] 最近 ${String(count)} 次工具调用没有可确认的进展。核对已有结果与未完成的要求，改用能验证下一步的方法。`
  }
}

/** The shell exit code a successful result reports, when the result carries one. */
function exitCodeOf(result: Readonly<ToolExecutionResult>): number | null {
  const value = result.isError ? undefined : result.value
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const code = value.exitCode
  return typeof code === 'number' ? code : null
}

/** First line of a result's text with digits folded, so retries of one failure share a key. */
function failureDigest(result: Readonly<ToolExecutionResult>): string {
  const text = result.content.find(block => block.type === 'text')
  const line = text?.type === 'text' ? text.text.trim().replace(/\n[\s\S]*/u, '') : ''
  return line.slice(0, 120).replace(/\d+/g, '#')
}

/** Compare only full stdout from the same direct inspection. A dirty baseline says nothing about this turn. */
function workspaceChanged(state: TurnState, exec: ToolExecution, result: Readonly<ToolExecutionResult>): boolean {
  if (!/^git\s+(?:diff(?:\s+(?:--cached|--staged|HEAD))?|status\s+--porcelain(?:=v1)?)$/u.test(commandOf(exec).trim())) return false
  const value = result.value
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.timedOut || value.aborted || value.signal || value.stopped) return false
  const stream = value.stdout
  const text = stream && typeof stream === 'object' && !Array.isArray(stream) && !stream.truncated ? stream.text : value.output
  if (typeof text !== 'string') return false
  const key = readKey(exec, true)
  const digest = createHash('sha256').update(text).digest('hex')
  const previous = state.observations.get(key)
  state.observations.set(key, digest)
  return previous !== undefined && previous !== digest && (text.length > 0 || state.modified)
}

function needsCheck(state: TurnState): boolean {
  return state.modified && (!state.checked || state.pendingChecks.size > 0)
}

/** Match the executable, not text that merely names a test or a build. */
function checkTarget(line: string, verify: RegExp): string | undefined {
  if (/[;&|`$<>\n]/u.test(line) || /(?:^|\s)--(?:help|version|collect-only|listTests)(?:\s|$)/u.test(line)) return
  const target = line.replace(/^(?:python[\d.]*\s+-m|npx|pnpm\s+exec)\s+/u, '')
  return verify.exec(target)?.index === 0 ? target : undefined
}

function directCheck(command: string, verify: RegExp): boolean {
  const target = checkTarget(command.trim(), verify)
  return target !== undefined && !/^(?:tsc\b|(?:\S+\s+)(?:run\s+)?(?:build|typecheck)\b)/iu.test(target)
}

/** An acknowledgement, interruption or empty collection supplies no completed check result. */
function completedCheck(result: Readonly<ToolExecutionResult>, output: string): boolean {
  const value = result.value
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || (value.kind !== undefined && value.kind !== 'foreground') || value.timedOut || value.aborted || value.signal || value.stopped) return false
  const emptyRun = /\b(?:no tests? (?:found|ran|collected|to run)|no test files|(?:collected|ran) 0 (?:items?|tests?)|0 tests? passed)\b/iu
  return !emptyRun.test(output)
}

/** Recognize setup before a check for progress only. Never use this relaxed match to clear a pending verification. */
function progressTarget(command: string, verify: RegExp, output: string): boolean {
  const line = command.trim()
    .replace(/^cd[ \t]+(?:--[ \t]+)?(?:[\w./~-]+|'[^'\n]+'|"[^"$`\n]+")[ \t]*&&[ \t]*/u, '')
    .replace(/^(?:[A-Za-z_]\w*=[\w./:+-]+[ \t]+)+/u, '')
  if (checkTarget(line, verify) !== undefined) return true
  // A tail pipeline reports the reader's exit, not the runner's. Require a separate result line.
  if (!/\|[ \t]*tail(?:[ \t]+-(?:n[ \t]*)?\d+)?$/u.test(line)) return false
  const stages = line.slice(0, line.lastIndexOf('|')).trim().replace(/\s+2>&1$/u, '').split(/[;\n]/u)
  const runner = stages.pop()?.trim()
  if (!runner || checkTarget(runner, verify) === undefined
    || !stages.every(stage => readOnlyShell(stage.trim()) || /^git\s+branch\s+--show-current$/u.test(stage.trim()))) return false
  return /^(?:=+\s*)?[1-9]\d* (?:passed|failed|errors?)\b/imu.test(output)
}

function newCheckResult(state: TurnState, exec: ToolExecution, exit: number, output: string, capacity: number): boolean {
  const key = readKey(exec, true)
  // Elapsed time alone does not distinguish two otherwise identical test reports.
  const normalized = output.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|seconds?)\b/giu, '<duration>')
  const digest = createHash('sha256').update(JSON.stringify([exit, normalized])).digest('hex')
  if (state.checkResults.get(key) === digest) return false
  if (!state.checkResults.has(key) && state.checkResults.size >= capacity) {
    const oldest = state.checkResults.keys().next()
    if (!oldest.done) state.checkResults.delete(oldest.value)
  }
  state.checkResults.set(key, digest)
  return true
}

function resultText(result: Readonly<ToolExecutionResult>): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
}

/**
 * The command text of a shell call.
 * @param exec - A tool call whose arguments may carry a `command` string.
 * @returns The command, or an empty string when the arguments carry none.
 */
export function commandOf(exec: ToolExecution): string {
  const args = exec.arguments
  return typeof args === 'object' && args !== null && 'command' in args && typeof args.command === 'string' ? args.command : ''
}

/**
 * Supervise every Agent loop on this context with deterministic rules and record each finding.
 * @param ctx - Plugin context; listeners are disposed with it.
 * @param config - Thresholds, tool classes, and whether to advise the main model.
 */
export function installSystem3ProcessSupervision(ctx: Context, config: System3ProcessSupervisionConfig): void {
  const limits = { repeatedError: config.repeatedError, failedAttempts: config.failedAttempts,
    stalledSteps: config.stalledSteps, delegateFailures: config.delegateFailures }
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`processSupervision ${key} must be a positive integer`)
  }
  const compile = (key: 'verifyPattern' | 'failurePattern', flags: string): RegExp => {
    try {
      return new RegExp(config[key], flags)
    } catch (error) {
      throw new Error(`processSupervision ${key} is not a valid regular expression: ${config[key]}`, { cause: error })
    }
  }
  const timing = config.longTask
  if (timing && (!Number.isSafeInteger(timing.budgetMs) || !Number.isSafeInteger(timing.reserveMs)
    || timing.reserveMs < 1 || timing.budgetMs <= timing.reserveMs)) throw new Error('longTask requires 0 < reserveMs < budgetMs')
  const verify = compile('verifyPattern', 'iu')
  const failure = compile('failurePattern', 'u')
  const advise = config.mode === 'advise'
  const turns = new WeakMap<Agent, TurnState>()
  // Coalesce within the tool batch, then keep a suppression only if its message survived projection.
  const pending = new WeakMap<Agent['session'], Map<string, { state: TurnState; key: string }>>()
  ctx.on('llm/stream', (options, next) => {
    if (isAgentLoopRequest(options) && options.sessionId !== undefined) {
      const session = ctx.get('sessions')?.get(options.sessionId)
      const batch = session && pending.get(session)
      if (session && batch) {
        const visible = new Set(options.messages.map(m => String(m.id)))
        for (const [id, item] of batch) if (!visible.has(id)) item.state.fired.delete(item.key)
        pending.delete(session)
      }
    }
    return next()
  })
  const autoCommit = config.autoCommit ? createAutoCommitter(ctx, config.autoCommit, config.shellTools[0] ?? 'bash',
    (agent, subject) => record(agent, 'missing-evidence', 1, subject, false)) : undefined
  const starts = new WeakMap<Agent['session'], { turn: number; at: number }>()
  if (timing) ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') starts.set(session, { turn: event.data.turn, at: event.time })
    if (event.type === 'turn/end') starts.delete(session)
  })
  const runs = new Map<string, number>()
  const stateOf = (agent: Agent): TurnState => {
    let state = turns.get(agent)
    if (state === undefined) {
      state = { reads: new Map(), step: 0, readSteps: 0, progressStep: 0, remindedAt: undefined, failures: new Map(), failed: 0, streak: 0,
        modified: false, checked: false, pendingChecks: new Set(), checkResults: new Map(),
        observations: new Map(), nudged: false, fired: new Set() }
      turns.set(agent, state)
    }
    return state
  }
  const record = (agent: Agent, rule: System3ProcessRule, count: number, subject?: string, advised = false): void => {
    agent.session.append('system3/process-notice', {
      version: 1, rule, count, advised, ...subject === undefined ? {} : { subject } })
  }
  const unattended = (agent: Agent) => {
    const runs = ctx.get('sessionRunContext') as { of(session: Agent['session']): { triggerKind: string } | undefined } | undefined
    return runs?.of(agent.session)?.triggerKind === 'evaluation'
  }
  const advice = (rule: Exclude<System3ProcessRule, 'delegate-failures'>, subject: string | undefined, count: number,
    evaluation = false): UserMessage => {
    const text = evaluation && rule !== 'missing-evidence'
      ? evaluationAdvice(rule, subject, count) : supervisionAdvice(rule, subject, count)
    return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'system3-supervision', rule } })
  }

  // A long evaluation can span hundreds of steps in one turn. Coalesce parallel results by step.
  const observe = (exec: ToolExecution, result: Readonly<ToolExecutionResult>): UserMessage[] => {
    if (autoCommit?.isInternal(exec)) return []
    autoCommit?.noteManualCommit(exec, result)
    const agent = exec.agent
    if (agent === undefined || exec.parent !== undefined) return []
    const state = stateOf(agent)
    const shell = config.shellTools.includes(exec.name)
    const exit = shell ? exitCodeOf(result) : null
    const command = commandOf(exec)
    // A command list or pipeline can exit 0 after an earlier command failed, so its output must also show no failure.
    const output = shell ? resultText(result) : ''
    const masked = exit === 0 && COMPOUND.test(command) && failure.test(output)
    const searchNoMatch = !result.isError && exit === 1 && isSearchCommand(command.trim())
      && !failure.test(output)
    const failed = !searchNoMatch && (result.isError || (exit !== null && exit !== 0) || masked)
    const found: UserMessage[] = []
    const fire = (rule: Exclude<System3ProcessRule, 'delegate-failures'>, count: number, subject?: string, issue?: string): void => {
      const key = `${rule}:${issue ?? subject ?? ''}`
      const recurring = rule === 'no-progress' && timing && unattended(agent)
      const previous = state.remindedAt
      if (recurring) {
        if (previous !== undefined && state.step - previous < config.stalledSteps) return
        state.remindedAt = state.step
      } else {
        if (state.fired.has(key)) return
        state.fired.add(key)
      }
      record(agent, rule, count, subject, advise)
      if (!advise) return
      if (recurring && previous !== undefined) {
        const action = needsCheck(state)
          ? '先核对实际差异，并运行能验证本次修改的最小测试。'
          : '保留已证实的结论，换一条能直接验证的路径；当前要求受阻时，先完成其余独立要求。'
        found.push(createUserMessage({ source: { kind: 'system3-supervision', rule },
          content: [{ type: 'text', text: `[System3 过程监督] 上次提醒后仍未确认新的修改或验证结果。${action}` }] }))
      } else found.push(advice(rule, subject, count, unattended(agent)))
      const message = found.at(-1)
      if (message && !recurring) {
        const batch = pending.get(agent.session) ?? new Map()
        batch.set(message.id, { state, key })
        pending.set(agent.session, batch)
      }
    }
    if (failed) {
      const kind = result.isError ? result.error.info?.code ?? '' : masked ? 'output' : `exit ${String(exit)}`
      const operation = readKey(exec, shell)
      const key = `${operation}\u0000${kind}\u0000${failureDigest(result)}`
      const repeats = (state.failures.get(key)?.count ?? 0) + 1
      state.failures.set(key, { count: repeats, operation })
      if (repeats >= config.repeatedError) fire('repeated-error', repeats, exec.name, key)
      state.failed += 1
      if (state.failed >= config.failedAttempts) fire('failed-attempts', state.failed)
    } else if (state.failed && unattended(agent)) {
      // Keep the separate per-error history: an unrelated success does not make a repeated failure new.
      state.failed = 0
    }
    const edited = !failed && (config.editTools.includes(exec.name) || (exit === 0 && workspaceChanged(state, exec, result)))
    const delegated = !failed && config.delegationTools.includes(exec.name)
    let gained = false
    if (!failed && ['history_search', 'history_read', 'memory_search', 'reflex_memory'].includes(exec.name)) {
      const owner = ctx.get('continuumMemory') as LookupSource | undefined
      if (owner?.createLookupObserver) {
        const identity = owner[symbols.original] ?? owner
        if (state.lookup?.owner !== identity) state.lookup = { owner: identity, observe: owner.createLookupObserver() }
        gained = state.lookup.observe(exec.name, { isError: result.isError, content: result.content })
      } else delete state.lookup
    }
    const informed = gained || (!failed && config.progressTools.includes(exec.name))
    if (edited) {
      state.modified = true
      state.checked = false
      state.checkResults.clear()
    }
    const check = shell && directCheck(command, verify)
    const finished = exit !== null && (check || progressTarget(command, verify, output)) && completedCheck(result, output)
    const advanced = finished && newCheckResult(state, exec, exit, output, config.stalledSteps * 4)
    const verified = check && !failed && exit === 0 && finished && !failure.test(output)
    if (verified && state.failures.size) {
      const operation = readKey(exec, true)
      for (const [issue, previous] of state.failures) {
        if (previous.operation !== operation) continue
        state.failures.delete(issue)
        state.fired.delete(`repeated-error:${issue}`)
      }
    }
    // A downstream command can mask a failed test, but cannot supply a passing exit status for it.
    const upstream = failed && shell && !check ? command.split(/[|;&]/u, 1)[0]?.trim() : undefined
    if (state.modified && (check || (upstream && directCheck(upstream, verify)))) {
      const args = exec.arguments
      const directory = args && typeof args === 'object' && 'workdir' in args ? args.workdir : undefined
      const key = createHash('sha256').update(JSON.stringify([exec.name, directory, upstream ?? command.trim()])).digest('hex')
      if (verified) {
        state.pendingChecks.delete(key)
        state.checked = true
      } else state.pendingChecks.add(key)
    }
    const review = () => {
      if (!timing || !unattended(agent)) return
      const since = state.step - (state.remindedAt ?? state.progressStep)
      if (since >= 2 * config.stalledSteps) fire('no-progress', since, 'review-progress')
    }
    const progress = edited || delegated || advanced || gained
    if (config.longTask && unattended(agent)) {
      if (progress) {
        state.progressStep = state.step
        state.remindedAt = undefined
      }
      const reading = shell ? readOnlyShell(command) : informed
      if (edited || delegated || !reading) {
        state.reads.clear()
        state.readSteps = 0
        delete state.lastReadStep
      } else if (!failed && (!shell || exit === 0 || searchNoMatch)) {
        if (state.lastReadStep !== state.step) {
          state.readSteps++
          state.lastReadStep = state.step
        }
        const key = readKey(exec, shell)
        const digest = createHash('sha256').update(JSON.stringify([exit, result.content])).digest('hex')
        const prior = state.reads.get(key)
        if (prior && prior.digest !== digest && prior.step !== state.step) {
          // New evidence from the same observation breaks the streak, not the delivery deadline.
          state.progressStep = state.step
          state.remindedAt = undefined
          state.readSteps = 1
        }
        const count = prior?.digest === digest ? prior.count + Number(prior.step !== state.step) : 1
        state.reads.delete(key)
        if (state.reads.size >= config.stalledSteps * 4) {
          const oldest = state.reads.keys().next()
          if (!oldest.done) state.reads.delete(oldest.value)
        }
        state.reads.set(key, { digest, count, step: state.step })
        if (count >= 2 && state.readSteps >= config.stalledSteps) fire('no-progress', count, 'repeated-read')
        state.streak = 0
        review()
        return found
      }
    }
    if (progress || informed) state.streak = 0
    else {
      state.streak += 1
      if (state.streak >= config.stalledSteps) fire('no-progress', state.streak)
    }
    review()
    return found
  }

  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const found = observe(exec, result)
    const downstream = await next()
    if (found.length === 0) return downstream
    const additionalContexts = [...found, ...downstream.additionalContexts ?? []]
    return downstream.kind === 'block'
      ? { kind: 'block', feedback: downstream.feedback, additionalContexts }
      : { ...downstream, additionalContexts }
  })

  // Before the turn closes, changes without a passing verification earn one reminder; the state then resets.
  // Before the turn closes, automatic checkpoint protects edits, then verification gets one reminder.
  ctx.on('agent/turn-stopping', async ({ agent }) => {
    const state = turns.get(agent)
    await autoCommit?.onTurnStopping(agent)
    if (state === undefined) return
    if (needsCheck(state) && !state.nudged) {
      state.nudged = true
      record(agent, 'missing-evidence', 1, undefined, advise)
      if (advise) { agent.steer(advice('missing-evidence', undefined, 1)); return }
    }
    turns.delete(agent)
  })

  ctx.on('agent/pre-step', async ({ agent, messages, step, turn }, next) => {
    if (messages.some(message => message.source.kind === 'user')) turns.delete(agent)
    const decision = await next()
    if (decision.kind === 'reject') return decision
    let extra: UserMessage[] = []
    if (timing && unattended(agent)) {
      const state = stateOf(agent)
      state.step = step
      const start = starts.get(agent.session)
      if (start?.turn === turn) {
        const left = timing.budgetMs - (Date.now() - start.at)
        const final = left <= timing.reserveMs / 3
        const subject = left > timing.reserveMs ? undefined : final ? 'delivery-final' : 'delivery-check'
        if (subject && !state.fired.has(subject)) {
          state.fired.add(subject)
          record(agent, 'missing-evidence', 1, subject, advise)
          if (advise) {
            const estimate = left > 0 ? `剩余约 ${String(Math.ceil(left / 60000))} 分钟` : '预计已到时限'
            const action = final ? '立即核对任务要求的交付成果，完成必要验证后结束。' : '停止非必要调查，优先完成核心修改和验证，预留收尾时间。'
            extra.push(createUserMessage({ content: [{ type: 'text', text: `[System3 过程监督] ${estimate}。${action}不得超越原有权限和时限。` }],
              source: { kind: 'system3-supervision', rule: 'missing-evidence' } }))
          }
        }
      }
    }
    if (autoCommit) {
      const note = await autoCommit.onStep(agent)
      if (note !== undefined) extra = [...extra, note]
    }
    return extra.length ? { ...decision, messages: [...decision.messages, ...extra] } : decision
  })

  ctx.on('subagent/activity', function (info: SubagentActivityInfo) {
    if (info.outcome !== 'failed') return
    const agent = delegatingAgent(this)
    if (agent === undefined) return
    const count = (runs.get(info.runId) ?? 0) + 1
    runs.set(info.runId, count)
    if (count === config.delegateFailures) record(agent, 'delegate-failures', count, info.provider)
  })
  ctx.on('subagent/end', (info: SubagentRunEndInfo) => { runs.delete(info.runId) })
  ctx.effect(() => () => { runs.clear() }, 'system3.processSupervision()')
}
