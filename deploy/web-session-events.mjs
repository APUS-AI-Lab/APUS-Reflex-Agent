// Child-to-host events use a private channel, not the public SDK callback surface.
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { chmod } from 'node:fs/promises'
import { connect, createServer } from 'node:net'

const decisions = new Set(['approval/request', 'user-questions/request'])
const visible = new Set(['api-session/added', 'api-session/activity', 'api-session/status',
  'api-session/error', 'api-session/removed', 'agent-preset/selected', 'commands/change', 'goal/activation-changed'])

export async function listenWorkerEvents(ctx, Transport, path, key) {
  const clients = new Set()
  const channels = new Set()
  const listeners = new Set()
  const roots = new Map()
  ctx.on('workspace/session-activity', async (input, next) => {
    const owner = roots.get(input.sessionId)
    const rest = await next()
    if (!owner) return rest
    const { activity } = await owner.request('activity', input)
    return [...activity, ...rest]
  })
  ctx.on('workspace/session-stop', async input => {
    await roots.get(input.sessionId)?.request('stop', input)
  })
  ctx.provide('webControlPool', {
    subscribe(push) {
      listeners.add(push)
      return () => listeners.delete(push)
    },
    snapshots(signal) {
      return Promise.all([...channels].map(channel => channel.request('snapshot', {}, signal)))
    },
  })
  const server = createServer(socket => {
    clients.add(socket)
    const channel = new Transport(socket, socket)
    const pending = new Map()
    let authenticated = false
    let root
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      if (roots.get(root) === channel) roots.delete(root)
      channels.delete(channel)
      clients.delete(socket)
      channel.close()
      for (const controller of pending.values()) controller.abort()
      pending.clear()
    })
    channel.onRequest(async (method, input) => {
      if (method === 'bind' && !authenticated) {
        const proof = Buffer.from(typeof input.key === 'string' ? input.key : '')
        if (proof.length !== key.length || !timingSafeEqual(proof, Buffer.from(key))) {
          socket.destroy()
          throw new Error('Invalid worker')
        }
        root = input.root
        if (root) roots.set(root, channel)
        authenticated = true
        channels.add(channel)
        return {}
      }
      if (authenticated && root) {
        if (method === 'workspaces') return { items: ctx.workspaceRegistry.list().map(({ id, path, sessionIds }) => ({ id, path, sessionIds })) }
        if (method === 'archived') return { ids: ctx.workspaceRegistry.archivedSessionIds }
        if (method === 'attach') {
          const workspace = ctx.workspaceRegistry.get(input.id)
          if (!workspace) throw new Error('Workspace no longer exists')
          await workspace.attachSession(root)
          return {}
        }
      }
      if (!authenticated || method !== 'ask' || !decisions.has(input.event) || pending.has(input.id)) {
        throw new Error('Unexpected worker event')
      }
      const controller = new AbortController()
      pending.set(input.id, controller)
      try {
        return await ctx.typertGateway.requestWorkerDecision(input.event, input.agentId, input.request, controller.signal)
      } finally { pending.delete(input.id) }
    })
    channel.onNotification((method, input) => {
      if (!authenticated) return
      if (method === 'projection' && input?.type === 'projection') {
        for (const push of listeners) push(input)
      }
      if (method === 'cancel') pending.get(input.id)?.abort()
      if (method === 'emit' && visible.has(input.event) && Array.isArray(input.args)) {
        ctx.typertGateway.acceptWorkerEvent(input)
      }
    })
    channel.start()
  })
  server.listen(path)
  await once(server, 'listening')
  await chmod(path, 0o600)
  return async () => {
    for (const socket of clients) socket.destroy()
    await new Promise(resolve => server.close(resolve))
  }
}

export async function connectWorkerEvents(ctx, Transport, path, key) {
  const socket = connect(path)
  await once(socket, 'connect')
  const channel = new Transport(socket, socket)
  socket.on('error', () => socket.destroy())
  socket.once('close', () => channel.close())
  ctx.effect(() => () => { channel.close(); socket.destroy() })
  const root = process.env.DSH_WEB_ROOT_SESSION
  channel.onRequest(async (method, input) => {
    if (root && input.sessionId === root) {
      if (method === 'activity') return { activity: await ctx.waterfall('workspace/session-activity', input, async () => []) }
      if (method === 'stop') {
        await ctx.parallel('workspace/session-stop', input)
        return {}
      }
    }
    if (method !== 'snapshot') throw new Error('Unexpected host request')
    const abort = new AbortController()
    try {
      for await (const frame of ctx.sessionController.control(abort.signal)) {
        if (frame.type === 'baseline') return frame.value
      }
      throw new Error('Missing Session baseline')
    } finally { abort.abort() }
  })
  ctx.sessionProjections.onChanged((session, key, value, seq) => {
    if (!socket.destroyed) channel.notify('projection', { type: 'projection', sessionId: session.id, key, value, seq })
  })
  channel.start()
  await channel.request('bind', { key, root })
  if (root) ctx.provide('webWorkspaces', {
    async archived() { return (await channel.request('archived', {})).ids },
    async list() {
      const { items } = await channel.request('workspaces', {})
      return items.map(item => ({ ...item, async attachSession(id) {
        if (id !== root) throw new Error('Unexpected workspace Session')
        await ctx.sessions.flush(ctx.sessions.get(id))
        await channel.request('attach', { id: item.id })
      } }))
    },
  })
  ctx.provide('webSessionUplink', {
    emit(frame) {
      if (visible.has(frame.event) && !socket.destroyed) channel.notify('emit', frame)
    },
    async ask(event, agentId, request, signal) {
      if (!decisions.has(event) || socket.destroyed) throw new Error('Browser decision unavailable')
      const id = randomUUID()
      const cancel = () => { if (!socket.destroyed) channel.notify('cancel', { id }) }
      signal.throwIfAborted()
      signal.addEventListener('abort', cancel, { once: true })
      try { return await channel.request('ask', { id, event, agentId, request }, signal) }
      finally { signal.removeEventListener('abort', cancel) }
    },
  })
}
