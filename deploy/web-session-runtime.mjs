// Web authentication stays on the public host. The SDK service owns every Node process.
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { createInterface } from 'node:readline'

const followed = new Set(['session/follow', 'job/list', 'job/follow', 'terminal/follow', 'terminal/retain'])
const agentCalls = new Set([
  'fileUploads/upload', 'fileReferences/list', 'agentPresets/select', 'sessionReferenceResolver/candidates',
  ...['undefineFromPanel', 'runHostHalf', 'getClientCode', 'settleUserRun', 'stopFromPanel',
    'resolveInspectQuery', 'reportRenderFailure', 'reportClientGuardFailure'].map(method => `dynamicCordisRunner/${method}`),
])

export function sessionTarget(endpoint, payload) {
  const args = payload?.args
  const input = args?.request
  let id
  if (endpoint === 'terminal/list' || endpoint === 'terminal/retain') id = args?.sessionId
  else if (agentCalls.has(endpoint) || endpoint.startsWith('commands/') || endpoint.startsWith('goals/')
    || endpoint.startsWith('terminal/')) id = args?.agentId
  else if (endpoint.startsWith('subagents/')) id = args?.parentSessionId ?? input?.parentSessionId
  else if (endpoint === 'session/page' || endpoint === 'session/follow') {
    const address = input?.address
    id = address?.kind === 'subagent' ? address.parentSessionId : address?.sessionId
  } else if (endpoint === 'skills/list' || endpoint.startsWith('session/') || endpoint.startsWith('job/')) {
    if (!input || typeof input !== 'object') return undefined
    id = input.sessionId
  } else return undefined
  if (endpoint === 'session/create' && id === undefined) {
    const sessionId = `session-${randomUUID()}`
    return { sessionId, endpoint, payload: { ...payload, args: { ...args, request: { ...input, sessionId } } } }
  }
  if (typeof id !== 'string' || !id.trim()) return undefined
  return { sessionId: id, endpoint, payload }
}

export function workerDispatch(root, invoke) {
  return async ({ sessionId, endpoint, payload }) => {
    if (!root || root !== sessionId || sessionTarget(endpoint, payload)?.sessionId !== root) {
      throw new Error('Web request does not belong to this Session')
    }
    return invoke(endpoint, payload)
  }
}

function send(socketPath, token, body, signal) {
  return new Promise((resolve, reject) => {
    const bytes = Buffer.from(JSON.stringify(body))
    const req = request({ socketPath, path: '/internal/web', method: 'POST', agent: false, signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': bytes.length } }, res => {
      if (res.statusCode === 200) resolve(res)
      else { res.resume(); reject(new Error(`Web runtime admission failed (${res.statusCode})`)) }
    })
    req.on('error', reject)
    req.end(bytes)
  })
}

export function webRouter(socketPath, token) {
  return {
    async stage(sessionId, save, signal) {
      // These fields are private; ordinary browser RPCs only supply the nested payload.
      const handoff = async fields => {
        const res = await send(socketPath, token, { sessionId, ...fields }, signal)
        const chunks = []
        for await (const part of res) chunks.push(part)
        const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!reply.ok) throw Object.assign(new Error(reply.error.message), reply.error, { isDSHRemoteError: true })
        return reply.value
      }
      await handoff({ checkReceiver: true })
      return handoff({ storedFile: await save() })
    },
    invoke(endpoint, payload, signal) {
      const target = sessionTarget(endpoint, payload)
      if (!target) return undefined
      // The browser supplies the source only. Allocate the destination before opening its writer.
      if (endpoint === 'session/fork') target.sessionId = `session-${randomUUID()}`
      return send(socketPath, token, target, signal).then(async res => {
        const chunks = []
        for await (const part of res) chunks.push(part)
        return JSON.parse(Buffer.concat(chunks).toString('utf8'))
      })
    },
    stream(endpoint, payload, signal) {
      const target = sessionTarget(endpoint, payload)
      if (!target || !followed.has(endpoint)) return undefined
      return send(socketPath, token, { ...target, stream: true }, signal).then(async function* (res) {
        try {
          for await (const line of createInterface({ input: res })) {
            if (!line) continue
            const frame = JSON.parse(line)
            if (frame.error) throw new Error(frame.error.message)
            if (frame.done) return
            yield frame.value
          }
          throw new Error('Session stream ended without a terminal frame')
        } finally { res.destroy() }
      })
    },
  }
}

/** Each worker uses the Web controller for browser inputs and the SDK server for SDK inputs. */
export function installWorker(ctx, root, transport, server, ownership, fixed) {
  if (root) ctx.provide('webForkRoot', root)
  const streams = new Map()
  let initialized = false
  const dispatch = workerDispatch(root, async (endpoint, payload) => {
    const [namespace, method] = endpoint.split('/')
    const call = () => ctx.typertGateway.invoke({ namespace, method, args: payload.args })
    return endpoint === 'session/create' ? ownership.withWebCreation(root, call) : call()
  })
  transport.onRequest(async (method, params) => {
    if (method === 'initialize') {
      if (params.provider !== fixed.provider || params.model !== fixed.model || params.cwd !== fixed.cwd) {
        throw new Error('Unexpected Web worker route')
      }
      await ctx.get('loader')?.await()
      const result = await server.initialize(fixed)
      initialized = true
      return result
    }
    if (method === 'shutdown') {
      setImmediate(async () => { await transport.flush(); await ctx.root.fiber.dispose(); process.exit(0) })
      return {}
    }
    if (!initialized) throw new Error('Web worker not initialized')
    if (method === 'embedded/reserve-root') {
      if (!root || params.sessionId !== root) throw new Error('Unexpected SDK root')
      await ownership.reserveRoot(root)
      return {}
    }
    if (method === 'web/invoke') {
      try {
        if (params.checkReceiver === true) {
          if (!root || params.sessionId !== root) throw new Error('Invalid file owner')
          await ctx.fileUploads.checkReceiver(root)
          return { ok: true }
        }
        if (params.storedFile !== undefined) {
          if (!root || params.sessionId !== root) throw new Error('Invalid file owner')
          const value = await ctx.fileUploads.stageStored(root, params.storedFile)
          return { ok: true, value }
        }
        if (params.endpoint === 'session/fork') {
          const source = sessionTarget(params.endpoint, params.payload)?.sessionId
          if (!root || params.sessionId !== root || !source || source === root) throw new Error('Invalid fork destination')
          const value = await ownership.withWebCreation(root, () => ctx.typertGateway.invoke({
            namespace: 'session', method: 'fork', args: params.payload.args,
          }))
          return { ok: true, value }
        }
        const value = await dispatch(params)
        return { ok: true, value }
      } catch (error) { return { ok: false, error: ctx.typertGateway.wireStream.failure(error) } }
    }
    if (method === 'web/idle') {
      const agent = ctx.agents.get(root)
      if (!agent || agent.status === 'idle') return { idle: true }
      await new Promise(resolve => setTimeout(resolve, 500))
      return { idle: agent.status === 'idle' }
    }
    if (method === 'web/follow') {
      if (!root || !followed.has(params.endpoint) || sessionTarget(params.endpoint, params.payload)?.sessionId !== root) {
        throw new Error('Invalid follow target')
      }
      const abort = new AbortController()
      const source = await ctx.typertGateway.wireStream.open(params.endpoint, params.payload, (async function* () {})(), undefined, abort.signal)
      const id = randomUUID()
      streams.set(id, { iterator: source[Symbol.asyncIterator](), abort })
      return { id }
    }
    if (method === 'web/next' || method === 'web/close') {
      const sub = streams.get(params.id)
      if (!sub) throw new Error('Unknown Web stream')
      if (method === 'web/close') {
        streams.delete(params.id)
        sub.abort.abort()
        await sub.iterator.return?.()
        return {}
      }
      sub.pending ??= sub.iterator.next()
      let timer
      try {
        const result = await Promise.race([sub.pending, new Promise(resolve => { timer = setTimeout(resolve, 5000) })])
        if (!result) return { heartbeat: true }
        sub.pending = undefined
        return result
      } finally { clearTimeout(timer) }
    }
    return server.handleRequest(method, params)
  })
  transport.start()
  ctx.effect(() => async () => {
    for (const sub of streams.values()) sub.abort.abort()
    streams.clear()
    transport.close()
    await server.shutdown()
  })
}
