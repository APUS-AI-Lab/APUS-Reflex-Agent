import type { Context } from '@deepseek-ai/cordis'
import { JsonRpcLineTransport, type InitializeParams } from '@deepseek-ai/dsh-sdk-protocol'
import { chmod, lstat, realpath } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { dirname, isAbsolute } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { HarnessSdkJsonRpcServer, type EmbeddedSdkSessionScope, type HarnessSdkJsonRpcServerOptions } from './server.ts'

/** Private SDK transport settings selected by the Host, never by an HTTP task. */
export interface EmbeddedSdkListenerOptions {
  /** An unused absolute socket path in a directory accessible only to the Host user. */
  readonly path: string
  /** The route and workspace the connected adapter must use for its handshake. */
  readonly initialize: InitializeParams
  /** Durably reserve a root before the HTTP adapter delivers its accepted task. */
  readonly reserveRoot?: (sessionId: SessionId) => Promise<void>
  /** Runtime options, including the required Host-owned Session authority. */
  readonly server: HarnessSdkJsonRpcServerOptions & { readonly sessionScope: EmbeddedSdkSessionScope }
}

/** A listener owned by the Host, with asynchronous shutdown. */
export interface EmbeddedSdkListener {
  /** Stop accepting connections and settle the owned SDK sessions before returning. */
  close(): Promise<void>
}

/**
 * Attach private JSON-RPC to an existing Host; a disconnected client cannot exit the Host.
 * @param ctx - The existing Host context providing the live Agent services.
 * @param options - The private endpoint, fixed route, and injected Session authority.
 * @returns The listener lifetime, owned exclusively by the caller.
 */
export async function listenEmbeddedSdk(ctx: Context, options: EmbeddedSdkListenerOptions): Promise<EmbeddedSdkListener> {
  const directory = dirname(options.path)
  if (!isAbsolute(options.path) || await realpath(directory) !== directory) {
    throw new Error('embedded SDK requires an absolute socket path in a private directory')
  }
  const parent = await lstat(directory)
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o077) !== 0) {
    throw new Error('embedded SDK socket directory must deny group and other access')
  }
  let connection: { socket: Socket; disposed: Promise<void> } | undefined
  let failure: unknown
  let closing: Promise<void> | undefined
  const listener = createServer((socket) => {
    socket.on('error', () => { socket.destroy() })
    if (connection !== undefined || closing !== undefined || failure !== undefined) {
      socket.destroy()
      return
    }
    const transport = new JsonRpcLineTransport(socket, socket)
    const handler = new HarnessSdkJsonRpcServer(ctx, transport, options.server)
    const active = { socket, disposed: Promise.withResolvers<void>() }
    connection = { socket, disposed: active.disposed.promise }
    socket.once('close', () => {
      transport.close()
      void handler.shutdown().catch((error: unknown) => {
        failure = error
        ctx.logger.error('embedded SDK could not settle its sessions')
      }).finally(() => {
        connection = undefined
        active.disposed.resolve()
      })
    })
    let initialized = false
    transport.onRequest(async (method, params) => {
      if (method === 'shutdown') throw new Error('embedded SDK does not own the host')
      if (method === 'initialize') {
        const fixed = options.initialize
        if (params.provider !== fixed.provider || params.model !== fixed.model || params.cwd !== fixed.cwd
          || params.reasoningEffort !== fixed.reasoningEffort || params.maxTokens !== fixed.maxTokens) {
          throw new Error('embedded SDK initialization does not match the fixed deployment route')
        }
        await ctx.get('loader')?.await()
        const result = await handler.initialize(fixed)
        initialized = true
        return result
      }
      if (method === 'embedded/reserve-root') {
        if (!initialized || options.reserveRoot === undefined) throw new Error('embedded SDK cannot reserve roots')
        if (typeof params.sessionId !== 'string') throw new TypeError('SDK root reservation requires a Session ID')
        await options.reserveRoot(SessionId(params.sessionId))
        return {}
      }
      return handler.handleRequest(method, params)
    })
    transport.start()
  })
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(options.path, () => {
      listener.off('error', reject)
      listener.on('error', (error) => {
        failure = error
        ctx.logger.error('embedded SDK listener failed')
      })
      resolve()
    })
  })
  const close = (): Promise<void> => {
    closing ??= (async () => {
      const current = connection
      const closed = new Promise<void>((resolve, reject) => {
        listener.close((error) => { if (error !== undefined) reject(error); else resolve() })
      })
      current?.socket.destroy()
      await Promise.all([closed, current?.disposed])
      if (failure !== undefined) throw failure instanceof Error ? failure : new Error('SDK listener failed', { cause: failure })
    })()
    return closing
  }
  try {
    await chmod(options.path, 0o600)
    // Node removes the socket it bound when the listener closes normally.
  } catch (error) {
    await close()
    throw error
  }
  return { close }
}
