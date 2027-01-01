import { chmod, mkdtemp, lstat, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { expect, it } from 'vitest'
import * as sdk from '../src/index.ts'

class FixtureAdapter extends LlmAdapter {
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model }
  }

  override async * stream(): AsyncIterable<never> {}
}

it('connects a private SDK caller without taking ownership of its initialized host', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-e-'))
  const ctx = new Context()
  const path = join(dir, 'sdk.sock')
  let listener: Awaited<ReturnType<typeof sdk.listenEmbeddedSdk>> | undefined
  try {
    await mountAgentLoopTestDependencies(ctx)
    ctx.llm.registerAdapter(['fixture'], new FixtureAdapter())
    const initialize = { cwd: dir, provider: 'fixture', model: 'fixed' }
    const options = {
      path,
      initialize,
      server: { sessionScope: { ownsRoot: () => false, canRead: async () => false } },
    }
    await chmod(dir, 0o750)
    await expect(sdk.listenEmbeddedSdk(ctx, options)).rejects.toThrow(/deny group and other access/)
    await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' })
    await chmod(dir, 0o700)
    listener = await sdk.listenEmbeddedSdk(ctx, options)
    expect((await lstat(path)).mode & 0o777).toBe(0o600)
    const socket = createConnection(path)
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    const client = new JsonRpcLineTransport(socket, socket)
    client.start()
    try {
      await expect(client.request('initialize', { ...initialize, model: 'override' })).rejects.toThrow(/fixed deployment/)
      await expect(client.request('initialize', initialize)).resolves.toMatchObject({
        serverInfo: { name: 'deepseek-harness-sdk-runtime' },
      })
      await expect(client.request('shutdown', {})).rejects.toThrow(/does not own the host/)
    } finally {
      client.close()
      socket.destroy()
    }
    await listener.close()
    await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(ctx.llm.resolveModelInfo('fixture', 'fixed')).resolves.toMatchObject({ id: 'fixed' })
  } finally {
    await listener?.close()
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
