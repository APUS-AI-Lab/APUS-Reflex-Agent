/** Product memory defaults remain editable and preserve Session facts across restart. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
import type { Entry } from '@deepseek-ai/cordis-plugin-loader'
import { boot, initProfile, loadOptionalPatches, loadOverlayPatches, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import Settings from '@deepseek-ai/dsh-settings'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SessionQueryEngine, { type SessionEventSearchPage, type SessionSearchHit, type SessionSearchPage } from '@deepseek-ai/dsh-session-query'
import Jev, { type JevChoiceQuestion, type JevChoiceAnswer } from '../../apus-dsh-jev-plugin/src/index.ts'
import { ContinuumConfig } from '../../../context/continuum/src/service.ts'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import ContinuumJevPlugin from '../src/index.ts'
import ProductContinuumMemory from '../src/product-memory.ts'
import { expect, it, onTestFinished, vi } from 'vitest'

const packageName = '@deepseek-ai/dsh-experimental-continuum-jev'

/** Exact Session reads for the history tools; full-text search stays disabled as in shipped profiles. */
class ReadOnlyQuery extends SessionQueryEngine {
  override searchSessions(): Promise<SessionSearchPage<SessionSearchHit>> {
    return Promise.resolve({ items: [] })
  }

  override searchEvents(): Promise<SessionEventSearchPage> {
    throw new Error('history tools never search event text')
  }
}
const { editionPatch } = createRequire(import.meta.url)('../../../../frontend/scripts/product-edition.cjs') as { editionPatch: (edition: 'full' | 'lite') => string }
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })

function pairedReply(question: JevChoiceQuestion, positive: (id: string) => boolean): JevChoiceAnswer {
  const keys = Object.keys(question.criteria)
  const weights = keys.map((key): number => key.endsWith('_yes') === positive(key.replace(/_(yes|no)$/u, '')) ? 9 : 1)
  const total = weights.reduce((a, b) => a + b, 0)
  const choice = keys[weights.indexOf(Math.max(...weights))]!
  return { type: 'choice', choice, confidence: Math.max(...weights) / total,
    probabilities: Object.fromEntries(keys.map((key, i) => [key, weights[i]! / total])) }
}

function effectiveConfig(entry: Entry | undefined): unknown {
  if (entry === undefined) throw new Error('Continuum Loader entry is missing')
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit)
    if (value !== null && typeof value === 'object') {
      if ('__jsExpr' in value) {
        if (typeof value.__jsExpr !== 'string') throw new TypeError('Loader expression must be a string')
        return entry.evaluate(value.__jsExpr)
      }
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]))
    }
    return value
  }
  return visit(entry.options.config ?? {})
}

function stubWebEnvironment(overrides: Readonly<Record<string, string | undefined>> = {}): void {
  for (const name of ['CONTINUUM_MEMORY_ENABLED', 'CONTINUUM_MEMORY_MODE', 'CONTINUUM_MEMORY_ADMISSION', 'CONTINUUM_MEMORY_SCOPES']) {
    vi.stubEnv(name, overrides[name])
  }
  onTestFinished(() => { vi.unstubAllEnvs() })
}

async function fixture(edition: 'full' | 'lite', existing: boolean | string = false, reflex = true, web = false, evaluation = false) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'continuum-product-bundle-')))
  const contexts: Context[] = []
  onTestFinished(async () => {
    await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
    rmSync(home, { recursive: true, force: true })
    vi.restoreAllMocks()
  })
  const dir = join(home, 'profiles', 'test')
  initProfile(dir, ['test-bundle', packageName])
  writeFileSync(join(home, 'package.json'), '{"name":"test-installation"}\n')
  const core = join(home, 'node_modules', 'test-bundle')
  const memory = join(home, 'node_modules', packageName)
  for (const root of [core, memory]) mkdirSync(root, { recursive: true })
  writeFileSync(join(core, 'package.json'), JSON.stringify({ name: 'test-bundle', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
  writeFileSync(join(core, 'cordis.patch.yml'), JSON.stringify([{ insert: [
    { id: 'config-editor', name: 'cordis:editor' }, { id: 'settings', name: 'cordis:settings' },
    { id: 'projection', name: 'cordis:projection' }, { id: 'llm', name: 'cordis:llm' }, { id: 'sessions', name: 'cordis:sessions' },
    { id: 'persistence', name: 'cordis:persistence', config: { root: join(home, 'sessions'), compression: 'none' } },
    { id: 'system-prompt', name: 'cordis:prompt', config: { personaPrefix: '', personaSuffix: '', includeHarnessIdentity: false, includeRuntimeContext: false } },
    { id: 'tools', name: 'cordis:tools' }, { id: 'agents', name: 'cordis:agents' }, { id: 'session-query', name: 'cordis:query' },
    { id: 'agent-loop', name: 'cordis:loop', config: { agents: [] } },
    { id: 'office-to-pdf', name: 'cordis:office' },
    ...reflex ? [{ id: 'jev', name: 'cordis:jev', config: web ? { endpoint: 'http://127.0.0.1:1', model: 'web-fixture' } : {} }] : [],
  ] }]))
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { dsh?: { bundle?: { patch?: string } } }
  expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
  writeFileSync(join(memory, 'package.json'), JSON.stringify(manifest))
  let bundlePatch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    .replace('./lib/index.js', 'cordis:selector').replace('./lib/product-memory.js', 'cordis:memory')
  if (evaluation) {
    bundlePatch = bundlePatch.replace('        candidatePool: lexical\n', '        candidatePool: all\n')
      .replace('        maxPool: 200\n', '        maxPool: 24\n')
    if (!bundlePatch.includes('candidatePool: all') || !bundlePatch.includes('maxPool: 24')) {
      throw new Error('evaluation fixture must distinguish bundle defaults from overlay values')
    }
  }
  writeFileSync(join(memory, 'cordis.patch.yml'), bundlePatch)
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const editionPath = join(home, 'product-edition.patch.yml')
  writeFileSync(editionPath, editionPatch(edition))
  if (existing !== false) {
    // An existing profile's patch replaces `config` wholesale, so it must restate the admission this suite exercises.
    // Leaving it out falls back to the provider default `compaction`, which requires a Reflex admitter and installs no
    // controller without one; the cases that want that path pass the string form explicitly.
    const admission = typeof existing === 'string' ? `\n    admission: ${existing}` : '\n    admission: user-message'
    writeFileSync(join(dir, 'cordis.patch.yml'), `- id: continuum-memory\n  config:\n    maxCandidates: 3${admission}\n`)
  }
  const deploymentEntries = evaluation
    ? (loadOptionalPatches('test', fileURLToPath(new URL('../../../../deploy/evaluation.patch.yml', import.meta.url))) ?? [])
      .flatMap(patch => patch.insert ?? []).filter(entry => ['jev', 'continuum-jev', 'continuum-memory'].includes(entry.id))
      .map(entry => ({ ...entry, name: ({ jev: 'cordis:jev', 'continuum-jev': 'cordis:selector', 'continuum-memory': 'cordis:memory' })[entry.id as 'jev' | 'continuum-jev' | 'continuum-memory'] }))
    : !web ? [] : (loadOptionalPatches('test', fileURLToPath(new URL('../../../../deploy/system3/runtime.patch.yml', import.meta.url))) ?? [])
      .flatMap(patch => patch.insert ?? [])
      .filter(entry => entry.id === 'continuum-jev' || entry.id === 'continuum-memory')
      .map(entry => ({ ...entry, name: entry.id === 'continuum-jev' ? 'cordis:selector' : 'cordis:memory' }))
  const open = async (additionalPlugins: Record<string, unknown> = {}) => {
    const profile: ProfileContext = { name: 'test', startedBundles: ['test-bundle', packageName], dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor: join(home, 'package.json'), cwd: home, home,
      overlays: [...loadOverlayPatches('test', editionPath), ...deploymentEntries.length > 0 ? [{ insert: deploymentEntries }] : []], telemetryDisabledEnv: undefined }
    const patches = readProfilePatches('test', profile)
    const ctx = await boot('test', join(dir, 'cordis.yml'), patches, (ctx) => {
      ctx.provide('profileContext', profile)
      ctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
      Object.assign(ctx.loader.builtins, { editor: ConfigEditor, settings: Settings, projection: SessionProjectionRegistry,
        llm: LlmRuntime, sessions: SessionStore, persistence: JsonlSessionPersistence, prompt: SystemPrompt, tools: ToolRuntime,
        agents: AgentRegistry, loop: AgentLoop, jev: Jev, memory: ProductContinuumMemory,
        selector: ContinuumJevPlugin, query: ReadOnlyQuery, office: { apply() {} }, ...additionalPlugins })
    })
    contexts.push(ctx)
    const adapter = new MockAdapter(Array.from({ length: 8 }, () => textResponse('ack')))
    ctx.llm.registerAdapter(['recording'], adapter)
    return { ctx, adapter, profile }
  }
  return { home, open, contexts }
}

it.each(['full', 'lite'] as const)('loads active Continuum defaults in the %s product bundle', async (edition) => {
  const h = await fixture(edition)
  const { ctx } = await h.open()
  const entries = [...ctx.loader.entries()]
  expect(effectiveConfig(entries.find(entry => entry.options.id === 'continuum-memory'))).toMatchObject({
    enabled: true,
    mode: 'active',
    admission: 'user-message',
    executionAdmission: 'verified',
    candidatePool: 'lexical',
    scopes: ['workspace'],
    maxCandidates: 128,
    maxRerankCandidates: 128,
    sharing: 'session', evidenceRecall: true, protectLexicalRecall: true,
    maxPool: 200,
    maxExcerptBytes: 2048,
    maxTotalBytes: 262144,
  })
  expect(effectiveConfig(entries.find(entry => entry.options.id === 'continuum-jev'))).toMatchObject({
    mode: 'active',
    selection: 'rank',
    evidenceSelection: true, protectLexicalRecall: true,
    evidenceRanking: 'legacy',
    candidateOptionRows: 32, candidateOptionKinds: [],
    privacyPolicy: {
      mode: 'controlled',
      approvedRemoteIds: ['system-one'],
      approvedRemoteDataClasses: ['workspace'],
    },
    sessionDataClasses: ['workspace'],
  })
  expect(entries.find(entry => entry.options.id === 'continuum-memory')?.options.name).toBe('cordis:memory')
  expect(entries.find(entry => entry.options.id === 'continuum-jev')?.options.name).toBe('cordis:selector')
  expect(ctx.continuumMemory.state()).toEqual({ enabled: true, mode: 'active', reason: 'ready' })
  expect(ctx.tools.get('memory_search')).toBeDefined()
  expect(typeof ctx.get('continuumMemorySelector')?.direct).toBe('function')
  expect(ctx.get('continuumMemoryAdmitter')).toBeDefined()
})

it('loads active Continuum defaults and the system-one Provider in the Web runtime overlay', async () => {
  stubWebEnvironment()
  const h = await fixture('lite', false, true, true)
  const { ctx } = await h.open()
  const entries = [...ctx.loader.entries()]
  expect(effectiveConfig(entries.find(entry => entry.options.id === 'continuum-jev'))).toMatchObject({
    evidenceSelection: true, protectLexicalRecall: true,
    candidateOptionRows: 32, candidateOptionKinds: [],
  })
  expect(effectiveConfig(entries.find(entry => entry.options.id === 'continuum-memory'))).toMatchObject({
    enabled: true,
    mode: 'active',
    sharing: 'session', evidenceRecall: true,
    admission: 'user-message',
    executionAdmission: 'verified',
    candidatePool: 'lexical',
    scopes: ['workspace'],
    maxCandidates: 128,
    maxPool: 200,
    maxExcerptBytes: 2048,
    maxTotalBytes: 262144,
  })
  expect(effectiveConfig(entries.find(entry => entry.options.id === 'continuum-jev'))).toMatchObject({
    mode: 'active',
    selection: 'rank',
    privacyPolicy: {
      mode: 'controlled',
      approvedRemoteIds: ['system-one'],
      approvedRemoteDataClasses: ['workspace'],
    },
    sessionDataClasses: ['workspace'],
  })
  expect(ctx.jev.providerInfo()?.id).toBe('system-one')
  expect(ctx.continuumMemory.state()).toEqual({ enabled: true, mode: 'active', reason: 'ready' })
  expect(ctx.get('continuumMemorySelector')).toBeDefined()
  expect(ctx.get('continuumMemoryAdmitter')).toBeDefined()
})

it.each([undefined, 'false', 'true'])('limits the Web Loader to the startup sharing grant (%s)', async (flag) => {
  stubWebEnvironment()
  vi.stubEnv('CONTINUUM_CROSS_SESSION_MEMORY', flag)
  vi.stubEnv('CONTINUUM_MEMORY_SHARING', 'scoped')
  vi.stubEnv('CONTINUUM_MEMORY_USER_PARTITION', 'one-authorized-owner')
  const h = await fixture('lite', false, true, true)
  const { ctx } = await h.open()
  const { MemoryId } = await import('@deepseek-ai/dsh-continuum')
  vi.spyOn(ctx.jev, 'decide').mockRejectedValue(new Error('This read must not require a provider'))
  const agent = (id: string) => ctx.agentLoop.create(SessionId(id), { provider: 'recording', model: 'recording' })
  const writer = await agent('web-scope-writer')
  const reader = await agent('web-scope-reader')
  const content = 'I prefer cobalt ink.'
  const event = writer.session.append('user/message', user(content), { surfaceOp: 'append' })
  ctx.continuumMemory.create(writer, { id: MemoryId('ink'), scope: 'workspace', kind: 'fact', content,
    sourceRefs: [{ sessionId: writer.session.id, eventSeq: event.seq }] })
  for (const owner of [writer, reader]) {
    const controller = ctx.continuumMemory.controller(owner)
    const ticket = controller.beginRead({ scopes: ['workspace'] })!
    const visible = controller.authorizedCorpus(ticket)?.some(row => row.content === content)
    expect(visible).toBe(owner === writer || flag === 'true')
  }
})

it('keeps direction, search centers and attachments as binary questions in the product profile', async () => {
  const h = await fixture('lite')
  const { ctx } = await h.open()
  await ctx.settings.mutate('jev', [{ op: 'set', path: ['endpoint'], value: 'http://127.0.0.1:1' }, { op: 'set', path: ['model'], value: 'fixture' }])
  const decide = vi.spyOn(ctx.jev, 'decide').mockImplementation(async (request) => {
    const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key,
      { type: 'noul' as const, noul: ['d0_fact', 'n0_1'].includes(key) ? 1 : 0 }]))
    return { kind: 'ok', spec: ctx.jev.resolve(request), response: { model: 'fixture', answers } }
  })
  const agent = await ctx.agentLoop.create(SessionId('point-options'), { provider: 'recording', model: 'recording' })
  const goals = await ctx.get('continuumMemorySelector')!.direct!(agent, '青禾订单 云杉订单 星河订单', 'check',
    () => true, new AbortController().signal, undefined, 16)
  expect(decide).toHaveBeenCalledTimes(1)
  const questions = decide.mock.calls[0]![0].questions
  expect(Object.keys(questions)).toEqual(expect.arrayContaining(['d0_fact', 'n0_1', 'a0_1_0']))
  expect(Object.values(questions).every(q => q.type === 'noul')).toBe(true)
  expect(goals?.map(goal => goal.text)).toEqual(['青禾订单 云杉订单 星河订单', '云杉订单'])
})

it('hands off unfinished user tagging across real Loader turns without losing its settled receipt', async () => {
  const h = await fixture('lite')
  const { ctx, adapter } = await h.open()
  await ctx.settings.mutate('jev', [{ op: 'set', path: ['endpoint'], value: 'http://127.0.0.1:1' }, { op: 'set', path: ['model'], value: 'fixture' }])
  const release = Promise.withResolvers<undefined>()
  let waiting = false
  vi.spyOn(ctx.jev, 'decide').mockImplementation(async (request) => {
    if (!waiting && request.questions.m0t0) {
      waiting = true
      await release.promise
    }
    const answers: Record<string, import('@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin').JevAnswer> = {}
    for (const [key, question] of Object.entries(request.questions)) {
      if (question.type === 'choice' && key.startsWith('pairs_')) {
        answers[key] = pairedReply(question, () => false)
        continue
      }
      answers[key] = question.type === 'choice'
        ? { type: 'choice', choice: 'keep', confidence: 0.9, probabilities: { keep: 0.9, drop: 0.1 } }
        : { type: 'noul', noul: key === 'm0t0' || key === 'd0_fact' ? 0.9 : 0.1 }
    }
    return { kind: 'ok', spec: ctx.jev.resolve(request), response: { model: 'fixture', answers } }
  })
  const agent = await ctx.agentLoop.create(SessionId('online-handoff'), { provider: 'recording', model: 'recording' })
  try {
    agent.followup(user('Our meeting is now on Tuesday.'))
    await vi.waitFor(() => { expect(waiting).toBe(true) })
    await vi.waitFor(() => { expect(agent.session.snapshotEvents().some(e => e.type === 'turn/end')).toBe(true) })
    agent.followup(user('What is the capital of Spain?'))
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
    await vi.waitFor(() => {
      expect(agent.session.snapshotEvents().some(e => e.type === 'assistant/message' && e.data.turn === 2)).toBe(true)
    })
  } finally {
    release.resolve(undefined)
    await agent.whenIdle()
    await ctx.continuumMemory.whenSettled(agent)
  }
  expect(await ctx.sessions.flush(agent.session)).toBe(true)
  await using handle = await ctx.sessionPersistence.open(agent.session.id, 'read')
  const { events } = await handle.read()
  expect(events.filter(row => row.type === 'turn/end')).toHaveLength(2)
  expect(events.filter(row => row.type === 'continuum/memory-admission' && row.data.phase === 'settled'
    && row.data.userMessage && row.data.outcome === 'jev')).toHaveLength(2)
})

it('lets a late keep beyond the first 512 questions enter the product request', async () => {
  const h = await fixture('lite')
  const { ctx } = await h.open()
  await ctx.settings.mutate('jev', [{ op: 'set', path: ['endpoint'], value: 'http://127.0.0.1:1' }, { op: 'set', path: ['model'], value: 'fixture' }])
  const offered: string[] = []
  vi.spyOn(ctx.jev, 'decide').mockImplementation(async (request) => {
    const answers: Record<string, { type: 'noul'; noul: number } | {
      type: 'choice'
      choice: string
      probabilities: Record<string, number>
      confidence: number
    }> = {}
    for (const [key, value] of Object.entries(request.questions)) {
      if (value.type !== 'choice') {
        answers[key] = { type: 'noul', noul: 0 }
        continue
      }
      if (key.startsWith('columns_') || key.startsWith('pairs_')) {
        if (key.endsWith('_keep')) offered.push(...Object.keys(value.criteria).filter(k => k.endsWith('_yes')).map(k => k.slice(0, -4)))
        answers[key] = pairedReply(value, id => key.endsWith('_keep') ? id === 'm519' : key.endsWith('_drop') && id !== 'm519')
        continue
      }
      offered.push(key)
      const keep = key === 'm519'
      answers[key] = { type: 'choice', choice: keep ? 'keep' : 'drop', confidence: 0.8,
        probabilities: keep ? { keep: 0.8, drop: 0.2 } : { keep: 0.2, drop: 0.8 } }
    }
    return { kind: 'ok', spec: ctx.jev.resolve(request), response: { model: 'fixture', answers } }
  })
  const agent = await ctx.agentLoop.create(SessionId('decision-budget'), { provider: 'recording', model: 'recording' })
  const selector = ctx.get('continuumMemorySelector')!
  const query = 'What is the deployment code?'
  const signal = new AbortController().signal
  const targets = await selector.direct!(agent, query, 'test', () => true, signal)
  const result = await selector.select(agent, { query, targets: targets ?? [], isCurrent: () => true,
    candidates: Array.from({ length: 520 }, (_, i) => ({ id: `r${i}`, label: 'fact', score: 1, excerpt: `release ${i}`, tags: [] })),
    limits: { maxCandidates: 128, maxPool: 200, maxRerankCandidates: 128, maxExcerptBytes: 2048,
      maxTotalBytes: 262144, candidatePool: 'lexical', admission: 'user-message' }, recallId: 'test' }, signal)
  expect(offered).toEqual(Array.from({ length: 520 }, (_, i) => `m${i}`))
  expect(result.selectedIds).toEqual(['r519'])
  expect(result.evaluation?.unscoredIds).toEqual([])
})

it('reuses an identical scoped decision within the turn but never under a different grant or source revision', async () => {
  const h = await fixture('lite')
  const { ctx } = await h.open()
  await ctx.settings.mutate('jev', [{ op: 'set', path: ['endpoint'], value: 'http://127.0.0.1:1' }, { op: 'set', path: ['model'], value: 'fixture' }])
  const calls: string[] = []
  vi.spyOn(ctx.jev, 'decide').mockImplementation(async (request) => {
    const keys = Object.keys(request.questions)
    calls.push(...keys)
    const paired = request.questions[keys[0] ?? '']
    if (paired?.type === 'choice' && keys[0]?.startsWith('pairs_')) {
      return { kind: 'ok', spec: ctx.jev.resolve(request), response: { model: 'fixture',
        answers: { [keys[0]]: pairedReply(paired, id => id === 'q0_direct0') } } }
    }
    const answers = Object.fromEntries(keys.map(key => [key, key.startsWith('m')
      ? { type: 'choice' as const, choice: 'keep', confidence: 0.8, probabilities: { keep: 0.8, drop: 0.2 } }
      : { type: 'noul' as const, noul: key === 'd0_fact' || key === 'q0_direct0' ? 1 : 0 }]))
    return { kind: 'ok', spec: ctx.jev.resolve(request), response: { model: 'fixture', answers } }
  })
  const agent = await ctx.agentLoop.create(SessionId('same-judgement'), { provider: 'recording', model: 'recording' })
  const selector = ctx.get('continuumMemorySelector')!
  const query = 'When is the release?'
  const signal = new AbortController().signal
  const run = async (reuseScope: object, revision: number, current = true, append = false, expand = false,
    question = query, snapshotIdentity = 'snapshot-1') => {
    const started = performance.now()
    const before = calls.length
    const recallId = `read-${calls.length}`
    const targets = await selector.direct!(agent, question, recallId, () => current, signal, reuseScope)
    if (!targets) return
    const result = await selector.select(agent, { query: question, targets, reuseScope, snapshotIdentity, isCurrent: () => current,
      ...(expand ? { expandL1: async () => ({
        candidates: [{ id: 'r3', label: 'fact', revision: 1, score: 1, excerpt: 'A fresh L1 match.', tags: [] }],
        evidence: { status: 'ranked' as const, offered: 1, matched: 1, compensated: 0, rows: [] },
      }) } : {}),
      candidates: [{ id: 'r1', label: 'fact', revision, score: 1, excerpt: 'Release date is Friday.', tags: [] },
        ...(append ? [{ id: 'r2', label: 'fact', revision: 1, score: 1, excerpt: 'The release date was approved.', tags: [] }] : [])],
      limits: { maxCandidates: 128, maxPool: 200, maxRerankCandidates: 128, maxExcerptBytes: 2048,
        maxTotalBytes: 262144, candidatePool: 'lexical', admission: 'user-message' }, recallId }, signal)
    expect(result.selectedIds).toEqual([...(expand ? ['r3'] : []), 'r1', ...(append ? ['r2'] : [])])
    expect(result.evaluation?.annotations).toContainEqual({ target: 0, kind: 'direct', ids: [expand ? 'r3' : 'r1'] })
    if (process.env.DSH_HISTORY_DIAGNOSTICS === '1') console.log('reuse sample', calls.length - before, performance.now() - started)
    return calls.slice(before)
  }
  const scope = {}
  const original = await run(scope, 1)
  expect(original).toContain('m0')
  expect(await run(scope, 1)).toEqual([])
  expect(await run(scope, 1, false)).toBeUndefined()
  const delta = await run(scope, 1, true, true)
  expect(delta?.filter(key => /^m\d+$/u.test(key))).toEqual(['m1'])
  expect(delta).not.toContain('q0_direct0')
  expect(await run(scope, 1, true, true)).toEqual([])
  expect((await run(scope, 1, true, true, true))?.filter(key => /^m\d+$/u.test(key))).toEqual(['m0'])
  expect((await run(scope, 1, true, true, true))?.filter(key => /^m\d+$/u.test(key))).toEqual([])
  expect(await run(scope, 1, true, false, false, query, 'snapshot-2')).toContain('m0')
  expect(await run(scope, 2)).toContain('m0')
  expect(await run(scope, 2, true, false, false, 'When was the previous release?')).toEqual(original)
  expect(await run({}, 2)).toEqual(original)
})

it.each([false, true])('isolates an oversized excerpt and reuses only independent votes (paired: %s)', async (paired) => {
  const h = await fixture('lite')
  if (paired) writeFileSync(join(h.home, 'profiles', 'test', 'cordis.patch.yml'), [
    '- id: continuum-jev', '  config:', '    mode: active', '    selection: rank', '    evidenceSelection: true',
    '    candidateOptionRows: 32', '    candidateOptionKinds: [rank]', '    sessionDataClasses: [workspace]',
    '    privacyPolicy: { mode: controlled, approvedRemoteIds: [system-one], approvedRemoteDataClasses: [workspace] }',
  ].join('\n'))
  const { ctx } = await h.open()
  await ctx.settings.mutate('jev', [{ op: 'set', path: ['endpoint'], value: 'http://127.0.0.1:1' }, { op: 'set', path: ['model'], value: 'fixture' }])
  const pages: string[][] = []
  vi.spyOn(ctx.jev, 'decide').mockImplementation(async (request) => {
    const keys = Object.keys(request.questions)
    if (keys[0]?.startsWith('columns_')) {
      const answers: Record<string, JevChoiceAnswer> = {}
      const page: string[] = []
      for (const [key, q] of Object.entries(request.questions)) {
        if (q.type !== 'choice') throw new Error('Expected paired choices')
        if (key.endsWith('_keep')) page.push(...Object.keys(q.criteria).filter(k => k.endsWith('_yes')).map(k => k.slice(0, -4)))
        answers[key] = pairedReply(q, () => key.endsWith('_drop'))
      }
      pages.push(page)
      return { kind: 'ok', spec: ctx.jev.resolve(request), response: { model: 'fixture', answers } }
    }
    if (keys[0]?.startsWith('m')) pages.push(keys)
    const answers = Object.fromEntries(keys.map(key => [key, key.startsWith('m')
      ? { type: 'choice' as const, choice: 'drop', confidence: 0.9, probabilities: { keep: 0.1, drop: 0.9 } }
      : { type: 'noul' as const, noul: key === 'd0_fact' ? 1 : 0 }]))
    return { kind: 'ok', spec: ctx.jev.resolve(request), response: { model: 'fixture', answers } }
  })
  const agent = await ctx.agentLoop.create(SessionId('bounded-page'), { provider: 'recording', model: 'recording' })
  const selector = ctx.get('continuumMemorySelector')!
  const query = 'What is the release date?'
  const signal = new AbortController().signal
  const reuseScope = {}
  const run = async (revision: number) => {
    const targets = await selector.direct!(agent, query, `read-${revision}`, () => true, signal, reuseScope)
    const candidates = Array.from({ length: 33 }, (_, i) => ({ id: `r${i}`, label: 'fact', score: 1, tags: [],
      revision: i === 0 ? revision : 1, excerpt: i === 0 && revision === 1 ? 'x'.repeat(150_000) : `Short statement ${i}.` }))
    return selector.select(agent, { query, targets: targets ?? [], candidates, reuseScope, snapshotIdentity: 'grant',
      recallId: `read-${revision}`, isCurrent: () => true }, signal)
  }
  const partial = await run(1)
  expect(partial.evaluation?.unscoredIds).toEqual(['r0'])
  expect(partial.evaluation?.annotations?.map(item => item.kind)).toContain('range-incomplete')
  expect(pages.map(page => page.length)).toEqual(paired ? [32] : [16, 16])
  expect(pages.flat()).toEqual(Array.from({ length: 32 }, (_, i) => `m${i + 1}`))
  const complete = await run(2)
  expect(complete.evaluation?.unscoredIds).toEqual([])
  if (paired) expect(pages.slice(1).flat()).toEqual(Array.from({ length: 33 }, (_, i) => `m${i}`))
  else expect(pages.slice(2)).toEqual([['m0']])
})

it('honors an explicit Web Continuum disable', async () => {
  stubWebEnvironment({ CONTINUUM_MEMORY_ENABLED: 'false' })
  const h = await fixture('lite', false, true, true)
  const { ctx } = await h.open()
  const memory = [...ctx.loader.entries()].find(entry => entry.options.id === 'continuum-memory')
  expect(effectiveConfig(memory)).toMatchObject({ enabled: false, mode: 'active', admission: 'user-message' })
  expect(ctx.continuumMemory.state()).toEqual({ enabled: false, mode: 'off', reason: 'disabled' })
})

it('keeps explicit Web mode and admission overrides', async () => {
  stubWebEnvironment({ CONTINUUM_MEMORY_MODE: 'shadow', CONTINUUM_MEMORY_ADMISSION: 'compaction' })
  const h = await fixture('lite', false, true, true)
  const { ctx } = await h.open()
  const entries = [...ctx.loader.entries()]
  expect(effectiveConfig(entries.find(entry => entry.options.id === 'continuum-memory'))).toMatchObject({
    enabled: true, mode: 'shadow', admission: 'compaction',
  })
  expect(effectiveConfig(entries.find(entry => entry.options.id === 'continuum-jev'))).toMatchObject({ mode: 'shadow' })
  expect(ctx.continuumMemory.state()).toEqual({ enabled: true, mode: 'shadow', reason: 'ready' })
})

it.each([[undefined, 2], ['1', 1]] as const)('loads evaluation defaults through the Loader (%s)', async (setting, expected) => {
  vi.stubEnv('CONTINUUM_JEV_RELEVANCE_CONCURRENCY', setting)
  vi.stubEnv('JEV_ENDPOINT', 'http://127.0.0.1:1')
  vi.stubEnv('JEV_MODEL', 'evaluation-fixture')
  vi.stubEnv('CONTINUUM_MEMORY_USER_PARTITION', 'product-evaluation-fixture')
  vi.stubEnv('CONTINUUM_MEMORY_INDEX_PATH', join(tmpdir(), `continuum-eval-${process.pid}-${Date.now()}.sqlite`))
  vi.stubEnv('CONTINUUM_MEMORY_TAGS_PATH', fileURLToPath(new URL('../config/l1-memory-tags-interface-children.json', import.meta.url)))
  onTestFinished(() => { vi.unstubAllEnvs() })
  const h = await fixture('lite', false, true, false, true)
  const { ctx } = await h.open()
  const entries = [...ctx.loader.entries()]
  expect(effectiveConfig(entries.find(entry => entry.options.id === 'continuum-memory'))).toMatchObject({
    enabled: true,
    mode: 'active',
    admission: 'user-message',
    executionAdmission: 'verified',
    candidatePool: 'hybrid',
    sharing: 'session', evidenceRecall: true, protectLexicalRecall: true,
    maxPool: 200,
    scopes: ['workspace'],
  })
  expect(effectiveConfig(entries.find(entry => entry.options.id === 'continuum-jev'))).toMatchObject({
    mode: 'active',
    selection: 'rank',
    relevanceConcurrency: expected,
    privacyPolicy: {
      mode: 'cloud-approved',
      cloudApproval: true,
      approvedRemoteIds: ['system-one'],
      approvedRemoteDataClasses: ['workspace'],
    },
    sessionDataClasses: ['workspace'],
  })
  expect(ctx.jev.providerInfo()?.id).toBe('system-one')
  expect(ctx.continuumMemory.state()).toEqual({ enabled: true, mode: 'active', reason: 'ready' })
  expect(ctx.get('continuumMemorySelector')).toBeDefined()
  expect(ctx.get('continuumMemoryAdmitter')).toBeDefined()
})

it('recalls a lexical hit through the product rank defaults without requesting tag routing', async () => {
  // An old profile can still load. Only the compacted source needs retrieval, not a copy already in view.
  const h = await fixture('full', 'user-message')
  writeFileSync(join(h.home, 'profiles', 'test', 'cordis.patch.yml'), '- id: continuum-memory\n  config:\n    enabled: true\n    mode: active\n    admission: user-message\n    executionAdmission: verified\n    scopes: [workspace]\n    historyRetainTokens: 1\n')
  const { ctx, adapter } = await h.open()
  const entries = [...ctx.loader.entries()]
  const memory = effectiveConfig(entries.find(entry => entry.options.id === 'continuum-memory')) as { historyRetainTokens?: number }
  const selector = effectiveConfig(entries.find(entry => entry.options.id === 'continuum-jev')) as { selection: string; routeAbove: number }
  expect(memory.historyRetainTokens).toBe(1)
  expect(selector.selection).toBe('rank')
  await ctx.settings.mutate('jev', [{ op: 'set', path: ['endpoint'], value: 'http://127.0.0.1:1' }, { op: 'set', path: ['model'], value: 'product-fixture' }])
  const decide = vi.spyOn(ctx.jev, 'decide').mockImplementation(async request => ({
    kind: 'ok',
    spec: ctx.jev.resolve(request),
    response: {
      model: 'product-fixture',
      answers: Object.fromEntries(Object.entries(request.questions).map(([key, question]) => [key,
        question.type === 'choice' && key.startsWith('pairs_') ? pairedReply(question, () => true)
          : { type: 'noul' as const, noul: key.startsWith('r') ? 0 : 0.9 }])),
    },
  }))
  const agent = await ctx.agentLoop.create(SessionId('product-rank-recall'), { provider: 'recording', model: 'recording' })
  agent.followup(user('The deployment code is MERIDIAN-731.'))
  await agent.whenIdle()
  const original = agent.session.snapshotEvents().find(e => e.type === 'user/message' && e.data.source.kind === 'user')!
  agent.session.append('user/message', createUserMessage({ source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
    content: [{ type: 'text', text: 'Earlier notes.' }] }), {
    surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq }, sourceEventSeqs: [original.seq],
  })
  agent.followup(user('What is the deployment code?'))
  await agent.whenIdle()
  const recalls = agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-recall-decision')
  expect(recalls.at(-1)?.data.reason).toBe('injected')
  expect(recalls.at(-1)?.data).toMatchObject({ outcome: 'injected' })
  const recall = adapter.requests.flatMap(request => request.messages).findLast(message => message.source?.kind === 'continuum-memory')
  expect(recall?.content.some(block => block.type === 'text' && block.text.includes('MERIDIAN-731'))).toBe(true)
  const decisions = agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-decision')
  const settled = decisions.flatMap(event => event.data.evaluation?.routing === undefined ? [] : [event.data.evaluation.routing.request])
  // Sixteen or fewer lexical hits never trigger tag routing, which is what keeps this path lexical + rank.
  expect(settled).toEqual([])
  const userSettlements = agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-admission'
    && event.data.userMessage === true && event.data.phase === 'settled')
  expect(userSettlements).toHaveLength(2)
  const indexEntries = agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-index')
  for (const settlement of userSettlements) {
    if (settlement.type !== 'continuum/memory-admission') throw new Error('missing admission receipt')
    expect(settlement.data).toMatchObject({ reason: 'judged', taxonomy: { version: 'library-top-level-2' } })
    const entry = indexEntries.find(event => event.type === 'continuum/memory-index' && event.data.entry.judgementSeq === settlement.seq)
    expect(entry).toBeDefined()
    if (entry?.type !== 'continuum/memory-index') throw new Error('missing memory index entry')
    expect(entry.data.entry.id).toBe(settlement.data.candidateIds[0])
    expect(entry.data.entry.revision).toBe(1)
  }
  expect(decide).toHaveBeenCalled()
})

const rankingPython = process.env.APUS_CONTINUUM_TEST_PYTHON
it.skipIf(rankingPython === undefined)('recalls a same-version category hit outside the legacy lexical pool', async () => {
  const { default: ContinuumNormalization } = await import('@deepseek-ai/dsh-continuum-normalization')
  const { default: LocalSubprocessRuntime } = await import('@deepseek-ai/dsh-subprocess-local')
  const h = await fixture('full', 'user-message')
  const patchFile = join(h.home, 'profiles', 'test', 'cordis.patch.yml')
  writeFileSync(patchFile, [
    '- id: continuum-memory\n  config:\n    enabled: true\n    mode: active\n    admission: user-message\n    scopes: [workspace]\n    historyRetainTokens: 1\n    maxExcerptBytes: 64\n    trace: true',
    `- insert:\n    - id: subprocess-local\n      name: cordis:subprocessLocal\n    - id: continuum-normalization\n      name: cordis:ranker\n      config:\n        python: ${JSON.stringify(rankingPython)}\n        untaggedLimit: 0\n`,
  ].join('\n'))
  const { ctx, adapter } = await h.open({ subprocessLocal: LocalSubprocessRuntime, ranker: ContinuumNormalization })
  const worker = ctx.get('continuumTextRanker')
  if (worker === undefined) throw new Error('Ranking provider is not mounted')
  const ranked = vi.spyOn(worker, 'rank')
  await ctx.settings.mutate('jev', [{ op: 'set', path: ['endpoint'], value: 'http://127.0.0.1:1' }, { op: 'set', path: ['model'], value: 'l1-fixture' }])
  const decide = vi.spyOn(ctx.jev, 'decide').mockImplementation(async request => ({
    kind: 'ok', spec: ctx.jev.resolve(request), response: { model: 'l1-fixture', answers: Object.fromEntries(
      Object.keys(request.questions).map(key => [key, { type: 'noul', noul: key === 'r22' || key.endsWith('t22') || /^m[0-9]+$/u.test(key) ? 0.9 : 0.1 }]),
    ) },
  }))
  const agent = await ctx.agentLoop.create(SessionId('product-l1-recall'), { provider: 'recording', model: 'recording' })
  agent.followup(user(`${'Historical details. '.repeat(12)}🌏ＴＲＡＩＮ ＳＥＲＶＩＣＥ`))
  await agent.whenIdle()
  const original = agent.session.snapshotEvents().find(event => event.type === 'continuum/memory-record')
  if (original === undefined) throw new Error('Original record was not saved')
  const { MemoryId } = await import('@deepseek-ai/dsh-continuum')
  const sourceRefs = original.data.record.sourceRefs
  ctx.continuumMemory.create(agent, { id: MemoryId('private'), kind: 'fact', scope: 'other', content: 'train service', sourceRefs })
  const retired = ctx.continuumMemory.create(agent, { id: MemoryId('retired'), kind: 'fact', scope: 'workspace', content: 'train service', sourceRefs })
  ctx.continuumMemory.deactivate(agent, retired.id, retired.revision)
  const unmatched = ctx.continuumMemory.create(agent, { id: MemoryId('unclassified'), kind: 'fact', scope: 'workspace', content: 'irrelevant wording', sourceRefs })
  agent.followup(user('train service'))
  await agent.whenIdle()
  const recall = adapter.requests.at(-1)?.messages.find(message => message.source?.kind === 'continuum-memory')
  const ranking = ranked.mock.results.at(-1)
  expect(ranking).toBeDefined()
  await expect(ranking!.value).resolves.toEqual(expect.any(Array))
  const settled = agent.session.snapshotEvents().findLast(event => event.type === 'continuum/memory-decision' && event.data.evaluation?.phase === 'settled')
  expect(settled).toMatchObject({ data: { evaluation: {
    l1Route: { status: 'ranked', rows: [{ recordId: original.data.record.id, revision: 1, matchedTags: ['library:reference'], compensation: false }] },
    routing: { tags: ['library:reference'] },
  } } })
  expect(recall?.source).toMatchObject({ recordIds: [original.data.record.id] })
  expect(recall?.content.some(block => block.type === 'text' && block.text.includes('ＴＲＡＩＮ ＳＥＲＶＩＣＥ'))).toBe(true)
  const call = ranked.mock.calls.at(-1)?.[0]
  expect(call?.corpus.map(record => record.recordId)).toContain(unmatched.id)
  expect(call?.corpus.map(record => record.recordId)).not.toEqual(expect.arrayContaining(['private', 'retired']))
  expect(call?.corpus.some(record => record.recordId === 'private' || record.recordId === 'retired')).toBe(false)
  expect(call?.candidates.map(record => record.recordId)).not.toContain(unmatched.id)
  expect(decide).toHaveBeenCalled()
})

const toolNames = (adapter: MockAdapter): string[] => adapter.requests.at(-1)?.tools?.map(tool => tool.name) ?? []

it.each([
  { edition: 'full', existing: false }, { edition: 'lite', existing: false },
  { edition: 'full', existing: true }, { edition: 'lite', existing: true },
] as const)('keeps $edition memory official in existing=$existing profiles with Reflex explicitly disabled, then retains it across restart', async ({ edition, existing }) => {
  const h = await fixture(edition, existing)
  const first = await h.open()
  await first.ctx.configEditor.edit(first.ctx.configEditor.entries().find(row => row.options.id === 'continuum-jev')!, raw => ({ ...raw, mode: 'off' }))
  await first.ctx.settings.mutate('continuum-memory', [{ op: 'set', path: ['enabled'], value: false }])
  expect(first.ctx.settings.describe().find(row => row.ns === 'continuum-memory')).toMatchObject({ value: { enabled: false, mode: 'active' } })
  await expect(first.ctx.settings.mutate('continuum-memory', [{ op: 'set', path: ['enabled'], value: 'invalid' }])).rejects.toThrow()
  expect(first.ctx.continuumMemory.state().enabled).toBe(false)
  const handle = await first.ctx.agents.create({ sessionId: SessionId('product-memory'), agentOptions: { provider: 'recording', model: 'recording' } })
  const agent = handle.agent
  await first.ctx.settings.mutate('jev', [{ op: 'set', path: ['endpoint'], value: 'http://127.0.0.1:1' }, { op: 'set', path: ['model'], value: 'product-fixture' }])
  expect(first.ctx.continuumMemory.state().enabled).toBe(false)
  const decide = vi.spyOn(first.ctx.jev, 'decide')
  agent.followup(user('The deployment code is MERIDIAN-731.'))
  await agent.whenIdle()
  agent.followup(user('What is the deployment code?'))
  await agent.whenIdle()
  // Explicitly disabled Reflex keeps the base DSH behavior even when memory is enabled.
  expect(first.ctx.get('continuumMemoryAdmitter')).toBeUndefined()
  expect(agent.session.snapshotEvents().some(event => event.type === 'continuum/memory-record' || event.type === 'continuum/memory-index')).toBe(false)
  const disabledRecalls = agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-recall-decision')
  expect(disabledRecalls).toHaveLength(2)
  expect(disabledRecalls.every(event => event.type === 'continuum/memory-recall-decision' && event.data.outcome === 'skipped')).toBe(true)
  expect(first.adapter.requests.flatMap(request => request.messages).some(message => message.source?.kind === 'continuum-memory')).toBe(false)
  expect(toolNames(first.adapter)).not.toContain('history_read')
  expect(decide).not.toHaveBeenCalled()

  const selector = first.ctx.configEditor.entries().find(row => row.options.id === 'continuum-jev')!
  await first.ctx.configEditor.edit(selector, raw => ({ ...raw, mode: 'shadow' }))
  await first.ctx.settings.mutate('continuum-memory', [{ op: 'set', path: ['enabled'], value: true }])
  expect(first.ctx.get('continuumMemoryAdmitter')).toBeDefined()
  agent.followup(user('Reflex is enabled now.'))
  await agent.whenIdle()
  expect(toolNames(first.adapter)).toEqual(expect.arrayContaining(['history_read', 'history_search']))
  await first.ctx.sessions.flush(agent.session)
  await first.ctx.fiber.dispose()
  h.contexts.splice(h.contexts.indexOf(first.ctx), 1)
  const restarted = await h.open()
  expect(restarted.ctx.continuumMemory.state()).toEqual({ enabled: true, mode: 'active', reason: 'ready' })
  expect(restarted.ctx.get('continuumMemoryAdmitter')).toBeDefined()
  const resumed = await restarted.ctx.agentLoop.resume(restarted.ctx, { resumeSessionId: agent.session.id, agentOptions: { provider: 'recording', model: 'recording' } })
  resumed.agent.followup(user('After restart, are the history tools still offered?'))
  await resumed.agent.whenIdle()
  expect(toolNames(restarted.adapter)).toContain('history_read')
  // The Reflex settings switch hides the recall tools without unloading the memory profile.
  await restarted.ctx.settings.mutate('jev', [{ op: 'set', path: ['enabled'], value: false }])
  resumed.agent.followup(user('Reflex is switched off in settings.'))
  await resumed.agent.whenIdle()
  expect(toolNames(restarted.adapter)).not.toContain('history_read')
  expect(toolNames(restarted.adapter)).not.toContain('history_search')
  await restarted.ctx.settings.mutate('jev', [{ op: 'set', path: ['enabled'], value: true }])
  resumed.agent.followup(user('Reflex is switched on again.'))
  await resumed.agent.whenIdle()
  expect(toolNames(restarted.adapter)).toEqual(expect.arrayContaining(['history_read', 'history_search']))
  await restarted.ctx.configEditor.edit(restarted.ctx.configEditor.entries().find(row => row.options.id === 'continuum-jev')!, raw => ({ ...raw, mode: 'off' }))
  expect(restarted.ctx.get('continuumMemoryAdmitter')).toBeUndefined()
  resumed.agent.followup(user('Reflex is off again.'))
  await resumed.agent.whenIdle()
  expect(toolNames(restarted.adapter)).not.toContain('history_read')
})

it('denies remote relevance under an explicit local-only policy', async () => {
  const h = await fixture('lite', 'user-message')
  const { ctx, adapter } = await h.open()
  await ctx.settings.mutate('jev', [{ op: 'set', path: ['endpoint'], value: 'http://127.0.0.1:1' }, { op: 'set', path: ['model'], value: 'product-fixture' }])
  const selector = ctx.configEditor.entries().find(row => row.options.id === 'continuum-jev')!
  await ctx.configEditor.edit(selector, raw => ({ ...raw, mode: 'active', privacyPolicy: { mode: 'local-only' } }))
  expect(selector.options.config).toMatchObject({ mode: 'active', privacyPolicy: { mode: 'local-only' } })
  expect(ctx.get('continuumMemorySelector')).toBeDefined()
  const decide = vi.spyOn(ctx.jev, 'decide')
  await ctx.settings.mutate('continuum-memory', [{ op: 'set', path: ['enabled'], value: true }])
  const agent = await ctx.agentLoop.create(SessionId('private-product-memory'), { provider: 'recording', model: 'recording' })
  expect(ctx.continuumMemory.state()).toMatchObject({ enabled: true, mode: 'active' })
  agent.followup(user('The private project code is ORBIT-731.'))
  await agent.whenIdle()
  expect(agent.session.snapshotEvents().some(event => event.type === 'continuum/memory-record')).toBe(true)
  const original = agent.session.snapshotEvents().find(event => event.type === 'user/message'
    && event.data.content.some(block => block.type === 'text' && block.text.includes('ORBIT-731')))
  if (original === undefined) throw new Error('private source message was not logged')
  agent.session.append('user/message', user('Earlier project discussion.'), {
    surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq }, sourceEventSeqs: [original.seq],
  })
  agent.followup(user('What is the private project code?'))
  await agent.whenIdle()
  expect(decide).not.toHaveBeenCalled()
  expect(agent.session.snapshotEvents().filter(event => event.type === 'continuum/memory-decision').map(event => event.data)).toContainEqual(expect.objectContaining({ failure: 'privacy-denied' }))
  expect(adapter.requests.at(-1)?.messages.some(message => message.source?.kind === 'continuum-memory'
    && message.content.some(block => block.type === 'text' && block.text.includes('ORBIT-731')))).toBe(false)
})

it('keeps Core defaults unchanged and accepts explicit product restrictions', () => {
  expect(ContinuumConfig({}).enabled.get()).toBe(false)
  expect(ContinuumConfig({})).toMatchObject({ scopes: [], admission: 'explicit', candidatePool: 'lexical' })
  expect(ContinuumConfig({}).mode.get()).toBe('off')
  const defaults = ProductContinuumMemory.Config({ enabled: true })
  expect(defaults.mode.get()).toBe('active')
  expect(defaults).toMatchObject({ scopes: ['workspace'], admission: 'compaction', candidatePool: 'lexical', maxPool: 200 })
  const restricted = ProductContinuumMemory.Config({ mode: 'off', admission: 'explicit', scopes: [] })
  expect(restricted.mode.get()).toBe('off')
  expect(restricted).toMatchObject({ scopes: [], admission: 'explicit' })
})

it.each(['full', 'lite'] as const)('preserves existing %s settings while keeping missing Reflex unable to admit or recall', async (edition) => {
  const h = await fixture(edition, 'user-message', false)
  const { ctx, adapter } = await h.open()
  expect(ctx.configEditor.entries().find(row => row.options.id === 'continuum-memory')?.options).toMatchObject({ config: { maxCandidates: 3 } })
  await ctx.settings.mutate('continuum-memory', [{ op: 'set', path: ['enabled'], value: true }])
  expect(ctx.continuumMemory.state()).toEqual({ enabled: false, mode: 'off', reason: 'reflex-required' })
  const agent = await ctx.agentLoop.create(SessionId('no-reflex-product'), { provider: 'recording', model: 'recording' })
  agent.followup(user('Do not admit this input without Reflex.'))
  await agent.whenIdle()
  expect(agent.session.snapshotEvents().some(event => event.type === 'continuum/memory-record')).toBe(false)
  expect(adapter.requests[0]?.messages.filter(message => message.source?.kind === 'continuum-memory')).toEqual([])
})
