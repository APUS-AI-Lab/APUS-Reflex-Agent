/** Runtime artifact facts captured before the profile mounts its plugins. */
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { RUNTIME_BUILD_MANIFEST_PATH, verifyRuntimeBuildManifest, type RuntimeBuildSource } from './runtime-build-manifest.ts'

/** The startup artifact identity, independent of feature configuration and model routing. */
export interface RuntimeArtifactIdentity {
  readonly sourceCommit: string
  readonly worktreeState: RuntimeBuildSource['worktreeState']
  readonly artifactDigest: string
}

const unverified: RuntimeArtifactIdentity = {
  sourceCommit: 'unverified', worktreeState: 'unknown', artifactDigest: 'unverified',
}
const processInstance = randomUUID()

function readArtifactIdentity(env: NodeJS.ProcessEnv, entry: string | undefined): RuntimeArtifactIdentity {
  const manifest = env.DSH_RUNTIME_MANIFEST?.trim()
  if (!manifest || !entry) return unverified
  const declared = env.DSH_ARTIFACT_DIGEST?.trim()
  try {
    const path = resolve(manifest)
    const root = realpathSync(dirname(dirname(path)))
    if (resolve(root, RUNTIME_BUILD_MANIFEST_PATH) !== path) return unverified
    const launched = relative(root, realpathSync(entry)).split(sep).join('/')
    const verified = verifyRuntimeBuildManifest(root, [launched])
    if (declared && declared !== verified.artifactDigest) return unverified
    return {
      sourceCommit: verified.sourceCommit ?? 'unverified',
      worktreeState: verified.worktreeState,
      artifactDigest: verified.artifactDigest,
    }
  } catch (error: unknown) {
    // A missing manifest or changed delivery does not prevent non-evaluation use.
    void error
    return unverified
  }
}

/** Holds facts for one booted profile; startup verifies the bytes once. */
export class RuntimeFactsRegistry {
  /** The deployment's explicit instance name or a process-local identifier. */
  readonly instanceId: string
  private readonly artifact: RuntimeArtifactIdentity

  constructor() {
    const declared = process.env.DSH_INSTANCE_ID?.trim()
    this.instanceId = declared !== undefined && /^[A-Za-z0-9_.-]{1,128}$/.test(declared) ? declared : processInstance
    this.artifact = readArtifactIdentity(process.env, process.argv[1])
  }

  /**
   * Return the artifact identity verified when this profile started, or the unverified identity.
   * @returns Artifact identity verified at boot, without exposing the local paths.
   */
  artifactIdentity(): RuntimeArtifactIdentity {
    return { ...this.artifact }
  }
}
