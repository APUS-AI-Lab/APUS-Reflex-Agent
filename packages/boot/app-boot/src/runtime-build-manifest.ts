/** Artifact manifest fields and byte verification shared by boot and the build CLI. */
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { digestArtifactFiles } from './artifact-digest.ts'

/** Repository-relative location written after a build and read before loading a verified artifact. */
export const RUNTIME_BUILD_MANIFEST_PATH = '.artifacts/runtime-build-manifest.json'

/** Source identity captured by the builder, not reconstructed by a running service. */
export interface RuntimeBuildSource {
  readonly sourceCommit: string | null
  readonly worktreeState: 'clean' | 'dirty' | 'unknown'
}

/** Exact artifact membership and its digest, independently of source identity. */
export interface RuntimeBuildManifest extends RuntimeBuildSource {
  readonly version: 1
  readonly artifactDigest: string
  readonly files: readonly string[]
}

/** Git SHA-1 or SHA-256 commit recorded at build time. */
export const RUNTIME_SOURCE_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const digestPattern = /^[0-9a-f]{64}$/

/**
 * Read source identity from a manifest record.
 * @param sourceCommit - commit field from the build.
 * @param worktreeState - worktree status field from the build.
 * @returns Validated source identity.
 */
export function validateRuntimeBuildSource(sourceCommit: unknown, worktreeState: unknown): RuntimeBuildSource {
  if ((sourceCommit !== null && (typeof sourceCommit !== 'string' || !RUNTIME_SOURCE_COMMIT.test(sourceCommit)))
    || (worktreeState !== 'clean' && worktreeState !== 'dirty' && worktreeState !== 'unknown')
    || (sourceCommit === null && worktreeState !== 'unknown')) {
    throw new Error('invalid runtime build source identity')
  }
  return { sourceCommit, worktreeState }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string')
}

function isContained(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Validate and sort the delivered artifact paths.
 * @param root - canonical artifact root.
 * @param files - candidate paths relative to the root.
 * @returns Unique portable paths in digest order.
 */
export function runtimeArtifactPaths(root: string, files: readonly string[]): readonly string[] {
  if (files.length === 0) throw new Error('runtime build manifest has no files')
  const unique = new Set<string>()
  for (const file of files) {
    if (typeof file !== 'string' || /[\\:\u0000-\u001f]/.test(file) || file.split('/').some(part => part === '' || part === '.' || part === '..')
      || file.startsWith(`${dirname(RUNTIME_BUILD_MANIFEST_PATH)}/`)) {
      throw new Error('runtime build manifest contains an invalid artifact path')
    }
    if (unique.has(file)) throw new Error(`runtime build manifest repeats ${file}`)
    const path = resolve(root, file)
    const real = realpathSync(path)
    if (!isContained(root, real) || real !== path || !lstatSync(path).isFile()) {
      throw new Error(`runtime build artifact must be a regular file within its root: ${file}`)
    }
    unique.add(file)
  }
  return [...unique].sort()
}

/**
 * Verify artifact membership and bytes, refusing incomplete, stale or malformed manifests.
 * @param root - artifact root.
 * @param requiredFiles - entry or other files the caller is about to consume.
 * @param manifestFile - optional candidate file to verify before installing it.
 * @returns the parsed and verified manifest.
 */
export function verifyRuntimeBuildManifest(
  root: string, requiredFiles: readonly string[] = [], manifestFile = RUNTIME_BUILD_MANIFEST_PATH,
): RuntimeBuildManifest {
  root = realpathSync(root)
  const path = resolve(root, manifestFile)
  if (realpathSync(path) !== path || !statSync(path).isFile()) throw new Error('invalid runtime build manifest file')
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('invalid runtime build manifest')
  const fields = raw as Record<string, unknown>
  const files = fields.files
  if (Object.keys(fields).length !== 5 || fields.version !== 1
    || typeof fields.artifactDigest !== 'string' || !digestPattern.test(fields.artifactDigest)
    || !isStringArray(files)) {
    throw new Error('invalid runtime build manifest fields')
  }
  const source = validateRuntimeBuildSource(fields.sourceCommit, fields.worktreeState)
  const paths = runtimeArtifactPaths(root, files)
  if (paths.some((path, index) => path !== files[index])) throw new Error('runtime build manifest paths are out of order')
  const covered = new Set(paths)
  for (const file of requiredFiles) {
    if (!covered.has(file)) throw new Error(`runtime build manifest does not cover required entry: ${file}`)
  }
  if (digestArtifactFiles(root, paths).sha256 !== fields.artifactDigest) throw new Error('runtime build artifact digest mismatch')
  return { version: 1, ...source, artifactDigest: fields.artifactDigest, files: paths }
}
