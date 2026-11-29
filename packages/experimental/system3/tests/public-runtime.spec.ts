/** Startup and privacy policy for the System3 row shipped in the deployment overlay. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Entry } from '@deepseek-ai/cordis-plugin-loader'
import type { Context } from '@deepseek-ai/cordis'
import { boot, loadOptionalPatches, StartupError } from '@deepseek-ai/dsh-app-boot'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import System3 from '../src/index.ts'

beforeEach(() => { vi.stubEnv('SYSTEM3_SESSION_DATA_CLASSES', undefined) })
afterEach(() => { vi.unstubAllEnvs() })

function effectiveConfig(entry: Entry | undefined): Record<string, unknown> {
  if (entry === undefined) throw new Error('System3 Loader entry is missing')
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
  return visit(entry.options.config ?? {}) as Record<string, unknown>
}

async function start(override?: { disabled?: boolean; config?: Record<string, unknown> }, overlayPath = fileURLToPath(new URL('../../../../deploy/system3/runtime.patch.yml', import.meta.url))) {
  const root = mkdtempSync(join(tmpdir(), 'system3-public-runtime-'))
  let context: Context | undefined = undefined
  onTestFinished(async () => {
    await context?.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const path = join(root, 'cordis.yml')
  writeFileSync(path, '[]\n')
  const patches = loadOptionalPatches('test', overlayPath) ?? []
  const entry = patches.flatMap(patch => patch.insert ?? []).find(candidate => candidate.id === 'system3')
  if (entry === undefined) throw new Error('deployment overlay has no System3 entry')
  // Other deployment rows own generation and network providers; this suite checks the unchanged System3 row.
  context = await boot('test', path, [
    { insert: [{ ...entry, name: 'cordis:system3' }] },
    ...override === undefined ? [] : [{ id: 'system3', ...override }],
  ], (ctx) => { ctx.loader.builtins.system3 = System3 })
  return context
}

it.each([undefined, ''])('defaults the Web System3 data class to workspace when the environment is %j', async (value) => {
  vi.stubEnv('SYSTEM3_SESSION_DATA_CLASSES', value)
  const ctx = await start()
  const entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'system3')
  expect(entry?.disabled).toBe(false)
  expect(effectiveConfig(entry)).toMatchObject({
    approvedRemoteDataClasses: ['workspace'],
    reflexContext: { sessionDataClasses: ['workspace'] },
    reflexSupervision: { sessionDataClasses: ['workspace'] },
    taskFrame: { sessionDataClasses: ['workspace'] },
    completionReview: { mode: 'active', yes: 0.5, no: 0.3, deadlineMs: 15000, sessionDataClasses: ['workspace'] },
    skillSelection: { maxCandidates: 25, sessionDataClasses: ['workspace'] },
    prefetch: {
      mode: 'active', yes: 0.5, no: 0.3, deadlineMs: 8000, sessionDataClasses: ['workspace'],
      maxItemBytes: 2048, maxTotalBytes: 8192, maxSourceFiles: 30, maxSearchTerms: 3, commandTimeoutMs: 1000,
    },
    entryRouting: {
      sessionDataClasses: ['workspace'], baseline: { dataClasses: ['workspace'] },
      candidates: [
        { id: 'fast', dataClasses: ['workspace'] }, { id: 'reasoning', dataClasses: ['workspace'] }, { id: 'codex', dataClasses: ['workspace'] },
      ],
    },
  })
  expect(ctx.get('system3')).toBeDefined()
})

it('keeps System3 disabled when classification is explicitly null', async () => {
  vi.stubEnv('SYSTEM3_SESSION_DATA_CLASSES', 'null')
  const ctx = await start()
  expect(ctx.get('system3')).toBeUndefined()
  expect([...ctx.loader.entries()].find(entry => entry.options.id === 'system3')?.disabled).toBe(true)
})

it.each(['[]', '{', '   ', '["unknown-class"]', '"workspace"'])('rejects explicitly invalid classification %s at startup', async (value) => {
  vi.stubEnv('SYSTEM3_SESSION_DATA_CLASSES', value)
  await expect(start()).rejects.toBeInstanceOf(StartupError)
})

it('mounts the classified deployment and enforces approved route identities and data classes', async () => {
  vi.stubEnv('SYSTEM3_SESSION_DATA_CLASSES', '["workspace"]')
  const ctx = await start()
  const service = ctx.get('system3')
  expect(service).toBeDefined()
  expect(service?.route([{ id: 'fast', executionDomain: 'network', dataClasses: ['workspace'] }]).selected?.id).toBe('fast')
  expect(service?.route([{ id: 'fast', executionDomain: 'network', dataClasses: ['secret'] }]).selected).toBeUndefined()
  expect(service?.route([{ id: 'unapproved', executionDomain: 'network', dataClasses: ['workspace'] }]).selected).toBeUndefined()
})

it('loads a Web Skill group size that fits the chat-completions alphabet with abstain', async () => {
  vi.stubEnv('SYSTEM3_SESSION_DATA_CLASSES', '["workspace"]')
  const ctx = await start()
  const entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'system3')
  expect(entry?.options.config).toMatchObject({ skillSelection: { maxCandidates: 25 } })
})

it('loads evaluation System3 decisions without adding the blocked SDK entry route', async () => {
  const path = fileURLToPath(new URL('../../../../deploy/evaluation.patch.yml', import.meta.url))
  const ctx = await start(undefined, path)
  const entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'system3')
  expect(ctx.get('system3')).toBeDefined()
  const config = effectiveConfig(entry)
  expect(config).toMatchObject({
    approvedRemoteIds: ['jev'],
    approvedRemoteDataClasses: ['workspace'],
    jevRouteId: 'jev',
    skillSelection: { sessionDataClasses: ['workspace'], maxCandidates: 15, deadlineMs: 3000 },
    taskFrame: { mode: 'active', yes: 0.5, no: 0.3, deadlineMs: 8000, sessionDataClasses: ['workspace'], maxItems: 8, maxMessageChars: 600, interjection: 'active' },
    reflexContext: { mode: 'active', sessionDataClasses: ['workspace'], compactionSweep: { mode: 'active' } },
    reflexSupervision: { mode: 'active', sessionDataClasses: ['workspace'] },
    processSupervision: {
      mode: 'advise',
      verifyPattern: String.raw`\b(pytest|unittest|vitest|jest|go test|cargo (test|build)|(npm|pnpm|yarn)( run)? (test|build|typecheck)|tsc|make (test|check|build))\b`,
      failurePattern: String.raw`\bFAILED\b|\b[1-9][0-9]* (failed|errors?)\b|No module named|No such file or directory|Permission denied|command not found|Traceback \(most recent call last\)|npm ERR!|\bfatal: |exit code:? [1-9]`,
    },
    outputFolding: {
      mode: 'active',
      commandPattern: String.raw`\b(pytest|unittest|vitest|jest|mocha|go test|cargo (test|build)|(npm|pnpm|yarn|bun)( run)? (test|build|typecheck)|tsc|make (test|check|build))\b`,
    },
    completionReview: { mode: 'active', sessionDataClasses: ['workspace'] },
    prefetch: { mode: 'active', sessionDataClasses: ['workspace'] },
  })
  const supervision = config.processSupervision as { verifyPattern: string; failurePattern: string }
  const folding = config.outputFolding as { commandPattern: string }
  expect(new RegExp(supervision.verifyPattern).test('pnpm exec vitest run')).toBe(true)
  expect(new RegExp(supervision.failurePattern).test('vitest FAILED')).toBe(true)
  expect(new RegExp(folding.commandPattern).test('pnpm exec vitest run')).toBe(true)
  expect(config).not.toHaveProperty('entryRouting')
})

it('preserves a config-only local profile without a remote classification field', async () => {
  const ctx = await start({ config: { privacyMode: 'local-only' } })
  const service = ctx.get('system3')
  expect(service).toBeDefined()
  expect(service?.route([{ id: 'local', executionDomain: 'local', dataClasses: ['workspace'] }]).selected?.id).toBe('local')
  expect(service?.route([{ id: 'fast', executionDomain: 'network', dataClasses: ['workspace'] }]).selected).toBeUndefined()
})

it('uses an existing config-only remote policy instead of deployment environment defaults', async () => {
  vi.stubEnv('SYSTEM3_SESSION_DATA_CLASSES', 'invalid environment ignored by profile')
  const ctx = await start({ config: {
    privacyMode: 'controlled', approvedRemoteIds: ['custom'], approvedRemoteDataClasses: ['public'],
  } })
  const service = ctx.get('system3')
  expect(service).toBeDefined()
  expect(service?.route([{ id: 'custom', executionDomain: 'network', dataClasses: ['public'] }]).selected?.id).toBe('custom')
  expect(service?.route([{ id: 'custom', executionDomain: 'network', dataClasses: ['workspace'] }]).selected).toBeUndefined()
})

it('rejects an explicitly enabled deployment with explicit null classification', async () => {
  vi.stubEnv('SYSTEM3_SESSION_DATA_CLASSES', 'null')
  await expect(start({ disabled: false })).rejects.toBeInstanceOf(StartupError)
})

it('honors explicit disable even when the unused deployment classification is invalid', async () => {
  vi.stubEnv('SYSTEM3_SESSION_DATA_CLASSES', '{')
  const ctx = await start({ disabled: true })
  expect(ctx.get('system3')).toBeUndefined()
})
