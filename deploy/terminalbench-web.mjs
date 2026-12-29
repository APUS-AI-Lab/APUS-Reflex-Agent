import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'

const PATH = '/api/terminalbench'
const ID = /^[0-9a-f]{32}$/
const MAX_BODY_BYTES = 256 * 1024
const TIMEOUT_MS = 8_000
const END_STATES = new Set(['completed', 'failed', 'cancelled', 'skipped_no_gpu', 'unknown'])
// Harbor hashes Python str.strip(), which differs from JS trim() for a few Unicode characters.
const PYTHON_EDGE_SPACE = /^[\p{White_Space}\x1c-\x1f]+|[\p{White_Space}\x1c-\x1f]+$/gu
const HARBOR_CANARY_LINE = /^(<!--.*canary.*-->|#.*canary.*)$/i

function queryDigest(query) {
  const lines = query.replace(/\r\n?/g, '\n').split('\n')
  let first = 0
  while (first < lines.length && HARBOR_CANARY_LINE.test(lines[first].replace(PYTHON_EDGE_SPACE, ''))) first++
  const instruction = lines.slice(first).join('\n').replace(PYTHON_EDGE_SPACE, '')
  return createHash('sha256').update(instruction).digest('hex')
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readConfig(env) {
  const version = env.DSH_ATTACHED_TB_VERSION?.trim()
  const pipeline = env.DSH_ATTACHED_TB_EXEC_ORIGIN?.trim()
  const hub = env.DSH_WEB_TB_HUB_ORIGIN?.trim()
  const manifest = env.DSH_ATTACHED_TB_CASE_MANIFEST?.trim()
  const pipelineToken = env.PIPELINE_API_TOKEN?.trim()
  const hubToken = env.AUTOEVAL_CALLBACK_TOKEN?.trim()
  const mode = env.DSH_WEB_TB_EXECUTION_ONLY?.trim()
  if (mode && mode !== 'true' && mode !== 'false') throw new Error('DSH_WEB_TB_EXECUTION_ONLY must be true or false')
  const executionOnly = mode === 'true'
  if (!version || !/^TB[1-9][0-9]*$/.test(version)) throw new Error('Web TerminalBench requires a numbered dataset version')
  if (!pipeline || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(pipeline) || Number(pipeline.split(':').at(-1)) > 65535) {
    throw new Error('Web TerminalBench requires an approved loopback pipeline origin')
  }
  if (!executionOnly && (!hub || !/^https?:\/\//.test(hub) || new URL(hub).origin !== hub)) throw new Error('Web TerminalBench requires an exact AutoEval Hub origin')
  if (!manifest || !isAbsolute(manifest) || !pipelineToken || (!executionOnly && !hubToken)) {
    throw new Error('Web TerminalBench requires its case manifest and server-side credentials')
  }
  const cases = JSON.parse(readFileSync(manifest, 'utf8'))
  if (!isObject(cases) || Object.keys(cases).length === 0) throw new Error('Web TerminalBench requires approved cases')
  const caseByDigest = new Map()
  for (const [caseId, digest] of Object.entries(cases)) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(caseId) || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new Error('Web TerminalBench has an invalid case identity or instruction digest')
    }
    if (caseByDigest.has(digest)) throw new Error('Web TerminalBench cases must have distinct instructions for query lookup')
    caseByDigest.set(digest, caseId)
  }
  return { version, pipeline, hub, pipelineToken, hubToken, caseByDigest, executionOnly }
}

function json(status, body) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

function error(status, code) {
  return json(status, { error: code })
}

async function readBody(request) {
  const reader = request.body?.getReader()
  if (!reader) return { status: 400 }
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {})
        return { status: 413 }
      }
      chunks.push(value)
    }
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) }
  } catch {
    return { status: 400 }
  } finally {
    reader.releaseLock()
  }
}

function upstreamStatus(status) {
  if (status === 409 || status === 429) return status
  return 502
}

/** Register this descriptor on the authenticated shared Connection, never as a bare Web server route. */
export function createTerminalBenchRoute(env, sessionExists, send = globalThis.fetch) {
  const config = readConfig(env)
  const call = (origin, token, path, payload) => send(origin + path, {
    method: payload === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  return {
    path: PATH, methods: ['GET', 'POST'], requestBody: 'buffered',
    async fetch(request) {
      try {
        if (request.method === 'GET') {
          const jobId = new URL(request.url).searchParams.get('jobId')
          if (jobId === null) return json(200, { version: config.version })
          if (!ID.test(jobId)) return error(400, 'invalid_job')
          const response = await call(config.pipeline, config.pipelineToken, `/jobs/${jobId}`)
          if (response.status === 404) return error(404, 'unknown_job')
          if (!response.ok) return error(502, 'upstream_unavailable')
          const job = await response.json()
          const sessionId = `session-${jobId}`
          if (!isObject(job) || job.job_id !== jobId || job.session_id !== sessionId || job.dataset_version !== config.version ||
              typeof job.request_id !== 'string' || !/^web-tb-[0-9a-f]{32}$/.test(job.request_id)) {
            return error(404, 'unknown_job')
          }
          if (await sessionExists(sessionId)) return json(200, { state: 'ready' })
          return json(200, { state: END_STATES.has(job.status) ? 'failed' : 'waiting' })
        }
        if (request.method !== 'POST') return error(405, 'method_not_allowed')
        if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return error(415, 'invalid_content_type')
        }
        const { value, status } = await readBody(request)
        if (status) return error(status, status === 413 ? 'query_too_large' : 'invalid_request')
        if (!isObject(value) || Object.keys(value).length !== 2 || typeof value.query !== 'string' ||
            typeof value.requestId !== 'string' || !ID.test(value.requestId)) return error(400, 'invalid_request')
        const caseId = config.caseByDigest.get(queryDigest(value.query))
        if (!caseId) return error(422, 'unrecognized_query')
        const requestId = `web-tb-${value.requestId}`
        const { version, hub, hubToken, pipeline, pipelineToken } = config
        const meta = { evaluation_id: `${requestId}:terminalbench`, run_user: requestId,
          dataset_version: version, expected_case_ids: [caseId], target: 'APUS' }
        if (!config.executionOnly) {
          const registration = await call(hub, hubToken, '/v1/evaluations', { ...meta, benchmark: 'terminalbench' })
          if (!registration.ok) return error(upstreamStatus(registration.status), 'registration_failed')
        }
        const response = await call(pipeline, pipelineToken, config.executionOnly ? '/execution-jobs' : '/jobs', {
          ...meta, request_id: requestId, trace_user_id: requestId, dataset: version, case_id: caseId,
          ...(config.executionOnly ? { execution_only: true } : {}),
        })
        if (response.status !== 202) return error(upstreamStatus(response.status), 'submission_failed')
        const job = await response.json()
        if (!isObject(job) || typeof job.job_id !== 'string' || !ID.test(job.job_id)) return error(502, 'invalid_job_receipt')
        return json(202, { jobId: job.job_id, sessionId: `session-${job.job_id}` })
      } catch {
        return error(502, 'upstream_unavailable')
      }
    },
  }
}
