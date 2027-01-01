import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, it } from 'vitest'
import { AutoEvalHttpSink, MonitorBatchEncoder } from '../src/http.ts'

it('encodes only the admitted batch away from the sender and refuses work after disposal', async () => {
  const encoder = new MonitorBatchEncoder(1)
  const batch = [{ run_id: 'batch', source_session_id: 'root', seq: 0, first_seq: 0, delivery_seq: 1, final: false,
    event: { text: '原始消息'.repeat(8192) } }]
  const signal = new AbortController().signal
  try {
    const first = encoder.encode(batch, signal)
    await expect(encoder.encode(batch, signal)).rejects.toThrow(/capacity/)
    expect(await first).toBe(JSON.stringify(batch))
    await expect(encoder.encode(batch, AbortSignal.abort(new Error('cancelled')))).rejects.toThrow(/cancelled/)
  } finally { await encoder.close() }
  await expect(encoder.encode(batch, signal)).rejects.toThrow(/closed/)
})

it('uses only the approved events endpoint and separately queries delivery receipts', async () => {
  const received: { method: string | undefined; url: string | undefined; auth: string | undefined; body: string }[] = []
  let behavior: 'ok' | 'redirect' | 'oversized' = 'ok'
  const server = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => { body += chunk })
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, auth: req.headers.authorization, body })
      if (behavior === 'redirect' && req.url === '/v1/events') {
        res.writeHead(307, { location: '/redirect-target' })
        res.end()
        return
      }
      res.setHeader('content-type', 'application/json')
      if (behavior === 'oversized') res.end(JSON.stringify({ data: '证'.repeat(200) }))
      else if (req.method === 'GET') res.end(JSON.stringify({ state: 'stored', through: 1, trace_id: 'trace-1' }))
      else res.end(JSON.stringify({ status: 'accepted', durable: true, count: 1 }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('loopback receiver did not start')
    const endpoint = `http://127.0.0.1:${address.port}/v1/events`
    const options = { endpoint, approvedEndpoints: [endpoint], token: 'fixture-token', timeoutMs: 2000, maxResponseBytes: 128 }
    expect(() => new AutoEvalHttpSink({ ...options, approvedEndpoints: [] })).toThrow(/not approved/)
    expect(() => new AutoEvalHttpSink({ ...options, endpoint: `${endpoint}?unexpected=1` })).toThrow(/query/)
    const sink = new AutoEvalHttpSink(options)
    const batch = [{ run_id: 'run-1', source_session_id: 's', seq: 1, first_seq: 1, delivery_seq: 1, final: false }]
    const signal = new AbortController().signal
    expect(await sink.send(batch, signal)).toEqual({ status: 'accepted', durable: true, count: 1 })
    expect(await sink.lookup({ run_id: 'run-1', through: 1 }, signal)).toEqual({ state: 'stored', through: 1, trace_id: 'trace-1' })
    expect(received).toEqual([
      { method: 'POST', url: '/v1/events', auth: 'Bearer fixture-token', body: JSON.stringify(batch) },
      { method: 'GET', url: '/v1/events?run_id=run-1&through=1', auth: 'Bearer fixture-token', body: '' },
    ])
    behavior = 'redirect'
    await expect(sink.send(batch, signal)).rejects.toThrow()
    expect(received.find(record => record.url === '/redirect-target')).toBeUndefined()
    behavior = 'oversized'
    await expect(sink.send(batch, signal)).rejects.toThrow(/byte limit/)
    await expect(sink.send(batch, AbortSignal.abort(new Error('cancelled before sending')))).rejects.toThrow(/cancelled/)
    expect(received).toHaveLength(4)
    server.removeAllListeners('request')
    server.on('request', (_req, res) => { res.writeHead(503).end('private message') })
    await expect(sink.send(batch, signal)).rejects.toMatchObject({ httpStatus: 503 })
  } finally {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
})
