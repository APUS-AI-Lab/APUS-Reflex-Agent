/** Run the complete repository build and bind its client artifacts to their public environment. */

import { spawnSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  CLIENT_BUILD_RECORD_PATH,
  CLIENT_BUILD_PROFILE_SELECTOR,
  clientBuildProcessEnvironment,
  repositoryClientBuildEnvironment,
  resolveClientBuildEnvironment,
  writeClientBuildRecord,
} from './client-build-environment.ts'
import { pnpmInvocation } from './pnpm-invocation.ts'
import { captureRuntimeBuildSource, workspaceRuntimeArtifacts, writeRuntimeBuildManifest } from './runtime-build-manifest.ts'

/** Run one package script through the package manager that invoked this build. */
function runPnpm(args: string[], environment: NodeJS.ProcessEnv): void {
  const invocation = pnpmInvocation(args, environment)
  // Native bundlers can see every host CPU even when the container has a smaller CPU quota.
  const workers = String(availableParallelism())
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: resolve(import.meta.dirname, '..'),
    env: {
      ...environment,
      ROLLDOWN_WORKER_THREADS: environment.ROLLDOWN_WORKER_THREADS ?? workers,
      RAYON_NUM_THREADS: environment.RAYON_NUM_THREADS ?? workers,
      GOMAXPROCS: environment.GOMAXPROCS ?? workers,
    },
    stdio: 'inherit',
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`build: ${args.join(' ')} exited with ${String(result.status ?? result.signal)}`)
  }
}

/** Run the full build selected by `--profile` or `DSH_BUILD_CLIENT_PROFILE`. */
function main(): void {
  const { values } = parseArgs({
    options: { profile: { type: 'string' }, targeted: { type: 'boolean' }, filter: { type: 'string', multiple: true } },
    allowPositionals: false,
  })
  const root = resolve(import.meta.dirname, '..')
  if (values.targeted) {
    if (values.profile !== undefined || values.filter === undefined || values.filter.some(filter => !filter.trim())) {
      throw new Error('targeted runtime build requires --filter and does not accept --profile')
    }
    runPnpm(['exec', 'tsdown', '--env.DSH_BUILD_FACE', 'host',
      ...values.filter.flatMap(filter => ['--filter', filter])], process.env)
    const runtime = writeRuntimeBuildManifest(root, workspaceRuntimeArtifacts(root), { sourceCommit: null, worktreeState: 'unknown' })
    console.log(`build: recorded ${String(runtime.files.length)} workspace runtime artifacts with mixed source identity`)
    return
  }
  if (values.filter !== undefined) throw new Error('--filter is available only for a targeted runtime build')
  const repositoryEnvironment = repositoryClientBuildEnvironment(root, process.env)
  const profile = values.profile ?? process.env[CLIENT_BUILD_PROFILE_SELECTOR]
  const clientEnvironment = resolveClientBuildEnvironment(repositoryEnvironment, profile)
  const buildEnvironment = clientBuildProcessEnvironment(process.env, clientEnvironment)

  const source = captureRuntimeBuildSource(root)
  rmSync(resolve(root, CLIENT_BUILD_RECORD_PATH), { force: true })
  runPnpm(['run', 'build:native-system'], buildEnvironment)
  runPnpm(['run', 'build:lib'], buildEnvironment)
  runPnpm(['run', 'build:web'], buildEnvironment)
  const finalSource = captureRuntimeBuildSource(root)
  const runtime = writeRuntimeBuildManifest(root, workspaceRuntimeArtifacts(root),
    source.sourceCommit === finalSource.sourceCommit && source.worktreeState === finalSource.worktreeState
      ? source : { sourceCommit: null, worktreeState: 'unknown' })
  console.log(`build: recorded ${String(runtime.files.length)} workspace runtime artifacts`)
  const record = writeClientBuildRecord(root, clientEnvironment)
  console.log(
    `build: recorded ${String(record.artifacts.fileCount)} client artifact(s) with ${String(Object.keys(record.environment).length)} public value(s)`,
  )
}

if (import.meta.main) main()
