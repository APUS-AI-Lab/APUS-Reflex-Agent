import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { globSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { digestArtifactFiles } from './artifact-digest.ts'
import {
  RUNTIME_BUILD_MANIFEST_PATH,
  RUNTIME_SOURCE_COMMIT,
  runtimeArtifactPaths,
  validateRuntimeBuildSource,
  verifyRuntimeBuildManifest,
  type RuntimeBuildManifest,
  type RuntimeBuildSource,
} from '../packages/boot/app-boot/src/runtime-build-manifest.ts'

export { RUNTIME_BUILD_MANIFEST_PATH, verifyRuntimeBuildManifest }
export type { RuntimeBuildManifest, RuntimeBuildSource }

/**
 * Write the exact artifact set atomically, then read and validate the published manifest.
 * @param root - artifact root.
 * @param files - delivered files relative to that root, excluding the manifest.
 * @param source - source identity captured by the build caller.
 * @returns the verified published manifest.
 */
export function writeRuntimeBuildManifest(root: string, files: readonly string[], source: RuntimeBuildSource): RuntimeBuildManifest {
  root = realpathSync(root)
  const identity = validateRuntimeBuildSource(source.sourceCommit, source.worktreeState)
  const paths = runtimeArtifactPaths(root, files)
  const manifest: RuntimeBuildManifest = {
    version: 1, ...identity, artifactDigest: digestArtifactFiles(root, paths).sha256, files: paths,
  }
  return publishRuntimeBuildManifest(root, manifest)
}

/** Publish the already-computed digest; never rehash changed bytes under the candidate's source identity. */
function publishRuntimeBuildManifest(root: string, manifest: RuntimeBuildManifest): RuntimeBuildManifest {
  root = realpathSync(root)
  const path = resolve(root, RUNTIME_BUILD_MANIFEST_PATH)
  mkdirSync(dirname(path), { recursive: true })
  if (realpathSync(dirname(path)) !== dirname(path)) throw new Error('runtime build manifest directory must not be a symlink')
  const temp = `${path}.${randomUUID()}.tmp`
  writeFileSync(temp, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' })
  try {
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
  return verifyRuntimeBuildManifest(root)
}

/** Main Node entry delivered by the workspace build. */
export const WORKSPACE_RUNTIME_ENTRY = 'apps/cli/lib/bin.js'

const runtimeOutputPatterns = [
  'apps/cli/lib/**/*', 'apps/desktop-host/lib/**/*',
  'packages/*/*/lib/**/*', 'vendor/*/lib/**/*', 'native/system/packages/*/lib/**/*',
  'python/sdk/src/deepseek_harness/**/*.py',
  'deploy/evaluation.patch.yml', 'deploy/evaluation-cjoff.patch.yml', 'deploy/longmemeval-v7.patch.yml',
  'deploy/system3/runtime.patch.yml',
]

/**
 * Enumerate runtime files delivered by the complete workspace build.
 * @param root - repository checkout containing the built packages.
 * @returns workspace runtime output, package manifests, and the Python SDK sources.
 */
export function workspaceRuntimeArtifacts(root: string): readonly string[] {
  const files = new Set<string>()
  for (const match of globSync(runtimeOutputPatterns, { cwd: root, exclude: ['**/node_modules/**', '**/__pycache__/**', '**/lib/types/**'] })) {
    const path = match.replaceAll('\\', '/')
    if (/\.(?:map|tsbuildinfo|d\.ts)$/.test(path) || !statSync(resolve(root, path)).isFile()) continue
    files.add(path)
    const lib = path.indexOf('/lib/')
    if (lib > 0) {
      const manifest = `${path.slice(0, lib)}/package.json`
      if (files.has(manifest) || !statSync(resolve(root, manifest), { throwIfNoEntry: false })?.isFile()) continue
      files.add(manifest)
      // Some public subpaths and their relative imports ship as JS under lib/types, beside the declarations.
      const metadata: unknown = JSON.parse(readFileSync(resolve(root, manifest), 'utf8'))
      if (metadata !== null && typeof metadata === 'object' && 'files' in metadata
        && Array.isArray(metadata.files) && metadata.files.includes('lib/types/**/*.js')) {
        const owner = path.slice(0, lib)
        for (const shipped of globSync('lib/types/**/*.js', { cwd: resolve(root, owner), exclude: ['**/node_modules/**'] })) {
          files.add(`${owner}/${shipped.replaceAll('\\', '/')}`)
        }
      }
    }
  }
  if (!files.has(WORKSPACE_RUNTIME_ENTRY)) throw new Error(`workspace build is missing ${WORKSPACE_RUNTIME_ENTRY}`)
  return [...files].sort()
}

/**
 * Capture source facts at build time. A copied source tree without Git remains unverified.
 * @param root - repository checkout or copied build context.
 * @returns Git commit and worktree status, or an unknown source when Git cannot prove them.
 */
export function captureRuntimeBuildSource(root: string): RuntimeBuildSource {
  const git = (...args: string[]): string => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
  try {
    if (realpathSync(git('rev-parse', '--show-toplevel')) !== realpathSync(root)) return { sourceCommit: null, worktreeState: 'unknown' }
    const sourceCommit = git('rev-parse', '--verify', 'HEAD')
    if (!RUNTIME_SOURCE_COMMIT.test(sourceCommit)) return { sourceCommit: null, worktreeState: 'unknown' }
    return { sourceCommit, worktreeState: git('status', '--porcelain=v1', '--untracked-files=normal') === '' ? 'clean' : 'dirty' }
  } catch (error: unknown) {
    // Exported source trees need not contain a working Git checkout.
    void error
    return { sourceCommit: null, worktreeState: 'unknown' }
  }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' }, verify: { type: 'boolean' },
      file: { type: 'string', multiple: true }, entry: { type: 'string', multiple: true },
      'workspace-current': { type: 'boolean' }, adopt: { type: 'string' },
    },
  })
  const modes = [values.verify === true, values['workspace-current'] === true, values.adopt !== undefined, values.file !== undefined]
  if (modes.filter(Boolean).length > 1) throw new Error('choose one runtime manifest operation')
  const root = resolve(values.root ?? resolve(import.meta.dirname, '..'))
  const required = values.entry ?? [WORKSPACE_RUNTIME_ENTRY]
  if (values.adopt !== undefined) {
    const candidate = verifyRuntimeBuildManifest(root, required, resolve(values.adopt))
    console.log(JSON.stringify(publishRuntimeBuildManifest(root, candidate)))
    return
  }
  if (values.verify) {
    console.log(JSON.stringify(verifyRuntimeBuildManifest(root, required)))
    return
  }
  // An installed workspace may mix artifacts from several builds.
  const files = values['workspace-current'] ? workspaceRuntimeArtifacts(root) : values.file
  if (files === undefined) throw new Error('pass each delivered artifact with --file, or use --workspace-current after an update')
  if (!required.every(entry => files.includes(entry))) throw new Error('runtime build manifest does not cover every required entry')
  const manifest = writeRuntimeBuildManifest(root, files, { sourceCommit: null, worktreeState: 'unknown' })
  console.log(JSON.stringify(manifest))
}

if (import.meta.main) main()
