import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { pathToFileURL } from 'node:url'

/** Stop the whole batch only when the shared budget is exhausted. */
export class BudgetError extends Error {
  constructor(name, limit) {
    super(`evaluation budget ${name}=${limit} exceeded`)
    this.name = 'BudgetError'
    this.budgetName = name
    this.limit = limit
  }
}

/** Normalize a deployment OpenAI-compatible endpoint to include /v1 when no path is given. */
export function normalizeOpenAIBaseUrl(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) throw new TypeError('LLM_BASE_URL is required')
  const value = raw.trim()
  const unquoted = value.length >= 2 && value[0] === value.at(-1) && ['\'', '"'].includes(value[0]) ? value.slice(1, -1) : value
  const url = new URL(unquoted)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TypeError('LLM_BASE_URL must be an HTTP(S) origin without credentials, query or fragment')
  }
  if (url.pathname === '' || url.pathname === '/') url.pathname = '/v1'
  return url.toString().replace(/\/$/, '')
}

/** Read a protocol from deployment text without treating quote characters as part of the value. */
export function normalizeProtocol(raw) {
  if (typeof raw !== 'string') throw new TypeError('JEV_PROTOCOL is required')
  const value = raw.trim()
  const protocol = value.length >= 2 && value[0] === value.at(-1) && ['\'', '"'].includes(value[0]) ? value.slice(1, -1) : value
  if (!['openjev', 'typesafe', 'chat-completions'].includes(protocol)) throw new TypeError(`unsupported Jev protocol: ${protocol}`)
  return protocol
}

/** Reject invalid runner configuration before the first real request. */
export function assertRunnerConfig(config) {
  if (config.candidatePool !== 'hybrid') throw new TypeError('candidatePool must be hybrid')
  if (typeof config.userPartition !== 'string' || config.userPartition.trim() !== config.userPartition || config.userPartition.length === 0) {
    throw new TypeError('userPartition must be a trimmed nonempty deployment identity')
  }
  if (!Array.isArray(config.scopes) || config.scopes.length === 0 || config.scopes.some(scope => typeof scope !== 'string' || scope.length === 0)) {
    throw new TypeError('at least one nonempty scope is required')
  }
  if (typeof config.indexPath !== 'string' || config.indexPath.trim().length === 0) throw new TypeError('indexPath is required')
  if (!Number.isSafeInteger(config.maxPostingRows) || config.maxPostingRows < 1) throw new TypeError('maxPostingRows must be positive')
  return { baseURL: normalizeOpenAIBaseUrl(config.baseURL), protocol: normalizeProtocol(config.protocol) }
}

/** Validate every selected case file before creating the runtime. */
export function preflightCases(entries, inputRoot) {
  const identities = new Set()
  for (const entry of entries) {
    if (identities.has(entry.id)) throw new Error(`duplicate case id: ${entry.id}`)
    identities.add(entry.id)
    const path = resolve(inputRoot, entry.path)
    const within = relative(inputRoot, path)
    if (isAbsolute(within) || within === '..' || within.startsWith('../')) throw new Error(`unexpected case path: ${entry.id}`)
    const bytes = readFileSync(path)
    if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw new Error(`case content changed: ${entry.id}`)
    const data = JSON.parse(bytes.toString('utf8'))
    if (data.case_id !== entry.id || data.messages.length !== entry.historyMessages || !data.current_user_query?.trim()) {
      throw new Error(`invalid case identity or history: ${entry.id}`)
    }
  }
}

/** Resume an existing persisted Session; create only when no such Session exists. */
export async function resumeOrCreateAgent(ctx, record, agentOptions) {
  const sessionId = SessionId(record.sessionId ?? `lme-${record.caseId}`)
  if (record.sessionId !== undefined) {
    const handle = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions })
    return handle.agent
  }
  try {
    const handle = await ctx.sessionPersistence.open(sessionId, 'read')
    await handle.close()
    const resumed = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions })
    return resumed.agent
  } catch (error) {
    if (error?.name !== 'SessionPersistenceNotFoundError') throw error
    const created = await ctx.agents.create({
      sessionId,
      agentOptions,
      seed: record.seed,
      meta: { isSeeded: true, cwd: '/workspace' },
      inheritedEventCount: SessionLogOffset(record.seed.length),
    })
    return created.agent
  }
}

/** Create the protected seed and historical user messages for one case. */
async function createSeed(data) {
  const { Session, SessionId } = await import('@deepseek-ai/dsh-session')
  const { createSystemMessage, createUserMessage } = await import('@deepseek-ai/dsh-llm')
  const seedSession = Session.create(SessionId(`seed-${data.case_id}`))
  seedSession.append('turn/start', { turn: 1 })
  seedSession.append('step/start', { turn: 1, step: 1 })
  seedSession.append('system/message', { turn: 1, step: 1, message: createSystemMessage('') }, { surfaceOp: 'append' })
  seedSession.append('step/end', { turn: 1, step: 1 })
  seedSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  for (const message of data.messages) {
    if (message.role === 'user' && typeof message.content === 'string' && message.content.trim()) {
      seedSession.append('user/message', createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: message.content }],
      }), { surfaceOp: 'append' })
    }
  }
  return seedSession.snapshotEvents()
}

/** Execute one case and return its answer and durable evidence, or throw for state classification. */
async function executeCase(ctx, entry, options) {
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
  const data = options.caseDataById.get(entry.caseId)
  const agent = await resumeOrCreateAgent(ctx, {
    caseId: entry.caseId,
    sessionId: entry.sessionId,
    seed: await createSeed(data),
  }, options.agentOptions)
  await ctx.continuumMemory.admitReplayedHistory(agent)
  await ctx.continuumMemory.whenSettled(agent)
  agent.followup(createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text: data.current_user_query }],
  }))
  await agent.whenIdle()
  const events = agent.session.snapshotEvents()
  const recall = events.findLast(event => event.type === 'continuum/memory-recall-decision')
  if (recall?.type !== 'continuum/memory-recall-decision' || recall.data.recallId === undefined) {
    throw new Error(`No recall receipt: ${entry.caseId}`)
  }
  if (recall.data.outcome !== 'injected') throw new Error(`Memory recall did not inject: ${entry.caseId}: ${recall.data.reason}`)
  const recallId = recall.data.recallId
  const db = new DatabaseSync(options.indexPath)
  const row = db.prepare('SELECT payload_json FROM bm25_recall_traces WHERE user_id = ? AND recall_id = ?')
    .get(options.userPartition, recallId)
  db.close()
  if (row === undefined) throw new Error(`No derived recall: ${entry.caseId}`)
  const request = options.mainRequests.at(-1)
  if (request === undefined) throw new Error(`No request view: ${entry.caseId}`)
  const answerEvent = events.findLast(event => event.type === 'assistant/message' && event.data.turn === recall.data.turn)
  if (answerEvent?.type !== 'assistant/message') throw new Error(`No final answer: ${entry.caseId}`)
  const answer = answerEvent.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
  if (!answer) throw new Error(`Empty final answer: ${entry.caseId}`)
  const answerPath = `${options.stateRoot}/answers/${entry.caseId}.json`
  writeFileSync(answerPath, JSON.stringify({ question_id: entry.caseId, hypothesis: answer }), { mode: 0o600 })
  return {
    phase: 'completed', sessionId: String(agent.session.id), answerPath,
    evidence: {
      caseId: entry.caseId, recallId, derived: JSON.parse(row.payload_json),
      events: [{ type: recall.type, data: recall.data }],
      requestView: {
        turn: recall.data.turn, step: recall.data.step,
        messages: request.messages.map(message => ({ id: message.id, source: message.source })),
      },
      requestsAfterCase: options.getJevCount(),
      mainRequestsAfterCase: options.mainRequests.length,
    },
  }
}

/** Import prior answers and scores without replaying those cases or repeating judged work. */
export function mergePriorEvidence(store, stateRoot) {
  const path = `${stateRoot}/pilot10-evidence.json`
  try {
    const prior = JSON.parse(readFileSync(path, 'utf8'))
    const scores = new Map()
    try {
      for (const result of JSON.parse(readFileSync(`${stateRoot}/pilot10-nonofficial-scores.json`, 'utf8'))) {
        scores.set(result.case_id, result)
      }
    } catch { /* Scores have not been produced yet. */ }
    for (const entry of prior.cases ?? []) {
      const scored = scores.get(entry.caseId)
      const existing = store.getCase(entry.caseId)
      const preservedPhase = existing && ['scored', 'completed', 'score-failed', 'budget-exceeded'].includes(existing.phase)
        ? existing.phase : 'completed'
      store.saveCase({
        ...existing,
        caseId: entry.caseId,
        sessionId: existing?.sessionId ?? `lme-${entry.caseId}`,
        phase: scored === undefined ? preservedPhase : 'scored',
        answerPath: existing?.answerPath ?? entry.answerPath ?? `${stateRoot}/answers/${entry.caseId}.json`,
        evidence: { ...entry, ...existing?.evidence, ...(scored === undefined ? {} : { scoringResult: scored }) },
        ...(scored === undefined
          ? { score: existing?.score, judgeMode: existing?.judgeMode }
          : { score: scored.score, judgeMode: scored.scoring.judge_mode, error: null }),
      })
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

/** Persist the aggregate evidence file used by the six-position validator. */
function writeAggregateEvidence(store, stateRoot, requestCount, usage, mainUsage) {
  const cases = store.listCases().filter(record => record.evidence !== undefined).map(record => record.evidence)
  const complete = cases.length > 0 && store.listCases().every(record => ['completed', 'scored'].includes(record.phase))
  const path = `${stateRoot}/pilot10-evidence.json`
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, complete, requestCount, usage, mainUsage, cases }, null, 2), { mode: 0o600 })
}

/** Score completed but not yet scored answers independently, continuing after judge failures. */
export async function scoreCompletedCases(store, options) {
  const results = []
  try {
    for (const record of store.listCases()) {
      if (!['completed', 'score-failed', 'budget-exceeded'].includes(record.phase) || record.answerPath === undefined) continue
      try {
        const answer = JSON.parse(readFileSync(record.answerPath, 'utf8'))
        const caseData = options.caseDataById.get(record.caseId)
        const reference = caseData.reference
        options.bumpJudge()
        const response = await fetch(options.judgeUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${options.judgeToken}` },
          body: JSON.stringify({ reference, answer: answer.hypothesis }),
          signal: AbortSignal.timeout(180_000),
        })
        const result = await response.json()
        if (!response.ok) throw new Error(result.error ?? `judge answered ${response.status}`)
        if (result.case_id !== record.caseId || result.scoring?.judge_mode !== 'non_official') {
          throw new Error(`unexpected scoring identity: ${record.caseId}`)
        }
        store.saveCase({ ...record, phase: 'scored', score: result.score, judgeMode: result.scoring.judge_mode,
          evidence: { ...record.evidence, scoringResult: result }, error: null })
        results.push(result)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        store.saveCase({ ...record, phase: error?.name === 'BudgetError' ? 'budget-exceeded' : 'score-failed', error: message })
        if (error?.name === 'BudgetError') throw error
      }
    }
  } finally {
    writeFileSync(`${options.stateRoot}/pilot10-nonofficial-scores.json`,
      JSON.stringify(store.listCases().filter(record => record.phase === 'scored').map(record => record.evidence.scoringResult), null, 2), { mode: 0o600 })
  }
  return results
}

/** Run the bounded evaluation with preflight, per-case isolation, recovery and independent scoring. */
export async function main() {
  console.log('RUNNER_MAIN_START')
  const stateRoot = process.env.R3_STATE_ROOT ?? '/workspace/bridge-pilot10'
  process.env.DSH_HOME = `${stateRoot}/dsh-home`
  process.env.DSH_TELEMETRY_DISABLED = 'true'
  const inputRoot = process.env.R3_INPUT_ROOT ?? '/workspace/input-longmemeval'
  const manifest = JSON.parse(readFileSync(`${inputRoot}/manifest.json`, 'utf8'))
  const selected = manifest.cases.slice(0, Number(process.env.R3_CASE_LIMIT ?? 10))
  preflightCases(selected, inputRoot)
  const caseDataById = new Map(selected.map(entry => [entry.id, JSON.parse(readFileSync(resolve(inputRoot, entry.path), 'utf8'))]))
  mkdirSync(`${stateRoot}/answers`, { recursive: true, mode: 0o700 })
  const indexPath = process.env.CONTINUUM_MEMORY_INDEX_PATH ?? `${stateRoot}/pilot10-hybrid.sqlite`
  process.env.CONTINUUM_MEMORY_INDEX_PATH = indexPath
  const store = createRunStore(`${stateRoot}/hybrid-eval.sqlite`)
  if (process.env.R3_MERGE_PRIOR === '1') mergePriorEvidence(store, stateRoot)
  const jevLimit = Number(process.env.R3_JEV_BUDGET ?? 12_000)
  const mainLimit = Number(process.env.R3_MAIN_BUDGET ?? 80)
  const judgeLimit = Number(process.env.R3_JUDGE_BUDGET ?? 10)
  for (const [name, limit] of [['jev', jevLimit], ['main', mainLimit], ['judge', judgeLimit]]) {
    const prior = Number(process.env[`R3_PRIOR_${name.toUpperCase()}`] ?? 0)
    if (prior > 0 && store.getCounter(name) === 0) store.bumpCounter(name, prior, limit)
  }
  const { createLaunchEnvironmentSnapshot } = await import('/workspace/packages/util/launch-environment/src/index.ts')
  const { runProfile } = await import('/workspace/apps/cli/src/profile-boot.ts')
  const mainRequests = []
  const usage = {}
  const mainUsage = {}
  let running
  try {
    running = await runProfile({
      environment: createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]),
      profile: 'web', patchFiles: ['/workspace/deploy/evaluation.patch.yml'],
      args: ['--host', '127.0.0.1', '--port', '19699', '--no-open', '--trusted-host', '127.0.0.1:19699'],
    })
    const ctx = running.ctx
    const decide = ctx.jev.decide.bind(ctx.jev)
    ctx.jev.decide = async (request, signal) => {
      store.bumpCounter('jev', 1, jevLimit)
      const outcome = await decide(request, signal)
      if (outcome.kind === 'ok') {
        for (const [name, value] of Object.entries(outcome.response.usage ?? {})) usage[name] = (usage[name] ?? 0) + value
      }
      return outcome
    }
    ctx.on('llm/stream', (request, next) => {
      store.bumpCounter('main', 1, mainLimit)
      mainRequests.push(request)
      return (async function* () {
        for await (const chunk of next()) {
          if (chunk.type === 'usage') {
            for (const [name, value] of Object.entries(chunk.usage)) mainUsage[name] = (mainUsage[name] ?? 0) + value
          }
          yield chunk
        }
      })()
    })
    const state = ctx.continuumMemory.state()
    if (state.enabled !== true || state.mode !== 'active') throw new Error('Continuum is not active in the real Loader')
    const ranker = ctx.get('continuumTextRanker')
    if (ranker === undefined || typeof ranker.indexDocument !== 'function' || typeof ranker.rankStored !== 'function'
      || typeof ranker.fuse !== 'function') throw new Error('Complete hybrid text ranker is not mounted')
    if (ctx.get('continuumMemorySelector') === undefined || ctx.get('continuumMemoryAdmitter') === undefined) {
      throw new Error('Continuum selector or admitter is not mounted')
    }
    console.log('RUNNER_PROFILE_READY')
    const outcomes = await runBatch(selected, {
      create: entry => executeCase(ctx, entry, {
        caseDataById, stateRoot, indexPath, mainRequests,
        userPartition: process.env.CONTINUUM_MEMORY_USER_PARTITION,
        agentOptions: { provider: 'gateway', model: process.env.LLM_MODEL?.trim() },
        getJevCount: () => store.getCounter('jev'),
      }),
      resume: entry => executeCase(ctx, entry, {
        caseDataById, stateRoot, indexPath, mainRequests,
        userPartition: process.env.CONTINUUM_MEMORY_USER_PARTITION,
        agentOptions: { provider: 'gateway', model: process.env.LLM_MODEL?.trim() },
        getJevCount: () => store.getCounter('jev'),
      }),
    }, store)
    writeAggregateEvidence(store, stateRoot, store.getCounter('jev'), usage, mainUsage)
    console.log('RUNNER_BATCH_END')
    const scores = process.env.R3_SCORE === '0' ? [] : await scoreCompletedCases(store, {
      caseDataById, stateRoot,
      judgeUrl: process.env.R3_JUDGE_URL ?? 'http://127.0.0.1:8080/score',
      judgeToken: process.env.PIPELINE_API_TOKEN,
      bumpJudge: () => store.bumpCounter('judge', 1, judgeLimit),
    })
    writeAggregateEvidence(store, stateRoot, store.getCounter('jev'), usage, mainUsage)
    console.log(JSON.stringify({ complete: outcomes.every(outcome => ['completed', 'skipped'].includes(outcome.phase)),
      cases: outcomes, jev: store.getCounter('jev'), main: store.getCounter('main'), judge: store.getCounter('judge'),
      scores: scores.map(result => ({ caseId: result.case_id, score: result.score })) }, null, 2))
    console.log('RUNNER_MAIN_END')
  } catch (error) {
    console.error('RUNNER_ERROR', error)
    throw error
  } finally {
    if (running !== undefined) await running.shutdown.shutdown(0)
    store.close()
  }
}

if (process.env.R3_RUN_MAIN === '1'
  || (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  await main()
}

/** Persist per-case terminal state and cumulative evaluation counters in SQLite. */
export function createRunStore(path) {
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA user_version=1')
  db.exec(`
    CREATE TABLE IF NOT EXISTS hybrid_eval_cases (
      case_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      phase TEXT NOT NULL,
      answer_path TEXT,
      error TEXT,
      evidence_json TEXT,
      score REAL,
      judge_mode TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS hybrid_eval_counters (
      name TEXT PRIMARY KEY,
      value INTEGER NOT NULL CHECK(value >= 0)
    );
  `)
  const caseColumns = new Set(db.prepare('PRAGMA table_info(hybrid_eval_cases)').all().map(row => row.name))
  for (const [name, definition] of [
    ['evidence_json', 'TEXT'], ['score', 'REAL'], ['judge_mode', 'TEXT'],
  ]) {
    if (!caseColumns.has(name)) db.exec(`ALTER TABLE hybrid_eval_cases ADD COLUMN ${name} ${definition}`)
  }
  return {
    getCase(caseId) {
      const row = db.prepare(`
        SELECT case_id AS caseId, session_id AS sessionId, phase, answer_path AS answerPath, error,
          evidence_json AS evidenceJson, score, judge_mode AS judgeMode
        FROM hybrid_eval_cases WHERE case_id = ?
      `).get(caseId)
      if (row === undefined) return undefined
      const { evidenceJson, ...record } = row
      return { ...record, ...(evidenceJson ? { evidence: JSON.parse(evidenceJson) } : {}) }
    },
    listCases() {
      return db.prepare(`
        SELECT case_id AS caseId, session_id AS sessionId, phase, answer_path AS answerPath, error,
          evidence_json AS evidenceJson, score, judge_mode AS judgeMode
        FROM hybrid_eval_cases ORDER BY case_id
      `).all().map(({ evidenceJson, ...row }) => ({ ...row, ...(evidenceJson ? { evidence: JSON.parse(evidenceJson) } : {}) }))
    },
    saveCase(record) {
      if (!record.caseId || !record.sessionId || !record.phase) throw new TypeError('caseId, sessionId and phase are required')
      db.prepare(`
        INSERT INTO hybrid_eval_cases (case_id, session_id, phase, answer_path, error, evidence_json, score, judge_mode, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(case_id) DO UPDATE SET
          session_id = excluded.session_id,
          phase = excluded.phase,
          answer_path = excluded.answer_path,
          error = excluded.error,
          evidence_json = excluded.evidence_json,
          score = excluded.score,
          judge_mode = excluded.judge_mode,
          updated_at = excluded.updated_at
      `).run(record.caseId, record.sessionId, record.phase, record.answerPath ?? null, record.error ?? null,
        record.evidence === undefined ? null : JSON.stringify(record.evidence), record.score ?? null, record.judgeMode ?? null, Date.now())
    },
    getCounter(name) {
      return db.prepare('SELECT value FROM hybrid_eval_counters WHERE name = ?').get(name)?.value ?? 0
    },
    bumpCounter(name, delta, limit = Number.POSITIVE_INFINITY) {
      if (!Number.isSafeInteger(delta) || delta < 1) throw new RangeError('counter delta must be a positive safe integer')
      db.exec('BEGIN IMMEDIATE')
      try {
        const current = this.getCounter(name)
        const next = current + delta
        if (!Number.isSafeInteger(next) || next > limit) throw new BudgetError(name, limit)
        db.prepare(`
          INSERT INTO hybrid_eval_counters (name, value) VALUES (?, ?)
          ON CONFLICT(name) DO UPDATE SET value = excluded.value
        `).run(name, next)
        db.exec('COMMIT')
        return next
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    close() { db.close() },
  }
}

/** Choose the only legal action for one case, based on durable state. */
export function selectCaseAction(record) {
  if (['completed', 'scored'].includes(record.phase)) return 'skip'
  if (['score-failed', 'budget-exceeded'].includes(record.phase) && record.answerPath) return 'skip'
  return record.sessionId ? 'resume' : 'create'
}

/** Execute every case independently, preserving terminal state after each attempt. */
export async function runBatch(records, handlers, store) {
  const outcomes = []
  for (const input of records) {
    const current = store.getCase(input.caseId ?? input.id) ?? { ...input, caseId: input.caseId ?? input.id }
    const action = selectCaseAction(current)
    if (action === 'skip') {
      outcomes.push({ caseId: current.caseId, phase: 'skipped' })
      continue
    }
    try {
      const handler = handlers[action]
      if (handler === undefined) throw new TypeError(`missing ${action} handler`)
      const result = await handler(current)
      const phase = result.phase ?? 'completed'
      store.saveCase({ ...current, ...result, sessionId: result.sessionId ?? `lme-${current.caseId}`, phase })
      outcomes.push({ caseId: current.caseId, phase })
    } catch (error) {
      const phase = error instanceof BudgetError ? 'budget-exceeded' : 'failed'
      const message = error instanceof Error ? error.message : String(error)
      store.saveCase({
        ...current,
        sessionId: current.sessionId ?? `lme-${current.caseId}`,
        phase,
        error: message,
      })
      outcomes.push({ caseId: current.caseId, phase, error: message })
      if (error instanceof BudgetError) break
    }
  }
  return outcomes
}
