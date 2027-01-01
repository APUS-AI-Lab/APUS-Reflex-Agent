import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Jev, { JevProtocolError, SystemOneProvider } from '../src/index.ts'

const input = { instruction: 'Score each topic.', prefill: 'Art? Answer: No\nMath? Answer: No', count: 2 }
const config = { id: 'test', model: 'APUS-Reflex-9B', protocol: 'chat-completions', endpoint: 'http://localhost/v1', timeoutMs: 1000, effort: 'low' } as const
const scores = { version: 1, yes_id: 7179, no_id: 2233, positions: [13, 19], yes: [-0.4, -3], no: [-2, -0.1] }
const reply = { model: config.model, usage: { prompt_tokens: 20, completion_tokens: 1 }, choices: [{ index: 0 }], jev_scores: scores }

const nativeInput = { model: 'fixture', state: 'Ordered rows', questions: {
  a: { type: 'noul', instructions: 'Does A apply?' }, b: { type: 'noul', instructions: 'Does B apply?' },
} } as const
const yes = { type: 'noul', noul: 0.9, probabilities: { yes: 0.9, no: 0.1 } }
const no = { type: 'noul', noul: 0.1, probabilities: { yes: 0.1, no: 0.9 } }
const nativeReply = { model: 'fixture', object: 'structured_decision', answers: { b: no, a: yes },
  usage: { input_tokens: 204, output_tokens: 0 } }

const choiceQuestion = { type: 'choice', instructions: 'Evaluate the record.', criteria: { t0_yes: 'Present', t0_no: 'Absent' } } as const
const choiceInput = { model: 'fixture', state: { text: 'Record.' }, questions: { m0: choiceQuestion } }
const choiceAnswer = { type: 'choice', choice: 't0_no', probabilities: { t0_no: 0.8, t0_yes: 0.2 }, confidence: 0.8 }

it.each([
  { model: 'another' }, { usage: {} }, { answers: {} }, { answers: { other: choiceAnswer } },
  { answers: { m0: { ...choiceAnswer, probabilities: { t0_yes: 1 } } } },
  { answers: { m0: { ...choiceAnswer, probabilities: { t0_yes: 0, t0_no: 1 } } } },
  { answers: { m0: { ...choiceAnswer, probabilities: { other: 0.2, t0_no: 0.8 } } } },
  { answers: { m0: { ...choiceAnswer, probabilities: { t0_yes: 0.6, t0_no: 0.7 } } } },
  { answers: { m0: { ...choiceAnswer, probabilities: { t0_yes: -0.1, t0_no: 1.1 } } } },
])('stops on invalid option scores without fallback: %j', async (patch) => {
  const ctx = new Context()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({ ...nativeReply, answers: { m0: choiceAnswer }, ...patch }))
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', stopOnProviderFailure: true })
    await expect(ctx.jev.scoreChoiceBatch(choiceInput)).rejects.toMatchObject({ failure: { code: 'invalid-response' } })
    await expect(ctx.jev.scoreChoiceBatch(choiceInput)).rejects.toMatchObject({ failure: { code: 'rate-limited' } })
    expect(fetcher).toHaveBeenCalledOnce()
  } finally { fetcher.mockRestore(); await ctx.fiber.dispose() }
})

it('counts transport calls independently of queue permits and never infers encodings from questions', async () => {
  const ctx = new Context()
  vi.stubEnv('DSH_HISTORY_DIAGNOSTICS', '1')
  const lines: string[] = []
  const sink = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    if (typeof chunk === 'string' && chunk.startsWith('DSH_HISTORY_DIAG_JEV ')) lines.push(chunk)
    return true
  })
  const gate = Promise.withResolvers<undefined>()
  const ready = Promise.withResolvers<undefined>()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    ready.resolve(undefined)
    await gate.promise
    return Response.json(nativeReply)
  })
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', maxConcurrentRequests: 1 })
    const first = ctx.jev.scoreNoulBatch(nativeInput)
    await ready.promise
    const stop = new AbortController()
    const cancelled = ctx.jev.scoreNoulBatch(nativeInput, stop.signal)
    stop.abort()
    await expect(cancelled).rejects.toThrow()
    gate.resolve(undefined)
    await first
    await ctx.jev.scoreNoulBatch(nativeInput)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('"httpRequests":0')
    expect(lines[0]).toContain('"httpInFlight":1')
    expect(lines[0]).toContain('"outcome":"cancelled"')
    expect(lines[1]).toContain('"questions":2')
    expect(lines[1]).toContain('"httpRequests":1')
    expect(lines[1]).toContain('"httpResponses":1')
    expect(lines[1]).toContain('"httpInFlightAtSend":1')
    expect(lines[1]).toContain('"httpInFlight":0')
    expect(lines[1]).toContain('"inputTokens":204')
    expect(lines[1]).toContain('"encodedSequences":null')
    expect(lines[2]).toContain('"activeRequests":0')
    expect(lines.join('')).not.toContain('Ordered rows')
    expect(lines.join('')).not.toContain('localhost')
  } finally {
    gate.resolve(undefined)
    sink.mockRestore()
    fetcher.mockRestore()
    vi.unstubAllEnvs()
    await ctx.fiber.dispose()
  }
})

it('reports two physical chat posts and sums only explicitly supplied usage fields', async () => {
  const ctx = new Context()
  vi.stubEnv('DSH_HISTORY_DIAGNOSTICS', '1')
  const lines: string[] = []
  const sink = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    if (typeof chunk === 'string' && chunk.startsWith('DSH_HISTORY_DIAG_JEV ')) lines.push(chunk)
    return true
  })
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
    choices: [{ logprobs: { content: [{ token: 'YES', logprob: Math.log(0.9) }] } }],
    usage: { prompt_tokens: 42, completion_tokens: 1, encoded_sequences: 3, internal: 'do-not-log' },
  }))
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'chat-completions' })
    const result = await ctx.jev.decide(nativeInput)
    expect(result.kind).toBe('ok')
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"httpRequests":2')
    expect(lines[0]).toContain('"inputTokens":84')
    expect(lines[0]).toContain('"encodedSequences":6')
    expect(lines[0]).not.toContain('do-not-log')
  } finally {
    sink.mockRestore()
    fetcher.mockRestore()
    vi.unstubAllEnvs()
    await ctx.fiber.dispose()
  }
})

it('binds native probabilities by question ID even if the gateway changes JSON key order', async () => {
  const fetcher = vi.fn(async (_url: RequestInfo | URL, _options?: RequestInit) => Response.json(nativeReply))
  const provider = new SystemOneProvider({ ...config, model: 'fixture', protocol: 'openjev', fetcher, resolveApiKey: async () => 'fixture' })
  await expect(provider.scoreNoulBatch(nativeInput)).resolves.toEqual({
    model: 'fixture', usage: { inputTokens: 204, outputTokens: 0 }, scores: [{ id: 'a', yes: 0.9, no: 0.1 }, { id: 'b', yes: 0.1, no: 0.9 }],
  })
  expect(fetcher).toHaveBeenCalledOnce()
  const [url, options] = fetcher.mock.calls[0] ?? []
  expect(url).toBe('http://localhost/v1/systemone')
  expect(options?.redirect).toBe('error')
  expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fixture')
  expect(JSON.parse(typeof options?.body === 'string' ? options.body : '{}')).toEqual(nativeInput)
})

it.each([{ answers: { a: yes } }, { answers: { a: yes, c: no } }, { answers: { a: yes, b: { ...no, noul: 0.9 } } },
  { answers: { a: yes, b: { ...no, probabilities: { yes: 0.1, no: 0.1 } } } }, { model: 'wrong' }, { usage: {} },
  { answers: { a: yes, b: { type: 'noul', noul: 1, probabilities: { yes: 1, no: 0 } } } },
])('rejects a malformed native batch without splitting or retrying: %j', async (patch) => {
  const fetcher = vi.fn(async () => Response.json({ ...nativeReply, ...patch }))
  const provider = new SystemOneProvider({ ...config, model: 'fixture', protocol: 'openjev', fetcher })
  await expect(provider.scoreNoulBatch(nativeInput)).rejects.toMatchObject({ failure: { code: 'invalid-response' } })
  expect(fetcher).toHaveBeenCalledOnce()
})

it('scores every marked position in one authenticated request without full prompt probabilities', async () => {
  const fetcher = vi.fn(async (_url: RequestInfo | URL, _options?: RequestInit) => Response.json(reply))
  const provider = new SystemOneProvider({ ...config, fetcher, resolveApiKey: async () => 'fixture' })
  await expect(provider.scorePositions(input)).resolves.toEqual({
    model: reply.model, jev_scores: scores, usage: { inputTokens: 20, outputTokens: 1 } })
  expect(fetcher).toHaveBeenCalledOnce()
  const [url, options] = fetcher.mock.calls[0] ?? []
  expect(url).toBe('http://localhost/v1/chat/completions')
  expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fixture')
  expect(JSON.parse(typeof options?.body === 'string' ? options.body : '{}')).toEqual({
    model: config.model, temperature: 0, max_tokens: 1, n: 1,
    messages: [{ role: 'user', content: input.instruction }, { role: 'assistant', content: input.prefill }],
    continue_final_message: true, add_generation_prompt: false,
    chat_template_kwargs: { enable_thinking: false }, vllm_xargs: { jev_score_v1: 2 } })
})

it.each([{}, { ...scores, version: 2 }, { ...scores, yes_id: 13602 }, { ...scores, no_id: 8725 },
  { ...scores, yes: [-1] }, { ...scores, no: [-1, 0.2] }, { ...scores, no: [null, -1] },
  { ...scores, positions: [13, 13] }, { ...scores, positions: [18, 10] }, { ...scores, positions: [13, 20] },
])('rejects incomplete or inconsistent scores without a fallback: %j', async (value) => {
  const fetcher = vi.fn(async () => Response.json({ ...reply, jev_scores: value }))
  await expect(new SystemOneProvider({ ...config, fetcher }).scorePositions(input))
    .rejects.toMatchObject({ failure: { code: 'invalid-response' } })
  expect(fetcher).toHaveBeenCalledOnce()
})

it('rejects invalid budgets and markers before resolving credentials or dispatching', async () => {
  const fetcher = vi.fn(async () => Response.json(reply))
  const resolveApiKey = vi.fn(async () => 'fixture')
  const provider = new SystemOneProvider({ ...config, fetcher, resolveApiKey })
  for (const patch of [{ count: 1 }, { count: 0 }, { count: 401, prefill: 'Q? Answer: No\n'.repeat(401) },
    { instruction: ' Answer: No' }, { instruction: '测'.repeat(45_000) }]) {
    await expect(provider.scorePositions({ ...input, ...patch })).rejects.toBeInstanceOf(JevProtocolError)
  }
  await expect(new SystemOneProvider({ ...config, protocol: 'openjev', fetcher }).scorePositions(input)).rejects.toBeInstanceOf(JevProtocolError)
  expect(fetcher).not.toHaveBeenCalled()
  expect(resolveApiKey).not.toHaveBeenCalled()
})

it('honors cancellation while credentials are pending and never dispatches late', async () => {
  const credential = Promise.withResolvers<string>()
  const fetcher = vi.fn(async () => Response.json(reply))
  const stop = new AbortController()
  const pending = new SystemOneProvider({ ...config, fetcher, resolveApiKey: () => credential.promise }).scorePositions(input, stop.signal)
  stop.abort(new Error('cancelled'))
  await expect(pending).rejects.toThrow('cancelled')
  credential.resolve('fixture')
  await Promise.resolve()
  expect(fetcher).not.toHaveBeenCalled()
})

function sizedInput(bytes: number) {
  const overhead = Buffer.byteLength(JSON.stringify({ ...nativeInput, state: '' }))
  return { ...nativeInput, state: 'x'.repeat(bytes - overhead) }
}

it('uses the strict three-field request and charges repeated state before submitting native questions', async () => {
  const ctx = new Context()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(nativeReply))
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', strictStructuredDecision: true,
      maxConcurrentRequests: 4, maxRequestBytes: 1024, maxInFlightBytes: 1024 })
    await expect(ctx.jev.scoreNoulBatch(sizedInput(900))).rejects.toThrow(/bytes/u)
    expect(fetcher).not.toHaveBeenCalled()
    await ctx.jev.decide(nativeInput)
    const data = fetcher.mock.calls[0]?.[1]?.body
    expect(JSON.parse(typeof data === 'string' ? data : '{}')).toEqual(nativeInput)
  } finally { fetcher.mockRestore(); await ctx.fiber.dispose() }
})

it('admits four small native requests or two large ones and releases their exact bytes on completion', async () => {
  const ctx = new Context()
  const gates = Array.from({ length: 8 }, () => Promise.withResolvers<Response>())
  const bodies: number[] = []
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    if (typeof init?.body !== 'string') throw new Error('Expected JSON body')
    const index = bodies.push(Buffer.byteLength(init.body)) - 1
    return gates[index]!.promise
  })
  const requests: Promise<unknown>[] = []
  const start = (bytes: number) => { requests.push(ctx.jev.scoreNoulBatch(sizedInput(bytes))) }
  const tick = () => new Promise<void>(resolve => setImmediate(resolve))
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', stopOnProviderFailure: true })
    for (let i = 0; i < 5; i++) start(8_192)
    await tick()
    expect(bodies).toEqual([8192, 8192, 8192, 8192])
    for (const gate of gates.slice(0, 5)) gate.resolve(Response.json(nativeReply))
    await Promise.all(requests)
    start(32_768); start(32_768); start(8192)
    await tick()
    expect(bodies.slice(5)).toEqual([32768, 32768])
    gates[5]!.resolve(Response.json(nativeReply))
    await tick()
    expect(bodies.slice(5)).toEqual([32768, 32768, 8192])
  } finally {
    for (const gate of gates) gate.resolve(Response.json(nativeReply))
    await Promise.allSettled(requests)
    fetcher.mockRestore()
    await ctx.fiber.dispose()
  }
})

it('rejects one extra UTF-8 byte locally, without tripping the gateway or losing the exact-limit request', async () => {
  const ctx = new Context()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(nativeReply))
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', stopOnProviderFailure: true,
      maxRequestBytes: 1024, maxInFlightBytes: 2048, maxConcurrentRequests: 3 })
    const almost = sizedInput(1022)
    await expect(ctx.jev.scoreNoulBatch({ ...almost, state: almost.state + '茶' })).rejects.toThrow(/bytes/u)
    expect(fetcher).not.toHaveBeenCalled()
    expect(ctx.jev.isReady()).toBe(true)
    await expect(ctx.jev.scoreNoulBatch(sizedInput(1024))).resolves.toMatchObject({ model: 'fixture' })
    expect(fetcher).toHaveBeenCalledOnce()
  } finally { fetcher.mockRestore(); await ctx.fiber.dispose() }
})

it('shares the byte window with ordinary decisions and releases a blocked follower on cancellation', async () => {
  const ctx = new Context()
  const release = Promise.withResolvers<Response>()
  const bodies: number[] = []
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (typeof init?.body !== 'string') throw new Error('Missing serialized request')
    bodies.push(Buffer.byteLength(init.body))
    if (bodies.length === 1) return release.promise
    return Response.json({ model: 'fixture', answers: { q: yes } })
  })
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', maxConcurrentRequests: 4,
      maxRequestBytes: 2048, maxInFlightBytes: 2048, stopOnProviderFailure: true })
    const first = ctx.jev.scoreNoulBatch(sizedInput(1500))
    const cancel = new AbortController()
    const waiting = ctx.jev.scoreNoulBatch(sizedInput(1200), cancel.signal)
    const ordinary = ctx.jev.decide({ state: 'short', questions: { q: { type: 'noul' } } })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(bodies).toEqual([1500])
    cancel.abort(new Error('withdrawn'))
    await expect(waiting).rejects.toThrow('withdrawn')
    await expect(ordinary).resolves.toMatchObject({ kind: 'ok' })
    expect(bodies).toHaveLength(2)
    expect(bodies[0]! + bodies[1]!).toBeLessThanOrEqual(2048)
    const large = ctx.jev.decide({ state: '中'.repeat(200), questions: { q: { type: 'noul' } } })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(bodies).toHaveLength(2)
    release.resolve(Response.json(nativeReply))
    await first
    await expect(large).resolves.toMatchObject({ kind: 'ok' })
    expect(bodies).toHaveLength(3)
    expect(bodies[0]! + bodies[2]!).toBeGreaterThan(2048)
  } finally { release.resolve(Response.json(nativeReply)); fetcher.mockRestore(); await ctx.fiber.dispose() }
})

it('closes a four-permit window on the first failed response without retrying queued or later requests', async () => {
  const ctx = new Context()
  const releases = Array.from({ length: 4 }, () => Promise.withResolvers<Response>())
  let count = 0
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => releases[count++]!.promise)
  const requests: Promise<unknown>[] = []
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', stopOnProviderFailure: true })
    for (let i = 0; i < 6; i++) requests.push(ctx.jev.scoreNoulBatch(nativeInput))
    const outcomes = Promise.allSettled(requests)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(count).toBe(4)
    releases[0]!.resolve(new Response('', { status: 429 }))
    await new Promise<void>(resolve => setImmediate(resolve))
    for (const gate of releases.slice(1)) gate.resolve(Response.json(nativeReply))
    const result = await outcomes
    expect(result.map(row => row.status)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'rejected', 'rejected'])
    await expect(ctx.jev.scoreNoulBatch(nativeInput)).rejects.toMatchObject({ failure: { code: 'rate-limited' } })
    expect(fetcher).toHaveBeenCalledTimes(4)
  } finally {
    for (const gate of releases) gate.resolve(Response.json(nativeReply))
    await Promise.allSettled(requests)
    fetcher.mockRestore()
    await ctx.fiber.dispose()
  }
})

it.each(['chat-completions', 'openjev', 'typesafe'] as const)('checks %s after wrapping the state, not just raw text', async (protocol) => {
  const ctx = new Context()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Oversize escaped'))
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol, maxRequestBytes: 256, maxInFlightBytes: 512 })
    const result = await ctx.jev.decide({ state: 'x'.repeat(240), questions: { q: { type: 'noul' } } })
    expect(result).toMatchObject({ kind: 'unknown', failure: { code: 'rate-limited' } })
    if (protocol === 'chat-completions') await expect(ctx.jev.scorePositions(input)).rejects.toThrow(/bytes/u)
    expect(fetcher).not.toHaveBeenCalled()
  } finally { fetcher.mockRestore(); await ctx.fiber.dispose() }
})

it('bounds queued input bytes separately and refunds a cancelled reservation before the next request', async () => {
  const ctx = new Context()
  const gate = Promise.withResolvers<Response>()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => gate.promise)
    .mockImplementation(async () => Response.json(nativeReply))
  const pending: Promise<unknown>[] = []
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', stopOnProviderFailure: true,
      maxConcurrentRequests: 1, maxRequestBytes: 1024, maxInFlightBytes: 2048, maxQueuedBytes: 1024 })
    pending.push(ctx.jev.scoreNoulBatch(sizedInput(1024)))
    const abort = new AbortController()
    const waiting = ctx.jev.scoreNoulBatch(sizedInput(1024), abort.signal)
    pending.push(waiting)
    const extra = ctx.jev.scoreNoulBatch(sizedInput(512))
    const extraResult = Promise.allSettled([extra])
    await new Promise<void>(resolve => setImmediate(resolve))
    abort.abort(new Error('withdrawn'))
    await expect(waiting).rejects.toThrow('withdrawn')
    const next = ctx.jev.scoreNoulBatch(sizedInput(1024))
    pending.push(next)
    gate.resolve(Response.json(nativeReply))
    expect(await extraResult).toMatchObject([{ status: 'rejected', reason: { failure: { code: 'rate-limited' } } }])
    await expect(next).resolves.toMatchObject({ model: 'fixture' })
    expect(ctx.jev.isReady()).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(2)
  } finally {
    gate.resolve(Response.json(nativeReply))
    await Promise.allSettled(pending)
    fetcher.mockRestore()
    await ctx.fiber.dispose()
  }
})

it('gives interactive queries the next permit but bounds how long a replay can be bypassed', async () => {
  const ctx = new Context()
  const seen: string[] = []
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const raw = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { state: string }
    seen.push(raw.state)
    return Response.json(nativeReply)
  })
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', maxConcurrentRequests: 1,
      maxConcurrentPerSession: 1, maxOnlineBurst: 2 })
    const owner = {}
    const send = (state: string, background = false) => ctx.jev.scoreNoulBatch({ ...nativeInput, state }, undefined,
      owner, undefined, background)
    await Promise.all([send('started', true), send('queued', true), send('now'), send('second'), send('later')])
    expect(seen).toEqual(['started', 'now', 'second', 'queued', 'later'])
  } finally { fetcher.mockRestore(); await ctx.fiber.dispose() }
})

it('rotates waiting sessions and keeps two independent permits for each instead of one global FIFO', async () => {
  const ctx = new Context()
  const gates = Array.from({ length: 8 }, () => Promise.withResolvers<Response>())
  const order: string[] = []
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const raw = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { state: string }
    return gates[order.push(raw.state) - 1]!.promise
  })
  const pending: Promise<unknown>[] = []
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', maxConcurrentRequests: 4,
      maxConcurrentPerSession: 2, stopOnProviderFailure: true })
    const sessions = [{}, {}, {}]
    for (const i of [0,0,0,0,1,1,2,2]) {
      pending.push(ctx.jev.scoreNoulBatch({ ...nativeInput, state: String(i) }, undefined, sessions[i]))
    }
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(order).toEqual(['0','0','1','1'])
    gates[2]!.resolve(Response.json(nativeReply))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(order).toEqual(['0','0','1','1','2'])
    gates[0]!.resolve(Response.json(nativeReply))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(order[5]).toBe('0')
  } finally {
    for (const gate of gates) gate.resolve(Response.json(nativeReply))
    await Promise.allSettled(pending)
    fetcher.mockRestore()
    await ctx.fiber.dispose()
  }
})

it('admits only requests fitting the remaining D3 budget and rechecks ownership after waiting', async () => {
  const ctx = new Context()
  const release = Promise.withResolvers<Response>()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => release.promise)
    .mockImplementation(async () => Response.json(nativeReply))
  const user = {}
  const other = {}
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', strictStructuredDecision: true,
      maxConcurrentRequests: 8, maxConcurrentPerSession: 2, maxInputTokens: 1300, maxBatchTokens: 1600, stopOnProviderFailure: true })
    const request = sizedInput(350)
    expect(ctx.jev.fitsNoulBatch(request)).toBe(true)
    expect(ctx.jev.fitsNoulBatch(sizedInput(1000))).toBe(false)
    const tooMany = { ...nativeInput, questions: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`q${i}`, nativeInput.questions.a])) }
    await expect(ctx.jev.scoreNoulBatch(tooMany)).rejects.toThrow(/64 questions/u)
    expect(fetcher).not.toHaveBeenCalled()
    const first = ctx.jev.scoreNoulBatch(request, undefined, user)
    let permitted = true
    const pending = ctx.jev.scoreNoulBatch(request, undefined, other, () => permitted)
    const next = ctx.jev.scoreNoulBatch(request, undefined, other)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(fetcher).toHaveBeenCalledOnce()
    permitted = false
    release.resolve(Response.json(nativeReply))
    await first
    await expect(pending).rejects.toThrow(/source changed/u)
    await expect(next).resolves.toMatchObject({ model: 'fixture' })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(ctx.jev.isReady()).toBe(true)
  } finally { release.resolve(Response.json(nativeReply)); fetcher.mockRestore(); await ctx.fiber.dispose() }
})

it('shares eight request slots across sixteen active sessions with at most two slots per session', async () => {
  const ctx = new Context()
  let active = 0
  let peak = 0
  const live = new Map<string, number>()
  const seen: string[] = []
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { state } = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { state: string }
    seen.push(state)
    const used = (live.get(state) ?? 0) + 1
    live.set(state, used)
    peak = Math.max(peak, ++active)
    await new Promise<void>(resolve => setImmediate(resolve))
    active--
    live.set(state, live.get(state)! - 1)
    if (used > 2) throw new Error('Session exceeded its independent pool')
    return Response.json(nativeReply)
  })
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', strictStructuredDecision: true,
      maxConcurrentRequests: 8, maxConcurrentPerSession: 2, maxInputTokens: 65536, maxBatchTokens: 131072, stopOnProviderFailure: true })
    const owners = Array.from({ length: 16 }, () => ({}))
    await Promise.all(owners.flatMap((owner, i) => Array.from({ length: 4 }, () =>
      ctx.jev.scoreNoulBatch({ ...nativeInput, state: String(i) }, undefined, owner))))
    expect(peak).toBe(8)
    expect(active).toBe(0)
    expect(seen).toHaveLength(64)
    expect(new Set(seen.slice(0, 24)).size).toBe(16)
  } finally { fetcher.mockRestore(); await ctx.fiber.dispose() }
})

it.each([404, 429, 503])('stops queued and future gateway calls after HTTP %i, including warmup', async (status) => {
  const ctx = new Context()
  const started = Promise.withResolvers<undefined>()
  const answer = Promise.withResolvers<Response>()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => { started.resolve(undefined); return answer.promise })
    .mockImplementation(async () => Response.json(nativeReply))
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', stopOnProviderFailure: true,
      maxConcurrentRequests: 1 })
    const first = ctx.jev.scoreNoulBatch(nativeInput)
    await started.promise
    const queued = ctx.jev.scoreNoulBatch(nativeInput)
    const ordinary = ctx.jev.decide({ state: 'fixture', questions: { q: { type: 'noul' } } })
    answer.resolve(new Response('', { status }))
    const results = await Promise.allSettled([first, queued, ordinary])
    expect(results[0]).toMatchObject({ status: 'rejected', reason: { failure: { status } } })
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { failure: { code: 'rate-limited' } } })
    expect(results[2]).toMatchObject({ status: 'fulfilled', value: { kind: 'unknown', failure: { code: 'rate-limited' } } })
    expect(await ctx.jev.warm()).toBe(false)
    expect(ctx.jev.isReady()).toBe(false)
    expect(fetcher).toHaveBeenCalledOnce()
  } finally {
    answer.resolve(new Response())
    fetcher.mockRestore()
    await ctx.fiber.dispose()
  }
})

it.each(['malformed', 'transport'])('blocks new batches after a %s without a recovery probe', async (fault) => {
  const ctx = new Context()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    if (fault === 'transport') throw new TypeError('connection failed')
    return Response.json({ ...nativeReply, answers: { a: yes } })
  })
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', timeoutMs: 100, stopOnProviderFailure: true })
    const expected = fault === 'malformed' ? 'invalid-response' : fault
    await expect(ctx.jev.scoreNoulBatch(nativeInput)).rejects.toMatchObject({ failure: { code: expected } })
    await expect(ctx.jev.scoreNoulBatch(nativeInput)).rejects.toMatchObject({ failure: { code: 'rate-limited' } })
    expect(await ctx.jev.warm()).toBe(false)
    expect(fetcher).toHaveBeenCalledOnce()
  } finally { fetcher.mockRestore(); await ctx.fiber.dispose() }
})

it('stops new work on a dispatched timeout only when strict stopping is enabled', async () => {
  const ctx = new Context()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Promise<Response>(() => {}))
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', timeoutMs: 20,
      stopOnProviderFailure: true, stopOnUncertainDispatch: true })
    await expect(ctx.jev.scoreNoulBatch(nativeInput)).rejects.toMatchObject({ failure: { code: 'timeout' } })
    expect(ctx.jev.isReady()).toBe(false)
    await expect(ctx.jev.scoreNoulBatch(nativeInput)).rejects.toMatchObject({ failure: { code: 'rate-limited' } })
    expect(fetcher).toHaveBeenCalledOnce()
  } finally { fetcher.mockRestore(); await ctx.fiber.dispose() }
})

it('keeps accepting new batches after a provider timeout', async () => {
  const ctx = new Context()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => new Promise<Response>(() => {}))
    .mockImplementation(async () => Response.json(nativeReply))
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', timeoutMs: 20, stopOnProviderFailure: true })
    await expect(ctx.jev.scoreNoulBatch(nativeInput)).rejects.toMatchObject({ failure: { code: 'timeout' } })
    await expect(ctx.jev.scoreNoulBatch(nativeInput)).resolves.toMatchObject({ model: 'fixture' })
    expect(await ctx.jev.warm()).toBe(true)
    expect(ctx.jev.isReady()).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(3)
  } finally { fetcher.mockRestore(); await ctx.fiber.dispose() }
})

it('does not mark the gateway down when an in-flight caller withdraws', async () => {
  const ctx = new Context()
  const started = Promise.withResolvers<undefined>()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => {
    started.resolve(undefined)
    return new Promise<Response>(() => {})
  }).mockImplementation(async () => Response.json(nativeReply))
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', stopOnProviderFailure: true })
    const cancel = new AbortController()
    const first = ctx.jev.scoreNoulBatch(nativeInput, cancel.signal)
    await started.promise
    const queued = ctx.jev.scoreNoulBatch(nativeInput)
    cancel.abort(new Error('withdrawn'))
    await expect(first).rejects.toThrow('withdrawn')
    await expect(queued).resolves.toMatchObject({ model: 'fixture' })
    expect(fetcher).toHaveBeenCalledTimes(2)
  } finally { fetcher.mockRestore(); await ctx.fiber.dispose() }
})

it('keeps other sessions available when the skill selector reaches its own deadline', async () => {
  const ctx = new Context()
  const started = Promise.withResolvers<undefined>()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementationOnce((_url, init) => {
    started.resolve(undefined)
    return new Promise<Response>((_, reject) => {
      const signal = init?.signal
      signal?.addEventListener('abort', () => {
        reject(signal.reason instanceof Error ? signal.reason : new Error('Request cancelled'))
      }, { once: true })
    })
  }).mockImplementation(async () => Response.json({ ...nativeReply, answers: { m0: choiceAnswer } }))
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', stopOnProviderFailure: true,
      strictStructuredDecision: true, maxConcurrentRequests: 1, maxConcurrentPerSession: 1 })
    const deadline = new AbortController()
    const reason = new DOMException('System3 Skill deadline exceeded', 'TimeoutError')
    const first = ctx.jev.decide({ state: 'fixture', questions: { intent: choiceQuestion } }, deadline.signal)
    await started.promise
    const queued = ctx.jev.scoreChoiceBatch(choiceInput, undefined, {})
    deadline.abort(reason)
    const results = await Promise.allSettled([first, queued])
    expect(results[0]).toMatchObject({ status: 'rejected', reason })
    expect(results[1]).toMatchObject({ status: 'fulfilled', value: { model: 'fixture' } })
    expect(ctx.jev.isReady()).toBe(true)
    await expect(ctx.jev.scoreChoiceBatch(choiceInput, undefined, {})).resolves.toMatchObject({ model: 'fixture' })
    expect(fetcher).toHaveBeenCalledTimes(3)
  } finally { fetcher.mockRestore(); await ctx.fiber.dispose() }
})

it('does not treat caller cancellation as a gateway failure', async () => {
  const ctx = new Context()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(nativeReply))
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: 'fixture', protocol: 'openjev', stopOnProviderFailure: true })
    await expect(ctx.jev.scoreNoulBatch(nativeInput, AbortSignal.abort(new Error('withdrawn')))).rejects.toThrow('withdrawn')
    await expect(ctx.jev.scoreNoulBatch(nativeInput)).resolves.toMatchObject({ model: 'fixture' })
    expect(fetcher).toHaveBeenCalledOnce()
  } finally { fetcher.mockRestore(); await ctx.fiber.dispose() }
})

it('shares a single permit with ordinary decisions without splitting a marked request', async () => {
  const ctx = new Context()
  const release = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<undefined>()
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => { started.resolve(undefined); return release.promise })
    .mockImplementation(async () => Response.json(reply))
  try {
    await ctx.plugin(Jev, { endpoint: config.endpoint, model: config.model, protocol: config.protocol,
      maxConcurrentRequests: 1, questionsPerRequest: 1 })
    const old = ctx.jev.decide({ state: 'fixture', questions: { q: { type: 'noul' } } })
    await started.promise
    const stop = new AbortController()
    const pending = ctx.jev.scorePositions(input, stop.signal)
    const next = ctx.jev.scorePositions(input)
    stop.abort(new Error('queued'))
    await expect(pending).rejects.toThrow('queued')
    expect(fetcher).toHaveBeenCalledOnce()
    release.resolve(new Response('unavailable', { status: 503 }))
    await expect(old).resolves.toMatchObject({ kind: 'unknown', failure: { code: 'http' } })
    await expect(next).resolves.toMatchObject({ jev_scores: scores })
    expect(fetcher).toHaveBeenCalledTimes(2)
  } finally {
    release.resolve(new Response())
    fetcher.mockRestore()
    await ctx.fiber.dispose()
  }
})
