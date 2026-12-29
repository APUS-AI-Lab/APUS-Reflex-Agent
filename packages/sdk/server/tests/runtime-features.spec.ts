import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import ContinuumMemory from '@deepseek-ai/dsh-continuum'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { expect, it } from 'vitest'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import type { InitializeResult } from '@deepseek-ai/dsh-sdk-protocol'
import { HarnessSdkJsonRpcServer } from '../src/index.ts'

async function initializeWith(memoryEnabled: boolean, reflex: 'enabled' | 'disabled' | 'absent'): Promise<InitializeResult> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-runtime-features-'))
  const ctx = new Context()
  let server: HarnessSdkJsonRpcServer | undefined
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    ctx.llm.registerAdapter(['recording'], new MockAdapter([]))
    if (reflex !== 'absent') {
      ctx.provide('jev', {
        isEnabled: () => reflex === 'enabled',
        providerInfo: () => undefined, lookup: () => undefined,
      } as never)
    }
    if (memoryEnabled) {
      await ctx.plugin(ContinuumMemory, {
        enabled: true, mode: 'active', admission: 'user-message', scopes: ['workspace'],
      })
    }
    server = new HarnessSdkJsonRpcServer(ctx, {
      request: async () => { throw new Error('unexpected host request') }, notify: () => {},
    })
    return await server.initialize({ cwd: root, provider: 'recording', model: 'recording' })
  } finally {
    await server?.shutdown()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
}

it('reports the memory feature from the runtime that actually mounted it', async () => {
  expect((await initializeWith(false, 'absent')).runtimeFeatures).toEqual({ memory: false, decisions: false })
  expect((await initializeWith(true, 'absent')).runtimeFeatures).toEqual({ memory: false, decisions: false })
  // Continuum requires a mounted Reflex binding; the binding's own on/off
  // switch is reported separately as `decisions`.
  expect((await initializeWith(true, 'disabled')).runtimeFeatures).toEqual({ memory: true, decisions: false })
  expect((await initializeWith(true, 'enabled')).runtimeFeatures).toEqual({ memory: true, decisions: true })
  expect((await initializeWith(false, 'enabled')).runtimeFeatures).toEqual({ memory: false, decisions: true })
})
