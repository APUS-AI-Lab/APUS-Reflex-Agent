import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { expect, it } from 'vitest'
import * as sdk from '../src/index.ts'

it('keeps durable SDK ownership and refuses to claim an existing Web session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-owner-'))
  const ctx = new Context()
  const webRoot = SessionId('web-root')
  const sdkRoot = SessionId('sdk-root')
  const child = SessionId('sdk-child')
  let backend = new JsonStorageBackend(join(dir, 'owners'))
  const openUnit = () => backend.kv.open({ name: 'sdk_ownership', version: 1,
    tables: ['roots'], hasGlobal: false, layout: 'per-record' })
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(JsonlSessionPersistence, { root: join(dir, 'sessions') })
    const web = ctx.sessions.create(webRoot)
    const coldRoot = SessionId('cold-web-root')
    const coldWeb = ctx.sessions.prepare(coldRoot)
    const coldWebWriter = await ctx.sessionPersistence.create(coldWeb.header)
    await coldWebWriter.flush()
    await coldWebWriter.close()
    expect((await ctx.sessionPersistence.stat(coldRoot))?.header.id).toBe(coldRoot)
    const owner = await sdk.EmbeddedSdkOwnership.open(ctx, await openUnit())
    const competing = SessionId('pending-web-root')
    const entered = Promise.withResolvers<undefined>()
    const settle = Promise.withResolvers<undefined>()
    const webCreate = owner.withWebCreation(competing, async () => {
      entered.resolve(undefined)
      await settle.promise
      ctx.sessions.create(competing)
    })
    try {
      await entered.promise
      await expect(owner.reserveRoot(competing)).rejects.toThrow(/Web creation/)
    } finally {
      settle.resolve(undefined)
      await webCreate
    }
    await expect(owner.reserveRoot(competing)).rejects.toThrow(/already exists/)
    await expect(owner.reserveRoot(web.id)).rejects.toThrow(/already exists/)
    await expect(owner.reserveRoot(coldRoot)).rejects.toThrow(/already exists/)
    expect(owner.ownsRoot(webRoot)).toBe(false)
    expect(owner.reservesRoot(webRoot)).toBe(false)
    await Promise.all([owner.reserveRoot(sdkRoot), owner.reserveRoot(sdkRoot)])
    expect(owner.ownsRoot(sdkRoot)).toBe(true)
    ctx.sessions.create(sdkRoot)
    ctx.sessions.create(child, { meta: { parentSession: sdkRoot } })
    expect(await owner.canRead(child)).toBe(true)
    expect(await owner.canRead(webRoot)).toBe(false)
    await backend.close()
    backend = new JsonStorageBackend(join(dir, 'owners'))
    const reopened = await sdk.EmbeddedSdkOwnership.open(ctx, await openUnit())
    expect(reopened.ownsRoot(sdkRoot)).toBe(true)
    await expect(reopened.reserveRoot(sdkRoot)).resolves.toBeUndefined()
    expect(await reopened.canRead(child)).toBe(true)
    expect(reopened.ownsRoot(webRoot)).toBe(false)
  } finally {
    await backend.close()
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
