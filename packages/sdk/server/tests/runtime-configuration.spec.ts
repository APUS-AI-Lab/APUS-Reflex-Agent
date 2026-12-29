import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import ContinuumMemory from '@deepseek-ai/dsh-continuum'
import { describe, expect, it, vi } from 'vitest'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

const runtimeConfig = `
- id: loop
  name: cordis:loop
  config: { agents: [] }
- id: memory
  name: cordis:memory
  config:
    enabled: !!js 'JSON.parse(runtimeFixture).enabled'
    mode: !!js 'JSON.parse(runtimeFixture).mode'
    admission: user-message
    executionAdmission: verified
    historyRetainTokens: 1234
    scopes: [workspace]
`

const fixtureArtifactDigest = '56e3e667a829f7de2f2028bb2ff727b65fd25abe583be7a927f7cde60dc97608'

async function initialize(mode: 'off' | 'shadow' | 'active', selectorMode: 'off' | 'shadow' | 'active') {
  const root = await mkdtemp(join(tmpdir(), 'dsh-runtime-configuration-'))
  const path = join(root, 'cordis.yml')
  const config = JSON.stringify({ mode: mode === 'off' ? 'active' : mode, enabled: mode !== 'off' })
  const originalArgv = [...process.argv]
  try {
    vi.stubEnv('DSH_INSTANCE_ID', 'sdk-fixture-1')
    vi.stubEnv('DSH_ARTIFACT_DIGEST', '')
    vi.stubEnv('DSH_RUNTIME_MANIFEST', '')
    if (mode === 'active') {
      await mkdir(join(root, 'apps/cli/lib'), { recursive: true })
      await mkdir(join(root, 'packages/sdk/server/lib'), { recursive: true })
      await mkdir(join(root, '.artifacts'))
      const entry = join(root, 'apps/cli/lib/bin.js')
      await writeFile(entry, 'run')
      await writeFile(join(root, 'packages/sdk/server/lib/index.js'), '服务')
      const manifest = join(root, '.artifacts/runtime-build-manifest.json')
      await writeFile(manifest, JSON.stringify({ version: 1, sourceCommit: 'b'.repeat(40), worktreeState: 'clean',
        artifactDigest: fixtureArtifactDigest, files: ['apps/cli/lib/bin.js', 'packages/sdk/server/lib/index.js'] }))
      process.argv[1] = entry
      vi.stubEnv('DSH_RUNTIME_MANIFEST', manifest)
    }
    // Interpolate literal fixture input without touching the worker's environment.
    await writeFile(path, runtimeConfig.replaceAll('runtimeFixture', JSON.stringify(config)))
    const ctx = await boot('sdk-runtime-configuration', path, [], async (ctx) => {
      await mountAgentLoopTestDependencies(ctx)
      ctx.llm.registerAdapter(['recording'], new MockAdapter([]))
      Object.assign(ctx.loader.builtins, { loop: AgentLoop, memory: ContinuumMemory })
      ctx.provide('jev', { isEnabled: () => selectorMode !== 'off' })
      ctx.provide('continuumMemorySelector', {
        runtimeConfiguration: () => ({ mode: selectorMode, selection: selectorMode === 'active' ? 'threshold' : 'rank', minRelevance: 0.82 }),
      })
    })
    const server = new HarnessSdkJsonRpcServer(ctx, {
      request: async () => { throw new Error('unexpected SDK host request') }, notify: () => {},
    })
    try {
      return await server.initialize({ cwd: root, provider: 'recording', model: 'recording', maxTokens: 512 })
    } finally {
      await server.shutdown()
      await ctx.fiber.dispose()
    }
  } finally {
    process.argv.splice(0, process.argv.length, ...originalArgv)
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
}

describe('SDK configuration facts', () => {
  it.each([
    { memory: 'off', selector: 'off', active: false, decisions: false, selection: 'rank' },
    { memory: 'shadow', selector: 'shadow', active: false, decisions: true, selection: 'rank' },
    { memory: 'active', selector: 'active', active: true, decisions: true, selection: 'threshold' },
  ] as const)('reports resolved $memory memory and $selector selection configuration', async (sample) => {
    const result = await initialize(sample.memory, sample.selector)
    expect(result.runtimeFeatures).toEqual({ memory: sample.active, decisions: sample.decisions })
    expect(result.runtimeConfiguration).toEqual({
      version: 1,
      memory: { mode: sample.memory, enabled: sample.memory !== 'off', admission: 'user-message', executionAdmission: 'verified', historyRetainTokens: 1234 },
      jev: { enabled: sample.decisions, mode: sample.selector, selection: sample.selection, minRelevance: 0.82 },
    })
    expect(result.deploymentFacts).toEqual({
      version: 1,
      instanceId: 'sdk-fixture-1',
      sourceCommit: sample.active ? 'b'.repeat(40) : 'unverified',
      worktreeState: sample.active ? 'clean' : 'unknown',
      artifactDigest: sample.active ? fixtureArtifactDigest : 'unverified',
      historyMode: sample.active ? 'continuum-active' : 'native',
      runtimeConfiguration: result.runtimeConfiguration,
      initializedRoute: { provider: 'recording', model: 'recording', outputBudget: 512 },
    })
  })
})
