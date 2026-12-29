// Deployment-only bridge; the Web process remains the only APUS runtime.
import { spawn } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseEnv } from 'node:util'
import { createTerminalBenchRoute } from './terminalbench-web.mjs'
import { createTerminalBenchTraceRoute } from './terminalbench-trace-web.mjs'
import { listenEmbeddedSdk } from './sdk/src/embedded-listener.ts'
import { EmbeddedSdkOwnership } from './sdk/src/embedded-ownership.ts'

export const name = 'web-sdk-bridge'
export const inject = ['webServer', 'agents', 'sessions', 'sessionPersistence', 'connection']

// The monitor plugin reads this at mount time; set it during module import so the
// value is in place before any sibling row applies, not only after this one does.
const bridgeEnv = join(dirname(fileURLToPath(import.meta.url)), 'bridge.env')
try {
  const line = readFileSync(bridgeEnv, 'utf8').match(/^AUTOEVAL_CALLBACK_TOKEN=(.+)$/m)
  if (line) process.env.AUTOEVAL_CALLBACK_TOKEN = line[1].trim()
} catch {
  // No local env beside this module: apply() reads the configured path instead.
}

export async function apply(ctx, config) {
  let { home, cwd, provider, model, preset, envFile, pythonPath } = config
  const { workspaceRoot = process.cwd(), python = 'python3', terminalBench = false, terminalBenchTrace = false } = config
  const { debugHistoryCaseConcurrency, debugHistoryMaxConcurrent, enableHistoryTimeline = false } = config
  if (typeof enableHistoryTimeline !== 'boolean') throw new TypeError('enableHistoryTimeline must be a boolean')
  if (typeof terminalBench !== 'boolean' || typeof terminalBenchTrace !== 'boolean') throw new Error('TerminalBench feature flags must be booleans')
  for (const value of [home, cwd, provider, model, preset, envFile, pythonPath, python]) {
    if (typeof value !== 'string' || value.length === 0) throw new Error('embedded SDK deployment configuration is incomplete')
  }
  // Relative deployment paths resolve against the module's own directory, never process cwd.
  const here = dirname(fileURLToPath(import.meta.url))
  const local = (value) => isAbsolute(value) ? value : join(here, value)
  home = local(home)
  const underHome = (value) => isAbsolute(value) ? value : join(home, value)
  cwd = underHome(cwd); envFile = underHome(envFile); pythonPath = underHome(pythonPath)
  // Resolve workspace packages by path under the deployed tree, never a fixed install root.
  const storage = join(workspaceRoot, 'packages', 'storage', 'storage-json', 'lib', 'index.js')
  const compaction = join(workspaceRoot, 'packages', 'compaction', 'compaction-basic', 'lib', 'index.js')
  const { JsonStorageBackend } = await import(pathToFileURL(storage).href)
  const BasicCompactionEngine = (await import(pathToFileURL(compaction).href)).default
  const bridgeSettings = readFileSync(envFile, 'utf8')
  const tokenLine = bridgeSettings.match(/^AUTOEVAL_CALLBACK_TOKEN=(.+)$/m)
  if (tokenLine) process.env.AUTOEVAL_CALLBACK_TOKEN = tokenLine[1].trim()
  const benchmarkSettings = terminalBench ? parseEnv(bridgeSettings) : undefined
  if (benchmarkSettings !== undefined && ['DSH_ATTACHED_TB_EXEC_ORIGIN', 'PIPELINE_API_TOKEN'].some(key =>
    process.env[key]?.trim() !== benchmarkSettings[key]?.trim(),
  )) throw new Error('Web TerminalBench requires the same pipeline address and credential in the Web preset and SDK bridge')
  const benchmarkRoute = benchmarkSettings === undefined ? undefined : createTerminalBenchRoute(benchmarkSettings, async id =>
    ctx.sessions.get(id) !== undefined || (await ctx.sessionPersistence.stat(id)) !== undefined,
  )
  const traceSettings = terminalBenchTrace ? parseEnv(bridgeSettings) : undefined
  if (traceSettings !== undefined && ['DSH_TRACE_EXEC_ORIGIN', 'DSH_TRACE_SERVICE_TOKEN'].some(key =>
    process.env[key]?.trim() !== traceSettings[key]?.trim(),
  )) throw new Error('Web TerminalBench trace requires the same executor address and credential in the Web preset and SDK bridge')
  const traceRoute = traceSettings === undefined ? undefined : createTerminalBenchTraceRoute(traceSettings, async id =>
    ctx.sessions.get(id) !== undefined || (await ctx.sessionPersistence.stat(id)) !== undefined,
  )
  if (ctx.get('compaction')?.assessPressure === undefined) {
    await ctx.plugin(BasicCompactionEngine, { thresholdRatio: 0.8, retainRatio: 0.16 })
  }
  console.log('web-sdk-bridge: capabilities', JSON.stringify({
    assessPressure: typeof ctx.get('compaction')?.assessPressure,
    memory: ctx.get('continuumMemory')?.state?.()?.mode ?? 'absent',
  }))
  await mkdir(home, { recursive: true, mode: 0o700 })
  const sockets = await mkdtemp(join(home, 's-'))
  const sdkPath = join(sockets, 'sdk.sock')
  const httpPath = join(sockets, 'http.sock')
  const backend = new JsonStorageBackend(join(home, 'owner-store'))
  let listener
  let child
  let stopped
  const routes = []
  const close = async () => {
    const removeRoutes = routes.splice(0).map(remove => Promise.resolve().then(remove))
    if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    try {
      await Promise.all([...removeRoutes, stopped, listener?.close()])
    } finally {
      await backend.close()
      await rm(sockets, { recursive: true, force: true })
    }
  }
  try {
    const unit = await backend.kv.open({ name: 'sdk_ownership', version: 1,
      tables: ['roots'], hasGlobal: false, layout: 'per-record' })
    const ownership = await EmbeddedSdkOwnership.open(ctx, unit)
    ctx.provide('embeddedSdkOwnership', ownership)
    listener = await listenEmbeddedSdk(ctx, {
      path: sdkPath,
      initialize: { cwd, provider, model },
      reserveRoot: id => ownership.reserveRoot(id),
      server: {
        sessionScope: ownership, recordLlmDispatch: true, debugHistoryReplay: true,
        debugHistoryCaseConcurrency, debugHistoryMaxConcurrent, debugHistoryMaxBytes: 201326592,
        approvalPolicy: 'never', settlementTimeoutMs: 300000,
      },
    })
    child = spawn(python, ['-m', 'deepseek_harness.service', '--unix-socket', httpPath], {
      cwd,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        DSH_MAX_RUNTIMES: process.env.DSH_MAX_RUNTIMES,
        ...(enableHistoryTimeline ? { DSH_ENABLE_HISTORY_TIMELINE: 'true' } : {}),
        PATH: `${dirname(python)}:${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`, LANG: 'C.UTF-8',
        PYTHONPATH: pythonPath, PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1',
        DSH_DEPLOYMENT_ENV_FILE: envFile, DSH_HOME: join(home, 'http-state'),
        DSH_RUNTIME_SOCKET: sdkPath, DSH_ATTACHED_CWD: cwd, DSH_ATTACHED_AGENT_PRESET: preset,
        LLM_PROVIDER: provider, LLM_MODEL: model,
      },
    })
    stopped = new Promise(resolve => child.once('close', resolve))
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    for (const [path, kind] of [['/v1/runs', 'prefix'], ['/v1/capabilities', 'exact']]) {
      routes.push(ctx.webServer.register({ path, kind, handler: (req, res) => proxy(req, res, httpPath, ctx) }))
    }
    if (benchmarkRoute !== undefined) routes.push(ctx.connection.fetch.register(benchmarkRoute))
    if (traceRoute !== undefined) routes.push(ctx.connection.fetch.register(traceRoute))
    ctx.effect(() => close)
  } catch (error) {
    await close()
    throw error
  }
}

function proxy(req, res, socketPath, ctx) {
  const path = new URL(req.url, 'http://localhost').pathname
  if (path !== '/v1/runs' && path !== '/v1/capabilities' && !/^\/v1\/runs\/[0-9a-f]+(?:\/cancel)?$/.test(path)) {
    res.writeHead(404).end()
    req.resume()
    return
  }
  const headers = {}
  for (const key of ['authorization', 'content-type', 'content-length']) {
    if (typeof req.headers[key] === 'string') headers[key] = req.headers[key]
  }
  // GET requests carry no body, so an accept-queue refusal can be retried
  // without duplicating work. A POST may already have reached the adapter, so
  // it is forwarded once and a connect failure stays a visible 503.
  const retries = req.method === 'GET' ? 3 : 0
  forward(req, res, socketPath, path, headers, retries, ctx)
}

function forward(req, res, socketPath, path, headers, retriesLeft, ctx) {
  const upstream = httpRequest({ socketPath, method: req.method, path, headers, agent: false }, reply => {
    // Only the Web process owns the live Jev state. Let the SDK authenticate first.
    delete reply.headers['x-apus-jev-ready']
    if (path === '/v1/capabilities' && req.method === 'GET' && reply.statusCode === 200 && headers.authorization) {
      let ready = false
      try {
        const jev = ctx.get('jev')
        ready = jev?.isReady?.() === true && Boolean(jev.providerInfo?.())
      } catch {
        // Missing or unresolved providers must not authorize new evaluation jobs.
      }
      reply.headers['x-apus-jev-ready'] = ready ? '1' : '0'
      reply.headers['cache-control'] = 'no-store'
    }
    res.writeHead(reply.statusCode ?? 502, reply.headers)
    reply.on('error', () => res.destroy())
    reply.pipe(res)
  })
  upstream.on('error', error => {
    if (res.headersSent) {
      res.destroy()
      return
    }
    if (retriesLeft > 0 && error?.code === 'ECONNREFUSED') {
      setTimeout(() => forward(req, res, socketPath, path, headers, retriesLeft - 1, ctx), 50)
      return
    }
    res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":{"message":"SDK adapter unavailable"}}')
  })
  req.on('aborted', () => upstream.destroy())
  res.on('close', () => { if (!res.writableEnded) upstream.destroy() })
  if (req.method === 'GET') upstream.end()
  else req.pipe(upstream)
}
