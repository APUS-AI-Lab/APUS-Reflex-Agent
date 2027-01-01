const PATH = '/api/terminalbench/trace'
const ID = /^[0-9a-f]{32}$/
const END_STATES = new Set(['completed', 'failed', 'cancelled', 'skipped_no_gpu', 'unknown'])

function object(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function json(status, body) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

function error(status, code, extra = {}) {
  return json(status, { error: code, ...extra })
}

function configFrom(env) {
  const origin = env.DSH_TRACE_EXEC_ORIGIN?.trim()
  const token = env.DSH_TRACE_SERVICE_TOKEN?.trim()
  if (!origin || !/^https?:\/\//.test(origin) || new URL(origin).origin !== origin) {
    throw new Error('TerminalBench trace requires an exact executor origin')
  }
  if (!token) throw new Error('TerminalBench trace requires a server-side service token')
  return { origin, token }
}

/** Build a descriptor for the authenticated shared Connection. No credential reaches the browser. */
export function createTerminalBenchTraceRoute(env, sessionExists, send = globalThis.fetch) {
  const { origin, token } = configFrom(env)
  const call = async (path, method = 'GET', payload) => send(origin + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
    body: payload === undefined ? undefined : JSON.stringify(payload),
    redirect: 'error', signal: AbortSignal.timeout(method === 'POST' ? 15_000 : 8_000),
  })
  const validJob = (job, traceId, requestId) => object(job) && job.job_id === traceId &&
    job.session_id === `trace-${requestId}` && job.request_id === `web-tb-trace-${requestId}` &&
    job.benchmark === 'terminalbench-trace' && typeof job.dataset_version === 'string' && typeof job.case_id === 'string'
  return {
    path: PATH, methods: ['GET', 'POST', 'DELETE'], requestBody: 'buffered',
    async fetch(request) {
      try {
        const traceId = new URL(request.url).searchParams.get('traceId')
        if (request.method === 'GET' && traceId === null) {
          const response = await call('/healthz')
          if (!response.ok) return error(502, 'upstream_unavailable')
          const health = await response.json()
          if (!object(health) || !object(health.datasets) || Object.values(health.datasets).some(value => !Number.isInteger(value))) {
            return error(502, 'invalid_capabilities')
          }
          return json(200, { versions: Object.keys(health.datasets).filter(version => /^TB[1-9][0-9]*$/.test(version)).sort() })
        }
        if (traceId !== null) {
          if (!ID.test(traceId)) return error(400, 'invalid_trace')
          if (request.method === 'DELETE') {
            const response = await call(`/jobs/${traceId}/cancel`, 'POST', {})
            if (response.status === 404) return error(404, 'unknown_trace')
            if (!response.ok) return error(502, 'cancel_failed')
            return json(202, { state: 'cancelling' })
          }
          if (request.method !== 'GET') return error(405, 'method_not_allowed')
          const response = await call(`/jobs/${traceId}`)
          if (response.status === 404) return error(404, 'unknown_trace')
          if (!response.ok) return error(502, 'upstream_unavailable')
          const job = await response.json()
          // The request id is recoverable only from the trace job itself; never trust a caller-supplied session id.
          if (!object(job) || typeof job.request_id !== 'string' || !/^web-tb-trace-[0-9a-f]{32}$/.test(job.request_id) ||
              !validJob(job, traceId, job.request_id.slice('web-tb-trace-'.length))) return error(404, 'unknown_trace')
          const ready = await sessionExists(job.session_id)
          const result = {
            state: ready ? 'ready' : END_STATES.has(job.status) ? 'failed' : 'waiting',
            executionStatus: job.status,
            ...(typeof job.cleanup_status === 'string' ? { cleanupStatus: job.cleanup_status } : {}),
          }
          return json(200, result)
        }
        if (request.method !== 'POST') return error(405, 'method_not_allowed')
        if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return error(415, 'invalid_content_type')
        }
        let body
        try { body = await request.json() } catch { return error(400, 'invalid_request') }
        if (!object(body) || typeof body.query !== 'string' || typeof body.requestId !== 'string' || !ID.test(body.requestId) ||
            Object.keys(body).some(key => !['query', 'requestId', 'selection'].includes(key))) return error(400, 'invalid_request')
        const selection = body.selection
        if (selection !== undefined && (!object(selection) || typeof selection.datasetVersion !== 'string' || typeof selection.caseId !== 'string' ||
            Object.keys(selection).some(key => !['datasetVersion', 'caseId'].includes(key)))) return error(400, 'invalid_selection')
        const requestId = `web-tb-trace-${body.requestId}`
        const response = await call('/execution-jobs', 'POST', {
          query: body.query, request_id: requestId, run_user: requestId,
          ...(selection === undefined ? {} : { dataset_version: selection.datasetVersion, case_id: selection.caseId }),
        })
        if (response.status !== 202) {
          const failure = await response.json().catch(() => ({}))
          const code = typeof failure.error === 'string' ? failure.error : 'submission_failed'
          const status = [400, 404, 409, 422, 429, 503].includes(response.status) ? response.status : 502
          return error(status, code, { ...(Array.isArray(failure.candidates) ? { candidates: failure.candidates } : {}) })
        }
        const accepted = await response.json()
        if (!object(accepted) || typeof accepted.job_id !== 'string' || !ID.test(accepted.job_id)) return error(502, 'invalid_job_receipt')
        const state = await call(`/jobs/${accepted.job_id}`)
        if (!state.ok) return error(502, 'receipt_unavailable')
        const job = await state.json()
        if (!validJob(job, accepted.job_id, body.requestId)) return error(502, 'invalid_job_receipt')
        return json(202, { traceId: accepted.job_id, sessionId: job.session_id, datasetVersion: job.dataset_version, caseId: job.case_id })
      } catch {
        return error(502, 'upstream_unavailable')
      }
    },
  }
}
