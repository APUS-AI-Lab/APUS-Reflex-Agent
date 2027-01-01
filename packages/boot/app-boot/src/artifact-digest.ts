/** Stable digest framing for sorted delivered files. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Hash the exact paths and bytes of a caller-selected artifact set.
 * @param root - directory containing the artifacts.
 * @param orderedPaths - normalized relative paths in the caller's sorted order.
 * @returns the number of files and the framed SHA-256 digest.
 */
export function digestArtifactFiles(root: string, orderedPaths: readonly string[]): { fileCount: number; sha256: string } {
  const digest = createHash('sha256')
  for (const path of orderedPaths) {
    const content = readFileSync(resolve(root, path))
    digest.update(`${Buffer.byteLength(path)}:`)
    digest.update(path)
    digest.update(`${content.byteLength}:`)
    digest.update(content)
  }
  return { fileCount: orderedPaths.length, sha256: digest.digest('hex') }
}
