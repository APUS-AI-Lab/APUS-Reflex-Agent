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
import Jev from '../../apus-dsh-jev-plugin/src/index.ts'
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
    bundlePatch = bundlePatch.replace('        candidatePool: all\n', '        candidatePool: lexical\n')
      .replace('        maxPool: 200\n', '        maxPool: 24\n')
    if (!bundlePatch.includes('candidatePool: lexical') || !bundlePatch.includes('maxPool: 24')) {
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
  const open = async () => {
    const profile: ProfileContext = { name: 'test', startedBundles: ['test-bundle', packageName], dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor: join(home, 'package.json'), cwd: home, home,
      overlays: [...loadOverlayPatches('test', editionPath), ...deploymentEntries.length > 0 ? [{ insert: deploymentEntries }] : []], telemetryDisabledEnv: undefined }
    const patches = readProfilePatches('test', profile)
    const ctx = await boot('test', join(dir, 'cordis.yml'), patches, (ctx) => {
      ctx.provide('profileContext', profile)
      ctx.provide('appReady', { onReady: (listener: () => void) => { listener(); return () => {} } })
      Object.assign(ctx.loader.builtins, { editor: ConfigEditor, settings: Settings, projection: SessionProjectionRegistry,
        llm: LlmRuntime, sessions: SessionStore, persistence: JsonlSessionPersistence, prompt: SystemPrompt, tools: ToolRuntime,
        agents: AgentRegistry, loop: AgentLoop, jev: Jev, memory: ProductContinuumMemory,
        selector: ContinuumJevPlugin, query: ReadOnlyQuery, office: { apply() {} } })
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
    candidatePool: 'all',
    scopes: ['workspace'],
    maxCandidates: 8,
    maxPool: 200,
    maxExcerptBytes: 2048,
    maxTotalBytes: 8192,
  })
  expect(effectiveConfig(entries.find(entry => entry.options.id === 'continuum-jev'))).toMatchObject({
    mode: 'active',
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
  expect(ctx.get('continuumMemorySelector')).toBeDefined()
  expect(ctx.get('continuumMemoryAdmitter')).toBeDefined()
})

it('loads active Continuum defaults and the system-one Provider in the Web runtime overlay', async () => {
  stubWebEnvironment()
  const h = await fixture('lite', false, true, true)
  const { ctx } = await h.open()
  const entries = [...ctx.loader.entries()]
  expect(effectiveConfig(entries.find(entry => entry.options.id === 'continuum-memory'))).toMatchObject({
    enabled: true,
    mode: 'active',
    admission: 'user-message',
    executionAdmission: 'verified',
    candidatePool: 'all',
    scopes: ['workspace'],
    maxCandidates: 8,
    maxPool: 200,
    maxExcerptBytes: 2048,
    maxTotalBytes: 8192,
  })
  expect(effectiveConfig(entries.find(entry => entry.options.id === 'continuum-jev'))).toMatchObject({
    mode: 'active',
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

it('loads evaluation Continuum defaults through the product Loader', async () => {
  vi.stubEnv('JEV_ENDPOINT', 'http://127.0.0.1:1')
  vi.stubEnv('JEV_MODEL', 'evaluation-fixture')
  onTestFinished(() => { vi.unstubAllEnvs() })
  const h = await fixture('lite', false, true, false, true)
  const { ctx } = await h.open()
  const entries = [...ctx.loader.entries()]
  expect(effectiveConfig(entries.find(entry => entry.options.id === 'continuum-memory'))).toMatchObject({
    enabled: true,
    mode: 'active',
    admission: 'user-message',
    executionAdmission: 'verified',
    candidatePool: 'all',
    maxPool: 200,
    scopes: ['workspace'],
  })
  expect(effectiveConfig(entries.find(entry => entry.options.id === 'continuum-jev'))).toMatchObject({
    mode: 'active',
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
    && message.content.some(block => block.type === 'text' && block.text.includes('ORBIT-731')))).toBe(true)
})

it('keeps Core defaults unchanged and accepts explicit product restrictions', () => {
  expect(ContinuumConfig({}).enabled.get()).toBe(false)
  expect(ContinuumConfig({})).toMatchObject({ scopes: [], admission: 'explicit', candidatePool: 'lexical' })
  expect(ContinuumConfig({}).mode.get()).toBe('off')
  const defaults = ProductContinuumMemory.Config({ enabled: true })
  expect(defaults.mode.get()).toBe('active')
  expect(defaults).toMatchObject({ scopes: ['workspace'], admission: 'compaction', candidatePool: 'all', maxPool: 200 })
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
