/** Test-only launcher for the Python source worker. */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Launch the real source worker under Python isolated mode without installing a package.
 * @param root - Test-owned temporary directory removed by the caller.
 * @returns Path to the executable that loads the source tree with the worker's usual arguments.
 */
export async function pythonLauncher(root: string): Promise<string> {
  const source = fileURLToPath(new URL('../../../../python/continuum-normalization/src/', import.meta.url))
  const program = `import sys; sys.path.insert(0, ${JSON.stringify(source)}); from dsh_continuum_normalization.worker import main; main()`
  await writeFile(join(root, 'worker.py'), program)
  const launcher = join(root, 'python-worker')
  await writeFile(launcher, '#!/bin/sh\nshift 4\nexec python3 -I -B "$(dirname "$0")/worker.py" "$@"\n', { mode: 0o755 })
  return launcher
}
