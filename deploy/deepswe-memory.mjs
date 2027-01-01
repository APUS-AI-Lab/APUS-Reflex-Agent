/** Compose the standalone long-task SDK overlay without copying a Web runtime or its storage paths. */
import { throws } from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual, parseEnv } from 'node:util'
import { pathToFileURL } from 'node:url'
import { dump, load } from 'js-yaml'
import { entryListSchema } from '../vendor/include/lib/index.js'
import { interpolate } from '../vendor/loader/lib/index.js'

const schema = entryListSchema
const read = name => readFileSync(new URL(name, import.meta.url), 'utf8')
const preset = { ...parseEnv(read('long-task.env.example')), ...parseEnv(read('long-task-progress.env.example')) }

function plugin(rows, id) {
  const matches = rows.filter(row => row.id === id)
  if (matches.length !== 1 || !matches[0].config || matches[0].disabled === true) throw new Error(`配置中的插件缺失、停用或重复：${id}`)
  return matches[0].config
}

/** Only host configuration supplies timing. A task description is never a grant or a clock. */
function timing(env) {
  const budgetMs = Number(env.SYSTEM3_LONG_TASK_BUDGET_MS ?? preset.SYSTEM3_LONG_TASK_BUDGET_MS)
  const reserveMs = Number(env.SYSTEM3_LONG_TASK_RESERVE_MS ?? preset.SYSTEM3_LONG_TASK_RESERVE_MS)
  if (!Number.isSafeInteger(budgetMs) || !Number.isSafeInteger(reserveMs) || reserveMs <= 0 || reserveMs >= budgetMs) {
    throw new Error('长任务配置要求交付预留时间大于零且小于作答时限。')
  }
  return { budgetMs, reserveMs }
}

/** @returns Config-only overrides for the isolated SDK, including its delivery supervisor. */
export function longTaskRows(env = {}) {
  const rows = load(read('longmemeval-v7.patch.yml'), { schema })
  if (rows.length !== 4 || rows.some(row => Object.keys(row).some(key => !['id', 'config'].includes(key)))) {
    throw new Error('长任务覆盖层只能按插件 ID 设置配置')
  }
  const jev = plugin(rows, 'jev')
  const memory = plugin(rows, 'continuum-memory')
  const selector = plugin(rows, 'continuum-jev')
  plugin(rows, 'continuum-normalization')
  jev.timeoutMs = interpolate({ process: { env: preset } }, { timeoutMs: jev.timeoutMs }).timeoutMs
  jev.maxConcurrentRequests = { __jsExpr: 'Math.min(8, Number(process.env.JEV_MAX_CONCURRENT_REQUESTS ?? 8))' }
  jev.maxConcurrentPerSession = { __jsExpr: 'Math.min(8, Number(process.env.JEV_MAX_CONCURRENT_PER_SESSION ?? 8), Number(process.env.JEV_MAX_CONCURRENT_REQUESTS ?? 8))' }
  delete selector.recallPacing
  Object.assign(selector, { recallClock: 'per-recall', maxRecallQuestions: 1024, recallTimeoutMs: 60000 })
  selector.workDecision.maxWaitMs = Number(preset.CONTINUUM_JEV_WORK_MAX_WAIT_MS)
  memory.maxPostingRows = Number(preset.CONTINUUM_MEMORY_MAX_POSTING_ROWS)
  memory.evidenceUse = true
  memory.workContext.longTaskEvidence = true
  memory.workContext.turnMemory = { mode: 'active', root: '/sdk-state/work-journal', recentTurnCount: 5,
    matchTasks: true, revisitAfterSteps: 5, summary: { maxCalls: 'unlimited', maxTokens: 1024, timeoutMs: 60000 } }
  const sdk = load(read('evaluation.patch.yml'), { schema }).flatMap(row => row.insert ?? [])
  const supervisor = plugin(sdk, 'system3')
  supervisor.processSupervision.longTask = timing(env)
  supervisor.processSupervision.autoCommit = { intervalSteps: 12, timeoutMs: 15000 }
  return [...rows, { id: 'system3', config: supervisor }]
}

/** Check the final SDK dump structurally, without evaluating expressions from stdin.
 * @param rows - Parsed entries from the SDK's complete patch list.
 * @param env - Environment of the worker that will consume this profile.
 */
export function verify(rows, env) {
  if (env.APUS_LONG_TASK !== '1' || env.CONTINUUM_MEMORY_ENABLED !== 'true'
    || env.CONTINUUM_JEV_MODE !== 'active' || env.CONTINUUM_MEMORY_MODE !== 'active'
    || !env.CONTINUUM_MEMORY_USER_PARTITION?.trim() || env.CONTINUUM_MEMORY_INDEX_PATH !== '/sdk-state/index/records.sqlite') {
    throw new Error('请核对长任务开关、独立分区与索引路径配置')
  }
  const sdk = load(read('evaluation.patch.yml'), { schema }).flatMap(row => row.insert ?? [])
  for (const { id, config } of longTaskRows(env)) {
    const actual = plugin(rows, id)
    const match = rows.find(row => row.id === id)
    const name = sdk.find(row => row.id === id)?.name
    if (!name || (match.name !== name && match.name !== pathToFileURL(name).href) || (match.disabled !== undefined && match.disabled !== false)) {
      throw new Error(`最终配置未启用指定插件：${id}`)
    }
    if (!isDeepStrictEqual(actual, config)) throw new Error(`最终配置与长任务覆盖层不符：${id}`)
  }
}

// Only import the two fixed SDK modules. Never use a path or evaluate an expression from the dump.
async function verifyInstalled() {
  const { default: Memory } = await import('/workspace/packages/context/continuum/lib/index.js')
  const { default: Selector } = await import('/workspace/packages/experimental/continuum-jev/lib/index.js')
  const { default: System3 } = await import('/workspace/packages/experimental/system3/lib/index.js')
  const rows = longTaskRows(process.env)
  const settings = id => interpolate({ process: { env: process.env } }, plugin(rows, id))
  const supervisor = settings('system3')
  const memory = settings('continuum-memory')
  const selector = settings('continuum-jev')
  // Schemas can preserve unknown properties. A supported option must also reject an invalid value.
  const invalid = (plugin, config, change) => {
    const candidate = structuredClone(config)
    change(candidate)
    throws(() => plugin.Config(candidate))
  }
  invalid(System3, supervisor, c => { c.processSupervision.autoCommit.intervalSteps = 0 })
  const supervision = System3.Config(supervisor).processSupervision
  if (supervision?.mode !== 'advise' || !isDeepStrictEqual(supervision.longTask, timing(process.env))
    || !isDeepStrictEqual(supervision.autoCommit, { intervalSteps: 12, timeoutMs: 15000 })) {
    throw new Error('运行包未启用长任务交付监督。')
  }
  invalid(Memory, memory, c => { c.workContext.turnMemory.summary.maxCalls = 0 })
  invalid(Memory, memory, c => { c.workContext.turnMemory.revisitAfterSteps = 0 })
  invalid(Selector, selector, c => { c.recallClock = 'invalid' })
  invalid(Selector, selector, c => { c.maxRecallQuestions = 0 })
  const resolved = Memory.Config(memory)
  const active = Selector.Config(selector)
  if (resolved.historyRetainTokens !== undefined || resolved.workContext?.historyRetainRange !== undefined
    || resolved.workContext?.turnMemory?.summary?.maxCalls !== 'unlimited' || resolved.workContext.turnMemory.summary.stepsPerCall !== undefined
    || resolved.workContext.turnMemory.revisitAfterSteps !== 5 || resolved.evidenceUse !== true
    || active.recallClock !== 'per-recall' || active.maxRecallQuestions !== 1024
    || active.recallTimeoutMs !== 60000 || active.workDecision?.maxWaitMs !== 12000
    || active.recallPacing !== undefined) {
    throw new Error('运行包不支持指定的长任务记忆配置')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === 'render') {
      process.stdout.write(dump(longTaskRows(process.env), { schema, noRefs: true, lineWidth: -1 }))
    } else if (process.argv[2] === 'verify') {
      verify(load(readFileSync(0, 'utf8'), { schema }), process.env)
      await verifyInstalled()
    } else throw new Error('Expected render or verify')
  } catch {
    console.error('无法生成或核实长任务记忆配置，请检查插件、覆盖顺序及配套版本。')
    process.exitCode = 1
  }
}
