import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { digestArtifactFiles } from './artifact-digest.ts'
import { captureRuntimeBuildSource, RUNTIME_BUILD_MANIFEST_PATH, verifyRuntimeBuildManifest, workspaceRuntimeArtifacts, writeRuntimeBuildManifest } from './runtime-build-manifest.ts'

const roots: string[] = []
const entry = 'apps/cli/lib/bin.js'
const chunk = 'packages/sdk/server/lib/index.js'
const source = { sourceCommit: 'a'.repeat(40), worktreeState: 'dirty' } as const

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-runtime-manifest-'))
  roots.push(root)
  for (const [path, data] of [[entry, 'run'], [chunk, '服务']] as const) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), data)
  }
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('runtime build manifest', () => {
  it('retains the client digest framing and records a separate artifact digest', () => {
    const root = fixture()
    const expected = createHash('sha256').update(`19:${entry}3:run32:${chunk}6:服务`).digest('hex')
    expect(digestArtifactFiles(root, [entry, chunk])).toEqual({ fileCount: 2, sha256: expected })
    const manifest = writeRuntimeBuildManifest(root, [chunk, entry], source)
    expect(manifest).toEqual({ version: 1, ...source, artifactDigest: expected, files: [entry, chunk] })
    expect(JSON.parse(readFileSync(join(root, RUNTIME_BUILD_MANIFEST_PATH), 'utf8'))).toEqual(manifest)
    expect(verifyRuntimeBuildManifest(root, [entry])).toEqual(manifest)
  })

  it('rejects a missing manifest, a missing entry and a changed file', () => {
    const root = fixture()
    expect(() => verifyRuntimeBuildManifest(root, [entry])).toThrow()
    writeRuntimeBuildManifest(root, [chunk], source)
    expect(() => verifyRuntimeBuildManifest(root, [entry])).toThrow(/entry|cover/i)
    writeRuntimeBuildManifest(root, [entry, chunk], source)
    writeFileSync(join(root, chunk), 'different')
    expect(() => verifyRuntimeBuildManifest(root, [entry])).toThrow(/digest/i)
    rmSync(join(root, chunk))
    expect(() => verifyRuntimeBuildManifest(root, [entry])).toThrow()
  })

  it('rejects repeated paths, traversal, and a symlink that leaves the artifact root', () => {
    const root = fixture()
    const outside = fixture()
    symlinkSync(join(outside, chunk), join(root, 'external.js'))
    for (const files of [[entry, entry], [entry, '../external.js'], [entry, 'external.js'], [entry, RUNTIME_BUILD_MANIFEST_PATH]]) {
      expect(() => writeRuntimeBuildManifest(root, files, source)).toThrow()
    }
  })

  it('enumerates workspace runtime output without declarations or build caches', () => {
    const root = fixture()
    mkdirSync(join(root, 'apps/cli/lib/types'), { recursive: true })
    writeFileSync(join(root, 'apps/cli/lib/types/index.js'), 'compiler intermediate')
    writeFileSync(join(root, 'apps/cli/lib/bin.js.map'), '{}')
    writeFileSync(join(root, 'apps/cli/lib/tsconfig.tsbuildinfo'), '{}')
    writeFileSync(join(root, 'apps/cli/package.json'), '{}')
    mkdirSync(join(root, 'deploy'), { recursive: true })
    writeFileSync(join(root, 'deploy/evaluation.patch.yml'), '[]')
    writeFileSync(join(root, 'deploy/longmemeval-v7.patch.yml'), '[]')
    writeFileSync(join(root, 'deploy/.env'), 'ignored')
    expect(workspaceRuntimeArtifacts(root)).toEqual([
      entry, 'apps/cli/package.json', 'deploy/evaluation.patch.yml', 'deploy/longmemeval-v7.patch.yml', chunk,
    ])
    expect(captureRuntimeBuildSource(root)).toEqual({ sourceCommit: null, worktreeState: 'unknown' })
    rmSync(join(root, entry))
    expect(() => workspaceRuntimeArtifacts(root)).toThrow(/missing apps\/cli\/lib\/bin\.js/)
  })

  it('covers shipped JavaScript subpaths without admitting undeclared compiler intermediates', () => {
    const root = fixture()
    const owner = 'packages/core/session'
    const types = `${owner}/lib/types/types.js`
    mkdirSync(join(root, owner, 'lib/types'), { recursive: true })
    writeFileSync(join(root, owner, 'lib/index.js'), 'main')
    writeFileSync(join(root, owner, 'package.json'), JSON.stringify({
      exports: { './types': { default: './lib/types/types.js' } }, files: ['lib/index.js', 'lib/types/**/*.js'],
    }))
    writeFileSync(join(root, types), 'public runtime code')
    writeFileSync(join(root, owner, 'lib/types/types.d.ts'), 'declarations')
    const files = workspaceRuntimeArtifacts(root)
    expect(files).toContain(types)
    expect(files).not.toContain(`${owner}/lib/types/types.d.ts`)
    writeRuntimeBuildManifest(root, files, source)
    writeFileSync(join(root, types), 'changed')
    expect(() => verifyRuntimeBuildManifest(root, [types])).toThrow(/digest/)
  })

  it('writes and checks a targeted delivery through the actual CLI', () => {
    const root = fixture()
    const script = new URL('./runtime-build-manifest.ts', import.meta.url).pathname
    const run = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx/esm', script, '--root', root, ...args], {
      encoding: 'utf8',
    })
    expect(() => run('--file', chunk)).toThrow(/required entry/)
    const written: unknown = JSON.parse(run('--file', chunk, '--file', entry))
    expect(written).toMatchObject({ sourceCommit: null, worktreeState: 'unknown', files: [entry, chunk] })
    expect(JSON.parse(run('--verify'))).toEqual(written)
  })

  it('refreshes the installed workspace artifacts after a targeted update without attributing mixed sources', () => {
    const root = fixture()
    const before = writeRuntimeBuildManifest(root, [entry, chunk], source)
    writeFileSync(join(root, chunk), 'updated runtime chunk')
    const script = new URL('./runtime-build-manifest.ts', import.meta.url).pathname
    const output = execFileSync(process.execPath, ['--import', 'tsx/esm', script, '--root', root, '--workspace-current'], {
      encoding: 'utf8',
    })
    const refreshed = verifyRuntimeBuildManifest(root, [entry])
    expect(JSON.parse(output)).toEqual(refreshed)
    expect(refreshed).toMatchObject({ files: [entry, chunk], sourceCommit: null, worktreeState: 'unknown' })
    expect(refreshed.artifactDigest).not.toBe(before.artifactDigest)
  })

  it('adopts a candidate only after verifying all copied files without replacing the old manifest on failure', () => {
    const origin = fixture()
    const root = fixture()
    const candidate = writeRuntimeBuildManifest(origin, [entry, chunk], source)
    const previous = writeRuntimeBuildManifest(root, [entry, chunk], { sourceCommit: null, worktreeState: 'unknown' })
    const script = new URL('./runtime-build-manifest.ts', import.meta.url).pathname
    const adopt = () => execFileSync(process.execPath, ['--import', 'tsx/esm', script, '--root', root,
      '--adopt', join(origin, RUNTIME_BUILD_MANIFEST_PATH)], { encoding: 'utf8' })
    writeFileSync(join(root, chunk), 'copy incomplete')
    expect(adopt).toThrow(/digest mismatch/)
    expect(JSON.parse(readFileSync(join(root, RUNTIME_BUILD_MANIFEST_PATH), 'utf8'))).toEqual(previous)
    writeFileSync(join(root, chunk), readFileSync(join(origin, chunk)))
    expect(JSON.parse(adopt())).toEqual(candidate)
    expect(verifyRuntimeBuildManifest(root, [entry])).toEqual(candidate)
  })

  it('keeps missing source information distinct from a verified file digest', () => {
    const root = fixture()
    const manifest = writeRuntimeBuildManifest(root, [entry], { sourceCommit: null, worktreeState: 'unknown' })
    expect(verifyRuntimeBuildManifest(root, [entry])).toEqual(manifest)
    expect(manifest.sourceCommit).toBeNull()
    expect(manifest.artifactDigest).toMatch(/^[0-9a-f]{64}$/)
  })
})
