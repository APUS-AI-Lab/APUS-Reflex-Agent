import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { boot } from '../src/index.ts'

it('reports only the verified files for the running entry at boot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-node-runtime-identity-'))
  const entry = join(root, 'apps/cli/lib/bin.js')
  const chunk = join(root, 'packages/sdk/server/lib/index.js')
  const config = join(root, 'cordis.yml')
  const manifest = join(root, '.artifacts/runtime-build-manifest.json')
  const artifactDigest = '56e3e667a829f7de2f2028bb2ff727b65fd25abe583be7a927f7cde60dc97608'
  const originalArgv = [...process.argv]
  const read = async () => {
    const ctx = await boot('node-runtime-identity', config)
    try {
      return ctx.get('runtimeFacts')?.artifactIdentity()
    } finally {
      await ctx.fiber.dispose()
    }
  }
  try {
    await mkdir(join(root, 'apps/cli/lib'), { recursive: true })
    await mkdir(join(root, 'packages/sdk/server/lib'), { recursive: true })
    await mkdir(join(root, '.artifacts'))
    await writeFile(entry, 'run')
    await writeFile(chunk, '服务')
    await writeFile(config, '[]\n')
    await writeFile(manifest, JSON.stringify({ version: 1, sourceCommit: 'b'.repeat(40), worktreeState: 'clean',
      artifactDigest, files: ['apps/cli/lib/bin.js', 'packages/sdk/server/lib/index.js'] }))
    process.argv[1] = entry
    vi.stubEnv('DSH_RUNTIME_MANIFEST', manifest)
    vi.stubEnv('DSH_ARTIFACT_DIGEST', '')
    const verified = { artifactDigest, sourceCommit: 'b'.repeat(40), worktreeState: 'clean' }
    const unknown = { artifactDigest: 'unverified', sourceCommit: 'unverified', worktreeState: 'unknown' }
    expect(await read()).toEqual(verified)
    const unlisted = join(root, 'unlisted.js')
    await writeFile(unlisted, 'run')
    process.argv[1] = unlisted
    expect(await read()).toEqual(unknown)
    process.argv[1] = entry
    vi.stubEnv('DSH_ARTIFACT_DIGEST', '3'.repeat(64))
    expect(await read()).toEqual(unknown)
    vi.stubEnv('DSH_ARTIFACT_DIGEST', '')
    await writeFile(chunk, 'changed')
    expect(await read()).toEqual(unknown)
    vi.stubEnv('DSH_RUNTIME_MANIFEST', '')
    expect(await read()).toEqual(unknown)
  } finally {
    process.argv.splice(0, process.argv.length, ...originalArgv)
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})
