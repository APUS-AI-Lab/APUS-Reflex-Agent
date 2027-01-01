/** Fail when any L1 label appears verbatim in explicitly supplied trajectory roots. */
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanL1LabelLeakage } from '../packages/experimental/continuum-jev/src/trajectory-leakage.ts'

export async function main(args: readonly string[]): Promise<number> {
  let output: string | undefined
  const roots: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--output') {
      output = args[++index]
      if (output === undefined) throw new TypeError('--output requires a path')
    } else if (args[index] === '--trajectory') {
      const root = args[++index]
      if (root === undefined) throw new TypeError('--trajectory requires a directory')
      roots.push(root)
    } else {
      throw new TypeError(`unknown argument: ${args[index]}`)
    }
  }
  if (roots.length === 0) throw new TypeError('supply at least one --trajectory directory')
  const configRoot = fileURLToPath(new URL('../packages/experimental/continuum-jev/config', import.meta.url))
  const report = await scanL1LabelLeakage(configRoot, roots)
  if (output !== undefined) await writeFile(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  console.log(JSON.stringify({ fileCount: report.fileCount, literalCount: report.literalCount, hitCount: report.hits.length }))
  for (const hit of report.hits) console.log(JSON.stringify(hit))
  return report.hits.length === 0 ? 0 : 1
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  })
}
